import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  compareConversationPlacement,
  PROVIDERS,
  type ConversationHistoryPage,
  type ConversationSummary,
  type ProjectSummary,
  type ProviderHistoryWindow,
  type ProviderId,
  type TreeBoundSession,
  type TreeConversation,
  type TreeResponse,
} from '@agent-console/shared';
import type { ConfigService, MergedProviderSettings } from '../config/service.js';
import { AppDatabase, pickPreferredConversation, type ConversationSearchIndexChunk, type ConversationSearchStateRow } from '../db/database.js';
import type { ProviderTreeSummarySnapshot } from '../db/repos/conversation-index.js';
import { listFilesRecursive, pathExists, statFileSafe } from '../providers/file-utils.js';
import { buildSyntheticConversationFromSession } from '../lib/conversation-summary.js';
import { loadProviderConversationFromSummary, resolveProviderTranscriptPath } from '../lib/provider-conversation-cache.js';
import { nowIso } from '../lib/time.js';
import { ProjectService, type ActiveProject } from '../projects/project-service.js';
import { ProviderRegistry } from '../providers/registry.js';
import { CodexProvider } from '../providers/codex-provider.js';
import { AntigravityProvider } from '../providers/antigravity-provider.js';
import {
  ANTIGRAVITY_COMPACT_TRANSCRIPT_FILENAME,
  ANTIGRAVITY_FULL_TRANSCRIPT_FILENAME,
  antigravityBrainRoot,
  antigravityMetadataPath,
  antigravityTranscriptPath,
  readAntigravityMetadataMap,
  resolveAntigravityTranscriptPath,
  type AntigravityConversationMeta,
} from '../providers/antigravity-store.js';
import { conversationBelongsToProject } from '../providers/transcripts/base.js';
import { getClaudeProjectTranscriptRoots } from '../providers/claude-provider.js';
import { TranscriptDirectoryWatcher } from './transcript-directory-watcher.js';
import { RealtimeEventBus } from '../realtime/event-bus.js';
import { isTreeVisibleBoundSession } from '../lib/bound-session-state.js';
import { TRANSCRIPT_PARSER_VERSION, type ProviderAdapter } from '../providers/types.js';
import { buildConversationSearchChunks } from '../search/conversation-search.js';
import { agentControlledByConversation, stampAgentControlledConversations } from '../lib/agent-controlled.js';
import { isBoundSessionVisibleInDiscovery, isConversationVisibleInDiscovery } from '../lib/conversation-visibility.js';
import type { CoordinationTelemetryRecord } from '../coordination/telemetry.js';

const PROVIDER_ROOT_DISCOVERY_REFRESH_DELAY_MS = 750;
const SEARCH_INDEX_WRITE_PAUSE_MS = 5;
const CODEX_NEW_FILE_INDEX_DELAY_MS = 2_000;
// A running Codex chat appends to its file on every step, and a large one takes seconds to parse.
// A write schedules one index this long after it; writes in the meantime join that index.
const CODEX_CHANGED_FILE_INDEX_DELAY_MS = 20_000;
// A growing chat is re-indexed at most this often, so its search rows trail it by up to this long.
const CODEX_CHANGED_FILE_MIN_INTERVAL_MS = 10 * 60_000;
// Before its first message a chat's title is a placeholder, so it is re-indexed sooner. An
// agent-launched chat opens with a launch prompt, not a person's message, and stays on this interval.
const CODEX_UNTITLED_FILE_MIN_INTERVAL_MS = 2 * 60_000;
const ANTIGRAVITY_NEW_FILE_INDEX_DELAY_MS = 2_000;
const ANTIGRAVITY_CHANGED_FILE_INDEX_DELAY_MS = 20_000;
const ANTIGRAVITY_CHANGED_FILE_MIN_INTERVAL_MS = 2 * 60_000;
const ANTIGRAVITY_UNTITLED_FILE_MIN_INTERVAL_MS = 30_000;
const ANTIGRAVITY_METADATA_REFRESH_DELAY_MS = 2_000;

type SearchUpdate = { chunks: ConversationSearchIndexChunk[]; state: ConversationSearchStateRow };
type CodexProjectGroup = { sessionsRoot: string; settings: MergedProviderSettings; projects: ActiveProject[] };
type AntigravityProjectGroup = {
  discoveryRoot: string;
  brainRoot: string;
  metadataPath: string;
  settings: MergedProviderSettings;
  projects: ActiveProject[];
};

const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));
const pauseBetweenWrites = () => new Promise<void>((resolve) => setTimeout(resolve, SEARCH_INDEX_WRITE_PAUSE_MS));

function searchParserVersionKey(projectSlug: string, providerId: ProviderId): string {
  return `searchParserVersion:${projectSlug}:${providerId}`;
}

export function getProviderTranscriptWatchPaths(providerId: ProviderId, discoveryRoot: string): string[] {
  if (providerId === 'codex') {
    return [
      path.join(discoveryRoot, 'sessions'),
      path.join(discoveryRoot, 'history.jsonl'),
    ];
  }
  if (providerId === 'grok') return [path.join(discoveryRoot, 'sessions')];
  if (providerId === 'vibe') return [path.join(discoveryRoot, 'logs', 'session', 'unified')];
  if (providerId === 'antigravity') return [
    path.join(discoveryRoot, 'brain'),
    path.join(discoveryRoot, 'cache', 'conversation_metadata.json'),
  ];

  return [
    path.join(discoveryRoot, 'projects'),
    path.join(discoveryRoot, 'history.jsonl'),
  ];
}

const TRANSCRIPT_WATCH_SKIPPED_DIRECTORIES = new Set(['node_modules', '.git', 'dist', 'build']);

function isInsideOrEqual(root: string, candidate: string): string[] | undefined {
  const relative = path.relative(root, candidate);
  if (relative === '') return [];
  if (relative.startsWith('..') || path.isAbsolute(relative)) return undefined;
  return relative.split(path.sep);
}

const TRANSCRIPT_WATCH_DEPTH = 4;

/**
 * Decides what the transcript watcher looks at. It watches folders, one inotify watch each, and the
 * user-wide limit is shared with every other program, so it skips folders no file event handler
 * reads: under an Antigravity `brain/` root only `<session>/.system_generated/logs` is descended
 * (the per-step, scratch and upload folders beside it run to tens of thousands), and dependency,
 * version-control and build folders are skipped everywhere. Only `.jsonl` transcripts and
 * Antigravity's `conversation_metadata.json` report events.
 */
export function createTranscriptWatchFilter(input: {
  watchPaths: string[];
  antigravityBrainRoots: string[];
}): { skipDirectory: (directory: string) => boolean; includeFile: (file: string) => boolean } {
  const skipDirectory = (directory: string): boolean => {
    for (const brainRoot of input.antigravityBrainRoots) {
      const parts = isInsideOrEqual(brainRoot, directory);
      if (!parts || parts.length === 0) continue;
      if (parts.length === 1) return false;
      if (parts[1] !== '.system_generated') return true;
      if (parts.length === 2) return false;
      return parts[2] !== 'logs' || parts.length > 3;
    }
    for (const watchPath of input.watchPaths) {
      const parts = isInsideOrEqual(watchPath, directory);
      if (!parts) continue;
      return parts.some((part) => TRANSCRIPT_WATCH_SKIPPED_DIRECTORIES.has(part));
    }
    return false;
  };
  const includeFile = (file: string): boolean => {
    const name = path.basename(file);
    return name.endsWith('.jsonl') || name === 'conversation_metadata.json';
  };
  return { skipDirectory, includeFile };
}

export const DESKTOP_INITIAL_UNBOUND_PER_PROVIDER = 2;
export const MOBILE_INITIAL_UNBOUND_PER_PROJECT = 50;

export class InvalidHistoryCursorError extends Error {
  constructor(message = 'Invalid history cursor.') {
    super(message);
    this.name = 'InvalidHistoryCursorError';
  }
}

export class StaleHistoryCursorError extends Error {
  constructor(message = 'Conversation history changed while paging.') {
    super(message);
    this.name = 'StaleHistoryCursorError';
  }
}

interface EncodedHistoryCursor {
  v: 1;
  projectSlug: string;
  provider: ProviderId;
  revision: string;
  offset: number;
}

function encodeHistoryCursor(cursor: EncodedHistoryCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function decodeHistoryCursor(raw: string, projectSlug: string, provider: ProviderId): EncodedHistoryCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw new InvalidHistoryCursorError();
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new InvalidHistoryCursorError();
  }
  const candidate = parsed as Record<string, unknown>;
  if (
    candidate.v !== 1
    || candidate.projectSlug !== projectSlug
    || candidate.provider !== provider
    || typeof candidate.revision !== 'string'
    || candidate.revision.length === 0
    || typeof candidate.offset !== 'number'
    || !Number.isSafeInteger(candidate.offset)
    || candidate.offset < 0
  ) {
    throw new InvalidHistoryCursorError();
  }
  return {
    v: 1,
    projectSlug,
    provider,
    revision: candidate.revision,
    offset: candidate.offset,
  };
}

function computeRemainingHistoryRevision(items: readonly TreeConversation[]): string {
  const hash = createHash('sha256');
  for (const item of items) {
    hash.update(item.ref);
    hash.update('\0');
    hash.update(item.title);
    hash.update('\0');
    hash.update(item.excerpt ?? '');
    hash.update('\0');
    hash.update(item.createdAt ?? '');
    hash.update('\0');
    hash.update(item.updatedAt);
    hash.update('\0');
    hash.update(item.degraded ? '1' : '0');
    hash.update('\0');
    hash.update(item.agentControlled?.launcherName ?? '');
    hash.update('\n');
  }
  return hash.digest('base64url').slice(0, 16);
}

const PROVIDER_LABELS: Record<ProviderId, string> = {
  codex: 'Codex',
  claude: 'Claude',
  grok: 'Grok',
  vibe: 'Mistral Vibe',
  antigravity: 'Antigravity',
};

function compareConversationTreeOrder(a: ConversationSummary, b: ConversationSummary): number {
  return compareConversationPlacement(a, b);
}

export function getProviderTranscriptRefreshDelay(
  providerId: ProviderId,
  eventName: string,
  changedPath: string,
): number | undefined {
  const shouldRefresh = eventName === 'add'
    || eventName === 'unlink'
    || ((providerId === 'claude' || providerId === 'antigravity') && eventName === 'change');
  if (shouldRefresh && (changedPath.endsWith('.jsonl') || (providerId === 'antigravity' && changedPath.endsWith('conversation_metadata.json')))) {
    return PROVIDER_ROOT_DISCOVERY_REFRESH_DELAY_MS;
  }

  return undefined;
}

/** How long to wait before indexing one Codex transcript after a file event; undefined when the event needs no index. */
export function getCodexTranscriptIndexDelay(eventName: string, changedPath: string): number | undefined {
  if (!changedPath.endsWith('.jsonl')) return undefined;
  if (eventName === 'add') return CODEX_NEW_FILE_INDEX_DELAY_MS;
  if (eventName === 'change') return CODEX_CHANGED_FILE_INDEX_DELAY_MS;
  return undefined;
}

/** How long to wait before indexing one Antigravity transcript or metadata file after a file event. */
export function getAntigravityTranscriptIndexDelay(eventName: string, changedPath: string): number | undefined {
  if (eventName !== 'add' && eventName !== 'change') return undefined;
  const base = path.basename(changedPath);
  if (base === 'conversation_metadata.json') return ANTIGRAVITY_METADATA_REFRESH_DELAY_MS;
  if (base !== ANTIGRAVITY_FULL_TRANSCRIPT_FILENAME && base !== ANTIGRAVITY_COMPACT_TRANSCRIPT_FILENAME) return undefined;
  return eventName === 'add' ? ANTIGRAVITY_NEW_FILE_INDEX_DELAY_MS : ANTIGRAVITY_CHANGED_FILE_INDEX_DELAY_MS;
}

function antigravitySessionIdFromTranscriptPath(brainRoot: string, filePath: string): string | undefined {
  const relativePath = path.relative(brainRoot, filePath);
  if (!relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath)) return undefined;
  const parts = relativePath.split(path.sep);
  if (parts.length !== 4) return undefined;
  const [sessionId, sysDir, logsDir, fileName] = parts;
  if (!sessionId || sessionId.startsWith('.') || sysDir !== '.system_generated' || logsDir !== 'logs') return undefined;
  if (fileName !== ANTIGRAVITY_FULL_TRANSCRIPT_FILENAME && fileName !== ANTIGRAVITY_COMPACT_TRANSCRIPT_FILENAME) return undefined;
  return sessionId;
}

export class IndexingService {
  private watchers: TranscriptDirectoryWatcher[] = [];
  private refreshTimer?: NodeJS.Timeout;
  private refreshDueAt?: number;
  private readonly scopedRefreshTimers = new Map<string, NodeJS.Timeout>();
  private readonly codexFileTimers = new Map<string, NodeJS.Timeout>();
  /** When each Codex transcript was last indexed, and the shortest wait before its next growth index. */
  private readonly codexFileIndexedAt = new Map<string, { at: number; minIntervalMs: number }>();
  private readonly antigravityFileTimers = new Map<string, NodeJS.Timeout>();
  private readonly antigravityFileIndexedAt = new Map<string, { at: number; minIntervalMs: number }>();
  private readonly antigravityMetadataTimers = new Map<string, NodeJS.Timeout>();
  private stopped = false;
  private codexGroupsCache?: { projects: ActiveProject[]; groups: CodexProjectGroup[] };
  private antigravityGroupsCache?: { projects: ActiveProject[]; groups: AntigravityProjectGroup[] };
  private projectCache: Awaited<ReturnType<ProjectService['listActiveProjects']>> = [];
  private projectCacheRevision = 0;
  private readonly providerHistoryCache = new Map<string, {
    revision: number;
    dataVersion: number;
    snapshot: ProviderTreeSummarySnapshot;
  }>();
  private watchConfigSignature?: string;
  private refreshPromise?: Promise<void>;
  private fullRefreshPromise?: Promise<void>;
  private refreshGeneration = 0;

  constructor(
    private readonly configService: ConfigService,
    private readonly projectService: ProjectService,
    private readonly providerRegistry: ProviderRegistry,
    private readonly db: AppDatabase,
    private readonly eventBus: RealtimeEventBus,
    private readonly observeSearchStep?: (measurement: CoordinationTelemetryRecord) => void,
  ) {}

  async start(): Promise<void> {
    await this.syncWatchers();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const timer of this.codexFileTimers.values()) {
      clearTimeout(timer);
    }
    this.codexFileTimers.clear();
    for (const timer of this.antigravityFileTimers.values()) {
      clearTimeout(timer);
    }
    this.antigravityFileTimers.clear();
    for (const timer of this.antigravityMetadataTimers.values()) {
      clearTimeout(timer);
    }
    this.antigravityMetadataTimers.clear();
    clearTimeout(this.refreshTimer);
    this.refreshTimer = undefined;
    this.refreshDueAt = undefined;
    for (const timer of this.scopedRefreshTimers.values()) {
      clearTimeout(timer);
    }
    this.scopedRefreshTimers.clear();
    await Promise.all(this.watchers.map((watcher) => watcher.close()));
    this.watchers = [];
  }

  scheduleRefresh(delayMs = 750): void {
    const dueAt = Date.now() + delayMs;
    if (this.refreshTimer && this.refreshDueAt !== undefined && this.refreshDueAt <= dueAt) {
      return;
    }

    clearTimeout(this.refreshTimer);
    this.refreshDueAt = dueAt;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      this.refreshDueAt = undefined;
      void this.loadProjectMetadata().catch(() => {
        // Provider file notifications are advisory; the next metadata refresh can retry.
      });
    }, Math.max(0, dueAt - Date.now()));
  }

  scheduleProjectProviderRefresh(projectSlug: string, providerId: ProviderId, delayMs = 750): void {
    const key = `${projectSlug}:${providerId}`;
    const existing = this.scopedRefreshTimers.get(key);
    if (existing) {
      clearTimeout(existing);
    }
    const timer = setTimeout(() => {
      this.scopedRefreshTimers.delete(key);
      void this.refreshProjectProvider(projectSlug, providerId).catch(() => {
        // Provider file notifications are advisory; the next event can retry discovery.
      });
    }, Math.max(0, delayMs));
    this.scopedRefreshTimers.set(key, timer);
  }

  async refreshAll(): Promise<void> {
    if (this.fullRefreshPromise) {
      await this.fullRefreshPromise;
      return;
    }

    const fullRefresh = this.enqueueRefresh(() => this.performRefreshAll());
    const tracked = fullRefresh.finally(() => {
      if (this.fullRefreshPromise === tracked) {
        this.fullRefreshPromise = undefined;
      }
    });
    this.fullRefreshPromise = tracked;
    await tracked;
  }

  async refreshProjectProvider(projectSlug: string, providerId: ProviderId): Promise<void> {
    await this.enqueueRefresh(() => this.performProjectProviderRefresh(projectSlug, providerId));
  }

  private async enqueueRefresh(operation: () => Promise<void>): Promise<void> {
    const predecessor = this.refreshPromise ?? Promise.resolve();
    const queued = predecessor.then(operation);
    const tracked = queued.then(
      () => {
        if (this.refreshPromise === tracked) {
          this.refreshPromise = undefined;
        }
      },
      () => {
        if (this.refreshPromise === tracked) {
          this.refreshPromise = undefined;
        }
      },
    );
    this.refreshPromise = tracked;
    await queued;
  }

  private async performRefreshAll(): Promise<void> {
    this.refreshGeneration += 1;
    const projects = await this.projectService.listActiveProjects();
    this.setProjectCache(projects);
    this.persistProjectMetadata(projects);
    for (const providerId of PROVIDERS) {
      const provider = this.providerRegistry.get(providerId);
      if (providerId === 'codex' && provider instanceof CodexProvider) {
        await this.refreshCodexProjects(projects, provider);
        continue;
      }

      for (const project of projects) {
        const settings = this.projectService.getMergedProviderSettings(project, providerId);
        if (!settings.enabled) {
          this.db.conversationIndex.replace(project.slug, providerId, []);
          this.db.searchIndex.replace(project.slug, providerId, []);
          continue;
        }
        const conversations = await provider.listConversations(project, settings);
        this.db.conversationIndex.replace(project.slug, providerId, conversations);
        await this.replaceSearchIndex(project, providerId, provider, settings, conversations);
      }
    }
    const timestamp = nowIso();
    this.db.meta.set('lastIndexedAt', timestamp);
    this.eventBus.emit({ type: 'conversation.index-updated', timestamp });
    await this.syncWatchers();
  }

  private async performProjectProviderRefresh(projectSlug: string, providerId: ProviderId): Promise<void> {
    this.refreshGeneration += 1;
    const projects = await this.projectService.listActiveProjects();
    this.setProjectCache(projects);
    this.persistProjectMetadata(projects);
    const project = projects.find((candidate) => candidate.slug === projectSlug);
    if (!project) {
      return;
    }

    const settings = this.projectService.getMergedProviderSettings(project, providerId);
    if (!settings.enabled) {
      this.db.conversationIndex.replace(project.slug, providerId, []);
      this.db.searchIndex.replace(project.slug, providerId, []);
    } else {
      const provider = this.providerRegistry.get(providerId);
      if (providerId === 'codex' && provider instanceof CodexProvider) {
        await this.refreshCodexProjects([project], provider);
      } else {
        const conversations = await provider.listConversations(project, settings);
        this.db.conversationIndex.replace(project.slug, providerId, conversations);
        await this.replaceSearchIndex(project, providerId, provider, settings, conversations);
      }
    }

    const timestamp = nowIso();
    this.db.meta.set('lastIndexedAt', timestamp);
    // Scoped: listeners re-check only this project's sessions of this provider, not every live session.
    this.eventBus.emit({ type: 'conversation.index-updated', projectSlug, provider: providerId, timestamp });
    await this.syncWatchers();
  }

  /** Combined revision token covering project config, DB tree tables, and enabled structured providers. */
  getTreeRevisionKey(structuredProviders: readonly ProviderId[]): string {
    return `${this.projectCacheRevision}:${this.db.getTreeDataRevision()}:${structuredProviders.join(',')}`;
  }

  private setProjectCache(projects: ActiveProject[]): void {
    this.projectCache = projects;
    this.projectCacheRevision += 1;
  }

  private getProviderHistorySnapshot(projectSlug: string, provider: ProviderId): ProviderTreeSummarySnapshot {
    const key = `${projectSlug}\0${provider}`;
    const revision = this.db.getProviderHistoryRevision(projectSlug, provider);
    const dataVersion = this.db.getExternalDataVersion();
    const cached = this.providerHistoryCache.get(key);
    if (cached && cached.revision === revision && cached.dataVersion === dataVersion) {
      return cached.snapshot;
    }
    const snapshot = this.db.conversationIndex.listTreeSummariesForProvider(projectSlug, provider);
    this.providerHistoryCache.set(key, { revision, dataVersion, snapshot });
    return snapshot;
  }

  private buildWindowedProjectState(
    project: ActiveProject,
    activeSessionsByProject: Map<string, TreeBoundSession[]>,
    pendingByProject: Map<string, TreeConversation[]>,
    pendingHiddenRefs: ReadonlySet<string>,
    agentMarksByKey: ReadonlyMap<string, { launcherName: string }>,
  ): {
    projectSummary: ProjectSummary;
    visibleSessions: TreeBoundSession[];
    remainingByProvider: Record<ProviderId, { items: TreeConversation[]; history: ProviderHistoryWindow }>;
  } {
    const snapshots = {} as Record<ProviderId, ProviderTreeSummarySnapshot>;
    const visibleRefsByProvider = {} as Record<ProviderId, Set<string>>;
    for (const providerId of PROVIDERS) {
      const snapshot = this.getProviderHistorySnapshot(project.slug, providerId);
      snapshots[providerId] = snapshot;
      visibleRefsByProvider[providerId] = new Set(snapshot.visible.map((item) => item.ref));
    }

    const projectPending = pendingByProject.get(project.slug) ?? [];
    const pendingByRef = new Map(projectPending.map((item) => [item.ref, item]));

    const rawProjectSessions = activeSessionsByProject.get(project.slug) ?? [];
    const visibleSessions = rawProjectSessions.filter((session) => {
      if (!isTreeVisibleBoundSession(session)) return false;
      if (session.conversationRef.startsWith('pending:')) {
        if (pendingHiddenRefs.has(session.conversationRef)) return false;
        const unadopted = pendingByRef.get(session.conversationRef);
        if (unadopted) return true;
        const storedPending = this.db.pendingConversations.get(session.conversationRef);
        return isConversationVisibleInDiscovery(storedPending ?? {
          title: session.title ?? 'Live session',
          provider: session.provider,
        });
      }
      const providerSnapshot = snapshots[session.provider];
      if (providerSnapshot.hiddenRefs.has(session.conversationRef)) return false;
      if (visibleRefsByProvider[session.provider].has(session.conversationRef)) return true;
      return isConversationVisibleInDiscovery({
        title: session.title ?? 'Live session',
        provider: session.provider,
      });
    });
    const visibleSessionIds = new Set(visibleSessions.map((session) => session.id));

    const allByProvider = {} as Record<ProviderId, TreeConversation[]>;
    const unboundByProvider = {} as Record<ProviderId, TreeConversation[]>;

    for (const providerId of PROVIDERS) {
      const historyItems = snapshots[providerId].visible.map((conversation) => {
        const mark = agentMarksByKey.get(`${project.slug}:${providerId}:${conversation.ref}`);
        return mark ? { ...conversation, agentControlled: mark } : { ...conversation };
      });
      const pendingItems = projectPending
        .filter((conversation) => conversation.provider === providerId)
        .map((conversation) => {
          const reconciled = conversation.boundSessionId && !visibleSessionIds.has(conversation.boundSessionId)
            ? { ...conversation, isBound: false, boundSessionId: undefined }
            : { ...conversation };
          const mark = agentMarksByKey.get(`${project.slug}:${providerId}:${reconciled.ref}`);
          return mark ? { ...reconciled, agentControlled: mark } : reconciled;
        });

      const combined: TreeConversation[] = [...historyItems, ...pendingItems];
      const byRefIndex = new Map<string, number>();
      for (let i = 0; i < combined.length; i += 1) {
        byRefIndex.set(combined[i]!.ref, i);
      }

      for (const session of visibleSessions) {
        if (session.provider !== providerId) continue;
        const existingIndex = byRefIndex.get(session.conversationRef);
        if (existingIndex === undefined) {
          const synthetic = buildSyntheticConversationFromSession(session);
          const mark = agentMarksByKey.get(`${project.slug}:${providerId}:${synthetic.ref}`);
          combined.push(mark ? { ...synthetic, agentControlled: mark } : synthetic);
          byRefIndex.set(session.conversationRef, combined.length - 1);
          continue;
        }
        combined[existingIndex] = {
          ...combined[existingIndex]!,
          isBound: true,
          boundSessionId: session.id,
        };
      }

      combined.sort(compareConversationPlacement);
      allByProvider[providerId] = combined;
      unboundByProvider[providerId] = combined.filter(
        (conversation) => !conversation.isBound && conversation.kind === 'history',
      );
    }

    const includedKeys = new Set<string>();
    const keyOf = (providerId: ProviderId, ref: string) => `${providerId}\0${ref}`;

    for (const providerId of PROVIDERS) {
      for (const conversation of allByProvider[providerId]) {
        if (conversation.isBound || conversation.kind === 'pending') {
          includedKeys.add(keyOf(providerId, conversation.ref));
        }
      }
      for (const conversation of unboundByProvider[providerId].slice(0, DESKTOP_INITIAL_UNBOUND_PER_PROVIDER)) {
        includedKeys.add(keyOf(providerId, conversation.ref));
      }
    }

    const allUnboundAcrossProviders = PROVIDERS
      .flatMap((providerId) => unboundByProvider[providerId])
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || compareConversationPlacement(a, b));
    for (const conversation of allUnboundAcrossProviders.slice(0, MOBILE_INITIAL_UNBOUND_PER_PROJECT)) {
      includedKeys.add(keyOf(conversation.provider, conversation.ref));
    }

    const providers = {} as ProjectSummary['providers'];
    const remainingByProvider = {} as Record<ProviderId, { items: TreeConversation[]; history: ProviderHistoryWindow }>;

    for (const providerId of PROVIDERS) {
      const initialConversations = allByProvider[providerId].filter((item) => includedKeys.has(keyOf(providerId, item.ref)));
      const remaining = unboundByProvider[providerId].filter((item) => !includedKeys.has(keyOf(providerId, item.ref)));
      const historyRevision = computeRemainingHistoryRevision(remaining);
      const hasMoreHistory = remaining.length > 0;
      const history: ProviderHistoryWindow = {
        totalHistoryCount: unboundByProvider[providerId].length,
        totalConversationCount: allByProvider[providerId].length,
        hasMoreHistory,
        ...(hasMoreHistory
          ? {
              nextCursor: encodeHistoryCursor({
                v: 1,
                projectSlug: project.slug,
                provider: providerId,
                revision: historyRevision,
                offset: 0,
              }),
            }
          : {}),
        historyRevision,
      };
      providers[providerId] = {
        id: providerId,
        label: PROVIDER_LABELS[providerId],
        conversations: initialConversations,
        history,
      };
      remainingByProvider[providerId] = { items: remaining, history };
    }

    return {
      projectSummary: {
        slug: project.slug,
        directoryName: project.directoryName,
        displayName: project.displayName,
        path: project.path,
        tags: project.tags,
        notes: project.notes,
        allowedLocalhostPorts: project.allowedLocalhostPorts,
        providers,
      },
      visibleSessions,
      remainingByProvider,
    };
  }

  private getWindowedTree(): Omit<TreeResponse, 'structuredProviders'> {
    const rawSessions = this.db.boundSessions.listTreeSummaries();
    const activeSessionsByProject = new Map<string, TreeBoundSession[]>();
    for (const session of rawSessions) {
      const list = activeSessionsByProject.get(session.projectSlug);
      if (list) list.push(session);
      else activeSessionsByProject.set(session.projectSlug, [session]);
    }

    const pendingSnapshot = this.db.pendingConversations.listUnadoptedTreeSummaries();
    const pendingByProject = new Map<string, TreeConversation[]>();
    for (const pending of pendingSnapshot.visible) {
      const list = pendingByProject.get(pending.projectSlug);
      if (list) list.push(pending);
      else pendingByProject.set(pending.projectSlug, [pending]);
    }

    const agentMarksByKey = agentControlledByConversation(this.db.boundSessions.listAgentLaunchMarks());
    const projects: ProjectSummary[] = [];
    const boundSessions: TreeBoundSession[] = [];

    const activeProjectSlugs = new Set(this.projectCache.map((project) => project.slug));
    for (const project of this.projectCache) {
      const state = this.buildWindowedProjectState(
        project,
        activeSessionsByProject,
        pendingByProject,
        pendingSnapshot.hiddenRefs,
        agentMarksByKey,
      );
      projects.push(state.projectSummary);
      boundSessions.push(...state.visibleSessions);
    }

    // Preserve any discovery-visible bound session whose project is not currently in projectCache, matching full getTree().
    for (const [slug, sessions] of activeSessionsByProject) {
      if (activeProjectSlugs.has(slug)) continue;
      for (const session of sessions) {
        if (!isTreeVisibleBoundSession(session)) continue;
        if (session.conversationRef.startsWith('pending:') && pendingSnapshot.hiddenRefs.has(session.conversationRef)) continue;
        if (!isConversationVisibleInDiscovery({ title: session.title ?? 'Live session', provider: session.provider })) continue;
        boundSessions.push(session);
      }
    }

    projects.sort((a, b) => a.displayName.localeCompare(b.displayName));
    boundSessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    return {
      projects,
      boundSessions,
      lastIndexedAt: this.db.meta.get('lastIndexedAt'),
    };
  }

  /** Serves one revision-bound page of older unbound history outside the initial tree window. */
  getProjectProviderHistoryPage(
    projectSlug: string,
    provider: ProviderId,
    options: { cursor?: string; limit: number },
  ): ConversationHistoryPage | undefined {
    const project = this.projectCache.find((candidate) => candidate.slug === projectSlug);
    if (!project) return undefined;

    const rawSessions = this.db.boundSessions.listTreeSummaries();
    const activeSessionsByProject = new Map<string, TreeBoundSession[]>();
    for (const session of rawSessions) {
      if (session.projectSlug !== projectSlug) continue;
      const list = activeSessionsByProject.get(session.projectSlug);
      if (list) list.push(session);
      else activeSessionsByProject.set(session.projectSlug, [session]);
    }
    const pendingSnapshot = this.db.pendingConversations.listUnadoptedTreeSummaries();
    const pendingByProject = new Map<string, TreeConversation[]>();
    for (const pending of pendingSnapshot.visible) {
      if (pending.projectSlug !== projectSlug) continue;
      const list = pendingByProject.get(pending.projectSlug);
      if (list) list.push(pending);
      else pendingByProject.set(pending.projectSlug, [pending]);
    }
    const agentMarksByKey = agentControlledByConversation(this.db.boundSessions.listAgentLaunchMarks());

    const state = this.buildWindowedProjectState(
      project,
      activeSessionsByProject,
      pendingByProject,
      pendingSnapshot.hiddenRefs,
      agentMarksByKey,
    );
    const { items: remaining, history: baseHistory } = state.remainingByProvider[provider];

    let offset = 0;
    if (options.cursor !== undefined) {
      const decoded = decodeHistoryCursor(options.cursor, projectSlug, provider);
      if (decoded.revision !== baseHistory.historyRevision) {
        throw new StaleHistoryCursorError();
      }
      offset = decoded.offset;
    }

    const pageItems = remaining.slice(offset, offset + options.limit);
    const nextOffset = offset + pageItems.length;
    const hasMoreHistory = nextOffset < remaining.length;

    return {
      projectSlug,
      provider,
      conversations: pageItems,
      history: {
        totalHistoryCount: baseHistory.totalHistoryCount,
        totalConversationCount: baseHistory.totalConversationCount,
        hasMoreHistory,
        ...(hasMoreHistory
          ? {
              nextCursor: encodeHistoryCursor({
                v: 1,
                projectSlug,
                provider,
                revision: baseHistory.historyRevision,
                offset: nextOffset,
              }),
            }
          : {}),
        historyRevision: baseHistory.historyRevision,
      },
    };
  }

  /** The tree without the provider lanes, which the route adds from the session manager. */
  getTree(options: { history?: 'all' | 'window' } = {}): Omit<TreeResponse, 'structuredProviders'> {
    if (options.history === 'window') {
      return this.getWindowedTree();
    }
    // One index read serves both the live-session visibility check and the history list; a lookup per
    // live session re-ran the closed-conversation scan each time and cost about a second per tree (2026-11-21).
    const indexed = this.db.conversationIndex.list();
    const indexedByKey = new Map(indexed.map((conversation) => [
      `${conversation.projectSlug}\0${conversation.provider}\0${conversation.ref}`, conversation,
    ]));
    const activeSessions = this.db.boundSessions.listTreeVisible()
      .filter((session) => isTreeVisibleBoundSession(session) && isBoundSessionVisibleInDiscovery(session, {
        getPendingConversation: (ref) => this.db.pendingConversations.get(ref),
        getIndexedConversation: (projectSlug, provider, conversationRef) => indexedByKey.get(`${projectSlug}\0${provider}\0${conversationRef}`),
      }));
    const activeSessionIds = new Set(activeSessions.map((session) => session.id));
    const history = indexed.filter(isConversationVisibleInDiscovery);
    const pending = this.db.pendingConversations.list()
      .filter((conversation) => typeof conversation.rawMetadata?.adoptedConversationRef !== 'string')
      .filter(isConversationVisibleInDiscovery)
      .map((conversation) => (
        conversation.boundSessionId && !activeSessionIds.has(conversation.boundSessionId)
          ? { ...conversation, isBound: false, boundSessionId: undefined }
          : conversation
      ));
    const projectMap = new Map<string, ProjectSummary>();

    for (const project of this.projectCache) {
      projectMap.set(project.slug, {
        slug: project.slug,
        directoryName: project.directoryName,
        displayName: project.displayName,
        path: project.path,
        tags: project.tags,
        notes: project.notes,
        allowedLocalhostPorts: project.allowedLocalhostPorts,
        providers: {
          codex: { id: 'codex', label: 'Codex', conversations: [] },
          claude: { id: 'claude', label: 'Claude', conversations: [] },
          grok: { id: 'grok', label: 'Grok', conversations: [] },
          vibe: { id: 'vibe', label: 'Mistral Vibe', conversations: [] },
          antigravity: { id: 'antigravity', label: 'Antigravity', conversations: [] },
        },
      });
    }

    for (const conversation of [...history, ...pending]) {
      const project = projectMap.get(conversation.projectSlug);
      if (!project) continue;
      project.providers[conversation.provider].conversations.push(conversation);
    }

    for (const session of activeSessions) {
      const project = projectMap.get(session.projectSlug);
      if (!project) continue;
      const conversations = project.providers[session.provider].conversations;
      const existingIndex = conversations.findIndex((conversation) => conversation.ref === session.conversationRef);
      if (existingIndex === -1) {
        conversations.push(buildSyntheticConversationFromSession(session));
        continue;
      }
      conversations[existingIndex] = {
        ...conversations[existingIndex]!,
        isBound: true,
        boundSessionId: session.id,
      };
    }

    const projects = [...projectMap.values()]
      .map((project) => ({
        ...project,
        providers: {
          codex: {
            ...project.providers.codex,
            conversations: project.providers.codex.conversations.sort(compareConversationTreeOrder),
          },
          claude: {
            ...project.providers.claude,
            conversations: project.providers.claude.conversations.sort(compareConversationTreeOrder),
          },
          grok: {
            ...project.providers.grok,
            conversations: project.providers.grok.conversations.sort(compareConversationTreeOrder),
          },
          vibe: {
            ...project.providers.vibe,
            conversations: project.providers.vibe.conversations.sort(compareConversationTreeOrder),
          },
          antigravity: {
            ...project.providers.antigravity,
            conversations: project.providers.antigravity.conversations.sort(compareConversationTreeOrder),
          },
        },
      }))
      .sort((a, b) => a.displayName.localeCompare(b.displayName));

    stampAgentControlledConversations(projects, this.db.boundSessions.listAgentLaunchMarks());

    return {
      projects,
      boundSessions: activeSessions,
      lastIndexedAt: this.db.meta.get('lastIndexedAt'),
    };
  }

  async loadProjectMetadata(options: { backfillSearchIndex?: boolean } = {}): Promise<void> {
    const projects = await this.projectService.listActiveProjects();
    this.setProjectCache(projects);
    this.persistProjectMetadata(projects);
    if (options.backfillSearchIndex === true) {
      await this.backfillMissingSearchIndexRows(projects);
    }
    this.eventBus.emit({ type: 'conversation.index-updated', timestamp: nowIso() });
  }

  private async collectWatchConfig(): Promise<{ watchPaths: string[]; antigravityBrainRoots: string[] }> {
    const watchPaths = new Set<string>();
    const antigravityBrainRoots = new Set<string>();
    const projects = await this.projectService.listActiveProjects();
    this.setProjectCache(projects);
    this.persistProjectMetadata(projects);
    for (const project of projects) {
      for (const providerId of PROVIDERS) {
        const settings = this.projectService.getMergedProviderSettings(project, providerId);
        if (!settings.enabled) {
          continue;
        }
        for (const watchPath of getProviderTranscriptWatchPaths(providerId, settings.discoveryRoot)) {
          watchPaths.add(watchPath);
        }
        if (providerId === 'antigravity') {
          antigravityBrainRoots.add(antigravityBrainRoot(settings.discoveryRoot));
        }
      }
    }
    return {
      watchPaths: [...watchPaths],
      antigravityBrainRoots: [...antigravityBrainRoots],
    };
  }

  private async syncWatchers(): Promise<void> {
    const config = await this.collectWatchConfig();
    const signature = JSON.stringify({
      watchPaths: [...config.watchPaths].sort(),
      antigravityBrainRoots: [...config.antigravityBrainRoots].sort(),
    });
    if (signature === this.watchConfigSignature) {
      return;
    }

    await Promise.all(this.watchers.map((watcher) => watcher.close()));
    this.watchers = [];
    this.watchConfigSignature = signature;

    if (config.watchPaths.length === 0) {
      return;
    }

    const filter = createTranscriptWatchFilter(config);
    const watcher = new TranscriptDirectoryWatcher({
      roots: config.watchPaths,
      depth: TRANSCRIPT_WATCH_DEPTH,
      skipDirectory: filter.skipDirectory,
      includeFile: filter.includeFile,
      onEvent: (eventName, changedPath) => this.handleTranscriptEvent(eventName, changedPath),
      onWatchLimit: (error, directory) => {
        console.warn(
          `[indexing] The host refused a folder watch (${error.code}) at ${directory}; new or changed transcripts under it will not be noticed until the next restart. Watching ${watcher.watchCount} folders.`,
        );
      },
    });
    this.watchers = [watcher];
    await watcher.start();
    console.info(`[indexing] Watching ${watcher.watchCount} transcript folders.`);
  }

  private handleTranscriptEvent(eventName: string, changedPath: string): void {
    const claudeRefreshDelayMs = getProviderTranscriptRefreshDelay('claude', eventName, changedPath);
    if (claudeRefreshDelayMs !== undefined) {
      const claudeProject = this.findClaudeProjectForTranscript(changedPath);
      if (claudeProject) {
        this.scheduleProjectProviderRefresh(claudeProject.slug, 'claude', claudeRefreshDelayMs);
        return;
      }
    }

    const codexIndexDelayMs = getCodexTranscriptIndexDelay(eventName, changedPath);
    if (codexIndexDelayMs !== undefined && this.codexProjectGroupForTranscript(changedPath)) {
      this.scheduleCodexFileIndex(changedPath, eventName === 'change', codexIndexDelayMs);
      return;
    }

    const antigravityIndexDelayMs = getAntigravityTranscriptIndexDelay(eventName, changedPath);
    if (antigravityIndexDelayMs !== undefined) {
      const antigravityTarget = this.antigravityTargetForPath(changedPath);
      if (antigravityTarget?.kind === 'transcript') {
        this.scheduleAntigravityFileIndex(
          antigravityTarget.group.discoveryRoot,
          antigravityTarget.sessionId,
          eventName === 'change',
          antigravityIndexDelayMs,
        );
        return;
      }
      if (antigravityTarget?.kind === 'metadata') {
        this.scheduleAntigravityMetadataSync(antigravityTarget.group.discoveryRoot, antigravityIndexDelayMs);
        return;
      }
    }

    const providerRootRefreshDelayMs = getProviderTranscriptRefreshDelay('codex', eventName, changedPath);
    if (providerRootRefreshDelayMs !== undefined) {
      this.scheduleRefresh(providerRootRefreshDelayMs);
    }
  }

  private findClaudeProjectForTranscript(changedPath: string): ActiveProject | undefined {
    for (const project of this.projectCache) {
      const settings = this.projectService.getMergedProviderSettings(project, 'claude');
      if (!settings.enabled) {
        continue;
      }
      for (const transcriptRoot of getClaudeProjectTranscriptRoots(project, settings.discoveryRoot)) {
        const relativePath = path.relative(transcriptRoot, changedPath);
        if (relativePath && !relativePath.startsWith('..') && !path.isAbsolute(relativePath)) {
          return project;
        }
      }
    }
    return undefined;
  }

  private persistProjectMetadata(projects: Awaited<ReturnType<ProjectService['listActiveProjects']>>): void {
    for (const project of projects) {
      const metaKey = `project:${project.slug}`;
      const nextMetadata = JSON.stringify({
        slug: project.slug,
        directoryName: project.directoryName,
        displayName: project.displayName,
        path: project.path,
        tags: project.tags,
        notes: project.notes,
        allowedLocalhostPorts: project.allowedLocalhostPorts,
      });
      if (this.db.meta.get(metaKey) === nextMetadata) {
        continue;
      }

      this.db.meta.set(metaKey, nextMetadata);
      this.db.searchIndex.updateProjectMetadata({
        projectSlug: project.slug,
        displayName: project.displayName,
        path: project.path,
        tags: project.tags,
      });
    }
  }

  private async replaceSearchIndex(
    project: ActiveProject,
    providerId: ConversationSummary['provider'],
    provider: ProviderAdapter,
    settings: MergedProviderSettings,
    conversations: ConversationSummary[],
    options: { shouldCommit?: () => boolean } = {},
  ): Promise<void> {
    const parserVersionKey = searchParserVersionKey(project.slug, providerId);
    const parserVersion = String(TRANSCRIPT_PARSER_VERSION);
    const hasCurrentParserVersion = this.db.meta.get(parserVersionKey) === parserVersion;
    const deduped = new Map<string, ConversationSummary>();
    for (const summary of conversations.filter(isConversationVisibleInDiscovery)) {
      deduped.set(summary.ref, pickPreferredConversation(deduped.get(summary.ref), summary));
    }

    const indexedStates = this.db.searchIndex.getConversationStates(project.slug, providerId);
    const updates: Array<SearchUpdate & { ref: string }> = [];
    const failedRefs: string[] = [];
    for (const summary of deduped.values()) {
      const update = await this.buildSearchUpdate(
        project, provider, settings, summary, indexedStates.get(summary.ref), hasCurrentParserVersion,
      );
      if (update === 'failed') failedRefs.push(summary.ref);
      else if (update !== 'unchanged') updates.push({ ref: summary.ref, ...update });
    }
    const vanishedRefs = [...indexedStates.keys()].filter((ref) => !deduped.has(ref));

    if (options.shouldCommit && !options.shouldCommit()) {
      return;
    }
    // Each repository call commits one conversation. A full refresh must not
    // hold the SQLite writer lock across an entire project's search index.
    for (const ref of [...vanishedRefs, ...failedRefs]) {
      if (options.shouldCommit && !options.shouldCommit()) return;
      const started = performance.now();
      this.db.searchIndex.deleteConversation(project.slug, providerId, ref);
      this.observeSearchStep?.({ kind: 'index', operation: 'delete', project: project.slug,
        provider: providerId, ref, durationMs: performance.now() - started });
      await pauseBetweenWrites();
    }
    for (const update of updates) {
      if (options.shouldCommit && !options.shouldCommit()) return;
      const started = performance.now();
      this.db.searchIndex.replaceConversation(project.slug, providerId, update.ref, update.chunks, update.state);
      this.observeSearchStep?.({ kind: 'index', operation: 'replace', project: project.slug,
        provider: providerId, ref: update.ref, rows: update.chunks.length, durationMs: performance.now() - started });
      await pauseBetweenWrites();
    }
    // Stamp only a completed refresh. Interrupted work keeps the old version
    // so the next refresh cannot mistake partially rebuilt rows for current ones.
    if (options.shouldCommit && !options.shouldCommit()) return;
    this.db.meta.set(parserVersionKey, parserVersion);
  }

  /** Search chunks for one conversation, or 'unchanged' when its indexed transcript state still matches the file. */
  private async buildSearchUpdate(
    project: ActiveProject,
    provider: ProviderAdapter,
    settings: MergedProviderSettings,
    summary: ConversationSummary,
    indexed: ConversationSearchStateRow | undefined,
    hasCurrentParserVersion: boolean,
  ): Promise<SearchUpdate | 'unchanged' | 'failed'> {
    const effectivePath = summary.transcriptPath
      ? resolveProviderTranscriptPath(summary.provider, summary.transcriptPath)
      : undefined;
    const stat = effectivePath ? await statFileSafe(effectivePath) : undefined;
    if (
      hasCurrentParserVersion
      && indexed
      && indexed.transcriptPath === effectivePath
      && stat
      && indexed.size === stat.size
      && indexed.mtimeMs === stat.mtimeMs
    ) {
      return 'unchanged';
    }
    try {
      const conversation = await loadProviderConversationFromSummary(summary)
        ?? await provider.getConversation(project, summary.ref, settings);
      if (!conversation) return 'failed';
      const statePath = conversation.summary.transcriptPath ?? effectivePath;
      const stateStat = statePath && statePath !== effectivePath
        ? await statFileSafe(statePath)
        : stat;
      return {
        chunks: buildConversationSearchChunks({
          project,
          conversation: {
            ...conversation.summary,
            title: summary.title,
            isBound: summary.isBound,
            boundSessionId: summary.boundSessionId,
          },
          messages: conversation.messages,
        }),
        state: { transcriptPath: statePath, size: stateStat?.size, mtimeMs: stateStat?.mtimeMs },
      };
    } catch {
      return 'failed';
    }
  }

  /**
   * Indexes the Codex transcripts that are new or changed since they were last indexed, one file at a
   * time. Codex chats otherwise reached the index only through a manual refresh, which rescans every
   * project's whole history. Runs once after startup; the file watcher covers later writes.
   */
  async catchUpCodexHistory(): Promise<void> {
    const projects = await this.projectService.listActiveProjects();
    this.projectCache = projects;
    const touched = new Set<string>();
    for (const group of this.codexProjectGroups(projects)) {
      if (this.stopped || !(await pathExists(group.sessionsRoot))) continue;
      const indexedFiles = new Map<string, ConversationSearchStateRow>();
      for (const project of group.projects) {
        for (const state of this.db.searchIndex.getConversationStates(project.slug, 'codex').values()) {
          if (state.transcriptPath) indexedFiles.set(state.transcriptPath, state);
        }
      }
      const files = await listFilesRecursive(group.sessionsRoot, (candidate) => candidate.endsWith('.jsonl'));
      for (const filePath of files) {
        if (this.stopped) return;
        const indexedState = indexedFiles.get(filePath);
        if (indexedState) {
          const stat = await statFileSafe(filePath);
          if (stat && stat.size === indexedState.size && stat.mtimeMs === indexedState.mtimeMs) continue;
        }
        let projectSlugs: string[] = [];
        await this.enqueueRefresh(async () => { projectSlugs = await this.indexCodexFile(filePath); });
        for (const projectSlug of projectSlugs) touched.add(projectSlug);
        if (projectSlugs.length > 0) await pauseBetweenWrites();
        else await yieldToEventLoop();
      }
    }
    // One event per project: listeners re-check that project's Codex sessions once, not once per file.
    if (!this.stopped) this.emitCodexIndexUpdates([...touched]);
  }

  private scheduleCodexFileIndex(filePath: string, isGrowth: boolean, delayMs: number): void {
    const scheduled = this.codexFileTimers.get(filePath);
    if (isGrowth) {
      if (scheduled) return;
      const lastIndexed = this.codexFileIndexedAt.get(filePath);
      if (lastIndexed) {
        delayMs = Math.max(delayMs, lastIndexed.at + lastIndexed.minIntervalMs - Date.now());
      }
    }
    clearTimeout(scheduled);
    this.codexFileTimers.set(filePath, setTimeout(() => {
      this.codexFileTimers.delete(filePath);
      let projectSlugs: string[] = [];
      void this.enqueueRefresh(async () => { projectSlugs = await this.indexCodexFile(filePath); })
        .then(() => this.emitCodexIndexUpdates(projectSlugs))
        .catch(() => {
          // Provider file notifications are advisory; the next write or a manual refresh can retry.
        });
    }, delayMs));
  }

  /** Adds or updates one Codex transcript's index and search rows in each project it belongs to; returns those projects. */
  private async indexCodexFile(filePath: string): Promise<string[]> {
    const provider = this.providerRegistry.get('codex');
    const group = this.codexProjectGroupForTranscript(filePath);
    if (this.stopped || !group || !(provider instanceof CodexProvider)) return [];
    const touched: string[] = [];
    const summaries = await provider.summarizeFileForProjects(filePath, group.projects);
    const hasFirstMessage = summaries.some((summary) => typeof summary.rawMetadata?.firstUserTextHash === 'string');
    this.codexFileIndexedAt.set(filePath, {
      at: Date.now(),
      minIntervalMs: hasFirstMessage ? CODEX_CHANGED_FILE_MIN_INTERVAL_MS : CODEX_UNTITLED_FILE_MIN_INTERVAL_MS,
    });
    for (const summary of summaries) {
      const project = group.projects.find((candidate) => candidate.slug === summary.projectSlug);
      if (!project || this.stopped) continue;
      // A transcript with no user message yet carries a placeholder title; keep the title a live session gave its row.
      const storedTitle = this.db.conversationIndex.getStoredTitle(project.slug, 'codex', summary.ref);
      const item = storedTitle !== undefined && typeof summary.rawMetadata?.firstUserTextHash !== 'string'
        ? { ...summary, title: storedTitle }
        : summary;
      if (!isConversationVisibleInDiscovery(item)) continue;
      this.db.conversationIndex.upsert(item);
      touched.push(project.slug);

      // Read the row back for the title override and the bound session the search rows carry.
      const indexed = this.db.conversationIndex.get(project.slug, 'codex', item.ref);
      if (!indexed) continue;
      const update = await this.buildSearchUpdate(
        project,
        provider,
        group.settings,
        indexed,
        this.db.searchIndex.getConversationState(project.slug, 'codex', indexed.ref),
        this.db.meta.get(searchParserVersionKey(project.slug, 'codex')) === String(TRANSCRIPT_PARSER_VERSION),
      );
      if (update === 'unchanged' || this.stopped) continue;
      const started = performance.now();
      if (update === 'failed') {
        this.db.searchIndex.deleteConversation(project.slug, 'codex', indexed.ref);
        this.observeSearchStep?.({ kind: 'index', operation: 'delete', project: project.slug,
          provider: 'codex', ref: indexed.ref, durationMs: performance.now() - started });
        continue;
      }
      this.db.searchIndex.replaceConversation(project.slug, 'codex', indexed.ref, update.chunks, update.state);
      this.observeSearchStep?.({ kind: 'index', operation: 'replace', project: project.slug,
        provider: 'codex', ref: indexed.ref, rows: update.chunks.length, durationMs: performance.now() - started });
    }
    return touched;
  }

  private emitCodexIndexUpdates(projectSlugs: string[]): void {
    if (projectSlugs.length === 0) return;
    const timestamp = nowIso();
    this.db.meta.set('lastIndexedAt', timestamp);
    // Scoped to the project, as the Claude refresh is: its Codex sessions, pending ones included, re-check
    // their conversation; sessions in other projects and of other providers do not.
    for (const projectSlug of new Set(projectSlugs)) {
      this.eventBus.emit({ type: 'conversation.index-updated', projectSlug, provider: 'codex', timestamp });
    }
  }

  /** Projects with Codex enabled, grouped by the sessions directory their transcripts live in. */
  private codexProjectGroups(projects: ActiveProject[]): CodexProjectGroup[] {
    const groups = new Map<string, CodexProjectGroup>();
    for (const project of projects) {
      const settings = this.projectService.getMergedProviderSettings(project, 'codex');
      if (!settings.enabled) continue;
      const sessionsRoot = path.join(settings.discoveryRoot, 'sessions');
      const group = groups.get(sessionsRoot);
      if (group) group.projects.push(project);
      else groups.set(sessionsRoot, { sessionsRoot, settings, projects: [project] });
    }
    return [...groups.values()];
  }

  private codexProjectGroupForTranscript(filePath: string): CodexProjectGroup | undefined {
    // A running chat fires a change event on every write; group once per project list, not per event.
    if (this.codexGroupsCache?.projects !== this.projectCache) {
      this.codexGroupsCache = { projects: this.projectCache, groups: this.codexProjectGroups(this.projectCache) };
    }
    return this.codexGroupsCache.groups.find((group) => {
      const relativePath = path.relative(group.sessionsRoot, filePath);
      return relativePath && !relativePath.startsWith('..') && !path.isAbsolute(relativePath);
    });
  }

  /**
   * Indexes Antigravity transcripts that are new, changed, or have updated metadata, one session at a time.
   * Runs off the startup path and when `conversation_metadata.json` changes.
   */
  async catchUpAntigravityHistory(discoveryRootFilter?: string): Promise<void> {
    const projects = await this.projectService.listActiveProjects();
    this.setProjectCache(projects);
    const touched = new Set<string>();
    const normalizedFilter = discoveryRootFilter ? path.resolve(discoveryRootFilter) : undefined;
    for (const group of this.antigravityProjectGroups(projects)) {
      if (normalizedFilter && path.resolve(group.discoveryRoot) !== normalizedFilter) continue;
      if (this.stopped || !(await pathExists(group.brainRoot))) continue;
      const metadataMap = readAntigravityMetadataMap(group.discoveryRoot);
      const indexedStatesByProject = new Map<string, Map<string, ConversationSearchStateRow>>();
      for (const project of group.projects) {
        indexedStatesByProject.set(project.slug, this.db.searchIndex.getConversationStates(project.slug, 'antigravity'));
      }
      let entries;
      try {
        entries = await fs.readdir(group.brainRoot, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (this.stopped) return;
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const sessionId = entry.name;
        const meta = metadataMap.get(sessionId);
        if (meta?.isInternal) continue;
        const ownerSlugs = this.antigravityOwnerProjectSlugs(group, sessionId, meta);
        if (ownerSlugs.size === 0) continue;
        const effectivePath = resolveAntigravityTranscriptPath(antigravityTranscriptPath(group.discoveryRoot, sessionId));
        const stat = await statFileSafe(effectivePath);
        if (!stat) continue;
        let allUpToDate = true;
        for (const projectSlug of ownerSlugs) {
          const state = indexedStatesByProject.get(projectSlug)?.get(sessionId);
          const storedTitle = this.db.conversationIndex.getStoredTitle(projectSlug, 'antigravity', sessionId);
          const stateMatches = Boolean(
            state
            && state.transcriptPath === effectivePath
            && state.size === stat.size
            && state.mtimeMs === stat.mtimeMs,
          );
          const titleMatches = storedTitle !== undefined && (!meta?.title || storedTitle === meta.title);
          if (!stateMatches || !titleMatches) {
            allUpToDate = false;
            break;
          }
        }
        if (allUpToDate) continue;
        let projectSlugs: string[] = [];
        await this.enqueueRefresh(async () => {
          // Re-read metadata inside the serialized refresh queue so an older scan cannot overwrite a newer rename.
          projectSlugs = await this.indexAntigravitySession(group.discoveryRoot, sessionId);
        });
        for (const projectSlug of projectSlugs) touched.add(projectSlug);
        if (projectSlugs.length > 0) await pauseBetweenWrites();
        else await yieldToEventLoop();
      }
    }
    if (!this.stopped) this.emitProviderIndexUpdates('antigravity', [...touched]);
  }

  private scheduleAntigravityFileIndex(discoveryRoot: string, sessionId: string, isGrowth: boolean, delayMs: number): void {
    const key = `${path.resolve(discoveryRoot)}\0${sessionId}`;
    const scheduled = this.antigravityFileTimers.get(key);
    if (isGrowth) {
      if (scheduled) return;
      const lastIndexed = this.antigravityFileIndexedAt.get(key);
      if (lastIndexed) {
        delayMs = Math.max(delayMs, lastIndexed.at + lastIndexed.minIntervalMs - Date.now());
      }
    }
    clearTimeout(scheduled);
    this.antigravityFileTimers.set(key, setTimeout(() => {
      this.antigravityFileTimers.delete(key);
      let projectSlugs: string[] = [];
      void this.enqueueRefresh(async () => {
        projectSlugs = await this.indexAntigravitySession(discoveryRoot, sessionId);
      })
        .then(() => this.emitProviderIndexUpdates('antigravity', projectSlugs))
        .catch(() => {
          // Provider file notifications are advisory; the next write or a manual refresh can retry.
        });
    }, Math.max(0, delayMs)));
  }

  private scheduleAntigravityMetadataSync(discoveryRoot: string, delayMs: number): void {
    const key = path.resolve(discoveryRoot);
    const existing = this.antigravityMetadataTimers.get(key);
    if (existing) clearTimeout(existing);
    this.antigravityMetadataTimers.set(key, setTimeout(() => {
      this.antigravityMetadataTimers.delete(key);
      void this.catchUpAntigravityHistory(discoveryRoot).catch(() => {
        // Metadata notifications are advisory; the next change or manual refresh can retry.
      });
    }, Math.max(0, delayMs)));
  }

  /** Adds or updates one Antigravity session's index and search rows in each project it belongs to; returns those projects. */
  private async indexAntigravitySession(
    discoveryRoot: string,
    sessionId: string,
    metadataMapOverride?: Map<string, AntigravityConversationMeta>,
  ): Promise<string[]> {
    const provider = this.providerRegistry.get('antigravity');
    const group = this.antigravityProjectGroupForRoot(discoveryRoot);
    if (this.stopped || !group || !(provider instanceof AntigravityProvider)) return [];
    const metadataMap = metadataMapOverride ?? readAntigravityMetadataMap(group.discoveryRoot);
    const meta = metadataMap.get(sessionId);
    if (meta?.isInternal) return [];
    const ownerProjectSlugs = this.antigravityOwnerProjectSlugs(group, sessionId, meta);
    if (ownerProjectSlugs.size === 0) return [];
    const summaries = await provider.summarizeSessionForProjects(sessionId, group.projects, group.settings, {
      ownerProjectSlugs,
      metadataMap,
    });
    const hasTitleSource = Boolean(meta?.title)
      || summaries.some((summary) => typeof summary.rawMetadata?.firstUserTextHash === 'string');
    const key = `${path.resolve(group.discoveryRoot)}\0${sessionId}`;
    this.antigravityFileIndexedAt.set(key, {
      at: Date.now(),
      minIntervalMs: hasTitleSource ? ANTIGRAVITY_CHANGED_FILE_MIN_INTERVAL_MS : ANTIGRAVITY_UNTITLED_FILE_MIN_INTERVAL_MS,
    });
    const touched: string[] = [];
    for (const summary of summaries) {
      const project = group.projects.find((candidate) => candidate.slug === summary.projectSlug);
      if (!project || this.stopped) continue;
      const storedTitle = this.db.conversationIndex.getStoredTitle(project.slug, 'antigravity', summary.ref);
      const item = storedTitle !== undefined && !hasTitleSource
        ? { ...summary, title: storedTitle }
        : summary;
      if (!isConversationVisibleInDiscovery(item)) continue;
      this.db.conversationIndex.upsert(item);
      touched.push(project.slug);

      const indexed = this.db.conversationIndex.get(project.slug, 'antigravity', item.ref);
      if (!indexed) continue;
      const update = await this.buildSearchUpdate(
        project,
        provider,
        group.settings,
        indexed,
        this.db.searchIndex.getConversationState(project.slug, 'antigravity', indexed.ref),
        this.db.meta.get(searchParserVersionKey(project.slug, 'antigravity')) === String(TRANSCRIPT_PARSER_VERSION),
      );
      if (update === 'unchanged' || this.stopped) {
        if (!this.stopped && storedTitle !== indexed.title) {
          this.db.searchIndex.updateTitle(project.slug, 'antigravity', indexed.ref, indexed.title);
        }
        continue;
      }
      const started = performance.now();
      if (update === 'failed') {
        this.db.searchIndex.deleteConversation(project.slug, 'antigravity', indexed.ref);
        this.observeSearchStep?.({ kind: 'index', operation: 'delete', project: project.slug,
          provider: 'antigravity', ref: indexed.ref, durationMs: performance.now() - started });
        continue;
      }
      this.db.searchIndex.replaceConversation(project.slug, 'antigravity', indexed.ref, update.chunks, update.state);
      this.observeSearchStep?.({ kind: 'index', operation: 'replace', project: project.slug,
        provider: 'antigravity', ref: indexed.ref, rows: update.chunks.length, durationMs: performance.now() - started });
    }
    return touched;
  }

  private emitProviderIndexUpdates(provider: ProviderId, projectSlugs: string[]): void {
    if (projectSlugs.length === 0) return;
    const timestamp = nowIso();
    this.db.meta.set('lastIndexedAt', timestamp);
    for (const projectSlug of new Set(projectSlugs)) {
      this.eventBus.emit({ type: 'conversation.index-updated', projectSlug, provider, timestamp });
    }
  }

  private antigravityProjectGroups(projects: ActiveProject[]): AntigravityProjectGroup[] {
    const groups = new Map<string, AntigravityProjectGroup>();
    for (const project of projects) {
      const settings = this.projectService.getMergedProviderSettings(project, 'antigravity');
      if (!settings.enabled) continue;
      const discoveryRoot = settings.discoveryRoot;
      const existing = groups.get(discoveryRoot);
      if (existing) existing.projects.push(project);
      else groups.set(discoveryRoot, {
        discoveryRoot,
        brainRoot: antigravityBrainRoot(discoveryRoot),
        metadataPath: antigravityMetadataPath(discoveryRoot),
        settings,
        projects: [project],
      });
    }
    return [...groups.values()];
  }

  private cachedAntigravityGroups(): AntigravityProjectGroup[] {
    if (this.antigravityGroupsCache?.projects !== this.projectCache) {
      this.antigravityGroupsCache = {
        projects: this.projectCache,
        groups: this.antigravityProjectGroups(this.projectCache),
      };
    }
    return this.antigravityGroupsCache.groups;
  }

  private antigravityProjectGroupForRoot(discoveryRoot: string): AntigravityProjectGroup | undefined {
    const resolved = path.resolve(discoveryRoot);
    return this.cachedAntigravityGroups().find((group) => path.resolve(group.discoveryRoot) === resolved);
  }

  private antigravityTargetForPath(changedPath: string):
    | { kind: 'transcript'; group: AntigravityProjectGroup; sessionId: string }
    | { kind: 'metadata'; group: AntigravityProjectGroup }
    | undefined {
    const resolvedChanged = path.resolve(changedPath);
    for (const group of this.cachedAntigravityGroups()) {
      if (resolvedChanged === path.resolve(group.metadataPath)) {
        return { kind: 'metadata', group };
      }
      const sessionId = antigravitySessionIdFromTranscriptPath(group.brainRoot, changedPath);
      if (sessionId) {
        return { kind: 'transcript', group, sessionId };
      }
    }
    return undefined;
  }

  private antigravityOwnerProjectSlugs(
    group: AntigravityProjectGroup,
    sessionId: string,
    meta: AntigravityConversationMeta | undefined,
  ): Set<string> {
    const allowed = new Set(group.projects.map((project) => project.slug));
    const owners = new Set<string>();
    if (meta?.workspacePaths.length) {
      const metaPaths = new Set(meta.workspacePaths);
      for (const project of group.projects) {
        if (conversationBelongsToProject(project.matchPaths, metaPaths)) {
          owners.add(project.slug);
        }
      }
    }
    for (const slug of this.db.boundSessions.listProjectSlugsForConversation('antigravity', sessionId)) {
      if (allowed.has(slug)) owners.add(slug);
    }
    if (owners.size === 0) {
      for (const slug of this.db.conversationIndex.listProjectSlugsForConversation('antigravity', sessionId)) {
        if (allowed.has(slug)) owners.add(slug);
      }
    }
    return owners;
  }

  private async backfillMissingSearchIndexRows(projectsOverride?: ActiveProject[]): Promise<void> {
    const startedRefreshGeneration = this.refreshGeneration;
    const shouldCommit = () => !this.refreshPromise && this.refreshGeneration === startedRefreshGeneration;
    const projects = projectsOverride ?? (this.projectCache.length > 0
      ? this.projectCache
      : await this.projectService.listActiveProjects());
    const conversations = this.db.conversationIndex.list();
    let changed = false;

    for (const project of projects) {
      for (const providerId of PROVIDERS) {
        if (!shouldCommit()) {
          return;
        }
        const settings = this.projectService.getMergedProviderSettings(project, providerId);
        if (!settings.enabled) {
          if (this.db.searchIndex.hasRowsFor(project.slug, providerId)) {
            this.db.searchIndex.replace(project.slug, providerId, []);
            changed = true;
          }
          continue;
        }
        const scopedConversations = conversations.filter((conversation) => (
          conversation.projectSlug === project.slug
          && conversation.provider === providerId
        ));
        const hasCurrentParserVersion = this.db.meta.get(searchParserVersionKey(project.slug, providerId))
          === String(TRANSCRIPT_PARSER_VERSION);
        if (scopedConversations.length === 0
          || (hasCurrentParserVersion && this.db.searchIndex.hasRowsFor(project.slug, providerId))) {
          continue;
        }
        const provider = this.providerRegistry.get(providerId);
        await this.replaceSearchIndex(
          project,
          providerId,
          provider,
          settings,
          scopedConversations,
          { shouldCommit },
        );
        changed = true;
      }
    }

    if (!changed || !shouldCommit()) {
      return;
    }
    const timestamp = nowIso();
    this.db.meta.set('lastIndexedAt', timestamp);
    this.eventBus.emit({ type: 'conversation.index-updated', timestamp });
  }

  private async refreshCodexProjects(
    projects: ActiveProject[],
    provider: CodexProvider,
  ): Promise<void> {
    const groups = new Map<string, {
      settings: MergedProviderSettings;
      projects: ActiveProject[];
    }>();

    for (const project of projects) {
      const settings = this.projectService.getMergedProviderSettings(project, 'codex');
      if (!settings.enabled) {
        this.db.conversationIndex.replace(project.slug, 'codex', []);
        this.db.searchIndex.replace(project.slug, 'codex', []);
        continue;
      }

      const key = settings.discoveryRoot;
      const existing = groups.get(key);
      if (existing) {
        existing.projects.push(project);
        continue;
      }
      groups.set(key, { settings, projects: [project] });
    }

    for (const group of groups.values()) {
      const conversationsByProject = await provider.listConversationsForProjects(group.projects, group.settings);
      for (const project of group.projects) {
        const conversations = conversationsByProject.get(project.slug) ?? [];
        this.db.conversationIndex.replace(project.slug, 'codex', conversations);
        await this.replaceSearchIndex(project, 'codex', provider, group.settings, conversations);
      }
    }
  }

}
