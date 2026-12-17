import Database from 'better-sqlite3';
import { compareConversationPlacement, type ConversationSummary, type ProviderId, type TreeConversation } from '@agent-console/shared';
import { treeVisibleBoundSessionSql } from '../../lib/bound-session-state.js';
import { isConversationVisibleInDiscovery } from '../../lib/conversation-visibility.js';
import { boolAsInt, optionalString, parseJson, type SqliteRow } from '../utils.js';

const closedConversationsSql = `
  select project_slug, provider, conversation_ref, max(updated_at) as last_closed_at
  from bound_sessions where status = 'ended' and should_restore = 0
  group by project_slug, provider, conversation_ref
`;

export function pickPreferredConversation(existing: ConversationSummary | undefined, candidate: ConversationSummary): ConversationSummary {
  if (!existing) return candidate;

  const existingTime = Date.parse(existing.updatedAt);
  const candidateTime = Date.parse(candidate.updatedAt);
  if (Number.isFinite(existingTime) && Number.isFinite(candidateTime) && existingTime !== candidateTime) {
    return candidateTime > existingTime ? candidate : existing;
  }

  if (existing.degraded !== candidate.degraded) {
    return existing.degraded ? candidate : existing;
  }

  if (!existing.transcriptPath && candidate.transcriptPath) {
    return candidate;
  }

  return existing;
}

export interface ProviderTreeSummarySnapshot {
  visible: TreeConversation[];
  hiddenRefs: Set<string>;
}

export class ConversationIndexRepo {
  private upsertStatement?: Database.Statement;
  constructor(
    private readonly sqlite: Database.Database,
    private readonly onMutation?: (projectSlug: string, provider: string) => void,
  ) {}

  upsert(item: ConversationSummary): void {
    if (!isConversationVisibleInDiscovery(item)) return;
    const statement = this.upsertStatement ??= this.sqlite.prepare(`
      insert into conversation_index (
        project_slug, provider, ref, kind, title, excerpt, created_at, updated_at,
        transcript_path, provider_conversation_id, branch, degraded, raw_metadata_json
      ) values (
        @project_slug, @provider, @ref, @kind, @title, @excerpt, @created_at, @updated_at,
        @transcript_path, @provider_conversation_id, @branch, @degraded, @raw_metadata_json
      ) on conflict(project_slug, provider, ref) do update set
        kind = excluded.kind, title = excluded.title, excerpt = excluded.excerpt,
        created_at = excluded.created_at, updated_at = excluded.updated_at,
        transcript_path = excluded.transcript_path,
        provider_conversation_id = excluded.provider_conversation_id,
        branch = excluded.branch, degraded = excluded.degraded,
        raw_metadata_json = excluded.raw_metadata_json
    `);
    statement.run({
      project_slug: item.projectSlug,
      provider: item.provider,
      ref: item.ref,
      kind: item.kind,
      title: item.title,
      excerpt: item.excerpt ?? null,
      created_at: item.createdAt ?? null,
      updated_at: item.updatedAt,
      transcript_path: item.transcriptPath ?? null,
      provider_conversation_id: item.providerConversationId ?? null,
      branch: item.branch ?? null,
      degraded: boolAsInt(item.degraded),
      raw_metadata_json: item.rawMetadata ? JSON.stringify(item.rawMetadata) : null,
    });
    this.onMutation?.(item.projectSlug, item.provider);
  }

  replace(projectSlug: string, provider: string, items: ConversationSummary[]): void {
    const clear = this.sqlite.prepare(`delete from conversation_index where project_slug = ? and provider = ?`);
    const deduped = new Map<string, ConversationSummary>();
    for (const item of items.filter(isConversationVisibleInDiscovery)) {
      deduped.set(item.ref, pickPreferredConversation(deduped.get(item.ref), item));
    }
    const tx = this.sqlite.transaction(() => {
      clear.run(projectSlug, provider);
      for (const item of deduped.values()) {
        this.upsert(item);
      }
    });
    tx();
    // Always notify, even when replacing with an empty list so cached provider history clears.
    this.onMutation?.(projectSlug, provider);
  }

  /**
   * Lightweight, composite-key scoped read for one project and provider. Avoids scanning the full table,
   * joining closed-session aggregates, or parsing large raw_metadata_json blobs (such as Claude projectPaths).
   */
  listTreeSummariesForProvider(projectSlug: string, provider: ProviderId): ProviderTreeSummarySnapshot {
    const rows = this.sqlite.prepare(`
      select
        ci.project_slug,
        ci.provider,
        ci.ref,
        ci.kind,
        coalesce(cto.title, ci.title) as title,
        substr(ci.excerpt, 1, 120) as excerpt,
        ci.created_at,
        ci.updated_at,
        ci.degraded,
        case when ci.provider = 'codex' then json_extract(ci.raw_metadata_json, '$.originator') end as originator,
        case when ci.provider = 'codex' then json_extract(ci.raw_metadata_json, '$.source') end as source
      from conversation_index ci
      left join conversation_title_overrides cto
        on cto.project_slug = ci.project_slug
       and cto.provider = ci.provider
       and cto.ref = ci.ref
      where ci.project_slug = ?
        and ci.provider = ?
    `).all(projectSlug, provider) as SqliteRow[];

    const visible: TreeConversation[] = [];
    const hiddenRefs = new Set<string>();
    for (const row of rows) {
      const ref = String(row.ref);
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
      const excerpt = optionalString(row.excerpt);
      const createdAt = optionalString(row.created_at);
      visible.push({
        ref,
        kind: row.kind === 'pending' ? 'pending' : 'history',
        projectSlug: String(row.project_slug),
        provider,
        title,
        ...(excerpt !== undefined ? { excerpt } : {}),
        ...(createdAt !== undefined ? { createdAt } : {}),
        updatedAt: String(row.updated_at),
        isBound: false,
        degraded: Boolean(row.degraded),
      });
    }
    visible.sort(compareConversationPlacement);
    return { visible, hiddenRefs };
  }

  list(): ConversationSummary[] {
    const rows = this.sqlite.prepare(`
      select ci.*, cto.title as override_title, bs.id as bound_session_id, closed.last_closed_at
      from conversation_index ci
      left join (${closedConversationsSql}) closed
        on closed.project_slug = ci.project_slug and closed.provider = ci.provider and closed.conversation_ref = ci.ref
      left join conversation_title_overrides cto
        on cto.project_slug = ci.project_slug and cto.provider = ci.provider and cto.ref = ci.ref
      left join bound_sessions bs
        on bs.project_slug = ci.project_slug
        and bs.provider = ci.provider
        and bs.conversation_ref = ci.ref
        and ${treeVisibleBoundSessionSql('bs')}
        and not exists (
          select 1
          from bound_sessions newer
          where newer.project_slug = bs.project_slug
            and newer.provider = bs.provider
            and newer.conversation_ref = bs.conversation_ref
            and ${treeVisibleBoundSessionSql('newer')}
            and (
              newer.updated_at > bs.updated_at
              or (newer.updated_at = bs.updated_at and newer.id > bs.id)
            )
        )
      order by coalesce(ci.created_at, ci.updated_at) desc, ci.ref asc
    `).all() as SqliteRow[];
    return rows.map(mapConversationIndexRow);
  }

  get(projectSlug: string, provider: string, ref: string): ConversationSummary | undefined {
    const row = this.sqlite.prepare(`
      select ci.*, cto.title as override_title, bs.id as bound_session_id, (
        -- One conversation's closed time through bound_sessions_conversation; joining closedConversationsSql grouped every
        -- session row on each call, and session watchers call this for every live session on each index refresh.
        select max(closed.updated_at) from bound_sessions closed
        where closed.project_slug = ci.project_slug and closed.provider = ci.provider and closed.conversation_ref = ci.ref
          and closed.status = 'ended' and closed.should_restore = 0
      ) as last_closed_at
      from conversation_index ci
      left join conversation_title_overrides cto
        on cto.project_slug = ci.project_slug and cto.provider = ci.provider and cto.ref = ci.ref
      left join bound_sessions bs
        on bs.project_slug = ci.project_slug
        and bs.provider = ci.provider
        and bs.conversation_ref = ci.ref
        and ${treeVisibleBoundSessionSql('bs')}
        and not exists (
          select 1
          from bound_sessions newer
          where newer.project_slug = bs.project_slug
            and newer.provider = bs.provider
            and newer.conversation_ref = bs.conversation_ref
            and ${treeVisibleBoundSessionSql('newer')}
            and (
              newer.updated_at > bs.updated_at
              or (newer.updated_at = bs.updated_at and newer.id > bs.id)
            )
        )
      where ci.project_slug = ? and ci.provider = ? and ci.ref = ?
      limit 1
    `).get(projectSlug, provider, ref) as SqliteRow | undefined;
    return row ? mapConversationIndexRow(row) : undefined;
  }

  /** The stored title, without a title override. */
  getStoredTitle(projectSlug: string, provider: string, ref: string): string | undefined {
    const row = this.sqlite.prepare(`
      select title from conversation_index where project_slug = ? and provider = ? and ref = ?
    `).get(projectSlug, provider, ref) as { title: string } | undefined;
    return row?.title;
  }

  listProjectSlugsForConversation(provider: string, ref: string): string[] {
    const rows = this.sqlite.prepare(`
      select distinct project_slug from conversation_index
      where provider = ? and ref = ?
    `).all(provider, ref) as Array<{ project_slug: string }>;
    return rows.map((row) => String(row.project_slug));
  }

  hasRows(): boolean {
    const row = this.sqlite.prepare(`select 1 from conversation_index limit 1`).get() as { 1: number } | undefined;
    return Boolean(row);
  }
}

function mapConversationIndexRow(row: SqliteRow): ConversationSummary {
  return {
    ref: String(row.ref),
    kind: row.kind === 'pending' ? 'pending' : 'history',
    projectSlug: String(row.project_slug),
    provider: String(row.provider) as ConversationSummary['provider'],
    title: String(row.override_title ?? row.title),
    excerpt: optionalString(row.excerpt),
    createdAt: optionalString(row.created_at),
    updatedAt: String(row.updated_at),
    transcriptPath: optionalString(row.transcript_path),
    providerConversationId: optionalString(row.provider_conversation_id),
    branch: optionalString(row.branch),
    isBound: Boolean(row.bound_session_id),
    boundSessionId: optionalString(row.bound_session_id),
    lastClosedAt: optionalString(row.last_closed_at),
    degraded: Boolean(row.degraded),
    rawMetadata: parseJson<Record<string, unknown>>(optionalString(row.raw_metadata_json)),
  };
}
