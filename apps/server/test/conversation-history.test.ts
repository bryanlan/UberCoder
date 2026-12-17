import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import {
  HISTORY_CHANGED_CODE,
  PROVIDERS,
  compareConversationPlacement,
  type BoundSession,
  type ConversationHistoryPage,
  type ConversationSummary,
  type ProviderId,
  type TreeResponse,
} from '@agent-console/shared';
import { AppDatabase } from '../src/db/database.js';
import { ConfigService } from '../src/config/service.js';
import { IndexingService } from '../src/indexing/indexing-service.js';
import { ProjectService } from '../src/projects/project-service.js';
import { ProviderRegistry } from '../src/providers/registry.js';
import { RealtimeEventBus } from '../src/realtime/event-bus.js';
import { registerEventRoutes } from '../src/routes/events.js';
import { registerProjectRoutes } from '../src/routes/projects.js';

const EXAMPLE_CONFIG = JSON.parse(
  fs.readFileSync(path.resolve(process.cwd(), '../../config/agent-console.example.json'), 'utf8'),
) as Record<string, unknown>;

function createFixture(projectSlugs: string[] = ['demo']) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'console-history-test-'));
  const projectsRoot = path.join(tempDir, 'projects');
  const projects: Record<string, { active: boolean; explicit: boolean; displayName: string; path: string }> = {};
  for (const slug of projectSlugs) {
    const projectDir = path.join(projectsRoot, slug);
    fs.mkdirSync(projectDir, { recursive: true });
    projects[slug] = { active: true, explicit: true, displayName: slug.toUpperCase(), path: projectDir };
  }
  const configPath = path.join(tempDir, 'config.json');
  const dbPath = path.join(tempDir, 'console.sqlite');
  fs.writeFileSync(configPath, JSON.stringify({
    ...EXAMPLE_CONFIG,
    projectsRoot,
    runtimeDir: path.join(tempDir, 'runtime'),
    databasePath: dbPath,
    projects,
  }));
  const configService = new ConfigService(configPath);
  const db = new AppDatabase(dbPath);
  const projectService = new ProjectService(configService);
  const providerRegistry = new ProviderRegistry(db.transcriptParseCache);
  const eventBus = new RealtimeEventBus();
  const indexing = new IndexingService(configService, projectService, providerRegistry, db, eventBus);
  return {
    tempDir,
    db,
    indexing,
    eventBus,
    cleanup: () => {
      db.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

function makeConversation(overrides: Partial<ConversationSummary> & { ref: string; updatedAt: string }): ConversationSummary {
  return {
    kind: 'history',
    projectSlug: 'demo',
    provider: 'codex',
    title: `Chat ${overrides.ref}`,
    createdAt: overrides.updatedAt,
    isBound: false,
    degraded: false,
    ...overrides,
  };
}

function makeSession(overrides: Partial<BoundSession> & { id: string; conversationRef: string }): BoundSession {
  return {
    provider: 'codex',
    projectSlug: 'demo',
    status: 'bound',
    shouldRestore: true,
    startedAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    isWorking: false,
    pid: 12345,
    eventLogPath: '/tmp/events.jsonl',
    ...overrides,
  };
}

describe('tree slimming, compression, caching, and conversation history pagination', () => {
  it('uses the composite primary key index for lightweight per-provider reads (no full table scan)', () => {
    const fixture = createFixture();
    try {
      const plan = fixture.db.sqlite.prepare(`
        EXPLAIN QUERY PLAN
        select ci.project_slug, ci.provider, ci.ref, ci.kind, coalesce(cto.title, ci.title) as title
        from conversation_index ci
        left join conversation_title_overrides cto
          on cto.project_slug = ci.project_slug and cto.provider = ci.provider and cto.ref = ci.ref
        where ci.project_slug = ? and ci.provider = ?
      `).all('demo', 'codex') as Array<{ detail: string }>;
      const ciStep = plan.find((row) => row.detail.includes('conversation_index'));
      expect(ciStep?.detail).toMatch(/SEARCH ci USING INDEX sqlite_autoindex_conversation_index/i);
    } finally {
      fixture.cleanup();
    }
  });

  it('slims conversation and bound-session projections while retaining excerpts (<=120 chars), synthetic markers, and discovery filters', async () => {
    const fixture = createFixture();
    try {
      await fixture.indexing.loadProjectMetadata();
      const longExcerpt = 'x'.repeat(250);
      fixture.db.conversationIndex.upsert(makeConversation({
        ref: 'visible-1',
        provider: 'claude',
        title: 'Visible Claude Chat',
        excerpt: longExcerpt,
        updatedAt: '2026-12-01T12:00:00.000Z',
        transcriptPath: '/tmp/claude/visible-1.jsonl',
        providerConversationId: 'visible-1',
        branch: 'main',
        rawMetadata: { projectPaths: Array.from({ length: 100 }, (_, i) => `/home/bryan/code/demo/subdir-${i}`) },
      }));
      fixture.db.conversationIndex.upsert(makeConversation({
        ref: 'issue-ref',
        provider: 'codex',
        title: '#109 lane work',
        updatedAt: '2026-12-01T11:00:00.000Z',
      }));
      // Insert hidden rows directly via SQL to prove SQL-level filtering even if pre-existing rows exist.
      fixture.db.sqlite.prepare(`
        insert into conversation_index (project_slug, provider, ref, kind, title, updated_at, degraded, raw_metadata_json)
        values ('demo', 'codex', 'hidden-exec', 'history', 'Automated run', '2026-12-01T13:00:00.000Z', 0, '{"originator":"codex_exec"}'),
               ('demo', 'codex', 'hidden-heading', 'history', '### Review prompt', '2026-12-01T13:01:00.000Z', 0, null)
      `).run();
      fixture.db.titleOverrides.set('demo', 'claude', 'visible-1', 'Renamed Claude Chat', '2026-12-01T12:30:00.000Z');
      // Synthetic live session with no indexed row
      fixture.db.boundSessions.upsert(makeSession({
        id: 'sess-synth',
        provider: 'antigravity',
        conversationRef: 'native-synth-1',
        title: 'Live Antigravity',
        startedAt: '2026-12-01T14:00:00.000Z',
        updatedAt: '2026-12-01T14:00:00.000Z',
      }));

      const tree = fixture.indexing.getTree({ history: 'window' });
      const project = tree.projects[0]!;
      const claudeChat = project.providers.claude.conversations.find((c) => c.ref === 'visible-1')!;
      expect(claudeChat).toBeDefined();
      expect(claudeChat.title).toBe('Renamed Claude Chat');
      expect(claudeChat.excerpt).toBe('x'.repeat(120));
      expect(claudeChat.rawMetadata).toBeUndefined();
      expect(claudeChat.transcriptPath).toBeUndefined();
      expect(claudeChat.providerConversationId).toBeUndefined();
      expect(claudeChat.branch).toBeUndefined();
      expect(claudeChat.lastClosedAt).toBeUndefined();

      const codexRefs = project.providers.codex.conversations.map((c) => c.ref);
      expect(codexRefs).toContain('issue-ref');
      expect(codexRefs).not.toContain('hidden-exec');
      expect(codexRefs).not.toContain('hidden-heading');

      const synthChat = project.providers.antigravity.conversations.find((c) => c.ref === 'native-synth-1')!;
      expect(synthChat.rawMetadata).toEqual({ syntheticSessionPlaceholder: true });

      const treeSession = tree.boundSessions.find((s) => s.id === 'sess-synth')!;
      expect(treeSession.pid).toBeUndefined();
      expect(treeSession.eventLogPath).toBeUndefined();
    } finally {
      fixture.cleanup();
    }
  });

  it('negotiates gzip, honors ETag/If-None-Match 304, preserves Vary, and invalidates on DB mutations', async () => {
    const fixture = createFixture();
    await fixture.indexing.loadProjectMetadata();
    for (let i = 0; i < 40; i += 1) {
      fixture.db.conversationIndex.upsert(makeConversation({
        ref: `conv-${String(i).padStart(3, '0')}`,
        updatedAt: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString(),
        excerpt: `Conversation summary number ${i} with enough repeated text to exceed the gzip threshold.`,
      }));
    }

    const app = fastify();
    await registerProjectRoutes(
      app,
      { ensureAuthenticated: async () => undefined } as never,
      fixture.indexing,
      { observeSessions: async () => undefined, autoTrackConversations: async () => ({ attempted: 0, tracked: [], failed: [] }) } as never,
      ['codex', 'antigravity'],
    );
    await app.ready();

    try {
      // Gzip negotiated
      const gzRes = await app.inject({
        method: 'GET',
        url: '/api/projects/tree',
        headers: { 'accept-encoding': 'gzip, deflate' },
      });
      expect(gzRes.statusCode).toBe(200);
      expect(gzRes.headers['content-encoding']).toBe('gzip');
      expect(gzRes.headers['vary']).toContain('Accept-Encoding');
      expect(gzRes.headers['cache-control']).toBe('private, no-cache');
      const etag = String(gzRes.headers['etag']);
      expect(etag).toMatch(/^W\/"tree-/);
      const parsedGz = JSON.parse(gunzipSync(gzRes.rawPayload).toString('utf8')) as TreeResponse;
      expect(parsedGz.structuredProviders).toEqual(['codex', 'antigravity']);

      // Explicit gzip exclusion returns identity
      const idRes = await app.inject({
        method: 'GET',
        url: '/api/projects/tree',
        headers: { 'accept-encoding': 'gzip;q=0, identity;q=1' },
      });
      expect(idRes.statusCode).toBe(200);
      expect(idRes.headers['content-encoding']).toBeUndefined();
      expect(idRes.headers['etag']).toBe(etag);

      // Matching If-None-Match returns 304 with empty body
      const notMod = await app.inject({
        method: 'GET',
        url: '/api/projects/tree',
        headers: { 'if-none-match': `"other", ${etag}`, 'accept-encoding': 'gzip' },
      });
      expect(notMod.statusCode).toBe(304);
      expect(notMod.rawPayload.byteLength).toBe(0);

      // Mutating a title override invalidates the cached tree and changes the ETag
      fixture.db.titleOverrides.set('demo', 'codex', 'conv-039', 'Updated Title', '2026-12-02T00:00:00.000Z');
      const afterRename = await app.inject({
        method: 'GET',
        url: '/api/projects/tree',
        headers: { 'if-none-match': etag, 'accept-encoding': 'identity' },
      });
      expect(afterRename.statusCode).toBe(200);
      expect(afterRename.headers['etag']).not.toBe(etag);
      const renamedTree = afterRename.json() as TreeResponse;
      expect(renamedTree.projects[0]!.providers.codex.conversations.find((c) => c.ref === 'conv-039')?.title).toBe('Updated Title');

      // Auto-route update bumps bound_sessions.updated_at and invalidates cached tree ETag (no stale 304)
      fixture.db.boundSessions.upsert(makeSession({
        id: 'sess-auto',
        provider: 'codex',
        conversationRef: 'conv-039',
        startedAt: '2026-12-02T00:00:00.000Z',
        updatedAt: '2026-12-02T00:00:00.000Z',
      }));
      const beforeAuto = await app.inject({ method: 'GET', url: '/api/projects/tree', headers: { 'accept-encoding': 'identity' } });
      const autoEtag = String(beforeAuto.headers['etag']);
      fixture.db.boundSessions.setAutoRoute('sess-auto', { routePending: true }, '2026-12-02T01:00:00.000Z');
      const afterAuto = await app.inject({
        method: 'GET',
        url: '/api/projects/tree',
        headers: { 'if-none-match': autoEtag, 'accept-encoding': 'identity' },
      });
      expect(afterAuto.statusCode).toBe(200);
      expect(afterAuto.headers['etag']).not.toBe(autoEtag);
      expect((afterAuto.json() as TreeResponse).boundSessions.find((s) => s.id === 'sess-auto')?.updatedAt).toBe('2026-12-02T01:00:00.000Z');
    } finally {
      await app.close();
      fixture.cleanup();
    }
  });

  it('reconstructs complete history across pages with no duplicates/omissions, preserves old recently-active chats, and rejects invalid/stale cursors', async () => {
    const fixture = createFixture(['demo', 'other']);
    await fixture.indexing.loadProjectMetadata();

    // Create 130 unbound Codex conversations (with an old-created but very recently updated conversation + tied createdAt)
    for (let i = 0; i < 125; i += 1) {
      const createdAt = new Date(Date.UTC(2026, 6, 1, 0, i)).toISOString();
      fixture.db.conversationIndex.upsert(makeConversation({
        ref: `codex-${String(i).padStart(3, '0')}`,
        provider: 'codex',
        createdAt,
        updatedAt: createdAt,
      }));
    }
    // Tied createdAt pair
    const tiedTime = '2026-06-15T00:00:00.000Z';
    fixture.db.conversationIndex.upsert(makeConversation({ ref: 'tied-b', provider: 'codex', createdAt: tiedTime, updatedAt: tiedTime }));
    fixture.db.conversationIndex.upsert(makeConversation({ ref: 'tied-a', provider: 'codex', createdAt: tiedTime, updatedAt: tiedTime }));
    // Old-created conversation that was just updated (must be in initial mobile window and NOT duplicated in pages!)
    fixture.db.conversationIndex.upsert(makeConversation({
      ref: 'ancient-but-hot',
      provider: 'codex',
      createdAt: '2024-01-01T00:00:00.000Z',
      updatedAt: '2026-12-16T23:59:00.000Z',
    }));
    // Old bound conversation (must ALWAYS be in initial window)
    fixture.db.conversationIndex.upsert(makeConversation({
      ref: 'ancient-bound',
      provider: 'codex',
      createdAt: '2023-01-01T00:00:00.000Z',
      updatedAt: '2023-01-01T00:00:00.000Z',
    }));
    fixture.db.boundSessions.upsert(makeSession({
      id: 'sess-ancient',
      provider: 'codex',
      conversationRef: 'ancient-bound',
      startedAt: '2023-01-01T00:00:00.000Z',
      updatedAt: '2023-01-01T00:00:00.000Z',
    }));
    // Other project isolation row
    fixture.db.conversationIndex.upsert(makeConversation({
      projectSlug: 'other',
      ref: 'other-proj-chat',
      provider: 'codex',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    }));

    const app = fastify();
    await registerProjectRoutes(
      app,
      { ensureAuthenticated: async () => undefined } as never,
      fixture.indexing,
      { observeSessions: async () => undefined, autoTrackConversations: async () => ({ attempted: 0, tracked: [], failed: [] }) } as never,
      ['codex'],
    );
    await app.ready();

    try {
      const fullTree = fixture.indexing.getTree();
      const expectedAllCodexRefs = fullTree.projects.find((p) => p.slug === 'demo')!.providers.codex.conversations.map((c) => c.ref);

      const treeRes = await app.inject({ method: 'GET', url: '/api/projects/tree' });
      expect(treeRes.statusCode).toBe(200);
      const tree = treeRes.json() as TreeResponse;
      const demoCodex = tree.projects.find((p) => p.slug === 'demo')!.providers.codex;

      expect(demoCodex.conversations.map((c) => c.ref)).toContain('ancient-bound');
      expect(demoCodex.conversations.map((c) => c.ref)).toContain('ancient-but-hot');
      expect(demoCodex.conversations.length).toBeLessThan(expectedAllCodexRefs.length);
      expect(demoCodex.history?.totalConversationCount).toBe(expectedAllCodexRefs.length);
      expect(demoCodex.history?.hasMoreHistory).toBe(true);
      expect(demoCodex.history?.nextCursor).toBeTruthy();

      // Page through all remaining history
      const firstCursor = demoCodex.history!.nextCursor!;
      const collected: ConversationSummary[] = [...demoCodex.conversations];
      const seenPageRefs = new Set(demoCodex.conversations.map((c) => c.ref));
      let cursor: string | undefined = firstCursor;
      let pages = 0;
      while (cursor) {
        const res = await app.inject({
          method: 'GET',
          url: `/api/projects/demo/history?provider=codex&cursor=${encodeURIComponent(cursor)}&limit=30`,
        });
        expect(res.statusCode).toBe(200);
        const page = res.json() as ConversationHistoryPage;
        expect(page.projectSlug).toBe('demo');
        expect(page.provider).toBe('codex');
        for (const item of page.conversations) {
          expect(seenPageRefs.has(item.ref)).toBe(false);
          seenPageRefs.add(item.ref);
          collected.push(item);
        }
        pages += 1;
        cursor = page.history.hasMoreHistory ? page.history.nextCursor : undefined;
      }

      expect(pages).toBeGreaterThanOrEqual(2);
      collected.sort(compareConversationPlacement);
      expect(collected.map((c) => c.ref)).toEqual(expectedAllCodexRefs);

      // Invalid cursor -> 400; unknown project -> 404; limit > 100 -> 400
      expect((await app.inject({ method: 'GET', url: '/api/projects/demo/history?provider=codex&cursor=not-valid' })).statusCode).toBe(400);
      expect((await app.inject({ method: 'GET', url: '/api/projects/unknown/history?provider=codex' })).statusCode).toBe(404);
      expect((await app.inject({ method: 'GET', url: '/api/projects/demo/history?provider=codex&limit=101' })).statusCode).toBe(400);

      // Live session update that doesn't change remaining history preserves historyRevision!
      fixture.db.boundSessions.upsert(makeSession({
        id: 'sess-ancient',
        provider: 'codex',
        conversationRef: 'ancient-bound',
        startedAt: '2023-01-01T00:00:00.000Z',
        updatedAt: '2026-12-16T23:59:59.000Z',
        isWorking: true,
      }));
      const stillValid = await app.inject({
        method: 'GET',
        url: `/api/projects/demo/history?provider=codex&cursor=${encodeURIComponent(firstCursor)}&limit=10`,
      });
      expect(stillValid.statusCode).toBe(200);

      // Renaming an older conversation in remaining history changes revision -> 409 HISTORY_CHANGED
      fixture.db.titleOverrides.set('demo', 'codex', 'codex-000', 'Renamed Ancient', '2026-12-17T00:00:00.000Z');
      const staleRes = await app.inject({
        method: 'GET',
        url: `/api/projects/demo/history?provider=codex&cursor=${encodeURIComponent(firstCursor)}&limit=10`,
      });
      expect(staleRes.statusCode).toBe(409);
      expect(staleRes.json()).toMatchObject({ code: HISTORY_CHANGED_CODE });
    } finally {
      await app.close();
      fixture.cleanup();
    }
  });

  it('auto-tracks >60 recent unbound Codex conversations on POST /api/projects/refresh even when outside the HTTP window', async () => {
    const fixture = createFixture();
    await fixture.indexing.loadProjectMetadata();
    const nowMs = Date.now();
    const iso = (offsetMs: number) => new Date(nowMs + offsetMs).toISOString();

    for (let i = 0; i < 70; i += 1) {
      fixture.db.conversationIndex.upsert(makeConversation({
        ref: `recent-codex-${String(i).padStart(2, '0')}`,
        provider: 'codex',
        createdAt: iso(-(i + 1) * 60_000),
        updatedAt: iso(-(i + 1) * 60_000),
      }));
    }
    // Non-eligible controls
    fixture.db.conversationIndex.upsert(makeConversation({ ref: 'too-old-codex', provider: 'codex', updatedAt: iso(-(9 * 60 * 60 * 1000)) }));
    fixture.db.conversationIndex.upsert(makeConversation({ ref: 'degraded-codex', provider: 'codex', updatedAt: iso(-60_000), degraded: true }));
    fixture.db.conversationIndex.upsert(makeConversation({ ref: 'recent-claude', provider: 'claude', updatedAt: iso(-60_000) }));

    const autoTrackConversations = vi.fn(async (conversations: ConversationSummary[]) => ({
      attempted: conversations.length,
      tracked: [],
      failed: [],
    }));
    const refreshAllSpy = vi.spyOn(fixture.indexing, 'refreshAll').mockResolvedValue(undefined);

    const app = fastify();
    await registerProjectRoutes(
      app,
      { ensureAuthenticated: async () => undefined } as never,
      fixture.indexing,
      { observeSessions: async () => undefined, autoTrackConversations } as never,
      ['codex'],
    );
    await app.ready();

    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/projects/refresh',
        payload: { autoTrackRecent: true },
      });
      expect(res.statusCode).toBe(200);
      expect(refreshAllSpy).toHaveBeenCalledTimes(1);
      expect(autoTrackConversations).toHaveBeenCalledTimes(1);
      const passedRefs = autoTrackConversations.mock.calls[0]![0].map((c) => c.ref);
      expect(passedRefs).toHaveLength(70);
      expect(passedRefs).not.toContain('too-old-codex');
      expect(passedRefs).not.toContain('degraded-codex');
      expect(passedRefs).not.toContain('recent-claude');
      // HTTP response itself is still windowed (< 70 Codex conversations)
      const body = res.json() as TreeResponse;
      expect(body.projects[0]!.providers.codex.conversations.length).toBeLessThan(70);
      expect(body.projects[0]!.providers.codex.history?.totalConversationCount).toBe(72);
    } finally {
      await app.close();
      fixture.cleanup();
    }
  });

  it('keeps GET /api/events SSE streaming unbuffered and uncompressed even when Accept-Encoding: gzip is sent', async () => {
    const eventBus = new RealtimeEventBus();
    const app = fastify();
    await registerEventRoutes(app, { ensureAuthenticated: async () => undefined } as never, eventBus);
    const address = await app.listen({ host: '127.0.0.1', port: 0 });

    try {
      const received = await new Promise<{ headers: http.IncomingHttpHeaders; chunks: string[] }>((resolve, reject) => {
        const req = http.get(`${address}/api/events`, { headers: { 'Accept-Encoding': 'gzip' } }, (res) => {
          const chunks: string[] = [];
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            chunks.push(chunk);
            if (chunks.length === 1) {
              // Emit a second event only AFTER initial heartbeat arrives, proving unbuffered delivery.
              eventBus.emit({ type: 'conversation.index-updated', timestamp: '2026-12-17T00:00:00.000Z' });
            } else if (chunks.join('').includes('conversation.index-updated')) {
              req.destroy();
              resolve({ headers: res.headers, chunks });
            }
          });
        });
        req.on('error', (err) => {
          if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(err);
        });
      });

      expect(received.headers['content-type']).toContain('text/event-stream');
      expect(received.headers['content-encoding']).toBeUndefined();
      expect(received.chunks.join('')).toContain('"type":"heartbeat"');
      expect(received.chunks.join('')).toContain('"type":"conversation.index-updated"');
    } finally {
      await app.close();
    }
  });
});
