import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, randomUUID } from 'node:crypto';
import fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { CoordinationService } from '../src/coordination/service.js';
import { dispatchCoordination } from '../src/coordination/transport.js';
import { HeartbeatCheckers } from '../src/heartbeats/checker.js';
import { HeartbeatStore, nextSlot } from '../src/heartbeats/store.js';
import { OWNER_COOLDOWN_MS, heartbeatOwnerActivityKey, syntheticInputKey } from '../src/heartbeats/input.js';
import { continuationControl } from '../src/coordination/continuation.js';
import { createHeartbeatSchema } from '../src/heartbeats/schema.js';
import { registerHeartbeatRoutes } from '../src/routes/heartbeats.js';
import { PEER_WAKE_PROMPT } from '../src/coordination/wake.js';
import { settle, structuredSessionFixture } from './helpers/structured-session-fixture.js';

const fixtureProgram = fileURLToPath(new URL('./helpers/scripted-heartbeat-checker.mjs', import.meta.url));

function makeDue(f: ReturnType<typeof structuredSessionFixture>, id: string) {
  f.db.sqlite.prepare('update heartbeats set next_fire_at=? where id=?').run(Date.now() - 1, id);
}

async function fixture(mode = 'reply', timeoutMs = 8000) {
  const f = structuredSessionFixture({ manager: { coordinationEnabled: true } });
  const { session } = await f.bindNew();
  const app = fastify();
  const coordination = new CoordinationService(f.db, { enabled: true, pilotPaths: [] }, undefined, undefined, f.manager.heartbeats);
  const register = (nativeSessionId: string = randomUUID()) => {
    const token = randomUUID();
    const id = coordination.register({ provider: 'codex', nativeSessionId, token, pid: process.pid, cwd: f.root }).assignmentId!;
    return { id, token };
  };
  const owner = register(), target = register(session.conversationRef), stranger = register();
  coordination.update(target.id, { supervisorId: owner.id, continuation: 'unattended' });
  const key = randomBytes(32).toString('hex');
  fs.writeFileSync(path.join(f.root, 'person-message.key'), key, { mode: 0o600 });
  const headers = { authorization: 'Bearer ' + key };
  const auth = { async ensureAuthenticated(request: { headers: { cookie?: string } }, reply: { code(n: number): { send(v: object): void } }) {
    if (request.headers.cookie !== 'test-owner=fixture') {
      reply.code(401).send({ error: 'Authentication required.' });
      throw new Error('Authentication required.');
    }
  } };
  let url: string;
  const checkers = new HeartbeatCheckers(f.manager, coordination, {
    command: [process.execPath, fixtureProgram, mode], router: '/unused-fixture-router', url: () => url, timeoutMs,
  });
  registerHeartbeatRoutes(app, f.root, f.manager, auth as never, checkers);
  f.manager.setHeartbeatChecker(checkers);
  url = await app.listen({ port: 0, host: '127.0.0.1' });
  const create = (input: object) => dispatchCoordination(coordination, { action: 'heartbeat', assignmentId: owner.id,
    token: owner.token, heartbeat: { operation: 'create', targetAssignmentId: target.id, role: 'reviewer',
      prompt: 'Check the isolated conversation.', intervalSeconds: 600, maxRounds: 1, ...input } }) as Promise<{ heartbeat: { id: string } }>;
  const close = async () => { await checkers.close(); await app.close(); await f.cleanup(); };
  return { app, f, session, coordination, owner, target, stranger, headers, checkers, create, close, store: f.manager.heartbeats };
}

it('keeps cadence anchored with jitter and moves beyond missed slots', () => {
  expect(nextSlot(100_000, 60, 100_000, () => 0)).toEqual({ at: 151_000, anchor: 160_000 });
  expect(nextSlot(100_000, 60, 100_000, () => 1)).toEqual({ at: 169_000, anchor: 160_000 });
  expect(nextSlot(100_000, 60, 288_000, () => 0)).toEqual({ at: 331_000, anchor: 340_000 });
});

it('retries a delivery refused under the session lock without advancing its schedule twice', async () => {
  const f = structuredSessionFixture();
  let now = 100_000;
  const store = new HeartbeatStore(f.db, () => now, () => 0.5);
  try {
    const row = store.create({ kind: 'static', voice: 'owner', creator: 'operator', sessionId: randomUUID(),
      assignmentId: null, intervalSeconds: 60, prompt: 'Bryan: Fixture.' });
    now = row.nextFireAt;
    const run = store.start(row)!;
    const retryAt = now + 5000;
    store.deferRun(run, 'turn_busy', retryAt);
    expect(store.get(row.id)).toMatchObject({ anchorAt: row.anchorAt, nextFireAt: retryAt });
    now = retryAt;
    store.start(store.get(row.id)!);
    expect(store.get(row.id)?.nextFireAt).toBe(row.nextFireAt + 60_000);
  } finally { await f.cleanup(); }
});

it('migrates active self-wakes and records interrupted submissions before rescheduling', async () => {
  const f = structuredSessionFixture(), store = f.manager.heartbeats;
  try {
    // Replay the actual migration on an isolated v27-shaped database.
    f.db.sqlite.exec('drop table heartbeat_events; drop table heartbeats;');
    const assignmentId = randomUUID(), sessionId = randomUUID();
    const due = new Date(Date.now() - 1000).toISOString();
    const wake = { id: randomUUID(), sessionId, intervalSeconds: 60, nextWakeAt: due, objective: 'old reminder', state: 'submitting' };
    f.db.meta.set('assignment-self-wake:' + assignmentId, JSON.stringify(wake));
    createHeartbeatSchema(f.db.sqlite);
    expect(store.get(wake.id)).toMatchObject({ assignmentId, sessionId, kind: 'own', voice: 'agent', state: 'running' });
    expect(f.db.meta.get('assignment-self-wake:' + assignmentId)).toBeFalsy();
    store.reconcile();
    expect(store.get(wake.id)).toMatchObject({ state: 'scheduled', lastOutcome: 'restart' });
    expect(store.get(wake.id)!.nextFireAt).toBeGreaterThan(Date.now());
    expect(store.events(wake.id, 0).events).toEqual([expect.objectContaining({ kind: 'failed', detail: { reason: 'restart' } })]);
  } finally { await f.cleanup(); }
});

it('exposes private schedules and events only to the configured operator routes', async () => {
  const x = await fixture();
  try {
    const url = '/api/local/heartbeats';
    const secret = 'Bryan: fixture private question';
    const payload = { kind: 'static', sessionId: x.session.id, intervalSeconds: 60, prompt: secret,
      endsAt: new Date(Date.now() + 120_000).toISOString() };
    expect((await x.app.inject({ method: 'POST', url, payload })).statusCode).toBe(401);
    expect((await x.app.inject({ method: 'POST', url, headers: x.headers, payload, remoteAddress: '192.0.2.2' })).statusCode).toBe(401);
    expect((await x.app.inject({ method: 'POST', url: '/api/heartbeats', headers: x.headers, payload })).statusCode).toBe(404);
    const created = await x.app.inject({ method: 'POST', url, payload, headers: x.headers });
    expect(created.statusCode).toBe(201);
    const row = created.json().heartbeat;
    expect(row).toMatchObject({ voice: 'owner', assignmentId: x.target.id, endOnFinish: false });
    makeDue(x.f, row.id);
    await x.f.manager.wakePendingAssignments();
    expect(x.f.thread(x.session.conversationRef).calls.find(call => call.method === 'sendTurn')?.args[0]).toMatchObject({ text: secret });
    // The target sees the same state as typed input; the cooldown and grant authority stay untouched.
    expect(x.f.db.meta.get(heartbeatOwnerActivityKey(x.session.id))).toBeFalsy();
    const recorded = JSON.parse(x.f.db.meta.get(`human-input:${x.session.id}`)!) as { id: string; text: string };
    expect(recorded.text).toBe(secret);
    expect(x.f.db.meta.get(syntheticInputKey(recorded.id))).toBe('true');
    expect(continuationControl(x.f.db, x.target.id).continuation).toBe('waiting_for_input');
    for (const caller of [x.target, x.owner, x.stranger]) {
      const rpc = (action: string, heartbeat?: object) => dispatchCoordination(x.coordination, {
        action, assignmentId: caller.id, token: caller.token, ...(heartbeat ? { heartbeat } : {}),
      });
      const views = [await rpc('heartbeat', { operation: 'list' }), await rpc('status'), await rpc('poll'),
        await rpc('tasks'), await rpc('mail'), x.coordination.snapshot()];
      const output = JSON.stringify(views);
      expect(output).not.toContain(row.id);
      expect(output).not.toContain(secret);
      await expect(rpc('heartbeat', { operation: 'stop', id: row.id })).rejects.toThrow('Heartbeat not found');
    }
    expect((await x.app.inject({ url: '/api/heartbeats' })).statusCode).toBe(401);
    const read = await x.app.inject({ url: '/api/heartbeats', headers: { cookie: 'test-owner=fixture' } });
    expect(read.json().heartbeats).toEqual([expect.objectContaining({ id: row.id })]);
    const events = await x.app.inject({ url: `${url}/${row.id}/events`, headers: x.headers });
    expect(events.json().events.map((e: { kind: string }) => e.kind)).toEqual(['fired', 'delivered']);
    expect((await x.app.inject({ url: `${url}/${row.id}/events` })).statusCode).toBe(401);
    expect((await x.app.inject({ method: 'DELETE', url: `${url}/${row.id}`, headers: x.headers })).json()).toEqual({ stopped: true });
  } finally { await x.close(); }
});

it.each(['agent', 'owner'] as const)('runs a %s checker in a throwaway structured session and waits for the final assistant text', async voice => {
  const x = await fixture();
  try {
    const created = voice === 'agent' ? await x.create({}) : (await x.app.inject({
      method: 'POST', url: '/api/local/heartbeats', headers: x.headers,
      payload: { kind: 'checker', sessionId: x.session.id, role: 'reviewer', prompt: 'Check progress.', intervalSeconds: 60, maxRounds: 1 },
    })).json() as { heartbeat: { id: string } };
    const id = created.heartbeat.id;
    makeDue(x.f, id);
    await x.f.manager.wakePendingAssignments();
    const thread = x.f.thread(x.session.conversationRef);
    await vi.waitFor(() => expect(thread.activeTurnId).toBeTruthy(), { timeout: 3000 });
    const turnId = thread.activeTurnId!;
    const poll = x.coordination.poll(x.target.id);
    expect(thread.calls.find(call => call.method === 'sendTurn')?.args[0]).toMatchObject({
      text: voice === 'agent' ? PEER_WAKE_PROMPT : 'Bryan: what changed?',
    });
    if (voice === 'agent') {
      expect(poll.messages).toEqual([expect.objectContaining({ senderId: id, priority: 'P1', channel: 'peer',
        text: '[Heartbeat checker] what changed?' })]);
      x.coordination.acknowledge(x.target.id, [poll.messages[0]!.id]);
    } else expect(poll.messages).toEqual([]);
    thread.push({ type: 'item.completed', turnId, itemId: 'narration', kind: 'assistant', replay: false, assistantText: 'I am going to check.' });
    await settle();
    expect(x.f.manager.heartbeatReply(x.session.id, turnId).status).toBe('waiting');
    expect(x.store.events(id, 0).events.map(event => event.kind)).toEqual(['fired', 'model', 'delivered']);
    thread.push({ type: 'item.completed', turnId, itemId: 'final', kind: 'assistant', replay: false, assistantText: 'final answer' });
    thread.completeTurn();
    await vi.waitFor(() => expect(x.store.get(id)?.state).toBe('ended'), { timeout: 3000 });
    expect(x.store.events(id, 0).events).toEqual([
      expect.objectContaining({ kind: 'fired' }),
      expect.objectContaining({ kind: 'model', detail: { model: 'gemini-4-neon', reason: 'router_error' } }),
      expect.objectContaining({ kind: 'delivered' }),
      expect.objectContaining({ kind: 'reply', detail: { round: 1, text: 'final answer' } }),
      expect.objectContaining({ kind: 'verdict' }),
      expect.objectContaining({ kind: 'ended', detail: { by: 'checker', reason: 'checker_verdict' } }),
    ]);
  } finally { await x.close(); }
});

it('applies checker scope, defaults, finish, expiry, permission and cooldown gates', async () => {
  const x = await fixture();
  try {
    await expect(x.create({ targetAssignmentId: x.stranger.id })).rejects.toThrow('currently supervise');
    const id = (await x.create({})).heartbeat.id;
    expect(x.store.get(id)).toMatchObject({ endOnFinish: 1 });
    const ownerActivity = Date.now() - OWNER_COOLDOWN_MS + 60_000;
    x.f.db.meta.set(heartbeatOwnerActivityKey(x.session.id), String(ownerActivity));
    makeDue(x.f, id);
    await x.f.manager.wakePendingAssignments();
    expect(x.store.events(id, 0).events).toMatchObject([{ kind: 'skipped', detail: { reason: 'owner_active' } }]);
    expect(x.store.get(id)?.nextFireAt).toBe(ownerActivity + OWNER_COOLDOWN_MS);
    expect(x.checkers.busy()).toBe(false);
    expect(() => x.coordination.heartbeat(x.target.id, { operation: 'stop', id })).toThrow('Heartbeat not found');
    const surviving = (await x.create({ endOnFinish: false })).heartbeat.id;
    const ending = (await x.create({ endsAt: new Date(Date.now() + 30_000).toISOString(), endOnFinish: false })).heartbeat.id;
    x.f.db.sqlite.prepare('update heartbeats set ends_at=? where id=?').run(Date.now() - 1, ending);
    await x.f.manager.wakePendingAssignments();
    expect(x.store.get(ending)?.lastOutcome).toBe('ends_at');
    x.coordination.finish(x.target.id, 'fixture complete');
    expect(x.store.get(id)?.lastOutcome).toBe('assignment_finished');
    expect(x.store.get(surviving)?.state).toBe('scheduled');
    expect(x.coordination.heartbeat(x.owner.id, { operation: 'stop', id: surviving })).toEqual({ stopped: true });
  } finally { await x.close(); }
});

it.each(['stopped', 'timeout'] as const)('cleans up a %s checker process group', async ending => {
  const x = await fixture('hang', ending === 'timeout' ? 1600 : 8000);
  try {
    const id = (await x.create({})).heartbeat.id;
    makeDue(x.f, id);
    await x.f.manager.wakePendingAssignments();
    await vi.waitFor(() => expect(x.store.events(id, 0).events.some(e => e.kind === 'model')).toBe(true));
    if (ending === 'stopped') expect(x.coordination.heartbeat(x.owner.id, { operation: 'stop', id })).toEqual({ stopped: true });
    await vi.waitFor(() => expect(x.checkers.busy()).toBe(false), { timeout: 3800 });
    expect(x.store.get(id)?.lastOutcome).toBe(ending);
    expect(x.store.events(id, 0).events.at(-1)?.kind).toBe(ending === 'stopped' ? 'ended' : 'failed');
  } finally { await x.close(); }
});

it('keeps an own heartbeat after real owner input once the cooldown passes, but not after an explicit wait', async () => {
  const x = await fixture();
  try {
    const id = x.coordination.selfWake(x.target.id, { intervalSeconds: 60, objective: 'Continue the fixture work.' }).schedule!.id;
    const thread = x.f.thread(x.session.conversationRef);
    await x.f.manager.sendInput(x.session.id, 'real owner message');
    await vi.waitFor(() => expect(thread.activeTurnId).toBeTruthy(), { timeout: 3000 });
    thread.completeTurn();
    await settle();
    expect(continuationControl(x.f.db, x.target.id).continuation).toBe('waiting_for_input');
    x.f.db.meta.set(heartbeatOwnerActivityKey(x.session.id), String(Date.now() - OWNER_COOLDOWN_MS - 1));
    makeDue(x.f, id);
    await x.f.manager.wakePendingAssignments();
    expect(x.store.events(id, 0).events.map(event => event.kind)).toContain('delivered');
    await vi.waitFor(() => expect(thread.activeTurnId).toBeTruthy(), { timeout: 3000 });
    thread.completeTurn();
    await settle();
    x.coordination.update(x.target.id, { continuation: 'waiting_for_input' });
    makeDue(x.f, id);
    await x.f.manager.wakePendingAssignments();
    expect(x.store.events(id, 0).events.at(-1)).toMatchObject({ kind: 'skipped', detail: { reason: 'waiting_for_input' } });
  } finally { await x.close(); }
});
