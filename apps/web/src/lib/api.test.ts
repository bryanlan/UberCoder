import { afterEach, describe, expect, it, vi } from 'vitest';
import { INVALID_CSRF_TOKEN_CODE, type AuthState, type SessionKeystrokeRequest } from '@agent-console/shared';
import { api, ApiError } from './api';
import { queryClient } from './query-client';

function response(status: number, body: unknown) {
  return { status, ok: status >= 200 && status < 300, json: async () => body };
}

const csrfRejection = () => response(403, { error: 'Invalid CSRF token.', code: INVALID_CSRF_TOKEN_CODE });
const authenticated = (csrfToken: string): AuthState => ({ authenticated: true, csrfToken });
const chat: SessionKeystrokeRequest = { text: 'Keep this draft', keys: ['Enter'], submittedText: 'Keep this draft' };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function installSuccessfulFetch(): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async () => ({
    status: 200,
    ok: true,
    json: async () => ({ session: { id: 'session-1' } }),
  }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function requestBody(fetchMock: ReturnType<typeof vi.fn>): Record<string, unknown> {
  const init = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
  return JSON.parse(String(init?.body)) as Record<string, unknown>;
}

function requestInit(fetchMock: ReturnType<typeof vi.fn>, index: number): RequestInit {
  return fetchMock.mock.calls[index]?.[1] as RequestInit;
}

afterEach(() => {
  queryClient.clear();
  vi.unstubAllGlobals();
});

describe('Reading a session screen', () => {
  it('asks for the synthesized status without a line count', async () => {
    const fetchMock = installSuccessfulFetch();
    await api.sessionScreen('session/1');
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/sessions/session%2F1/screen');
  });
});

describe('Answering a question the agent asked', () => {
  it('posts the answer to the request route with the CSRF token and encodes the ids', async () => {
    const fetchMock = installSuccessfulFetch();
    const body = { decision: 'answer' as const, answers: { schema: ['Strict'] }, text: 'and fast' };
    const result = await api.answerSessionRequest('session/1', 'request 7', body, 'token-1');

    expect(result).toEqual({ session: { id: 'session-1' } });
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/sessions/session%2F1/requests/request%207');
    expect(requestInit(fetchMock, 0).method).toBe('POST');
    expect(new Headers(requestInit(fetchMock, 0).headers).get('x-csrf-token')).toBe('token-1');
    expect(requestBody(fetchMock)).toEqual(body);
  });

  it('posts a decline', async () => {
    const fetchMock = installSuccessfulFetch();
    await api.answerSessionRequest('session-1', 'q1', { decision: 'decline' }, 'token-1');
    expect(requestBody(fetchMock)).toEqual({ decision: 'decline' });
  });

  it('reports a request that is no longer waiting as a 404 error, without replaying it', async () => {
    const fetchMock = vi.fn().mockResolvedValue(response(404, { error: 'That request is no longer waiting for an answer.' }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(api.answerSessionRequest('session-1', 'q1', { decision: 'decline' }, 'token-1'))
      .rejects.toMatchObject({ status: 404, message: 'That request is no longer waiting for an answer.' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('CSRF recovery', () => {
  it('refreshes auth, retries the same chat once and uses the recovered token for later actions', async () => {
    queryClient.setQueryData(['auth'], authenticated('old-token'));
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(csrfRejection())
      .mockResolvedValueOnce(response(200, authenticated('new-token')))
      .mockResolvedValue(response(200, { session: { id: 'session-1' } }));
    vi.stubGlobal('fetch', fetchMock);

    await api.sendKeystrokes('session-1', chat, 'old-token');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[1]).toEqual(['/api/auth/me', expect.objectContaining({ cache: 'no-store', credentials: 'include' })]);
    expect(queryClient.getQueryData(['auth'])).toEqual(authenticated('new-token'));
    const first = requestInit(fetchMock, 0);
    const retry = requestInit(fetchMock, 2);
    expect(new Headers(first.headers).get('x-csrf-token')).toBe('old-token');
    expect(new Headers(retry.headers).get('x-csrf-token')).toBe('new-token');
    expect(retry.body).toBe(first.body);
    expect(JSON.parse(String(retry.body))).toEqual(chat);

    await api.setSessionModelProfile('session-1', 'high', 'old-token');
    expect(new Headers(requestInit(fetchMock, 3).headers).get('x-csrf-token')).toBe('new-token');
  });

  it('shares one auth refresh and lets delayed stale rejections use the recovered token', async () => {
    queryClient.setQueryData(['auth'], authenticated('old-token'));
    const refreshed = deferred<ReturnType<typeof response>>();
    const delayedRejection = deferred<ReturnType<typeof response>>();
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      if (url === '/api/auth/me') return refreshed.promise;
      if (new Headers(init.headers).get('x-csrf-token') === 'new-token') return response(200, { session: { id: url } });
      if (url.includes('session-3')) return delayedRejection.promise;
      return csrfRejection();
    });
    vi.stubGlobal('fetch', fetchMock);

    const sends = [1, 2, 3].map(id => api.sendKeystrokes(`session-${id}`, chat, 'old-token'));
    await vi.waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => url === '/api/auth/me')).toHaveLength(1));
    refreshed.resolve(response(200, authenticated('new-token')));
    await Promise.all(sends.slice(0, 2));
    delayedRejection.resolve(csrfRejection());
    await Promise.all(sends);

    expect(fetchMock.mock.calls.filter(([url]) => url === '/api/auth/me')).toHaveLength(1);
    for (const id of [1, 2, 3]) expect(fetchMock.mock.calls.filter(([url]) => url.includes(`session-${id}`))).toHaveLength(2);
  });

  it('stops after one retry when CSRF is rejected again', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(csrfRejection())
      .mockResolvedValueOnce(response(200, authenticated('new-token')))
      .mockResolvedValueOnce(csrfRejection());
    vi.stubGlobal('fetch', fetchMock);

    await expect(api.sendKeystrokes('session-1', chat, 'old-token')).rejects.toMatchObject({ status: 403 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('updates unauthenticated state and does not resend a draft when sign-in is required', async () => {
    queryClient.setQueryData(['auth'], authenticated('old-token'));
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(csrfRejection())
      .mockResolvedValueOnce(response(200, { authenticated: false }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(api.sendKeystrokes('session-1', chat, 'old-token')).rejects.toMatchObject({ status: 401 });
    expect(queryClient.getQueryData(['auth'])).toEqual({ authenticated: false });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('allows another recovery after an auth refresh fails', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(csrfRejection())
      .mockRejectedValueOnce(new TypeError('Connection lost'))
      .mockResolvedValueOnce(csrfRejection())
      .mockResolvedValueOnce(response(200, authenticated('new-token')))
      .mockResolvedValueOnce(response(200, { session: { id: 'session-1' } }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(api.sendKeystrokes('session-1', chat, 'old-token')).rejects.toThrow('Connection lost');
    await api.sendKeystrokes('session-1', chat, 'old-token');
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it.each([401, 403, 409, 500])('never replays an ordinary HTTP %s error', async status => {
    const fetchMock = vi.fn().mockResolvedValue(response(status, { error: 'Invalid CSRF token.' }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(api.sendKeystrokes('session-1', chat, 'old-token')).rejects.toMatchObject({ status });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('never replays a network error with uncertain delivery', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('Connection lost'));
    vi.stubGlobal('fetch', fetchMock);

    await expect(api.sendKeystrokes('session-1', chat, 'old-token')).rejects.toThrow('Connection lost');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries binary uploads with the same bytes and content type', async () => {
    const file = new Blob(['fixture image bytes'], { type: 'image/png' });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(csrfRejection())
      .mockResolvedValueOnce(response(200, authenticated('new-token')))
      .mockResolvedValueOnce(response(200, { image: { id: 'image-1' } }));
    vi.stubGlobal('fetch', fetchMock);

    expect(await api.uploadImage('session-1', file, 'old-token')).toEqual({ id: 'image-1' });
    for (const index of [0, 2]) {
      expect(requestInit(fetchMock, index).body).toBe(file);
      expect(new Headers(requestInit(fetchMock, index).headers).get('content-type')).toBe('image/png');
    }
  });

  it('aborts the older auth HTTP request before refreshing authentication', async () => {
    queryClient.setQueryData(['auth'], authenticated('old-token'));
    const oldResponse = deferred<ReturnType<typeof response>>();
    const fetchMock = vi.fn()
      .mockReturnValueOnce(oldResponse.promise)
      .mockResolvedValueOnce(csrfRejection())
      .mockImplementationOnce(() => {
        expect(requestInit(fetchMock, 0).signal?.aborted).toBe(true);
        return Promise.resolve(response(200, authenticated('new-token')));
      })
      .mockResolvedValueOnce(response(200, { session: { id: 'session-1' } }));
    vi.stubGlobal('fetch', fetchMock);
    const pending = queryClient.fetchQuery({ queryKey: ['auth'], queryFn: api.authState }).catch(() => undefined);
    expect(requestInit(fetchMock, 0).signal?.aborted).toBe(false);

    await api.sendKeystrokes('session-1', chat, 'old-token');
    oldResponse.resolve(response(200, authenticated('old-token')));
    await pending;
    expect(queryClient.getQueryData(['auth'])).toEqual(authenticated('new-token'));
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});

describe('api.bindConversation', () => {
  it('omits external handoff confirmation from ordinary Codex recovery binds', async () => {
    const fetchMock = installSuccessfulFetch();

    await api.bindConversation('plaidbasic', 'codex', 'conversation-1', 'csrf-token', {
      force: true,
      initialPrompt: 'Continue working',
    });

    expect(requestBody(fetchMock)).toEqual({
      force: true,
      initialPrompt: 'Continue working',
    });
  });

  it('sends external handoff confirmation when the user explicitly confirms it', async () => {
    const fetchMock = installSuccessfulFetch();

    await api.bindConversation('demo', 'claude', 'conversation-2', 'csrf-token', {
      confirmExternalHandoff: true,
    });

    expect(requestBody(fetchMock)).toEqual({
      force: false,
      confirmExternalHandoff: true,
    });
  });
});

describe('api.bindNewConversation', () => {
  it('sends an empty body', async () => {
    const fetchMock = installSuccessfulFetch();

    await api.bindNewConversation('demo', 'codex', 'csrf-token');

    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/conversations/demo/codex/new/bind');
    expect(requestBody(fetchMock)).toEqual({});
  });
});

describe('api.startConversation', () => {
  it('posts the body to the project start route with the CSRF token and encodes the project', async () => {
    const fetchMock = installSuccessfulFetch();

    await api.startConversation('demo project', { prompt: 'Fix the login bug' }, 'csrf-token');

    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/conversations/demo%20project/start');
    expect(requestInit(fetchMock, 0).method).toBe('POST');
    expect(new Headers(requestInit(fetchMock, 0).headers).get('x-csrf-token')).toBe('csrf-token');
    expect(requestBody(fetchMock)).toEqual({ prompt: 'Fix the login bug' });

    await api.startConversation('demo', { prompt: 'Plan it', level: 'ultra' }, 'csrf-token');
    expect(JSON.parse(String(requestInit(fetchMock, 1).body))).toEqual({ prompt: 'Plan it', level: 'ultra' });
  });

  it('returns the server answer including a routing warning', async () => {
    const answer = { session: { id: 'session-9' }, conversationRef: 'ref-9', provider: 'codex', warning: 'Routing failed.' };
    vi.stubGlobal('fetch', vi.fn(async () => response(200, answer)));

    await expect(api.startConversation('demo', { prompt: 'hello' })).resolves.toEqual(answer);
  });

  it('raises the server error message', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response(409, { error: 'No structured provider is enabled.' })));

    await expect(api.startConversation('demo', { prompt: 'hello' })).rejects.toMatchObject({ message: 'No structured provider is enabled.', status: 409 });
  });
});

describe('model profile list', () => {
  it('reads the server-owned list from /api/model-profiles', async () => {
    const list = { loadedAt: 'now', providers: { codex: { routerProvider: 'openai', levels: {} }, claude: { routerProvider: 'anthropic', levels: {} } } };
    const fetchMock = vi.fn(async (_url: string) => response(200, list));
    vi.stubGlobal('fetch', fetchMock);

    await expect(api.modelProfiles()).resolves.toEqual(list);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/model-profiles');
  });

  it('carries the server reason when the list cannot be loaded', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response(503, { error: 'Model profiles unavailable: wo was not found at /x/wo' })));

    const failure = await api.modelProfiles().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ApiError);
    expect(failure).toMatchObject({ status: 503, message: 'Model profiles unavailable: wo was not found at /x/wo' });
  });
});

describe('model-profile requests', () => {
  it('submits selections immediately to the server-owned queue', async () => {
    const fetchMock = installSuccessfulFetch();

    await api.setSessionModelProfile('session-1', 'high', 'csrf-token');

    expect(fetchMock).toHaveBeenCalledWith('/api/sessions/session-1/model-profile', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ profile: 'high' }),
    }));
  });

  it('cancels a specific queued request with DELETE', async () => {
    const fetchMock = installSuccessfulFetch();

    await api.cancelSessionModelProfileRequest('session-1', 'request-1', 'csrf-token');

    expect(fetchMock).toHaveBeenCalledWith('/api/sessions/session-1/model-profile/requests/request-1', expect.objectContaining({
      method: 'DELETE',
    }));
  });
});

describe('project tree and history requests', () => {
  it('passes AbortSignal on api.tree and encodes projectSlug/cursor/limit on api.projectHistory', async () => {
    const fetchMock = installSuccessfulFetch();
    const controller = new AbortController();

    await api.tree({ signal: controller.signal });
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/projects/tree');
    expect(requestInit(fetchMock, 0).signal).toBe(controller.signal);

    await api.projectHistory('demo project', 'codex', { cursor: 'abc+1', limit: 50, signal: controller.signal });
    expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/projects/demo%20project/history?provider=codex&cursor=abc%2B1&limit=50');
    expect(requestInit(fetchMock, 1).signal).toBe(controller.signal);
  });

  it('preserves structured error codes such as HISTORY_CHANGED on ApiError', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response(409, { error: 'History changed.', code: 'HISTORY_CHANGED' })));

    await expect(api.projectHistory('demo', 'codex', { cursor: 'stale' })).rejects.toMatchObject({
      status: 409,
      code: 'HISTORY_CHANGED',
      message: 'History changed.',
    });
  });
});
