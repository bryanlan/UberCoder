import Database from 'better-sqlite3';
import type { ConversationSummary, TreeConversation } from '@agent-console/shared';
import { compareConversationPlacement } from '@agent-console/shared';
import { isConversationVisibleInDiscovery } from '../../lib/conversation-visibility.js';
import { boolAsInt, optionalString, parseJson, type SqliteRow } from '../utils.js';

export class PendingConversationsRepo {
  constructor(
    private readonly sqlite: Database.Database,
    private readonly onMutation?: () => void,
  ) {}

  put(item: ConversationSummary): void {
    this.sqlite.prepare(`
      insert into pending_conversations (
        ref, project_slug, provider, title, created_at, updated_at, bound_session_id, transcript_path, degraded, raw_metadata_json
      ) values (
        @ref, @project_slug, @provider, @title, @created_at, @updated_at, @bound_session_id, @transcript_path, @degraded, @raw_metadata_json
      )
      on conflict(ref) do update set
        title = excluded.title,
        updated_at = excluded.updated_at,
        bound_session_id = excluded.bound_session_id,
        transcript_path = excluded.transcript_path,
        degraded = excluded.degraded,
        raw_metadata_json = excluded.raw_metadata_json
    `).run({
      ref: item.ref,
      project_slug: item.projectSlug,
      provider: item.provider,
      title: item.title,
      created_at: item.createdAt ?? item.updatedAt,
      updated_at: item.updatedAt,
      bound_session_id: item.boundSessionId ?? null,
      transcript_path: item.transcriptPath ?? null,
      degraded: boolAsInt(item.degraded),
      raw_metadata_json: item.rawMetadata ? JSON.stringify(item.rawMetadata) : null,
    });
    this.onMutation?.();
  }

  list(): ConversationSummary[] {
    const rows = this.sqlite.prepare(`
      select pc.*, cto.title as override_title, bs.id as bound_session_id
      from pending_conversations pc
      left join conversation_title_overrides cto
        on cto.project_slug = pc.project_slug and cto.provider = pc.provider and cto.ref = pc.ref
      left join bound_sessions bs on bs.id = pc.bound_session_id and bs.should_restore = 1
      order by coalesce(pc.created_at, pc.updated_at) desc, pc.ref asc
    `).all() as SqliteRow[];
    return rows.map(mapPendingConversationRow);
  }

  /** Lightweight read of unadopted pending conversations for the HTTP tree, excluding adopted aliases in SQL. */
  listUnadoptedTreeSummaries(): { visible: TreeConversation[]; hiddenRefs: Set<string> } {
    const rows = this.sqlite.prepare(`
      select
        pc.ref,
        pc.project_slug,
        pc.provider,
        coalesce(cto.title, pc.title) as title,
        pc.created_at,
        pc.updated_at,
        pc.degraded,
        bs.id as bound_session_id,
        case when pc.provider = 'codex' then json_extract(pc.raw_metadata_json, '$.originator') end as originator,
        case when pc.provider = 'codex' then json_extract(pc.raw_metadata_json, '$.source') end as source
      from pending_conversations pc
      left join conversation_title_overrides cto
        on cto.project_slug = pc.project_slug and cto.provider = pc.provider and cto.ref = pc.ref
      left join bound_sessions bs on bs.id = pc.bound_session_id and bs.should_restore = 1
      where coalesce(json_type(pc.raw_metadata_json, '$.adoptedConversationRef'), '') <> 'text'
    `).all() as SqliteRow[];

    const visible: TreeConversation[] = [];
    const hiddenRefs = new Set<string>();
    for (const row of rows) {
      const ref = String(row.ref);
      const provider = String(row.provider) as TreeConversation['provider'];
      const title = String(row.title);
      const originator = optionalString(row.originator);
      const source = optionalString(row.source);
      const rawMetadata = originator !== undefined || source !== undefined
        ? { ...(originator !== undefined ? { originator } : {}), ...(source !== undefined ? { source } : {}) }
        : undefined;
      if (!isConversationVisibleInDiscovery({ title, provider, rawMetadata })) {
        hiddenRefs.add(ref);
        continue;
      }
      const boundSessionId = optionalString(row.bound_session_id);
      visible.push({
        ref,
        kind: 'pending',
        projectSlug: String(row.project_slug),
        provider,
        title,
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
        isBound: Boolean(boundSessionId),
        ...(boundSessionId ? { boundSessionId } : {}),
        degraded: Boolean(row.degraded),
      });
    }
    visible.sort(compareConversationPlacement);
    return { visible, hiddenRefs };
  }

  get(ref: string): ConversationSummary | undefined {
    const row = this.sqlite.prepare(`
      select pc.*, cto.title as override_title, bs.id as bound_session_id
      from pending_conversations pc
      left join conversation_title_overrides cto
        on cto.project_slug = pc.project_slug and cto.provider = pc.provider and cto.ref = pc.ref
      left join bound_sessions bs on bs.id = pc.bound_session_id and bs.should_restore = 1
      where pc.ref = ?
      limit 1
    `).get(ref) as SqliteRow | undefined;
    return row ? mapPendingConversationRow(row) : undefined;
  }

  getByAdoptedRef(projectSlug: string, provider: string, adoptedRef: string): ConversationSummary | undefined {
    const row = this.sqlite.prepare(`
      select pc.*, cto.title as override_title, bs.id as bound_session_id
      from pending_conversations pc
      left join conversation_title_overrides cto
        on cto.project_slug = pc.project_slug and cto.provider = pc.provider and cto.ref = pc.ref
      left join bound_sessions bs on bs.id = pc.bound_session_id and bs.should_restore = 1
      where pc.project_slug = ? and pc.provider = ? and json_extract(pc.raw_metadata_json, '$.adoptedConversationRef') = ?
      order by coalesce(pc.created_at, pc.updated_at) desc
      limit 1
    `).get(projectSlug, provider, adoptedRef) as SqliteRow | undefined;
    return row ? mapPendingConversationRow(row) : undefined;
  }

  setTitleGeneration(ref: string, state: string): void {
    this.sqlite.prepare(`
      update pending_conversations
      set raw_metadata_json = json_set(coalesce(raw_metadata_json, '{}'), '$.titleGeneration', ?)
      where ref = ?
    `).run(state, ref);
  }

  delete(ref: string): void {
    this.sqlite.prepare(`delete from pending_conversations where ref = ?`).run(ref);
    this.onMutation?.();
  }
}

function mapPendingConversationRow(row: SqliteRow): ConversationSummary {
  return {
    ref: String(row.ref),
    kind: 'pending',
    projectSlug: String(row.project_slug),
    provider: String(row.provider) as ConversationSummary['provider'],
    title: String(row.override_title ?? row.title),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    transcriptPath: optionalString(row.transcript_path),
    excerpt: undefined,
    isBound: Boolean(row.bound_session_id),
    boundSessionId: optionalString(row.bound_session_id),
    degraded: Boolean(row.degraded),
    rawMetadata: parseJson<Record<string, unknown>>(optionalString(row.raw_metadata_json)),
  };
}
