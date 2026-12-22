export * from './coordination.js';
export * from './workers.js';
export const PROVIDERS = ['codex', 'claude', 'grok', 'vibe', 'antigravity'] as const;
export type ProviderId = (typeof PROVIDERS)[number];

/**
 * Model profiles. The four levels (Ultra, High, Medium and Low) and the model each provider runs at each level live in one
 * place outside this repository (the workflow_optimizer model catalog, read through `wo profiles --json`), so nothing here names
 * a model. A provider may lack a level (Grok has no Ultra or High model). `auto` is not a model: it asks the router for one when
 * the next message is sent.
 */
export const FIXED_MODEL_PROFILE_KEYS = ['ultra', 'high', 'medium', 'low'] as const;
export type FixedModelProfileKey = (typeof FIXED_MODEL_PROFILE_KEYS)[number];
export const MODEL_PROFILE_KEYS = ['auto', ...FIXED_MODEL_PROFILE_KEYS] as const;
export type ModelProfileKey = (typeof MODEL_PROFILE_KEYS)[number];
/** The keyboard shortcut letter (Alt plus the letter) and button label of each profile. */
export const MODEL_PROFILE_SHORTCUTS: Record<ModelProfileKey, string> = { auto: 'A', ultra: 'U', high: 'H', medium: 'M', low: 'L' };
/** The plain name of each level, as buttons' hover text and status lines say it. */
export const MODEL_PROFILE_NAMES: Record<ModelProfileKey, string> = { auto: 'Auto', ultra: 'Ultra', high: 'High', medium: 'Medium', low: 'Low' };

/** The model and reasoning effort a provider is started with or switched to. `model` is the provider's launch name. */
export interface ModelTarget {
  model: string;
  effort: string;
}

/** One fixed profile level as the catalog defines it. */
export interface ModelProfileEntry {
  /** The catalog's model id. */
  model: string;
  /** Plain-English model name, for example `Claude Opus 5.6`. */
  label: string;
  effort: string;
  /** The name the Console launches the model with (`--model` for Claude, the turn model for Codex). */
  launchName: string;
}

export interface ProviderModelProfiles {
  /** The vendor behind the provider, as the router names it. */
  routerProvider: 'openai' | 'anthropic' | 'xai' | 'mistral' | 'google';
  /** The levels this provider has a model for. A missing level cannot be chosen for it. */
  levels: Partial<Record<FixedModelProfileKey, ModelProfileEntry>>;
}

/** What `GET /api/model-profiles` returns. */
export interface ModelProfilesResponse {
  providers: Record<ProviderId, ProviderModelProfiles>;
  loadedAt: string;
}

/** One routing decision for an Auto session, built only from the router's typed answer (or from the Medium fallback). */
export interface AutoDecision {
  /** `router`: the router chose. `fallback`: routing failed and Medium was applied. */
  source: 'router' | 'fallback';
  decidedAt: string;
  /** Catalog id of the chosen model; absent only when even the Medium profile could not be loaded. */
  model?: string;
  label?: string;
  effort?: string;
  /** The name the Console launches the model with. */
  launchName?: string;
  /** The role the router routed for (`implementer`), from the classifier or its default. Absent when it routed by level. */
  role?: string;
  /** Classifier confidence in that role, 0 to 100, when the classifier answered. */
  rolePercent?: number;
  /** `lighter`, `standard` or `heavier`, when the classifier answered. */
  difficulty?: string;
  /** `ok`, or `fallback` when the classifier could not answer and the router used its default role. */
  classifierStatus?: string;
  /** Weekly-quota pacing of the chosen subscription: surplus, on_pace, tight, stale or unknown. */
  quotaState?: string;
  /**
   * True when the classifier could not tell what kind of task this is, so the choice is a first guess. The next prompts re-route
   * it (at most three provisional prompts in all). Absent or false: the choice is final. A choice the person asked for (a level
   * or a thinking level) is always final.
   */
  provisional?: boolean;
  /** The router's full plain-English reason. */
  reason?: string;
  /** The level the router picked from, when it routed by level instead of by kind of task. */
  level?: FixedModelProfileKey;
  /** `classifier`: the person's latest message asked for that level. `caller`: it was picked on Start. */
  levelSource?: 'caller' | 'classifier';
  /** The thinking level the person's latest message asked for (`low` to `xhigh`). */
  requestedEffort?: string;
  /** Shown to the person when Auto fell back, for example `Auto unavailable: timed out. Using Medium.` */
  warning?: string;
}

/** Auto state kept on a session whose profile is `auto`. */
export interface AutoRoute {
  /** True from the moment A is selected until the next message has been routed. */
  routePending: boolean;
  /** The latest decision. Its model is what the session runs on until the next routing. */
  decision?: AutoDecision;
  /**
   * How many prompts have been routed since A was selected (the first counts). Absent after A is pressed again, so the next prompt
   * counts as the first. The second prompt is always routed again; later ones only while the choice is provisional, up to
   * {@link MAX_ROUTED_PROMPTS}, when the last choice is kept as final.
   */
  routedPrompts?: number;
  /** The text the last routing saw (at most 2,000 characters); the next routing starts from it. */
  previousPrompt?: string;
}

/** Auto routes at most this many prompts per selection of A, counting the first. */
export const MAX_ROUTED_PROMPTS = 3;

const AUTO_QUOTA_WORDS: Record<string, string> = {
  surplus: 'surplus',
  on_pace: 'on pace',
  tight: 'tight',
  stale: 'quota stale',
  unknown: 'quota unknown',
};

/** The plain name of each provider, as the profile line and status text say it. */
export const PROVIDER_NAMES: Record<ProviderId, string> = { codex: 'Codex', claude: 'Claude', grok: 'Grok', vibe: 'Mistral Vibe', antigravity: 'Antigravity' };

/** A short model name for the one-line display: `Claude Sonnet 5.5` becomes `Sonnet 5.5`. */
export function shortModelLabel(label: string): string {
  return label.replace(/^Claude\s+/, '');
}

/**
 * The compact line and the hover text shown next to the profile control, built only from typed router fields.
 * Example line: `A → Sonnet 5.5·low · implementer 91% · lighter · Claude on pace`.
 */
export function describeAutoRoute(provider: ProviderId, route: AutoRoute | undefined): { line: string; title?: string } {
  const providerName = PROVIDER_NAMES[provider];
  const decision = route?.decision;
  if (!decision) return { line: route?.routePending ? 'A → routes with your next message' : 'A' };
  const provisional = decision.source === 'router' && decision.provisional === true;
  const parts: string[] = [];
  parts.push(decision.label && decision.effort ? `${shortModelLabel(decision.label)}·${decision.effort}` : 'no model chosen');
  if (decision.source === 'router') {
    // A provisional choice is a first guess because the router could not tell the kind of task, so the role is not shown as fact.
    // A choice the person asked for shows what was asked instead of the role.
    if (decision.level || decision.requestedEffort) {
      const request = [decision.level, decision.requestedEffort ? `${decision.requestedEffort} thinking` : undefined].filter(Boolean).join(', ');
      parts.push(`${request} asked`);
    } else if (provisional) parts.push('role unclear');
    else if (decision.role) parts.push(decision.rolePercent !== undefined ? `${decision.role} ${decision.rolePercent}%` : decision.role);
    if (decision.difficulty) parts.push(decision.difficulty);
    if (decision.quotaState) parts.push(`${providerName} ${AUTO_QUOTA_WORDS[decision.quotaState] ?? decision.quotaState}`);
  }
  const base = `${provisional ? 'A (provisional)' : 'A'} → ${parts.join(' · ')}`;
  // A provisional choice re-routes by itself and its marker already says so. After the first prompt the second is always checked
  // once more; A pressed again routes the next message afresh.
  const asked = decision.level !== undefined || decision.requestedEffort !== undefined;
  const pendingNote = provisional ? undefined : route?.routedPrompts === 1 && !asked ? 're-checks at your next prompt' : 're-routes with your next message';
  const line = route?.routePending && pendingNote ? `${base} · ${pendingNote}` : base;
  const title = decision.source === 'fallback' ? decision.warning : decision.reason;
  return { line, ...(title ? { title } : {}) };
}

/**
 * Whether the model a session shows on screen is the model of `target`. `undefined`: it cannot be told (no screen text, or text
 * in a form this does not read).
 */
export function visibleModelMatchesTarget(provider: ProviderId, target: ModelTarget, visibleModel: string | undefined): boolean | undefined {
  if (!visibleModel) return undefined;
  if (provider === 'codex' || provider === 'grok') {
    const observed = visibleModel.trim().match(provider === 'codex'
      ? /^(gpt-[\w.-]+)(?:\s+(default|low|medium|high|xhigh|max|ultra))?$/i
      : /^(grok-[\w.-]+)(?:\s+(default|low|medium|high|xhigh|max))?$/i);
    if (!observed) return undefined;
    return observed[1]!.toLowerCase() === target.model
      && (!observed[2] || observed[2].toLowerCase() === target.effort);
  }
  if (provider === 'vibe') {
    const observed = visibleModel.trim().toLowerCase().match(/^(glm-5-3|zai-glm-5-3-flash|mistral-large-4-0-3|mistral-medium-3\.5)(?:\s+(low|high|max))?$/);
    if (!observed) return undefined;
    return observed[1] === target.model.toLowerCase() && (!observed[2] || observed[2] === target.effort.toLowerCase());
  }
  if (provider === 'antigravity') {
    const observed = visibleModel.trim().toLowerCase().match(/^(gemini-[\w.-]+?)(?:[\s-]+(default|low|medium|high|xhigh))?$/);
    if (!observed) return undefined;
    return observed[1] === target.model.toLowerCase() && (!observed[2] || observed[2] === target.effort.toLowerCase());
  }
  const expected = target.model.match(/^claude-([a-z]+)-(\d+)(?:-(\d+))?$/);
  const observed = visibleModel.trim().match(/^([a-z]+)\s+(\d+)(?:\.(\d+))?$/i);
  if (!expected || !observed) return undefined;
  return observed[1]!.toLowerCase() === expected[1]
    && observed[2] === expected[2]
    && observed[3] === expected[3];
}

export type ModelProfileDeferredReason =
  | 'turn_running'
  | 'unsent_input';

interface ModelProfileRequestBase {
  requestId: string;
  profile: ModelProfileKey;
  requestedAt: string;
  /**
   * For a switch to `auto`: the Auto state the switch commits (a decision from the router, or just routePending). Absent for
   * the fixed levels, which clear any Auto state when they complete.
   */
  autoRoute?: AutoRoute;
  /** For an Auto decision: the model and effort to apply, so a restart between the steps still applies the same choice. */
  target?: ModelTarget;
}

export type ModelProfileRequest =
  | (ModelProfileRequestBase & {
      state: 'queued';
      deferredReason?: ModelProfileDeferredReason;
    })
  | (ModelProfileRequestBase & {
      state: 'applying';
      startedAt: string;
      previousProfile?: ModelProfileKey;
      resumeConversationRef: string;
    })
  | (ModelProfileRequestBase & {
      state: 'failed';
      failedAt: string;
      message: string;
    });

/**
 * The provider-neutral Start: the person gives a project and a first prompt and the server picks the provider. `prompt` is the
 * whole first message; the router sees its first 2,000 characters. With `level`, the router picks the model with the most quota
 * room at that level and the session starts on that level; without it, the session starts on Auto.
 */
export interface StartConversationRequest {
  prompt: string;
  level?: FixedModelProfileKey;
}

/** What Start returns: the new session on whichever provider took it. */
export interface StartConversationResponse {
  session: BoundSession;
  conversationRef: string;
  provider: ProviderId;
  /** Set when routing failed and the configured default provider and profile took the chat. Shown to the person. */
  warning?: string;
}

export interface SessionModelProfileResponse {
  session: BoundSession;
}

export const MESSAGE_ROLES = ['user', 'assistant', 'system', 'tool', 'status'] as const;
export type MessageRole = (typeof MESSAGE_ROLES)[number];
export type MessageLifecycle = 'durable' | 'pending' | 'status';

export const SESSION_STATUSES = ['starting', 'bound', 'releasing', 'ended', 'error'] as const;
export type BoundSessionStatus = (typeof SESSION_STATUSES)[number];

export type ConversationKind = 'history' | 'pending';

export const CONVERSATION_SEARCH_RECENCY_BUCKETS = [
  '0-5-days',
  '5-15-days',
  '15-30-days',
  '30-60-days',
  '60-plus-days',
] as const;
export type ConversationSearchRecencyBucket = (typeof CONVERSATION_SEARCH_RECENCY_BUCKETS)[number];

export const HISTORY_CHANGED_CODE = 'HISTORY_CHANGED';

export interface ProviderHistoryWindow {
  totalHistoryCount: number;
  totalConversationCount: number;
  hasMoreHistory: boolean;
  nextCursor?: string;
  historyRevision: string;
}

export interface ProviderNode {
  id: ProviderId;
  label: string;
  conversations: ConversationSummary[];
  history?: ProviderHistoryWindow;
}

export interface ProjectSummary {
  slug: string;
  directoryName: string;
  displayName: string;
  path: string;
  tags: string[];
  notes?: string;
  allowedLocalhostPorts: number[];
  providers: Record<ProviderId, ProviderNode>;
}

export interface ConversationSummary {
  ref: string;
  kind: ConversationKind;
  projectSlug: string;
  provider: ProviderId;
  title: string;
  excerpt?: string;
  createdAt?: string;
  updatedAt: string;
  transcriptPath?: string;
  providerConversationId?: string;
  branch?: string;
  isBound: boolean;
  boundSessionId?: string;
  /** Most recent ended Console binding, derived from retained session records. */
  lastClosedAt?: string;
  /**
   * Set when an agent launched this conversation under a standing grant.
   * The chat list hides these until the person turns the Agent controlled filter on.
   * The mark is a label for that filter. It does not load or unload the session.
   */
  agentControlled?: { launcherName: string };
  degraded: boolean;
  model?: string;
  statusKind?: 'run-failure';
  rawMetadata?: Record<string, unknown>;
}

export type TreeConversation = Pick<
  ConversationSummary,
  | 'ref'
  | 'kind'
  | 'projectSlug'
  | 'provider'
  | 'title'
  | 'excerpt'
  | 'createdAt'
  | 'updatedAt'
  | 'isBound'
  | 'boundSessionId'
  | 'agentControlled'
  | 'degraded'
> & {
  rawMetadata?: {
    syntheticSessionPlaceholder: true;
  };
};

export interface ConversationHistoryPage {
  projectSlug: string;
  provider: ProviderId;
  conversations: TreeConversation[];
  history: ProviderHistoryWindow;
}

/** Shared sidebar placement ordering: newest createdAt (or updatedAt fallback) first, then ascending ref. */
export function compareConversationPlacement(
  a: Pick<ConversationSummary, 'createdAt' | 'updatedAt' | 'ref'>,
  b: Pick<ConversationSummary, 'createdAt' | 'updatedAt' | 'ref'>,
): number {
  const aPlacedAt = a.createdAt ?? a.updatedAt;
  const bPlacedAt = b.createdAt ?? b.updatedAt;
  const placedAtComparison = bPlacedAt.localeCompare(aPlacedAt);
  return placedAtComparison || a.ref.localeCompare(b.ref);
}

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_PROMPT_IMAGES = 4;

export interface ImageAttachment {
  id: string;
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp';
  name: string;
  sizeBytes: number;
  width: number;
  height: number;
}

export interface NormalizedMessage {
  id: string;
  provider: ProviderId;
  role: MessageRole;
  lifecycle: MessageLifecycle;
  text: string;
  images?: ImageAttachment[];
  timestamp: string;
  conversationRef: string;
  source: 'history-file' | 'live-output' | 'synthetic-status' | 'user-input';
  statusKind?: 'run-failure' | 'compaction' | 'coordination';
  rawMetadata?: Record<string, unknown>;
}

/**
 * What `GET /api/sessions/:id/screen` serves: a status synthesized from the provider transport's state (the provider and whether
 * it is working, idle or asleep), the model of the active profile and the share of context left. There is no terminal.
 */
export interface SessionScreen {
  status: string;
  capturedAt: string;
  model?: string;
  contextPercent?: number;
}

export interface ConversationMessagePage {
  hasOlder: boolean;
  olderCursor?: number;
  total: number;
}

/**
 * Transcripts at or above this size serve a stale parse while a bound session is
 * working while a fresh parse runs in the background, so mid-turn updates may lag.
 * The UI warns at this size so the user can start a new chat.
 */
export const LARGE_TRANSCRIPT_STALE_THRESHOLD_BYTES = 8 * 1024 * 1024;

export interface ConversationTimeline {
  conversation: ConversationSummary;
  messages: NormalizedMessage[];
  boundSession?: BoundSession;
  liveScreen?: SessionScreen;
  messagePage?: ConversationMessagePage;
  transcriptSizeBytes?: number;
}

export interface ConversationSearchResult {
  projectSlug: string;
  projectDisplayName: string;
  projectPath?: string;
  provider: ProviderId;
  conversationRef: string;
  conversationKind: ConversationKind;
  conversationTitle: string;
  conversationUpdatedAt: string;
  isBound: boolean;
  role: 'user' | 'assistant';
  timestamp: string;
  snippet: string;
  score: number;
  recencyBucket: ConversationSearchRecencyBucket;
}

export interface ConversationSearchResponse {
  query: string;
  results: ConversationSearchResult[];
}

export interface RunFailure {
  turnId: string;
  failedAt: string;
  code: string;
  message: string;
  attempts: number;
  maxAttempts: number;
  status: 'scheduled' | 'retrying' | 'stopped';
  nextRetryAt?: string;
  retrySubmittedAt?: string;
  stoppedReason?: string;
}

export interface BoundSession {
  /** Person-selected effort, retained for later turns until changed. */
  thinkingEffort?: string;
  launchContext?: AgentLaunchContext;
  runFailure?: RunFailure;
  id: string;
  provider: ProviderId;
  codexProfile?: ModelProfileKey;
  claudeProfile?: ModelProfileKey;
  grokProfile?: ModelProfileKey;
  vibeProfile?: ModelProfileKey;
  antigravityProfile?: ModelProfileKey;
  /** Present while the profile is `auto`. */
  autoRoute?: AutoRoute;
  modelProfileRequest?: ModelProfileRequest;
  projectSlug: string;
  conversationRef: string;
  resumeConversationRef?: string;
  status: BoundSessionStatus;
  title?: string;
  shouldRestore?: boolean;
  startedAt: string;
  updatedAt: string;
  lastActivityAt?: string;
  lastOutputAt?: string;
  lastCompletedAt?: string;
  /** Provider-confirmed response time, independent of the recency idle window. */
  lastResponseAt?: string;
  autoTrackedAt?: string;
  /** Explicitly suspended by the user; selecting the conversation resumes it. */
  manualSuspendedAt?: string;
  /** Automatically suspended during low available memory; selecting the conversation resumes it. */
  pressureSuspendedAt?: string;
  /** Automatically asleep after the loaded idle window. */
  idleSuspendedAt?: string;
  isWorking?: boolean;
  queuedInputs?: SessionQueuedInput[];
  /** Structured sessions: requests the provider is waiting on (a question for the person). Projected from backend state. */
  pendingRequests?: PendingRequestSummary[];
  pid?: number | null;
  eventLogPath?: string;
}

export type TreeBoundSession = Pick<
  BoundSession,
  | 'id'
  | 'provider'
  | 'projectSlug'
  | 'conversationRef'
  | 'status'
  | 'title'
  | 'shouldRestore'
  | 'startedAt'
  | 'updatedAt'
  | 'lastActivityAt'
  | 'lastOutputAt'
  | 'lastCompletedAt'
  | 'lastResponseAt'
  | 'autoTrackedAt'
  | 'manualSuspendedAt'
  | 'pressureSuspendedAt'
  | 'idleSuspendedAt'
  | 'isWorking'
  | 'runFailure'
  | 'launchContext'
>;

export function isBoundSessionSuspended(session: BoundSession | undefined): boolean {
  return Boolean(session?.manualSuspendedAt || session?.pressureSuspendedAt || session?.idleSuspendedAt);
}

export function isBoundSessionRestoreError(session: Pick<BoundSession, 'status' | 'shouldRestore' | 'conversationRef'> | undefined): boolean {
  return Boolean(
    session
    && session.status === 'error'
    && session.shouldRestore === true
    && !session.conversationRef.startsWith('pending:'),
  );
}

export function isTreeVisibleBoundSession(
  session: Pick<BoundSession, 'status' | 'shouldRestore' | 'conversationRef'>,
): boolean {
  if (session.shouldRestore !== true) return false;
  if (session.status === 'starting' || session.status === 'bound' || session.status === 'releasing') return true;
  return session.status === 'error' && !session.conversationRef.startsWith('pending:');
}

export interface SessionInputRequest {
  text: string;
}

export interface RefreshTreeRequest {
  autoTrackRecent?: boolean;
}

/** Body of `POST /api/conversations/:projectSlug/:provider/new/bind` and `.../:conversationRef/bind`. */
export interface BindConversationRequest {
  force?: boolean;
  initialPrompt?: string;
  confirmExternalHandoff?: true;
}

export interface RecordedUserInput {
  id: string;
  text: string;
  images?: ImageAttachment[];
  timestamp: string;
}

export interface SessionInputResponse {
  session: BoundSession;
  recordedUserInput?: RecordedUserInput;
  queuedInput?: SessionQueuedInput;
}

export interface SessionQueuedInput {
  requestId: string;
  text: string;
  requestedAt: string;
  /** `failed`: the message was not delivered, or its delivery is uncertain; `reason` says which. The person dismisses it. */
  state: 'queued' | 'submitting' | 'failed';
  reason: string;
}

/** One question the agent asks the person. `allowCustom` means a typed answer is accepted next to the options. */
export interface PendingRequestQuestion {
  id: string;
  header?: string;
  question: string;
  options: Array<{ label: string; description?: string }>;
  multiSelect?: boolean;
  allowCustom?: boolean;
}

/** A request a structured provider has raised and is still waiting on. Only questions stay open; approvals are declined. */
export interface PendingRequestSummary {
  requestId: string;
  kind: 'command' | 'file_change' | 'permission' | 'mcp' | 'question';
  summary: string;
  questions: PendingRequestQuestion[];
  turnId?: string;
  /**
   * `live` (or omitted): the provider is waiting and the answer goes straight to it. `message`: the provider asked in a message and
   * moved on, so the answer is sent as a normal message that quotes the question.
   */
  responseMode?: 'live' | 'message';
  openedAt: string;
}

/** Body of `POST /api/sessions/:id/requests/:requestId`. `answers` maps a question id to the chosen or typed answers. */
export type SessionRequestResponse =
  | { decision: 'answer'; answers: Record<string, string[]>; text?: string }
  | { decision: 'decline' };

/**
 * Body of `POST /api/sessions/:id/keys`: a complete message with `keys: ['Enter']` (queued when it carries a `submissionId`), or
 * `keys: ['Escape']` to stop the running turn.
 */
export interface SessionKeystrokeRequest {
  /** Idempotent, server-owned delivery of a complete chat draft. */
  submissionId?: string;
  text?: string;
  keys?: string[];
  submittedText?: string;
  imageIds?: string[];
}

export interface LoginRequest {
  password: string;
}

export interface AuthState {
  authenticated: boolean;
  tailscaleEnabled?: boolean;
  user?: {
    login?: string;
    displayName?: string;
    via: 'password' | 'tailscale';
  };
  csrfToken?: string;
}

// Only the authentication guard may emit this code, before executing an action.
export const INVALID_CSRF_TOKEN_CODE = 'invalid_csrf_token';

export interface EditableProjectSettings {
  directoryName: string;
  path: string;
  exists: boolean;
  active: boolean;
  displayName?: string;
  allowedLocalhostPorts: number[];
  tags: string[];
  notes?: string;
}

export interface TreeResponse {
  projects: ProjectSummary[];
  boundSessions: BoundSession[];
  /** Providers whose lane is enabled in config (`structuredSessions.<provider>.enabled`): only these can run conversations. */
  structuredProviders: ProviderId[];
  lastIndexedAt?: string;
}

export interface UiPreferences {
  recentActivitySortEnabled: boolean;
  manualProjectOrder: string[];
}

export interface SettingsSummary {
  configPath: string;
  agentConsolePath: string;
  projectsRoot: string;
  serverHost: string;
  serverPort: number;
  security: {
    trustTailscaleHeaders: boolean;
    cookieSecure: boolean;
    sessionTtlHours: number;
  };
  projects: EditableProjectSettings[];
}

export interface DirectoryBrowserEntry {
  name: string;
  path: string;
  isSymlink: boolean;
}

export interface DirectoryBrowserResponse {
  currentPath: string;
  parentPath?: string;
  homePath: string;
  rootPath: string;
  directories: DirectoryBrowserEntry[];
}

export interface UpdateGlobalSettingsRequest {
  projectsRoot: string;
  serverHost: string;
  serverPort: number;
  sessionTtlHours: number;
  cookieSecure: boolean;
  trustTailscaleHeaders: boolean;
}

export interface UpdateProjectSettingsRequest {
  active: boolean;
  displayName?: string;
  allowedLocalhostPorts: number[];
  tags: string[];
  notes?: string;
}

export interface CreateProjectSettingsRequest {
  path: string;
}

export interface CreateDirectoryRequest {
  parentPath: string;
  name: string;
}

export interface UpdateUiPreferencesRequest {
  recentActivitySortEnabled?: boolean;
  manualProjectOrder?: string[];
}

export interface RenameConversationRequest {
  title: string;
}

export type SessionEvent =
  | { type: 'grants.updated'; grantId: string; change: 'grant' | 'use'; timestamp: string }
  | {
      type: 'session.updated';
      session: BoundSession;
    }
  | {
      type: 'session.screen-updated';
      sessionId: string;
      projectSlug: string;
      provider: ProviderId;
      conversationRef: string;
      screen: SessionScreen;
      timestamp: string;
    }
  | {
      type: 'session.transcript-updated';
      sessionId: string;
      projectSlug: string;
      provider: ProviderId;
      conversationRef: string;
      timestamp: string;
    }
  | {
      type: 'session.user-input';
      sessionId: string;
      projectSlug: string;
      provider: ProviderId;
      conversationRef: string;
      messageId: string;
      text: string;
      images?: ImageAttachment[];
      timestamp: string;
    }
  | {
      type: 'conversation.index-updated';
      projectSlug?: string;
      provider?: ProviderId;
      conversationRef?: string;
      timestamp: string;
    }
  | {
      type: 'session.released';
      sessionId: string;
      conversationRef: string;
      projectSlug: string;
      provider: ProviderId;
      timestamp: string;
    }
  | {
      type: 'heartbeat';
      timestamp: string;
    };

export interface ApiErrorShape {
  error: string;
  details?: unknown;
}

export interface WikiPage {
  supersededBy?: string | null;
  revision: number;
  title: string;
  body: string;
  summary: string;
  author: string;
  checkout: string;
  branch: string | null;
  headCommit: string | null;
  createdAt: string;
  links: string[];
  backlinks: string[];
}

export interface WikiPageSummary {
  supersededBy?: string | null;
  title: string;
  revision: number;
  updatedAt: string;
  author: string;
  summary: string;
}

export interface WikiHistoryEntry {
  supersededBy?: string | null;
  revision: number;
  summary: string;
  author: string;
  checkout: string;
  branch: string | null;
  headCommit: string | null;
  createdAt: string;
}

export interface WikiListResponse {
  pages: WikiPageSummary[];
  total: number;
  nextOffset: number | null;
}

export interface WikiHistoryResponse {
  revisions: WikiHistoryEntry[];
  total: number;
  nextOffset: number | null;
}

export interface WikiSearchResponse {
  pageCount: number;
  results: Array<{ title: string; revision: number; updatedAt: string; supersededBy?: string | null; snippet: string; matchedTerms: string[] }>;
}

export type AgentGrantAction = 'launch_session' | 'restart_session' | 'close_session';
export interface AgentGrantDefinition {
  grantee: { kind: 'session' | 'assignment' | 'project'; id: string };
  actions: AgentGrantAction[];
  scope: string;
  /** Empty means all configured projects. Free-text scope remains the work boundary. */
  projectSlugs: string[];
  limits: { maxConcurrentSessions: number | null; models: string[] };
  expiry: { kind: 'until_revoked' | 'assignment_finished'; assignmentId?: string };
}
export interface AgentGrant extends AgentGrantDefinition {
  id: string;
  status: 'pending' | 'active' | 'denied' | 'revoked' | 'expired';
  createdByAssignmentId: string;
  requesterName: string;
  granteeName: string;
  reason?: string;
  provenance?: { kind: 'human_message' | 'approval'; quote: string; sessionId?: string; messageId?: string;
    recordedGrantee?: AgentGrantDefinition['grantee'];
    handoffs?: Array<{ fromAssignmentId: string; toAssignmentId: string; timestamp: string }>;
    projectCorrections?: Array<{ assignmentId: string; corrections: Record<string, string>; timestamp: string }>;
  };
  createdAt: string;
  decidedAt?: string;
}
export interface AgentGrantUse {
  id: string; grantId: string; assignmentId: string; action: AgentGrantAction;
  sessionId?: string; timestamp: string; detail: Record<string, unknown>;
}
export interface AgentLaunchContext {
  launchedBy: string;
  launcherName: string;
  grantIds: string[];
  requestId: string;
  model?: string;
  effort?: string;
  supervisorId: string;
  /** When the person first sent a message in this chat. Present: the chat is no longer driven by the agent alone. */
  humanRepliedAt?: string;
}
/**
 * Who is driving a chat that an agent launched, or nothing once the person has replied in it. The chat list hides a chat
 * only while this returns something; a chat the person answered is theirs as well and is listed like any other.
 */
export function agentDrivenBy(context: AgentLaunchContext | undefined): { launcherName: string } | undefined {
  return context && !context.humanRepliedAt ? { launcherName: context.launcherName } : undefined;
}
export interface AgentGrantsSnapshot { grants: AgentGrant[]; uses: AgentGrantUse[]; nextUseOffset: number | null }

export interface AgentSessionRequest {
  id: string; assignmentId: string; grantId: string; action: AgentGrantAction;
  status: 'queued' | 'starting' | 'completed' | 'failed' | 'cancelled';
  sessionId: string; title?: string; reason: string | null; updatedAt: string;
  outcome?: 'queued' | 'starting' | 'attention_required' | 'working' | 'completed' | 'failed' | 'cancelled';
  queuePosition?: number; attentionRequired?: boolean; launchConfirmed?: boolean;
}
export interface AgentSessionRequests {
  requests: AgentSessionRequest[]; availableBytes?: number; requiredBytes: number;
  /** Single-request responses repeat the launch signal at the top level. */
  outcome?: AgentSessionRequest['outcome']; attentionRequired?: boolean; launchConfirmed?: boolean; reason?: string | null;
}
export interface AgentSessionCancellation extends AgentSessionRequests { cancelled: boolean; reason?: string }

/** A scheduled heartbeat as the operator's browser view sees it. Event times are Unix milliseconds. */
export interface OperatorHeartbeat {
  id: string;
  kind: 'own' | 'checker' | 'static';
  sessionId: string;
  assignmentId: string | null;
  creator: string;
  voice: 'agent' | 'owner';
  intervalSeconds: number;
  nextFireAt: string;
  endsAt: string | null;
  endOnFinish: boolean;
  maxRounds: number | null;
  role: string | null;
  prompt: string;
  skipNoActivity: boolean;
  /** A one-time wake: it fires once at its wake time, then ends, and `intervalSeconds` is unused. */
  once: boolean;
  state: 'scheduled' | 'running' | 'ended' | 'failed';
  lastFireAt: string | null;
  lastOutcome: string | null;
  lastSkipReason: string | null;
  /** The target conversation, or null when its session row no longer exists. */
  target: { title: string | null; projectSlug: string; provider: ProviderId; conversationRef: string } | null;
}

export interface OperatorHeartbeatPage { heartbeats: OperatorHeartbeat[]; nextOffset: number | null }

export interface HeartbeatEvent { seq: number; runId: string | null; at: number; kind: string; detail: Record<string, unknown> }

/** `nextAfter` follows an `after` read; `olderBefore` follows a `before` read. */
export interface HeartbeatEventPage { events: HeartbeatEvent[]; nextAfter?: number | null; olderBefore?: number | null }
