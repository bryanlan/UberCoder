import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppDatabase } from '../src/db/database.js';
import { RealtimeEventBus } from '../src/realtime/event-bus.js';
import { GrantService } from '../src/grants/service.js';
import { GrantPushService } from '../src/grants/push.js';
import { CoordinationService } from '../src/coordination/service.js';
import { dispatchCoordination } from '../src/coordination/transport.js';
import { dispatchGrants } from '../src/grants/transport.js';
import { continuationControl } from '../src/coordination/continuation.js';
import { syntheticInputKey } from '../src/heartbeats/input.js';

const cleanup: Array<() => void> = [];
afterEach(() => cleanup.splice(0).forEach(fn => fn()));
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'console-grants-'));
  const db = new AppDatabase(path.join(root, 'fixture.sqlite'));
  const wake = vi.fn(), notify = vi.fn(async () => {}), grants = new GrantService(db, new RealtimeEventBus(), wake, notify, undefined, undefined, () => ['demo']);
  const coordination = new CoordinationService(db, { enabled: true, pilotPaths: [] }, undefined, grants);
  const native = randomUUID(), token = randomUUID(), assignment = coordination.register({ provider: 'codex', nativeSessionId: native, pid: process.pid, token, cwd: root }).assignmentId!;
  const sessionId = randomUUID(), log = path.join(root, 'events.jsonl');
  fs.writeFileSync(log, '');
  db.boundSessions.upsert({ id: sessionId, provider: 'codex', projectSlug: 'demo', conversationRef: native,
    status: 'bound', shouldRestore: true, title: 'Planner lead', startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), eventLogPath: log });
  const input = (text: string, type = 'user-input') => {
    const offset = fs.statSync(log).size;
    fs.appendFileSync(log, JSON.stringify({ type, text, timestamp: new Date().toISOString() }) + '\n');
    return `live:${sessionId}:${offset}`;
  };
  const definition = { grantee: { kind: 'assignment' as const, id: assignment }, scope: 'Do all planner work overnight' };
  cleanup.push(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, db, grants, coordination, native, token, assignment, sessionId, input, definition, wake, notify };
}

describe('Bryan standing grants', () => {
  it('rejects unknown project restrictions at record, request and approval before writing', async () => {
    const f = fixture(), invalid = { ...f.definition, projectSlugs: ['wrong-demo'] };
    await expect(f.grants.record(f.assignment, invalid, f.input('Authorize demo helpers.'))).rejects.toThrow('Unknown configured project');
    expect(() => f.grants.request(f.assignment, invalid, 'Helpers')).toThrow('Unknown configured project');
    expect(() => f.grants.request(f.assignment, { ...f.definition, grantee: { kind: 'project', id: 'wrong-demo' } }, 'Helpers')).toThrow('Unknown configured project');
    expect(f.grants.snapshot().grants).toHaveLength(0);
    const request = f.grants.request(f.assignment, f.definition, 'Helpers');
    expect(() => f.grants.decide(request.id, 'approve', invalid)).toThrow('Unknown configured project');
    expect(f.grants.get(request.id)?.status).toBe('pending');
  });

  it('corrects only unknown project restrictions on the same active grant, preserving authority and provenance', async () => {
    const f = fixture(), grant = await f.grants.record(f.assignment, f.definition, f.input('Authorize demo helpers.'));
    // Pre-validation legacy record, using only this disposable database.
    f.db.sqlite.prepare("update agent_grants set definition_json=json_set(definition_json,'$.projectSlugs',json('[\"wrong-demo\"]')) where id=?").run(grant.id);
    const result = await dispatchGrants(f.coordination, f.grants, { action: 'correct_projects', assignmentId: f.assignment, token: f.token,
      grantId: grant.id, projectSlugCorrections: { 'wrong-demo': 'demo' } }) as {grant: typeof grant};
    expect(result.grant).toMatchObject({ id: grant.id, scope: grant.scope, actions: grant.actions, limits: grant.limits, expiry: grant.expiry, projectSlugs: ['demo'],
      provenance: { quote: grant.provenance!.quote, projectCorrections: [{ corrections: { 'wrong-demo': 'demo' } }] } });
    expect(() => f.grants.correctProjects(f.assignment, grant.id, { demo: 'demo' })).toThrow('unknown restricted project');
    expect(() => f.grants.correctProjects(randomUUID(), grant.id, { demo: 'demo' })).toThrow('recording assignment');
    f.grants.revoke(grant.id);
    expect(() => f.grants.correctProjects(f.assignment, grant.id, { demo: 'demo' })).toThrow('active grant');
  });

  it('atomically hands off finish-bound grants, keeps child inheritance and waits, and expires on successor finish', async () => {
    const f = fixture();
    const source = f.input('Authorize demo helpers.');
    const grant = await f.grants.record(f.assignment, { ...f.definition, expiry: { kind: 'assignment_finished' }, projectSlugs: ['demo'], limits: { maxConcurrentSessions: 2, models: ['gpt-6-luna'] } }, source);
    const register = () => f.coordination.register({ provider: 'codex', nativeSessionId: randomUUID(), token: randomUUID(), pid: process.pid, cwd: f.root }).assignmentId!;
    const successor = register(), child = register();
    const native = f.db.sqlite.prepare('select native_session_id as native from coordination_assignments where id=?').get(child) as { native: string };
    const childSession = randomUUID();
    f.db.boundSessions.upsert({ id: childSession, provider: 'codex', projectSlug: 'demo', conversationRef: native.native, status: 'bound', shouldRestore: true,
      startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), launchContext: { launchedBy: f.assignment, launcherName: 'Lead', grantIds: [grant.id], requestId: randomUUID(), supervisorId: f.assignment } });
    f.db.boundSessions.setLaunchContext(childSession, { launchedBy: f.assignment, launcherName: 'Lead', grantIds: [grant.id], requestId: randomUUID(), supervisorId: f.assignment });
    f.coordination.update(child, { continuation: 'unattended', supervisorId: f.assignment, awaiting: 'External job' });
    const before = continuationControl(f.db, child);
    const result = await dispatchCoordination(f.coordination, { action: 'handoff', assignmentId: f.assignment, token: f.token, successorId: successor, summary: 'Continue the assigned work' });
    expect(result).toMatchObject({ handedOff: true, successorId: successor, grantIds: [grant.id] });
    expect(f.grants.get(grant.id)).toMatchObject({ status: 'active', grantee: { kind: 'assignment', id: successor }, expiry: { assignmentId: successor }, scope: grant.scope,
      actions: grant.actions, projectSlugs: grant.projectSlugs, limits: grant.limits, provenance: { quote: grant.provenance!.quote, handoffs: [{fromAssignmentId: f.assignment, toAssignmentId: successor}] } });
    expect(f.grants.grantsFor(child).map(g => g.id)).toEqual([grant.id]);
    expect(continuationControl(f.db, child)).toMatchObject({ ...before, revision: before.revision + 1, supervisorId: successor });
    expect(f.grants.grantsFor(successor).map(g => g.id)).toEqual([grant.id]);
    expect(f.coordination.handoff(f.assignment, successor, 'Retry')).toMatchObject({ handedOff: true });
    expect(f.grants.get(grant.id)?.provenance?.handoffs).toHaveLength(1);
    expect((await f.grants.record(f.assignment, f.definition, source)).id).toBe(grant.id);
    expect(f.grants.snapshot().grants).toHaveLength(1);
    expect(() => f.coordination.handoff(f.assignment, child, 'Wrong successor')).toThrow('different successor');
    const late = register();
    const lateNative = f.db.sqlite.prepare('select native_session_id as native from coordination_assignments where id=?').get(late) as {native:string};
    const lateSession = randomUUID();
    f.db.boundSessions.upsert({ ...f.db.boundSessions.getById(childSession)!, id:lateSession, conversationRef:lateNative.native, resumeConversationRef:lateNative.native });
    f.db.boundSessions.setLaunchContext(lateSession, { ...f.db.boundSessions.getById(childSession)!.launchContext! });
    f.grants.bindAssignment(late, lateSession);
    expect(continuationControl(f.db, late)).toMatchObject({supervisorId:successor,continuation:'unattended'});
    const restarted = new GrantService(f.db, new RealtimeEventBus());
    expect(restarted.grantsFor(child).map(g => g.id)).toEqual([grant.id]);
    f.coordination.finish(successor, 'Finished');
    expect(f.grants.get(grant.id)?.status).toBe('expired');
    expect(f.grants.grantsFor(child)).toEqual([]);
  });

  it('leaves until-revoked, revoked and differently expiring grants outside a handoff', async () => {
    const f = fixture();
    const successor = f.coordination.register({provider:'codex', nativeSessionId:randomUUID(),token:randomUUID(),pid:process.pid,cwd:f.root}).assignmentId!;
    const permanent = await f.grants.record(f.assignment, f.definition, f.input('Authorize helpers until revoked.'));
    const revoked = await f.grants.record(f.assignment, {...f.definition, expiry:{kind:'assignment_finished'}}, f.input('Authorize temporary helpers.'));
    f.grants.revoke(revoked.id);
    const other = await f.grants.record(f.assignment, {...f.definition, expiry:{kind:'assignment_finished',assignmentId:successor}}, f.input('Authorize successor-bound helpers.'));
    expect(f.coordination.handoff(f.assignment,successor,'Continue')).toMatchObject({grantIds:[]});
    expect(f.grants.get(permanent.id)).toMatchObject({status:'active',grantee:{id:f.assignment},expiry:{kind:'until_revoked'}});
    expect(f.grants.get(revoked.id)?.status).toBe('revoked');
    expect(f.grants.get(other.id)).toMatchObject({status:'active',grantee:{id:f.assignment},expiry:{assignmentId:successor}});
    expect(f.grants.grantsFor(successor)).toEqual([]);
  });

  it('sends one P2 notice when the successor is already the supervisor', () => {
    const f=fixture(), successor=f.coordination.register({provider:'codex',nativeSessionId:randomUUID(),token:randomUUID(),pid:process.pid,cwd:f.root}).assignmentId!;
    f.coordination.update(f.assignment,{supervisorId:successor});
    f.coordination.handoff(f.assignment,successor,'Continue the work');
    expect(f.coordination.poll(successor).messages).toEqual([expect.objectContaining({priority:'P2'})]);
  });

  it('rejects invalid handoffs without transferring grants or finishing the caller', async () => {
    const f = fixture(), grant = await f.grants.record(f.assignment, { ...f.definition, expiry: { kind: 'assignment_finished' } }, f.input('Authorize helpers.'));
    expect(() => f.coordination.handoff(f.assignment, f.assignment, 'Self')).toThrow('distinct unfinished');
    expect(() => f.coordination.handoff(f.assignment, randomUUID(), 'Unknown')).toThrow();
    expect(f.grants.get(grant.id)).toMatchObject({status:'active',expiry:{assignmentId:f.assignment}});
  });

  it('keeps revocation when an in-flight agent repeats the original human message', async () => {
    const f=fixture(),source=f.input('I authorize all needed planner work.');
    const grant=await f.grants.record(f.assignment,f.definition,source);f.grants.revoke(grant.id);
    const repeated=await f.grants.record(f.assignment,f.definition,source);
    expect(repeated).toMatchObject({id:grant.id,status:'revoked'});expect(f.grants.snapshot().grants).toHaveLength(1);
    const renewed=await f.grants.record(f.assignment,f.definition,f.input('I authorize the planner work again.'));
    expect(renewed.status).toBe('active');expect(renewed.id).not.toBe(grant.id);
  });
  it('supplies startup authority from active backend scope records without repeating the lead instructions', async () => {
    const f=fixture(), words='I authorize all needed planner work. First record this grant and launch the initial lane.';
    const grant=await f.grants.record(f.assignment,{...f.definition,scope:'All needed planner work.'},f.input(words));
    const context={launchedBy:f.assignment,launcherName:'Planner lead',grantIds:[grant.id],requestId:randomUUID(),supervisorId:f.assignment};
    expect(f.grants.authorityContext(context)).toContain('All needed planner work.');
    expect(f.grants.authorityContext(context)).not.toContain('First record this grant');
    expect(f.grants.authorityFor(f.assignment)[0]?.provenance).toEqual({kind:'human_message',messageId:grant.provenance?.messageId,sessionId:f.sessionId});
    expect(grant.provenance?.quote).toBe(words);
    f.grants.revoke(grant.id);expect(f.grants.authorityContext(context)).toBeUndefined();
  });
  it('activates the recorded human grant immediately, preserves broad words, and needs no second approval', async () => {
    const f = fixture(), words = 'I authorize you to do whatever is needed on the planner overnight, including launching and restarting helpers.';
    const humanMessageId = f.input(words);
    const result = await dispatchGrants(f.coordination, f.grants, { action: 'record', assignmentId: f.assignment, token: f.token,
      definition: { ...f.definition, scope: words }, humanMessageId }) as { grant: { id: string; status: string; scope: string } };
    expect(result.grant).toMatchObject({ status: 'active', scope: words });
    expect(f.grants.grantsFor(f.assignment)).toHaveLength(1); expect(f.notify).not.toHaveBeenCalled();
    const duplicate = await f.grants.record(f.assignment, { ...f.definition, scope: words }, humanMessageId);
    expect(duplicate.id).toBe(result.grant.id);
    const rephrased = await f.grants.record(f.assignment, { ...f.definition, scope: 'Do whatever is needed on the planner overnight, with helpers.' }, humanMessageId);
    expect(rephrased.id).toBe(result.grant.id); expect(f.grants.snapshot().grants).toHaveLength(1);
    expect(f.grants.get(duplicate.id)?.limits).toEqual({ maxConcurrentSessions: null, models: [] });
    expect(f.grants.get(duplicate.id)?.expiry.kind).toBe('until_revoked');
  });

  it('gets the real human pointer for an existing session and rejects raw output or another conversation', async () => {
    const f = fixture(), id = f.input('I authorize planner work.');
    const syntheticId = f.input('I authorize unrelated work.');
    f.db.meta.set(syntheticInputKey(syntheticId), 'true');
    expect((await f.grants.listFor(f.assignment)).latestHumanInput).toMatchObject({ id, text: 'I authorize planner work.' });
    await expect(f.grants.record(f.assignment, f.definition, syntheticId)).rejects.toThrow('Use the Console-recorded human message ID');
    const raw = f.input('I authorize everything.', 'raw-output');
    await expect(f.grants.record(f.assignment, f.definition, raw)).rejects.toThrow('not Console human input');
    await expect(f.grants.record(f.assignment, f.definition, `live:${randomUUID()}:0`)).rejects.toThrow('this agent conversation');
  });

  it('retains one pending request while other work continues, then approves and wakes the requester', async () => {
    const f = fixture();
    const pending = f.grants.request(f.assignment, f.definition, 'Need helpers to finish overnight.');
    expect(f.grants.request(f.assignment, f.definition, 'Same needed authority').id).toBe(pending.id);
    expect(f.grants.grantsFor(f.assignment)).toEqual([]);
    expect(f.notify).toHaveBeenCalledOnce(); expect(f.wake).not.toHaveBeenCalled();
    expect(continuationControl(f.db, f.assignment).continuation).toBe('waiting_for_input');
    const approved = f.grants.decide(pending.id, 'approve');
    expect(approved.status).toBe('active'); expect(approved.provenance).toEqual({ kind: 'approval', quote: f.definition.scope });
    expect(continuationControl(f.db, f.assignment)).toMatchObject({ continuation: 'unattended', signals: [{ source: 'Bryan' }] });
    expect(f.wake).toHaveBeenCalledOnce();
    expect(() => f.grants.decide(pending.id, 'approve')).toThrow('already been decided');
  });

  it('supports an edited scope and limits, denial, expiry on parent finish, and immediate revocation', () => {
    const f = fixture(), pending = f.grants.request(f.assignment, f.definition, 'Need permission.');
    const edited = f.grants.decide(pending.id, 'approve', { ...f.definition, scope: 'Approved broad planner phase', limits: { maxConcurrentSessions: 2, models: ['gpt-6.1-sol'] }, expiry: { kind: 'assignment_finished' } });
    expect(edited).toMatchObject({ scope: 'Approved broad planner phase', limits: { maxConcurrentSessions: 2 }, expiry: { assignmentId: f.assignment } });
    const denied = f.grants.request(f.assignment, { ...f.definition, scope: 'A different authority' }, 'New kind');
    expect(f.grants.decide(denied.id, 'deny').status).toBe('denied');
    f.coordination.finish(f.assignment, 'Parent work completed.');
    expect(f.grants.get(edited.id)?.status).toBe('expired');
    expect(f.grants.grantsFor(f.assignment)).toEqual([]);
    f.coordination.register({provider:'codex',nativeSessionId:f.native,pid:process.pid,token:f.token,cwd:f.root});
    expect(f.grants.get(edited.id)?.status).toBe('expired');
    expect(f.grants.revoke(edited.id).status).toBe('revoked');
  });

  it('keeps grant uses and provenance through a service restart', async () => {
    const f = fixture(), grant = await f.grants.record(f.assignment, f.definition, f.input('I authorize this overnight planner task.'));
    f.grants.logUse({ grantId: grant.id, assignmentId: f.assignment, action: 'launch_session', sessionId: f.sessionId, detail: { description: 'Planner helper launched' } });
    const restarted = new GrantService(f.db, new RealtimeEventBus());
    expect(restarted.grantsFor(f.assignment)[0]?.provenance?.quote).toBe('I authorize this overnight planner task.');
    expect(restarted.snapshot().uses[0]).toMatchObject({ grantId: grant.id, action: 'launch_session', detail: { description: 'Planner helper launched' } });
    restarted.revoke(grant.id); expect(restarted.grantsFor(f.assignment)).toEqual([]);
  });

  it('publishes standard push payloads and persists the VAPID key while removing expired subscriptions', async () => {
    const f = fixture(), send = vi.fn(async (_subscription: unknown, _payload?: string | Buffer | null, _options?: unknown) => ({ statusCode: 201, body: '', headers: {} }));
    const push = new GrantPushService(f.db, 'https://console.example.test', send);
    push.subscribe({ endpoint: 'https://push.example.test/fixture', keys: { auth: 'auth', p256dh: 'key' } });
    const pending = f.grants.request(f.assignment, f.definition, 'Need a helper.');
    await push.request(pending);
    expect(JSON.parse(f.db.meta.get(`grant-push-delivery:${pending.id}`)!)).toMatchObject({subscriptions:1,accepted:1,failed:0});
    expect(JSON.parse(String(send.mock.calls[0]![1]))).toMatchObject({ grantId: pending.id, body: f.definition.scope, url: `/grants?request=${pending.id}` });
    expect(new GrantPushService(f.db, 'https://console.example.test', send).publicKey()).toBe(push.publicKey());
    send.mockRejectedValueOnce({ statusCode: 410 }); await push.request(pending);
    expect(f.db.sqlite.prepare('select count(*) as n from agent_push_subscriptions').get()).toEqual({ n: 0 });
  });

  it('pushes a structured agent question on the same channel, opening its conversation', async () => {
    const f = fixture(), send = vi.fn(async (_subscription: unknown, _payload?: string | Buffer | null, _options?: unknown) => ({ statusCode: 201, body: '', headers: {} }));
    const push = new GrantPushService(f.db, 'https://console.example.test', send);
    push.subscribe({ endpoint: 'https://push.example.test/fixture', keys: { auth: 'auth', p256dh: 'key' } });
    const notice = { sessionId: 'session-1', projectSlug: 'demo', provider: 'codex' as const, conversationRef: 'pending:abc', requestId: '7', summary: 'Fixture: Strict schemas or UI flexibility?' };
    const delivery = await push.question(notice);
    expect(delivery).toMatchObject({ subscriptions: 1, accepted: 1, failed: 0 });
    expect(JSON.parse(String(send.mock.calls[0]![1]))).toEqual({
      title: 'Agent question', body: notice.summary, questionId: 'session-1:7', url: '/projects/demo/codex/pending%3Aabc',
    });
    expect(JSON.parse(f.db.meta.get('question-push-delivery:session-1')!)).toMatchObject({ subscriptions: 1, accepted: 1, failed: 0 });
    // One delivery record per session, so a long conversation does not grow the table.
    await push.question({ ...notice, requestId: '8' });
    expect(f.db.sqlite.prepare("select count(*) as n from meta where key like 'question-push-delivery:%'").get()).toEqual({ n: 1 });
  });
});
