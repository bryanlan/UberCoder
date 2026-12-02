import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { HeartbeatEvent, OperatorHeartbeat } from '@agent-console/shared';
import { api } from '../lib/api';
import { HeartbeatsPage, cadence, timelineBlocks } from './HeartbeatsPage';

afterEach(() => vi.restoreAllMocks());

const checker: OperatorHeartbeat = {
  id: 'hb-checker', kind: 'checker', sessionId: 'session-one', assignmentId: 'assignment-one', creator: 'operator', voice: 'owner',
  intervalSeconds: 1800, once: false, nextFireAt: new Date(Date.now() + 12 * 60_000).toISOString(), endsAt: null, endOnFinish: true, maxRounds: 2,
  role: 'reviewer', prompt: 'Check the planner lead is on track.', skipNoActivity: true, state: 'scheduled',
  lastFireAt: '2026-12-01T09:00:00.000Z', lastOutcome: 'verdict', lastSkipReason: 'turn_busy',
  target: { title: 'Planner lead', projectSlug: 'planner', provider: 'claude', conversationRef: 'conv-1' },
};
const ended: OperatorHeartbeat = { ...checker, id: 'hb-ended', kind: 'static', state: 'ended', lastSkipReason: 'turn_busy', lastOutcome: 'stopped',
  target: { ...checker.target!, title: 'Old lane' } };
const at = Date.parse('2026-12-01T09:00:00.000Z');
const events: HeartbeatEvent[] = [
  { seq: 1, runId: null, at, kind: 'skipped', detail: { reason: 'no_new_activity' } },
  { seq: 2, runId: null, at: at + 1000, kind: 'skipped', detail: { reason: 'no_new_activity' } },
  { seq: 3, runId: 'run-1', at: at + 2000, kind: 'fired', detail: {} },
  { seq: 4, runId: 'run-1', at: at + 3000, kind: 'model', detail: { model: 'claude-opus-5-5', reason: 'claude_quota_healthy' } },
  { seq: 5, runId: 'run-1', at: at + 4000, kind: 'delivered', detail: { round: 1, text: 'Bryan: are you on track?' } },
  { seq: 6, runId: 'run-1', at: at + 5000, kind: 'reply', detail: { round: 1, text: 'Yes, phase two is done.' } },
  { seq: 7, runId: 'run-1', at: at + 6000, kind: 'verdict', detail: { line: 'on track: phase two done', endHeartbeat: false } },
];

function mount(path = '/heartbeats') {
  const list = vi.spyOn(api, 'heartbeats').mockImplementation(async (_offset, status) =>
    ({ heartbeats: status === 'all' ? [checker, ended] : [checker], nextOffset: null }));
  vi.spyOn(api, 'heartbeat').mockResolvedValue({ heartbeat: checker });
  vi.spyOn(api, 'heartbeatEvents').mockResolvedValue({ events, olderBefore: null });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}><HeartbeatsPage csrfToken="current-csrf" backHref="/" /></MemoryRouter></QueryClientProvider>);
  return { list };
}

it('lists each live heartbeat with its target link, kind, voice, cadence, timing and latest skip', async () => {
  const { list } = mount();
  const row = await screen.findByTestId('heartbeat-row');
  expect(within(row).getByRole('link', { name: 'Planner lead' })).toHaveAttribute('href', '/projects/planner/claude/conv-1');
  for (const label of ['Checker', 'Your voice', 'Every 30 min', 'in 12 min', 'Ends when work finishes', 'Skipped: The session was mid-turn']) {
    expect(within(row).getByText(label)).toBeInTheDocument();
  }
  expect(list).toHaveBeenCalledWith(0, 'live');
  fireEvent.click(screen.getByRole('checkbox', { name: 'Show ended' }));
  expect(await screen.findByText('Old lane')).toBeInTheDocument();
  expect(list).toHaveBeenCalledWith(0, 'all');
  const endedRow = screen.getAllByTestId('heartbeat-row')[1]!;
  expect(within(endedRow).queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument();
  expect(within(endedRow).getByText('Stopped')).toBeInTheDocument();
  expect(within(endedRow).queryByText(/^Skipped/)).not.toBeInTheDocument();
});

it('opens a history with the prompt, a grouped run with its model and verdict, and folded skips', async () => {
  mount();
  fireEvent.click(await screen.findByRole('button', { name: 'History for Planner lead' }));
  const detail = await screen.findByRole('region', { name: 'Heartbeat history' });
  expect(within(detail).getByText('Check the planner lead is on track.')).toBeInTheDocument();
  expect(await within(detail).findByText('Verdict: on track: phase two done')).toBeInTheDocument();
  expect(within(detail).getByText('Checker model: Opus 5.5 · Claude quota healthy')).toBeInTheDocument();
  expect(within(detail).getByText('Reply (round 1)')).toBeInTheDocument();
  expect(within(detail).getByText('You')).toBeInTheDocument();
  expect(within(detail).getByText('Skipped ×2 — No new activity since the last check')).toBeInTheDocument();
});

it('stops a heartbeat only after confirmation and sends the CSRF token', async () => {
  const stop = vi.spyOn(api, 'stopHeartbeat').mockResolvedValue({ stopped: true });
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  mount();
  const row = await screen.findByTestId('heartbeat-row');
  fireEvent.click(within(row).getByRole('button', { name: 'Stop' }));
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining('Planner lead'));
  expect(stop).not.toHaveBeenCalled();
  fireEvent.click(within(row).getByRole('button', { name: 'Stop' }));
  await waitFor(() => expect(stop).toHaveBeenCalledWith('hb-checker', 'current-csrf'));
});

it('formats cadences and orders timeline blocks newest first', () => {
  expect([cadence(60), cadence(3600), cadence(5400), cadence(86_400), cadence(172_800)])
    .toEqual(['Every 1 min', 'Hourly', 'Every 1 h 30 min', 'Daily', 'Every 2 days']);
  const blocks = timelineBlocks([...events, { seq: 8, runId: null, at: at + 7000, kind: 'ended', detail: { by: 'operator', reason: 'stopped' } }]);
  expect(blocks.map(block => block.type)).toEqual(['single', 'run', 'streak']);
});
