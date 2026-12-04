import { expect, test, type Page } from '@playwright/test';
import type { BoundSession, ConversationSummary, ProjectSummary } from '@agent-console/shared';
import { fixtureProviders } from './fixtures';

/** A laptop browser window: the message box, its controls and the status line must leave most of the height to the transcript. */
async function openLiveConversation(page: Page) {
  const stamp = new Date().toISOString();
  const session: BoundSession = {
    id: 'session-1', provider: 'claude', projectSlug: 'demo', conversationRef: 'c1',
    status: 'bound', shouldRestore: true, startedAt: stamp, updatedAt: stamp, isWorking: false,
  };
  const conversation: ConversationSummary = {
    ref: 'c1', provider: 'claude', projectSlug: 'demo', kind: 'history', title: 'Reading space',
    updatedAt: stamp, isBound: true, boundSessionId: session.id, degraded: false,
  };
  const project: ProjectSummary = {
    slug: 'demo', directoryName: 'demo', displayName: 'Demo', path: '/tmp/demo', tags: [], allowedLocalhostPorts: [],
    providers: fixtureProviders({ claude: [conversation] }),
  };
  const messages = Array.from({ length: 6 }, (_, index) => ({
    id: `m${index}`, role: index % 2 ? 'assistant' : 'user', timestamp: stamp,
    text: `Message ${index}. ${'A long paragraph the person needs room to read. '.repeat(12)}`,
  }));
  await page.route('**/api/auth/me', route => route.fulfill({ json: { authenticated: true, csrfToken: 'fixture-only' } }));
  await page.route('**/api/events', route => route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' }));
  await page.route('**/api/settings/ui-preferences', route => route.fulfill({ json: { recentActivitySortEnabled: true, manualProjectOrder: [] } }));
  await page.route('**/api/assignment-activity**', route => route.fulfill({ status: 404, json: { error: 'Fixture has no coordination' } }));
  await page.route('**/api/projects/tree', route => route.fulfill({ json: { projects: [project], boundSessions: [session] } }));
  await page.route('**/api/conversations/demo/claude/c1/messages**', route => route.fulfill({
    json: { conversation, boundSession: session, messages, messagePage: { hasOlder: false, total: messages.length } },
  }));
  await page.route('**/api/sessions/*/screen**', route => route.fulfill({ json: { session, screen: {
    capturedAt: stamp, status: 'Claude (structured) idle', model: 'claude-opus-5-5 high', contextPercent: 28,
  } } }));
  await page.goto('/projects/demo/claude/c1');
  await expect(page.getByRole('textbox', { name: 'Message' })).toBeVisible();
  await expect(page.getByText('Claude (structured) idle')).toBeVisible();
}

async function bottomChromeHeight(page: Page): Promise<number> {
  const panel = await page.getByTestId('input-panel').boundingBox();
  const viewport = page.viewportSize()!;
  // Everything from the top of the message box to the bottom of the window: box, controls and status line.
  return viewport.height - panel!.y;
}

for (const viewport of [{ width: 1440, height: 800 }, { width: 1100, height: 760 }, { width: 1280, height: 700 }, { width: 800, height: 700 }]) {
  test(`desktop ${viewport.width}x${viewport.height} leaves most of the height to the transcript`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport);
    // Below 1024px the chat list is a drawer over the page; start with it closed, as after picking a chat.
    if (viewport.width < 1024) await page.addInitScript(() => localStorage.setItem('agent-console:nav-open:v2', 'false'));
    await openLiveConversation(page);
    const chrome = await bottomChromeHeight(page);
    await page.screenshot({ path: testInfo.outputPath(`reading-space-${viewport.width}x${viewport.height}.png`) });
    testInfo.annotations.push({ type: 'bottom-chrome-px', description: String(Math.round(chrome)) });
    // Before the compact layout this stack measured about 490px; keep it near a third of the window or less.
    expect(chrome).toBeLessThanOrEqual(Math.max(240, viewport.height * 0.36));

    // Every control stays inside the window; a narrow window wraps the row instead of cutting it off.
    const panel = page.getByTestId('input-panel');
    for (const name of ['Interrupt session', 'Collapse message box', /banners$/, 'Send message', 'Copy latest assistant message']) {
      const box = await panel.getByRole('button', { name }).boundingBox();
      expect(box, String(name)).not.toBeNull();
      expect(box!.x + box!.width, String(name)).toBeLessThanOrEqual(viewport.width);
    }

    // Dragging the grip grows the box; Smaller appears only then and puts it back.
    await expect(page.getByRole('button', { name: 'Reset input height' })).toHaveCount(0);
    const grip = (await page.getByRole('button', { name: 'Resize message box' }).boundingBox())!;
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.mouse.move(grip.x + grip.width / 2, grip.y - 100, { steps: 5 });
    await page.mouse.up();
    await expect.poll(async () => (await page.getByRole('textbox', { name: 'Message' }).boundingBox())!.height).toBeGreaterThan(150);
    await page.getByRole('button', { name: 'Reset input height' }).click();
    await expect(page.getByRole('button', { name: 'Reset input height' })).toHaveCount(0);
    expect((await page.getByRole('textbox', { name: 'Message' }).boundingBox())!.height).toBeLessThan(110);

    // The draft survives collapsing and reopening the box.
    const textbox = page.getByRole('textbox', { name: 'Message' });
    await textbox.fill('Draft kept across collapse');
    await page.getByRole('button', { name: 'Collapse message box' }).click();
    await expect(textbox).toHaveCount(0);
    await page.getByRole('button', { name: 'Expand message box' }).click();
    await expect(page.getByRole('textbox', { name: 'Message' })).toHaveValue('Draft kept across collapse');
  });
}
