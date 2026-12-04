import { expect, test, type Page } from '@playwright/test';
import type { BoundSession, ConversationSummary, NormalizedMessage, ProjectSummary } from '@agent-console/shared';
import { fixtureProviders } from './fixtures';

const COMPARISON_TABLE = [
  'Here is the fee comparison across advisors:',
  '',
  '| Total Household (Managed / Held-Away) | Waltium C1 ($1.5k + 0.30%/0.15% ALL) | Waltium C2 ($2k + 0.30%/0.15% ALL) | Crafted ($3k + 0.50%/0.25% MGD) | Valiant *(if MGD / if ALL)* | Rain Dog ($10k + 0.25% MGD) | Avier (1%–0.6% ALL) | Prospero *(MGD only / w/ Pontera 75%)* | Vanguard (0.30% MGD only) |',
  '|---|---:|---:|---:|---:|---:|---:|---:|---:|',
  '| $500k ($200k / $300k) | $3,000 | $3,500 | $4,000 | hourly / $6,300 | below $1M min | $10,000 | $2,000 / $3,750 | $600 |',
  '| $1.0M ($400k / $600k) | $4,500 | $5,000 | $5,000 | $4,200 / $8,400 | below $1M min | $10,000 | $4,000 / $7,500 | $1,200 |',
  '| $2.0M ($800k / $1.2M) | $7,500 | $8,000 | $7,000 | $6,300 / $12,000 | below $1M min | $18,000 | $8,000 / $14,500 | $2,400 |',
  '| $5.0M ($2.0M / $3.0M) | $12,000 | $12,500 | $10,500 | $12,000 / $19,200 | $15,000 | $38,000 | $19,000 / $32,250 | $6,000 |',
].join('\n');

async function openTableConversation(page: Page) {
  const stamp = new Date().toISOString();
  const session: BoundSession = {
    id: 'session-table', provider: 'claude', projectSlug: 'demo', conversationRef: 'table-chat',
    status: 'bound', shouldRestore: true, startedAt: stamp, updatedAt: stamp, isWorking: false,
  };
  const conversation: ConversationSummary = {
    ref: 'table-chat', provider: 'claude', projectSlug: 'demo', kind: 'history', title: 'Fee comparison',
    updatedAt: stamp, isBound: true, boundSessionId: session.id, degraded: false,
  };
  const project: ProjectSummary = {
    slug: 'demo', directoryName: 'demo', displayName: 'Demo', path: '/tmp/demo', tags: [], allowedLocalhostPorts: [],
    providers: fixtureProviders({ claude: [conversation] }),
  };
  const messages: NormalizedMessage[] = [
    {
      id: 'm1', role: 'user', provider: 'claude', lifecycle: 'durable',
      text: 'Compare the advisor fees across tiers.', timestamp: stamp, conversationRef: 'table-chat', source: 'history-file',
    },
    {
      id: 'm2', role: 'assistant', provider: 'claude', lifecycle: 'durable',
      text: COMPARISON_TABLE, timestamp: stamp, conversationRef: 'table-chat', source: 'history-file',
    },
  ];
  await page.route('**/api/auth/me', route => route.fulfill({ json: { authenticated: true, csrfToken: 'fixture-only' } }));
  await page.route('**/api/events', route => route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' }));
  await page.route('**/api/settings/ui-preferences', route => route.fulfill({ json: { recentActivitySortEnabled: true, manualProjectOrder: [] } }));
  await page.route('**/api/assignment-activity**', route => route.fulfill({ status: 404, json: { error: 'Fixture has no coordination' } }));
  await page.route('**/api/projects/tree', route => route.fulfill({ json: { projects: [project], boundSessions: [session] } }));
  await page.route('**/api/conversations/demo/claude/table-chat/messages**', route => route.fulfill({
    json: { conversation, boundSession: session, messages, messagePage: { hasOlder: false, total: messages.length } },
  }));
  await page.route('**/api/sessions/*/screen**', route => route.fulfill({
    json: { session, screen: { capturedAt: stamp, status: 'Claude (structured) idle' } },
  }));
  await page.goto('/projects/demo/claude/table-chat');
  await expect(page.getByRole('table')).toBeVisible();
}

test('renders wide markdown tables cleanly on desktop without overflowing the viewport', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 800 });
  await openTableConversation(page);

  const table = page.getByRole('table');
  await expect(table.getByRole('columnheader')).toHaveCount(9);
  await expect(table.locator('tbody tr')).toHaveCount(4);
  await expect(table.locator('thead em').first()).toHaveText('(if MGD / if ALL)');

  const alignments = await table.evaluate((el) => {
    const firstHeader = el.querySelector('thead th:nth-child(1)');
    const secondHeader = el.querySelector('thead th:nth-child(2)');
    const secondCell = el.querySelector('tbody td:nth-child(2)');
    return {
      firstHeader: firstHeader ? getComputedStyle(firstHeader).textAlign : null,
      secondHeader: secondHeader ? getComputedStyle(secondHeader).textAlign : null,
      secondCell: secondCell ? getComputedStyle(secondCell).textAlign : null,
    };
  });
  expect(alignments).toEqual({ firstHeader: 'left', secondHeader: 'right', secondCell: 'right' });

  const pageOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(pageOverflow).toBeLessThanOrEqual(0);

  await page.screenshot({ path: testInfo.outputPath('desktop-table.png') });
});

test('scrolls wide markdown tables horizontally on mobile without overflowing the viewport', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openTableConversation(page);

  const table = page.getByRole('table');
  const metrics = await table.evaluate((el) => {
    const wrapper = el.parentElement!;
    return {
      wrapperScrollWidth: wrapper.scrollWidth,
      wrapperClientWidth: wrapper.clientWidth,
      pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
  expect(metrics.wrapperScrollWidth).toBeGreaterThan(metrics.wrapperClientWidth);
  expect(metrics.pageOverflow).toBeLessThanOrEqual(0);

  await page.screenshot({ path: testInfo.outputPath('mobile-table.png') });
});
