import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PROVIDERS } from '@agent-console/shared';
import { AppDatabase } from '../src/db/database.js';
import { CoordinationService, STALE_ASSIGNMENT_MS, STALE_ASSIGNMENT_NOTE, processStart } from '../src/coordination/service.js';
import { PEER_WAKE_PROMPT } from '../src/coordination/wake.js';
import { PEER_DATA_LEAD } from '../../../scripts/coordination-notices.mjs';
import { coordinationHelperPath, formatSessionStartContext } from '../src/coordination/console-registration.js';
import { checkoutIdentity } from '../src/coordination/git.js';
import { dispatchCoordination, registerCoordinationRoutes, startCoordinationSocket } from '../src/coordination/transport.js';
import { GrantService } from '../src/grants/service.js';
import { RealtimeEventBus } from '../src/realtime/event-bus.js';
import { WikiService } from '../src/wiki/service.js';
import { readCoordinationTelemetry } from '../src/coordination/telemetry.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
}

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function runHelper(root: string, checkout: string, args: string[], input: unknown, environment: NodeJS.ProcessEnv = {}) {
  const helper = process.env.AGENT_COORD_HELPER ?? path.resolve('..', '..', 'scripts', 'agent-coord.mjs');
  const configPath = path.join(root, 'host-config.json');
  fs.writeFileSync(configPath, JSON.stringify({ runtimeDir: root, coordination: { enabled: true, pilotPaths: [checkout] } }));
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [helper, ...args], { env: { ...process.env, CODEX_THREAD_ID: '', AGENT_COORD_RUNTIME: root, AGENT_CONSOLE_CONFIG: configPath, ...environment }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; }); child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject); child.on('close', (code) => resolve({ code, stdout, stderr })); child.stdin.end(JSON.stringify(input));
  });
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-test-'));
  const checkout = path.join(root, 'repo');
  fs.mkdirSync(checkout);
  execFileSync('git', ['init', '-q', checkout]);
  git(checkout, ['config', 'user.name', 'Coordination Test']);
  git(checkout, ['config', 'user.email', 'coordination@example.invalid']);
  fs.mkdirSync(path.join(checkout, 'src'));
  fs.writeFileSync(path.join(checkout, 'src/a.txt'), 'original a\n');
  fs.writeFileSync(path.join(checkout, 'b.txt'), 'original b\n');
  git(checkout, ['add', '.']); git(checkout, ['commit', '-qm', 'initial']);
  const db = new AppDatabase(path.join(root, 'state.sqlite'));
  const service = new CoordinationService(db, { enabled: true, pilotPaths: [checkout] });
  cleanups.push(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  function register(provider = 'codex') {
    const token = randomUUID();
    const nativeSessionId = randomUUID();
    const result = service.register({ provider, token, nativeSessionId, pid: process.pid, cwd: checkout });
    const id = result.assignmentId!;
    service.update(id, { description: `${provider} test`, checkout, summary: 'Test scope', continuation: 'unattended' });
    return { id, token, nativeSessionId };
  }
  return { root, checkout, db, service, register };
}

describe('assignment coordination', () => {
  it('reports structured inbox backpressure and preserves retained mail and idempotent retries', async () => {
    const { service, register, db, root, checkout } = fixture();
    const sender = register(), recipient = register();
    const first = { id: randomUUID(), recipientId: recipient.id, text: 'Retained result', priority: 'P2' as const };
    service.send(sender.id, first);
    for (let i = 1; i < 100; i++) service.send(sender.id, { ...first, id: randomUUID() });
    expect(() => service.send(sender.id, { ...first, id: randomUUID() })).toThrowError(
      expect.objectContaining({ code: 'recipient_inbox_full' }));
    expect(service.send(sender.id, first).id).toBe(first.id);
    expect(db.sqlite.prepare('select count(*) n from coordination_messages').get()).toEqual({ n: 100 });
    expect(service.send(sender.id, { ...first, id: randomUUID(), priority: 'P1',
      wakeReason: 'Assigned work is blocked; read the result now to resume the critical run.' }).queued).toBe(true);
    const ipc = await startCoordinationSocket(service, root); cleanups.push(() => ipc.close());
    await runHelper(root, checkout, ['register'], { provider: 'codex', nativeSessionId: randomUUID(), pid: process.pid, cwd: checkout });
    const response = await runHelper(root, checkout, ['send'], { recipientId: recipient.id, text: 'Another routine result', priority: 'P2' });
    expect(response.code).not.toBe(0);
    expect(JSON.parse(response.stderr.trim().split('\n').at(-1)!)).toMatchObject({ code: 'recipient_inbox_full' });
  });

  it('keeps unchanged hooks free of durable state writes while persisting changed delivery state', async () => {
    const { root, checkout, service } = fixture();
    const ipc = await startCoordinationSocket(service, root); cleanups.push(() => ipc.close());
    const nativeSessionId = randomUUID();
    const registration = await runHelper(root, checkout, ['register'], { provider: 'codex', nativeSessionId, pid: process.pid, cwd: checkout });
    const receiver = JSON.parse(registration.stdout).assignmentId;
    const counter = path.join(root, 'sync-count.txt'), preload = path.join(root, 'count-syncs.mjs');
    fs.writeFileSync(preload, `import fs from 'node:fs'; const sync=fs.fsyncSync;
      fs.fsyncSync=(fd)=>{fs.appendFileSync(${JSON.stringify(counter)},'sync\\n');return sync(fd);};`);
    const environment = { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${preload}` };
    const input = { session_id: nativeSessionId, cwd: checkout, hook_event_name: 'PostToolUse' };
    const count = () => fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8').trim().split('\n').length : 0;
    const first = await runHelper(root, checkout, ['hook', 'codex'], input, environment);
    expect(first.code, first.stderr).toBe(0);
    const initialSyncs = count(); expect(initialSyncs).toBeGreaterThan(0);
    const statePath = path.join(root, 'coordination/clients', createHash('sha256').update(`codex:${nativeSessionId}`).digest('hex') + '.json');
    const credential = JSON.parse(fs.readFileSync(statePath, 'utf8')).token;
    const quiet = await runHelper(root, checkout, ['hook', 'codex'], input, environment);
    expect(quiet.code, quiet.stderr).toBe(0); expect(quiet.stdout).toBe(''); expect(count()).toBe(initialSyncs);
    fs.chmodSync(statePath, 0o644);
    const repaired = await runHelper(root, checkout, ['hook', 'codex'], input, environment);
    expect(repaired.code, repaired.stderr).toBe(0); expect(count()).toBeGreaterThan(initialSyncs);
    expect(fs.statSync(statePath).mode & 0o777).toBe(0o600);
    const beforeChange = count();
    service.update(receiver, { continuation: 'unattended' });
    const changed = await runHelper(root, checkout, ['hook', 'codex'], input, environment);
    expect(changed.code, changed.stderr).toBe(0); expect(count()).toBeGreaterThan(beforeChange);
    expect(JSON.parse(fs.readFileSync(statePath, 'utf8')).token).toBe(credential);
    expect(fs.statSync(statePath).mode & 0o777).toBe(0o600);
  });

  it('exposes publish, subscribe and filtered broadcast reads through the actual CLI and socket', async()=>{
    const {root,checkout,service}=fixture();const ipc=await startCoordinationSocket(service,root);cleanups.push(()=>ipc.close());
    expect((await runHelper(root,checkout,['register'],{provider:'codex',nativeSessionId:randomUUID(),pid:process.pid,cwd:checkout})).code).toBe(0);
    const published=await runHelper(root,checkout,['broadcast'],{category:'releases',checkout,text:'A shared release reference',validFor:604800});
    expect(published.code,published.stderr).toBe(0);expect(JSON.parse(published.stdout).id).toBeTruthy();
    const subscribed=await runHelper(root,checkout,['subscribe'],{categories:['releases'],checkout});
    expect(JSON.parse(subscribed.stdout).subscription.categories).toEqual(['releases']);
    const read=await runHelper(root,checkout,['broadcasts'],{category:'releases',checkout});
    expect(JSON.parse(read.stdout).posts).toMatchObject([{text:'A shared release reference',category:'releases'}]);
    expect(service.snapshot().messages).toEqual([]);
  });

  it('exposes the task board and dispatch through the real CLI and MCP without generating urgent mail', async () => {
    const { root, checkout, service, register } = fixture();
    const ipc = await startCoordinationSocket(service, root); cleanups.push(() => ipc.close());
    const registration = await runHelper(root, checkout, ['register'], { provider: 'codex', nativeSessionId: randomUUID(), pid: process.pid, cwd: checkout });
    const parent = JSON.parse(registration.stdout).assignmentId, worker = register();
    service.update(worker.id, { supervisorId: parent });
    const input = { recipientId: worker.id, expectedTaskRevision: 0,
      task: { deliverable: 'Complete authorized repair', doneWhen: 'Verification saved', evidencePath: 'docs/proof.md' } };
    const dispatched = await runHelper(root, checkout, ['dispatch'], input);
    expect(dispatched.code, dispatched.stderr).toBe(0);
    expect(JSON.parse(dispatched.stdout)).toMatchObject({ priority: 'P2', id: expect.any(String) });
    const board = await runHelper(root, checkout, ['tasks'], {});
    expect(JSON.parse(board.stdout).workers[0].task).toMatchObject({ ...input.task, ownerId: worker.id, revision: 1 });
    const next = await runHelper(root, checkout, ['mcp'], { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name: 'agent_coordination', arguments: { action: 'dispatch', recipientId: worker.id, expectedTaskRevision: 1, task: { deliverable: 'Apply the reviewed next step' } },
    } });
    const result = JSON.parse(next.stdout).result;
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content[0].text)).toMatchObject({ priority: 'P2', id: expect.any(String) });
  });

  it('registers a send-only service through the real helper and rejects new requests without filling its inbox', async () => {
    const { root, checkout, db, service, register } = fixture();
    const ipc = await startCoordinationSocket(service, root); cleanups.push(() => ipc.close());
    const nativeSessionId = randomUUID();
    const result = await runHelper(root, checkout, ['register'], { provider: 'codex', nativeSessionId,
      pid: process.pid, cwd: checkout, acceptsMessages: false });
    expect(result.code).toBe(0);
    const serviceId = JSON.parse(result.stdout).assignmentId;
    service.update(serviceId, { checkout, summary: 'Send-only completion service' });
    const sender = register();
    await expect(dispatchCoordination(service, { action: 'send', assignmentId: sender.id, token: sender.token,
      messageId: randomUUID(), recipientId: serviceId, text: 'Please do this work' })).rejects.toMatchObject({ code: 'recipient_send_only' });
    expect(service.agentStatus(sender.id).peers).toContainEqual(expect.objectContaining({ id: serviceId, acceptsMessages: false }));
    expect(db.sqlite.prepare('select count(*) as n from coordination_messages where recipient_id=?').get(serviceId)).toEqual({ n: 0 });
  });

  it('preserves accepted messages and their identities when a service becomes send-only', () => {
    const { checkout, service, register } = fixture();
    const sender = register(), target = register();
    const input = { priority:'P2' as const, id: randomUUID(), recipientId: target.id, text: 'Historical retained message' };
    service.send(sender.id, input);
    service.register({ provider: 'codex', nativeSessionId: target.nativeSessionId, token: target.token,
      pid: process.pid, cwd: checkout, acceptsMessages: false });
    expect(service.send(sender.id, input)).toMatchObject({ id: input.id, queued: true, recipient: { acceptsMessages: false }, note: expect.stringContaining('no inbox reader') });
    expect(service.poll(target.id).messages).toMatchObject([{ id: input.id, acknowledgedAt: null }]);
    expect(() => service.send(sender.id, { ...input, id: randomUUID() })).toThrow('send-only');
  });

  it.each(['stopped', 'paused'])('reports a finished %s lane and its supervisor without pretending retained work has an owner', state => {
    const { db, service, register } = fixture();
    const sender = register(), target = register(), parent = register();
    service.update(target.id, { supervisorId: parent.id }); service.finish(target.id, 'Previous work complete');
    db.sqlite.prepare('update coordination_assignments set pid=2147483647 where id=?').run(target.id);
    if (state === 'paused') db.meta.set(`peer-wake-paused:${target.id}`, 'true');
    const receipt = service.send(sender.id, { priority: 'P2', id: randomUUID(), recipientId: target.id, text: 'New work' });
    expect(receipt).toMatchObject({ delivery: 'on_resume', recipient: { assignmentStatus: 'finished', supervisorId: parent.id } });
    expect(receipt.note).toContain('finished'); expect(receipt.note).toContain(parent.id);
    if (state === 'stopped') expect(receipt.note).toContain('human resume');
    expect(receipt.note).not.toContain('no resend is needed');
  });

  it('persists a P1 send through dispatch and keeps its original priority on retries', async () => {
    const { db, service, register } = fixture();
    const sender = register(), target = register();
    const input = { action: 'send', assignmentId: sender.id, token: sender.token, messageId: randomUUID(),
      recipientId: target.id, text: 'Decision required', priority: 'P1', wakeReason: 'The critical assigned run is paused for this result; act now so it can resume before its waiting window ends.' };
    const receipt = await dispatchCoordination(service, input);
    expect(await dispatchCoordination(service, { ...input, priority: 'P3' })).toEqual(receipt);
    expect(JSON.parse(db.meta.get(`inbox-message:${input.messageId}`)!)).toMatchObject({ priority:'P1', wakeReason: 'The critical assigned run is paused for this result; act now so it can resume before its waiting window ends.' });
  });
  it.each(['codex', 'claude'])('reopens the same finished %s agent reference on its next human prompt', async provider => {
    const { root, checkout, db, service } = fixture();
    const ipc = await startCoordinationSocket(service, root); cleanups.push(() => ipc.close());
    const nativeSessionId = randomUUID(), sessionId = randomUUID();
    const registered = await runHelper(root, checkout, ['register'], { provider, nativeSessionId, pid: process.pid, cwd: checkout });
    const assignmentId = JSON.parse(registered.stdout).assignmentId;
    const now = new Date().toISOString();
    const conversation = { projectSlug: 'demo', provider, conversationRef: nativeSessionId };
    db.boundSessions.upsert({ ...conversation, provider: provider as 'codex' | 'claude', id: sessionId,
      status: 'bound', shouldRestore: true, startedAt: now, updatedAt: now });
    service.finish(assignmentId, 'The previous human task is complete.');
    expect(service.conversationReference(conversation).recipientId).toBe(assignmentId);
    expect(service.agentStatus(assignmentId).assignment?.status).toBe('finished');
    const result = await runHelper(root, checkout, ['hook', provider], {
      session_id: nativeSessionId, cwd: checkout, hook_event_name: 'UserPromptSubmit',
    });
    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain('Agent coordination unavailable');
    expect(service.conversationReference(conversation).recipientId).toBe(assignmentId);
    expect(service.agentStatus(assignmentId).assignment?.status).toBe('active');
    expect(service.agentStatus(assignmentId).assignment?.continuation).toBe('waiting_for_input');
    expect(db.sqlite.prepare('select count(*) as n from coordination_messages').get()).toEqual({ n: 0 });
  });

  it.each(['codex', 'claude'])('keeps finished %s work finished through registration, automatic input and Stop', async provider => {
    const { root, checkout, service, register } = fixture();
    const ipc = await startCoordinationSocket(service, root); cleanups.push(() => ipc.close());
    const nativeSessionId = randomUUID();
    const registered = await runHelper(root, checkout, ['register'], { provider, nativeSessionId, pid: process.pid, cwd: checkout });
    const id = JSON.parse(registered.stdout).assignmentId;
    service.finish(id, 'Completed original work');
    await runHelper(root, checkout, ['hook', provider], { session_id: nativeSessionId, cwd: checkout, hook_event_name: 'SessionStart' });
    expect(service.agentStatus(id).assignment?.status).toBe('finished');
    const sender = register();
    service.send(sender.id, { priority: 'P2', id: randomUUID(), recipientId: id, text: 'Late question' });
    const hook = await runHelper(root, checkout, ['hook', provider], { session_id: nativeSessionId, cwd: checkout,
      hook_event_name: 'UserPromptSubmit', prompt: PEER_WAKE_PROMPT });
    expect(hook.code).toBe(0);
    const context = JSON.parse(hook.stdout).hookSpecificOutput.additionalContext;
    expect(context).toContain('"status":"finished"');
    expect(context).toContain('"continuation":"waiting_for_input"');
    expect(context).toContain('"pendingMessageCount":1');
    const stop = await runHelper(root, checkout, ['hook', provider], { session_id: nativeSessionId, cwd: checkout, hook_event_name: 'Stop' });
    expect(stop.stdout).toBe('');
    expect(service.agentStatus(id).assignment?.status).toBe('finished');
    service.finish(id, 'Inbox answer is not another work completion');
    expect(service.snapshot().events.filter(event => event.assignmentId === id && event.kind === 'finished')).toHaveLength(1);
    await runHelper(root, checkout, ['hook', provider], { session_id: nativeSessionId, cwd: checkout,
      hook_event_name: 'UserPromptSubmit', prompt: PEER_WAKE_PROMPT + ' Now do this new human task.' });
    expect(service.agentStatus(id).assignment).toMatchObject({ status: 'active', continuation: 'waiting_for_input' });
  });

  it('returns a structured unknown destination error through the real helper', async () => {
    const { root, checkout, service } = fixture();
    const ipc = await startCoordinationSocket(service, root); cleanups.push(() => ipc.close());
    await runHelper(root, checkout, ['register'], { provider: 'codex', nativeSessionId: randomUUID(), pid: process.pid, cwd: checkout });
    const result = await runHelper(root, checkout, ['send'], { recipientId: randomUUID(), text: 'Unknown destination' });
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stderr.trim().split('\n').at(-1)!)).toEqual({ error: 'Unknown assignment.', code: 'unknown_assignment' });
    expect(service.snapshot().messages).toHaveLength(0);
  });

  it('supplies changed continuation state in hooks without needing status', async () => {
    const { root, checkout, service } = fixture();
    const ipc = await startCoordinationSocket(service, root); cleanups.push(() => ipc.close());
    const nativeSessionId = randomUUID();
    const result = await runHelper(root, checkout, ['register'], { provider: 'codex', nativeSessionId, pid: process.pid, cwd: checkout });
    const id = JSON.parse(result.stdout).assignmentId;
    const hook = () => runHelper(root, checkout, ['hook', 'codex'], { session_id: nativeSessionId, cwd: checkout, hook_event_name: 'PostToolUse' });
    await hook();
    service.update(id, { continuation: 'unattended', awaiting: 'Owner result' });
    const status = vi.spyOn(service, 'agentStatus');
    const changed = await hook();
    const payload = JSON.parse(changed.stdout).hookSpecificOutput.additionalContext;
    expect(payload).toContain('"continuation":"unattended"');
    expect(payload).toContain('"awaiting":"Owner result"');
    expect(payload).toContain('"pendingMessageCount":0');
    expect(status).not.toHaveBeenCalled();
    expect((await hook()).stdout).toBe('');
  });

  it('shares one hook deadline across calls and records an abandoned offer exactly once', async () => {
    const { root, checkout, service, register } = fixture();
    const ipc = await startCoordinationSocket(service, root); cleanups.push(() => ipc.close());
    const sender = register(), nativeSessionId = randomUUID();
    const registered = await runHelper(root, checkout, ['register'], { provider: 'codex', nativeSessionId, pid: process.pid, cwd: checkout });
    const recipientId = JSON.parse(registered.stdout).assignmentId;
    const messageId = randomUUID(); service.send(sender.id, { priority: 'P2', id: messageId, recipientId, text: 'PRIVATE_DELAYED_PEER' });
    const originalUpdate = service.update.bind(service), originalPoll = service.poll.bind(service);
    const update = vi.spyOn(service, 'update').mockImplementation(((id: string, input: Parameters<typeof service.update>[1]) =>
      new Promise((resolve) => setTimeout(() => resolve(originalUpdate(id, input)), 1800))) as never);
    const poll = vi.spyOn(service, 'poll').mockImplementation(((id: string, supply?: boolean) =>
      new Promise((resolve) => setTimeout(() => resolve(originalPoll(id, supply)), 1800))) as never);
    const started = performance.now();
    try {
      const result = await runHelper(root, checkout, ['hook', 'codex'], { session_id: nativeSessionId, cwd: checkout, hook_event_name: 'UserPromptSubmit' });
      expect(performance.now() - started).toBeLessThan(2900);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('Coordination server timed out');
      expect(result.stdout).toContain('status reports only their count');
      expect(result.stdout).not.toContain('PRIVATE_DELAYED_PEER');
      await new Promise((resolve) => setTimeout(resolve, 1600));
      const measurements = await readCoordinationTelemetry(root, Date.now() - 10_000, Date.now() + 1000);
      expect(measurements.summary).toMatchObject({ clientTimeouts: 1, hookFailures: 1, abandonedRequests: 1 });
      expect(measurements.offers.filter((r) => r.messageId === messageId)).toMatchObject([{ outcome: 'abandoned' }]);
    } finally { update.mockRestore(); poll.mockRestore(); }
  });
  it('reports working and idle delivery expectations without polling or acknowledging the message', async () => {
    const { checkout, db, service, register } = fixture();
    const sender = register(); const recipient = register('claude');
    const input = { priority:'P2' as const, id: randomUUID(), recipientId: recipient.id, text: 'Direct coordination question' };
    const beforeSeen = service.snapshot().assignments.find((a) => a.id === recipient.id)?.lastSeenAt;
    const working = await dispatchCoordination(service, { action: 'send', assignmentId: sender.id, token: sender.token,
      priority:'P2', messageId: input.id, recipientId: input.recipientId, text: input.text }) as ReturnType<CoordinationService['send']>;
    expect(working).toMatchObject({ id: input.id, queued: true, delivery: 'next_step', recipient: { status: 'working', provider: 'claude', resumableInConsole: false } });
    expect(working.note).toContain('not received');
    expect(service.snapshot().assignments.find((a) => a.id === recipient.id)?.lastSeenAt).toBe(beforeSeen);
    service.update(recipient.id, { status: 'waiting' });
    const idleSeen = service.snapshot().assignments.find((a) => a.id === recipient.id)?.lastSeenAt;
    expect(service.send(sender.id, input)).toMatchObject({ queued: true, delivery: 'next_turn', recipient: { status: 'idle' } });
    expect((db.sqlite.prepare('select supplied_at,acknowledged_at from coordination_messages where id=?').get(input.id))).toEqual({ supplied_at: null, acknowledged_at: null });
    expect(service.snapshot().assignments.find((a) => a.id === recipient.id)?.lastSeenAt).toBe(idleSeen);
    expect((db.sqlite.prepare('select count(*) as n from coordination_messages').get() as { n: number }).n).toBe(1);
    service.poll(recipient.id);
    expect(service.send(sender.id, input)).toMatchObject({ queued: true, delivery: 'offered' });
    service.acknowledge(recipient.id, [input.id]);
    expect(service.send(sender.id, input)).toMatchObject({ queued: false, delivery: 'acknowledged' });
    expect(() => service.send(sender.id, { ...input, text: 'Different content' })).toThrow('different content');
    service.finish(recipient.id, 'Done');
    expect(service.send(sender.id, { ...input, id: randomUUID() })).toMatchObject({ queued: true });
    expect(service.agentStatus(recipient.id).assignment?.status).toBe('finished');
  });

  it('derives idle and suspended availability from the exact Console binding without resuming it', () => {
    const { db, service, register } = fixture();
    const sender = register(); const recipient = register('claude');
    const sessionId = randomUUID(); const timestamp = new Date().toISOString();
    db.boundSessions.upsert({ id: sessionId, provider: 'claude', projectSlug: 'demo', conversationRef: recipient.nativeSessionId,
      status: 'bound', shouldRestore: true, startedAt: timestamp, updatedAt: timestamp, isWorking: false });
    const input = { priority:'P2' as const, id: randomUUID(), recipientId: recipient.id, text: 'Please check current overlap' };
    // Registration can still say active while the authoritative Console knows
    // this session has no working turn.
    expect(service.send(sender.id, input)).toMatchObject({ delivery: 'next_turn', recipient: { status: 'idle', resumableInConsole: true } });
    db.boundSessions.setPressureSuspendedAt(sessionId, timestamp);
    expect(service.send(sender.id, input)).toMatchObject({ delivery: 'on_resume', recipient: { status: 'stopped', resumableInConsole: true } });
    expect(db.boundSessions.getById(sessionId)?.pressureSuspendedAt).toBe(timestamp);
    expect(db.boundSessions.getById(sessionId)?.isWorking).toBe(false);
    expect(db.boundSessions.getById(sessionId)?.pid).toBeUndefined();
    db.boundSessions.setPressureSuspendedAt(sessionId, undefined);
    db.boundSessions.setManualSuspendedAt(sessionId, timestamp);
    expect(service.send(sender.id, input).recipient.status).toBe('stopped');
    expect(db.boundSessions.getById(sessionId)?.manualSuspendedAt).toBe(timestamp);
  });

  it('keeps a uniquely bound conversation reachable without its process, and treats released or ambiguous bindings as unavailable for resume', () => {
    const { db, service, register } = fixture();
    const sender = register(); const recipient = register();
    const timestamp = new Date().toISOString();
    const first = { id: randomUUID(), provider: 'codex' as const, projectSlug: 'one', conversationRef: recipient.nativeSessionId,
      status: 'bound' as const, shouldRestore: true, startedAt: timestamp, updatedAt: timestamp, isWorking: true };
    db.boundSessions.upsert(first);
    db.sqlite.prepare('update coordination_assignments set process_start=? where id=?').run('not-the-current-process', recipient.id);
    const input = { priority:'P2' as const, id: randomUUID(), recipientId: recipient.id, text: 'Queued for a stopped process' };
    // The conversation loads on demand, so its binding, not the pid of the hook that last ran, says whether it is reachable.
    expect(service.send(sender.id, input)).toMatchObject({ delivery: 'next_step', recipient: { status: 'working' } });
    db.boundSessions.upsert({ ...first, id: randomUUID(), projectSlug: 'two' });
    expect(service.send(sender.id, input).recipient.resumableInConsole).toBe(false);
    db.sqlite.prepare("update bound_sessions set status='ended',should_restore=0").run();
    expect(service.send(sender.id, input).recipient.resumableInConsole).toBe(false);
    expect(service.send(sender.id, input).note).toContain('No unique resumable');
    // Receipts must not silently repair registration or start a process.
    expect((db.sqlite.prepare('select process_start from coordination_assignments where id=?').get(recipient.id) as { process_start: string }).process_start).toBe('not-the-current-process');
  });

  it('registers outside the pilot and joins an explicitly announced pilot checkout', () => {
    const { root, checkout, service } = fixture();
    const result = service.register({ provider: 'codex', nativeSessionId: randomUUID(), token: randomUUID(), pid: process.pid, cwd: root });
    expect(result.enabled).toBe(true);
    service.update(result.assignmentId!, { checkout, summary: 'Cross-repo assignment' });
    expect(service.snapshot(checkout).assignments.map((a) => a.id)).toContain(result.assignmentId);
  });

  it('repairs a lost credential only for the original live process, preserving activity', () => {
    const { checkout, service, db, register } = fixture();
    const a = register();
    const token = randomUUID();
    expect(service.register({ provider: 'codex', nativeSessionId: a.nativeSessionId, token, pid: process.pid, cwd: checkout }).assignmentId).toBe(a.id);
    expect(() => service.authenticate(a.id, a.token)).toThrow('credential');
    service.authenticate(a.id, token);
    expect(service.snapshot(checkout).assignments[0]?.id).toBe(a.id);
    db.sqlite.prepare('update coordination_assignments set process_start=? where id=?').run('different-start', a.id);
    expect(() => service.register({ provider: 'codex', nativeSessionId: a.nativeSessionId, token: randomUUID(), pid: process.pid, cwd: checkout })).toThrow('original live provider process');
    service.authenticate(a.id, token);
  });

  it('keeps routine activity out of injected context while full history stays available', () => {
    const { checkout,service,register } = fixture();
    const sender=register(), recipient=register('claude');
    for(let i=0;i<30;i++) service.update(sender.id,{checkout,summary:`Progress ${i}`});
    const result=service.poll(recipient.id);
    expect(result).not.toHaveProperty('events');
    expect(result).not.toHaveProperty('activitySummary');
    expect(service.history(recipient.id,checkout).events[0]?.text).toBe('Progress 29');
  });

  it('pages full history on demand without consuming direct messages or changing delivery state', async () => {
    const { checkout, db, service, register } = fixture();
    const receiver = register(); const peer = register('claude');
    const original = 'Retained full detail: ' + 'x'.repeat(1200);
    for (let i = 0; i < 23; i++) service.update(peer.id, { checkout, summary: `${i}: ${original}` });
    const messageId = randomUUID(); service.send(peer.id, { priority: 'P2', id: messageId, recipientId: receiver.id, text: 'PRIVATE_INBOX_UNCONSUMED' });
    const beforeSeen = service.snapshot().assignments.find((assignment) => assignment.id === receiver.id)?.lastSeenAt;
    const gathered = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const page = await dispatchCoordination(service, { action: 'history', assignmentId: receiver.id, token: receiver.token, checkout, offset }) as ReturnType<CoordinationService['history']>;
      expect(page.events.length).toBeLessThanOrEqual(10);
      gathered.push(...page.events); offset = page.nextOffset;
    }
    expect(gathered.filter((event) => event.text.includes(original))).toHaveLength(23);
    expect(new Set(gathered.map((event) => event.seq)).size).toBe(gathered.length);
    expect((db.sqlite.prepare('select count(*) as n from coordination_events').get() as { n: number }).n).toBe(gathered.length);
    expect(service.snapshot().messages.find((message) => message.id === messageId)?.suppliedAt).toBeNull();
    expect(service.snapshot().assignments.find((assignment) => assignment.id === receiver.id)?.lastSeenAt).toBe(beforeSeen);
    await expect(dispatchCoordination(service, { action: 'history', assignmentId: receiver.id, token: peer.token, checkout })).rejects.toThrow('credential');
    await expect(dispatchCoordination(service, { action: 'history', assignmentId: receiver.id, token: receiver.token })).rejects.toThrow('checkout is required');
  });
  it('persists one credential before RPC and reuses it through concurrent registration and client loss', async () => {
    const { root, checkout, service, db } = fixture();
    const nativeSessionId = randomUUID();
    const input = { provider: 'codex', nativeSessionId, pid: process.pid, cwd: checkout };
    // The RPC cannot succeed yet. Its credential must already exist durably.
    expect((await runHelper(root, checkout, ['register'], input)).code).toBe(1);
    const statePath = path.join(root, 'coordination/clients', `${createHash('sha256').update(`codex:${nativeSessionId}`).digest('hex')}.json`);
    const seed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    expect(seed.token).toHaveLength(64);
    expect(seed.assignmentId).toBeUndefined();
    const ipc = await startCoordinationSocket(service, root); cleanups.push(() => ipc.close());
    const attempts = await Promise.all(Array.from({ length: 4 }, () => runHelper(root, checkout, ['register'], input)));
    for (const attempt of attempts) expect(attempt.code, attempt.stderr).toBe(0);
    const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    expect(saved.token).toBe(seed.token);
    expect(new Set(attempts.map((attempt) => JSON.parse(attempt.stdout).assignmentId)).size).toBe(1);
    const duplicate = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
    cleanups.push(() => { duplicate.kill(); });
    const rejected = await runHelper(root, checkout, ['register'], { ...input, pid: duplicate.pid });
    expect(rejected.code).toBe(1);
    expect(rejected.stderr).toContain('live coordination owner');
    expect(fs.existsSync(path.join(root, 'coordination/owners', `${duplicate.pid}-${processStart(duplicate.pid!)}.json`))).toBe(false);
    service.update(saved.assignmentId, { checkout, summary: 'Before client loss' });
    fs.unlinkSync(statePath);
    const repaired = await runHelper(root, checkout, ['register'], input);
    expect(repaired.code, repaired.stderr).toBe(0);
    expect(JSON.parse(repaired.stdout).assignmentId).toBe(saved.assignmentId);
    expect(service.snapshot(checkout).scopes.some((scope) => scope.summary === 'Before client loss')).toBe(true);
    expect((db.sqlite.prepare('select count(*) as n from coordination_assignments').get() as { n: number }).n).toBe(1);
  });

  it('recognizes worktrees as one repository but separate editing locations', () => {
    const { root, checkout, service, register } = fixture();
    const linked = path.join(root, 'linked');
    git(checkout, ['worktree', 'add', '--detach', linked]);
    const a = register(); const b = register('claude');
    service.update(b.id, { checkout: linked, summary: 'Detached worktree' });
    expect(checkoutIdentity(linked).repository).toBe(checkoutIdentity(checkout).repository);
    expect(service.snapshot(checkout).scopes.some((scope) => scope.checkout === checkout)).toBe(true);
    expect(service.snapshot(checkout).scopes.some((scope) => scope.checkout === linked)).toBe(true);
    expect(service.snapshot(checkout).assignments).toHaveLength(2);
    expect(service.history(a.id, checkout).events.some((e) => e.checkout === linked)).toBe(true);
  });

  it('keeps agent status small and pages through live peer scopes despite large history', async () => {
    const { checkout, service, register } = fixture();
    const self = register();
    for (let i = 0; i < 45; i++) {
      const old = register();
      service.update(old.id, { checkout, summary: `Historical work ${i}: ${'x'.repeat(1500)}` });
      service.finish(old.id, 'Complete');
    }
    const active = Array.from({ length: 14 }, (_, i) => {
      const peer = register(i % 2 ? 'codex' : 'claude');
      service.update(peer.id, { checkout, summary: `Current work ${i}: ${'y'.repeat(1500)}` });
      return peer.id;
    });
    const unscoped = service.register({ provider: 'codex', token: randomUUID(), nativeSessionId: randomUUID(), pid: process.pid, cwd: checkout }).assignmentId!;
    const initialView = service.agentStatus(unscoped);
    expect(initialView.unscoped).toBe(true);
    expect(initialView.totalPeerScopes).toBe(active.length + 1);
    expect(initialView.peers.length).toBeGreaterThan(0);
    const privateText = 'OTHER_AGENT_MESSAGE_MUST_NOT_APPEAR_IN_STATUS';
    service.send(active[0]!, { priority: 'P2', id: randomUUID(), recipientId: active[1]!, text: privateText });
    const seen = new Set<string>();
    let offset = 0;
    do {
      const page = await dispatchCoordination(service, { action: 'status', assignmentId: self.id, token: self.token, checkout, offset }) as ReturnType<CoordinationService['agentStatus']>;
      expect(JSON.stringify(page).length).toBeLessThan(3600);
      expect(JSON.stringify(page)).not.toContain(privateText);
      expect(page).not.toHaveProperty('events');
      expect(page.totalPeerScopes).toBe(active.length);
      for (const peer of page.peers) seen.add(peer.id);
      if (page.nextOffset === null) break;
      expect(page.nextOffset).toBeGreaterThan(offset);
      offset = page.nextOffset;
    } while (true);
    expect(seen).toEqual(new Set(active));
    expect(service.snapshot(checkout).assignments.length).toBe(60);
    expect(service.snapshot(checkout).messages[0]?.text).toBe(privateText);
  });

  it('confirms updates without returning history or turning lifecycle changes into peer events', async () => {
    const { checkout, db, service, register } = fixture();
    const self = register(); const peer = register('claude');
    const messageId = randomUUID();
    service.send(peer.id, { priority: 'P2', id: messageId, recipientId: self.id, text: 'Deliver on the next hook.' });
    const countEvents = () => (db.sqlite.prepare('select count(*) as n from coordination_events').get() as { n: number }).n;
    const before = countEvents();
    const result = await dispatchCoordination(service, { action: 'update', assignmentId: self.id, token: self.token, status: 'waiting' });
    expect(result).toMatchObject({ assignment: { id: self.id, status: 'waiting' } });
    expect(JSON.stringify(result).length).toBeLessThan(1000);
    expect(result).not.toHaveProperty('activity');
    expect(result).not.toHaveProperty('messages');
    expect(countEvents()).toBe(before);
    expect(() => service.acknowledge(self.id, [messageId])).toThrow('supplied');
    expect(service.poll(self.id).messages[0]?.id).toBe(messageId);
    expect(service.acknowledge(self.id, [messageId])).toEqual({ acknowledged: [messageId], expiredUnread: [] });
    service.update(self.id, { status: 'active' });
    expect(countEvents()).toBe(before);
    service.update(self.id, { checkout, summary: 'Editing coordination files' });
    expect(countEvents()).toBe(before + 1);
    expect(service.history(peer.id, checkout).events.some((event) => event.text === 'Editing coordination files')).toBe(true);
    db.sqlite.prepare('insert into coordination_events(assignment_id,checkout,kind,text,timestamp) values(?,?,?,?,?)')
      .run(peer.id, null, 'update', 'Status: active', new Date().toISOString());
    service.update(peer.id, { checkout, summary: 'Real peer update after old turn noise' });
    const delivered = service.history(self.id, checkout).events.map((event) => event.text);
    expect(delivered).toContain('Real peer update after old turn noise');
  });

  it('authenticates the sender, deduplicates messages and separates supply from acknowledgement', async () => {
    const { service, register } = fixture();
    const a = register(); const b = register('claude');
    const id = randomUUID();
    await expect(dispatchCoordination(service, { action: 'send', assignmentId: a.id, token: b.token, recipientId: b.id, messageId: id, text: 'test' })).rejects.toThrow('credential');
    service.send(a.id, { priority: 'P2', id, recipientId: b.id, text: 'Review the shared contract.' });
    service.send(a.id, { priority: 'P2', id, recipientId: b.id, text: 'Review the shared contract.' });
    expect(service.snapshot().messages).toHaveLength(1);
    expect(service.snapshot().messages[0]?.suppliedAt).toBeNull();
    expect(() => service.acknowledge(b.id, [id])).toThrow('supplied');
    expect(service.poll(b.id).messages[0]?.id).toBe(id);
    expect(service.poll(b.id).messages).toHaveLength(0);
    expect(service.snapshot().messages[0]?.acknowledgedAt).toBeNull();
    expect(() => service.acknowledge(a.id, [id])).toThrow('recipient');
    service.acknowledge(b.id, [id]);
    expect(service.snapshot().messages[0]?.acknowledgedAt).not.toBeNull();
  });

  it('keeps scoped history and pending messages across database restart', () => {
    const { root, checkout, service, register } = fixture();
    const a = register(); const b = register('claude');
    const messageId = randomUUID(); service.send(a.id, { priority: 'P2', id: messageId, recipientId: b.id, text: 'Pending across restart' });
    const reopened = new AppDatabase(path.join(root, 'state.sqlite'));
    cleanups.push(() => reopened.close());
    const recovered = new CoordinationService(reopened, service.settings);
    expect(recovered.poll(b.id).messages[0]?.id).toBe(messageId);
    expect(recovered.snapshot(checkout).assignments).toHaveLength(2);
  });

  it('keeps quiet-repository activity and pending messages visible after unrelated traffic', () => {
    const { root, checkout, db, service, register } = fixture();
    const a = register(); const b = register('claude');
    const pendingId = randomUUID();
    service.send(a.id, { priority: 'P2', id: pendingId, recipientId: b.id, text: 'Pending in quiet repo' });
    service.update(a.id, { checkout, summary: 'Quiet repo update' });
    const outside = path.join(root, 'outside'); fs.mkdirSync(outside); git(outside, ['init', '-q']);
    service.settings.pilotPaths.push(outside);
    const peer = service.register({ provider: 'codex', nativeSessionId: randomUUID(), token: randomUUID(), pid: process.pid, cwd: outside }).assignmentId!;
    service.update(peer, { checkout: outside, summary: 'Busy repo' });
    for (let i = 0; i < 201; i++) {
      const id = randomUUID();
      service.send(peer, { priority: 'P2', id, recipientId: peer, text: `Other repo message ${i}` });
      db.sqlite.prepare('update coordination_messages set acknowledged_at=? where id=?').run(new Date().toISOString(), id);
      db.sqlite.prepare('insert into coordination_events(assignment_id,checkout,kind,text,timestamp) values(?,?,?,?,?)')
        .run(peer, outside, 'update', `Other repo update ${i}`, new Date().toISOString());
    }
    const snapshot = service.snapshot(checkout);
    expect(snapshot.events.some((event) => event.text === 'Quiet repo update')).toBe(true);
    expect(snapshot.events.every((event) => event.assignmentId !== peer)).toBe(true);
    expect(snapshot.messages.map((message) => message.id)).toEqual([pendingId]);
    expect(snapshot.pendingMessageCount).toBe(1);
    expect(service.snapshot(outside).pendingMessageCount).toBe(0);
    expect(service.agentStatus(a.id, checkout).peers.every((item) => item.id !== peer)).toBe(true);
  });

  it('keeps the assignment and messaging visible when status names a checkout outside the pilot', () => {
    const { root, service, register } = fixture();
    const a = register(); const b = register('claude');
    service.send(b.id, { priority: 'P2', id: randomUUID(), recipientId: a.id, text: 'Hello from a peer' });
    const outside = path.join(root, 'outside-pilot'); fs.mkdirSync(outside); git(outside, ['init', '-q']);
    const view = service.agentStatus(a.id, outside);
    expect(view.enabled).toBe(true);
    expect(view.assignment?.id).toBe(a.id);
    expect(view.checkoutInPilot).toBe(false);
    expect(view.pendingMessageCount).toBe(1);
    expect(view.note).toMatch(/direct messages still work/);
    expect(() => service.send(a.id, { priority: 'P2', id: randomUUID(), recipientId: b.id, text: 'Reply from outside the pilot' })).not.toThrow();
    expect(service.agentStatus(b.id).pendingMessageCount).toBe(1);
  });

  it('skips a missing pilot path without hiding the pilot repositories listed after it', () => {
    const { root, checkout, service, register } = fixture();
    const a = register();
    service.settings.pilotPaths.unshift(path.join(root, 'deleted-repository'));
    expect(service.agentStatus(a.id, checkout).checkoutInPilot).toBeUndefined();
    expect(() => service.update(a.id, { checkout, summary: 'Still in the pilot' })).not.toThrow();
  });

  it('counts all pending messages independently of the bounded displayed history', () => {
    const { checkout, db, service, register } = fixture();
    const a = register(); const b = register('claude');
    const oldest = randomUUID(); service.send(a.id, { priority: 'P2', id: oldest, recipientId: b.id, text: 'Older pending message' });
    for (let i = 0; i < 60; i++) {
      const id = randomUUID(); service.send(a.id, { priority: 'P2', id, recipientId: b.id, text: `Acknowledged ${i}` });
      db.sqlite.prepare('update coordination_messages set acknowledged_at=? where id=?').run(new Date().toISOString(), id);
    }
    expect(service.snapshot(checkout).messages[0]?.id).toBe(oldest);
    for (let i = 0; i < 60; i++) service.send(a.id, { priority: 'P2', id: randomUUID(), recipientId: b.id, text: `Pending ${i}` });
    const snapshot = service.snapshot(checkout);
    expect(snapshot.messages).toHaveLength(50);
    expect(snapshot.messages.every((message) => message.acknowledgedAt === null)).toBe(true);
    expect(snapshot.pendingMessageCount).toBe(61);
    expect(service.snapshot().pendingMessageCount).toBe(61);
  });

  it('serves peer data behind browser auth without touching session input', async () => {
    const { service } = fixture();
    const app = fastify(); cleanups.push(() => app.close());
    await registerCoordinationRoutes(app, { ensureAuthenticated: async (_request: unknown, reply: { code: (n: number) => { send: (v: unknown) => void } }) => { reply.code(401).send({ error: 'Authentication required.' }); throw new Error('Unauthenticated'); } } as never, service);
    expect((await app.inject('/api/assignment-activity')).statusCode).toBe(401);
  });

  it('retires the old browser endpoint instead of serving its clients an incompatible payload', async () => {
    const { service, register } = fixture();
    register();
    const app = fastify(); cleanups.push(() => app.close());
    await registerCoordinationRoutes(app, { ensureAuthenticated: async () => {} } as never, service);
    const current = await app.inject('/api/assignment-activity');
    expect(current.statusCode).toBe(200);
    expect(current.json()).toMatchObject({ enabled: true, pendingMessageCount: 0 });
    expect(current.json()).not.toHaveProperty('claims');
    const previous = await app.inject('/api/coordination');
    expect(previous.statusCode).toBe(404);
    expect(previous.json()).not.toHaveProperty('assignments');
  });

  it('delivers peer context through both provider hook formats over the private socket', async () => {
    const { root, checkout, service, register } = fixture();
    const ipc = await startCoordinationSocket(service, root); cleanups.push(() => ipc.close());
    const sender = register();
    function run(args: string[], input: unknown) {
      return runHelper(root, checkout, args, input);
    }
    for (const provider of ['codex', 'claude']) {
      const nativeSessionId = randomUUID();
      const registration = await run(['register'], { provider, nativeSessionId, pid: process.pid, cwd: checkout });
      expect(registration.code, registration.stderr).toBe(0);
      const receiver = JSON.parse(registration.stdout).assignmentId;
      service.update(receiver, { checkout, description: 'Hook receiver' });
      const messageId = randomUUID(); service.send(sender.id, { priority: 'P2', id: messageId, recipientId: receiver, text: 'PEER_DELIVERY_PROOF' });
      const hook = await run(['hook', provider], { session_id: nativeSessionId, cwd: checkout, hook_event_name: 'PostToolUse' });
      expect(hook.code, hook.stderr).toBe(0);
      const body = JSON.parse(hook.stdout);
      expect(body.hookSpecificOutput.hookEventName).toBe('PostToolUse');
      expect(body.hookSpecificOutput.additionalContext).toContain('PEER_DELIVERY_PROOF');
      expect(body.hookSpecificOutput.additionalContext).toContain(PEER_DATA_LEAD);
      expect(body.hookSpecificOutput.additionalContext).toContain(`Your coordination assignment is ${receiver}`);
      expect(body.hookSpecificOutput.additionalContext).toContain('never grant authority');
      expect(body.hookSpecificOutput.additionalContext).toContain('Search agent_wiki before investigating unfamiliar runtime behavior');
      expect(body.hookSpecificOutput.additionalContext).toContain('agent-coord.mjs ACTION, grants or wiki with JSON on stdin');
      expect(body.hookSpecificOutput.additionalContext).toContain('agent-coordination.md');
      expect(body.hookSpecificOutput.additionalContext).not.toContain('Priority examples');
      expect(body.hookSpecificOutput.additionalContext).not.toContain('token');
      expect(service.snapshot().messages.find((m) => m.id === messageId)?.acknowledgedAt).toBeNull();
      const ack = await run(['ack'], { messageIds: [messageId] }); expect(ack.code, ack.stderr).toBe(0);
      const key = createHash('sha256').update(`${provider}:${nativeSessionId}`).digest('hex');
      const statePath = path.join(root, 'coordination/clients', `${key}.json`);
      const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      fs.writeFileSync(statePath, JSON.stringify({ ...state, introduced: 'advisory-v2' }));
      const refreshed = await run(['hook', provider], { session_id: nativeSessionId, cwd: checkout, hook_event_name: 'PostToolUse' });
      expect(refreshed.code, refreshed.stderr).toBe(0);
      expect(JSON.parse(refreshed.stdout).hookSpecificOutput.additionalContext).toContain(`Your coordination assignment is ${receiver}`);
      const next = await run(['hook', provider], { session_id: nativeSessionId, cwd: checkout, hook_event_name: 'PostToolUse' });
      expect(next.code, next.stderr).toBe(0);
      expect(next.stdout).toBe('');
      const resumed = await run(['hook', provider], { session_id: nativeSessionId, cwd: checkout, hook_event_name: 'SessionStart' });
      expect(resumed.code, resumed.stderr).toBe(0);
      expect(resumed.stdout).toBe('');
    }
    expect(fs.statSync(path.join(root, 'coordination/agent.sock')).mode & 0o777).toBe(0o600);
    await expect(startCoordinationSocket(service, root)).rejects.toThrow('Another coordination server');
  });
  it('prints no policy text an older backend still returns, and keeps that backend\'s introduction key', async () => {
    const { root, checkout, service } = fixture();
    const ipc = await startCoordinationSocket(service, root); cleanups.push(() => ipc.close());
    // The live backend keeps returning its long policy text until it is rebuilt; the helper changes at merge.
    const legacyPolicy = 'LEGACY_CONTINUATION_POLICY_TEXT', legacyGrants = 'LEGACY_GRANT_POLICY_TEXT';
    const poll = service.poll.bind(service);
    vi.spyOn(service, 'poll').mockImplementation(((id: string, supply?: boolean) =>
      ({ ...poll(id, supply), continuationPolicy: legacyPolicy, grantPolicy: legacyGrants })) as never);
    const nativeSessionId = randomUUID();
    const registered = await runHelper(root, checkout, ['register'], { provider: 'claude', nativeSessionId, pid: process.pid, cwd: checkout });
    const id = JSON.parse(registered.stdout).assignmentId;
    const hook = (event: string) => runHelper(root, checkout, ['hook', 'claude'], { session_id: nativeSessionId, cwd: checkout, hook_event_name: event });
    const started = await hook('SessionStart');
    expect(started.code, started.stderr).toBe(0);
    const context = JSON.parse(started.stdout).hookSpecificOutput.additionalContext;
    expect(context).toContain(`Your coordination assignment is ${id}`);
    expect(context).not.toContain(legacyPolicy);
    expect(context).not.toContain(legacyGrants);
    // Sessions the previous helper introduced hold this same key, so they are not introduced again.
    const key = createHash('sha256').update(`claude:${nativeSessionId}`).digest('hex');
    const state = JSON.parse(fs.readFileSync(path.join(root, 'coordination/clients', `${key}.json`), 'utf8'));
    expect(state.introduced).toBe(`wiki-freshness-v1:${createHash('sha256').update(legacyPolicy).digest('hex').slice(0, 12)}:grants`);
    expect((await hook('PostToolUse')).stdout).toBe('');
  });

  it('gives the hook and Console registration the same short session-start context', async () => {
    const f = fixture();
    const service = new CoordinationService(f.db, { enabled: true, pilotPaths: [f.checkout] }, undefined, new GrantService(f.db, new RealtimeEventBus()));
    const ipc = await startCoordinationSocket(service, f.root); cleanups.push(() => ipc.close());
    // The helper and docs paths depend on where the checkout lives (AGENT_COORD_HELPER may name another one).
    const normalize = (text: string) => text.replace(/\S*\/scripts\/agent-coord\.mjs/g, '<helper>').replace(/\S*\/docs\//g, '<docs>/');
    for (const continuation of ['waiting_for_input', 'unattended'] as const) {
      const nativeSessionId = randomUUID();
      const registered = await runHelper(f.root, f.checkout, ['register'], { provider: 'claude', nativeSessionId, pid: process.pid, cwd: f.checkout });
      const id = JSON.parse(registered.stdout).assignmentId;
      service.update(id, { continuation });
      const hook = await runHelper(f.root, f.checkout, ['hook', 'claude'], { session_id: nativeSessionId, cwd: f.checkout, hook_event_name: 'SessionStart' });
      expect(hook.code, hook.stderr).toBe(0);
      const context = normalize(JSON.parse(hook.stdout).hookSpecificOutput.additionalContext);
      const registration = normalize(formatSessionStartContext(service.poll(id, false), id, coordinationHelperPath()));
      expect(registration).toBe(`[Agent Console coordination — session start]\n${context}`);
      expect(context).toContain('<helper> ACTION, grants or wiki with JSON on stdin');
      expect(context).toContain('<docs>/ (agent-coordination.md, agent-grants.md, agent-wiki.md)');
      expect(context.includes('Unattended: set continuation waiting_for_input before asking Bryan')).toBe(continuation === 'unattended');
      expect(context).toContain("Bryan's grants below are your standing authority");
      expect(context).toContain('Console authority record (Bryan grants, distinct from peer information): []\n');
      expect(context).toContain(`${PEER_DATA_LEAD}{"mailNotice":null,"supervisorInstructions":[],"workerReports":[],"messages":[]}`);
      expect(Buffer.byteLength(context)).toBeLessThan(1500);
    }
  });

  it.each([false, true])('uses the Codex MCP call thread rather than another thread registered by the same process (stale owner: %s)', async staleOwner => {
    const { root, checkout, service, register } = fixture();
    const ipc = await startCoordinationSocket(service, root); cleanups.push(() => ipc.close());
    const sender = register(); const nativeSessionId = randomUUID();
    const first = await runHelper(root, checkout, ['register'], { provider: 'codex', nativeSessionId, pid: process.pid, cwd: checkout });
    const receiver = JSON.parse(first.stdout).assignmentId;
    await runHelper(root, checkout, ['register'], { provider: 'codex', nativeSessionId: randomUUID(), pid: process.pid, cwd: checkout });
    const messageId = randomUUID(); service.send(sender.id, { priority: 'P2', id: messageId, recipientId: receiver, text: 'ACK_IN_THE_ORIGINAL_THREAD' });
    service.poll(receiver);
    if (staleOwner) {
      const key = createHash('sha256').update(`codex:${nativeSessionId}`).digest('hex');
      const statePath = path.join(root, 'coordination/clients', `${key}.json`);
      const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      fs.writeFileSync(statePath, JSON.stringify({ ...state, ownerStart: 'stale' }));
    }
    const result = await runHelper(root, checkout, ['mcp'], { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name: 'agent_coordination', _meta: { threadId: nativeSessionId }, arguments: { action: 'ack', messageIds: [messageId] },
    } });
    const reply = JSON.parse(result.stdout).result;
    expect(reply.isError).toBe(staleOwner);
    expect(service.snapshot().messages.find(m => m.id === messageId)?.acknowledgedAt !== null).toBe(!staleOwner);
    if (staleOwner) expect(reply.content[0].text).toContain('owner');
  });

  it('serializes overlapping hooks so each provider receives activity and messages only once', async () => {
    const { root, checkout, service, register } = fixture();
    const ipc = await startCoordinationSocket(service, root); cleanups.push(() => ipc.close());
    const sender = register();
    for (const provider of ['codex', 'claude']) {
      const nativeSessionId = randomUUID();
      const registration = await runHelper(root, checkout, ['register'], { provider, nativeSessionId, pid: process.pid, cwd: checkout });
      const receiver = JSON.parse(registration.stdout).assignmentId;
      service.update(receiver, { checkout, description: 'Concurrent receiver' });
      const input = { session_id: nativeSessionId, cwd: checkout, hook_event_name: 'PostToolUse' };
      await runHelper(root, checkout, ['hook', provider], input);
      service.update(sender.id, { checkout, summary: 'CONCURRENT_ACTIVITY_ONCE' });
      const messageId = randomUUID(); service.send(sender.id, { priority: 'P2', id: messageId, recipientId: receiver, text: 'CONCURRENT_MESSAGE_ONCE' });
      const originalPoll = service.poll.bind(service);
      const delayed = vi.spyOn(service, 'poll').mockImplementation(((id: string, supply?: boolean) =>
        new Promise((resolve) => setTimeout(() => resolve(originalPoll(id, supply)), 120))) as never);
      let results;
      try {
        results = await Promise.all(Array.from({ length: 4 }, () => runHelper(root, checkout, ['hook', provider], input)));
      } finally { delayed.mockRestore(); }
      for (const result of results) expect(result.code, result.stderr).toBe(0);
      expect(results.filter((result) => result.stdout.includes('CONCURRENT_ACTIVITY_ONCE'))).toHaveLength(0);
      expect(results.filter((result) => result.stdout.includes('CONCURRENT_MESSAGE_ONCE'))).toHaveLength(1);
      expect(results.filter((result) => result.stdout === '')).toHaveLength(3);
      const key = createHash('sha256').update(`${provider}:${nativeSessionId}`).digest('hex');
      const statePath = path.join(root, 'coordination/clients', `${key}.json`);
      expect(JSON.parse(fs.readFileSync(statePath, 'utf8')).assignmentState).toBeTruthy();
      expect(fs.statSync(`${statePath}.lock`).mode & 0o777).toBe(0o600);
      service.acknowledge(receiver, [messageId]);
    }
  });

  it.each(['Stop', 'SessionEnd'] as const)('lets %s record lifecycle while another hook is delivering without taking its cursor lock', async event => {
    const { root, checkout, service, register } = fixture();
    const ipc = await startCoordinationSocket(service, root); cleanups.push(() => ipc.close());
    const nativeSessionId = randomUUID(); const sender = register();
    const registered = await runHelper(root, checkout, ['register'], { provider: 'claude', nativeSessionId, pid: process.pid, cwd: checkout });
    const receiver = JSON.parse(registered.stdout).assignmentId;
    const original = service.poll.bind(service); let entered!: () => void;
    const polling = new Promise<void>(resolve => { entered = resolve; });
    const delayed = vi.spyOn(service, 'poll').mockImplementation(((id: string, supply?: boolean) => {
      entered(); return new Promise(resolve => setTimeout(() => resolve(original(id, supply)), 1800));
    }) as never);
    const messageId = randomUUID(); service.send(sender.id, { priority: 'P2', id: messageId, recipientId: receiver, text: 'DELIVER_DURING_STOP' });
    try {
      const delivery = runHelper(root, checkout, ['hook', 'claude'], { session_id: nativeSessionId, cwd: checkout, hook_event_name: 'PostToolUse' });
      await polling;
      const stop = await runHelper(root, checkout, ['hook', 'claude'], { session_id: nativeSessionId, cwd: checkout, hook_event_name: event });
      expect(stop.stdout).toBe(''); expect(stop.code).toBe(0);
      expect(service.agentStatus(receiver).assignment?.status).toBe(event === 'Stop' ? 'waiting' : 'disconnected');
      const delivered = await delivery; expect(delivered.stdout).toContain('DELIVER_DURING_STOP');
      expect(service.agentStatus(receiver).assignment?.status).toBe(event === 'Stop' ? 'waiting' : 'disconnected');
      expect(service.agentStatus(receiver).pendingMessageCount).toBe(1);
    } finally { delayed.mockRestore(); }
  });

  it('coalesces a contended duplicate poll without an outage notice, duplicate delivery or acknowledgement', async () => {
    const { root, checkout, service, register } = fixture();
    const ipc = await startCoordinationSocket(service, root); cleanups.push(() => ipc.close());
    const nativeSessionId = randomUUID(); const sender = register();
    const registered = await runHelper(root, checkout, ['register'], { provider: 'codex', nativeSessionId, pid: process.pid, cwd: checkout });
    const receiver = JSON.parse(registered.stdout).assignmentId;
    const original = service.poll.bind(service); let entered!: () => void;
    const polling = new Promise<void>(resolve => { entered = resolve; });
    const delayed = vi.spyOn(service, 'poll').mockImplementation(((id: string, supply?: boolean) => {
      entered(); return new Promise(resolve => setTimeout(() => resolve(original(id, supply)), 1800));
    }) as never);
    const messageId = randomUUID(); service.send(sender.id, { priority: 'P2', id: messageId, recipientId: receiver, text: 'SINGLE_CONTENDED_DELIVERY' });
    try {
      const delivery = runHelper(root, checkout, ['hook', 'codex'], { session_id: nativeSessionId, cwd: checkout, hook_event_name: 'PostToolUse' });
      await polling;
      const duplicate = await runHelper(root, checkout, ['hook', 'codex'], { session_id: nativeSessionId, cwd: checkout, hook_event_name: 'PostToolUse' });
      expect(duplicate.stdout).toBe(''); expect(duplicate.code).toBe(0);
      const delivered = await delivery; expect(delivered.stdout).toContain('SINGLE_CONTENDED_DELIVERY');
      expect(service.agentStatus(receiver).pendingMessageCount).toBe(1);
      const telemetry = fs.readFileSync(path.join(root, 'coordination/telemetry', new Date().toISOString().slice(0, 10) + '.jsonl'), 'utf8');
      expect(telemetry).toContain('"outcome":"deferred","error":"delivery_busy"');
    } finally { delayed.mockRestore(); }
  });

  it('releases the session delivery lock after a hook process crashes', async () => {
    const { root, checkout, service, register } = fixture();
    const ipc = await startCoordinationSocket(service, root); cleanups.push(() => ipc.close());
    const sender = register(); const nativeSessionId = randomUUID();
    const registered = await runHelper(root, checkout, ['register'], { provider: 'codex', nativeSessionId, pid: process.pid, cwd: checkout });
    const receiver = JSON.parse(registered.stdout).assignmentId;
    service.update(receiver, { checkout });
    const key = createHash('sha256').update(`codex:${nativeSessionId}`).digest('hex');
    const lockPath = path.join(root, 'coordination/clients', `${key}.json.lock`);
    const holder = spawn(process.execPath, ['--input-type=module', '-e', `
      import fs from 'node:fs'; import { execFileSync } from 'node:child_process';
      const fd = fs.openSync(process.argv[1], 'a', 0o600);
      execFileSync('flock', ['--exclusive', '3'], { stdio: ['ignore', 'ignore', 'pipe', fd] });
      process.stdout.write('locked'); setInterval(() => {}, 1000);
    `, lockPath], { stdio: ['ignore', 'pipe', 'pipe'] });
    cleanups.push(() => { holder.kill(); });
    await new Promise<void>((resolve, reject) => { holder.stdout.once('data', () => resolve()); holder.once('error', reject); });
    const exited = new Promise<void>((resolve) => holder.once('close', () => resolve()));
    holder.kill('SIGKILL'); await exited;
    const messageId = randomUUID(); service.send(sender.id, { priority: 'P2', id: messageId, recipientId: receiver, text: 'DELIVERY_AFTER_CRASH' });
    const result = await runHelper(root, checkout, ['hook', 'codex'], { session_id: nativeSessionId, cwd: checkout, hook_event_name: 'PostToolUse' });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('DELIVERY_AFTER_CRASH');
    service.acknowledge(receiver, [messageId]);
  });

  it('keeps ordinary edits and Git independent of every coordinator failure', () => {
    const { root, checkout } = fixture();
    const helper = path.resolve('..', '..', 'scripts', 'agent-coord.mjs');
    const config = path.join(root, 'broken-config.json');
    const file = path.join(checkout, 'src/a.txt');
    for (const contents of ['{broken', JSON.stringify({ runtimeDir: root, coordination: { enabled: true, pilotPaths: [checkout] } })]) {
      fs.writeFileSync(config, contents);
      for (const provider of ['claude', 'codex']) {
        for (const tool of [
          { tool_name: 'Edit', tool_input: { file_path: file } },
          { tool_name: 'apply_patch', tool_input: `*** Begin Patch\n*** Update File: ${file}\n*** End Patch` },
          { tool_name: 'exec_command', tool_input: { workdir: checkout, cmd: 'git add -- src/a.txt' } },
          { tool_name: 'Bash', tool_input: { command: `git -C '${checkout}' commit -m change` } },
        ]) {
          const result = spawnSync(process.execPath, [helper, 'hook', provider], {
            input: JSON.stringify({ session_id: randomUUID(), cwd: checkout, hook_event_name: 'PreToolUse', ...tool }),
            encoding: 'utf8', timeout: 1500,
            env: { ...process.env, AGENT_CONSOLE_CONFIG: config, AGENT_COORD_RUNTIME: root },
          });
          expect(result.status, result.stderr).toBe(0);
          expect(result.stdout).toBe('');
        }
      }
    }
    fs.writeFileSync(file, 'unfinished work\n');
    git(checkout, ['add', '--', 'src/a.txt']);
    git(checkout, ['commit', '-qm', 'Ordinary Git still works']);
    expect(git(checkout, ['show', 'HEAD:src/a.txt'])).toBe('unfinished work');
  });

  it('closes dirty or disconnected assignments without changing files or Git', () => {
    const { checkout, service, register } = fixture();
    const a = register(); const b = register('claude');
    fs.writeFileSync(path.join(checkout, 'src/a.txt'), 'unfinished original assignment\n');
    fs.writeFileSync(path.join(checkout, 'b.txt'), 'unrelated work\n');
    const before = git(checkout, ['diff', '--binary', 'HEAD']);
    service.disconnect(a.id);
    expect(service.finish(a.id, 'Draft remains in src/a.txt')).toEqual({ finished: true });
    service.update(b.id, { checkout, summary: 'Inspect unfinished work before continuing' });
    expect(git(checkout, ['diff', '--binary', 'HEAD'])).toBe(before);
    expect(service.snapshot(checkout).events.some((e) => e.text === 'Draft remains in src/a.txt')).toBe(true);
    expect(service.snapshot(checkout)).not.toHaveProperty('claims');
  });

  it('closes week-old disconnected assignments whose chat is closed, quietly and in batches', () => {
    const f = fixture();
    const service = new CoordinationService(f.db, { enabled: true, pilotPaths: [f.checkout] }, undefined, new GrantService(f.db, new RealtimeEventBus()));
    const lead = f.register(), worker = f.register(), openChat = f.register(), linked = f.register(), recent = f.register(), live = f.register(), extra = f.register();
    service.update(worker.id, { supervisorId: lead.id, task: { deliverable: 'Draft', doneWhen: 'Reviewed', evidencePath: 'notes.md', state: 'working' } });
    for (const a of [lead, worker, openChat, linked, recent, extra]) service.disconnect(a.id);
    const now = Date.now(), old = new Date(now - STALE_ASSIGNMENT_MS - 60_000).toISOString();
    for (const a of [lead, worker, openChat, linked, live, extra]) {
      f.db.sqlite.prepare('update coordination_assignments set last_seen_at=? where id=?').run(old, a.id);
      f.db.sqlite.prepare('update coordination_events set timestamp=? where assignment_id=?').run(old, a.id);
    }
    // `recent` registered long ago but disconnected today: its latest activity keeps it.
    f.db.sqlite.prepare('update coordination_assignments set last_seen_at=? where id=?').run(old, recent.id);
    f.db.sqlite.prepare(`insert into bound_sessions (id, project_slug, provider, conversation_ref, tmux_session_name, title, status, should_restore, started_at, updated_at)
      values (?, 'p', 'codex', ?, '', 'Open chat', 'bound', 1, ?, ?)`).run('open-session', openChat.nativeSessionId, old, old);
    f.db.meta.set(`console-session:${linked.id}`, 'open-session');
    const definition = { grantee: { kind: 'project', id: 'p' }, actions: ['launch_session'], scope: 'Test', projectSlugs: ['p'],
      limits: {}, expiry: { kind: 'assignment_finished', assignmentId: lead.id } };
    f.db.sqlite.prepare('insert into agent_grants values(?,?,?,?,?,?,?,null)').run('lead-grant', lead.id, 'active', JSON.stringify(definition), '{}', 'Test', old);
    const inboxBefore = f.db.sqlite.prepare('select count(*) n from coordination_messages where recipient_id=?').get(lead.id);

    expect(service.retireStaleAssignments(now, 2)).toBe(2);
    expect(service.retireStaleAssignments(now, 2)).toBe(1);
    expect(service.retireStaleAssignments(now, 2)).toBe(0);

    const status = (id: string) => (f.db.sqlite.prepare('select status from coordination_assignments where id=?').get(id) as { status: string }).status;
    expect([lead, worker, extra].map((a) => status(a.id))).toEqual(['finished', 'finished', 'finished']);
    expect(status(openChat.id)).toBe('disconnected');
    expect(status(linked.id)).toBe('disconnected');
    expect(status(recent.id)).toBe('disconnected');
    expect(status(live.id)).toBe('active');
    expect((f.db.sqlite.prepare('select status from agent_grants where id=?').get('lead-grant') as { status: string }).status).toBe('expired');
    // Not completion: the supervisor gets no mail and the worker keeps its task state.
    expect(f.db.sqlite.prepare('select count(*) n from coordination_messages where recipient_id=?').get(lead.id)).toEqual(inboxBefore);
    expect(service.agentStatus(worker.id).assignment?.task?.state).toBe('working');
    expect(service.agentStatus(worker.id).assignment?.continuation).toBe('waiting_for_input');
    const last = f.db.sqlite.prepare('select kind, text from coordination_events where assignment_id=? order by seq desc limit 1').get(worker.id);
    expect(last).toEqual({ kind: 'finished', text: STALE_ASSIGNMENT_NOTE });
  });

  it('serves every wiki action through the real MCP helper for both providers without coordination-only arguments', async () => {
    const { root, checkout, service } = fixture();
    const wiki = new WikiService(path.join(root, 'wiki', 'agent-wiki.sqlite'));
    cleanups.push(() => wiki.close());
    const socket = await startCoordinationSocket(service, root, wiki);
    cleanups.push(() => socket.close());
    for (const provider of ['codex', 'claude']) {
      const registration = await runHelper(root, checkout, ['register'], {
        provider, nativeSessionId: randomUUID(), pid: process.pid, cwd: checkout,
      });
      expect(registration.code, registration.stderr).toBe(0);
      const title = `MCP ${provider}`;
      const calls = [
        { action: 'write', checkout, title, body: `Lasting knowledge from ${provider}`, baseRevision: null },
        { action: 'list', checkout },
        { action: 'search', checkout, query: title },
        { action: 'search', checkout, query: `${title} absent unavailable` },
        { action: 'read', checkout, title },
        { action: 'history', checkout, title },
      ];
      for (const args of calls) {
        const reply = await runHelper(root, checkout, ['mcp'], {
          jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'agent_wiki', arguments: args },
        });
        expect(reply.code, reply.stderr).toBe(0);
        const result = JSON.parse(reply.stdout).result;
        expect(result.isError, result.content[0].text).toBe(false);
        const content = JSON.parse(result.content[0].text);
        if (args.action === 'read') expect(content.page.body).toBe(`Lasting knowledge from ${provider}`);
        if (args.action === 'search') {
          expect(content.results[0].title).toBe(title);
          expect(content.results[0].matchedTerms).toEqual(['mcp', provider]);
        }
        if (args.action === 'history') expect(content.revisions).toHaveLength(1);
      }
    }
  });

  it('reads full activity through CLI and MCP history for both providers', async () => {
    const { root, checkout, service, register } = fixture();
    const peer = register();
    service.update(peer.id, { checkout, summary: 'Full historical detail: ' + 'x'.repeat(1000) });
    const ipc = await startCoordinationSocket(service, root); cleanups.push(() => ipc.close());
    for (const provider of ['codex', 'claude']) {
      const registration = await runHelper(root, checkout, ['register'], { provider, nativeSessionId: randomUUID(), pid: process.pid, cwd: checkout });
      expect(registration.code, registration.stderr).toBe(0);
      const cli = await runHelper(root, checkout, ['history'], { checkout, offset: 0 });
      expect(cli.code, cli.stderr).toBe(0);
      expect(JSON.parse(cli.stdout).events.some((event: { text: string }) => event.text === 'Full historical detail: ' + 'x'.repeat(1000))).toBe(true);
      const mcp = await runHelper(root, checkout, ['mcp'], { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name: 'agent_coordination', arguments: { action: 'history', checkout, offset: 0 },
      } });
      expect(mcp.code, mcp.stderr).toBe(0);
      expect(JSON.parse(mcp.stdout).result.isError).toBe(false);
      expect(JSON.parse(JSON.parse(mcp.stdout).result.content[0].text)).toEqual(JSON.parse(cli.stdout));
    }
  });

  it('hands off an assignment through the real CLI and returns the same result on MCP retry', async () => {
    const f = fixture(), successor = f.register();
    const service = new CoordinationService(f.db, {enabled:true,pilotPaths:[f.checkout]}, undefined, new GrantService(f.db,new RealtimeEventBus()));
    const ipc = await startCoordinationSocket(service, f.root); cleanups.push(() => ipc.close());
    const registration = await runHelper(f.root,f.checkout,['register'],{provider:'codex',nativeSessionId:randomUUID(),pid:process.pid,cwd:f.checkout});
    expect(registration.code,registration.stderr).toBe(0);
    const input = {successorId:successor.id,summary:'Continue the approved work'};
    const cli = await runHelper(f.root,f.checkout,['handoff'],input);
    expect(cli.code,cli.stderr).toBe(0); expect(JSON.parse(cli.stdout)).toMatchObject({handedOff:true,successorId:successor.id,grantIds:[]});
    const retry = await runHelper(f.root,f.checkout,['mcp'],{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'agent_coordination',arguments:{action:'handoff',...input}}});
    expect(retry.code,retry.stderr).toBe(0);
    const result = JSON.parse(retry.stdout).result; expect(result.isError).toBe(false);
    expect(JSON.parse(result.content[0].text)).toMatchObject({handedOff:true,successorId:successor.id});
    expect(service.poll(successor.id).messages).toHaveLength(1);
  });

  it('manages own reminders and checker heartbeats through the CLI and MCP for the calling thread', async () => {
    const { root, checkout, db, service, register } = fixture();
    const other = register();
    const ipc = await startCoordinationSocket(service, root); cleanups.push(() => ipc.close());
    const nativeSessionId = randomUUID(), sessionId = randomUUID();
    const registration = await runHelper(root, checkout, ['register'], { provider: 'codex', nativeSessionId, pid: process.pid, cwd: checkout });
    expect(registration.code, registration.stderr).toBe(0);
    const assignmentId = JSON.parse(registration.stdout).assignmentId;
    service.update(assignmentId, { continuation: 'unattended' });
    const now = new Date().toISOString();
    db.boundSessions.upsert({ id: sessionId, projectSlug: 'demo', provider: 'codex', conversationRef: nativeSessionId,
      status: 'bound', shouldRestore: true, startedAt: now, updatedAt: now });
    const schedule = { intervalSeconds: 1800, objective: 'Verify the assignment is complete.',
      endsAt: new Date(Date.now() + 3600_000).toISOString() };

    const cli = await runHelper(root, checkout, ['self_wake'], { schedule });
    expect(cli.code, cli.stderr).toBe(0);
    expect(JSON.parse(cli.stdout)).toMatchObject({ schedule: { ...schedule, sessionId } });
    await expect(dispatchCoordination(service, { action: 'self_wake', assignmentId: other.id, token: other.token }))
      .resolves.toEqual({ schedule: null });
    await expect(dispatchCoordination(service, { action: 'self_wake', assignmentId: other.id, token: other.token, recipientId: assignmentId }))
      .rejects.toThrow('scoped to the calling assignment');
    await expect(dispatchCoordination(service, { action: 'self_wake', assignmentId, token: other.token, schedule: null }))
      .rejects.toThrow('Invalid coordination credential');
    await expect(dispatchCoordination(service, { action: 'self_wake', assignmentId: other.id, token: other.token, schedule }))
      .rejects.toThrow('unique, restorable Console conversation');

    const mcp = async (input: object) => {
      const reply = await runHelper(root, checkout, ['mcp'], { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name: 'agent_coordination', arguments: { action: 'self_wake', ...input }, _meta: { threadId: nativeSessionId },
      } });
      expect(reply.code, reply.stderr).toBe(0);
      const result = JSON.parse(reply.stdout).result;
      expect(result.isError).toBe(false);
      return JSON.parse(result.content[0].text);
    };
    expect(await mcp({})).toEqual(JSON.parse(cli.stdout));
    expect(await mcp({ schedule: null })).toEqual({ schedule: null });
    expect(service.selfWake(assignmentId)).toEqual({ schedule: null });
    const checker = await runHelper(root, checkout, ['heartbeat'], { heartbeat: {
      operation: 'create', intervalSeconds: 300, role: 'Reviewer', prompt: 'Check the next result.',
    } });
    expect(checker.code, checker.stderr).toBe(0);
    const { heartbeat } = JSON.parse(checker.stdout);
    expect(heartbeat).toMatchObject({ sessionId, assignmentId, kind: 'checker', state: 'scheduled' });
    expect(heartbeat).not.toHaveProperty('voice');
    expect(await mcp({ action: 'heartbeat', heartbeat: { operation: 'list' } })).toMatchObject({
      heartbeats: expect.arrayContaining([heartbeat]),
    });
    expect(await mcp({ action: 'heartbeat', heartbeat: { operation: 'stop', id: heartbeat.id } })).toEqual({ stopped: true });
  });

  it('removes enforcement actions from RPC and MCP discovery', async () => {
    const { root, checkout, service, register } = fixture();
    const a = register();
    const before = git(checkout, ['status', '--porcelain']);
    for (const action of ['claim', 'check', 'release', 'preview', 'commit', 'handoff', 'review', 'adopt', 'recover-git', 'maintenance-enter', 'maintenance-exit']) {
      await expect(dispatchCoordination(service, { action, assignmentId: a.id, token: a.token, checkout })).rejects.toThrow();
    }
    expect(git(checkout, ['status', '--porcelain'])).toBe(before);
    const result = await runHelper(root, checkout, ['mcp'], { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(result.code, result.stderr).toBe(0);
    const tool = JSON.parse(result.stdout).result.tools[0];
    expect(tool.inputSchema.properties.action.enum).toEqual(['status', 'history', 'update', 'send', 'ack', 'finish', 'handoff', 'mail', 'broadcast', 'broadcasts', 'subscribe', 'tasks', 'dispatch', 'self_wake', 'heartbeat']);
    expect(tool.inputSchema.properties.offset).toEqual({ type: 'integer', minimum: 0 });
    expect(tool.inputSchema.properties).not.toHaveProperty('paths');
    expect(tool.inputSchema.properties).not.toHaveProperty('notifySupervisor');
    expect(tool.inputSchema.properties).toHaveProperty('task');
    expect(tool.inputSchema.properties).toHaveProperty('successorId');
    expect(tool.inputSchema.properties).toHaveProperty('expectedTaskRevision');
    expect(tool.inputSchema.properties.description).toMatchObject({ maxLength: 500 });
    expect(tool.inputSchema.properties.summary).toMatchObject({ maxLength: 2000 });
    expect(tool.inputSchema.properties.text).toMatchObject({ maxLength: 2000 });
    expect(tool.inputSchema.properties.checkout).toMatchObject({ maxLength: 4096 });
    expect(tool.inputSchema.properties.messageIds).toMatchObject({ maxItems: 100 });
    expect(tool.inputSchema.properties.awaiting).toMatchObject({ type: ['string', 'null'], maxLength: 500 });
    expect(tool.inputSchema.properties.priority).toMatchObject({enum:['P0','P1','P2','P3']});
    expect(tool.description).toContain('P3 awareness by default');
    const wikiTool = JSON.parse(result.stdout).result.tools[1];
    expect(wikiTool.name).toBe('agent_wiki');
    expect(wikiTool.inputSchema.properties.action.enum).toEqual(['list', 'search', 'read', 'history', 'write']);
    expect(wikiTool.inputSchema.required).toContain('checkout');
    // The helper is a standalone script with its own copy of the provider list; it must offer every provider the Console can launch.
    const grantsTool = JSON.parse(result.stdout).result.tools.find((candidate: { name: string }) => candidate.name === 'agent_grants');
    expect(grantsTool.inputSchema.properties.action.enum).toContain('correct_projects');
    expect(grantsTool.inputSchema.properties).toHaveProperty('projectSlugCorrections');
    expect(grantsTool.inputSchema.properties.provider.enum).toEqual([...PROVIDERS]);
  });

  it('registers a Grok process that inherited the Claude hook as grok', async () => {
    const { root, checkout, db, service } = fixture();
    const ipc = await startCoordinationSocket(service, root); cleanups.push(() => ipc.close());
    const nativeSessionId = randomUUID();
    const helper = path.resolve('..', '..', 'scripts', 'agent-coord.mjs');
    const configPath = path.join(root, 'host-config.json');
    fs.writeFileSync(configPath, JSON.stringify({ runtimeDir: root, coordination: { enabled: true, pilotPaths: [checkout] } }));
    const parent = [
      'import ctypes, os, subprocess, sys',
      'libc = ctypes.CDLL(None)',
      'if libc.prctl(15, b"grok", 0, 0, 0) != 0: raise SystemExit("prctl failed")',
      'if open("/proc/self/comm").read().strip() != "grok": raise SystemExit("comm was not grok")',
      'sys.stderr.write(f"parent-pid={os.getpid()}\\n")',
      'sys.stderr.flush()',
      'raise SystemExit(subprocess.run(sys.argv[1:], input=sys.stdin.read(), text=True).returncode)',
    ].join('\n');
    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn('python3', ['-c', parent, process.execPath, helper, 'hook', 'claude'], {
        env: { ...process.env, CODEX_THREAD_ID: '', AGENT_COORD_RUNTIME: root, AGENT_CONSOLE_CONFIG: configPath },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = ''; let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout, stderr }));
      child.stdin.end(JSON.stringify({ sessionId: nativeSessionId, cwd: checkout, hook_event_name: 'SessionStart' }));
    });
    expect(result.code, `${result.stderr}\n${result.stdout}`).toBe(0);
    expect(result.stdout).not.toContain('Agent coordination unavailable');
    const parentPid = Number(result.stderr.match(/parent-pid=(\d+)/)?.[1]);
    expect(db.sqlite.prepare('select provider, native_session_id, pid from coordination_assignments').get())
      .toEqual({ provider: 'grok', native_session_id: nativeSessionId, pid: parentPid });
  });

  it('reports malformed configuration without blocking lifecycle hooks', () => {
    const { root, checkout } = fixture();
    const config = path.join(root, 'broken-config.json'); fs.writeFileSync(config, '{broken');
    const result = spawnSync(process.execPath, [path.resolve('..', '..', 'scripts', 'agent-coord.mjs'), 'hook', 'claude'], {
      input: JSON.stringify({ session_id: randomUUID(), cwd: checkout, hook_event_name: 'PostToolUse' }),
      encoding: 'utf8', env: { ...process.env, AGENT_CONSOLE_CONFIG: config },
    });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).systemMessage).toContain('Ordinary work may continue');
  });

});
