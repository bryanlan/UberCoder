import { expect, test } from '@playwright/test';
import type { HeartbeatEvent, OperatorHeartbeat } from '@agent-console/shared';

// Signs in to the isolated backend; only the heartbeat reads and stop are fixture data.
test('Bryan opens Heartbeats from the header, reads a history and stops a schedule', async ({ page }, testInfo) => {
  const now = Date.now();
  const base: OperatorHeartbeat = {
    id: '11111111-1111-4111-8111-111111111111', kind: 'checker', sessionId: 'session-one', assignmentId: 'assignment-one',
    creator: 'operator', voice: 'owner', once: false, intervalSeconds: 1800, nextFireAt: new Date(now + 12 * 60_000).toISOString(), endsAt: null,
    endOnFinish: true, maxRounds: 2, role: 'reviewer', prompt: 'Check the planner lead is on track and redirect it if not.',
    skipNoActivity: false, state: 'scheduled', lastFireAt: new Date(now - 18 * 60_000).toISOString(), lastOutcome: 'verdict',
    lastSkipReason: null, target: { title: 'Planner lead', projectSlug: 'planner', provider: 'claude', conversationRef: 'conv-1' },
  };
  const rows: OperatorHeartbeat[] = [base,
    { ...base, id: '22222222-2222-4222-8222-222222222222', kind: 'own', voice: 'agent', intervalSeconds: 900, lastOutcome: 'delivered',
      lastSkipReason: 'no_new_activity', prompt: 'Continue your assignment.', target: { ...base.target!, title: 'Docs sweep worker', conversationRef: 'conv-2' } },
    { ...base, id: '33333333-3333-4333-8333-333333333333', kind: 'static', intervalSeconds: 7200, endsAt: new Date(now + 6 * 3_600_000).toISOString(),
      endOnFinish: false, lastOutcome: null, lastFireAt: null, prompt: 'Bryan: what is blocking you?', target: { ...base.target!, title: 'Ops triage', conversationRef: 'conv-3' } },
  ];
  const at = now - 18 * 60_000;
  const events: HeartbeatEvent[] = [
    { seq: 1, runId: null, at: at - 60_000, kind: 'skipped', detail: { reason: 'turn_busy' } },
    { seq: 2, runId: 'run-1', at, kind: 'fired', detail: {} },
    { seq: 3, runId: 'run-1', at: at + 2000, kind: 'model', detail: { model: 'claude-opus-5-5', reason: 'claude_quota_healthy' } },
    { seq: 4, runId: 'run-1', at: at + 4000, kind: 'delivered', detail: { round: 1, text: 'Bryan: are you on track?' } },
    { seq: 5, runId: 'run-1', at: at + 60_000, kind: 'reply', detail: { round: 1, text: 'Phase two is done; starting phase three.' } },
    { seq: 6, runId: 'run-1', at: at + 70_000, kind: 'verdict', detail: { line: 'on track: phase two done', endHeartbeat: false } },
  ];
  let stopHeader: string | undefined;
  await page.route(/\/api\/heartbeats\?/, route => route.fulfill({ json: { heartbeats: rows.filter(row => row.state !== 'ended'), nextOffset: null } }));
  await page.route(/\/api\/heartbeats\/[^/]+\/events\?/, route => route.fulfill({ json: { events, olderBefore: null } }));
  await page.route(/\/api\/heartbeats\/[0-9a-f-]+$/, async route => {
    const row = rows.find(item => route.request().url().endsWith(item.id))!;
    if (route.request().method() === 'DELETE') {
      stopHeader = route.request().headers()['x-csrf-token'];
      row.state = 'ended';
      return route.fulfill({ json: { stopped: true } });
    }
    return route.fulfill({ json: { heartbeat: row } });
  });

  await page.goto('/login');
  await page.getByLabel('Password').fill('agent-console-demo');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/$/);
  await page.setViewportSize({ width: 1280, height: 860 });
  // The desktop header starts hidden; the floating bar's link is always there.
  await page.getByRole('link', { name: 'Heartbeats' }).click();
  await expect(page).toHaveURL(/\/heartbeats$/);
  await expect(page.getByTestId('heartbeat-row')).toHaveCount(3);
  await expect(page.getByRole('link', { name: 'Planner lead' })).toHaveAttribute('href', '/projects/planner/claude/conv-1');
  await page.screenshot({ path: testInfo.outputPath('heartbeats-list.png') });

  await page.getByRole('button', { name: 'History for Planner lead' }).click();
  const detail = page.getByRole('region', { name: 'Heartbeat history' });
  await expect(detail.getByText('Verdict: on track: phase two done')).toBeVisible();
  await expect(detail.getByText('Check the planner lead is on track and redirect it if not.')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('heartbeats-detail.png') });

  page.once('dialog', dialog => void dialog.accept());
  await detail.getByRole('button', { name: 'Stop' }).click();
  await expect(page.getByTestId('heartbeat-row')).toHaveCount(2);
  expect(stopHeader).toBeTruthy();
  await expect(detail.getByText('Ended')).toBeVisible();
});
