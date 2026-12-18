import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { visibleModelMatchesTarget } from '@agent-console/shared';
import { AppDatabase } from '../src/db/database.js';
import { RealtimeEventBus } from '../src/realtime/event-bus.js';
import { registerConversationRoutes } from '../src/routes/conversations.js';
import { PEER_WAKE_PROMPT } from '../src/coordination/wake.js';
import { ProviderRegistry } from '../src/providers/registry.js';
import { AntigravityProvider } from '../src/providers/antigravity-provider.js';
import { parseAntigravityConversationFile } from '../src/providers/transcripts/antigravity.js';
import {
  antigravityBrainRoot,
  antigravityCompactTranscriptPath,
  antigravityMetadataPath,
  antigravityTranscriptPath,
  antigravityTurnSettled,
  readAntigravityTurnBaseline,
  resolveAntigravityTranscriptPath,
} from '../src/providers/antigravity-store.js';
import { loadProviderConversationFromSummary } from '../src/lib/provider-conversation-cache.js';
import { formatSessionStartContext } from '../src/coordination/console-registration.js';
import { getProviderTranscriptWatchPaths } from '../src/indexing/indexing-service.js';
import type { MergedProviderSettings } from '../src/config/service.js';
import type { ActiveProject } from '../src/projects/project-service.js';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true }))); });

const project = (projectPath: string, extra: Partial<ActiveProject> = {}): ActiveProject => ({
  slug: 'demo', directoryName: 'demo', displayName: 'Demo', rootPath: projectPath, path: projectPath, matchPaths: [projectPath],
  allowedLocalhostPorts: [], tags: [], config: { active: true, explicit: false, displayName: 'Demo', allowedLocalhostPorts: [], tags: [], providers: {} }, ...extra,
});
const settings = (dataDir: string): MergedProviderSettings => ({ id: 'antigravity', enabled: true, discoveryRoot: dataDir });

async function writeSession(dataDir: string, id: string, options: {
  cwd?: string;
  title?: string;
  isInternal?: boolean;
  steps?: Record<string, unknown>[];
  compactSteps?: Record<string, unknown>[];
  compactOnly?: boolean;
} = {}) {
  const fullTranscript = antigravityTranscriptPath(dataDir, id);
  const compactTranscript = antigravityCompactTranscriptPath(dataDir, id);
  await fs.mkdir(path.dirname(fullTranscript), { recursive: true });
  const steps = options.steps ?? [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-11-28T15:00:00Z',
      content: '<USER_REQUEST>\nFix the parser\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-11-28T07:00:00-08:00.\n</ADDITIONAL_METADATA>',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-28T15:00:01Z',
      model: 'gemini-4-neon-high',
      tool_calls: [{ name: 'read_file', args: { Path: '/tmp/foo' } }],
    },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-28T15:00:02Z',
      model: 'gemini-4-neon-high',
      content: 'Fixed it.',
    },
  ];
  const compactSteps = options.compactSteps ?? steps;
  await fs.writeFile(compactTranscript, `${compactSteps.map(step => JSON.stringify(step)).join('\n')}\n`);
  if (!options.compactOnly) {
    await fs.writeFile(fullTranscript, `${steps.map(step => JSON.stringify(step)).join('\n')}\n`);
  }

  const metaPath = antigravityMetadataPath(dataDir);
  await fs.mkdir(path.dirname(metaPath), { recursive: true });
  let existing: { conversations: Record<string, unknown> } = { conversations: {} };
  try {
    existing = JSON.parse(await fs.readFile(metaPath, 'utf8')) as { conversations: Record<string, unknown> };
  } catch { /* fresh metadata file */ }
  existing.conversations[id] = {
    summary: {
      ID: id,
      Title: options.title ?? '',
      UpdatedAt: '2026-11-28T15:00:02Z',
      WorkspaceURIs: options.cwd ? [pathToFileURL(options.cwd).href] : [],
      Internal: options.isInternal ?? false,
    },
    is_internal: options.isInternal ?? false,
  };
  await fs.writeFile(metaPath, JSON.stringify(existing, null, 2));
  return options.compactOnly ? compactTranscript : fullTranscript;
}

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'antigravity-provider-'));
  roots.push(root);
  return { root, dataDir: path.join(root, '.gemini', 'antigravity-cli'), projectPath: path.join(root, 'work', 'demo') };
}

describe('Antigravity conversation history', () => {
  it('extracts user requests, skips tool-only planner steps, normalizes model names, and matches visible targets', async () => {
    const { dataDir, projectPath } = await fixture();
    const file = await writeSession(dataDir, 'sess-1', { cwd: projectPath, title: 'Parser bug' });
    const parsed = await parseAntigravityConversationFile({ filePath: file, provider: 'antigravity', projectSlug: 'demo', conversationRef: 'sess-1' });
    expect(parsed.displayMessages.map(message => [message.role, message.text])).toEqual([
      ['user', 'Fix the parser'],
      ['assistant', 'Fixed it.'],
    ]);
    expect(parsed.summary).toMatchObject({
      ref: 'sess-1',
      kind: 'history',
      provider: 'antigravity',
      title: 'Parser bug',
      model: 'gemini-4-neon high',
      transcriptPath: file,
      degraded: false,
      excerpt: 'Fixed it.',
    });
    expect([...parsed.projectPaths]).toEqual([path.resolve(projectPath)]);
    expect(visibleModelMatchesTarget('antigravity', { model: 'gemini-4-neon', effort: 'high' }, parsed.summary.model)).toBe(true);
    expect(visibleModelMatchesTarget('antigravity', { model: 'gemini-4-neon', effort: 'high' }, 'gemini-4-neon-high')).toBe(true);
    expect(visibleModelMatchesTarget('antigravity', { model: 'gemini-helium', effort: 'high' }, parsed.summary.model)).toBe(false);
    expect(visibleModelMatchesTarget('antigravity', { model: 'gemini-helium', effort: 'high' }, 'gemini-helium-high')).toBe(true);
  });

  it('strips the coordination session-start block and detects peer wakes', async () => {
    const { dataDir, projectPath } = await fixture();
    const block = formatSessionStartContext({
      assignment: { id: 'a1', status: 'active', continuation: null, supervisorId: null, awaiting: null, recovery: null },
      pendingMessageCount: 0, messages: [],
    }, 'a1', '/usr/local/bin/coordination-helper');
    const file = await writeSession(dataDir, 'sess-2', {
      cwd: projectPath,
      steps: [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-11-28T15:00:00Z', content: `<USER_REQUEST>\n${block}\n\nFix the thing\n</USER_REQUEST>` },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-28T15:00:01Z', model: 'gemini-helium-high', content: 'Done.' },
        { step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-11-28T15:00:02Z', content: `<USER_REQUEST>\n${PEER_WAKE_PROMPT}\n</USER_REQUEST>` },
        { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-28T15:00:03Z', model: 'gemini-helium-high', content: 'Replied to peers.' },
      ],
    });
    const parsed = await parseAntigravityConversationFile({ filePath: file, provider: 'antigravity', projectSlug: 'demo', conversationRef: 'sess-2' });
    expect(parsed.messages.map(entry => [entry.role, entry.text])).toEqual([
      ['user', 'Fix the thing'],
      ['assistant', 'Done.'],
      ['status', 'Agent responding to peer messages.'],
      ['assistant', 'Replied to peers.'],
    ]);
  });

  it('lists project conversations, skips internal sessions, includes unmapped ones as degraded, and watches brain + metadata', async () => {
    const { dataDir, projectPath, root } = await fixture();
    const otherPath = path.join(root, 'work', 'other');
    await writeSession(dataDir, 'mine', { cwd: projectPath, title: 'Mine' });
    await writeSession(dataDir, 'theirs', { cwd: otherPath, title: 'Theirs' });
    await writeSession(dataDir, 'internal', { cwd: projectPath, title: 'Internal', isInternal: true });
    await writeSession(dataDir, 'loose', { title: 'Loose' });

    const provider = new AntigravityProvider();
    const listed = await provider.listConversations(project(projectPath), settings(dataDir));
    expect(listed.map(summary => summary.ref).sort()).toEqual(['loose', 'mine']);
    expect(listed.find(summary => summary.ref === 'loose')).toMatchObject({ degraded: true });
    expect(listed.find(summary => summary.ref === 'mine')).toMatchObject({ degraded: false, projectSlug: 'demo' });
    expect(await provider.getConversation(project(projectPath), 'theirs', settings(dataDir))).toBeNull();
    expect(await provider.getConversation(project(projectPath), 'internal', settings(dataDir))).toBeNull();
    expect(getProviderTranscriptWatchPaths('antigravity', dataDir)).toEqual([
      antigravityBrainRoot(dataDir),
      antigravityMetadataPath(dataDir),
    ]);
  });

  it('detects whether a running turn settled on disk after a baseline step index', async () => {
    const { dataDir, projectPath } = await fixture();
    const file = await writeSession(dataDir, 'sess-turn', {
      cwd: projectPath,
      steps: [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-11-28T15:00:00Z', content: '<USER_REQUEST>\nhi\n</USER_REQUEST>' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-28T15:00:01Z', model: 'gemini-4-neon-high', content: 'hello' },
      ],
    });
    const baseline = readAntigravityTurnBaseline(file);
    expect(baseline).toEqual({ lastStepIndex: 1 });
    expect(antigravityTurnSettled(file, baseline)).toBe('running');

    await fs.appendFile(file, `${JSON.stringify({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-28T15:00:02Z', tool_calls: [{ name: 'read_file' }] })}\n`);
    expect(antigravityTurnSettled(file, baseline)).toBe('running');

    await fs.appendFile(file, `${JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-28T15:00:03Z', content: 'all done' })}\n`);
    expect(antigravityTurnSettled(file, baseline)).toBe('finished');
  });

  it('prefers untruncated transcript_full.jsonl over compact transcript.jsonl and upgrades stale compact paths', async () => {
    const { dataDir, projectPath } = await fixture();
    const fullUser = `Start of prompt ${'A'.repeat(4000)} end of prompt`;
    const fullReply = `Start of long answer ${'B'.repeat(4000)} end of long answer`;
    const fullFile = await writeSession(dataDir, 'sess-full', {
      cwd: projectPath,
      title: 'Long reply',
      steps: [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-11-28T15:00:00Z', content: `<USER_REQUEST>\n${fullUser}\n</USER_REQUEST>` },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-28T15:00:01Z', model: 'gemini-4-neon-high', content: fullReply },
      ],
      compactSteps: [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-11-28T15:00:00Z', content: '<USER_REQUEST>\nStart of prompt \n<truncated 3800 bytes>\n end of prompt\n</USER_REQUEST>', truncated_fields: ['content'] },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-28T15:00:01Z', model: 'gemini-4-neon-high', content: 'Start of long answer \n<truncated 3834 bytes>\n end of long answer', truncated_fields: ['content'] },
      ],
    });
    const compactFile = antigravityCompactTranscriptPath(dataDir, 'sess-full');

    const provider = new AntigravityProvider();
    const listed = await provider.listConversations(project(projectPath), settings(dataDir));
    expect(listed).toHaveLength(1);
    expect(listed[0]?.transcriptPath).toBe(fullFile);

    const conversation = await provider.getConversation(project(projectPath), 'sess-full', settings(dataDir));
    expect(conversation?.messages.map(m => [m.role, m.text])).toEqual([
      ['user', fullUser],
      ['assistant', fullReply],
    ]);

    // A stale index row still pointing to compact transcript.jsonl upgrades to sibling transcript_full.jsonl.
    const parsedFromCompactPath = await parseAntigravityConversationFile({
      filePath: compactFile, provider: 'antigravity', projectSlug: 'demo', conversationRef: 'sess-full',
    });
    expect(parsedFromCompactPath.summary.transcriptPath).toBe(fullFile);
    expect(parsedFromCompactPath.displayMessages.map(m => [m.role, m.text])).toEqual([
      ['user', fullUser],
      ['assistant', fullReply],
    ]);
  });

  it('falls back to compact transcript.jsonl when transcript_full.jsonl is absent', async () => {
    const { dataDir, projectPath } = await fixture();
    const compactFile = await writeSession(dataDir, 'sess-compact-only', { cwd: projectPath, title: 'Compact only', compactOnly: true });

    const provider = new AntigravityProvider();
    const listed = await provider.listConversations(project(projectPath), settings(dataDir));
    expect(listed).toHaveLength(1);
    expect(listed[0]?.transcriptPath).toBe(compactFile);

    const conversation = await provider.getConversation(project(projectPath), 'sess-compact-only', settings(dataDir));
    expect(conversation?.messages.map(m => [m.role, m.text])).toEqual([
      ['user', 'Fix the parser'],
      ['assistant', 'Fixed it.'],
    ]);

    // Turn settlement also falls back cleanly if given the full path while only the compact log exists.
    const fullPath = antigravityTranscriptPath(dataDir, 'sess-compact-only');
    expect(readAntigravityTurnBaseline(fullPath)).toEqual({ lastStepIndex: 2 });
    expect(antigravityTurnSettled(fullPath, { lastStepIndex: 1 })).toBe('finished');
  });

  it('handles 0-byte full transcripts and arbitrary filenames cleanly in resolveAntigravityTranscriptPath', async () => {
    const { dataDir, projectPath } = await fixture();
    const compactFile = await writeSession(dataDir, 'sess-empty-full', { cwd: projectPath, title: 'Empty full', compactOnly: true });
    const fullFile = antigravityTranscriptPath(dataDir, 'sess-empty-full');
    await fs.writeFile(fullFile, '');

    // Empty transcript_full.jsonl with non-empty transcript.jsonl falls back to compact.
    expect(resolveAntigravityTranscriptPath(fullFile)).toBe(compactFile);
    expect(resolveAntigravityTranscriptPath(compactFile)).toBe(compactFile);
    const provider = new AntigravityProvider();
    const listed = await provider.listConversations(project(projectPath), settings(dataDir));
    expect(listed.find(summary => summary.ref === 'sess-empty-full')?.transcriptPath).toBe(compactFile);

    // Empty transcript_full.jsonl with empty or absent transcript.jsonl stays on full.
    await fs.writeFile(compactFile, '');
    expect(resolveAntigravityTranscriptPath(fullFile)).toBe(fullFile);
    expect(resolveAntigravityTranscriptPath(compactFile)).toBe(fullFile);
    await fs.unlink(compactFile);
    expect(resolveAntigravityTranscriptPath(fullFile)).toBe(fullFile);

    // Arbitrary filenames pass through unchanged.
    const otherFile = path.join(path.dirname(fullFile), 'other.jsonl');
    expect(resolveAntigravityTranscriptPath(otherFile)).toBe(otherFile);
  });

  it('stats and caches transcript_full.jsonl directly in provider-conversation-cache even when given a stale compact path', async () => {
    const { dataDir, projectPath } = await fixture();
    const step0 = { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-11-28T15:00:00Z', content: '<USER_REQUEST>\nHello\n</USER_REQUEST>' };
    const step1 = { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-28T15:00:01Z', model: 'gemini-4-neon-high', content: 'First reply' };
    const step2Compact = { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-28T15:00:02Z', model: 'gemini-4-neon-high', content: 'Short \n<truncated 100 bytes>\n tail', truncated_fields: ['content'] };
    const step2Full = { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-28T15:00:02Z', model: 'gemini-4-neon-high', content: 'Complete second reply without truncation' };

    // Simulate agy writing compact step 2 before full step 2 has landed.
    const fullFile = await writeSession(dataDir, 'sess-cache-race', {
      cwd: projectPath,
      title: 'Cache race',
      steps: [step0, step1],
      compactSteps: [step0, step1, step2Compact],
    });
    const compactFile = antigravityCompactTranscriptPath(dataDir, 'sess-cache-race');
    const staleSummary = {
      ref: 'sess-cache-race',
      kind: 'history' as const,
      projectSlug: 'demo',
      provider: 'antigravity' as const,
      title: 'Cache race',
      updatedAt: '2026-11-28T15:00:02Z',
      transcriptPath: compactFile,
      isBound: false,
      degraded: false,
    };

    const beforeFullWrite = await loadProviderConversationFromSummary(staleSummary);
    expect(beforeFullWrite?.summary.transcriptPath).toBe(fullFile);
    expect(beforeFullWrite?.messages.map(m => m.text)).toEqual(['Hello', 'First reply']);

    // Now full step 2 lands while compact stays unchanged: cache must invalidate on transcript_full.jsonl's stat.
    await fs.appendFile(fullFile, `${JSON.stringify(step2Full)}\n`);
    const afterFullWrite = await loadProviderConversationFromSummary(staleSummary);
    expect(afterFullWrite?.summary.transcriptPath).toBe(fullFile);
    expect(afterFullWrite?.messages.map(m => m.text)).toEqual(['Hello', 'First reply', 'Complete second reply without truncation']);

    // And a summary pointing at transcript_full.jsonl on a compact-only session resolves to compact cleanly.
    const compactOnlyFile = await writeSession(dataDir, 'sess-cache-compact-only', { cwd: projectPath, title: 'Compact cache', compactOnly: true });
    const compactOnlyFullPath = antigravityTranscriptPath(dataDir, 'sess-cache-compact-only');
    const compactLoaded = await loadProviderConversationFromSummary({
      ...staleSummary,
      ref: 'sess-cache-compact-only',
      transcriptPath: compactOnlyFullPath,
    });
    expect(compactLoaded?.summary.transcriptPath).toBe(compactOnlyFile);
    expect(compactLoaded?.messages.map(m => m.text)).toEqual(['Fix the parser', 'Fixed it.']);
  });

  it('heals a stale compact transcriptPath in conversation_index and reports full transcriptSizeBytes on route reads', async () => {
    const { root, dataDir, projectPath } = await fixture();
    const fullReply = `Complete answer ${'Z'.repeat(4000)} tail`;
    const fullFile = await writeSession(dataDir, 'sess-heal', {
      cwd: projectPath,
      title: 'Original title',
      steps: [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-11-28T15:00:00Z', content: '<USER_REQUEST>\nQuestion\n</USER_REQUEST>' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-28T15:00:01Z', model: 'gemini-4-neon-high', content: fullReply },
      ],
      compactSteps: [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-11-28T15:00:00Z', content: '<USER_REQUEST>\nQuestion\n</USER_REQUEST>' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-28T15:00:01Z', model: 'gemini-4-neon-high', content: 'Complete answer \n<truncated 3900 bytes>\n tail', truncated_fields: ['content'] },
      ],
    });
    const compactFile = antigravityCompactTranscriptPath(dataDir, 'sess-heal');
    const fullSize = (await fs.stat(fullFile)).size;

    const db = new AppDatabase(path.join(root, 'console.sqlite'));
    db.conversationIndex.upsert({
      ref: 'sess-heal',
      kind: 'history',
      projectSlug: 'demo',
      provider: 'antigravity',
      title: 'Saved custom title',
      createdAt: '2026-11-28T15:00:00Z',
      updatedAt: '2026-11-28T15:00:01Z',
      transcriptPath: compactFile,
      isBound: false,
      degraded: false,
    });

    const eventBus = new RealtimeEventBus();
    const indexUpdatedEvents: string[] = [];
    const unsubscribe = eventBus.subscribe((event) => {
      if (event.type === 'conversation.index-updated' && event.conversationRef) {
        indexUpdatedEvents.push(event.conversationRef);
      }
    });

    const app = fastify();
    await registerConversationRoutes(
      app,
      { ensureAuthenticated: async () => undefined } as never,
      db,
      {
        getProjectBySlug: async (slug: string) => (slug === 'demo' ? project(projectPath) : undefined),
        getMergedProviderSettings: () => settings(dataDir),
      } as never,
      new ProviderRegistry(),
      { getSessionScreen: async () => undefined } as never,
      eventBus,
      undefined,
      ['antigravity'],
    );
    await app.ready();

    try {
      const metaRes = await app.inject({ method: 'GET', url: '/api/conversations/demo/antigravity/sess-heal/messages?limit=0' });
      expect(metaRes.statusCode).toBe(200);
      expect(metaRes.json().transcriptSizeBytes).toBe(fullSize);

      const fullRes = await app.inject({ method: 'GET', url: '/api/conversations/demo/antigravity/sess-heal/messages' });
      expect(fullRes.statusCode).toBe(200);
      const body = fullRes.json();
      expect(body.conversation.transcriptPath).toBe(fullFile);
      expect(body.conversation.title).toBe('Saved custom title');
      expect(body.transcriptSizeBytes).toBe(fullSize);
      expect(body.messages.map((m: { text: string }) => m.text)).toEqual(['Question', fullReply]);

      // SQLite conversation_index is now healed to transcript_full.jsonl and preserves title.
      expect(db.conversationIndex.get('demo', 'antigravity', 'sess-heal')?.transcriptPath).toBe(fullFile);
      expect(db.conversationIndex.get('demo', 'antigravity', 'sess-heal')?.title).toBe('Saved custom title');
      expect(indexUpdatedEvents).toContain('sess-heal');
    } finally {
      unsubscribe();
      await app.close();
      db.close();
    }
  });

  it('is registered with the other providers', () => {
    const adapter = new ProviderRegistry().get('antigravity');
    expect(adapter.id).toBe('antigravity');
    expect(adapter).toBeInstanceOf(AntigravityProvider);
  });
});
