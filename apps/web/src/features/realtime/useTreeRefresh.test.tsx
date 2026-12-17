import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoundSession, TreeResponse } from '@agent-console/shared';
import {
  TREE_REFRESH_DEBOUNCE_MS,
  TREE_REFRESH_MIN_INTERVAL_MS,
  replayTreeEvents,
  useTreeRefresh,
} from './useTreeRefresh';

function makeTree(overrides: Partial<TreeResponse> = {}): TreeResponse {
  return {
    projects: [{
      slug: 'demo',
      directoryName: 'demo',
      displayName: 'Demo',
      path: '/srv/demo',
      tags: [],
      allowedLocalhostPorts: [],
      providers: {
        codex: { id: 'codex', label: 'Codex', conversations: [] },
        claude: { id: 'claude', label: 'Claude', conversations: [] },
        grok: { id: 'grok', label: 'Grok', conversations: [] },
        vibe: { id: 'vibe', label: 'Mistral Vibe', conversations: [] },
        antigravity: { id: 'antigravity', label: 'Antigravity', conversations: [] },
      },
    }],
    boundSessions: [],
    structuredProviders: ['codex'],
    lastIndexedAt: '2026-12-16T00:00:00.000Z',
    ...overrides,
  };
}

function makeSession(overrides: Partial<BoundSession> = {}): BoundSession {
  return {
    id: 'session-1',
    provider: 'codex',
    projectSlug: 'demo',
    conversationRef: 'thread-1',
    status: 'bound',
    shouldRestore: true,
    title: 'Live chat',
    startedAt: '2026-12-16T00:00:00.000Z',
    updatedAt: '2026-12-16T00:05:00.000Z',
    isWorking: true,
    ...overrides,
  };
}

function setVisibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: state,
  });
  document.dispatchEvent(new Event('visibilitychange'));
}

describe('useTreeRefresh', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setVisibility('visible');
  });

  afterEach(() => {
    vi.useRealTimers();
    setVisibility('visible');
  });

  it('coalesces bursts of index events and enforces the minimum interval between background refreshes', async () => {
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries').mockResolvedValue(undefined);

    const { result } = renderHook(() => useTreeRefresh({ authenticated: true, queryClient }));

    act(() => {
      result.current.scheduleTreeRefresh();
      vi.advanceTimersByTime(500);
      result.current.scheduleTreeRefresh();
      vi.advanceTimersByTime(500);
      result.current.scheduleTreeRefresh();
    });
    expect(invalidateSpy).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(TREE_REFRESH_DEBOUNCE_MS);
    });
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledWith(
      { queryKey: ['tree'], exact: true },
      { cancelRefetch: false },
    );

    // Another burst right after respects the 30s min interval
    act(() => {
      result.current.scheduleTreeRefresh();
      vi.advanceTimersByTime(5_000);
    });
    expect(invalidateSpy).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(TREE_REFRESH_MIN_INTERVAL_MS);
    });
    expect(invalidateSpy).toHaveBeenCalledTimes(2);
  });

  it('suppresses background fetches in hidden tabs and catches up once when visible again', () => {
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries').mockResolvedValue(undefined);
    setVisibility('hidden');

    const { result } = renderHook(() => useTreeRefresh({ authenticated: true, queryClient }));

    act(() => {
      result.current.scheduleTreeRefresh();
      vi.advanceTimersByTime(60_000);
    });
    expect(result.current.tabVisible).toBe(false);
    expect(invalidateSpy).not.toHaveBeenCalled();

    act(() => {
      setVisibility('visible');
    });
    expect(result.current.tabVisible).toBe(true);
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
  });

  it('does not overlap an in-flight tree fetch and schedules one trailing reconciliation after it finishes', async () => {
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries').mockResolvedValue(undefined);
    let resolveFetch: ((tree: TreeResponse) => void) | undefined;
    const fetchTree = vi.fn(() => new Promise<TreeResponse>((resolve) => {
      resolveFetch = resolve;
    }));

    const { result } = renderHook(() => useTreeRefresh({ authenticated: true, queryClient, fetchTree }));

    let pendingPromise: Promise<TreeResponse>;
    act(() => {
      pendingPromise = result.current.fetchTreeWithReplay();
    });

    // Multiple events while fetch is in flight produce zero invalidations during the fetch
    act(() => {
      result.current.scheduleTreeRefresh();
      result.current.scheduleTreeRefresh();
      vi.advanceTimersByTime(60_000);
    });
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Finish fetch -> schedules trailing refresh
    await act(async () => {
      resolveFetch?.(makeTree());
      await pendingPromise!;
    });
    act(() => {
      vi.advanceTimersByTime(TREE_REFRESH_DEBOUNCE_MS);
    });
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
  });

  it('replays live SSE session updates that arrived while a slow tree GET was in flight', async () => {
    const queryClient = new QueryClient();
    let resolveFetch: ((tree: TreeResponse) => void) | undefined;
    const fetchTree = vi.fn(() => new Promise<TreeResponse>((resolve) => {
      resolveFetch = resolve;
    }));

    const { result } = renderHook(() => useTreeRefresh({ authenticated: true, queryClient, fetchTree }));

    let pendingPromise: Promise<TreeResponse>;
    act(() => {
      pendingPromise = result.current.fetchTreeWithReplay();
      result.current.recordLiveEvent({
        type: 'session.updated',
        session: makeSession({ id: 'sess-new', conversationRef: 'native-42', title: 'Fresh chat' }),
      });
    });

    const staleTree = makeTree();
    let resolvedTree: TreeResponse | undefined;
    await act(async () => {
      resolveFetch?.(staleTree);
      resolvedTree = await pendingPromise!;
    });

    expect(resolvedTree?.boundSessions.map((s) => s.id)).toContain('sess-new');
    expect(resolvedTree?.projects[0]?.providers.codex.conversations.map((c) => c.ref)).toContain('native-42');
  });

  it('replays session.released by clearing synthetic placeholders from a delayed tree response', () => {
    const base = replayTreeEvents(makeTree(), [{
      type: 'session.updated',
      session: makeSession({ id: 'sess-rel', conversationRef: 'native-rel' }),
    }]);
    const afterRelease = replayTreeEvents(base, [{
      type: 'session.released',
      sessionId: 'sess-rel',
      projectSlug: 'demo',
      provider: 'codex',
      conversationRef: 'native-rel',
      timestamp: '2026-12-16T00:06:00.000Z',
    }]);
    expect(afterRelease.boundSessions).toEqual([]);
    expect(afterRelease.projects[0]?.providers.codex.conversations).toEqual([]);
  });

  it('does not let an older buffered SSE update overwrite a newer session in the fetched tree snapshot', () => {
    const newerServerTree = makeTree({
      boundSessions: [makeSession({ id: 'sess-1', conversationRef: 'thread-1', title: 'Newer Title', updatedAt: '2026-12-16T00:10:00.000Z' })],
      projects: [{
        ...makeTree().projects[0]!,
        providers: {
          ...makeTree().projects[0]!.providers,
          codex: {
            id: 'codex',
            label: 'Codex',
            conversations: [{
              ref: 'thread-1',
              kind: 'history',
              projectSlug: 'demo',
              provider: 'codex',
              title: 'Newer Title',
              updatedAt: '2026-12-16T00:10:00.000Z',
              isBound: true,
              boundSessionId: 'sess-1',
              degraded: false,
            }],
          },
        },
      }],
    });

    const replayed = replayTreeEvents(newerServerTree, [{
      type: 'session.updated',
      session: makeSession({ id: 'sess-1', conversationRef: 'thread-1', title: 'Older Title', updatedAt: '2026-12-16T00:05:00.000Z' }),
    }]);
    expect(replayed.boundSessions[0]?.title).toBe('Newer Title');
    expect(replayed.boundSessions[0]?.updatedAt).toBe('2026-12-16T00:10:00.000Z');
    expect(replayed.projects[0]?.providers.codex.conversations[0]?.title).toBe('Newer Title');
  });

  it('drains an immediate reconnect refresh after TanStack Query settles an in-flight GET', async () => {
    vi.useRealTimers();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let resolveFirst: ((tree: TreeResponse) => void) | undefined;
    const fetchTree = vi.fn<() => Promise<TreeResponse>>()
      .mockImplementationOnce(() => new Promise<TreeResponse>((resolve) => { resolveFirst = resolve; }))
      .mockImplementationOnce(async () => makeTree({ lastIndexedAt: '2026-12-16T00:99:00.000Z' }));

    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    const { result } = renderHook(() => {
      const refresh = useTreeRefresh({ authenticated: true, queryClient, fetchTree });
      const query = useQuery({
        queryKey: ['tree'],
        queryFn: ({ signal }) => refresh.fetchTreeWithReplay(signal),
      });
      return { refresh, query };
    }, { wrapper });

    // Wait for first GET to be in flight
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(fetchTree).toHaveBeenCalledTimes(1);

    // Reconnect happens while first GET is still in flight
    act(() => {
      result.current.refresh.scheduleTreeRefresh({ immediate: true });
    });

    // Resolve first GET with stale snapshot -> must trigger second GET once settled!
    await act(async () => {
      resolveFirst?.(makeTree({ lastIndexedAt: '2026-12-16T00:01:00.000Z' }));
      await new Promise((r) => setTimeout(r, 40));
    });

    expect(fetchTree).toHaveBeenCalledTimes(2);
    expect(result.current.query.data?.lastIndexedAt).toBe('2026-12-16T00:99:00.000Z');
  });
});
