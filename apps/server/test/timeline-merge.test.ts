import { describe, expect, it } from 'vitest';
import type { NormalizedMessage } from '@agent-console/shared';
import { imagePromptSuffix, withoutImageInstruction } from '../src/images/prompt.js';
import { mergeTimelineMessages, messagesShareTimelinePageRun } from '../src/sessions/timeline-merge.js';

function message(input: Partial<NormalizedMessage> & Pick<NormalizedMessage, 'id' | 'role' | 'text' | 'timestamp'>): NormalizedMessage {
  return {
    source: 'history-file',
    lifecycle: 'durable',
    provider: 'codex',
    conversationRef: 'conversation-1',
    ...input,
  };
}

describe('timeline merge', () => {
  it('keeps pending live user rows but drops raw-output assistant rows for transcript-backed timelines', () => {
    const transcript = [
      message({ id: 'provider-user-1', role: 'user', text: 'recap where we left things', timestamp: '2026-03-14T18:00:00.000Z' }),
      message({ id: 'provider-assistant-1', role: 'assistant', text: 'We left the usage-tracking work implemented and committed.', timestamp: '2026-03-14T18:00:05.000Z' }),
    ];
    const live = [
      message({
        id: 'live-duplicate',
        role: 'assistant',
        text: 'We left the usage-tracking work implemented and committed.',
        timestamp: '2026-03-14T18:00:06.000Z',
        source: 'live-output',
        lifecycle: 'pending',
      }),
      message({
        id: 'live-user-2',
        role: 'user',
        text: 'what was result',
        timestamp: '2026-03-14T18:00:07.000Z',
        source: 'user-input',
        lifecycle: 'pending',
      }),
      message({
        id: 'live-assistant-2',
        role: 'assistant',
        text: 'The result was clean.',
        timestamp: '2026-03-14T18:00:08.000Z',
        source: 'live-output',
        lifecycle: 'pending',
      }),
    ];

    const merged = mergeTimelineMessages({
      allMessages: transcript,
      visibleMessages: transcript,
      liveMessages: live,
    });

    expect(merged.mergedMessages.map((entry) => entry.text)).toEqual([
      'recap where we left things',
      'We left the usage-tracking work implemented and committed.',
      'what was result',
    ]);
  });

  it('does not surface raw-output assistant rows when provider history only has the submitted user turn', () => {
    const userPrompt = 'Please repeat this exactly.';
    const repeatedReply = 'Repeated reply.';
    const transcript = [
      message({ id: 'provider-user-1', role: 'user', text: userPrompt, timestamp: '2026-03-14T18:00:00.000Z' }),
    ];

    const merged = mergeTimelineMessages({
      allMessages: transcript,
      visibleMessages: transcript,
      liveMessages: [
        message({
          id: 'live-reply-1',
          role: 'assistant',
          text: repeatedReply,
          timestamp: '2026-03-14T18:00:01.000Z',
          source: 'live-output',
          lifecycle: 'pending',
        }),
        message({
          id: 'live-reply-2',
          role: 'assistant',
          text: repeatedReply,
          timestamp: '2026-03-14T18:00:02.000Z',
          source: 'live-output',
          lifecycle: 'pending',
        }),
      ],
    });

    expect(merged.mergedMessages.map((entry) => entry.text)).toEqual([
      userPrompt,
    ]);
  });

  it('drops terminal progress repaint fragments from transcript-backed timelines', () => {
    const transcript = [
      message({ id: 'provider-user-1', role: 'user', text: 'previous prompt', timestamp: '2026-07-02T16:20:00.000Z' }),
      message({ id: 'provider-assistant-1', role: 'assistant', text: 'Previous answer.', timestamp: '2026-07-02T16:20:05.000Z' }),
    ];

    const merged = mergeTimelineMessages({
      allMessages: transcript,
      visibleMessages: transcript,
      liveMessages: [
        message({
          id: 'live-user-2',
          role: 'user',
          text: 'did yo udo it?',
          timestamp: '2026-07-02T16:24:17.000Z',
          source: 'user-input',
          lifecycle: 'pending',
        }),
        message({
          id: 'live-progress-garbage',
          role: 'assistant',
          text: '▰2\n▰7\n▰9\n◐medium· /effort\n7\n8\n9',
          timestamp: '2026-07-02T16:24:18.000Z',
          source: 'live-output',
          lifecycle: 'pending',
        }),
      ],
    });

    expect(merged.mergedMessages.map((entry) => entry.text)).toEqual([
      'previous prompt',
      'Previous answer.',
      'did yo udo it?',
    ]);
  });

  it('drops a live user-input echo contained in an earlier transcript user turn', () => {
    // Restore/repaint can re-emit a truncated copy of the user's own prompt as a
    // fresh live user-input row stamped after the durable answer. This exercises the
    // containment-dedup path directly: the echo survives the pending-user filter
    // (it is user-input, timestamped after the latest transcript message) and is
    // removed only because filterTranscriptBackedLiveMessages recognizes it as a
    // contained duplicate of the earlier transcript user turn.
    const durableUserTurn = [
      'Can you confirm the deploy finished, the smoke test passed, and the stale',
      'reconnect banner was removed so restored sessions no longer show duplicate',
      'progress rows before I hand this off to the next shift?',
    ].join(' ');
    const containedUserEcho = [
      'the smoke test passed, and the stale reconnect banner was removed so restored',
      'sessions no longer show duplicate progress rows',
    ].join(' ');
    const transcript = [
      message({ id: 'provider-user-1', role: 'user', text: durableUserTurn, timestamp: '2026-07-04T18:00:00.000Z' }),
      message({ id: 'provider-assistant-1', role: 'assistant', text: 'Confirmed on all three.', timestamp: '2026-07-04T18:00:05.000Z' }),
    ];

    const merged = mergeTimelineMessages({
      allMessages: transcript,
      visibleMessages: transcript,
      liveMessages: [
        message({
          id: 'live-user-echo',
          role: 'user',
          text: containedUserEcho,
          timestamp: '2026-07-04T18:00:08.000Z',
          source: 'user-input',
          lifecycle: 'pending',
        }),
        message({
          id: 'live-user-new',
          role: 'user',
          text: 'great, what is the next migration to schedule?',
          timestamp: '2026-07-04T18:00:09.000Z',
          source: 'user-input',
          lifecycle: 'pending',
        }),
      ],
    });

    expect(merged.mergedMessages.map((entry) => entry.id)).toEqual([
      'provider-user-1',
      'provider-assistant-1',
      'live-user-new',
    ]);
  });

  it('keeps same-role messages together at page boundaries', () => {
    expect(messagesShareTimelinePageRun(
      message({ id: 'a1', role: 'assistant', text: 'one', timestamp: '2026-03-14T18:00:00.000Z' }),
      message({ id: 'a2', role: 'assistant', text: 'two', timestamp: '2026-03-14T18:00:01.000Z' }),
    )).toBe(true);
    expect(messagesShareTimelinePageRun(
      message({ id: 'u1', role: 'user', text: 'one', timestamp: '2026-03-14T18:00:00.000Z' }),
      message({ id: 'a1', role: 'assistant', text: 'two', timestamp: '2026-03-14T18:00:01.000Z' }),
    )).toBe(false);
  });

  it('deduplicates a live user-input image prompt against a structured transcript copy without the instruction line', () => {
    const attachment = {
      id: 'c349d377-2611-417e-a6f1-2f5dd57993d7',
      mediaType: 'image/png' as const,
      name: 'Pasted image.png',
      sizeBytes: 324604,
      width: 1640,
      height: 932,
      path: '/home/bryan/.local/share/agent-console/images/c349d377-2611-417e-a6f1-2f5dd57993d7.png',
    };

    for (const caption of ['look at this screenshot', '']) {
      const liveText = `${caption}${imagePromptSuffix([attachment], 'antigravity')}`.trim();
      const transcriptText = withoutImageInstruction(liveText);
      expect(transcriptText).not.toBe(liveText);

      // The event log records the user-input row after the provider receives the turn
      // (and some providers store whole-second timestamps), so live.timestamp > transcript.timestamp.
      const transcript = [
        message({
          id: 'history-image-turn',
          provider: 'antigravity',
          role: 'user',
          text: transcriptText,
          timestamp: '2026-12-05T17:17:49Z',
        }),
      ];
      const live = [
        message({
          id: 'live:session-1:1024',
          provider: 'antigravity',
          role: 'user',
          text: liveText,
          timestamp: '2026-12-05T17:17:49.172Z',
          source: 'user-input',
          lifecycle: 'durable',
        }),
      ];

      const merged = mergeTimelineMessages({
        allMessages: transcript,
        visibleMessages: transcript,
        liveMessages: live,
      });

      expect(merged.mergedMessages).toHaveLength(1);
      expect(merged.mergedMessages[0]!.id).toBe('history-image-turn');
    }
  });
});
