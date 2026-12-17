import type {
  AgentGrant, AgentGrantDefinition, AgentGrantsSnapshot, AgentReference,
  AuthState,
  HeartbeatEventPage, OperatorHeartbeat, OperatorHeartbeatPage,
  ImageAttachment,
  BoundSession,
  ModelProfileKey,
  ModelProfilesResponse,
  ConversationHistoryPage,
  ConversationSearchResponse,
  ConversationTimeline,
  CreateDirectoryRequest,
  CreateProjectSettingsRequest,
  DirectoryBrowserResponse,
  EditableProjectSettings,
  RefreshTreeRequest,
  RenameConversationRequest,
  SettingsSummary,
  SessionScreen,
  SessionInputResponse,
  SessionModelProfileResponse,
  SessionRequestResponse,
  UiPreferences,
  SessionKeystrokeRequest,
  StartConversationRequest,
  StartConversationResponse,
  TreeResponse,
  UpdateGlobalSettingsRequest,
  UpdateProjectSettingsRequest,
  UpdateUiPreferencesRequest,
  WorkerPanelSnapshot,
  WorkerOpeningMessage,
  WorkerProjectOverview,
  WikiHistoryResponse,
  WikiListResponse,
  WikiPage,
  WikiSearchResponse,
} from '@agent-console/shared';
import { INVALID_CSRF_TOKEN_CODE } from '@agent-console/shared';
import { queryClient } from './query-client';

export class ApiError extends Error {
  details?: unknown;
  status?: number;
  code?: string;

  constructor(message: string, options: { details?: unknown; status?: number; code?: string } = {}) {
    super(message);
    this.name = 'ApiError';
    this.details = options.details;
    this.status = options.status;
    this.code = options.code;
  }
}

let authRefresh: Promise<AuthState> | undefined;

async function refreshAuthentication(rejectedToken: string | undefined): Promise<AuthState> {
  const current = queryClient.getQueryData<AuthState>(['auth']);
  // A concurrent request or normal auth refetch may have already repaired the cache.
  if (current?.authenticated && current.csrfToken && current.csrfToken !== rejectedToken) {
    return current;
  }
  if (!authRefresh) {
    authRefresh = (async () => {
      // Abort older auth HTTP responses as well as their cache writes: a late
      // Set-Cookie header could otherwise replace the recovered login cookie.
      await queryClient.cancelQueries({ queryKey: ['auth'], exact: true });
      const state = await request<AuthState>('/api/auth/me', { cache: 'no-store' });
      queryClient.setQueryData(['auth'], state);
      return state;
    })().finally(() => {
      authRefresh = undefined;
    });
  }
  return authRefresh;
}

async function request<T>(input: string, init: RequestInit = {}, csrfToken?: string, retryCsrf = true): Promise<T> {
  const mutating = !['GET', 'HEAD', 'OPTIONS'].includes((init.method ?? 'GET').toUpperCase());
  const current = queryClient.getQueryData<AuthState>(['auth']);
  const token = mutating && current ? current.csrfToken : csrfToken;
  const headers = new Headers(init.headers);
  if (init.body !== undefined && !headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }
  if (token) {
    headers.set('x-csrf-token', token);
  }

  const response = await fetch(input, {
    credentials: 'include',
    ...init,
    headers,
  });

  if (response.status === 204) {
    return undefined as T;
  }

  const body = await response.json().catch(() => undefined);
  if (!response.ok) {
    if (retryCsrf && mutating && response.status === 403 && body?.code === INVALID_CSRF_TOKEN_CODE) {
      const state = await refreshAuthentication(token);
      if (!state.authenticated || !state.csrfToken) {
        throw new ApiError('Authentication required. Sign in to submit your draft.', { status: 401 });
      }
      // The server rejected CSRF before executing the action. Never replay other failures.
      return request<T>(input, init, state.csrfToken, false);
    }
    throw new ApiError(body?.error ?? 'Request failed.', {
      details: body?.details,
      status: response.status,
      code: typeof body?.code === 'string' ? body.code : undefined,
    });
  }
  return body as T;
}

export const api = {
  sessionRequests: () => request<import('@agent-console/shared').AgentSessionRequests>('/api/grants/session-requests'),
  cancelSessionRequest: (id: string, csrfToken?: string) => request<import('@agent-console/shared').AgentSessionCancellation>(
    `/api/grants/session-requests/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: '{}' }, csrfToken),
  grants: (useOffset = 0) => request<AgentGrantsSnapshot>(`/api/grants?useOffset=${useOffset}`),
  decideGrant: (id: string, decision: 'approve' | 'deny', definition?: AgentGrantDefinition, csrfToken?: string) =>
    request<{ grant: AgentGrant }>(`/api/grants/${encodeURIComponent(id)}/decision`, { method: 'POST', body: JSON.stringify({ decision, definition }) }, csrfToken),
  revokeGrant: (id: string, csrfToken?: string) => request<{ grant: AgentGrant }>(`/api/grants/${encodeURIComponent(id)}/revoke`, { method: 'POST', body: '{}' }, csrfToken),
  heartbeats: (offset = 0, status: 'live' | 'all' = 'live') =>
    request<OperatorHeartbeatPage>(`/api/heartbeats?status=${status}&offset=${offset}`),
  heartbeat: (id: string) => request<{ heartbeat: OperatorHeartbeat }>(`/api/heartbeats/${encodeURIComponent(id)}`),
  /** The newest events before `before`, oldest first. */
  heartbeatEvents: (id: string, before = Number.MAX_SAFE_INTEGER) =>
    request<HeartbeatEventPage>(`/api/heartbeats/${encodeURIComponent(id)}/events?before=${before}`),
  stopHeartbeat: (id: string, csrfToken?: string) =>
    request<{ stopped: boolean }>(`/api/heartbeats/${encodeURIComponent(id)}`, { method: 'DELETE' }, csrfToken),
  grantPushKey: () => request<{ publicKey: string }>('/api/grants/push-key'),
  subscribeGrantPush: (subscription: PushSubscriptionJSON, csrfToken?: string) => request<{ subscribed: boolean }>('/api/grants/push-subscriptions', { method: 'POST', body: JSON.stringify(subscription) }, csrfToken),
  workers: () => request<WorkerPanelSnapshot>('/api/workers'),
  workerOpeningMessage: (id: string) => request<WorkerOpeningMessage>(`/api/workers/${encodeURIComponent(id)}/opening-message`),
  workerProjectOverview: (id: string) => request<WorkerProjectOverview>(`/api/workers/${encodeURIComponent(id)}/project-overview`),
  summarizeWorkerProject: (id: string) => request<WorkerProjectOverview>(`/api/workers/${encodeURIComponent(id)}/project-overview`,
    { method: 'POST', body: '{}' }),
  setWorkerTracking: (enabled: boolean) => request<WorkerPanelSnapshot>('/api/workers/tracking',
    { method: 'POST', body: JSON.stringify({ enabled }) }),
  refreshWorkers: (intervalMinutes: number) => request<WorkerPanelSnapshot>('/api/workers/refresh',
    { method: 'POST', body: JSON.stringify({ intervalMinutes }) }),
  uploadImage: async (sessionId: string, file: Blob, csrfToken?: string): Promise<ImageAttachment> => {
    const response = await request<{ image: ImageAttachment }>(`/api/sessions/${encodeURIComponent(sessionId)}/images`, {
      method: 'POST', body: file, headers: { 'content-type': file.type },
    }, csrfToken);
    return response.image;
  },
  authState: ({ signal }: { signal?: AbortSignal } = {}) =>
    request<AuthState>('/api/auth/me', { cache: 'no-store', signal }),
  login: (password: string) => request<AuthState>('/api/auth/login', { method: 'POST', body: JSON.stringify({ password }) }),
  logout: (csrfToken?: string) => request<void>('/api/auth/logout', { method: 'POST', body: '{}' }, csrfToken),
  tree: ({ signal }: { signal?: AbortSignal } = {}) => request<TreeResponse>('/api/projects/tree', { signal }),
  projectHistory: (
    projectSlug: string,
    provider: string,
    options: { cursor?: string; limit?: number; signal?: AbortSignal } = {},
  ) => {
    const params = new URLSearchParams({ provider });
    if (options.cursor) params.set('cursor', options.cursor);
    if (options.limit !== undefined) params.set('limit', String(options.limit));
    return request<ConversationHistoryPage>(
      `/api/projects/${encodeURIComponent(projectSlug)}/history?${params.toString()}`,
      { signal: options.signal },
    );
  },
  agentReference: (reference: { projectSlug: string; provider: string; conversationRef: string }) =>
    request<AgentReference>(`/api/agent-reference?${new URLSearchParams(reference)}`),
  wikiList: (projectSlug: string, offset = 0) => request<WikiListResponse>(
    `/api/wiki/${encodeURIComponent(projectSlug)}/pages?offset=${offset}`,
  ),
  wikiSearch: (projectSlug: string, query: string) => request<WikiSearchResponse>(
    `/api/wiki/${encodeURIComponent(projectSlug)}/search?${new URLSearchParams({ query })}`,
  ),
  wikiRead: (projectSlug: string, title: string, revision?: number) => {
    const params = new URLSearchParams({ title });
    if (revision !== undefined) params.set('revision', String(revision));
    return request<{ page: WikiPage | null }>(`/api/wiki/${encodeURIComponent(projectSlug)}/page?${params}`);
  },
  wikiHistory: (projectSlug: string, title: string, offset = 0) => request<WikiHistoryResponse>(
    `/api/wiki/${encodeURIComponent(projectSlug)}/history?${new URLSearchParams({ title, offset: String(offset) })}`,
  ),
  wikiWrite: (projectSlug: string, body: { title: string; body: string; baseRevision: number | null; summary?: string; supersededBy?: string | null }, csrfToken?: string) =>
    request<{ page: WikiPage }>(`/api/wiki/${encodeURIComponent(projectSlug)}/page`,
      { method: 'PUT', body: JSON.stringify(body) }, csrfToken),
  searchConversations: (query: string, options: { limit?: number; signal?: AbortSignal } = {}) => {
    const params = new URLSearchParams({ q: query });
    if (options.limit !== undefined) {
      params.set('limit', String(options.limit));
    }
    return request<ConversationSearchResponse>(`/api/search/conversations?${params.toString()}`, {
      signal: options.signal,
    });
  },
  refreshTree: (csrfToken?: string, body: RefreshTreeRequest = {}) => request<TreeResponse>(
    '/api/projects/refresh',
    { method: 'POST', body: JSON.stringify(body) },
    csrfToken,
  ),
  timeline: (
    projectSlug: string,
    provider: string,
    conversationRef: string,
    options: { before?: number; limit?: number } = {},
  ) => {
    const params = new URLSearchParams();
    if (options.before !== undefined) {
      params.set('before', String(options.before));
    }
    if (options.limit !== undefined) {
      params.set('limit', String(options.limit));
    }
    const query = params.size > 0 ? `?${params.toString()}` : '';
    return request<ConversationTimeline>(`/api/conversations/${encodeURIComponent(projectSlug)}/${provider}/${encodeURIComponent(conversationRef)}/messages${query}`);
  },
  bindConversation: (
    projectSlug: string,
    provider: string,
    conversationRef: string,
    csrfToken?: string,
    options: { force?: boolean; initialPrompt?: string; confirmExternalHandoff?: boolean } = {},
  ) => request<{ session: BoundSession }>(
    `/api/conversations/${encodeURIComponent(projectSlug)}/${provider}/${encodeURIComponent(conversationRef)}/bind`,
    {
      method: 'POST',
      body: JSON.stringify({
        force: options.force === true,
        initialPrompt: options.initialPrompt,
        ...(options.confirmExternalHandoff === true ? { confirmExternalHandoff: true } : {}),
      }),
    },
    csrfToken,
  ),
  bindNewConversation: (projectSlug: string, provider: string, csrfToken?: string) =>
    request<{ session: BoundSession; conversationRef: string }>(
      `/api/conversations/${encodeURIComponent(projectSlug)}/${provider}/new/bind`,
      { method: 'POST', body: JSON.stringify({}) },
      csrfToken,
    ),
  /** Provider-neutral Start: the server routes the prompt to a provider, creates the structured session and sends the prompt. */
  startConversation: (projectSlug: string, body: StartConversationRequest, csrfToken?: string) =>
    request<StartConversationResponse>(
      `/api/conversations/${encodeURIComponent(projectSlug)}/start`,
      { method: 'POST', body: JSON.stringify(body) },
      csrfToken,
    ),
  renameConversation: (projectSlug: string, provider: string, conversationRef: string, body: RenameConversationRequest, csrfToken?: string) =>
    request<{ conversation: ConversationTimeline['conversation'] }>(
      `/api/conversations/${encodeURIComponent(projectSlug)}/${provider}/${encodeURIComponent(conversationRef)}/title`,
      { method: 'PUT', body: JSON.stringify(body) },
      csrfToken,
    ),
  sendKeystrokes: (sessionId: string, body: SessionKeystrokeRequest, csrfToken?: string) =>
    request<SessionInputResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/keys`, { method: 'POST', body: JSON.stringify(body) }, csrfToken),
  /** Answer (or decline) a question an app-server session is waiting on. */
  answerSessionRequest: (sessionId: string, requestId: string, body: SessionRequestResponse, csrfToken?: string) =>
    request<{ session: BoundSession }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/requests/${encodeURIComponent(requestId)}`,
      { method: 'POST', body: JSON.stringify(body) },
      csrfToken,
    ),
  cancelQueuedInput: (sessionId: string, requestId: string, csrfToken?: string) =>
    request<SessionInputResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/queued-inputs/${encodeURIComponent(requestId)}`, { method: 'DELETE' }, csrfToken),
  modelProfiles: () => request<ModelProfilesResponse>('/api/model-profiles', { cache: 'no-store' }),
  setSessionThinkingEffort: (sessionId: string, effort: string, csrfToken?: string) =>
    request<SessionModelProfileResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/thinking-effort`,
      { method: 'POST', body: JSON.stringify({ effort }) }, csrfToken),
  setSessionModelProfile: (sessionId: string, profile: ModelProfileKey, csrfToken?: string) =>
    request<SessionModelProfileResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/model-profile`,
      { method: 'POST', body: JSON.stringify({ profile }) },
      csrfToken,
    ),
  cancelSessionModelProfileRequest: (sessionId: string, requestId: string, csrfToken?: string) =>
    request<SessionModelProfileResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/model-profile/requests/${encodeURIComponent(requestId)}`,
      { method: 'DELETE' },
      csrfToken,
    ),
  sessionScreen: (sessionId: string) =>
    request<{ session: BoundSession; screen: SessionScreen }>(`/api/sessions/${encodeURIComponent(sessionId)}/screen`),
  releaseSession: (sessionId: string, csrfToken?: string) => request<void>(`/api/sessions/${encodeURIComponent(sessionId)}/release`, { method: 'POST', body: '{}' }, csrfToken),
  suspendSession: (sessionId: string, csrfToken?: string) => request<{ session: BoundSession }>(`/api/sessions/${encodeURIComponent(sessionId)}/suspend`, { method: 'POST', body: '{}' }, csrfToken),
  resumeSession: (sessionId: string, csrfToken?: string) => request<{ session: BoundSession }>(`/api/sessions/${encodeURIComponent(sessionId)}/resume`, { method: 'POST', body: '{}' }, csrfToken),
  settings: () => request<SettingsSummary>('/api/settings'),
  networkInfo: () => request<{ tailscaleIpv4?: string }>('/api/settings/network'),
  uiPreferences: () => request<UiPreferences>('/api/settings/ui-preferences'),
  browseDirectories: (directoryPath?: string) =>
    request<DirectoryBrowserResponse>(directoryPath ? `/api/settings/directories?path=${encodeURIComponent(directoryPath)}` : '/api/settings/directories'),
  createDirectory: (body: CreateDirectoryRequest, csrfToken?: string) =>
    request<{ path: string }>('/api/settings/directories', { method: 'POST', body: JSON.stringify(body) }, csrfToken),
  updateGlobalSettings: (body: UpdateGlobalSettingsRequest, csrfToken?: string) =>
    request<{ settings: SettingsSummary; restartRequired: boolean }>('/api/settings/global', { method: 'PUT', body: JSON.stringify(body) }, csrfToken),
  createProject: (body: CreateProjectSettingsRequest, csrfToken?: string) =>
    request<{ project: EditableProjectSettings }>('/api/settings/projects', { method: 'POST', body: JSON.stringify(body) }, csrfToken),
  updateProjectSettings: (directoryName: string, body: UpdateProjectSettingsRequest, csrfToken?: string) =>
    request<{ project: EditableProjectSettings }>(`/api/settings/projects/${encodeURIComponent(directoryName)}`, { method: 'PUT', body: JSON.stringify(body) }, csrfToken),
  updateUiPreferences: (body: UpdateUiPreferencesRequest, csrfToken?: string) =>
    request<{ preferences: UiPreferences }>('/api/settings/ui-preferences', { method: 'PUT', body: JSON.stringify(body) }, csrfToken),
  deleteProject: (directoryName: string, csrfToken?: string) =>
    request<void>(`/api/settings/projects/${encodeURIComponent(directoryName)}`, { method: 'DELETE' }, csrfToken),
  restartServer: (csrfToken?: string) => request<{ restarting: boolean }>('/api/settings/restart', { method: 'POST', body: '{}' }, csrfToken),
};
