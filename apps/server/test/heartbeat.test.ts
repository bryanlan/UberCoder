import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, randomUUID } from 'node:crypto';
import fastify from 'fastify';
import cookiePlugin from '@fastify/cookie';
import { expect, it, vi } from 'vitest';
import { CoordinationService } from '../src/coordination/service.js';
import { dispatchCoordination } from '../src/coordination/transport.js';
import { HeartbeatCheckers } from '../src/heartbeats/checker.js';
import { HeartbeatStore, nextSlot } from '../src/heartbeats/store.js';
import { OWNER_COOLDOWN_MS, heartbeatOwnerActivityKey, syntheticInputKey } from '../src/heartbeats/input.js';
import { continuationControl } from '../src/coordination/continuation.js';
import { createHeartbeatSchema } from '../src/heartbeats/schema.js';
import { registerHeartbeatRoutes } from '../src/routes/heartbeats.js';
import { AuthService } from '../src/security/auth-service.js';
import { appConfigSchema } from '../src/config/schema.js';
import { PEER_WAKE_PROMPT } from '../src/coordination/wake.js';
import { settle, structuredSessionFixture } from './helpers/structured-session-fixture.js';

const fixtureProgram = fileURLToPath(new URL('./helpers/scripted-heartbeat-checker.mjs', import.meta.url));

function makeDue(f: ReturnType<typeof structuredSessionFixture>, id: string) {
  f.db.sqlite.prepare('update heartbeats set next_fire_at=? where id=?').run(Date.now() - 1, id);
}

async function fixture(mode = 'reply', timeoutMs = 8000, options: { realAuth?: boolean } = {}) {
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
  const fakeAuth = { async ensureAuthenticated(request: { headers: { cookie?: string } }, reply: { code(n: number): { send(v: object): void } }) {
    if (request.headers.cookie !== 'test-owner=fixture') {
      reply.code(401).send({ error: 'Authentication required.' });
      throw new Error('Authentication required.');
    }
  } };
  let url: string;
  const checkers = new HeartbeatCheckers(f.manager, coordination, {
    command: [process.execPath, fixtureProgram, mode], router: '/unused-fixture-router', url: () => url, timeoutMs,
  });
  let auth = fakeAuth as never as AuthService;
  if (options.realAuth) {
    // The real service enforces the signed-in browser session and its CSRF token on mutations.
    auth = new AuthService(appConfigSchema.parse({ projectsRoot: f.root, providers: {}, security: { passwordHash: 'fixture',
      sessionSecret: 'x'.repeat(64), trustTailscaleHeaders: true, tailscaleAllowedUserLogin: 'fixture@example.invalid' } }), f.db);
    await app.register(cookiePlugin);
    app.get('/auth', (request, reply) => auth.getAuthState(request, reply));
  }
  registerHeartbeatRoutes(app, f.root, f.manager, auth, checkers, f.db);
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
    const input = { kind: 'static', voice: 'owner', creator: 'operator', sessionId: randomUUID(),
      assignmentId: null, intervalSeconds: 60, prompt: 'Fixture.' } as const;
    expect(() => store.create({ ...input, endsAt: now + 69_000 })).toThrow(/before the first run/);
    const row = store.create({ ...input, endsAt: now + 69_001 });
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
    const secret = 'fixture private question';
    const payload = { kind: 'static', sessionId: x.session.id, intervalSeconds: 60, prompt: secret,
      endsAt: new Date(Date.now() + 120_000).toISOString() };
    expect((await x.app.inject({ method: 'POST', url, payload })).statusCode).toBe(401);
    expect((await x.app.inject({ method: 'POST', url, headers: x.headers, payload, remoteAddress: '192.0.2.2' })).statusCode).toBe(401);
    expect((await x.app.inject({ method: 'POST', url: '/api/heartbeats', headers: x.headers, payload })).statusCode).toBe(404);
    // An end before the latest possible first run would end the schedule unfired.
    const early = await x.app.inject({ method: 'POST', url, headers: x.headers,
      payload: { ...payload, endsAt: new Date(Date.now() + 65_000).toISOString() } });
    expect(early.statusCode).toBe(400);
    expect(early.json().error).toMatch(/before the first run/);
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
      text: voice === 'agent' ? PEER_WAKE_PROMPT : 'what changed?',
    });
    if (voice === 'agent') {
      expect(poll.messages).toEqual([expect.objectContaining({ senderId: id, priority: 'P1', channel: 'peer',
        text: '[Heartbeat checker; answer in your reply, it cannot receive messages] what changed?' })]);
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

it('gives the signed-in operator live targets, newest-first history and a CSRF-guarded stop', async () => {
  const x = await fixture('reply', 8000, { realAuth: true });
  try {
    const login = await x.app.inject({ url: '/auth', headers: { 'tailscale-user-login': 'fixture@example.invalid' } });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const csrf = login.json().csrfToken as string;
    const schedule = () => x.store.create({ kind: 'static', sessionId: x.session.id, assignmentId: null, creator: 'operator',
      voice: 'owner', intervalSeconds: 600, endsAt: Date.now() + 3_600_000, prompt: 'fixture question' });
    const live = schedule(), ended = schedule();
    x.store.end(ended.id, 'console', 'ends_at');
    for (let i = 0; i < 120; i++) x.store.event(live, 'skipped', { reason: `fixture_${i}` });
    const get = (url: string) => x.app.inject({ url, headers: { cookie } });

    expect((await get('/api/heartbeats')).json().heartbeats.map((h: { id: string }) => h.id)).toEqual([ended.id, live.id]);
    const target = { title: expect.anything(), projectSlug: x.session.projectSlug, provider: x.session.provider,
      conversationRef: x.session.conversationRef };
    expect((await get('/api/heartbeats?status=live')).json()).toEqual({ nextOffset: null,
      heartbeats: [expect.objectContaining({ id: live.id, state: 'scheduled', target })] });
    expect((await get(`/api/heartbeats/${live.id}`)).json().heartbeat).toMatchObject({ id: live.id, target });
    expect((await get(`/api/heartbeats/${randomUUID()}`)).statusCode).toBe(404);

    const latest = (await get(`/api/heartbeats/${live.id}/events?before=${Number.MAX_SAFE_INTEGER}`)).json();
    expect(latest.events).toHaveLength(100);
    expect([latest.events[0].detail.reason, latest.events[99].detail.reason]).toEqual(['fixture_20', 'fixture_119']);
    const older = (await get(`/api/heartbeats/${live.id}/events?before=${latest.olderBefore}`)).json();
    expect(older.events.map((e: { detail: { reason: string } }) => e.detail.reason)).toEqual(Array.from({ length: 20 }, (_, i) => `fixture_${i}`));
    expect(older.olderBefore).toBeNull();
    expect((await get(`/api/heartbeats/${live.id}/events?before=5&after=1`)).statusCode).toBe(400);

    const url = `/api/heartbeats/${live.id}`;
    expect((await x.app.inject({ method: 'DELETE', url })).statusCode).toBe(401);
    const forged = await x.app.inject({ method: 'DELETE', url, headers: { cookie } });
    expect(forged.statusCode).toBe(403);
    expect(x.store.get(live.id)?.state).toBe('scheduled');
    const stop = await x.app.inject({ method: 'DELETE', url, headers: { cookie, 'x-csrf-token': csrf } });
    expect(stop.json()).toEqual({ stopped: true });
    expect(x.store.get(live.id)?.state).toBe('ended');
    expect(x.store.eventsBefore(live.id, Number.MAX_SAFE_INTEGER).events.at(-1)).toMatchObject({ kind: 'ended', detail: { by: 'operator', reason: 'stopped' } });
    expect((await x.app.inject({ method: 'DELETE', url, headers: { cookie, 'x-csrf-token': csrf } })).json()).toEqual({ stopped: false });
    expect((await x.app.inject({ method: 'DELETE', url: `/api/heartbeats/${randomUUID()}`, headers: { cookie, 'x-csrf-token': csrf } })).statusCode).toBe(404);
    expect((await get('/api/heartbeats?status=live')).json().heartbeats).toEqual([]);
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
    const ending = (await x.create({ endsAt: new Date(Date.now() + 3_600_000).toISOString(), endOnFinish: false })).heartbeat.id;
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

it('fires a one-time wake at its exact time, retries a blocked delivery shortly and never recurs', async () => {
  const f = structuredSessionFixture();
  let now = 1_000_000;
  const store = new HeartbeatStore(f.db, () => now, () => 0.9);
  try {
    const input = { kind: 'own', voice: 'agent', creator: 'a', sessionId: randomUUID(), assignmentId: null,
      intervalSeconds: 60, prompt: 'Check the nightly publish.' } as const;
    expect(() => store.create({ ...input, wakeAt: now })).toThrow(/wakeAt must be in the future/);
    expect(() => store.create({ ...input, wakeAt: now + 5000, endsAt: now + 5000 })).toThrow(/endsAt must be after wakeAt/);
    const wakeAt = now + 6 * 3600_000;
    const row = store.create({ ...input, wakeAt });
    expect(row).toMatchObject({ once: 1, nextFireAt: wakeAt, anchorAt: wakeAt, endsAt: wakeAt + 24 * 3600_000 });
    // Blocked without a retry time: retry in a minute, not a full interval later.
    now = wakeAt;
    store.skip(store.get(row.id)!, 'coordination_disabled');
    expect(store.get(row.id)!.nextFireAt).toBe(now + 60_000);
    // A refused delivery keeps the short retry slot set at start.
    now += 60_000;
    const run = store.start(store.get(row.id)!)!;
    store.deferRun(run, 'provider_deferred');
    expect(store.get(row.id)).toMatchObject({ state: 'scheduled', nextFireAt: now + 60_000 });
    // An interrupted run (Console restart) retries promptly.
    now += 60_000;
    store.start(store.get(row.id)!);
    now += 120_000;
    store.reconcile();
    expect(store.get(row.id)).toMatchObject({ state: 'scheduled', nextFireAt: now + 60_000 });
  } finally { await f.cleanup(); }
});

it('delivers a missed one-time wake on the first tick after downtime, then ends it', async () => {
  const x = await fixture();
  try {
    const wakeAt = new Date(Date.now() + 3600_000).toISOString();
    const schedule = (await dispatchCoordination(x.coordination, { action: 'self_wake', assignmentId: x.target.id, token: x.target.token,
      schedule: { wakeAt, objective: 'After 03:30, check the nightly publish.' } }) as { schedule: { id: string; once?: boolean; nextWakeAt: string } }).schedule;
    expect(schedule).toMatchObject({ once: true, nextWakeAt: wakeAt });
    await expect(dispatchCoordination(x.coordination, { action: 'self_wake', assignmentId: x.target.id, token: x.target.token,
      schedule: { wakeAt, intervalSeconds: 600, objective: 'Both.' } })).rejects.toThrow(/exactly one of intervalSeconds/);
    // The Console was down across the wake time: the row is overdue when it comes back.
    x.f.db.sqlite.prepare('update heartbeats set next_fire_at=? where id=?').run(Date.now() - 12 * 3600_000, schedule.id);
    await x.f.manager.wakePendingAssignments();
    const kinds = x.store.events(schedule.id, 0).events.map(event => event.kind);
    expect(kinds).toEqual(['fired', 'delivered', 'ended']);
    expect(x.store.get(schedule.id)).toMatchObject({ state: 'ended', lastOutcome: 'delivered_once' });
  } finally { await x.close(); }
});
