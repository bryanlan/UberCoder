import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import type { SessionEvent } from '@agent-console/shared';
import { applySessionEvent } from './apply-session-event';

function context(overrides: Partial<Parameters<typeof applySessionEvent>[1]> = {}): Parameters<typeof applySessionEvent>[1] {
  return {
    queryClient: new QueryClient(),
    selectedProjectSlug: 'demo',
    selectedProvider: 'codex',
    selectedConversationRef: 'real-conversation',
    selectedConversationRouteActive: true,
    timelineBoundSessionId: 'session-1',
    appendMessageToConversationCache: vi.fn(),
    scheduleTimelineMessageRefresh: vi.fn(),
    ...overrides,
  };
}

function transcriptUpdatedEvent(overrides: Partial<Extract<SessionEvent, { type: 'session.transcript-updated' }>> = {}): Extract<SessionEvent, { type: 'session.transcript-updated' }> {
  return {
    type: 'session.transcript-updated',
    sessionId: 'session-1',
    projectSlug: 'demo',
    provider: 'codex',
    conversationRef: 'real-conversation',
    timestamp: '2026-07-02T12:00:00.000Z',
    ...overrides,
  };
}

describe('applySessionEvent', () => {
  it('refreshes selected timeline messages when the provider transcript changes', () => {
    const testContext = context();

    applySessionEvent(transcriptUpdatedEvent(), testContext);

    expect(testContext.scheduleTimelineMessageRefresh).toHaveBeenCalledWith(
      'demo',
      'codex',
      'real-conversation',
    );
    expect(testContext.appendMessageToConversationCache).not.toHaveBeenCalled();
  });

  it('does not refresh timeline messages for unrelated transcript changes', () => {
    const testContext = context();

    applySessionEvent(transcriptUpdatedEvent({
      sessionId: 'session-2',
      conversationRef: 'other-conversation',
    }), testContext);

    expect(testContext.scheduleTimelineMessageRefresh).not.toHaveBeenCalled();
  });

  it('routes conversation.index-updated through scheduleTreeRefresh while keeping targeted timeline invalidation immediate', () => {
    const scheduleTreeRefresh = vi.fn();
    const testContext = context({ scheduleTreeRefresh });
    const invalidateSpy = vi.spyOn(testContext.queryClient, 'invalidateQueries').mockResolvedValue(undefined);

    applySessionEvent({
      type: 'conversation.index-updated',
      projectSlug: 'demo',
      provider: 'codex',
      conversationRef: 'real-conversation',
      timestamp: '2026-12-16T12:00:00.000Z',
    }, testContext);

    expect(scheduleTreeRefresh).toHaveBeenCalledTimes(1);
    expect(scheduleTreeRefresh).toHaveBeenCalledWith();
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['tree'] });
    expect(invalidateSpy).toHaveBeenCalled();
  });
});
