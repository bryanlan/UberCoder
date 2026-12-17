import { useCallback, useEffect, useRef, useState } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import type { SessionEvent, TreeResponse } from '@agent-console/shared';
import { api } from '../../lib/api';
import { applySessionActivityToTree, applySessionUpdateToTree } from './reducers';

export const TREE_REFRESH_DEBOUNCE_MS = 2_000;
export const TREE_REFRESH_MAX_WAIT_MS = 30_000;
export const TREE_REFRESH_MIN_INTERVAL_MS = 30_000;

export interface ScheduleTreeRefreshOptions {
  /** User-initiated or reconnect reconciliation: bypasses the background debounce and cooldown. */
  immediate?: boolean;
}

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

function applySessionReleaseToTree(current: TreeResponse, sessionId: string): TreeResponse {
  return {
    ...current,
    boundSessions: current.boundSessions.filter((session) => session.id !== sessionId),
    projects: current.projects.map((project) => ({
      ...project,
      providers: {
        codex: stripReleasedSessionFromProvider(project.providers.codex, sessionId),
        claude: stripReleasedSessionFromProvider(project.providers.claude, sessionId),
        grok: stripReleasedSessionFromProvider(project.providers.grok, sessionId),
        vibe: stripReleasedSessionFromProvider(project.providers.vibe, sessionId),
        antigravity: stripReleasedSessionFromProvider(project.providers.antigravity, sessionId),
      },
    })),
  };
}

function stripReleasedSessionFromProvider<T extends TreeResponse['projects'][number]['providers']['codex']>(
  providerNode: T,
  sessionId: string,
): T {
  let changed = false;
  const nextConversations = providerNode.conversations.flatMap((conversation) => {
    if (conversation.boundSessionId !== sessionId) return [conversation];
    changed = true;
    if (conversation.rawMetadata?.syntheticSessionPlaceholder === true) {
      return [];
    }
    return [{ ...conversation, isBound: false, boundSessionId: undefined }];
  });
  return changed ? { ...providerNode, conversations: nextConversations } : providerNode;
}

const defaultFetchTree = (signal?: AbortSignal): Promise<TreeResponse> => api.tree({ signal });

function isStrictlyOlderTimestamp(candidate: string | undefined, baseline: string | undefined): boolean {
  if (!candidate || !baseline) return false;
  const candidateMs = Date.parse(candidate);
  const baselineMs = Date.parse(baseline);
  if (Number.isFinite(candidateMs) && Number.isFinite(baselineMs)) {
    return candidateMs < baselineMs;
  }
  return candidate < baseline;
}

/** Replays tree-relevant SSE events that arrived while a tree GET was in flight without letting older events overwrite newer server state. */
export function replayTreeEvents(tree: TreeResponse, events: readonly SessionEvent[]): TreeResponse {
  let next: TreeResponse = tree;
  for (const event of events) {
    if (event.type === 'session.updated') {
      const existing = next.boundSessions.find((session) => session.id === event.session.id);
      if (existing && isStrictlyOlderTimestamp(event.session.updatedAt, existing.updatedAt)) {
        continue;
      }
      next = applySessionUpdateToTree(next, event.session) ?? next;
    } else if (event.type === 'session.transcript-updated') {
      const existing = next.boundSessions.find((session) => session.id === event.sessionId);
      if (existing && isStrictlyOlderTimestamp(event.timestamp, existing.updatedAt)) {
        continue;
      }
      next = applySessionActivityToTree(next, { sessionId: event.sessionId, timestamp: event.timestamp }) ?? next;
    } else if (event.type === 'session.user-input') {
      const existing = next.boundSessions.find((session) => session.id === event.sessionId);
      if (existing && isStrictlyOlderTimestamp(event.timestamp, existing.updatedAt)) {
        continue;
      }
      next = applySessionActivityToTree(next, { sessionId: event.sessionId, timestamp: event.timestamp, fromPerson: true }) ?? next;
    } else if (event.type === 'session.released') {
      const existing = next.boundSessions.find((session) => session.id === event.sessionId);
      if (existing && isStrictlyOlderTimestamp(event.timestamp, existing.updatedAt)) {
        continue;
      }
      next = applySessionReleaseToTree(next, event.sessionId);
    }
  }
  return next;
}

export function useTreeRefresh({
  authenticated,
  queryClient,
  fetchTree = defaultFetchTree,
}: {
  authenticated: boolean | undefined;
  queryClient: QueryClient;
  fetchTree?: (signal?: AbortSignal) => Promise<TreeResponse>;
}) {
  const [tabVisible, setTabVisible] = useState(() => !isDocumentHidden());
  const timerRef = useRef<number | undefined>(undefined);
  const settleDrainTimerRef = useRef<number | undefined>(undefined);
  const dirtyRef = useRef(false);
  const dirtySinceRef = useRef<number | undefined>(undefined);
  const pendingImmediateRef = useRef(false);
  const lastStartAtRef = useRef(0);
  const inFlightCountRef = useRef(0);
  const activeBuffersRef = useRef(new Set<SessionEvent[]>());
  const authenticatedRef = useRef(Boolean(authenticated));

  useEffect(() => {
    authenticatedRef.current = Boolean(authenticated);
  }, [authenticated]);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
  }, []);

  const clearSettleDrainTimer = useCallback(() => {
    if (settleDrainTimerRef.current !== undefined) {
      window.clearTimeout(settleDrainTimerRef.current);
      settleDrainTimerRef.current = undefined;
    }
  }, []);

  const triggerInvalidation = useCallback(() => {
    clearTimer();
    if (!authenticatedRef.current || isDocumentHidden()) {
      dirtyRef.current = true;
      return;
    }
    if (inFlightCountRef.current > 0) {
      dirtyRef.current = true;
      return;
    }
    dirtyRef.current = false;
    dirtySinceRef.current = undefined;
    pendingImmediateRef.current = false;
    lastStartAtRef.current = Date.now();
    void queryClient.invalidateQueries(
      { queryKey: ['tree'], exact: true },
      { cancelRefetch: false },
    );
  }, [clearTimer, queryClient]);

  const scheduleTreeRefresh = useCallback((options: ScheduleTreeRefreshOptions = {}) => {
    if (!authenticatedRef.current) return;
    const immediate = options.immediate === true;
    const now = Date.now();
    dirtyRef.current = true;
    if (dirtySinceRef.current === undefined) {
      dirtySinceRef.current = now;
    }
    if (immediate) {
      pendingImmediateRef.current = true;
    }

    if (isDocumentHidden()) {
      clearTimer();
      return;
    }

    if (inFlightCountRef.current > 0) {
      clearTimer();
      return;
    }

    if (immediate) {
      triggerInvalidation();
      return;
    }

    const earliestAllowed = lastStartAtRef.current > 0
      ? Math.max(now, lastStartAtRef.current + TREE_REFRESH_MIN_INTERVAL_MS)
      : now;
    const debouncedDue = Math.max(earliestAllowed, now + TREE_REFRESH_DEBOUNCE_MS);
    const maxWaitDue = Math.max(earliestAllowed, (dirtySinceRef.current ?? now) + TREE_REFRESH_MAX_WAIT_MS);
    const targetAt = Math.min(debouncedDue, maxWaitDue);
    const delayMs = Math.max(0, targetAt - now);

    clearTimer();
    timerRef.current = window.setTimeout(() => {
      timerRef.current = undefined;
      triggerInvalidation();
    }, delayMs);
  }, [clearTimer, triggerInvalidation]);

  const recordLiveEvent = useCallback((event: SessionEvent) => {
    if (
      event.type !== 'session.updated'
      && event.type !== 'session.transcript-updated'
      && event.type !== 'session.user-input'
      && event.type !== 'session.released'
    ) {
      return;
    }
    for (const buffer of activeBuffersRef.current) {
      buffer.push(event);
    }
  }, []);

  const fetchTreeWithReplay = useCallback(async (signal?: AbortSignal): Promise<TreeResponse> => {
    const buffer: SessionEvent[] = [];
    activeBuffersRef.current.add(buffer);
    inFlightCountRef.current += 1;
    lastStartAtRef.current = Date.now();
    try {
      const tree = await fetchTree(signal);
      if (buffer.length === 0) return tree;
      return replayTreeEvents(tree, buffer);
    } finally {
      activeBuffersRef.current.delete(buffer);
      inFlightCountRef.current = Math.max(0, inFlightCountRef.current - 1);
      if (inFlightCountRef.current === 0 && dirtyRef.current && authenticatedRef.current && !isDocumentHidden()) {
        // Defer draining the pending refresh until after TanStack Query settles this fetch's status to idle,
        // otherwise invalidateQueries(..., { cancelRefetch: false }) sees it still fetching and drops the follow-up.
        clearSettleDrainTimer();
        settleDrainTimerRef.current = window.setTimeout(() => {
          settleDrainTimerRef.current = undefined;
          if (inFlightCountRef.current === 0 && dirtyRef.current && authenticatedRef.current && !isDocumentHidden()) {
            const shouldBeImmediate = pendingImmediateRef.current;
            scheduleTreeRefresh({ immediate: shouldBeImmediate });
          }
        }, 0);
      }
    }
  }, [clearSettleDrainTimer, fetchTree, scheduleTreeRefresh]);

  useEffect(() => {
    if (!authenticated) {
      clearTimer();
      clearSettleDrainTimer();
      dirtyRef.current = false;
      dirtySinceRef.current = undefined;
      pendingImmediateRef.current = false;
      lastStartAtRef.current = 0;
      activeBuffersRef.current.clear();
      return;
    }

    const handleVisibilityChange = () => {
      const visible = !isDocumentHidden();
      setTabVisible(visible);
      if (visible && dirtyRef.current && authenticatedRef.current) {
        scheduleTreeRefresh({ immediate: true });
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      clearTimer();
      clearSettleDrainTimer();
    };
  }, [authenticated, clearSettleDrainTimer, clearTimer, scheduleTreeRefresh]);

  return {
    tabVisible,
    scheduleTreeRefresh,
    recordLiveEvent,
    fetchTreeWithReplay,
  };
}
