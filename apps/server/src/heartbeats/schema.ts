import type Database from 'better-sqlite3';

export function createHeartbeatSchema(db: Database.Database): void {
  db.exec(`
    create table if not exists heartbeats (
      id text primary key,
      kind text not null check (kind in ('own','checker','static')),
      target_session_id text not null,
      target_assignment_id text,
      creator text not null,
      voice text not null check (voice in ('agent','owner')),
      interval_s integer not null,
      anchor_at integer not null,
      next_fire_at integer not null,
      ends_at integer,
      end_on_finish integer not null,
      max_rounds integer,
      role text,
      prompt text not null,
      skip_no_activity integer not null default 0,
      once integer not null default 0,
      state text not null check (state in ('scheduled','running','ended','failed')),
      last_fire_at integer,
      last_delivered_at integer,
      last_finished_at integer,
      last_outcome text,
      last_skip_reason text,
      run_id text
    );
    create index if not exists heartbeats_due on heartbeats(state, next_fire_at);
    create index if not exists heartbeats_assignment on heartbeats(target_assignment_id, kind, state);
    create unique index if not exists heartbeats_one_own on heartbeats(target_assignment_id)
      where kind='own' and state in ('scheduled','running');
    create table if not exists heartbeat_events (
      seq integer primary key autoincrement,
      heartbeat_id text not null references heartbeats(id),
      run_id text,
      at integer not null,
      kind text not null,
      detail text not null
    );
    create index if not exists heartbeat_events_schedule on heartbeat_events(heartbeat_id, seq);
  `);

  const prefix = 'assignment-self-wake:';
  const rows = db.prepare("select key, value from meta where key >= 'assignment-self-wake:' and key < 'assignment-self-wake;'")
    .all() as Array<{ key: string; value: string }>;
  const insert = db.prepare(`insert into heartbeats(id,kind,target_session_id,target_assignment_id,creator,voice,
    interval_s,anchor_at,next_fire_at,end_on_finish,prompt,state,last_fire_at,last_delivered_at,last_outcome)
    values (?,'own',?,?,?,'agent',?,?,?,1,?,?,?,?,?)`);
  for (const row of rows) {
    const assignment = row.key.slice(prefix.length);
    const wake = JSON.parse(row.value) as {
      id: string; sessionId: string; intervalSeconds: number; nextWakeAt: string; objective: string;
      state: 'scheduled' | 'submitting' | 'blocked'; lastSubmittedAt?: string; reason?: string;
    };
    const next = Date.parse(wake.nextWakeAt);
    insert.run(wake.id, wake.sessionId, assignment, assignment, wake.intervalSeconds, next, next, wake.objective,
      wake.state === 'submitting' ? 'running' : wake.state === 'blocked' ? 'failed' : 'scheduled',
      wake.lastSubmittedAt ? Date.parse(wake.lastSubmittedAt) : null,
      wake.lastSubmittedAt ? Date.parse(wake.lastSubmittedAt) : null, wake.reason ?? null);
  }
  db.prepare("delete from meta where key >= 'assignment-self-wake:' and key < 'assignment-self-wake;'").run();
}
