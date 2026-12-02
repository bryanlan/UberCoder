import { randomUUID } from 'node:crypto';
import type { AppDatabase } from '../db/database.js';

export type HeartbeatKind = 'own' | 'checker' | 'static';
export type HeartbeatVoice = 'agent' | 'owner';
type State = 'scheduled' | 'running' | 'ended' | 'failed';

export interface HeartbeatInput {
  kind: HeartbeatKind;
  sessionId: string;
  assignmentId: string | null;
  creator: string;
  voice: HeartbeatVoice;
  intervalSeconds: number;
  endsAt?: number | null;
  endOnFinish?: boolean;
  maxRounds?: number;
  role?: string;
  prompt: string;
  skipNoActivity?: boolean;
  /** A one-time wake at this exact time instead of a recurring cadence. */
  wakeAt?: number;
}

export interface Heartbeat extends Omit<Required<HeartbeatInput>, 'endOnFinish' | 'maxRounds' | 'role' | 'skipNoActivity' | 'wakeAt'> {
  id: string;
  once: 0 | 1;
  endOnFinish: 0 | 1;
  maxRounds: number | null;
  role: string | null;
  skipNoActivity: 0 | 1;
  anchorAt: number;
  nextFireAt: number;
  state: State;
  lastFireAt: number | null;
  lastDeliveredAt: number | null;
  lastFinishedAt: number | null;
  lastOutcome: string | null;
  lastSkipReason: string | null;
  runId: string | null;
}

export interface HeartbeatRun extends Heartbeat { state: 'running'; runId: string }

const fields = `id,kind,target_session_id as sessionId,target_assignment_id as assignmentId,creator,voice,
  interval_s as intervalSeconds,anchor_at as anchorAt,next_fire_at as nextFireAt,ends_at as endsAt,
  end_on_finish as endOnFinish,max_rounds as maxRounds,role,prompt,skip_no_activity as skipNoActivity,once,
  state,last_fire_at as lastFireAt,last_delivered_at as lastDeliveredAt,last_finished_at as lastFinishedAt,last_outcome as lastOutcome,last_skip_reason as lastSkipReason,run_id as runId`;

export function nextSlot(anchor: number, intervalSeconds: number, now: number, random: () => number): { anchor: number; at: number } {
  const interval = intervalSeconds * 1000;
  // Keep the schedule's phase. After a delay, jump directly to the first slot
  // whose full jitter window is ahead of now.
  const next = anchor + Math.max(1, Math.floor((now - anchor + interval * 0.15) / interval) + 1) * interval;
  return { anchor: next, at: next + Math.round((random() * 0.3 - 0.15) * interval) };
}

/** The reason a schedule is refused, or null. Every first run must land before `endsAt`, at the latest jitter. */
export function scheduleEndError(endsAt: number | null | undefined, intervalSeconds: number, now: number): string | null {
  if (endsAt == null) return null;
  if (!Number.isFinite(endsAt) || endsAt <= now) return 'endsAt must be in the future.';
  return endsAt <= now + intervalSeconds * 1150 ? 'endsAt is before the first run could happen; move it later or shorten the interval.' : null;
}

/** A one-time wake retries a blocked or failed delivery after this delay and ends after one delivery. */
export const ONCE_RETRY_MS = 60_000;
/** A one-time wake that still cannot deliver ends this long after its wake time. */
export const ONCE_DEFAULT_WINDOW_MS = 24 * 3600_000;

/** The reason a one-time wake is refused, or null. */
export function wakeAtError(wakeAt: number, endsAt: number | null | undefined, now: number): string | null {
  if (!Number.isFinite(wakeAt) || wakeAt <= now) return 'wakeAt must be in the future.';
  if (endsAt != null && (!Number.isFinite(endsAt) || endsAt <= wakeAt)) return 'endsAt must be after wakeAt.';
  return null;
}

/** The slot after `now`: the next cadence slot, or a short retry for a one-time wake that has not delivered yet. */
function following(row: Pick<Heartbeat, 'anchorAt' | 'intervalSeconds' | 'once'>, now: number, random: () => number) {
  return row.once ? { anchor: row.anchorAt, at: now + ONCE_RETRY_MS } : nextSlot(row.anchorAt, row.intervalSeconds, now, random);
}

type EventRow = { seq: number; runId: string | null; at: number; kind: string; detail: string };
const parseEvent = (event: EventRow) => ({ ...event, detail: JSON.parse(event.detail) as Record<string, unknown> });

export class HeartbeatStore {
  onEnd?: (id: string) => void;

  constructor(private readonly db: AppDatabase, private readonly clock = Date.now, private readonly random = Math.random) {}

  get(id: string): Heartbeat | undefined {
    return this.db.sqlite.prepare(`select ${fields} from heartbeats where id=?`).get(id) as Heartbeat | undefined;
  }

  own(assignmentId: string): Heartbeat | undefined {
    return this.db.sqlite.prepare(`select ${fields} from heartbeats
      where kind='own' and target_assignment_id=? and state!='ended' order by rowid desc limit 1`).get(assignmentId) as Heartbeat | undefined;
  }

  listAgent(assignmentId: string, offset: number): Heartbeat[] {
    return this.db.sqlite.prepare(`select ${fields} from heartbeats where voice='agent'
      and (creator=? or target_assignment_id=?) order by rowid desc limit 21 offset ?`)
      .all(assignmentId, assignmentId, offset) as Heartbeat[];
  }

  listOperator(sessionId: string | undefined, offset: number, liveOnly = false): Heartbeat[] {
    return this.db.sqlite.prepare(`select ${fields} from heartbeats where (? is null or target_session_id=?)
      and (?=0 or state!='ended') order by rowid desc limit 51 offset ?`)
      .all(sessionId ?? null, sessionId ?? null, Number(liveOnly), offset) as Heartbeat[];
  }

  events(id: string, after: number) {
    const events = this.db.sqlite.prepare(`select seq, run_id as runId, at, kind, detail from heartbeat_events
      where heartbeat_id=? and seq>? order by seq limit 101`).all(id, after) as EventRow[];
    return { events: events.slice(0, 100).map(parseEvent), nextAfter: events.length > 100 ? events[99]!.seq : null };
  }

  /** The newest 100 events before `before`, oldest first; `olderBefore` continues toward the start. */
  eventsBefore(id: string, before: number) {
    const events = this.db.sqlite.prepare(`select seq, run_id as runId, at, kind, detail from heartbeat_events
      where heartbeat_id=? and seq<? order by seq desc limit 101`).all(id, before) as EventRow[];
    const page = events.slice(0, 100).reverse();
    return { events: page.map(parseEvent), olderBefore: events.length > 100 ? page[0]!.seq : null };
  }

  create(input: HeartbeatInput): Heartbeat {
    const now = this.clock(), once = input.wakeAt != null;
    const endError = once ? wakeAtError(input.wakeAt!, input.endsAt, now) : scheduleEndError(input.endsAt, input.intervalSeconds, now);
    if (endError) throw new Error(endError);
    // A one-time wake fires at its exact time, without jitter.
    const id = randomUUID(), first = once ? { anchor: input.wakeAt!, at: input.wakeAt! } : nextSlot(now, input.intervalSeconds, now, this.random);
    const endsAt = input.endsAt ?? (once ? input.wakeAt! + ONCE_DEFAULT_WINDOW_MS : null);
    this.db.sqlite.prepare(`insert into heartbeats(id,kind,target_session_id,target_assignment_id,creator,voice,interval_s,
      anchor_at,next_fire_at,ends_at,end_on_finish,max_rounds,role,prompt,skip_no_activity,once,state)
      values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'scheduled')`).run(id, input.kind, input.sessionId, input.assignmentId,
      input.creator, input.voice, input.intervalSeconds, first.anchor, first.at, endsAt,
      Number(input.endOnFinish ?? input.kind !== 'static'), input.maxRounds ?? null, input.role ?? null, input.prompt,
      Number(input.skipNoActivity ?? false), Number(once));
    return this.get(id)!;
  }

  hasRunningChecker(sessionId: string): boolean {
    return Boolean(this.db.sqlite.prepare("select 1 from heartbeats where target_session_id=? and kind='checker' and state='running'").get(sessionId));
  }

  due(): Heartbeat[] {
    const now = this.clock();
    return this.db.sqlite.prepare(`select ${fields} from heartbeats
      where (state='scheduled' and next_fire_at<=?) or (state!='ended' and ends_at<=?)
      order by next_fire_at`).all(now, now) as Heartbeat[];
  }

  event(row: Pick<Heartbeat, 'id' | 'runId'>, kind: string, detail: object): void {
    this.db.sqlite.prepare('insert into heartbeat_events(heartbeat_id,run_id,at,kind,detail) values (?,?,?,?,?)')
      .run(row.id, row.runId, this.clock(), kind, JSON.stringify(detail));
  }

  skip(row: Heartbeat, reason: string, retryAt?: number): void {
    this.db.sqlite.transaction(() => {
      const next = retryAt === undefined ? following(row, this.clock(), this.random)
        : { anchor: row.anchorAt, at: retryAt };
      const result = this.db.sqlite.prepare(`update heartbeats set anchor_at=?,next_fire_at=?,last_skip_reason=?
        where id=? and state='scheduled' and next_fire_at=?`).run(next.anchor, next.at, reason, row.id, row.nextFireAt);
      if (result.changes) this.event(row, 'skipped', { reason });
    }).immediate();
  }

  start(row: Heartbeat): HeartbeatRun | undefined {
    return this.db.sqlite.transaction(() => {
      const now = this.clock(), runId = randomUUID();
      const next = following(row, now, this.random);
      const result = this.db.sqlite.prepare(`update heartbeats set state='running',run_id=?,last_fire_at=?,
        anchor_at=?,next_fire_at=?,last_skip_reason=null where id=? and state='scheduled' and next_fire_at=? and (ends_at is null or ends_at>?)`)
        .run(runId, now, next.anchor, next.at, row.id, row.nextFireAt, now);
      if (!result.changes) return;
      const run: HeartbeatRun = { ...row, state: 'running', runId, lastFireAt: now };
      this.event(run, 'fired', {});
      return run;
    }).immediate();
  }

  deferRun(run: HeartbeatRun, reason: string, retryAt?: number): void {
    this.db.sqlite.transaction(() => {
      const result = this.db.sqlite.prepare(`update heartbeats set state='scheduled',run_id=null,last_skip_reason=?,
        anchor_at=coalesce(?,anchor_at),next_fire_at=coalesce(?,next_fire_at) where id=? and state='running' and run_id=?`)
        .run(reason, retryAt === undefined ? null : run.anchorAt, retryAt ?? null, run.id, run.runId);
      if (result.changes) this.event(run, 'skipped', { reason });
    }).immediate();
  }

  running(run: HeartbeatRun): boolean {
    return this.get(run.id)?.runId === run.runId;
  }

  delivered(run: HeartbeatRun, detail: object = {}): void {
    this.db.sqlite.transaction(() => {
      const saved = this.db.sqlite.prepare("update heartbeats set last_delivered_at=? where id=? and state='running' and run_id=?")
        .run(this.clock(), run.id, run.runId);
      if (saved.changes) this.event(run, 'delivered', detail);
    }).immediate();
  }

  recordRunSkip(run: HeartbeatRun, reason: string): void {
    this.db.sqlite.transaction(() => {
      const saved = this.db.sqlite.prepare("update heartbeats set last_skip_reason=? where id=? and state='running' and run_id=?")
        .run(reason, run.id, run.runId);
      if (saved.changes) this.event(run, 'skipped', { reason });
    }).immediate();
  }

  settle(run: HeartbeatRun, outcome: string, failure?: string): void {
    this.db.sqlite.transaction(() => {
      const saved = this.db.sqlite.prepare(`update heartbeats set state='scheduled',run_id=null,last_outcome=?,last_finished_at=?
        where id=? and state='running' and run_id=?`).run(outcome, this.clock(), run.id, run.runId);
      if (saved.changes && failure) this.event(run, 'failed', { reason: failure });
    }).immediate();
  }

  finishVerdict(run: HeartbeatRun, line: string, endHeartbeat: boolean): void {
    this.db.sqlite.transaction(() => {
      const outcome = endHeartbeat ? 'checker_verdict' : 'verdict';
      const saved = this.db.sqlite.prepare(`update heartbeats set state=?,run_id=null,last_outcome=?,last_finished_at=?
        where id=? and state='running' and run_id=?`)
        .run(endHeartbeat ? 'ended' : 'scheduled', outcome, this.clock(), run.id, run.runId);
      if (!saved.changes) return;
      this.event(run, 'verdict', { line, endHeartbeat });
      if (endHeartbeat) this.event(run, 'ended', { by: 'checker', reason: outcome });
    }).immediate();
  }

  end(id: string, by: string, reason: string): boolean {
    const ended = this.db.sqlite.transaction(() => {
      const row = this.get(id);
      if (!row || row.state === 'ended') return false;
      this.db.sqlite.prepare("update heartbeats set state='ended',run_id=null,last_outcome=? where id=?").run(reason, id);
      this.event(row, 'ended', { by, reason });
      return true;
    }).immediate();
    if (ended) queueMicrotask(() => { if (this.onEnd && this.get(id)?.state === 'ended') this.onEnd(id); });
    return ended;
  }

  endForAssignment(assignmentId: string, reason: 'assignment_finished' | 'task_done'): void {
    const rows = this.db.sqlite.prepare(`select id from heartbeats where target_assignment_id=? and end_on_finish=1
      and state!='ended' and (?='assignment_finished' or kind='own')`).all(assignmentId, reason) as Array<{ id: string }>;
    for (const row of rows) this.end(row.id, 'console', reason);
  }

  reconcile(): void {
    this.db.sqlite.transaction(() => {
      const now = this.clock();
      const rows = this.db.sqlite.prepare(`select ${fields} from heartbeats where state='running'`).all() as Heartbeat[];
      for (const row of rows) {
        this.event(row, 'failed', { reason: 'restart' });
        const next = row.nextFireAt > now ? { anchor: row.anchorAt, at: row.nextFireAt } : following(row, now, this.random);
        this.db.sqlite.prepare(`update heartbeats set state='scheduled',run_id=null,last_outcome='restart',
          anchor_at=?,next_fire_at=? where id=?`).run(next.anchor, next.at, row.id);
      }
    }).immediate();
  }
}

export function heartbeatView(row: Heartbeat) {
  const { anchorAt, runId, lastDeliveredAt, lastFinishedAt, ...view } = row;
  const iso = (at: number | null) => at == null ? null : new Date(at).toISOString();
  return { ...view, nextFireAt: new Date(row.nextFireAt).toISOString(), endsAt: iso(row.endsAt), lastFireAt: iso(row.lastFireAt),
    endOnFinish: Boolean(row.endOnFinish), skipNoActivity: Boolean(row.skipNoActivity), once: Boolean(row.once) };
}

export function agentHeartbeatView(row: Heartbeat) {
  const { voice: _voice, ...view } = heartbeatView(row);
  return view;
}
