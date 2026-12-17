import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import {
  compareConversationPlacement,
  HISTORY_CHANGED_CODE,
  PROVIDERS,
  type ConversationHistoryPage,
  type ConversationSummary,
  type ProviderId,
  type TreeResponse,
} from '@agent-console/shared';
import { api, ApiError } from '../../lib/api';

export const PROJECT_HISTORY_PAGE_SIZE = 50;
export const MAX_CONCURRENT_PROVIDER_HISTORY_LOADS = 2;

export interface ProviderHistoryEntry {
  revision: string;
  conversations: ConversationSummary[];
  nextCursor?: string;
  hasMoreHistory: boolean;
  pagesLoaded: number;
  loading: boolean;
  error?: string;
}

export interface ProjectHistoryViewState {
  hasMoreHistory: boolean;
  loading: boolean;
  error?: string;
  loadedCount: number;
  totalCount: number;
}

export interface ProviderHistoryViewState {
  hasMoreHistory: boolean;
  loading: boolean;
  error?: string;
  loadedCount: number;
  totalCount: number;
}

type FetchHistoryPage = (
  projectSlug: string,
  provider: ProviderId,
  options: { cursor?: string; limit?: number; signal?: AbortSignal },
) => Promise<ConversationHistoryPage>;

const defaultFetchHistoryPage: FetchHistoryPage = (projectSlug, provider, options) => (
  api.projectHistory(projectSlug, provider, options)
);

function providerKey(projectSlug: string, provider: ProviderId): string {
  return `${projectSlug}\0${provider}`;
}

/** Merges older cached history pages with the current tree's conversations; live tree rows always win on identity conflicts. */
export function mergeProviderConversations(
  treeConversations: readonly ConversationSummary[],
  loadedConversations: readonly ConversationSummary[],
): ConversationSummary[] {
  if (loadedConversations.length === 0) return [...treeConversations];
  const byRef = new Map<string, ConversationSummary>();
  for (const item of loadedConversations) {
    byRef.set(item.ref, item);
  }
  for (const item of treeConversations) {
    byRef.set(item.ref, item);
  }
  return [...byRef.values()].sort(compareConversationPlacement);
}

/** Produces a TreeResponse with any loaded older history pages merged into each provider's conversation array. */
export function mergeTreeWithLoadedHistory(
  tree: TreeResponse | undefined,
  entries: Readonly<Record<string, ProviderHistoryEntry>>,
): TreeResponse | undefined {
  if (!tree) return undefined;
  const hasAnyLoaded = Object.values(entries).some((entry) => entry.conversations.length > 0);
  if (!hasAnyLoaded) return tree;

  let anyProjectChanged = false;
  const projects = tree.projects.map((project) => {
    let projectChanged = false;
    const providers = { ...project.providers };
    for (const providerId of PROVIDERS) {
      const entry = entries[providerKey(project.slug, providerId)];
      if (!entry || entry.conversations.length === 0) continue;
      projectChanged = true;
      providers[providerId] = {
        ...project.providers[providerId],
        conversations: mergeProviderConversations(project.providers[providerId].conversations, entry.conversations),
      };
    }
    if (!projectChanged) return project;
    anyProjectChanged = true;
    return { ...project, providers };
  });

  return anyProjectChanged ? { ...tree, projects } : tree;
}

async function runWithConcurrency<T>(items: readonly T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  if (items.length === 0) return;
  let index = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const nextIndex = index;
      index += 1;
      await worker(items[nextIndex]!);
    }
  });
  await Promise.all(runners);
}

export function useProjectHistory({
  tree,
  queryClient,
  onReconcileTree,
  fetchPage = defaultFetchHistoryPage,
}: {
  tree: TreeResponse | undefined;
  queryClient: QueryClient;
  onReconcileTree?: () => Promise<TreeResponse | undefined>;
  fetchPage?: FetchHistoryPage;
}) {
  const [entries, setEntries] = useState<Record<string, ProviderHistoryEntry>>({});
  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  const treeRef = useRef(tree);
  treeRef.current = tree;
  const generationsRef = useRef(new Map<string, number>());
  const inFlightKeysRef = useRef(new Set<string>());
  const reconcilingRevisionsRef = useRef(new Map<string, string>());

  useEffect(() => {
    if (!tree) {
      generationsRef.current.clear();
      inFlightKeysRef.current.clear();
      reconcilingRevisionsRef.current.clear();
      setEntries({});
    }
  }, [tree]);

  const fetchCachedPage = useCallback(
    (projectSlug: string, provider: ProviderId, revision: string, cursor: string | undefined) => (
      queryClient.fetchQuery({
        queryKey: ['project-history', projectSlug, provider, revision, cursor ?? 'initial'] as const,
        queryFn: ({ signal }) => fetchPage(projectSlug, provider, { cursor, limit: PROJECT_HISTORY_PAGE_SIZE, signal }),
        staleTime: 5 * 60_000,
      })
    ),
    [fetchPage, queryClient],
  );

  const reconcileProviderDepth = useCallback(async (
    projectSlug: string,
    provider: ProviderId,
    targetRevision: string,
    initialCursor: string | undefined,
    desiredPages: number,
  ): Promise<void> => {
    const key = providerKey(projectSlug, provider);
    if (reconcilingRevisionsRef.current.get(key) === targetRevision) {
      return;
    }
    reconcilingRevisionsRef.current.set(key, targetRevision);
    const generation = (generationsRef.current.get(key) ?? 0) + 1;
    generationsRef.current.set(key, generation);

    if (!initialCursor || desiredPages <= 0) {
      reconcilingRevisionsRef.current.delete(key);
      setEntries((current) => {
        const existing = current[key];
        if (!existing) return current;
        return {
          ...current,
          [key]: {
            ...existing,
            revision: targetRevision,
            conversations: [],
            nextCursor: undefined,
            hasMoreHistory: false,
            pagesLoaded: 0,
            loading: false,
            error: undefined,
          },
        };
      });
      return;
    }

    setEntries((current) => {
      const existing = current[key];
      if (!existing) return current;
      return { ...current, [key]: { ...existing, loading: true, error: undefined } };
    });

    try {
      const collected: ConversationSummary[] = [];
      let cursor: string | undefined = initialCursor;
      let hasMore = true;
      let loadedPages = 0;

      while (loadedPages < desiredPages && hasMore && cursor) {
        const page = await fetchCachedPage(projectSlug, provider, targetRevision, cursor);
        if (generationsRef.current.get(key) !== generation) return;
        collected.push(...page.conversations);
        loadedPages += 1;
        hasMore = page.history.hasMoreHistory;
        cursor = page.history.nextCursor;
      }

      if (generationsRef.current.get(key) !== generation) return;
      setEntries((current) => ({
        ...current,
        [key]: {
          revision: targetRevision,
          conversations: collected,
          nextCursor: cursor,
          hasMoreHistory: hasMore,
          pagesLoaded: loadedPages,
          loading: false,
          error: undefined,
        },
      }));
    } catch (error) {
      if (generationsRef.current.get(key) !== generation) return;
      const message = error instanceof Error ? error.message : 'Unable to refresh older conversations.';
      setEntries((current) => {
        const existing = current[key];
        if (!existing) return current;
        return { ...current, [key]: { ...existing, loading: false, error: message } };
      });
    } finally {
      if (reconcilingRevisionsRef.current.get(key) === targetRevision) {
        reconcilingRevisionsRef.current.delete(key);
      }
    }
  }, [fetchCachedPage]);

  // When a tree refresh changes a provider's remaining-history revision, keep previous rows visible and re-fetch its open depth.
  useEffect(() => {
    if (!tree) return;
    for (const project of tree.projects) {
      for (const provider of PROVIDERS) {
        const node = project.providers[provider];
        const history = node.history;
        if (!history) continue;
        const key = providerKey(project.slug, provider);
        const existing = entriesRef.current[key];
        if (!existing || existing.pagesLoaded === 0) continue;
        if (existing.revision === history.historyRevision) continue;
        if (inFlightKeysRef.current.has(key)) continue;
        void reconcileProviderDepth(
          project.slug,
          provider,
          history.historyRevision,
          history.hasMoreHistory ? history.nextCursor : undefined,
          existing.pagesLoaded,
        );
      }
    }
  }, [tree, reconcileProviderDepth]);

  const loadOlderForProvider = useCallback(async (
    projectSlug: string,
    provider: ProviderId,
    retryDepth = 0,
  ): Promise<void> => {
    const key = providerKey(projectSlug, provider);
    if (inFlightKeysRef.current.has(key)) return;

    const currentTree = treeRef.current;
    const node = currentTree?.projects.find((item) => item.slug === projectSlug)?.providers[provider];
    const baseHistory = node?.history;
    if (!baseHistory) return;

    const existing = entriesRef.current[key];
    const sameRevision = existing?.revision === baseHistory.historyRevision;
    const cursor = sameRevision ? existing?.nextCursor : baseHistory.nextCursor;
    const hasMore = sameRevision ? Boolean(existing?.hasMoreHistory) : baseHistory.hasMoreHistory;
    if (!hasMore || !cursor) return;

    inFlightKeysRef.current.add(key);
    const generation = (generationsRef.current.get(key) ?? 0) + 1;
    generationsRef.current.set(key, generation);

    setEntries((current) => ({
      ...current,
      [key]: {
        revision: sameRevision ? existing.revision : baseHistory.historyRevision,
        conversations: existing?.conversations ?? [],
        nextCursor: cursor,
        hasMoreHistory: true,
        pagesLoaded: existing?.pagesLoaded ?? 0,
        loading: true,
        error: undefined,
      },
    }));

    try {
      const page = await fetchCachedPage(projectSlug, provider, baseHistory.historyRevision, cursor);
      if (generationsRef.current.get(key) !== generation) return;
      setEntries((current) => {
        const prev = current[key];
        const prevItems = sameRevision ? (prev?.conversations ?? []) : [];
        const byRef = new Map<string, ConversationSummary>();
        for (const item of prevItems) byRef.set(item.ref, item);
        for (const item of page.conversations) byRef.set(item.ref, item);
        const merged = [...byRef.values()].sort(compareConversationPlacement);
        return {
          ...current,
          [key]: {
            revision: page.history.historyRevision,
            conversations: merged,
            nextCursor: page.history.nextCursor,
            hasMoreHistory: page.history.hasMoreHistory,
            pagesLoaded: (sameRevision ? (prev?.pagesLoaded ?? 0) : 0) + 1,
            loading: false,
            error: undefined,
          },
        };
      });
    } catch (error) {
      if (generationsRef.current.get(key) !== generation) return;
      if (
        retryDepth === 0
        && error instanceof ApiError
        && error.status === 409
        && error.code === HISTORY_CHANGED_CODE
        && onReconcileTree
      ) {
        inFlightKeysRef.current.delete(key);
        const refreshed = await onReconcileTree();
        if (refreshed) {
          treeRef.current = refreshed;
          const refreshedNode = refreshed.projects.find((item) => item.slug === projectSlug)?.providers[provider];
          if (refreshedNode?.history) {
            const targetDepth = Math.max(1, (existing?.pagesLoaded ?? 0) + 1);
            await reconcileProviderDepth(
              projectSlug,
              provider,
              refreshedNode.history.historyRevision,
              refreshedNode.history.hasMoreHistory ? refreshedNode.history.nextCursor : undefined,
              targetDepth,
            );
            return;
          }
        }
      }
      const message = error instanceof Error ? error.message : 'Unable to load older conversations.';
      setEntries((current) => {
        const prev = current[key];
        if (!prev) return current;
        return { ...current, [key]: { ...prev, loading: false, error: message } };
      });
    } finally {
      inFlightKeysRef.current.delete(key);
    }
  }, [fetchCachedPage, onReconcileTree, reconcileProviderDepth]);

  const loadOlderForProject = useCallback(async (projectSlug: string): Promise<void> => {
    const currentTree = treeRef.current;
    const project = currentTree?.projects.find((item) => item.slug === projectSlug);
    if (!project) return;
    const providersWithMore = PROVIDERS.filter((provider) => {
      const history = project.providers[provider].history;
      if (!history) return false;
      const existing = entriesRef.current[providerKey(projectSlug, provider)];
      if (existing && existing.revision === history.historyRevision) {
        return existing.hasMoreHistory && Boolean(existing.nextCursor);
      }
      return history.hasMoreHistory && Boolean(history.nextCursor);
    });
    await runWithConcurrency(
      providersWithMore,
      MAX_CONCURRENT_PROVIDER_HISTORY_LOADS,
      (provider) => loadOlderForProvider(projectSlug, provider),
    );
  }, [loadOlderForProvider]);

  const applyRenameToLoadedHistory = useCallback((
    projectSlug: string,
    provider: ProviderId,
    conversationRef: string,
    title: string,
  ) => {
    const key = providerKey(projectSlug, provider);
    setEntries((current) => {
      const existing = current[key];
      if (!existing || !existing.conversations.some((item) => item.ref === conversationRef)) {
        return current;
      }
      return {
        ...current,
        [key]: {
          ...existing,
          conversations: existing.conversations.map((item) => (
            item.ref === conversationRef ? { ...item, title } : item
          )),
        },
      };
    });
  }, []);

  const mergedTree = useMemo(() => mergeTreeWithLoadedHistory(tree, entries), [tree, entries]);

  const getProviderHistoryState = useCallback((projectSlug: string, provider: ProviderId): ProviderHistoryViewState => {
    const baseNode = tree?.projects.find((item) => item.slug === projectSlug)?.providers[provider];
    const mergedNode = mergedTree?.projects.find((item) => item.slug === projectSlug)?.providers[provider];
    const loadedCount = mergedNode?.conversations.length ?? 0;
    const totalCount = baseNode?.history?.totalConversationCount ?? loadedCount;
    const existing = entries[providerKey(projectSlug, provider)];
    const hasMoreHistory = baseNode?.history
      ? (existing && existing.revision === baseNode.history.historyRevision
          ? existing.hasMoreHistory
          : baseNode.history.hasMoreHistory)
      : false;
    return {
      hasMoreHistory,
      loading: existing?.loading === true,
      error: existing?.error,
      loadedCount,
      totalCount: Math.max(totalCount, loadedCount),
    };
  }, [entries, mergedTree, tree]);

  const getProjectHistoryState = useCallback((projectSlug: string): ProjectHistoryViewState => {
    let hasMoreHistory = false;
    let loading = false;
    let error: string | undefined;
    let loadedCount = 0;
    let totalCount = 0;
    for (const provider of PROVIDERS) {
      const state = getProviderHistoryState(projectSlug, provider);
      if (state.hasMoreHistory) hasMoreHistory = true;
      if (state.loading) loading = true;
      if (!error && state.error) error = state.error;
      loadedCount += state.loadedCount;
      totalCount += state.totalCount;
    }
    return { hasMoreHistory, loading, error, loadedCount, totalCount };
  }, [getProviderHistoryState]);

  return {
    mergedTree,
    getProjectHistoryState,
    getProviderHistoryState,
    loadOlderForProject,
    loadOlderForProvider,
    applyRenameToLoadedHistory,
  };
}
