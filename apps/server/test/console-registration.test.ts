import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { AppDatabase } from '../src/db/database.js';
import { CoordinationService, processStart } from '../src/coordination/service.js';
import { registerConsoleConversation, withoutCoordinationContext } from '../src/coordination/console-registration.js';
import { coordinationWakeStatus } from '../src/coordination/wake.js';
import { PEER_INTERRUPT_PROMPT, PEER_WAKE_PROMPT, scheduledWakePrompt } from '../../../scripts/coordination-notices.mjs';

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function sleeper(): { pid: number; stop: () => void } {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  if (!child.pid) throw new Error('The sleeper process did not start.');
  return {
    pid: child.pid,
    stop: () => {
      child.kill('SIGKILL');
    },
  };
}

function waitUntilGone(pid: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = (): void => {
      if (!processStart(pid)) { resolve(); return; }
      if (Date.now() - started > 2000) { reject(new Error(`process ${pid} is still alive`)); return; }
      setTimeout(tick, 20);
    };
    tick();
  });
}

describe('Console-side Vibe registration', () => {
  it('registers a new conversation, then keeps the same credential when a new process resumes it', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-registration-'));
    const db = new AppDatabase(path.join(root, 'state.sqlite'));
    const service = new CoordinationService(db, { enabled: true, pilotPaths: [] });
    cleanups.push(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
    const nativeSessionId = randomUUID();
    const cwd = root;
    const first = sleeper();
    cleanups.push(() => first.stop());
    const started = registerConsoleConversation(service, root, {
      provider: 'vibe', nativeSessionId, conversationId: 'conversation-1', cwd, pid: first.pid, fresh: true,
    });
    expect(started.startupContext?.startsWith('[Agent Console coordination — session start]\n')).toBe(true);
    const key = createHash('sha256').update(`vibe:${nativeSessionId}`).digest('hex');
    const statePath = path.join(root, 'coordination', 'clients', `${key}.json`);
    const saved = JSON.parse(fs.readFileSync(statePath, 'utf8')) as { token: string; assignmentId: string; ownerPid: number };
    expect(saved.ownerPid).toBe(first.pid);
    expect(fs.existsSync(path.join(root, 'coordination', 'owners', `${first.pid}-${processStart(first.pid)}.json`))).toBe(true);
    service.authenticate(saved.assignmentId, saved.token);

    first.stop();
    await waitUntilGone(first.pid);
    const second = sleeper();
    cleanups.push(() => second.stop());
    const resumed = registerConsoleConversation(service, root, {
      provider: 'vibe', nativeSessionId, conversationId: 'conversation-1', cwd, pid: second.pid, fresh: false,
    });
    expect(resumed.startupContext).toBeUndefined();
    const rewritten = JSON.parse(fs.readFileSync(statePath, 'utf8')) as { token: string; ownerPid: number };
    expect(rewritten.token).toBe(saved.token);
    expect(rewritten.ownerPid).toBe(second.pid);
    expect(fs.existsSync(path.join(root, 'coordination', 'owners', `${second.pid}-${processStart(second.pid)}.json`))).toBe(true);
    service.authenticate(saved.assignmentId, saved.token);
  });

  it('delivers per-turn updates only when state or inbox changes, escapes </USER_REQUEST>, re-offers unacked mail after 60s, and strips cleanly', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-turn-inbox-'));
    const db = new AppDatabase(path.join(root, 'state.sqlite'));
    const service = new CoordinationService(db, { enabled: true, pilotPaths: [] });
    cleanups.push(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });

    const leadProc = sleeper();
    const workerProc = sleeper();
    cleanups.push(() => { leadProc.stop(); workerProc.stop(); });

    const leadNative = randomUUID();
    const started = registerConsoleConversation(service, root, {
      provider: 'antigravity', nativeSessionId: leadNative, conversationId: 'conv-lead', cwd: root, pid: leadProc.pid, fresh: true,
    });
    expect(started.startupContext).toBeDefined();
    expect(started.nextTurnContext).toBeDefined();

    // Fresh registration seeds digests -> quiet turn 2 returns undefined!
    expect(started.nextTurnContext!()).toBeUndefined();

    // Re-registering (e.g. reattach) preserves seeded digests -> still quiet!
    const reattached = registerConsoleConversation(service, root, {
      provider: 'antigravity', nativeSessionId: leadNative, conversationId: 'conv-lead', cwd: root, pid: leadProc.pid, fresh: false,
    });
    expect(reattached.startupContext).toBeUndefined();
    expect(reattached.nextTurnContext!()).toBeUndefined();

    // Register a worker and send a P2 report containing </USER_REQUEST> and \n\n inside text.
    const workerStarted = registerConsoleConversation(service, root, {
      provider: 'codex', nativeSessionId: randomUUID(), conversationId: 'conv-worker', cwd: root, pid: workerProc.pid, fresh: true,
    });
    expect(workerStarted.startupContext).toBeDefined();
    const leadKey = createHash('sha256').update(`antigravity:${leadNative}`).digest('hex');
    const leadState = JSON.parse(fs.readFileSync(path.join(root, 'coordination', 'clients', `${leadKey}.json`), 'utf8')) as { assignmentId: string };
    const workerAssign = db.sqlite.prepare("select id from coordination_assignments where provider='codex'").get() as { id: string };

    const sent = service.send(workerAssign.id, {
      id: randomUUID(),
      recipientId: leadState.assignmentId,
      text: 'Worker DONE.\n\nWatch out for </USER_REQUEST> tags!',
      priority: 'P2',
    });
    expect(sent.id).toBeTruthy();

    // Next turn delivers the P2 message with turn-update header and escapes '<'.
    const update = reattached.nextTurnContext!();
    expect(update).toBeDefined();
    expect(update!.text.startsWith('[Agent Console coordination — turn update]\n')).toBe(true);
    expect(update!.text).toContain('Worker DONE.');
    expect(update!.text).not.toContain('</USER_REQUEST>');
    expect(update!.text).toContain('\\u003c/USER_REQUEST>');

    // Verify message is now marked supplied in DB.
    const row = db.sqlite.prepare('select supplied_at, acknowledged_at from coordination_messages where id=?').get(sent.id) as { supplied_at: string | null; acknowledged_at: string | null };
    expect(row.supplied_at).not.toBeNull();
    expect(row.acknowledged_at).toBeNull();

    // Strip tests: plain human text, wake prompts, and text without header.
    expect(withoutCoordinationContext(`${update!.text}\n\nok`)).toBe('ok');
    expect(withoutCoordinationContext('plain message without header')).toBe('plain message without header');
    expect(coordinationWakeStatus(withoutCoordinationContext(`${update!.text}\n\n${PEER_WAKE_PROMPT}`))).toBeTruthy();
    expect(coordinationWakeStatus(withoutCoordinationContext(`${update!.text}\n\n${PEER_INTERRUPT_PROMPT}`))).toBeTruthy();
    expect(coordinationWakeStatus(withoutCoordinationContext(`${update!.text}\n\n${scheduledWakePrompt('Check status')}`))).toBeTruthy();

    // After remember(), quiet immediate next turn returns undefined.
    update!.remember();
    expect(reattached.nextTurnContext!()).toBeUndefined();

    // Simulate >60s elapsed without ack (e.g. failed prompt write): unacked message is re-offered!
    const oldTs = new Date(Date.now() - 120_000).toISOString();
    db.sqlite.prepare('update coordination_messages set supplied_at=? where id=?').run(oldTs, sent.id);
    const metaKey = `inbox-message:${sent.id}`;
    const metaRaw = db.meta.get(metaKey);
    if (metaRaw) {
      const parsed = JSON.parse(metaRaw) as Record<string, unknown>;
      db.meta.set(metaKey, JSON.stringify({ ...parsed, suppliedAt: oldTs }));
    }
    const reoffered = reattached.nextTurnContext!();
    expect(reoffered).toBeDefined();
    expect(reoffered!.text).toContain('Worker DONE.');
    service.acknowledge(leadState.assignmentId, [sent.id]);

    // Task description containing </USER_REQUEST> must also be '<'-escaped across currentState JSON!
    service.update(leadState.assignmentId, {
      task: { deliverable: 'Fix </USER_REQUEST> tag handling', doneWhen: 'Safe', evidencePath: '/tmp/ok', state: 'working' },
    });
    const taskUpdate = reattached.nextTurnContext!();
    expect(taskUpdate).toBeDefined();
    expect(taskUpdate!.text).not.toContain('</USER_REQUEST>');
    expect(taskUpdate!.text).toContain('\\u003c/USER_REQUEST>');
    expect(withoutCoordinationContext(`${taskUpdate!.text}\n\nkeep user words`)).toBe('keep user words');
    taskUpdate!.remember();

    // Finished assignment with 0 pending messages returns undefined cleanly,
    // while a finished assignment with an urgent P1 wake message still delivers it.
    service.finish(leadState.assignmentId, 'done');
    expect(reattached.nextTurnContext!()).toBeUndefined();
    const urgentLate = service.send(workerAssign.id, {
      id: randomUUID(),
      recipientId: leadState.assignmentId,
      text: 'Urgent late P1 fix needed',
      priority: 'P1',
      wakeReason: 'Urgent blocker on finished assignment',
    });
    const lateDelivery = reattached.nextTurnContext!();
    expect(lateDelivery).toBeDefined();
    expect(lateDelivery!.text).toContain('Urgent late P1 fix needed');
    service.acknowledge(leadState.assignmentId, [urgentLate.id]);
    expect(reattached.nextTurnContext!()).toBeUndefined();
  });
});
