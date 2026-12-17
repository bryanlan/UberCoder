import type { FastifyInstance } from 'fastify';
import {
  HISTORY_CHANGED_CODE,
  PROVIDERS,
  type ConversationSummary,
  type ProviderId,
  type TreeResponse,
} from '@agent-console/shared';
import { z } from 'zod';
import { nowIso } from '../lib/time.js';
import {
  createCachedJsonRepresentation,
  sendCachedJsonResponse,
  sendJsonResponse,
  type CachedJsonRepresentation,
} from '../lib/json-response.js';
import { AuthService } from '../security/auth-service.js';
import {
  IndexingService,
  InvalidHistoryCursorError,
  StaleHistoryCursorError,
} from '../indexing/indexing-service.js';
import { SessionManager } from '../sessions/session-manager.js';

export const RECENT_AUTO_TRACK_WINDOW_MS = 8 * 60 * 60 * 1000;

const refreshProjectsBodySchema = z.object({
  autoTrackRecent: z.boolean().optional(),
  projectSlug: z.string().min(1).optional(),
  providerId: z.enum(PROVIDERS).optional(),
}).refine(
  ({ projectSlug, providerId }) => Boolean(projectSlug) === Boolean(providerId),
  { message: 'projectSlug and providerId must be provided together.' },
);

const historyParamsSchema = z.object({
  projectSlug: z.string().min(1),
});

const historyQuerySchema = z.object({
  provider: z.enum(PROVIDERS),
  cursor: z.string().min(1).max(512).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export function findRecentUnboundConversations(
  tree: Pick<TreeResponse, 'projects'>,
  nowMs = Date.now(),
): ConversationSummary[] {
  const cutoffMs = nowMs - RECENT_AUTO_TRACK_WINDOW_MS;
  return tree.projects.flatMap((project) => (
    (['codex'] as const).flatMap((provider) => (
      project.providers[provider].conversations.filter((conversation) => {
        if (conversation.kind !== 'history' || conversation.isBound || conversation.degraded) {
          return false;
        }
        const activityMs = Date.parse(conversation.updatedAt);
        return Number.isFinite(activityMs) && activityMs >= cutoffMs && activityMs <= nowMs;
      })
    ))
  ));
}

export async function registerProjectRoutes(
  app: FastifyInstance,
  authService: AuthService,
  indexing: IndexingService,
  sessions: SessionManager,
  structuredProviders: readonly ProviderId[],
): Promise<void> {
  const TREE_OBSERVATION_INTERVAL_MS = 5_000;
  const TREE_OBSERVATION_DEFER_MS = 60_000;
  let lastTreeObservationCompletedAt = 0;
  let treeObservationPromise: Promise<void> | undefined;
  let treeObservationTimer: NodeJS.Timeout | undefined;
  let cachedTree: { revision: string; representation: CachedJsonRepresentation } | undefined;

  // The tree tells the web which providers can run conversations (their lane is enabled), so it offers New conversation only for those.
  function withStructuredProviders(tree: Omit<TreeResponse, 'structuredProviders'>): TreeResponse {
    return { ...tree, structuredProviders: [...structuredProviders] };
  }

  function getCachedTreeRepresentation(): CachedJsonRepresentation {
    const revision = typeof indexing.getTreeRevisionKey === 'function'
      ? indexing.getTreeRevisionKey(structuredProviders)
      : undefined;
    if (revision !== undefined && cachedTree && cachedTree.revision === revision) {
      return cachedTree.representation;
    }
    const payload = withStructuredProviders(indexing.getTree({ history: 'window' }));
    const representation = createCachedJsonRepresentation(payload, 'tree');
    if (revision !== undefined) {
      cachedTree = { revision, representation };
    }
    return representation;
  }

  function maybeObserveSessionsForTree(): void {
    if (treeObservationPromise || treeObservationTimer) {
      return;
    }

    if (Date.now() - lastTreeObservationCompletedAt < TREE_OBSERVATION_INTERVAL_MS) {
      return;
    }

    treeObservationTimer = setTimeout(() => {
      treeObservationTimer = undefined;
      const currentObservation = sessions.observeSessions()
        .then(() => {
          lastTreeObservationCompletedAt = Date.now();
        })
        .catch((error) => {
          app.log.warn({ err: error }, 'Failed to observe live sessions for project tree refresh.');
        })
        .finally(() => {
          if (treeObservationPromise === currentObservation) {
            treeObservationPromise = undefined;
          }
        });
      treeObservationPromise = currentObservation;
    }, TREE_OBSERVATION_DEFER_MS);
  }

  app.get('/api/projects/tree', async (request, reply) => {
    try {
      await authService.ensureAuthenticated(request, reply, false);
    } catch {
      return;
    }
    maybeObserveSessionsForTree();
    const representation = getCachedTreeRepresentation();
    return sendCachedJsonResponse(request, reply, representation, {
      cacheControl: 'private, no-cache',
      allowNotModified: true,
    });
  });

  app.get('/api/projects/:projectSlug/history', async (request, reply) => {
    try {
      await authService.ensureAuthenticated(request, reply, false);
    } catch {
      return;
    }
    const parsedParams = historyParamsSchema.safeParse(request.params);
    if (!parsedParams.success) {
      reply.code(400).send({ error: 'Invalid project history route.', details: parsedParams.error.flatten() });
      return;
    }
    const parsedQuery = historyQuerySchema.safeParse(request.query ?? {});
    if (!parsedQuery.success) {
      reply.code(400).send({ error: 'Invalid project history query.', details: parsedQuery.error.flatten() });
      return;
    }
    try {
      const page = indexing.getProjectProviderHistoryPage(
        parsedParams.data.projectSlug,
        parsedQuery.data.provider,
        {
          cursor: parsedQuery.data.cursor,
          limit: parsedQuery.data.limit,
        },
      );
      if (!page) {
        reply.code(404).send({ error: 'Project not found.' });
        return;
      }
      return sendJsonResponse(request, reply, page, {
        cacheControl: 'private, no-store',
      });
    } catch (error) {
      if (error instanceof InvalidHistoryCursorError) {
        reply.code(400).send({ error: error.message });
        return;
      }
      if (error instanceof StaleHistoryCursorError) {
        reply.code(409).send({ error: error.message, code: HISTORY_CHANGED_CODE });
        return;
      }
      throw error;
    }
  });

  app.post('/api/projects/refresh', async (request, reply) => {
    try {
      await authService.ensureAuthenticated(request, reply);
    } catch {
      return;
    }
    const parsedBody = refreshProjectsBodySchema.safeParse(request.body ?? {});
    if (!parsedBody.success) {
      reply.code(400).send({ error: 'Invalid project refresh payload.', details: parsedBody.error.flatten() });
      return;
    }
    if (parsedBody.data.projectSlug && parsedBody.data.providerId) {
      await indexing.refreshProjectProvider(parsedBody.data.projectSlug, parsedBody.data.providerId);
    } else {
      await indexing.refreshAll();
    }
    if (parsedBody.data.autoTrackRecent === true) {
      const autoTrackedAt = nowIso();
      const autoTrackResult = await sessions.autoTrackConversations(
        findRecentUnboundConversations(indexing.getTree(), Date.parse(autoTrackedAt)),
        autoTrackedAt,
      );
      if (autoTrackResult.failed.length > 0) {
        app.log.warn({
          attempted: autoTrackResult.attempted,
          tracked: autoTrackResult.tracked.length,
          failures: autoTrackResult.failed,
        }, 'Project refresh completed with recent-conversation auto-track failures.');
      }
    }
    const representation = getCachedTreeRepresentation();
    return sendCachedJsonResponse(request, reply, representation, {
      cacheControl: 'private, no-cache',
      allowNotModified: false,
    });
  });

  app.addHook('onClose', async () => {
    clearTimeout(treeObservationTimer);
  });
}
