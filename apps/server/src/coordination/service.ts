import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import type { AgentReference, AssignmentContinuation, CoordinationAssignment, CoordinationEvent, CoordinationMessage, CoordinationScope, CoordinationSnapshot, CoordinationSendReceipt, MessageOptions } from '@agent-console/shared';
import type { AppDatabase } from '../db/database.js';
import { BLOCKED_SUPERVISOR_HANDOFF_SQL } from '../db/schema.js';
import { checkoutIdentity } from './git.js';
import { peerInterruptAttemptKey, peerWakeAttemptKey, peerWakeFollowupKey, peerWakePaused, peerWakePauseDetailsKey, type PeerInterruptAttempt, type PeerWakeAttempt, type AutomaticInputPause } from './wake.js';
import { CONTINUATION_POLICY, continuationControl, setAwaiting, saveContinuation, setContinuation } from './continuation.js';
import type { GrantService } from '../grants/service.js';
import { assignmentTask, dispatchEligible, updateTask, type TaskInput } from './tasks.js';
import { selfWakeView, type SelfWakeInput } from './self-wake.js';
import { HeartbeatStore, agentHeartbeatView, type HeartbeatRun } from '../heartbeats/store.js';
import type { AgentHeartbeatAction } from '../heartbeats/validation.js';
import { BroadcastBoard } from './broadcasts.js';
import { GRANT_POLICY } from '../grants/schema.js';
import { MAIL_NOTICE_INTERVAL_MS, acceptsMessages, expiryKey, expireMessages, hasInboxSpace, isInterruptPriority, isWakePriority, messageHash, messagePolicy, messagePolicyKey, migrateMessagePolicies, setMessagePolicy, validateMessageOptions, sendOnlyKey, withMessagePolicy } from './inbox-policy.js';

const assignmentColumns = `id, provider, native_session_id as nativeSessionId, description, status, started_at as startedAt, last_seen_at as lastSeenAt`;
const scopeColumns = `assignment_id as assignmentId, checkout, repository, summary`;
const eventColumns = `seq, assignment_id as assignmentId, checkout, kind, text, timestamp`;
const messageColumns = `id, sender_id as senderId, recipient_id as recipientId, text, created_at as createdAt, supplied_at as suppliedAt, acknowledged_at as acknowledgedAt`;
export const STALE_ASSIGNMENT_MS = 7 * 24 * 60 * 60_000;
export const STALE_ASSIGNMENT_NOTE = 'Closed automatically: the agent disconnected at least seven days ago and its chat is closed. History, task and messages are kept; a resumed agent sets status active to continue.';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const compact = (value: string, limit: number) => value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;

export function processStart(pid: number): string {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? '';
  } catch { return ''; }
}

export interface CoordinationSettings { enabled: boolean; pilotPaths: string[];  }

export const OUTSIDE_PILOT_NOTE = 'This repository is outside the coordination pilot, so it has no activity view. '
  + 'Your assignment and direct messages still work: call status without checkout to find peers, then send to their id.';

export class CoordinationService {
  readonly board: BroadcastBoard;
  constructor(private readonly db: AppDatabase, readonly settings: CoordinationSettings,
    private readonly requestWake?: () => void, private readonly grants?: GrantService,
    private readonly heartbeats = new HeartbeatStore(db)) { migrateMessagePolicies(db); this.board = new BroadcastBoard(db); }

  private event(id: string, checkout: string | null, kind: string, text: string): void {
    this.db.sqlite.prepare('insert into coordination_events(assignment_id, checkout, kind, text, timestamp) values(?,?,?,?,?)')
      .run(id, checkout, kind, text, new Date().toISOString());
  }

  private assignment(id: string): CoordinationAssignment {
    const row = this.db.sqlite.prepare(`select ${assignmentColumns} from coordination_assignments where id=?`).get(id) as CoordinationAssignment | undefined;
    if (!row) throw Object.assign(new Error('Unknown assignment.'), { code: 'unknown_assignment' });
    const control = continuationControl(this.db, id);
    return { ...row, continuation: control.continuation, supervisorId: control.supervisorId, awaiting: control.awaiting?.description ?? null, recovery: control.recovery, task: assignmentTask(this.db, id) };
  }

  private pilotCache: { key: string; repositories: Set<string> } | null = null;

  // Pilot repository identities change only with configuration, so resolve them once per
  // pilotPaths value instead of running Git for every configured path on every check. A
  // missing or non-Git pilot path is skipped rather than making later pilot paths ineligible.
  private pilotRepositories(): Set<string> {
    const key = JSON.stringify(this.settings.pilotPaths);
    if (this.pilotCache?.key !== key) {
      const repositories = new Set<string>();
      for (const candidate of this.settings.pilotPaths) {
        try { repositories.add(checkoutIdentity(candidate).repository); } catch { /* not a usable repository */ }
      }
      this.pilotCache = { key, repositories };
    }
    return this.pilotCache.repositories;
  }

  repository(directory: string) { return this.identity(directory).repository; }

  private identity(directory: string) {
    if (!this.settings.enabled) throw new Error('Coordination is disabled.');
    const identity = checkoutIdentity(directory);
    if (!this.pilotRepositories().has(identity.repository)) throw new Error('This repository is outside the coordination pilot.');
    return identity;
  }

  eligible(directory: string): boolean {
    try { this.identity(directory); return true; } catch { return false; }
  }

  conversationReference(input: { projectSlug: string; provider: string; conversationRef: string }): AgentReference {
    if (!this.settings.enabled) throw new Error('Agent coordination is disabled.');
    const candidate = this.db.pendingConversations.get(input.conversationRef);
    const pending = candidate?.projectSlug === input.projectSlug && candidate.provider === input.provider ? candidate : undefined;
    const adopted = pending?.rawMetadata?.adoptedConversationRef;
    const conversationRef = typeof adopted === 'string' ? adopted : input.conversationRef;
    const session = this.db.boundSessions.getRestorableByConversation(input.projectSlug, input.provider, conversationRef);
    if (!session || !['starting', 'bound'].includes(session.status)) {
      throw new Error('This chat has no connected agent. Open it and resume its agent before referencing it.');
    }
    const nativeRef = session.resumeConversationRef ?? session.conversationRef;
    // Before transcript adoption, native registration already identifies the exact
    // Console binding. Require a unique registration rather than guessing a peer.
    const assignments = (nativeRef.startsWith('pending:')
      ? this.db.sqlite.prepare(`select a.id, a.status from coordination_assignments a
          join meta m on m.key='console-session:' || a.id
          where m.value=? and a.provider=? limit 2`).all(session.id, input.provider)
      : this.db.sqlite.prepare(`select id, status from coordination_assignments
          where provider=? and native_session_id=?`).all(input.provider, nativeRef)) as { id: string; status: string }[];
    const assignment = assignments.length === 1 ? assignments[0] : undefined;
    if (!assignment) {
      throw new Error('This chat has no available coordinating agent. Resume its agent before referencing it.');
    }
    const summary = this.db.conversationIndex.get(input.projectSlug, input.provider, conversationRef);
    return { recipientId: assignment.id, provider: input.provider, projectSlug: input.projectSlug,
      conversationRef, title: summary?.title ?? session.title ?? pending?.title ?? conversationRef };
  }

  /**
   * A thread on a shared provider process (Codex) cannot carry a per-thread Console session id in its hook. The binding
   * is found from the thread id instead; only a unique match counts. A per-session process (Claude) carries
   * `AGENT_CONSOLE_SESSION_ID` and is matched by `consoleSessionId` first.
   */
  private structuredSessionForThread(provider: string, nativeSessionId: string): string | undefined {
    const rows = this.db.sqlite.prepare(`select id from bound_sessions where provider=?
      and (conversation_ref=? or resume_conversation_ref=?) and should_restore=1 limit 2`)
      .all(provider, nativeSessionId, nativeSessionId) as Array<{ id: string }>;
    return rows.length === 1 ? rows[0]!.id : undefined;
  }

  /** The Console binding of a structured assignment: restorable, not yet released, and unique for its thread. */
  private structuredBinding(provider: string, nativeSessionId: string): { id: string } | undefined {
    const rows = this.db.sqlite.prepare(`select id from bound_sessions where provider=?
      and (conversation_ref=? or resume_conversation_ref=?) and should_restore=1 and status in ('starting','bound') limit 2`)
      .all(provider, nativeSessionId, nativeSessionId) as Array<{ id: string }>;
    return rows.length === 1 ? rows[0] : undefined;
  }

  /**
   * A structured assignment is alive while Console holds a restorable bound row for its thread. The thread loads on
   * demand (wake, recovery, selection), so a stopped or restarted provider process does not end the assignment, and
   * the pid of whichever hook last ran says nothing about it. Undefined when no such row exists (use the pid).
   */
  private structuredAssignmentAlive(provider: string, nativeSessionId: string): boolean | undefined {
    return this.structuredBinding(provider, nativeSessionId) ? true : undefined;
  }

  register(input: { provider: string; nativeSessionId: string; token: string; pid: number; cwd: string; consoleSessionId?: string; acceptsMessages?: boolean }): { enabled: boolean; assignmentId?: string } {
    // Assignment identity is independent of its launch directory. Announced scope
    // determines the repository activity views; it never grants editing permission.
    if (!this.settings.enabled) return { enabled: false };
    const start = processStart(input.pid);
    if (!start) throw new Error('Registration requires a live local process.');
    const tokenHash = digest(input.token);
    return this.db.sqlite.transaction(() => {
      const existing = this.db.sqlite.prepare('select id, token_hash from coordination_assignments where provider=? and native_session_id=?')
        .get(input.provider, input.nativeSessionId) as { id: string; token_hash: string } | undefined;
      const id = existing?.id ?? randomUUID();
      const now = new Date().toISOString();
      if (existing) {
        const previous = this.db.sqlite.prepare('select pid, process_start from coordination_assignments where id=?').get(id) as { pid: number; process_start: string };
        if (previous.pid !== input.pid && processStart(previous.pid) === previous.process_start) throw new Error('That provider session already has a live coordination owner.');
        if (existing.token_hash !== tokenHash) {
          // An interrupted client write may have lost the credential. Only the
          // original, still-running host process may repair that registration.
          if (previous.pid !== input.pid || previous.process_start !== start) throw new Error('Credential recovery requires the original live provider process.');
          this.db.sqlite.prepare('update coordination_assignments set token_hash=? where id=?').run(tokenHash, id);
          this.event(id, null, 'credential-recovered', 'Repaired the credential for the same live provider process; assignment and messages preserved.');
        }
        this.db.sqlite.prepare("update coordination_assignments set pid=?, process_start=?, status=case when status='finished' then status else 'active' end, last_seen_at=? where id=?").run(input.pid, start, now, id);
      } else {
        this.db.sqlite.prepare('insert into coordination_assignments values(?,?,?,?,?,?,?,?,?,?)')
          .run(id, input.provider, input.nativeSessionId, tokenHash, 'Assignment not yet described', 'active', input.pid, start, now, now);
      }
      if (input.acceptsMessages !== undefined) this.db.meta.set(sendOnlyKey(id), String(!input.acceptsMessages));
      const restorable = input.consoleSessionId
        ? this.db.sqlite.prepare('select 1 from bound_sessions where id=? and provider=? and should_restore=1').get(input.consoleSessionId, input.provider)
        : undefined;
      this.grants?.bindAssignment(id, restorable ? input.consoleSessionId : this.structuredSessionForThread(input.provider, input.nativeSessionId) ?? input.consoleSessionId, input.cwd);
      this.event(id, null, existing ? 'resumed' : 'started', existing ? 'Resumed; refresh current scope and unfinished changes.' : 'Session registered; awaiting assignment scope.');
      return { enabled: true, assignmentId: id };
    }).immediate();
  }

  authenticate(id: string, token: string): void {
    const row = this.db.sqlite.prepare('select token_hash from coordination_assignments where id=?').get(id) as { token_hash: string } | undefined;
    if (!row || row.token_hash !== digest(token)) throw new Error('Invalid coordination credential.');
  }

  agentIdentity(id: string): { kind: 'agent'; id: string; provider: string } {
    const assignment = this.assignment(id);
    return { kind: 'agent', id, provider: assignment.provider };
  }

  reconcileProcesses(): void {
    const rows = this.db.sqlite.prepare("select id, pid, process_start from coordination_assignments where status in ('active','waiting')")
      .all() as { id: string; pid: number; process_start: string }[];
    this.db.sqlite.transaction(() => {
      for (const row of rows) {
        if (processStart(row.pid) === row.process_start) continue;
        const assignment = this.db.sqlite.prepare('select provider, native_session_id as nativeSessionId from coordination_assignments where id=?')
          .get(row.id) as { provider: string; nativeSessionId: string };
        if (this.structuredAssignmentAlive(assignment.provider, assignment.nativeSessionId) === true) continue;
        this.db.sqlite.prepare("update coordination_assignments set status='disconnected' where id=?").run(row.id);
        this.event(row.id, null, 'disconnected', 'Process ended. Activity history remains available; inspect unfinished files before continuing work.');
        if (this.hasUnfinishedWork(row.id)) this.notifySupervisor(row.id, 'An unattended supervised worker disconnected.');
      }
    })();
    this.flushSupervisorHandoffs();
  }

  update(id: string, input: { description?: string; checkout?: string; summary?: string; status?: 'active' | 'waiting';
    continuation?: AssignmentContinuation; supervisorId?: string | null; task?: TaskInput; awaiting?: string | null } & MessageOptions) {
    const identity = input.checkout ? this.identity(input.checkout) : undefined;
    return this.db.sqlite.transaction(() => {
      const current = this.assignment(id);
      if (current.status === 'finished' && input.status !== 'active' && input.continuation !== 'unattended'
        && [input.description, input.checkout, input.summary, input.supervisorId,
          input.task, input.awaiting].every(value => value === undefined)) return { assignment: current };
      // Registration restores a process, not completed work. An explicit active
      // update (including a real human prompt) can begin another assignment.
      if ((current.status === 'finished' && input.status !== 'active') || current.status === 'disconnected') throw new Error('Resume this assignment before updating it.');
      if (input.supervisorId) {
        const visited = new Set([id]); let next: string | null = input.supervisorId;
        while (next) {
          if (visited.has(next)) throw new Error('Supervisor relationships cannot contain a cycle.');
          visited.add(next); const parent = this.assignment(next);
          if (parent.status === 'finished') throw new Error('A finished assignment cannot supervise work.');
          next = parent.supervisorId;
        }
      }
      if (input.continuation !== undefined || input.supervisorId !== undefined) {
        if (input.continuation !== undefined) setContinuation(this.db, id, input.continuation, input.supervisorId);
        else {
          const control = continuationControl(this.db, id);
          control.supervisorId = input.supervisorId!; control.revision++;
          saveContinuation(this.db, id, control);
        }
        this.event(id, null, 'continuation', `Continuation: ${input.continuation ?? current.continuation}; supervisor: ${input.supervisorId === undefined ? current.supervisorId ?? 'none' : input.supervisorId ?? 'none'}.`);
      }
      if (input.awaiting !== undefined) setAwaiting(this.db, id, input.awaiting);
      this.db.sqlite.prepare('update coordination_assignments set description=?, status=?, last_seen_at=? where id=?')
        .run(input.description ?? current.description, input.status ?? current.status, new Date().toISOString(), id);
      if (identity) this.db.sqlite.prepare(`insert into coordination_scopes values(?,?,?,?) on conflict(assignment_id,checkout) do update set summary=excluded.summary`)
        .run(id, identity.checkout, identity.repository, input.summary ?? 'Scope added');
      // Turn-start and turn-end status changes are state, not peer announcements.
      if (identity || input.summary !== undefined || input.description !== undefined) {
        this.event(id, identity?.checkout ?? null, 'update', input.summary ?? input.description ?? 'Scope added');
      }
      if (input.priority === 'P0') throw new Error('P0 interrupting messages are only allowed on action:send. Use P1, P2, or P3 for task updates, finish, and handoff.');
      if (input.task) {
        const task = updateTask(this.db, id, input.task);
        if (task.state === 'done') this.heartbeats.endForAssignment(id, 'task_done');
        if (task.state !== current.task?.state || (task.state === 'blocked' && task.actionNeeded !== current.task?.actionNeeded)) {
          if (task.state === 'done') {
            this.notifySupervisor(id, 'A supervised worker completed its task.', input);
            // Task state suppresses idle continuation. Preserve permission and
            // recovery controls so the supervisor can dispatch the next task.
          }
          if (task.state === 'blocked') this.notifySupervisor(id, `A supervised worker needs action: ${task.actionNeeded}`, input);
        }
      }
      this.requestWake?.();
      return { assignment: this.assignment(id) };
    }).immediate();
  }

  selfWake(id: string, input?: SelfWakeInput | null) {
    return this.db.sqlite.transaction(() => {
      const assignment = this.assignment(id);
      const existing = this.heartbeats.own(id);
      if (input === undefined) return { schedule: existing ? selfWakeView(existing) : null };
      if (input === null) {
        if (existing) this.heartbeats.end(existing.id, id, 'stopped');
        return { schedule: null };
      }
      if (assignment.status !== 'active' && assignment.status !== 'waiting') throw new Error('Resume this assignment before scheduling a wake.');
      if (assignment.continuation !== 'unattended' || peerWakePaused(this.db, id)
        || ['done', 'blocked'].includes(assignment.task?.state ?? '')) {
        throw new Error('Self-wake requires an unattended, unfinished assignment with automatic input enabled.');
      }
      if (['blocked', 'stalled', 'submitting'].includes(assignment.recovery?.status ?? '')) {
        throw new Error('Review the existing continuation recovery before scheduling a wake.');
      }
      const binding = this.structuredBinding(assignment.provider, assignment.nativeSessionId);
      if (!binding) throw new Error('Self-wake requires a unique, restorable Console conversation for this assignment.');
      if (existing) this.heartbeats.end(existing.id, id, 'replaced');
      const row = this.heartbeats.create({ kind: 'own', voice: 'agent', creator: id, assignmentId: id, sessionId: binding.id,
        intervalSeconds: input.intervalSeconds ?? 60, wakeAt: input.wakeAt ? Date.parse(input.wakeAt) : undefined,
        endsAt: input.endsAt ? Date.parse(input.endsAt) : null, prompt: input.objective });
      return { schedule: selfWakeView(row) };
    }).immediate();
  }

  heartbeat(id: string, input: AgentHeartbeatAction) {
    const caller = this.assignment(id);
    if (input.operation === 'list') {
      const offset = input.offset ?? 0;
      const list = this.heartbeats.listAgent(id, offset);
      return { heartbeats: list.slice(0, 20).map(agentHeartbeatView), nextOffset: list.length > 20 ? offset + 20 : null };
    }
    if (input.operation === 'stop') {
      const row = this.heartbeats.get(input.id);
      if (row?.voice !== 'agent' || (row.creator !== id && !(row.kind === 'own' && row.assignmentId === id))) {
        throw new Error('Heartbeat not found.');
      }
      return { stopped: this.heartbeats.end(row.id, id, 'stopped') };
    }
    const target = this.assignment(input.targetAssignmentId ?? id);
    if (caller.status === 'finished' || target.status === 'finished' || (target.id !== id && target.supervisorId !== id)) {
      throw new Error('Checker heartbeats require your unfinished assignment or a worker you currently supervise.');
    }
    if (!acceptsMessages(this.db, target.id)) throw new Error('The target cannot receive peer messages.');
    const binding = this.structuredBinding(target.provider, target.nativeSessionId);
    if (!binding) throw new Error('A unique, restorable Console conversation is required.');
    const row = this.heartbeats.create({ ...input, kind: 'checker', voice: 'agent', creator: id, assignmentId: target.id,
      sessionId: binding.id, endsAt: input.endsAt ? Date.parse(input.endsAt) : null });
    return { heartbeat: agentHeartbeatView(row) };
  }

  /** The wake is submitted in the same session lock as insertion. The normal peer tick never retries it. */
  enqueueHeartbeatPeer(run: HeartbeatRun, messageId: string, text: string, validFor: number): boolean {
    const recipient = run.assignmentId;
    if (!recipient || run.voice !== 'agent') return false;
    expireMessages(this.db);
    if (!acceptsMessages(this.db, recipient) || !hasInboxSpace(this.db, recipient, 'P1')) return false;
    const now = new Date().toISOString();
    this.db.sqlite.transaction(() => {
      this.db.sqlite.prepare(`insert or ignore into coordination_assignments
        (id,provider,native_session_id,token_hash,description,status,pid,process_start,started_at,last_seen_at)
        values (?,'codex',?,?,'Heartbeat checker','finished',0,'',?,?)`)
        .run(run.id, `heartbeat:${run.id}`, digest(randomUUID()), now, now);
      this.db.meta.set(sendOnlyKey(run.id), 'true');
      const body = `[Heartbeat checker; answer in your reply, it cannot receive messages] ${text}`;
      this.db.sqlite.prepare('insert into coordination_messages values(?,?,?,?,?,null,null)').run(messageId, run.id, recipient,
        body, now);
      setMessagePolicy(this.db, messageId, run.id, recipient, body, {
        origin: 'heartbeat', priority: 'P1', validFor,
        wakeReason: 'The scheduled review needs a response in this turn so the checker can finish its bounded review.',
      });
    }).immediate();
    return true;
  }

  closeInterruptedHeartbeatPeers(): void {
    const rows = this.db.sqlite.prepare(`select m.id from coordination_messages m join meta p on p.key='inbox-message:'||m.id
      where m.acknowledged_at is null and json_extract(p.value,'$.origin')='heartbeat'`).all() as Array<{ id: string }>;
    for (const row of rows) this.closeHeartbeatPeer(row.id);
  }

  heartbeatPeerSuppliedAt(messageId: string): string | undefined {
    return messagePolicy(this.db, messageId).suppliedAt;
  }

  closeHeartbeatPeer(messageId: string): void {
    this.db.sqlite.transaction(() => {
      const policy = messagePolicy(this.db, messageId);
      if (policy.origin !== 'heartbeat' || policy.acknowledgedAt || policy.expired) return;
      this.db.sqlite.prepare('delete from coordination_messages where id=?').run(messageId);
      this.db.sqlite.prepare('delete from meta where key=?').run(expiryKey(messageId, policy.expiresAt));
      const { wakeReason: _reason, ...receipt } = policy;
      this.db.meta.set(messagePolicyKey(messageId), JSON.stringify({ ...receipt, expired: true }));
    }).immediate();
  }

  agentStatus(id: string, directory?: string, offset = 0) {
    if (!this.settings.enabled) {
      return { enabled: false, assignment: null, peers: [], unscoped: false, totalPeerScopes: 0, nextOffset: null, pendingMessageCount: 0 };
    }
    expireMessages(this.db);
    this.reconcileProcesses();
    const current = this.assignment(id);
    const pendingMessageCount = (this.db.sqlite.prepare('select count(*) as n from coordination_messages where recipient_id=? and acknowledged_at is null').get(id) as { n: number }).n;
    const assignment = { id: current.id, provider: current.provider, status: current.status, description: compact(current.description, 160),
      continuation: current.continuation, supervisorId: current.supervisorId, awaiting: current.awaiting, recovery: current.recovery, task: current.task };
    // A checkout outside the pilot has no activity view, but the assignment and direct messages
    // still work. Say so explicitly; an empty "disabled" reply reads as "messaging is unavailable".
    if (directory && !this.eligible(directory)) {
      return { enabled: true, assignment, checkoutInPilot: false, note: OUTSIDE_PILOT_NOTE, peers: [], unscoped: false,
        totalPeerScopes: 0, nextOffset: null, pendingMessageCount };
    }
    const repositories = directory
      ? [checkoutIdentity(directory).repository]
      : (this.db.sqlite.prepare('select distinct repository from coordination_scopes where assignment_id=?').all(id) as Array<{ repository: string }>).map((row) => row.repository);
    // Before the first scope announcement, show live pilot work rather than an empty view.
    const repositoryFilter = repositories.length > 0 ? `and s.repository in (${repositories.map(() => '?').join(',')})` : '';
    const rows = this.db.sqlite.prepare(`select a.id, a.provider, a.status, a.description, a.last_seen_at as lastSeenAt,
      s.checkout, s.summary from coordination_assignments a join coordination_scopes s on s.assignment_id=a.id
      where a.id!=? and a.status in ('active','waiting') ${repositoryFilter}
      order by case a.status when 'active' then 0 else 1 end, a.last_seen_at desc, a.id, s.checkout`)
      .all(id, ...repositories) as Array<{ id: string; provider: string; status: string; description: string; lastSeenAt: string; checkout: string; summary: string }>;
    const peers: Array<{ id: string; provider: string; status: string; description: string; lastSeenAt: string; checkout: string; summary: string; acceptsMessages: boolean }> = [];
    for (const row of rows.slice(offset)) {
      const peer = { ...row, acceptsMessages: acceptsMessages(this.db, row.id), description: compact(row.description, 120), checkout: compact(row.checkout, 220), summary: compact(row.summary, 220) };
      if (JSON.stringify({ assignment, peers: [...peers, peer], totalPeerScopes: rows.length, pendingMessageCount }).length > 3400) break;
      peers.push(peer);
    }
    return { enabled: true, assignment, peers, unscoped: !directory && repositories.length === 0, totalPeerScopes: rows.length,
      nextOffset: offset + peers.length < rows.length ? offset + peers.length : null, pendingMessageCount };
  }

  private sendReceipt(message: Pick<CoordinationMessage, 'id' | 'recipientId' | 'suppliedAt' | 'acknowledgedAt'>): CoordinationSendReceipt {
    const { priority, expiresAt, expired, acknowledgedAt } = messagePolicy(this.db, message.id);
    const policy = { priority, expiresAt };
    const assignment = this.assignment(message.recipientId);
    const owner = this.db.sqlite.prepare('select pid, process_start from coordination_assignments where id=?')
      .get(message.recipientId) as { pid: number; process_start: string };
    const structuredAlive = this.structuredAssignmentAlive(assignment.provider, assignment.nativeSessionId);
    const alive = structuredAlive ?? (Boolean(owner.process_start) && processStart(owner.pid) === owner.process_start);
    // Native conversation IDs are the providers' authoritative Console refs.
    // A pending Console row can already carry its resumable native ref.
    const sessions = this.db.sqlite.prepare(`select is_working, manual_suspended_at, pressure_suspended_at from bound_sessions
      where provider=? and should_restore=1 and status in ('starting','bound')
      and (conversation_ref=? or resume_conversation_ref=?) limit 2`)
      .all(assignment.provider, assignment.nativeSessionId, assignment.nativeSessionId) as Array<{
        is_working: number; manual_suspended_at: string | null; pressure_suspended_at: string | null;
      }>;
    const session = sessions.length === 1 ? sessions[0] : undefined;
    const hasBinding = this.db.sqlite.prepare('select 1 from bound_sessions where provider=? and (conversation_ref=? or resume_conversation_ref=?) limit 1')
      .get(assignment.provider, assignment.nativeSessionId, assignment.nativeSessionId);
    const stopped = !alive || (!session && Boolean(hasBinding)) || Boolean(session?.manual_suspended_at || session?.pressure_suspended_at);
    const status = stopped ? 'stopped' : (session ? Boolean(session.is_working) : assignment.status === 'active') ? 'working' : 'idle';
    const recipient: CoordinationSendReceipt['recipient'] = { status, assignmentStatus: assignment.status,
      supervisorId: assignment.supervisorId, acceptsMessages: acceptsMessages(this.db, assignment.id), provider: assignment.provider, lastSeenAt: assignment.lastSeenAt,
      resumableInConsole: Boolean(session) };
    if (message.acknowledgedAt || acknowledgedAt) return { id: message.id, ...policy, queued: false, recipient, delivery: 'acknowledged', note: 'Recipient acknowledged receipt; this does not prove agreement or completed work.' };
    if (expired) return { id: message.id, ...policy, queued: false, recipient, delivery: 'expired', note: 'Message expired before acknowledgement; its pending content was deleted. Do not retry the same message.' };
    if (!recipient.acceptsMessages) return { id: message.id, ...policy, queued: true, recipient, delivery: 'on_resume',
      note: 'Historical message retained, but this participant is send-only and has no inbox reader. Reassign any work to an agent; retrying cannot make this service read it.' };
    if (peerWakePaused(this.db, assignment.id) && status !== 'working') {
      const details = this.db.meta.get(peerWakePauseDetailsKey(assignment.id));
      const reason = details ? (JSON.parse(details) as AutomaticInputPause).reason : 'The original pause reason was not captured.';
      return { id: message.id, ...policy, queued: true, recipient, delivery: 'on_resume',
        note: `Queued, not received. Automatic input is paused: ${reason} Peer wake resumes after the next accepted human turn. ${assignment.status === 'finished' ? `This assignment is finished; new work needs a live owner.${assignment.supervisorId ? ` Contact supervisor ${assignment.supervisorId}.` : ''}` : ''}`.trim() };
    }
    if (message.suppliedAt) return { id: message.id, ...policy, queued: true, recipient, delivery: 'offered', note: 'Offered to the recipient runtime; not yet acknowledged. Unacknowledged messages may be offered again.' };
    const attemptText = this.db.meta.get(peerWakeFollowupKey(message.id)) ?? this.db.meta.get(peerWakeAttemptKey(message.id));
    if (attemptText) {
      const attempt = JSON.parse(attemptText) as PeerWakeAttempt;
      return { id: message.id, ...policy, queued: true, recipient,
        delivery: attempt.status === 'submitted' ? 'wake_started' : attempt.status === 'deferred' ? 'wake_pending' : 'wake_blocked',
        note: attempt.status === 'submitted' ? 'A coordination response turn was started; receipt still requires acknowledgement.'
          : attempt.status === 'deferred' ? `Wake deferred before submission: ${attempt.reason}. Console will recheck the delivery guards; the message remains queued.`
          : `Automatic wake was not confirmed and will not be replayed: ${attempt.reason ?? 'submission was interrupted'}. The message remains in the inbox.` };
    }
    const interruptText = this.db.meta.get(peerInterruptAttemptKey(message.id));
    if (interruptText) {
      const attempt = JSON.parse(interruptText) as PeerInterruptAttempt;
      if (attempt.status === 'interrupting' || attempt.status === 'interrupted') {
        return { id: message.id, ...policy, queued: true, recipient, delivery: 'interrupt_started',
          note: 'Requested an immediate interrupt of the recipient\'s active turn to deliver this urgent P0 message; a coordination response turn will follow as soon as the turn stops. Receipt still requires acknowledgement.' };
      }
      if (attempt.status === 'failed') {
        return { id: message.id, ...policy, queued: true, recipient, delivery: status === 'working' ? 'next_step' : 'wake_pending',
          note: `Could not interrupt the recipient's active turn (${attempt.reason ?? 'interrupt failed'}). The urgent P0 message remains queued for the next hook or wake after the current turn ends.` };
      }
    }
    if (priority === 'P3') return { id: message.id, ...policy, queued: true, recipient, delivery: 'mailbox',
      note: 'P3 awareness mail. No wake or direct body injection; a fifteen-minute new-mail notice is offered during an existing turn. The recipient chooses when to fetch it.' };
    if (isInterruptPriority(priority) && this.requestWake && session && status === 'working') {
      if (peerWakePaused(this.db, assignment.id)) {
        const details = this.db.meta.get(peerWakePauseDetailsKey(assignment.id));
        const reason = details ? (JSON.parse(details) as AutomaticInputPause).reason : 'The original pause reason was not captured.';
        return { id: message.id, ...policy, queued: true, recipient, delivery: 'next_step',
          note: `Queued, not received. Automatic interruption is paused: ${reason} Expected at the next supported tool or session hook.` };
      }
      return { id: message.id, ...policy, queued: true, recipient, delivery: 'interrupt_pending',
        note: 'Queued to interrupt the recipient\'s active turn immediately and deliver this urgent P0 message. Stop, pending human questions, queued human input and resource limits still apply.' };
    }
    if ((isWakePriority(priority) || dispatchEligible(this.db, message.id)) && this.requestWake && session && status !== 'working') {
      return { id: message.id, ...policy, queued: true, recipient, delivery: 'wake_pending',
        note: 'Queued for a guarded wake and batched delivery. Stop, interactive prompts and resource limits still apply.' };
    }
    const delivery = status === 'stopped' ? 'on_resume' : status === 'idle' ? 'next_turn' : 'next_step';
    const note = status === 'stopped'
      ? `Queued, not received. ${assignment.status === 'finished' ? 'This assignment is finished. ' : ''}${session ? 'A resumable Console binding exists; reopening it may deliver the message.' : 'No unique resumable Console binding exists; delivery requires a human resume.'} No process was started. The message is retained. ${assignment.supervisorId ? `For reassignment, contact supervisor ${assignment.supervisorId}.` : 'New work needs a live owner; retained messages do not reassign it.'}`
      : status === 'idle' ? 'Queued, not received. The live recipient is idle; delivery waits for its next turn. No turn was started.'
        : 'Queued, not received. Expected at the next supported tool or session hook; a long-running tool can delay delivery.';
    return { id: message.id, ...policy, queued: true, recipient, delivery, note };
  }

  send(id: string, input: { id: string; recipientId: string; text: string } & MessageOptions): CoordinationSendReceipt {
    this.assignment(input.recipientId);
    expireMessages(this.db);
    const stored = this.db.meta.get(messagePolicyKey(input.id));
    if (stored) {
      if (messagePolicy(this.db, input.id).hash !== messageHash(id, input.recipientId, input.text)) throw new Error('Message ID already used for different content.');
      const existing = this.db.sqlite.prepare(`select ${messageColumns} from coordination_messages where id=?`).get(input.id) as CoordinationMessage | undefined;
      return this.sendReceipt(existing ?? { id: input.id, recipientId: input.recipientId, suppliedAt: null, acknowledgedAt: null });
    }
    validateMessageOptions(input);
    if (!acceptsMessages(this.db, input.recipientId)) throw Object.assign(
      new Error('Recipient is a send-only service without an inbox reader. Send requests to a coordinating agent instead.'), { code: 'recipient_send_only' });
    if (!hasInboxSpace(this.db,input.recipientId,input.priority)) throw Object.assign(
      new Error('Recipient inbox is full; wait for acknowledgements or message expiry.'), { code: 'recipient_inbox_full' });
    this.db.sqlite.transaction(() => {
      this.db.sqlite.prepare('insert into coordination_messages values(?,?,?,?,?,null,null)').run(input.id, id, input.recipientId, input.text, new Date().toISOString());
      setMessagePolicy(this.db, input.id, id, input.recipientId, input.text, input);
    })();
    if (isWakePriority(input.priority)) this.requestWake?.();
    return this.sendReceipt({ id: input.id, recipientId: input.recipientId, suppliedAt: null, acknowledgedAt: null });
  }

  acknowledge(id: string, messages: string[]) {
    const acknowledged: string[] = [], expiredUnread: string[] = [];
    this.db.sqlite.transaction(() => {
      expireMessages(this.db);
      for (const message of messages) {
        const policyText = this.db.meta.get(messagePolicyKey(message));
        const policy = policyText ? messagePolicy(this.db, message) : undefined;
        if (!policy || policy.recipientId !== id) throw new Error('Only the recipient can acknowledge a supplied message.');
        if (policy.expired && !policy.suppliedAt) { expiredUnread.push(message); continue; }
        const timestamp = new Date().toISOString();
        const result = this.db.sqlite.prepare('update coordination_messages set acknowledged_at=coalesce(acknowledged_at,?) where id=? and recipient_id=? and supplied_at is not null')
          .run(timestamp, message, id);
        if (!result.changes && (!policy.expired || !policy.suppliedAt)) throw new Error('Message has not been supplied. Read it before acknowledging.');
        this.db.meta.set(messagePolicyKey(message), JSON.stringify({ ...policy, acknowledgedAt: policy.acknowledgedAt ?? timestamp }));
        this.db.sqlite.prepare('delete from meta where key=?').run(expiryKey(message, policy.expiresAt));
        acknowledged.push(message);
      }
    })();
    this.flushSupervisorHandoffs();
    return { acknowledged, expiredUnread };
  }

  private messageChannel(message: Pick<CoordinationMessage, 'senderId' | 'recipientId'>): 'supervisor' | 'worker' | 'peer' {
    if (continuationControl(this.db, message.recipientId).supervisorId === message.senderId) return 'supervisor';
    if (continuationControl(this.db, message.senderId).supervisorId === message.recipientId) return 'worker';
    return 'peer';
  }

  taskBoard(id: string, offset = 0) {
    const workers = (this.db.sqlite.prepare(`select ${assignmentColumns} from coordination_assignments order by last_seen_at desc`).all() as CoordinationAssignment[])
      .filter(row => continuationControl(this.db, row.id).supervisorId === id);
    return { assignment: this.assignment(id), workers: workers.slice(offset, offset + 20).map(row => this.assignment(row.id)),
      nextOffset: offset + 20 < workers.length ? offset + 20 : null };
  }

  dispatch(id: string, input: { id: string; recipientId: string; expectedTaskRevision: number; task?: TaskInput }) {
    expireMessages(this.db);
    return this.db.sqlite.transaction(() => {
      const priorDispatch = this.db.meta.get(`task-dispatch:${input.id}`);
      const fingerprint = digest(JSON.stringify([id, input.recipientId, input.expectedTaskRevision, input.task ?? null]));
      if (priorDispatch) {
        if (JSON.parse(priorDispatch).fingerprint !== fingerprint) throw new Error('Dispatch ID already used for different content.');
        const existing = this.db.sqlite.prepare(`select ${messageColumns} from coordination_messages where id=?`).get(input.id) as CoordinationMessage | undefined;
        return this.sendReceipt(existing ?? { id: input.id, recipientId: input.recipientId, suppliedAt: null, acknowledgedAt: null });
      }
      const worker = this.assignment(input.recipientId), control = continuationControl(this.db, input.recipientId);
      if (worker.supervisorId !== id) throw new Error('Only the declared supervisor can dispatch this worker.');
      if (this.assignment(id).status === 'finished' || worker.status === 'finished' || worker.continuation !== 'unattended'
        || control.awaiting || ['blocked', 'stalled'].includes(control.recovery?.status ?? '') || peerWakePaused(this.db, worker.id)) {
        throw new Error('Worker dispatch is paused. Preserve Stop, pending decisions, external waits and blocked/stalled recovery; resolve them through their existing owner.');
      }
      if ((worker.task?.revision ?? 0) !== input.expectedTaskRevision) throw new Error('Task revision changed. Read the task board before dispatching.');
      const task = updateTask(this.db, worker.id, { ...input.task, state: 'working' });
      // A new ID cannot activate the same unchanged task twice.
      const revisionKey = `task-dispatched:${worker.id}:${task.revision}`;
      if (this.db.meta.get(revisionKey)) throw new Error('This task revision was already dispatched. Use the original receipt; do not restart or resend.');
      if (!acceptsMessages(this.db, worker.id) || !hasInboxSpace(this.db, worker.id, 'P2')) throw new Error('Worker inbox is unavailable or full.');
      const text = `Supervisor task dispatch revision ${task.revision}, within existing human authority. Deliver: ${compact(task.deliverable, 200)}\nDone when: ${compact(task.doneWhen, 200)}\nEvidence: ${compact(task.evidencePath, 400)}\nRead the current task board. Ignore this command if its revision is no longer current. Preserve pending human decisions and permissions.`;
      this.db.sqlite.prepare('insert into coordination_messages values(?,?,?,?,?,null,null)').run(input.id, id, worker.id, text, new Date().toISOString());
      setMessagePolicy(this.db, input.id, id, worker.id, text, { priority: 'P2', validFor: 604800, origin: 'dispatch' });
      this.db.meta.set(`task-dispatch:${input.id}`, JSON.stringify({ fingerprint, taskRevision: task.revision }));
      this.db.meta.set(revisionKey, input.id);
      this.event(id, null, 'task-dispatch', `Dispatched task revision ${task.revision} to ${worker.id}.`);
      this.requestWake?.();
      return this.sendReceipt({ id: input.id, recipientId: worker.id, suppliedAt: null, acknowledgedAt: null });
    }).immediate();
  }

  private inbox(id: string, includeAwareness: boolean, supply: boolean) {
    expireMessages(this.db);
    const digestDue = Date.now() - Number(this.db.meta.get(`supervisor-digest:${id}`) ?? 0) >= MAIL_NOTICE_INTERVAL_MS;
    const digestMembers = new Set<string>(JSON.parse(this.db.meta.get(`supervisor-digest-members:${id}`) ?? '[]'));
    const available = (this.db.sqlite.prepare(`select ${messageColumns} from coordination_messages where recipient_id=? and acknowledged_at is null
      and (supplied_at is null or supplied_at<?) order by created_at,id`).all(id, new Date(Date.now() - 60_000).toISOString()) as CoordinationMessage[])
      .map(m => ({ ...withMessagePolicy(this.db, m), channel: this.messageChannel(m) }));
    const urgentBatch = available.some(m => isWakePriority(m.priority));
    const messages = available.filter(m => includeAwareness || (m.priority !== 'P3' && (isWakePriority(m.priority) || m.channel !== 'worker'
        || digestDue || urgentBatch || (!m.suppliedAt && digestMembers.has(m.id)))))
      .sort((a,b) => a.priority.localeCompare(b.priority) || a.createdAt.localeCompare(b.createdAt));
    const ownGrants = this.grants?.grantsFor(id).map(grant => grant.id);
    const batch = messages.slice(0, 20).map(message => ownGrants ? { ...message,
      grantIds: ownGrants.filter(grantId => this.grants!.grantsFor(message.senderId).some(grant => grant.id === grantId)) } : message);
    if (supply && (digestDue || urgentBatch) && batch.some(m => m.channel === 'worker' && m.priority === 'P2')) {
      this.db.meta.set(`supervisor-digest:${id}`, String(Date.now()));
      this.db.meta.set(`supervisor-digest-members:${id}`, JSON.stringify(messages.filter(m => m.channel === 'worker' && m.priority === 'P2').map(m => m.id)));
    }
    if (supply) for (const message of batch) {
      const timestamp=new Date().toISOString();
      this.db.sqlite.prepare('update coordination_messages set supplied_at=? where id=?').run(timestamp,message.id);
      const policy=messagePolicy(this.db,message.id);
      this.db.meta.set(messagePolicyKey(message.id),JSON.stringify({...policy,suppliedAt:policy.suppliedAt ?? timestamp}));
    }
    const count = this.db.sqlite.prepare(`select m.id from coordination_messages m where recipient_id=? and acknowledged_at is null`).all(id) as Array<{ id: string }>;
    return { messages: batch, pendingMessageCount: count.filter(m => includeAwareness || messagePolicy(this.db,m.id).priority !== 'P3').length,
      hasMore: messages.length > batch.length };
  }

  poll(id: string, supply = true) {
    return this.db.sqlite.transaction(() => {
      const current = this.assignment(id);
      this.db.sqlite.prepare('update coordination_assignments set last_seen_at=? where id=?').run(new Date().toISOString(), id);
      const inbox = this.inbox(id, false, supply);
      return { assignment: this.assignment(current.id), ...inbox, mailNotice: this.board.mailNotice(id, supply), continuationPolicy: CONTINUATION_POLICY,
        grantPolicy: this.grants ? GRANT_POLICY : undefined,
        authority: this.grants?.authorityFor(id), latestHumanInput: this.grants?.latestHumanInput(id) };
    }).immediate();
  }

  mail(id: string) {
    this.assignment(id);
    return this.db.sqlite.transaction(() => this.inbox(id, true, true)).immediate();
  }

  history(id: string, directory: string, offset = 0) {
    this.assignment(id);
    const identity = this.identity(directory);
    const filter = `exists(select 1 from coordination_scopes s where s.repository=? and s.assignment_id=e.assignment_id
      and (e.checkout is null or s.checkout=e.checkout))`;
    const totalEvents = (this.db.sqlite.prepare(`select count(*) as n from coordination_events e where ${filter}`)
      .get(identity.repository) as { n: number }).n;
    const events = this.db.sqlite.prepare(`select ${eventColumns} from coordination_events e where ${filter}
      order by seq desc limit 10 offset ?`).all(identity.repository, offset) as CoordinationEvent[];
    return { repository: identity.repository, events, totalEvents,
      nextOffset: offset + events.length < totalEvents ? offset + events.length : null };
  }

  handoff(id: string, successorId: string, summary: string, options: MessageOptions = {}) {
    return this.db.sqlite.transaction(() => {
      const previous = this.db.meta.get(`assignment-successor:${id}`);
      if (previous) {
        if (previous !== successorId) throw new Error('Assignment already handed off to a different successor.');
        return { handedOff: true, successorId };
      }
      if (id === successorId || this.assignment(id).status === 'finished' || this.assignment(successorId).status === 'finished')
        throw new Error('Handoff requires two distinct unfinished assignments.');
      if (!this.grants) throw new Error('Grant service is unavailable.');
      if (options.priority === 'P0') throw new Error('P0 interrupting messages are only allowed on action:send. Use P1, P2, or P3 for task updates, finish, and handoff.');
      validateMessageOptions(options);
      const grantIds = this.grants.handoff(id, successorId);
      // Preserve waits, Stop, recovery and continuation permission while moving supervision.
      const workers = this.db.sqlite.prepare("select id from coordination_assignments where status!='finished' and id!=?").all(id) as Array<{ id: string }>;
      for (const worker of workers) {
        const control = continuationControl(this.db, worker.id);
        if (control.supervisorId !== id) continue;
        saveContinuation(this.db, worker.id, { ...control, supervisorId: worker.id === successorId ? null : successorId, revision: control.revision + 1 });
      }
      this.send(id, { id: randomUUID(), recipientId: successorId, text: `Assignment handoff from ${id}: ${summary}. Active finish-bound grants transferred: ${grantIds.join(', ') || 'none'}. Review their existing scope and limits with agent_grants list.`, priority: options.priority ?? 'P2', validFor: options.validFor ?? 604800, wakeReason: options.wakeReason });
      this.db.meta.set(`assignment-successor:${id}`, successorId);
      this.event(successorId, null, 'updated', `Handoff from ${id}: ${summary}. Transferred grants: ${grantIds.join(', ') || 'none'}.`);
      this.finish(id, summary, options, successorId);
      return { handedOff: true, successorId, grantIds };
    }).immediate();
  }

  finish(id: string, summary: string, options: MessageOptions = {}, notifiedSupervisorId?: string) {
    return this.db.sqlite.transaction(() => {
      const current = this.assignment(id);
      this.heartbeats.endForAssignment(id, 'assignment_finished');
      if (current.status === 'finished') return { finished: true };
      if (options.priority === 'P0') throw new Error('P0 interrupting messages are only allowed on action:send. Use P1, P2, or P3 for task updates, finish, and handoff.');
      if (current.supervisorId && current.task?.state !== 'done') validateMessageOptions(options);
      setContinuation(this.db, id, 'waiting_for_input');
      this.db.sqlite.prepare("update coordination_assignments set status='finished' where id=?").run(id);
      this.grants?.expireForAssignment(id);
      this.event(id, null, 'finished', summary);
      if (current.task) updateTask(this.db, id, { state: 'done' });
      if (current.task?.state !== 'done' && current.supervisorId !== notifiedSupervisorId) this.notifySupervisor(id, 'A supervised worker completed its assignment.', options);
      return { finished: true };
    }).immediate();
  }

  /**
   * Closes assignments whose agent disconnected at least a week ago and whose chat is no longer open. Each one
   * otherwise stays in every wake pass and grant check forever (1,927 such rows on 2026-11-21). This is not
   * completion: the supervisor is not told and the task keeps its state. Finish-bound grants expire, as on any
   * finish. A resumed agent sets status active to continue. Returns the number closed.
   */
  retireStaleAssignments(now: number, limit: number): number {
    const cutoff = new Date(now - STALE_ASSIGNMENT_MS).toISOString();
    const candidates = this.db.sqlite.prepare(`select id, provider, native_session_id as nativeSessionId from coordination_assignments
      where status='disconnected' and last_seen_at<? order by last_seen_at`).all(cutoff) as Array<{ id: string; provider: string; nativeSessionId: string }>;
    if (!candidates.length) return 0;
    // Read open chats and latest activity once; per-row lookups scan unindexed columns (about 60 s for 1,900 rows).
    const open = new Set<string>(), openSessions = new Set<string>();
    for (const row of this.db.sqlite.prepare(`select id, provider, conversation_ref as ref, resume_conversation_ref as resumeRef
      from bound_sessions where should_restore=1 and status!='ended'`).all() as Array<{ id: string; provider: string; ref: string; resumeRef: string | null }>) {
      openSessions.add(row.id);
      open.add(`${row.provider}\0${row.ref}`);
      if (row.resumeRef) open.add(`${row.provider}\0${row.resumeRef}`);
    }
    // An assignment can also be tied to its chat by the Console session it registered from.
    for (const row of this.db.sqlite.prepare("select key, value from meta where key like 'console-session:%'").all() as Array<{ key: string; value: string }>) {
      if (openSessions.has(row.value)) open.add(`assignment\0${row.key.slice('console-session:'.length)}`);
    }
    const latest = new Map((this.db.sqlite.prepare('select assignment_id as id, max(timestamp) as last from coordination_events group by assignment_id')
      .all() as Array<{ id: string; last: string }>).map((row) => [row.id, row.last]));
    const ids = candidates
      .filter((row) => !open.has(`${row.provider}\0${row.nativeSessionId}`) && !open.has(`assignment\0${row.id}`) && (latest.get(row.id) ?? '') < cutoff)
      .slice(0, limit).map((row) => row.id);
    if (!ids.length) return 0;
    return this.db.sqlite.transaction(() => {
      const finish = this.db.sqlite.prepare("update coordination_assignments set status='finished' where id=? and status='disconnected'");
      const closed = ids.filter((id) => finish.run(id).changes > 0);
      for (const id of closed) {
        this.heartbeats.endForAssignment(id, 'assignment_finished');
        setContinuation(this.db, id, 'waiting_for_input');
        this.event(id, null, 'finished', STALE_ASSIGNMENT_NOTE);
      }
      this.grants?.expireForAssignments(closed);
      return closed.length;
    }).immediate();
  }

  disconnect(id: string) {
    const status = this.assignment(id).status;
    if (status !== 'finished' && status !== 'disconnected') {
      this.db.sqlite.prepare("update coordination_assignments set status='disconnected' where id=?").run(id);
      this.event(id, null, 'disconnected', 'Session ended; activity history retained.');
      if (this.hasUnfinishedWork(id)) this.notifySupervisor(id, 'An unattended supervised worker disconnected.');
    }
    return { disconnected: true };
  }

  snapshot(directory?: string): CoordinationSnapshot {
    if (!this.settings.enabled || (directory && !this.eligible(directory))) return { enabled: false, assignments: [], scopes: [], events: [], messages: [], pendingMessageCount: 0 };
    expireMessages(this.db);
    this.reconcileProcesses();
    const repository = directory ? checkoutIdentity(directory).repository : undefined;
    // Resolve the repository's assignments first (indexed), so only those rows are expanded
    // and the message queries never scan the whole message history (2026-11-01: each poll
    // took ~3 s and stalled every hook and tool call).
    const scopes = (repository
      ? this.db.sqlite.prepare(`select ${scopeColumns} from coordination_scopes where repository=?`).all(repository)
      : this.db.sqlite.prepare(`select ${scopeColumns} from coordination_scopes`).all()) as CoordinationScope[];
    const scopedIds = repository ? new Set(scopes.map((scope) => scope.assignmentId)) : undefined;
    const assignments = (this.db.sqlite.prepare(`select ${assignmentColumns} from coordination_assignments order by started_at desc`).all() as CoordinationAssignment[])
      .filter((assignment) => !scopedIds || scopedIds.has(assignment.id))
      .map((assignment) => this.assignment(assignment.id));
    const ids = new Set(assignments.map((a) => a.id));
    const repositoryFilter = repository ?? null;
    const scopedAssignments = '(select assignment_id from coordination_scopes where repository=?)';
    const messageFilter = `(? is null or m.sender_id in ${scopedAssignments} or m.recipient_id in ${scopedAssignments})`;
    const filterArgs = [repositoryFilter, repositoryFilter, repositoryFilter];
    const pending = this.db.sqlite.prepare(`select count(*) as count from coordination_messages m
      where acknowledged_at is null and ${messageFilter}`).get(...filterArgs) as { count: number };
    // Unacknowledged first, then acknowledged, newest first: the same order as before, each
    // half served by its own index instead of sorting the whole table.
    const unacknowledged = this.db.sqlite.prepare(`select ${messageColumns} from coordination_messages m
      where acknowledged_at is null and ${messageFilter} order by created_at desc, rowid desc limit 50`)
      .all(...filterArgs) as CoordinationMessage[];
    const acknowledged = unacknowledged.length >= 50 ? [] : this.db.sqlite.prepare(`select ${messageColumns} from coordination_messages m
      where acknowledged_at is not null and ${messageFilter} order by created_at desc, rowid desc limit ?`)
      .all(...filterArgs, 50 - unacknowledged.length) as CoordinationMessage[];
    return {
      enabled: this.settings.enabled, assignments,
      scopes: scopes.filter((s) => ids.has(s.assignmentId)),
      events: this.db.sqlite.prepare(`select ${eventColumns} from coordination_events e where
        (? is null or exists(select 1 from coordination_scopes s where s.repository=? and s.assignment_id=e.assignment_id))
        order by seq desc limit 50`).all(repositoryFilter, repositoryFilter) as CoordinationEvent[],
      messages: [...unacknowledged, ...acknowledged].map(m => ({ ...withMessagePolicy(this.db,m), channel: this.messageChannel(m) })),
      pendingMessageCount: pending.count,
    };
  }

  private hasUnfinishedWork(id: string): boolean {
    const assignment = this.assignment(id);
    return assignment.continuation === 'unattended' && assignment.task?.state !== 'done';
  }

  private notifySupervisor(id: string, reason: string, options: MessageOptions = {}): void {
    options = { priority: options.priority ?? 'P2', validFor: options.validFor ?? 604800, wakeReason: options.wakeReason };
    const control = continuationControl(this.db, id);
    if (!control.supervisorId) return;
    const event = this.db.sqlite.prepare('select coalesce(max(seq),0) as seq from coordination_events where assignment_id=?')
      .get(id) as { seq: number };
    const parent = this.db.sqlite.prepare('select status from coordination_assignments where id=?').get(control.supervisorId) as { status: string } | undefined;
    if (!parent) return;
    const key = `supervisor-handoff:${id}:${event.seq}:${assignmentTask(this.db, id)?.revision ?? 0}:${reason}`;
    if (!this.db.meta.get(key)) {
      const messageId = randomUUID(), timestamp = new Date().toISOString();
      const headline = `${compact(reason, 300)} Worker ${id}: ${compact(this.assignment(id).description, 120)}`;
      const result = this.db.sqlite.prepare(`select seq, checkout, kind, text from coordination_events
        where assignment_id=? and kind in ('update','finished') order by seq desc limit 1`)
        .get(id) as { seq: number; checkout: string | null; kind: string; text: string } | undefined;
      const location = result?.checkout ? `; checkout ${compact(result.checkout, 220)}` : '';
      const task = assignmentTask(this.db, id);
      const detail = task ? `\nTask: ${compact(task.deliverable, 200)}\nDone when: ${compact(task.doneWhen, 200)}\nEvidence: ${compact(task.evidencePath, 400)}\nState: ${task.state}` : '';
      const text = (result?.text.trim()
        ? `${headline}\n${result.kind === 'finished' ? 'Final summary' : 'Latest update'} (activity event ${result.seq}${location}):\n${compact(result.text.trim(), 600)}`
        : headline) + detail;
      // A handoff needs an acknowledged inbox identity even when its parent is
      // waiting_for_input. Continuation signals alone disappear on a pause.
      const blocked = !hasInboxSpace(this.db,control.supervisorId,options.priority);
      this.db.meta.set(key, JSON.stringify({ messageId, recipientId: control.supervisorId, workerId: id, timestamp, text,
        ...(blocked ? { blockedReason: 'The supervisor inbox is full.' } : {}) }));
      setMessagePolicy(this.db, messageId, id, control.supervisorId, text, {...options,origin:'handoff'});
      if (!blocked) {
        this.db.sqlite.prepare('insert into coordination_messages values(?,?,?,?,?,null,null)')
          .run(messageId, id, control.supervisorId, text, timestamp);
      }
    }
    if (isWakePriority(options.priority)) this.requestWake?.();
  }

  private flushSupervisorHandoffs(): void {
    expireMessages(this.db);
    const rows = this.db.sqlite.prepare(`select key,value from meta where ${BLOCKED_SUPERVISOR_HANDOFF_SQL}`)
      .all() as Array<{ key: string; value: string }>;
    for (const row of rows) {
      const handoff = JSON.parse(row.value) as { messageId: string; recipientId: string; workerId: string; timestamp: string; text: string; blockedReason?: string };
      const parent = this.db.sqlite.prepare('select status from coordination_assignments where id=?').get(handoff.recipientId) as { status: string } | undefined;
      if (!parent) continue;
      if (!hasInboxSpace(this.db,handoff.recipientId,messagePolicy(this.db,handoff.messageId).priority)) continue;
      this.db.sqlite.transaction(() => {
        this.db.sqlite.prepare('insert into coordination_messages values(?,?,?,?,?,null,null)')
          .run(handoff.messageId, handoff.workerId, handoff.recipientId, handoff.text, handoff.timestamp);
        delete handoff.blockedReason;
        this.db.meta.set(row.key, JSON.stringify(handoff));
      })();
      this.requestWake?.();
    }
  }
}
