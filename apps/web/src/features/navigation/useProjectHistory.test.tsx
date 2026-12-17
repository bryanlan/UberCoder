import { QueryClient } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import {
  HISTORY_CHANGED_CODE,
  type ConversationHistoryPage,
  type ProviderId,
  type TreeConversation,
  type TreeResponse,
} from '@agent-console/shared';
import { ApiError } from '../../lib/api';
import { useProjectHistory } from './useProjectHistory';

function conv(ref: string, createdAt: string, overrides: Partial<TreeConversation> = {}): TreeConversation {
  return {
    ref,
    kind: 'history',
    projectSlug: 'demo',
    provider: 'codex',
    title: `Chat ${ref}`,
    createdAt,
    updatedAt: createdAt,
    isBound: false,
    degraded: false,
    ...overrides,
  };
}

function makeTree(input: {
  codexConversations: TreeConversation[];
  codexRevision?: string;
  codexHasMore?: boolean;
  codexCursor?: string;
  codexTotal?: number;
  claudeHasMore?: boolean;
  grokHasMore?: boolean;
} ): TreeResponse {
  return {
    projects: [{
      slug: 'demo',
      directoryName: 'demo',
      displayName: 'Demo',
      path: '/srv/demo',
      tags: [],
      allowedLocalhostPorts: [],
      providers: {
        codex: {
          id: 'codex',
          label: 'Codex',
          conversations: input.codexConversations,
          history: {
            totalHistoryCount: input.codexTotal ?? input.codexConversations.length,
            totalConversationCount: input.codexTotal ?? input.codexConversations.length,
            hasMoreHistory: input.codexHasMore ?? false,
            nextCursor: input.codexCursor,
            historyRevision: input.codexRevision ?? 'rev-1',
          },
        },
        claude: {
          id: 'claude',
          label: 'Claude',
          conversations: [],
          history: {
            totalHistoryCount: input.claudeHasMore ? 3 : 0,
            totalConversationCount: input.claudeHasMore ? 3 : 0,
            hasMoreHistory: Boolean(input.claudeHasMore),
            nextCursor: input.claudeHasMore ? 'claude-c1' : undefined,
            historyRevision: 'claude-rev-1',
          },
        },
        grok: {
          id: 'grok',
          label: 'Grok',
          conversations: [],
          history: {
            totalHistoryCount: input.grokHasMore ? 3 : 0,
            totalConversationCount: input.grokHasMore ? 3 : 0,
            hasMoreHistory: Boolean(input.grokHasMore),
            nextCursor: input.grokHasMore ? 'grok-c1' : undefined,
            historyRevision: 'grok-rev-1',
          },
        },
        vibe: { id: 'vibe', label: 'Mistral Vibe', conversations: [] },
        antigravity: { id: 'antigravity', label: 'Antigravity', conversations: [] },
      },
    }],
    boundSessions: [],
    structuredProviders: ['codex'],
    lastIndexedAt: '2026-12-16T00:00:00.000Z',
  };
}

describe('useProjectHistory', () => {
  it('merges older pages with live tree (live wins), retains pages across same-revision refreshes, and applies renames', async () => {
    const queryClient = new QueryClient();
    const fetchPage = vi.fn(async (): Promise<ConversationHistoryPage> => ({
      projectSlug: 'demo',
      provider: 'codex',
      conversations: [
        conv('older-1', '2026-11-02T00:00:00.000Z'),
        conv('older-2', '2026-11-01T00:00:00.000Z'),
      ],
      history: {
        totalHistoryCount: 4,
        totalConversationCount: 4,
        hasMoreHistory: false,
        historyRevision: 'rev-1',
      },
    }));

    const initialTree = makeTree({
      codexConversations: [conv('recent-1', '2026-12-01T00:00:00.000Z')],
      codexHasMore: true,
      codexCursor: 'c1',
      codexTotal: 3,
    });

    const { result, rerender } = renderHook(
      ({ tree }) => useProjectHistory({ tree, queryClient, fetchPage }),
      { initialProps: { tree: initialTree } },
    );

    await act(async () => {
      await result.current.loadOlderForProject('demo');
    });

    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(result.current.mergedTree?.projects[0]?.providers.codex.conversations.map((c) => c.ref)).toEqual([
      'recent-1',
      'older-1',
      'older-2',
    ]);
    expect(result.current.getProjectHistoryState('demo').hasMoreHistory).toBe(false);

    // Same-revision tree refresh with older-1 now bound -> live tree record wins, older-2 retained!
    const updatedTree = makeTree({
      codexConversations: [
        conv('recent-1', '2026-12-01T00:00:00.000Z'),
        conv('older-1', '2026-11-02T00:00:00.000Z', { isBound: true, boundSessionId: 'sess-1', title: 'Bound Older' }),
      ],
      codexHasMore: true,
      codexCursor: 'c1',
      codexTotal: 3,
    });
    rerender({ tree: updatedTree });

    const codexChats = result.current.mergedTree?.projects[0]?.providers.codex.conversations ?? [];
    expect(codexChats.map((c) => c.ref)).toEqual(['recent-1', 'older-1', 'older-2']);
    expect(codexChats.find((c) => c.ref === 'older-1')?.isBound).toBe(true);
    expect(codexChats.find((c) => c.ref === 'older-1')?.title).toBe('Bound Older');
    expect(fetchPage).toHaveBeenCalledTimes(1);

    // Rename updates loaded older row immediately
    act(() => {
      result.current.applyRenameToLoadedHistory('demo', 'codex', 'older-2', 'Renamed Older');
    });
    expect(result.current.mergedTree?.projects[0]?.providers.codex.conversations.find((c) => c.ref === 'older-2')?.title).toBe('Renamed Older');
  });

  it('re-fetches expanded depth on historyRevision change while keeping previous rows visible', async () => {
    const queryClient = new QueryClient();
    const fetchPage = vi.fn(async (_slug: string, _provider: ProviderId, opts: { cursor?: string }): Promise<ConversationHistoryPage> => {
      if (opts.cursor === 'c1') {
        return {
          projectSlug: 'demo',
          provider: 'codex',
          conversations: [conv('old-v1', '2026-10-01T00:00:00.000Z')],
          history: { totalHistoryCount: 2, totalConversationCount: 2, hasMoreHistory: false, historyRevision: 'rev-1' },
        };
      }
      return {
        projectSlug: 'demo',
        provider: 'codex',
        conversations: [conv('old-v2', '2026-10-02T00:00:00.000Z')],
        history: { totalHistoryCount: 2, totalConversationCount: 2, hasMoreHistory: false, historyRevision: 'rev-2' },
      };
    });

    const treeV1 = makeTree({
      codexConversations: [conv('top', '2026-12-01T00:00:00.000Z')],
      codexRevision: 'rev-1',
      codexHasMore: true,
      codexCursor: 'c1',
      codexTotal: 2,
    });
    const { result, rerender } = renderHook(
      ({ tree }) => useProjectHistory({ tree, queryClient, fetchPage }),
      { initialProps: { tree: treeV1 } },
    );

    await act(async () => {
      await result.current.loadOlderForProvider('demo', 'codex');
    });
    expect(result.current.mergedTree?.projects[0]?.providers.codex.conversations.map((c) => c.ref)).toEqual(['top', 'old-v1']);

    const treeV2 = makeTree({
      codexConversations: [conv('top', '2026-12-01T00:00:00.000Z')],
      codexRevision: 'rev-2',
      codexHasMore: true,
      codexCursor: 'c2',
      codexTotal: 2,
    });
    rerender({ tree: treeV2 });

    await waitFor(() => {
      expect(result.current.mergedTree?.projects[0]?.providers.codex.conversations.map((c) => c.ref)).toEqual(['top', 'old-v2']);
    });
  });

  it('recovers once from 409 HISTORY_CHANGED by reconciling the tree and restarting from the fresh cursor', async () => {
    const queryClient = new QueryClient();
    const refreshedTree = makeTree({
      codexConversations: [conv('top', '2026-12-01T00:00:00.000Z')],
      codexRevision: 'rev-2',
      codexHasMore: true,
      codexCursor: 'c2',
      codexTotal: 2,
    });
    const onReconcileTree = vi.fn(async () => refreshedTree);
    const fetchPage = vi.fn(async (_slug: string, _provider: ProviderId, opts: { cursor?: string }): Promise<ConversationHistoryPage> => {
      if (opts.cursor === 'stale-c1') {
        throw new ApiError('History changed.', { status: 409, code: HISTORY_CHANGED_CODE });
      }
      return {
        projectSlug: 'demo',
        provider: 'codex',
        conversations: [conv('recovered-1', '2026-11-01T00:00:00.000Z')],
        history: { totalHistoryCount: 2, totalConversationCount: 2, hasMoreHistory: false, historyRevision: 'rev-2' },
      };
    });

    const initialTree = makeTree({
      codexConversations: [conv('top', '2026-12-01T00:00:00.000Z')],
      codexRevision: 'rev-1',
      codexHasMore: true,
      codexCursor: 'stale-c1',
      codexTotal: 2,
    });
    const { result } = renderHook(() => useProjectHistory({ tree: initialTree, queryClient, onReconcileTree, fetchPage }));

    await act(async () => {
      await result.current.loadOlderForProvider('demo', 'codex');
    });

    expect(onReconcileTree).toHaveBeenCalledTimes(1);
    expect(result.current.mergedTree?.projects[0]?.providers.codex.conversations.map((c) => c.ref)).toEqual(['top', 'recovered-1']);
  });

  it('caps concurrent provider history loads for a project at 2', async () => {
    const queryClient = new QueryClient();
    let inFlight = 0;
    let peakInFlight = 0;
    const resolvers: Array<() => void> = [];

    const fetchPage = vi.fn(async (_slug: string, provider: ProviderId): Promise<ConversationHistoryPage> => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise<void>((resolve) => resolvers.push(resolve));
      inFlight -= 1;
      return {
        projectSlug: 'demo',
        provider,
        conversations: [conv(`${provider}-old`, '2026-10-01T00:00:00.000Z', { provider })],
        history: { totalHistoryCount: 1, totalConversationCount: 1, hasMoreHistory: false, historyRevision: `${provider}-rev-1` },
      };
    });

    const tree = makeTree({
      codexConversations: [],
      codexHasMore: true,
      codexCursor: 'codex-c1',
      claudeHasMore: true,
      grokHasMore: true,
    });
    const { result } = renderHook(() => useProjectHistory({ tree, queryClient, fetchPage }));

    let loadPromise: Promise<void>;
    act(() => {
      loadPromise = result.current.loadOlderForProject('demo');
    });

    await waitFor(() => expect(resolvers.length).toBe(2));
    expect(peakInFlight).toBe(2);

    await act(async () => {
      resolvers.shift()?.();
      await Promise.resolve();
    });
    await waitFor(() => expect(resolvers.length).toBe(2));
    expect(peakInFlight).toBe(2);

    await act(async () => {
      while (resolvers.length > 0) resolvers.shift()?.();
      await loadPromise!;
    });
    expect(fetchPage).toHaveBeenCalledTimes(3);
  });

  it('does not loop when reconciling a changed revision using the default fetchPage callback', async () => {
    const queryClient = new QueryClient();
    let resolveV2: ((page: ConversationHistoryPage) => void) | undefined;
    const apiSpy = vi.spyOn(await import('../../lib/api').then((m) => m.api), 'projectHistory')
      .mockImplementationOnce(async () => ({
        projectSlug: 'demo',
        provider: 'codex',
        conversations: [conv('old-v1', '2026-10-01T00:00:00.000Z')],
        history: { totalHistoryCount: 2, totalConversationCount: 2, hasMoreHistory: false, historyRevision: 'rev-1' },
      }))
      .mockImplementationOnce(() => new Promise<ConversationHistoryPage>((resolve) => {
        resolveV2 = resolve;
      }));

    try {
      const treeV1 = makeTree({
        codexConversations: [conv('top', '2026-12-01T00:00:00.000Z')],
        codexRevision: 'rev-1',
        codexHasMore: true,
        codexCursor: 'c1',
        codexTotal: 2,
      });
      // Intentionally omit fetchPage to exercise the default callback stability.
      const { result, rerender } = renderHook(
        ({ tree }) => useProjectHistory({ tree, queryClient }),
        { initialProps: { tree: treeV1 } },
      );

      await act(async () => {
        await result.current.loadOlderForProvider('demo', 'codex');
      });
      expect(apiSpy).toHaveBeenCalledTimes(1);

      const treeV2 = makeTree({
        codexConversations: [conv('top', '2026-12-01T00:00:00.000Z')],
        codexRevision: 'rev-2',
        codexHasMore: true,
        codexCursor: 'c2',
        codexTotal: 2,
      });
      rerender({ tree: treeV2 });
      // Wait a few ticks while v2 request is still pending — must stay at 1 reconciliation call!
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(apiSpy).toHaveBeenCalledTimes(2);

      await act(async () => {
        resolveV2?.({
          projectSlug: 'demo',
          provider: 'codex',
          conversations: [conv('old-v2', '2026-10-02T00:00:00.000Z')],
          history: { totalHistoryCount: 2, totalConversationCount: 2, hasMoreHistory: false, historyRevision: 'rev-2' },
        });
        await Promise.resolve();
      });
      await waitFor(() => {
        expect(result.current.mergedTree?.projects[0]?.providers.codex.conversations.map((c) => c.ref)).toEqual(['top', 'old-v2']);
      });
      expect(apiSpy).toHaveBeenCalledTimes(2);
    } finally {
      apiSpy.mockRestore();
    }
  });
});
