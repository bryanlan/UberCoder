import Database from 'better-sqlite3';
import { createCoordinationSchema, retireCoordinationEnforcement } from '../coordination/schema.js';

import { createHeartbeatSchema } from '../heartbeats/schema.js';

export const CURRENT_SCHEMA_VERSION = 29;

/** Shared by migration 26's partial index and the flush query: SQLite uses the index only when the query repeats this text. */
export const BLOCKED_SUPERVISOR_HANDOFF_SQL = "key>='supervisor-handoff:' and key<'supervisor-handoff;' and json_extract(value,'$.blockedReason') is not null";

interface Migration {
  version: number;
  name: string;
  up: (sqlite: Database.Database) => void;
}

function tableColumns(sqlite: Database.Database, tableName: string): Set<string> {
  const rows = sqlite.prepare(`pragma table_info(${tableName})`).all() as Array<{ name: string }>;
  return new Set(rows.map((row) => row.name));
}

function tableExists(sqlite: Database.Database, tableName: string): boolean {
  return Boolean(sqlite.prepare("select 1 from sqlite_master where type = 'table' and name = ?").get(tableName));
}

function addColumnIfMissing(sqlite: Database.Database, tableName: string, columnName: string, ddl: string): void {
  if (!tableColumns(sqlite, tableName).has(columnName)) {
    sqlite.exec(`alter table ${tableName} add column ${ddl}`);
  }
}

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'initial-agent-console-schema',
    up(sqlite) {
      sqlite.exec(`
        create table if not exists meta (
          key text primary key,
          value text not null
        );

        create table if not exists conversation_index (
          project_slug text not null,
          provider text not null,
          ref text not null,
          kind text not null,
          title text not null,
          excerpt text,
          created_at text,
          updated_at text not null,
          transcript_path text,
          provider_conversation_id text,
          branch text,
          degraded integer not null default 0,
          raw_metadata_json text,
          primary key (project_slug, provider, ref)
        );

        create table if not exists conversation_title_overrides (
          project_slug text not null,
          provider text not null,
          ref text not null,
          title text not null,
          updated_at text not null,
          primary key (project_slug, provider, ref)
        );

        create table if not exists bound_sessions (
          id text primary key,
          provider text not null,
          codex_profile text,
          project_slug text not null,
          conversation_ref text not null,
          resume_conversation_ref text,
          tmux_session_name text not null,
          status text not null,
          should_restore integer not null default 0,
          title text,
          started_at text not null,
          updated_at text not null,
          last_activity_at text,
          last_output_at text,
          last_completed_at text,
          auto_tracked_at text,
          is_working integer not null default 0,
          pid integer,
          raw_log_path text,
          event_log_path text
        );

        create table if not exists auth_sessions (
          id text primary key,
          user_login text,
          display_name text,
          via text not null,
          csrf_token text not null,
          expires_at text not null,
          created_at text not null,
          last_seen_at text not null
        );

        create table if not exists pending_conversations (
          ref text primary key,
          project_slug text not null,
          provider text not null,
          title text not null,
          created_at text not null,
          updated_at text not null,
          bound_session_id text,
          transcript_path text,
          degraded integer not null default 0,
          raw_metadata_json text
        );

        create table if not exists ui_preferences (
          key text primary key,
          value text not null
        );

        create virtual table if not exists conversation_search_fts using fts5(
          conversation_title unindexed,
          project_display_name unindexed,
          project_tags unindexed,
          text,
          project_slug unindexed,
          project_path unindexed,
          provider unindexed,
          conversation_ref unindexed,
          conversation_kind unindexed,
          conversation_updated_at unindexed,
          is_bound unindexed,
          message_id unindexed,
          role unindexed,
          timestamp unindexed,
          tokenize='unicode61'
        );
      `);

      addColumnIfMissing(sqlite, 'bound_sessions', 'last_output_at', 'last_output_at text');
      addColumnIfMissing(sqlite, 'bound_sessions', 'last_completed_at', 'last_completed_at text');
      addColumnIfMissing(sqlite, 'bound_sessions', 'is_working', 'is_working integer not null default 0');
      if (!tableColumns(sqlite, 'bound_sessions').has('should_restore')) {
        sqlite.exec(`alter table bound_sessions add column should_restore integer not null default 0`);
        sqlite.exec(`
          update bound_sessions
          set should_restore = 1
          where status in ('starting', 'bound', 'releasing')
        `);
      }
      if (!tableColumns(sqlite, 'bound_sessions').has('resume_conversation_ref')) {
        sqlite.exec(`alter table bound_sessions add column resume_conversation_ref text`);
        sqlite.exec(`
          update bound_sessions
          set resume_conversation_ref = conversation_ref
          where resume_conversation_ref is null
            and conversation_ref not like 'pending:%'
        `);
      }
    },
  },
  {
    version: 2,
    name: 'transcript-parse-cache-and-search-index-state',
    up(sqlite) {
      sqlite.exec(`
        create table if not exists transcript_parse_cache (
          path text primary key,
          size integer not null,
          mtime_ms real not null,
          scope text not null,
          summary_json text,
          project_paths_json text not null,
          authoritative_project_paths_json text not null,
          updated_at text not null
        );

        create table if not exists conversation_search_state (
          project_slug text not null,
          provider text not null,
          ref text not null,
          transcript_path text,
          size integer,
          mtime_ms real,
          primary key (project_slug, provider, ref)
        );
      `);
    },
  },
  {
    version: 3,
    name: 'parse-cache-parser-version-and-search-state-reconciliation',
    up(sqlite) {
      // Version 1 was the parser version when this migration was introduced.
      // Current writes always supply their parser version explicitly, so future
      // parser changes naturally miss older rows.
      addColumnIfMissing(sqlite, 'transcript_parse_cache', 'parser_version', 'parser_version integer not null default 1');
      // Incremental search indexing purges vanished conversations via
      // conversation_search_state; FTS rows indexed before that table existed
      // have no state row and would otherwise never be reconciled.
      sqlite.exec(`
        delete from conversation_search_fts
        where not exists (
          select 1
          from conversation_search_state s
          where s.project_slug = conversation_search_fts.project_slug
            and s.provider = conversation_search_fts.provider
            and s.ref = conversation_search_fts.conversation_ref
        );
      `);
    },
  },
  {
    version: 4,
    name: 'drop-session-interaction-summaries',
    up(sqlite) {
      sqlite.exec(`drop table if exists session_interaction_summaries;`);
    },
  },
  {
    version: 5,
    name: 'auto-tracked-session-provenance',
    up(sqlite) {
      addColumnIfMissing(sqlite, 'bound_sessions', 'auto_tracked_at', 'auto_tracked_at text');
    },
  },
  { version: 6, name: 'assignment-coordination', up: createCoordinationSchema },
  { version: 7, name: 'advisory-coordination', up: retireCoordinationEnforcement },
  { version: 8, name: 'persistent-run-failure-recovery', up(sqlite) {
    if (tableExists(sqlite, 'bound_sessions')) {
      addColumnIfMissing(sqlite, 'bound_sessions', 'run_failure_json', 'run_failure_json text');
    }
  } },
  { version: 9, name: 'codex-cost-profile', up(sqlite) {
    if (tableExists(sqlite, 'bound_sessions')) {
      addColumnIfMissing(sqlite, 'bound_sessions', 'codex_profile', 'codex_profile text');
    }
  } },
  { version: 10, name: 'durable-model-profile-request', up(sqlite) {
    if (tableExists(sqlite, 'bound_sessions')) {
      addColumnIfMissing(sqlite, 'bound_sessions', 'model_profile_request_json', 'model_profile_request_json text');
    }
  } },
  { version: 11, name: 'claude-cost-profile', up(sqlite) {
    if (tableExists(sqlite, 'bound_sessions')) {
      addColumnIfMissing(sqlite, 'bound_sessions', 'claude_profile', 'claude_profile text');
    }
  } },
  { version: 12, name: 'provider-response-time', up(sqlite) {
    if (tableExists(sqlite, 'bound_sessions')) {
      addColumnIfMissing(sqlite, 'bound_sessions', 'last_response_at', 'last_response_at text');
      sqlite.exec('update bound_sessions set last_response_at = last_completed_at where last_response_at is null');
    }
  } },
  { version: 13, name: 'manual-session-suspension', up(sqlite) {
    if (tableExists(sqlite, 'bound_sessions')) {
      addColumnIfMissing(sqlite, 'bound_sessions', 'manual_suspended_at', 'manual_suspended_at text');
    }
  } },
  { version: 14, name: 'pressure-session-suspension', up(sqlite) {
    if (tableExists(sqlite, 'bound_sessions')) {
      addColumnIfMissing(sqlite, 'bound_sessions', 'pressure_suspended_at', 'pressure_suspended_at text');
    }
  } },
  { version: 15, name: 'indexed-search-row-ownership', up(sqlite) {
    // Preserve every FTS row and rowid. Its UNINDEXED identity columns cannot
    // provide bounded lookups for updates on the server's shared event loop.
    sqlite.exec(`
      create table conversation_search_rows (
        fts_rowid integer primary key,
        project_slug text not null,
        provider text not null,
        conversation_ref text not null
      );
      create index conversation_search_rows_identity
        on conversation_search_rows(project_slug, provider, conversation_ref);
      insert into conversation_search_rows
        select rowid, project_slug, provider, conversation_ref from conversation_search_fts;
    `);
  } },
  { version: 16, name: 'standing-agent-grants', up(sqlite) {
    sqlite.exec(`
      create table agent_grants (
        id text primary key, created_by_assignment_id text not null,
        status text not null, definition_json text not null, provenance_json text,
        reason text, created_at text not null, decided_at text
      );
      create table agent_grant_uses (
        id text primary key, grant_id text not null references agent_grants(id),
        assignment_id text not null, action text not null, session_id text,
        timestamp text not null, detail_json text not null
      );
      create index agent_grant_uses_grant on agent_grant_uses(grant_id,timestamp);
      create table agent_push_subscriptions (
        endpoint text primary key, subscription_json text not null, created_at text not null
      );
    `);
  } },
  { version: 17, name: 'granted-console-session-launches', up(sqlite) {
    if (tableExists(sqlite, 'bound_sessions')) addColumnIfMissing(sqlite, 'bound_sessions', 'launch_context_json', 'launch_context_json text');
    sqlite.exec(`create table agent_session_requests (
      id text primary key, assignment_id text not null, grant_id text not null references agent_grants(id),
      action text not null, status text not null, session_id text not null,
      input_json text not null, reason text, created_at text not null, updated_at text not null
    ); create index agent_session_requests_status on agent_session_requests(status,created_at);`);
  } },
  { version: 18, name: 'idle-session-suspension', up(sqlite) {
    if (tableExists(sqlite, 'bound_sessions')) addColumnIfMissing(sqlite, 'bound_sessions', 'idle_suspended_at', 'idle_suspended_at text');
  } },
  { version: 19, name: 'session-transport', up(sqlite) {
    // Which runtime owns the row: 'tmux' (hidden terminal) or 'structured' (provider protocol).
    if (tableExists(sqlite, 'bound_sessions')) addColumnIfMissing(sqlite, 'bound_sessions', 'transport', "transport text not null default 'tmux'");
  } },
  { version: 20, name: 'auto-model-profile', up(sqlite) {
    // The Auto profile's state: whether the next message is routed, and the router's latest decision.
    if (tableExists(sqlite, 'bound_sessions')) addColumnIfMissing(sqlite, 'bound_sessions', 'auto_route_json', 'auto_route_json text');
  } },
  { version: 21, name: 'grok-cost-profile', up(sqlite) {
    // The model profile of a Grok session, beside codex_profile and claude_profile.
    if (tableExists(sqlite, 'bound_sessions')) addColumnIfMissing(sqlite, 'bound_sessions', 'grok_profile', 'grok_profile text');
  } },
  { version: 22, name: 'coordination-snapshot-indexes', up(sqlite) {
    // The activity snapshot filters messages by repository and counts unacknowledged ones on
    // every poll. Without these, each poll read all ~47k message rows (about 3 s on the live
    // 760 MB file) and stalled the event loop for every hook and tool call (2026-11-01).
    if (tableExists(sqlite, 'coordination_scopes')) sqlite.exec(
      'create index if not exists coordination_scopes_repository on coordination_scopes(repository, assignment_id)');
    if (tableExists(sqlite, 'coordination_messages')) sqlite.exec(`
      create index if not exists coordination_messages_unacknowledged on coordination_messages(created_at) where acknowledged_at is null;
      create index if not exists coordination_messages_created on coordination_messages(created_at);
      create index if not exists coordination_messages_sender on coordination_messages(sender_id, created_at);`);
  } },
  { version: 23, name: 'model-levels', up: renameProfilesToLevels },
  { version: 24, name: 'vibe-cost-profile', up(sqlite) {
    // The model profile of a Mistral Vibe session, beside the other providers' profile columns.
    if (tableExists(sqlite, 'bound_sessions')) addColumnIfMissing(sqlite, 'bound_sessions', 'vibe_profile', 'vibe_profile text');
  } },
  { version: 25, name: 'typed-input-records', up(sqlite) {
    // The permanent, append-only record of what the person typed into a Console conversation. It has no foreign key to
    // bound_sessions and the triggers refuse UPDATE and DELETE, so ending, releasing or sweeping a session never removes a row.
    sqlite.exec(`
      create table if not exists typed_input_records (
        id integer primary key autoincrement,
        session_id text not null,
        request_id text not null,
        provider text not null,
        project_slug text not null,
        conversation_ref text not null,
        typed_at text not null,
        recorded_at text not null,
        text text not null,
        how_sent text not null check (how_sent in ('immediate', 'queued')),
        unique (session_id, request_id)
      );
      create index if not exists typed_input_records_typed_at on typed_input_records(typed_at);
      create trigger if not exists typed_input_records_no_update before update on typed_input_records
        begin select raise(abort, 'typed_input_records is append-only'); end;
      create trigger if not exists typed_input_records_no_delete before delete on typed_input_records
        begin select raise(abort, 'typed_input_records is append-only'); end;
    `);
  } },
  { version: 26, name: 'background-loop-indexes', up(sqlite) {
    // Each assignment wake pass, every few seconds, asks which assignments have unacknowledged mail; each project tree read,
    // and each session lookup by conversation, finds the newest row for a conversation. Without these indexes the
    // first read every acknowledged message (~70k rows, 70 MB) and the second compared every session row with every
    // other; on the live file that was 267 ms and 486 ms per call and kept the event loop busy (2026-11-22).
    // The handoff index holds only blocked handoffs, which the flush loop looks for among thousands of delivered ones.
    if (tableExists(sqlite, 'coordination_messages')) sqlite.exec(`create index if not exists coordination_messages_pending_recipient
      on coordination_messages(recipient_id, created_at) where acknowledged_at is null`);
    if (tableExists(sqlite, 'bound_sessions')) sqlite.exec(`create index if not exists bound_sessions_conversation
      on bound_sessions(project_slug, provider, conversation_ref)`);
    if (tableExists(sqlite, 'meta')) sqlite.exec(`create index if not exists meta_blocked_supervisor_handoffs on meta(key)
      where ${BLOCKED_SUPERVISOR_HANDOFF_SQL}`);
  } },
  { version: 27, name: 'antigravity-cost-profile', up(sqlite) {
    // The model profile of an Antigravity session, beside the other providers' profile columns.
    if (tableExists(sqlite, 'bound_sessions')) addColumnIfMissing(sqlite, 'bound_sessions', 'antigravity_profile', 'antigravity_profile text');
  } },
  { version: 28, name: 'heartbeats', up: createHeartbeatSchema },
  { version: 29, name: 'heartbeat-once', up(sqlite) {
    // A one-time wake fires once at its exact time, then ends.
    if (tableExists(sqlite, 'heartbeats')) addColumnIfMissing(sqlite, 'heartbeats', 'once', 'once integer not null default 0');
  } },
];

/**
 * The model profiles became four levels, Ultra, High, Medium and Low (2026-11-02), and the models moved between the names. Each
 * stored profile is renamed to the level that now holds the model it ran, so no session changes model:
 * Codex High (GPT-6 Astra) and Medium (GPT-6.1 Sol) became Ultra and High; Claude High (Fable), Medium (Opus) and Low (Sonnet)
 * became Ultra, High and Medium; Grok High (Grok 4.7 at xhigh) has no level of its own and becomes Medium (Grok 4.7 at high).
 * Unchanged names (Codex Low, Grok Medium and Low, Auto) stay. A queued or applying switch is renamed the same way.
 */
const LEVEL_RENAMES: Record<'codex' | 'claude' | 'grok', Record<string, string>> = {
  codex: { high: 'ultra', medium: 'high' },
  claude: { high: 'ultra', medium: 'high', low: 'medium' },
  grok: { high: 'medium' },
};

function renameProfilesToLevels(sqlite: Database.Database): void {
  if (!tableExists(sqlite, 'bound_sessions')) return;
  const columns = tableColumns(sqlite, 'bound_sessions');
  for (const [provider, renames] of Object.entries(LEVEL_RENAMES)) {
    const column = `${provider}_profile`;
    if (!columns.has(column)) continue;
    // One CASE per column, so a renamed value is never renamed again (Claude Medium to High must not then become Ultra).
    const cases = Object.entries(renames).map(([from, to]) => `when '${from}' then '${to}'`).join(' ');
    sqlite.exec(`update bound_sessions set ${column} = case ${column} ${cases} else ${column} end where ${column} in (${Object.keys(renames).map(from => `'${from}'`).join(', ')})`);
  }
  if (!columns.has('model_profile_request_json') || !columns.has('provider')) return;
  const rows = sqlite.prepare('select id, provider, model_profile_request_json as json from bound_sessions where model_profile_request_json is not null')
    .all() as Array<{ id: string; provider: string; json: string }>;
  const update = sqlite.prepare('update bound_sessions set model_profile_request_json = ? where id = ?');
  for (const row of rows) {
    const renames = LEVEL_RENAMES[row.provider as keyof typeof LEVEL_RENAMES];
    if (!renames) continue;
    const request = JSON.parse(row.json) as { profile?: string; previousProfile?: string };
    const renamed = {
      ...request,
      ...(request.profile && renames[request.profile] ? { profile: renames[request.profile] } : {}),
      ...(request.previousProfile && renames[request.previousProfile] ? { previousProfile: renames[request.previousProfile] } : {}),
    };
    update.run(JSON.stringify(renamed), row.id);
  }
}

export function migrateDatabase(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists schema_version (
      version integer primary key,
      name text not null,
      applied_at text not null
    );
  `);

  const appliedVersions = new Set((sqlite.prepare(`select version from schema_version`).all() as Array<{ version: number }>)
    .map((row) => row.version));
  const highestApplied = Math.max(0, ...appliedVersions);
  if (highestApplied > CURRENT_SCHEMA_VERSION) {
    throw new Error(`Database schema version ${highestApplied} is newer than supported version ${CURRENT_SCHEMA_VERSION}.`);
  }

  const insertVersion = sqlite.prepare(`
    insert into schema_version (version, name, applied_at)
    values (?, ?, ?)
  `);
  const apply = sqlite.transaction((migrations: Migration[]) => {
    for (const migration of migrations) {
      migration.up(sqlite);
      insertVersion.run(migration.version, migration.name, new Date().toISOString());
    }
  });
  apply(MIGRATIONS.filter((migration) => !appliedVersions.has(migration.version)));
}
