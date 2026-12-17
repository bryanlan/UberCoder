import { randomUUID } from 'node:crypto';
import { imageMessageDisplay } from '../images/prompt.js';
import { z } from 'zod';
import {
  FIXED_MODEL_PROFILE_KEYS,
  PROVIDER_NAMES,
  PROVIDERS,
  type BoundSession,
  type ConversationSummary,
  type NormalizedMessage,
  type ProviderId,
} from '@agent-console/shared';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { AppDatabase } from '../db/database.js';
import { loadProviderConversationFromSummary, resolveProviderTranscriptPath } from '../lib/provider-conversation-cache.js';
import { buildSyntheticConversationFromSession } from '../lib/conversation-summary.js';
import { ProjectService } from '../projects/project-service.js';
import { ProviderRegistry } from '../providers/registry.js';
import { RealtimeEventBus } from '../realtime/event-bus.js';
import { AuthService } from '../security/auth-service.js';
import { LiveOutputReader } from '../sessions/live-output/reader.js';
import { SessionManager, StructuredSessionDisabledError, profilePatch } from '../sessions/session-manager.js';
import { statFileSafe } from '../providers/file-utils.js';
import { nowIso } from '../lib/time.js';
import { saveConversationTitle } from '../lib/conversation-title.js';
import { TITLE_GENERATION_AWAITING_MESSAGE } from '../titles/service.js';
import { mergeTimelineMessages, messagesShareTimelinePageRun } from '../sessions/timeline-merge.js';
import { StartUnavailableError, startConversation, type StartDefault } from '../sessions/start-conversation.js';
import type { ModelProfileService } from '../model-profiles/service.js';

const providerSchema = z.enum(PROVIDERS);
const projectProviderParamsSchema = z.object({
  projectSlug: z.string().min(1),
  provider: providerSchema,
});
const conversationParamsSchema = projectProviderParamsSchema.extend({
  conversationRef: z.string().min(1),
});
// Strict: a field the route does not take fails with its name. `transport` in particular was removed with the tmux transport, and
// ignoring it would let a request for tmux start a structured conversation in silence.
const newConversationBodySchema = z.object({}).strict();
const bindConversationBodySchema = z.object({
  force: z.boolean().optional(),
  initialPrompt: z.string().trim().min(1).optional(),
  confirmExternalHandoff: z.literal(true).optional(),
}).strict();
const startConversationBodySchema = z.object({
  prompt: z.string().trim().min(1).max(100_000),
  // Optional: start on this level, on whichever provider the router picks for it.
  level: z.enum(FIXED_MODEL_PROFILE_KEYS).optional(),
});
const renameConversationBodySchema = z.object({
  title: z.string().trim().min(1).max(200),
});
const timelineQuerySchema = z.object({
  before: z.coerce.number().int().nonnegative().optional(),
  limit: z.coerce.number().int().min(0).max(200).optional(),
});
const LIVE_EVENT_LOG_TAIL_BYTES = 2 * 1024 * 1024;

type ProjectProviderParams = z.infer<typeof projectProviderParamsSchema>;
type ConversationParams = z.infer<typeof conversationParamsSchema>;

interface MessagePaginationOptions<T> {
  before?: number;
  limit?: number;
  samePageRun?: (previous: T, next: T) => boolean;
}

function parseProjectProviderParams(params: unknown, reply: FastifyReply): ProjectProviderParams | undefined {
  const parsed = projectProviderParamsSchema.safeParse(params);
  if (!parsed.success) {
    reply.code(400).send({ error: 'Invalid conversation route.', details: parsed.error.flatten() });
    return undefined;
  }
  return parsed.data;
}

function parseConversationParams(params: unknown, reply: FastifyReply): ConversationParams | undefined {
  const parsed = conversationParamsSchema.safeParse(params);
  if (!parsed.success) {
    reply.code(400).send({ error: 'Invalid conversation route.', details: parsed.error.flatten() });
    return undefined;
  }
  return parsed.data;
}

/** Replies 400 and returns false when the provider's lane is off: it cannot run conversations. */
function providerLaneEnabled(providerId: ProviderId, structuredProviders: readonly ProviderId[], reply: FastifyReply): boolean {
  if (structuredProviders.includes(providerId)) {
    return true;
  }
  reply.code(400).send({ error: new StructuredSessionDisabledError(providerId).message });
  return false;
}

function resolveAdoptedConversationRef(summary: ConversationSummary | undefined): string | undefined {
  return typeof summary?.rawMetadata?.adoptedConversationRef === 'string'
    ? summary.rawMetadata.adoptedConversationRef
    : undefined;
}

function paginateMessages<T>(
  messages: T[],
  options: MessagePaginationOptions<T>,
): {
  pageMessages: T[];
  pageInfo?: {
    hasOlder: boolean;
    olderCursor?: number;
    total: number;
  };
} {
  const { before, limit } = options;
  if (limit === undefined) {
    return { pageMessages: messages };
  }

  const cappedEnd = before !== undefined ? Math.min(messages.length, Math.max(0, before)) : messages.length;
  let start = Math.max(0, cappedEnd - limit);
  if (limit > 0 && options.samePageRun) {
    while (start > 0) {
      const previous = messages[start - 1];
      const next = messages[start];
      if (previous === undefined || next === undefined || !options.samePageRun(previous, next)) {
        break;
      }
      start -= 1;
    }
  }
  return {
    pageMessages: messages.slice(start, cappedEnd),
    pageInfo: {
      hasOlder: start > 0,
      olderCursor: start > 0 ? start : undefined,
      total: messages.length,
    },
  };
}

type MessagePageInfo = ReturnType<typeof paginateMessages<NormalizedMessage>>['pageInfo'];

/**
 * Raw provider records dwarf the message text (observed ~97% of page bytes) and
 * the web client never reads them from timeline responses — drop them at the
 * response boundary.
 */
function toTimelineResponseMessage(message: NormalizedMessage): NormalizedMessage {
  message = imageMessageDisplay(message);
  if (message.rawMetadata === undefined) {
    return message;
  }
  const { rawMetadata: _rawMetadata, ...rest } = message;
  return rest;
}

interface TimelineResponse {
  conversation: ConversationSummary;
  messages: NormalizedMessage[];
  boundSession: BoundSession | undefined;
  liveScreen: undefined;
  messagePage: MessagePageInfo;
  transcriptSizeBytes: number | undefined;
}

function clearUnrestorablePendingBinding(db: AppDatabase, pending: ConversationSummary, session: BoundSession): void {
  const updatedAt = nowIso();
  db.pendingConversations.put({
    ...pending,
    isBound: false,
    boundSessionId: undefined,
    updatedAt,
  });
  db.boundSessions.upsert({
    ...session,
    status: 'ended',
    shouldRestore: false,
    updatedAt,
    isWorking: false,
    pid: undefined,
  });
}

export async function registerConversationRoutes(
  app: FastifyInstance,
  authService: AuthService,
  db: AppDatabase,
  projectService: ProjectService,
  providerRegistry: ProviderRegistry,
  sessions: SessionManager,
  eventBus: RealtimeEventBus,
  liveOutputReader: LiveOutputReader = new LiveOutputReader(),
  /** Providers whose lane is enabled: only these can bind conversations. */
  structuredProviders: readonly ProviderId[],
  /** What the provider-neutral Start needs. Without it the Start route is not registered. */
  start?: { modelProfiles: ModelProfileService; startDefault: StartDefault },
): Promise<void> {
  app.get('/api/conversations/:projectSlug/:provider/:conversationRef/messages', { logLevel: 'warn' }, async (request, reply) => {
    try {
      await authService.ensureAuthenticated(request, reply, false);
    } catch {
      return;
    }
    const parsedParams = parseConversationParams(request.params, reply);
    if (!parsedParams) {
      return;
    }
    const { projectSlug, provider: providerId, conversationRef } = parsedParams;
    const parsedQuery = timelineQuerySchema.safeParse(request.query ?? {});
    if (!parsedQuery.success) {
      reply.code(400).send({ error: 'Invalid timeline query.', details: parsedQuery.error.flatten() });
      return;
    }
    const metadataOnly = parsedQuery.data.limit === 0;
    const project = await projectService.getProjectBySlug(projectSlug);
    if (!project) {
      reply.code(404).send({ error: 'Project not found.' });
      return;
    }
    const providerSettings = projectService.getMergedProviderSettings(project, providerId);
    const provider = providerRegistry.get(providerId);

    const pendingSummary = db.pendingConversations.get(conversationRef);
    const adoptedConversationRef = resolveAdoptedConversationRef(pendingSummary);
    const resolvedConversationRef = adoptedConversationRef ?? conversationRef;
    const cachedSummary = db.conversationIndex.get(projectSlug, providerId, resolvedConversationRef);
    let summary = adoptedConversationRef ? (cachedSummary ?? pendingSummary) : (pendingSummary ?? cachedSummary);
    const boundSession = db.boundSessions.getRestorableByConversation(projectSlug, providerId, resolvedConversationRef);

    const resolvedBoundSession = boundSession;

    if (!summary && resolvedBoundSession) {
      summary = buildSyntheticConversationFromSession(resolvedBoundSession);
    }

    if (metadataOnly && summary) {
      const emptyPage = paginateMessages([], parsedQuery.data);
      return {
        conversation: {
          ...summary,
          isBound: Boolean(resolvedBoundSession),
          boundSessionId: resolvedBoundSession?.id,
        },
        messages: emptyPage.pageMessages,
        boundSession: resolvedBoundSession,
        liveScreen: undefined,
        messagePage: emptyPage.pageInfo,
        transcriptSizeBytes: summary.transcriptPath
          ? (await statFileSafe(resolveProviderTranscriptPath(providerId, summary.transcriptPath)))?.size
          : undefined,
      };
    }

    let visibleMessages: NormalizedMessage[] = [];
    let allMessages: NormalizedMessage[] = [];

    if (!pendingSummary || adoptedConversationRef) {
      // An older adoption may have saved only the pending alias's path. Resolve
      // the native identity through the provider instead of parsing as that alias.
      const cachedConversation = summary?.ref === resolvedConversationRef
        ? await loadProviderConversationFromSummary(summary, {
            allowStaleWhileChanging: resolvedBoundSession?.isWorking === true,
          })
        : null;
      const conversation = cachedConversation
        ?? await provider.getConversation(project, resolvedConversationRef, providerSettings);
      if (conversation) {
        if (conversation.summary.transcriptPath && cachedSummary?.transcriptPath !== conversation.summary.transcriptPath) {
          db.conversationIndex.upsert({
            ...conversation.summary,
            title: cachedSummary?.title ?? pendingSummary?.title ?? conversation.summary.title,
          });
          eventBus.emit({
            type: 'conversation.index-updated', projectSlug, provider: providerId,
            conversationRef: resolvedConversationRef, timestamp: nowIso(),
          });
        }
        summary = {
          ...conversation.summary,
          title: cachedSummary?.title ?? pendingSummary?.title ?? conversation.summary.title,
          isBound: Boolean(cachedSummary?.isBound),
          boundSessionId: cachedSummary?.boundSessionId,
          lastClosedAt: db.conversationIndex.get(projectSlug, providerId, resolvedConversationRef)?.lastClosedAt,
        };
        visibleMessages = conversation.messages;
        allMessages = conversation.allMessages ?? conversation.messages;
      }
    }

    const liveMessages = resolvedBoundSession
      ? await liveOutputReader.readLiveMessages(
        resolvedBoundSession,
        { maxBytesFromEnd: LIVE_EVENT_LOG_TAIL_BYTES },
      )
      : [];
    const { mergedMessages } = mergeTimelineMessages({
      allMessages,
      visibleMessages,
      liveMessages,
    });
    const pagedMessages = metadataOnly
      ? paginateMessages([], parsedQuery.data)
      : paginateMessages(mergedMessages, {
        ...parsedQuery.data,
        samePageRun: messagesShareTimelinePageRun,
      });
    if (!summary) {
      reply.code(404).send({ error: 'Conversation not found.' });
      return;
    }

    return {
      conversation: {
        ...summary,
        isBound: Boolean(resolvedBoundSession),
        boundSessionId: resolvedBoundSession?.id,
      },
      messages: pagedMessages.pageMessages.map(toTimelineResponseMessage),
      boundSession: resolvedBoundSession,
      liveScreen: undefined,
      messagePage: pagedMessages.pageInfo,
      transcriptSizeBytes: summary.transcriptPath
        ? (await statFileSafe(summary.transcriptPath))?.size
        : undefined,
    };
  });

  if (start) {
    app.post('/api/conversations/:projectSlug/start', async (request, reply) => {
      try {
        await authService.ensureAuthenticated(request, reply);
      } catch {
        return;
      }
      const parsedBody = startConversationBodySchema.safeParse(request.body ?? {});
      if (!parsedBody.success) {
        reply.code(400).send({ error: 'Invalid start payload.', details: parsedBody.error.flatten() });
        return;
      }
      const parsedParams = z.object({ projectSlug: z.string().min(1) }).safeParse(request.params);
      if (!parsedParams.success) {
        reply.code(400).send({ error: 'Invalid conversation route.', details: parsedParams.error.flatten() });
        return;
      }
      const project = await projectService.getProjectBySlug(parsedParams.data.projectSlug);
      if (!project) {
        reply.code(404).send({ error: 'Project not found.' });
        return;
      }
      try {
        return await startConversation({ db, projectService, providerRegistry, sessions, modelProfiles: start.modelProfiles, startDefault: start.startDefault }, { project, prompt: parsedBody.data.prompt, level: parsedBody.data.level });
      } catch (error) {
        if (error instanceof StartUnavailableError || error instanceof StructuredSessionDisabledError) {
          reply.code(400).send({ error: error.message });
          return;
        }
        throw error;
      }
    });
  }

  app.post('/api/conversations/:projectSlug/:provider/new/bind', async (request, reply) => {
    try {
      await authService.ensureAuthenticated(request, reply);
    } catch {
      return;
    }
    const parsedBody = newConversationBodySchema.safeParse(request.body ?? {});
    if (!parsedBody.success) {
      reply.code(400).send({ error: 'Invalid bind payload.', details: parsedBody.error.flatten() });
      return;
    }
    const parsedParams = parseProjectProviderParams(request.params, reply);
    if (!parsedParams) {
      return;
    }
    const { projectSlug, provider: providerId } = parsedParams;
    if (!providerLaneEnabled(providerId, structuredProviders, reply)) {
      return;
    }
    const project = await projectService.getProjectBySlug(projectSlug);
    if (!project) {
      reply.code(404).send({ error: 'Project not found.' });
      return;
    }
    const provider = providerRegistry.get(providerId);
    const providerSettings = projectService.getMergedProviderSettings(project, providerId);
    if (!providerSettings.enabled) {
      reply.code(404).send({ error: 'Provider is disabled for this project.' });
      return;
    }
    // A bound pending chat is reused.
    const existingPending = db.pendingConversations.list()
      .find((candidate) => candidate.projectSlug === projectSlug && candidate.provider === providerId && candidate.isBound);
    const existingSession = existingPending?.boundSessionId ? sessions.getSessionById(existingPending.boundSessionId) : undefined;
    if (existingPending && existingSession?.shouldRestore) {
      const liveSession = await sessions.ensureSession(existingSession.id);
      if (liveSession) {
        return { session: liveSession, conversationRef: liveSession.conversationRef };
      }
      const refreshedSession = sessions.getSessionById(existingSession.id);
      if (refreshedSession?.shouldRestore) {
        if (refreshedSession.conversationRef === existingPending.ref && refreshedSession.conversationRef.startsWith('pending:')) {
          clearUnrestorablePendingBinding(db, existingPending, refreshedSession);
        } else {
          reply.code(409).send({ error: 'Existing pending conversation is still bound but could not be restored.' });
          return;
        }
      }
    }
    const pendingRef = `pending:${randomUUID()}`;
    const pendingConversation: ConversationSummary = {
      ref: pendingRef,
      kind: 'pending',
      projectSlug,
      provider: providerId,
      title: `New ${PROVIDER_NAMES[providerId]} conversation`,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      isBound: false,
      degraded: false,
      // A generated title replaces the placeholder after the first human message.
      rawMetadata: { pending: true, titleGeneration: TITLE_GENERATION_AWAITING_MESSAGE },
    };
    // The native id is known at bind time, so the session manager adopts this alias immediately.
    db.pendingConversations.put(pendingConversation);
    try {
      const session = await sessions.bindConversation({
        project,
        provider,
        conversationRef: pendingRef,
        title: pendingConversation.title,
        kind: 'pending',
        // A new chat started from the UI picks its model per message (Auto).
        ...profilePatch(providerId, 'auto'),
      });
      // An adopted alias already points at the native conversation; do not overwrite that record.
      if (typeof db.pendingConversations.get(pendingRef)?.rawMetadata?.adoptedConversationRef !== 'string') {
        db.pendingConversations.put({ ...pendingConversation, boundSessionId: session.id, isBound: true });
      }
      return { session, conversationRef: session.conversationRef };
    } catch (error) {
      db.pendingConversations.delete(pendingRef);
      if (error instanceof StructuredSessionDisabledError) {
        reply.code(400).send({ error: error.message });
        return;
      }
      throw error;
    }
  });

  app.post('/api/conversations/:projectSlug/:provider/:conversationRef/bind', async (request, reply) => {
    try {
      await authService.ensureAuthenticated(request, reply);
    } catch {
      return;
    }
    const parsedBody = bindConversationBodySchema.safeParse(request.body ?? {});
    if (!parsedBody.success) {
      reply.code(400).send({ error: 'Invalid bind payload.', details: parsedBody.error.flatten() });
      return;
    }
    const parsedParams = parseConversationParams(request.params, reply);
    if (!parsedParams) {
      return;
    }
    const { projectSlug, provider: providerId, conversationRef } = parsedParams;
    if (!providerLaneEnabled(providerId, structuredProviders, reply)) {
      return;
    }
    const project = await projectService.getProjectBySlug(projectSlug);
    if (!project) {
      reply.code(404).send({ error: 'Project not found.' });
      return;
    }
    const provider = providerRegistry.get(providerId);
    const providerSettings = projectService.getMergedProviderSettings(project, providerId);
    if (!providerSettings.enabled) {
      reply.code(404).send({ error: 'Provider is disabled for this project.' });
      return;
    }
    const pendingSummary = db.pendingConversations.get(conversationRef);
    const adoptedConversationRef = resolveAdoptedConversationRef(pendingSummary);
    const resolvedConversationRef = adoptedConversationRef ?? conversationRef;
    const cached = db.conversationIndex.get(projectSlug, providerId, resolvedConversationRef);
    const providerConversation = cached?.transcriptPath
      ? null
      : await provider.getConversation(project, resolvedConversationRef, providerSettings);
    const bindableSummary = cached ?? providerConversation?.summary;
    if (providerConversation) {
      db.conversationIndex.upsert(providerConversation.summary);
      eventBus.emit({
        type: 'conversation.index-updated', projectSlug, provider: providerId,
        conversationRef: resolvedConversationRef, timestamp: nowIso(),
      });
    }
    const existingSession = sessions.getSessionByConversation(projectSlug, providerId, resolvedConversationRef)
      ?? (
        pendingSummary?.boundSessionId
          ? sessions.getSessionById(pendingSummary.boundSessionId)
          : undefined
      );
    if (!parsedBody.data.force) {
      if (existingSession?.shouldRestore) {
        const liveSession = await sessions.ensureSession(existingSession.id);
        if (liveSession) {
          return { session: liveSession };
        }
        const refreshedSession = sessions.getSessionById(existingSession.id);
        if (refreshedSession?.shouldRestore) {
          reply.code(409).send({
            error: pendingSummary
              ? 'Pending conversation is already bound but could not be restored.'
              : 'Conversation is already bound but could not be restored.',
          });
          return;
        }
      }
    }
    if (!bindableSummary) {
      reply.code(404).send({ error: 'Conversation not indexed.' });
      return;
    }
    if (
      providerId === 'claude'
      && bindableSummary.kind === 'history'
      && !existingSession?.shouldRestore
      && !db.conversationIndex.get(projectSlug, providerId, resolvedConversationRef)?.lastClosedAt
      && parsedBody.data.confirmExternalHandoff !== true
    ) {
      reply.code(409).send({
        error: 'Confirm that the Claude chat is stopped outside Agent Console before moving it here.',
      });
      return;
    }
    if (parsedBody.data.force) {
      if (existingSession) {
        await sessions.releaseSession(existingSession.id);
      }
    }
    try {
      const session = await sessions.bindConversation({
        project,
        provider,
        conversationRef: resolvedConversationRef,
        title: bindableSummary.title,
        kind: 'history',
        initialPrompt: parsedBody.data.initialPrompt,
        codexProfile: providerId === 'codex' ? existingSession?.codexProfile : undefined,
        grokProfile: providerId === 'grok' ? existingSession?.grokProfile : undefined,
        vibeProfile: providerId === 'vibe' ? existingSession?.vibeProfile : undefined,
      });
      return { session };
    } catch (error) {
      if (error instanceof StructuredSessionDisabledError) {
        reply.code(400).send({ error: error.message });
        return;
      }
      throw error;
    }
  });

  app.put('/api/conversations/:projectSlug/:provider/:conversationRef/title', async (request, reply) => {
    try {
      await authService.ensureAuthenticated(request, reply);
    } catch {
      return;
    }
    const parsedParams = parseConversationParams(request.params, reply);
    if (!parsedParams) {
      return;
    }
    const { projectSlug, provider: providerId, conversationRef } = parsedParams;
    const parsedBody = renameConversationBodySchema.safeParse(request.body);
    if (!parsedBody.success) {
      reply.code(400).send({ error: 'Invalid conversation title.', details: parsedBody.error.flatten() });
      return;
    }
    const project = await projectService.getProjectBySlug(projectSlug);
    if (!project) {
      reply.code(404).send({ error: 'Project not found.' });
      return;
    }

    const pendingSummary = db.pendingConversations.get(conversationRef);
    const adoptedConversationRef = resolveAdoptedConversationRef(pendingSummary);
    const resolvedConversationRef = adoptedConversationRef ?? conversationRef;
    const historySummary = db.conversationIndex.get(projectSlug, providerId, resolvedConversationRef);
    const summary = adoptedConversationRef ? (historySummary ?? pendingSummary) : (pendingSummary ?? historySummary);
    if (!summary) {
      reply.code(404).send({ error: 'Conversation not found.' });
      return;
    }

    saveConversationTitle(db, eventBus, {
      projectSlug,
      provider: providerId,
      conversationRef: resolvedConversationRef,
      title: parsedBody.data.title.trim(),
    });

    const updatedConversation = resolvedConversationRef.startsWith('pending:')
      ? db.pendingConversations.get(resolvedConversationRef)
      : db.conversationIndex.get(projectSlug, providerId, resolvedConversationRef);

    if (!updatedConversation) {
      reply.code(500).send({ error: 'Updated conversation could not be loaded.' });
      return;
    }

    return { conversation: updatedConversation };
  });
}
