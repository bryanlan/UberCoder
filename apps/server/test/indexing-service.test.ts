import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { ConversationSummary } from '@agent-console/shared';
import { AppDatabase } from '../src/db/database.js';
import type { MergedProviderSettings } from '../src/config/service.js';
import {
  getAntigravityTranscriptIndexDelay,
  getCodexTranscriptIndexDelay,
  getProviderTranscriptRefreshDelay,
  getProviderTranscriptWatchPaths,
  createTranscriptWatchFilter,
  IndexingService,
} from '../src/indexing/indexing-service.js';
import type { ActiveProject } from '../src/projects/project-service.js';
import { AntigravityProvider } from '../src/providers/antigravity-provider.js';
import {
  antigravityMetadataPath,
  antigravityTranscriptPath,
} from '../src/providers/antigravity-store.js';
import { CodexProvider } from '../src/providers/codex-provider.js';
import { RealtimeEventBus } from '../src/realtime/event-bus.js';

const project: ActiveProject = {
  slug: 'demo',
  directoryName: 'demo',
  displayName: 'Demo',
  rootPath: '/tmp/demo-project',
  path: '/tmp/demo-project',
  matchPaths: ['/tmp/demo-project'],
  allowedLocalhostPorts: [],
  tags: [],
  config: { active: true, explicit: false, displayName: 'Demo', allowedLocalhostPorts: [], tags: [], providers: {} },
};

const providerSettings = {
  id: 'codex',
  enabled: true,
  discoveryRoot: '/tmp/codex',
} satisfies MergedProviderSettings;

const secondProject: ActiveProject = {
  ...project,
  slug: 'demo-two',
  directoryName: 'demo-two',
  displayName: 'Demo Two',
  rootPath: '/tmp/demo-two',
  path: '/tmp/demo-two',
  matchPaths: ['/tmp/demo-two'],
};

describe('IndexingService', () => {
  it('watches provider transcript paths instead of whole provider homes', () => {
    expect(getProviderTranscriptWatchPaths('codex', '/state/codex')).toEqual([
      path.join('/state/codex', 'sessions'),
      path.join('/state/codex', 'history.jsonl'),
    ]);
    expect(getProviderTranscriptWatchPaths('claude', '/state/claude')).toEqual([
      path.join('/state/claude', 'projects'),
      path.join('/state/claude', 'history.jsonl'),
    ]);
  });

  it('watches only transcript files and Antigravity session logs', () => {
    const brain = '/state/antigravity/brain';
    const { skipDirectory, includeFile } = createTranscriptWatchFilter({
      watchPaths: ['/state/claude/projects', brain, '/state/antigravity/cache/conversation_metadata.json'],
      antigravityBrainRoots: [brain],
    });
    expect(skipDirectory(brain)).toBe(false);
    expect(skipDirectory(`${brain}/s1`)).toBe(false);
    expect(skipDirectory(`${brain}/s1/.system_generated`)).toBe(false);
    expect(skipDirectory(`${brain}/s1/.system_generated/logs`)).toBe(false);
    expect(skipDirectory(`${brain}/s1/.system_generated/steps`)).toBe(true);
    expect(skipDirectory(`${brain}/s1/.system_generated/steps/12`)).toBe(true);
    expect(skipDirectory(`${brain}/s1/scratch`)).toBe(true);
    expect(skipDirectory(`${brain}/s1/.user_uploaded`)).toBe(true);
    expect(skipDirectory(`${brain}/s1/.system_generated/logs/extra`)).toBe(true);
    expect(skipDirectory('/state/claude/projects/demo/chat/subagents')).toBe(false);
    expect(skipDirectory('/state/claude/projects/demo/node_modules')).toBe(true);
    expect(skipDirectory('/state/claude/projects/demo/.git')).toBe(true);
    expect(includeFile(`${brain}/s1/.system_generated/logs/transcript_full.jsonl`)).toBe(true);
    expect(includeFile('/state/antigravity/cache/conversation_metadata.json')).toBe(true);
    expect(includeFile('/state/claude/projects/demo/chat/tool-results/out.txt')).toBe(false);
  });

  it('refreshes changed Claude transcripts without broadening Codex discovery events', () => {
    expect(getProviderTranscriptRefreshDelay('claude', 'change', '/state/claude/projects/demo/chat.jsonl')).toBe(750);
    expect(getProviderTranscriptRefreshDelay('codex', 'change', '/state/codex/sessions/chat.jsonl')).toBeUndefined();
    expect(getProviderTranscriptRefreshDelay('claude', 'add', '/state/claude/projects/demo/chat.jsonl')).toBe(750);
    expect(getProviderTranscriptRefreshDelay('claude', 'change', '/state/claude/projects/demo/notes.txt')).toBeUndefined();
  });

  it('indexes a new Codex transcript soon and a growing one after a pause', () => {
    expect(getCodexTranscriptIndexDelay('add', '/state/codex/sessions/2026/11/22/rollout-a.jsonl')).toBe(2_000);
    expect(getCodexTranscriptIndexDelay('change', '/state/codex/sessions/2026/11/22/rollout-a.jsonl')).toBe(20_000);
    expect(getCodexTranscriptIndexDelay('unlink', '/state/codex/sessions/2026/11/22/rollout-a.jsonl')).toBeUndefined();
    expect(getCodexTranscriptIndexDelay('add', '/state/codex/sessions/notes.txt')).toBeUndefined();
  });

  it('indexes new/changed Antigravity transcripts and metadata without matching chunks or unrelated files', () => {
    expect(getAntigravityTranscriptIndexDelay('add', '/state/agy/brain/s1/.system_generated/logs/transcript_full.jsonl')).toBe(2_000);
    expect(getAntigravityTranscriptIndexDelay('change', '/state/agy/brain/s1/.system_generated/logs/transcript_full.jsonl')).toBe(20_000);
    expect(getAntigravityTranscriptIndexDelay('change', '/state/agy/brain/s1/.system_generated/logs/transcript.jsonl')).toBe(20_000);
    expect(getAntigravityTranscriptIndexDelay('change', '/state/agy/cache/conversation_metadata.json')).toBe(2_000);
    expect(getAntigravityTranscriptIndexDelay('change', '/state/agy/brain/s1/.system_generated/logs/chunks/transcript/00000000.jsonl')).toBeUndefined();
    expect(getAntigravityTranscriptIndexDelay('unlink', '/state/agy/brain/s1/.system_generated/logs/transcript_full.jsonl')).toBeUndefined();
  });

  it('catches up Antigravity chats owned via bound sessions or metadata without leaking into sibling projects', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-console-agy-indexing-'));
    const dataDir = path.join(tempDir, 'antigravity-cli');
    const demoPath = path.join(tempDir, 'demo');
    const otherPath = path.join(tempDir, 'other');
    await fs.mkdir(demoPath, { recursive: true });
    await fs.mkdir(otherPath, { recursive: true });
    const demoProject: ActiveProject = { ...project, path: demoPath, rootPath: demoPath, matchPaths: [demoPath] };
    const otherProject: ActiveProject = {
      ...project,
      slug: 'other',
      directoryName: 'other',
      displayName: 'Other',
      path: otherPath,
      rootPath: otherPath,
      matchPaths: [otherPath],
    };

    const writeTranscript = async (sessionId: string, userText: string, assistantText: string) => {
      const filePath = antigravityTranscriptPath(dataDir, sessionId);
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-09T17:52:00Z', content: `<USER_REQUEST>\n${userText}\n</USER_REQUEST>` },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-09T17:54:00Z', model: 'gemini-4-neon-high', content: assistantText },
      ].map((step) => JSON.stringify(step)).join('\n') + '\n');
      return filePath;
    };

    // 1. Console-started session with NO conversation_metadata.json entry (owned via bound_sessions)
    await writeTranscript('console-only-session', 'Check Serena developed world allocation', 'She actually holds 20% in Developed World.');
    // 2. CLI-started session owned via conversation_metadata.json WorkspaceURIs
    await writeTranscript('cli-meta-session', 'Inspect portfolio drift', 'Drift is within tolerance.');
    // 3. Unowned session (no metadata workspace and no Console session) should not leak into either project
    await writeTranscript('unowned-session', 'Scratch note', 'Ignored.');

    const metaFile = antigravityMetadataPath(dataDir);
    await fs.mkdir(path.dirname(metaFile), { recursive: true });
    await fs.writeFile(metaFile, JSON.stringify({
      conversations: {
        'cli-meta-session': {
          summary: {
            ID: 'cli-meta-session',
            Title: 'Initial CLI Title',
            UpdatedAt: '2026-12-09T17:54:00Z',
            WorkspaceURIs: [pathToFileURL(otherPath).href],
            Internal: false,
          },
          is_internal: false,
        },
      },
    }));

    const db = new AppDatabase(path.join(tempDir, 'agent-console.sqlite'));
    db.boundSessions.upsert({
      id: 'session-console-only',
      provider: 'antigravity',
      projectSlug: demoProject.slug,
      conversationRef: 'console-only-session',
      status: 'bound',
      shouldRestore: true,
      title: 'Prepare for Serena meeting',
      startedAt: '2026-12-07T14:55:00Z',
      updatedAt: '2026-12-09T17:54:00Z',
    });

    const events: unknown[] = [];
    const eventBus = new RealtimeEventBus();
    eventBus.subscribe((event) => events.push(event));
    const provider = new AntigravityProvider(db.transcriptParseCache);
    const indexing = new IndexingService(
      { getProjectsRoot: () => tempDir } as never,
      {
        listActiveProjects: async () => [demoProject, otherProject],
        getMergedProviderSettings: (_proj: ActiveProject, providerId: string) => ({
          id: providerId,
          enabled: providerId === 'antigravity',
          discoveryRoot: dataDir,
        }),
      } as never,
      { get: () => provider } as never,
      db,
      eventBus,
    );

    await indexing.catchUpAntigravityHistory();

    expect(db.conversationIndex.get(demoProject.slug, 'antigravity', 'console-only-session')).toMatchObject({
      ref: 'console-only-session',
      title: 'Check Serena developed world allocation',
      updatedAt: '2026-12-09T17:54:00Z',
    });
    expect(db.conversationIndex.get(otherProject.slug, 'antigravity', 'console-only-session')).toBeUndefined();
    expect(db.conversationIndex.get(otherProject.slug, 'antigravity', 'cli-meta-session')?.title).toBe('Initial CLI Title');
    expect(db.conversationIndex.get(demoProject.slug, 'antigravity', 'unowned-session')).toBeUndefined();
    expect(db.conversationIndex.get(otherProject.slug, 'antigravity', 'unowned-session')).toBeUndefined();

    // Full-text search now finds the Antigravity conversation content.
    const hits = await db.searchIndex.search('Developed World', 10);
    expect(hits.map((hit) => hit.conversationRef)).toContain('console-only-session');

    // Updating only conversation_metadata.json refreshes the indexed and searchable title.
    events.length = 0;
    await fs.writeFile(metaFile, JSON.stringify({
      conversations: {
        'cli-meta-session': {
          summary: {
            ID: 'cli-meta-session',
            Title: 'Renamed CLI Portfolio Drift',
            UpdatedAt: '2026-12-09T18:00:00Z',
            WorkspaceURIs: [pathToFileURL(otherPath).href],
            Internal: false,
          },
          is_internal: false,
        },
      },
    }));
    await indexing.catchUpAntigravityHistory(dataDir);
    expect(db.conversationIndex.get(otherProject.slug, 'antigravity', 'cli-meta-session')?.title).toBe('Renamed CLI Portfolio Drift');
    const renamedHits = await db.searchIndex.search('tolerance', 10);
    expect(renamedHits.find((hit) => hit.conversationRef === 'cli-meta-session')?.conversationTitle).toBe('Renamed CLI Portfolio Drift');

    // A no-op pass skips everything and emits no events.
    events.length = 0;
    await indexing.catchUpAntigravityHistory(dataDir);
    expect(events).toEqual([]);

    await indexing.stop();
    await db.searchIndex.close();
    db.close();
  });

  it('indexes a growing Codex chat once per write burst, every ten minutes once titled and every two before', async () => {
    vi.useFakeTimers();
    try {
      const indexing = new IndexingService({} as never, {} as never, {} as never, {} as never, new RealtimeEventBus());
      const internals = indexing as unknown as {
        scheduleCodexFileIndex(filePath: string, isGrowth: boolean, delayMs: number): void;
        indexCodexFile(filePath: string): Promise<string[]>;
        codexFileIndexedAt: Map<string, { at: number; minIntervalMs: number }>;
      };
      const indexed: Array<[string, number]> = [];
      // The chat file has its first message; the agent-launched helper's opens with a launch prompt.
      internals.indexCodexFile = async (filePath) => {
        indexed.push([path.basename(filePath), Date.now() - started]);
        internals.codexFileIndexedAt.set(filePath, {
          at: Date.now(),
          minIntervalMs: filePath.endsWith('chat.jsonl') ? 10 * 60_000 : 2 * 60_000,
        });
        return [];
      };
      const started = Date.now();
      const write = (name: string) => internals.scheduleCodexFileIndex(`/codex/sessions/${name}`, true, 20_000);

      write('chat.jsonl');
      write('helper.jsonl');
      await vi.advanceTimersByTimeAsync(15_000);
      write('chat.jsonl');
      write('helper.jsonl');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(indexed).toEqual([['chat.jsonl', 20_000], ['helper.jsonl', 20_000]]);

      write('chat.jsonl');
      write('helper.jsonl');
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(indexed).toEqual([
        ['chat.jsonl', 20_000], ['helper.jsonl', 20_000], ['helper.jsonl', 140_000], ['chat.jsonl', 620_000],
      ]);
      await indexing.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('indexes unindexed Codex transcripts one file at a time without touching sibling rows', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-console-indexing-'));
    const sessionsDir = path.join(tempDir, 'codex', 'sessions', '2026', '11', '22');
    await fs.mkdir(sessionsDir, { recursive: true });
    const refs = {
      chat: '11111111-1111-4111-8111-111111111111',
      exec: '22222222-2222-4222-8222-222222222222',
      subagent: '33333333-3333-4333-8333-333333333333',
      launched: '44444444-4444-4444-8444-444444444444',
    };
    const writeTranscript = (ref: string, meta: Record<string, unknown>, userText?: string) => fs.writeFile(
      path.join(sessionsDir, `rollout-2026-11-22T00-00-00-${ref}.jsonl`),
      [
        { timestamp: '2026-11-22T00:00:00.000Z', type: 'session_meta', payload: { id: ref, cwd: project.path, ...meta } },
        ...(userText ? [{ timestamp: '2026-11-22T00:00:01.000Z', type: 'response_item',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: userText }] } }] : []),
      ].map((record) => JSON.stringify(record)).join('\n') + '\n',
    );
    await writeTranscript(refs.chat, { originator: 'codex_cli_rs' }, '#109 lane: fix the importer');
    await writeTranscript(refs.exec, { originator: 'codex_exec' }, 'Review this diff');
    await writeTranscript(refs.subagent, { thread_source: 'subagent' }, 'Look up the schema');
    await writeTranscript(refs.launched, { originator: 'codex_cli_rs' });

    const db = new AppDatabase(path.join(tempDir, 'agent-console.sqlite'));
    const sibling: ConversationSummary = {
      ref: 'sibling-chat', kind: 'history', projectSlug: project.slug, provider: 'codex', title: 'Sibling chat',
      updatedAt: '2026-11-01T00:00:00.000Z', transcriptPath: path.join(tempDir, 'gone.jsonl'), isBound: false, degraded: false,
    };
    db.conversationIndex.upsert(sibling);
    db.searchIndex.replaceConversation(project.slug, 'codex', sibling.ref, [], { transcriptPath: sibling.transcriptPath, size: 1, mtimeMs: 1 });
    // A launcher's session already indexed this chat under the title it chose; the transcript has no user message yet.
    db.conversationIndex.upsert({ ...sibling, ref: refs.launched, title: 'Lane helper', transcriptPath: undefined });

    const events: unknown[] = [];
    const eventBus = new RealtimeEventBus();
    eventBus.subscribe((event) => events.push(event));
    const provider = new CodexProvider(db.transcriptParseCache);
    const summarize = vi.spyOn(provider, 'summarizeFileForProjects');
    const indexing = new IndexingService(
      { getProjectsRoot: () => tempDir } as never,
      {
        listActiveProjects: async () => [project],
        getMergedProviderSettings: (_project: ActiveProject, providerId: string) => ({
          id: providerId, enabled: providerId === 'codex', discoveryRoot: path.join(tempDir, 'codex'),
        }),
      } as never,
      { get: () => provider } as never,
      db,
      eventBus,
    );

    await indexing.catchUpCodexHistory();

    expect(db.conversationIndex.get(project.slug, 'codex', refs.chat)?.title).toBe('#109 lane: fix the importer');
    expect(db.searchIndex.getConversationState(project.slug, 'codex', refs.chat)?.transcriptPath).toContain(refs.chat);
    expect(db.conversationIndex.get(project.slug, 'codex', refs.exec)).toBeUndefined();
    expect(db.conversationIndex.get(project.slug, 'codex', refs.subagent)).toBeUndefined();
    expect(db.conversationIndex.get(project.slug, 'codex', refs.launched)?.title).toBe('Lane helper');
    expect(db.conversationIndex.get(project.slug, 'codex', sibling.ref)?.title).toBe('Sibling chat');
    expect(db.searchIndex.getConversationState(project.slug, 'codex', sibling.ref)?.size).toBe(1);
    expect(events).toEqual([expect.objectContaining({ type: 'conversation.index-updated', projectSlug: project.slug, provider: 'codex' })]);

    // A second pass skips every indexed file without opening it and finds nothing to do.
    summarize.mockClear();
    events.length = 0;
    await indexing.catchUpCodexHistory();
    expect(summarize.mock.calls.map(([filePath]) => path.basename(filePath)).sort()).toEqual([
      `rollout-2026-11-22T00-00-00-${refs.exec}.jsonl`,
      `rollout-2026-11-22T00-00-00-${refs.subagent}.jsonl`,
    ]);
    expect(events).toEqual([]);
    await indexing.stop();
    db.close();
  });

  it('starts from cached index data without scanning provider transcripts', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-console-indexing-'));
    const projectPath = path.join(tempDir, 'project');
    const providerRoot = path.join(tempDir, 'provider-home');
    await fs.mkdir(projectPath, { recursive: true });
    await fs.mkdir(providerRoot, { recursive: true });
    const db = new AppDatabase(path.join(tempDir, 'agent-console.sqlite'));
    db.conversationIndex.replace('demo', 'codex', [{
      ref: 'cached-conversation',
      kind: 'history',
      projectSlug: 'demo',
      provider: 'codex',
      title: 'Cached conversation',
      updatedAt: '2026-03-07T00:00:00.000Z',
      isBound: false,
      degraded: false,
    }]);
    const listConversations = vi.fn(async () => [] as ConversationSummary[]);
    const indexing = new IndexingService(
      { getProjectsRoot: () => tempDir } as never,
      {
        listActiveProjects: async () => [{ ...project, path: projectPath, matchPaths: [projectPath] }],
        getMergedProviderSettings: () => ({ ...providerSettings, discoveryRoot: providerRoot }),
      } as never,
      {
        get: () => ({
          listConversations,
        }),
      } as never,
      db,
      new RealtimeEventBus(),
    );

    await indexing.start();

    expect(listConversations).not.toHaveBeenCalled();
    expect(indexing.getTree().projects[0]?.providers.codex.conversations[0]?.ref).toBe('cached-conversation');
    await indexing.stop();
    db.close();
  });

  it('labels an agent-launched chat after its session has ended', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-console-indexing-agent-controlled-'));
    const projectPath = path.join(tempDir, 'project');
    const providerRoot = path.join(tempDir, 'provider-home');
    await fs.mkdir(projectPath, { recursive: true });
    await fs.mkdir(providerRoot, { recursive: true });
    const db = new AppDatabase(path.join(tempDir, 'agent-console.sqlite'));
    const conversation = (ref: string, title: string): ConversationSummary => ({
      ref, kind: 'history', projectSlug: 'demo', provider: 'codex', title, updatedAt: '2026-03-07T00:00:00.000Z', isBound: false, degraded: false,
    });
    db.conversationIndex.replace('demo', 'codex', [conversation('helper-chat', 'Helper chat'), conversation('my-chat', 'My chat')]);
    db.boundSessions.upsert({
      id: 'launched', provider: 'codex', projectSlug: 'demo', conversationRef: 'pending:req', resumeConversationRef: 'helper-chat',
      status: 'ended', shouldRestore: false, title: 'Helper chat', startedAt: '2026-03-07T00:00:00.000Z', updatedAt: '2026-03-07T00:00:00.000Z',
    });
    db.boundSessions.setLaunchContext('launched', {
      launchedBy: 'assignment-1', launcherName: 'Planner lead', grantIds: ['grant-1'], requestId: 'req', supervisorId: 'assignment-1',
    });
    const indexing = new IndexingService(
      { getProjectsRoot: () => tempDir } as never,
      {
        listActiveProjects: async () => [{ ...project, path: projectPath, matchPaths: [projectPath] }],
        getMergedProviderSettings: () => ({ ...providerSettings, discoveryRoot: providerRoot }),
      } as never,
      { get: () => ({ listConversations: async () => [] as ConversationSummary[] }) } as never,
      db,
      new RealtimeEventBus(),
    );

    await indexing.start();
    const conversations = indexing.getTree().projects[0]?.providers.codex.conversations ?? [];

    expect(conversations.find((item) => item.ref === 'helper-chat')?.agentControlled).toEqual({ launcherName: 'Planner lead' });
    expect(conversations.find((item) => item.ref === 'my-chat')?.agentControlled).toBeUndefined();
    expect(indexing.getTree().boundSessions).toEqual([]);
    await indexing.stop();
    db.close();
  });

  it('keeps generic provider-root events metadata-only', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-console-indexing-refresh-'));
    const projectPath = path.join(tempDir, 'project');
    const providerRoot = path.join(tempDir, 'provider-home');
    await fs.mkdir(projectPath, { recursive: true });
    await fs.mkdir(providerRoot, { recursive: true });
    const db = new AppDatabase(path.join(tempDir, 'agent-console.sqlite'));
    const listConversations = vi.fn(async () => [] as ConversationSummary[]);
    const indexing = new IndexingService(
      { getProjectsRoot: () => tempDir } as never,
      {
        listActiveProjects: async () => [{ ...project, path: projectPath, matchPaths: [projectPath] }],
        getMergedProviderSettings: () => ({ ...providerSettings, discoveryRoot: providerRoot }),
      } as never,
      {
        get: () => ({
          listConversations,
        }),
      } as never,
      db,
      new RealtimeEventBus(),
    );

    await indexing.start();
    indexing.scheduleRefresh(0);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(listConversations).not.toHaveBeenCalled();

    await indexing.stop();
    db.close();
  });

  it('refreshes only the affected project provider when an external transcript is discovered', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-console-indexing-targeted-'));
    const db = new AppDatabase(path.join(tempDir, 'agent-console.sqlite'));
    const claudeConversations: ConversationSummary[] = [{
      ref: 'external-claude-chat',
      kind: 'history',
      projectSlug: 'demo',
      provider: 'claude',
      title: 'Review Waltium business plan',
      updatedAt: '2026-08-03T22:00:00.000Z',
      isBound: false,
      degraded: false,
    }];
    const listConversations = vi.fn(async (activeProject: ActiveProject) => (
      activeProject.slug === 'demo' ? claudeConversations : []
    ));
    const indexing = new IndexingService(
      { getProjectsRoot: () => tempDir } as never,
      {
        listActiveProjects: async () => [project, secondProject],
        getMergedProviderSettings: (_project: ActiveProject, providerId: string) => ({
          ...providerSettings,
          id: providerId,
          enabled: providerId === 'claude',
          discoveryRoot: path.join(tempDir, providerId),
        }),
      } as never,
      {
        get: () => ({
          listConversations,
          getConversation: async () => null,
        }),
      } as never,
      db,
      new RealtimeEventBus(),
    );

    await indexing.refreshProjectProvider('demo', 'claude');

    expect(listConversations).toHaveBeenCalledTimes(1);
    expect(indexing.getTree().projects.find((candidate) => candidate.slug === 'demo')?.providers.claude.conversations)
      .toMatchObject([{ ref: 'external-claude-chat', title: 'Review Waltium business plan', isBound: false }]);
    expect(indexing.getTree().projects.find((candidate) => candidate.slug === 'demo-two')?.providers.claude.conversations)
      .toEqual([]);

    await indexing.stop();
    db.close();
  });

  it('serializes distinct project-provider refreshes without dropping later scopes', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-console-indexing-serialized-'));
    const db = new AppDatabase(path.join(tempDir, 'agent-console.sqlite'));
    let releaseFirstRefresh!: () => void;
    const firstRefreshBlocked = new Promise<void>((resolve) => {
      releaseFirstRefresh = resolve;
    });
    let markFirstRefreshStarted!: () => void;
    const firstRefreshStarted = new Promise<void>((resolve) => {
      markFirstRefreshStarted = resolve;
    });
    const listConversations = vi.fn(async (activeProject: ActiveProject) => {
      if (activeProject.slug === 'demo') {
        markFirstRefreshStarted();
        await firstRefreshBlocked;
      }
      return [{
        ref: `${activeProject.slug}-claude-chat`,
        kind: 'history' as const,
        projectSlug: activeProject.slug,
        provider: 'claude' as const,
        title: `${activeProject.displayName} Claude chat`,
        updatedAt: '2026-08-03T22:00:00.000Z',
        isBound: false,
        degraded: false,
      }];
    });
    const indexing = new IndexingService(
      { getProjectsRoot: () => tempDir } as never,
      {
        listActiveProjects: async () => [project, secondProject],
        getMergedProviderSettings: (_project: ActiveProject, providerId: string) => ({
          ...providerSettings,
          id: providerId,
          enabled: providerId === 'claude',
          discoveryRoot: path.join(tempDir, providerId),
        }),
      } as never,
      {
        get: () => ({
          listConversations,
          getConversation: async () => null,
        }),
      } as never,
      db,
      new RealtimeEventBus(),
    );

    const firstRefresh = indexing.refreshProjectProvider('demo', 'claude');
    await firstRefreshStarted;
    const secondRefresh = indexing.refreshProjectProvider('demo-two', 'claude');
    releaseFirstRefresh();
    await Promise.all([firstRefresh, secondRefresh]);

    expect(listConversations.mock.calls.map(([activeProject]) => activeProject.slug)).toEqual(['demo', 'demo-two']);
    expect(indexing.getTree().projects.find((candidate) => candidate.slug === 'demo-two')?.providers.claude.conversations)
      .toMatchObject([{ ref: 'demo-two-claude-chat' }]);

    await indexing.stop();
    db.close();
  });

  it('marks conversations bound when a restorable session exists for them', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-console-indexing-'));
    const db = new AppDatabase(path.join(tempDir, 'agent-console.sqlite'));
    db.conversationIndex.replace('demo', 'codex', [{
      ref: 'conversation-with-session',
      kind: 'history',
      projectSlug: 'demo',
      provider: 'codex',
      title: 'Conversation with session',
      updatedAt: '2026-06-17T18:31:00.000Z',
      isBound: false,
      degraded: false,
    }]);
    db.boundSessions.upsert({
      id: 'session-for-conversation',
      provider: 'codex',
      projectSlug: 'demo',
      conversationRef: 'conversation-with-session',
      status: 'bound',
      shouldRestore: true,
      title: 'Conversation with session',
      startedAt: '2026-06-17T18:00:00.000Z',
      updatedAt: '2026-06-17T18:31:00.000Z',
      lastActivityAt: '2026-06-17T18:30:00.000Z',
    });
    const indexing = new IndexingService(
      { getProjectsRoot: () => '/tmp/projects' } as never,
      {
        listActiveProjects: async () => [project],
        getMergedProviderSettings: () => providerSettings,
      } as never,
      {
        get: () => ({
          listConversations: async () => [] as ConversationSummary[],
        }),
      } as never,
      db,
      new RealtimeEventBus(),
    );

    await indexing.loadProjectMetadata({ backfillSearchIndex: true });

    const conversation = indexing.getTree().projects[0]?.providers.codex.conversations[0];
    expect(conversation?.boundSessionId).toBe('session-for-conversation');
    expect(conversation?.isBound).toBe(true);
    db.close();
  });

  it('hides CLI invocation conversations from project trees', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-console-indexing-hidden-cli-'));
    const db = new AppDatabase(path.join(tempDir, 'agent-console.sqlite'));
    db.conversationIndex.replace('demo', 'codex', [
      {
        ref: 'visible-chat',
        kind: 'history',
        projectSlug: 'demo',
        provider: 'codex',
        title: 'Visible planning chat',
        updatedAt: '2026-06-17T18:31:00.000Z',
        isBound: false,
        degraded: false,
      },
      {
        ref: 'hidden-cli',
        kind: 'history',
        projectSlug: 'demo',
        provider: 'codex',
        title: '### Review for correctness',
        updatedAt: '2026-06-17T19:31:00.000Z',
        isBound: false,
        degraded: false,
      },
      {
        ref: 'issue-reference-chat',
        kind: 'history',
        projectSlug: 'demo',
        provider: 'codex',
        title: '#109 lane M-W: fix the importer',
        updatedAt: '2026-06-17T17:31:00.000Z',
        isBound: false,
        degraded: false,
      },
    ]);
    db.pendingConversations.put({
      ref: 'pending:hidden-cli',
      kind: 'pending',
      projectSlug: 'demo',
      provider: 'codex',
      title: '# Automated prompt',
      createdAt: '2026-06-17T20:00:00.000Z',
      updatedAt: '2026-06-17T20:00:00.000Z',
      isBound: false,
      degraded: false,
    });
    const indexing = new IndexingService(
      { getProjectsRoot: () => '/tmp/projects' } as never,
      {
        listActiveProjects: async () => [project],
        getMergedProviderSettings: () => providerSettings,
      } as never,
      {
        get: () => ({
          listConversations: async () => [] as ConversationSummary[],
        }),
      } as never,
      db,
      new RealtimeEventBus(),
    );

    await indexing.loadProjectMetadata({ backfillSearchIndex: true });

    expect(indexing.getTree().projects[0]?.providers.codex.conversations.map((item) => item.ref)).toEqual(['visible-chat', 'issue-reference-chat']);
    db.close();
  });

  it('does not adopt a pending conversation into an unrelated history node when the user hash does not match', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-console-indexing-'));
    const db = new AppDatabase(path.join(tempDir, 'agent-console.sqlite'));
    db.pendingConversations.put({
      ref: 'pending:mismatch',
      kind: 'pending',
      projectSlug: 'demo',
      provider: 'codex',
      title: 'New Codex conversation',
      createdAt: '2026-03-07T00:00:00.000Z',
      updatedAt: '2026-03-07T00:00:00.000Z',
      boundSessionId: 'session-mismatch',
      isBound: true,
      degraded: false,
      rawMetadata: {
        pending: true,
        lastUserInputHash: 'expected-hash',
      },
    });
    db.boundSessions.upsert({
      id: 'session-mismatch',
      provider: 'codex',
      projectSlug: 'demo',
      conversationRef: 'pending:mismatch',
      status: 'bound',
      title: 'New Codex conversation',
      startedAt: '2026-03-07T00:00:00.000Z',
      updatedAt: '2026-03-07T00:00:00.000Z',
      eventLogPath: path.join(tempDir, 'events.jsonl'),
    });

    const unrelatedConversations: ConversationSummary[] = [{
      ref: 'real-but-wrong',
      kind: 'history',
      projectSlug: 'demo',
      provider: 'codex',
      title: 'Real conversation',
      createdAt: '2026-03-07T00:01:00.000Z',
      updatedAt: '2026-03-07T00:01:00.000Z',
      transcriptPath: '/tmp/codex/real-but-wrong.jsonl',
      providerConversationId: 'real-but-wrong',
      isBound: false,
      degraded: false,
      rawMetadata: {
        projectPaths: ['/tmp/demo-project'],
        lastUserTextHash: 'different-hash',
      },
    }];

    const indexing = new IndexingService(
      { getProjectsRoot: () => '/tmp/projects' } as never,
      {
        listActiveProjects: async () => [project],
        getMergedProviderSettings: () => providerSettings,
      } as never,
      {
        get: (providerId: string) => ({
          listConversations: async () => providerId === 'codex' ? unrelatedConversations : [],
        }),
      } as never,
      db,
      new RealtimeEventBus(),
    );

    await indexing.refreshAll();

    expect(db.boundSessions.getById('session-mismatch')?.conversationRef).toBe('pending:mismatch');
    expect(db.pendingConversations.get('pending:mismatch')?.rawMetadata?.adoptedConversationRef).toBeUndefined();

    const tree = indexing.getTree();
    expect(tree.projects[0]?.providers.codex.conversations.map((conversation) => conversation.ref).sort()).toEqual(['pending:mismatch', 'real-but-wrong']);
    db.close();
  });

  it('does not adopt a blank pending conversation before the first prompt hash is known', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-console-indexing-'));
    const db = new AppDatabase(path.join(tempDir, 'agent-console.sqlite'));
    db.pendingConversations.put({
      ref: 'pending:no-hash-yet',
      kind: 'pending',
      projectSlug: 'demo',
      provider: 'codex',
      title: 'New Codex conversation',
      createdAt: '2026-03-07T00:00:00.000Z',
      updatedAt: '2026-03-07T00:00:00.000Z',
      isBound: true,
      boundSessionId: 'session-no-hash',
      degraded: false,
      rawMetadata: {
        pending: true,
      },
    });
    db.boundSessions.upsert({
      id: 'session-no-hash',
      provider: 'codex',
      projectSlug: 'demo',
      conversationRef: 'pending:no-hash-yet',
      status: 'bound',
      title: 'New Codex conversation',
      startedAt: '2026-03-07T00:00:00.000Z',
      updatedAt: '2026-03-07T00:00:00.000Z',
      eventLogPath: path.join(tempDir, 'events.jsonl'),
    });

    const conversations: ConversationSummary[] = [{
      ref: 'existing-recent-conversation',
      kind: 'history',
      projectSlug: 'demo',
      provider: 'codex',
      title: 'Recent conversation',
      createdAt: '2026-03-07T00:01:00.000Z',
      updatedAt: '2026-03-07T00:01:00.000Z',
      transcriptPath: '/tmp/codex/existing-recent-conversation.jsonl',
      providerConversationId: 'existing-recent-conversation',
      isBound: false,
      degraded: false,
      rawMetadata: {
        projectPaths: ['/tmp/demo-project'],
      },
    }];

    const indexing = new IndexingService(
      { getProjectsRoot: () => '/tmp/projects' } as never,
      {
        listActiveProjects: async () => [project],
        getMergedProviderSettings: () => providerSettings,
      } as never,
      {
        get: (providerId: string) => ({
          listConversations: async () => providerId === 'codex' ? conversations : [],
        }),
      } as never,
      db,
      new RealtimeEventBus(),
    );

    await indexing.refreshAll();

    expect(db.boundSessions.getById('session-no-hash')?.conversationRef).toBe('pending:no-hash-yet');
    expect(db.pendingConversations.get('pending:no-hash-yet')?.rawMetadata?.adoptedConversationRef).toBeUndefined();
    db.close();
  });

  it('synthesizes missing bound conversations into the tree before indexing catches up', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-console-indexing-'));
    const db = new AppDatabase(path.join(tempDir, 'agent-console.sqlite'));
    db.boundSessions.upsert({
      id: 'session-live-only',
      provider: 'claude',
      projectSlug: 'demo',
      conversationRef: 'real-live-only',
      status: 'bound',
      title: 'Live only Claude session',
      startedAt: '2026-03-07T00:00:00.000Z',
      updatedAt: '2026-03-07T00:03:00.000Z',
      eventLogPath: path.join(tempDir, 'events.jsonl'),
    });

    const indexing = new IndexingService(
      { getProjectsRoot: () => '/tmp/projects' } as never,
      {
        listActiveProjects: async () => [project],
        getMergedProviderSettings: (_project: ActiveProject, providerId: string) => ({
          ...providerSettings,
          id: providerId,
          enabled: false,
        }),
      } as never,
      {
        get: () => ({
          listConversations: async () => [],
        }),
      } as never,
      db,
      new RealtimeEventBus(),
    );

    await indexing.refreshAll();

    const tree = indexing.getTree();
    expect(tree.projects[0]?.providers.claude.conversations[0]).toMatchObject({
      ref: 'real-live-only',
      title: 'Live only Claude session',
      isBound: true,
      boundSessionId: 'session-live-only',
    });
    expect(tree.projects[0]?.providers.claude.conversations[0]?.rawMetadata?.syntheticSessionPlaceholder).toBe(true);
    db.close();
  });

  it('does not use maintenance updates as synthetic conversation recency', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-console-indexing-'));
    const db = new AppDatabase(path.join(tempDir, 'agent-console.sqlite'));
    db.boundSessions.upsert({
      id: 'session-restored-live-only',
      provider: 'claude',
      projectSlug: 'demo',
      conversationRef: 'restored-live-only',
      status: 'bound',
      title: 'Restored live-only session',
      startedAt: '2026-03-07T00:00:00.000Z',
      updatedAt: '2026-06-17T18:31:00.000Z',
      eventLogPath: path.join(tempDir, 'events.jsonl'),
    });

    const indexing = new IndexingService(
      { getProjectsRoot: () => '/tmp/projects' } as never,
      {
        listActiveProjects: async () => [project],
        getMergedProviderSettings: (_project: ActiveProject, providerId: string) => ({
          ...providerSettings,
          id: providerId,
          enabled: false,
        }),
      } as never,
      {
        get: () => ({
          listConversations: async () => [],
        }),
      } as never,
      db,
      new RealtimeEventBus(),
    );

    await indexing.refreshAll();

    const conversation = indexing.getTree().projects[0]?.providers.claude.conversations[0];
    expect(conversation).toMatchObject({
      ref: 'restored-live-only',
      updatedAt: '2026-03-07T00:00:00.000Z',
    });
    db.close();
  });

  it('uses the newest meaningful session timestamp as synthetic conversation recency', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-console-indexing-'));
    const db = new AppDatabase(path.join(tempDir, 'agent-console.sqlite'));
    db.boundSessions.upsert({
      id: 'session-restored-live-activity',
      provider: 'claude',
      projectSlug: 'demo',
      conversationRef: 'restored-live-activity',
      status: 'bound',
      title: 'Restored live activity',
      startedAt: '2026-03-07T00:00:00.000Z',
      updatedAt: '2026-06-17T18:31:00.000Z',
      lastCompletedAt: '2026-03-07T00:10:00.000Z',
      lastActivityAt: '2026-06-17T18:20:00.000Z',
      lastOutputAt: '2026-06-17T18:21:00.000Z',
      eventLogPath: path.join(tempDir, 'events.jsonl'),
    });

    const indexing = new IndexingService(
      { getProjectsRoot: () => '/tmp/projects' } as never,
      {
        listActiveProjects: async () => [project],
        getMergedProviderSettings: (_project: ActiveProject, providerId: string) => ({
          ...providerSettings,
          id: providerId,
          enabled: false,
        }),
      } as never,
      {
        get: () => ({
          listConversations: async () => [],
        }),
      } as never,
      db,
      new RealtimeEventBus(),
    );

    await indexing.refreshAll();

    const conversation = indexing.getTree().projects[0]?.providers.claude.conversations[0];
    expect(conversation).toMatchObject({
      ref: 'restored-live-activity',
      updatedAt: '2026-06-17T18:21:00.000Z',
    });
    db.close();
  });

  it('does not synthesize errored pending sessions into the tree', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-console-indexing-'));
    const db = new AppDatabase(path.join(tempDir, 'agent-console.sqlite'));
    db.pendingConversations.put({
      ref: 'pending:errored',
      kind: 'pending',
      projectSlug: 'demo',
      provider: 'claude',
      title: 'Errored pending session',
      createdAt: '2026-03-07T00:00:00.000Z',
      updatedAt: '2026-03-07T00:01:00.000Z',
      isBound: true,
      boundSessionId: 'session-errored',
      degraded: false,
      rawMetadata: {
        pending: true,
        lastUserInputHash: 'hash',
      },
    });
    db.boundSessions.upsert({
      id: 'session-errored',
      provider: 'claude',
      projectSlug: 'demo',
      conversationRef: 'pending:errored',
      status: 'error',
      shouldRestore: true,
      title: 'Errored pending session',
      startedAt: '2026-03-07T00:00:00.000Z',
      updatedAt: '2026-03-07T00:01:00.000Z',
      eventLogPath: path.join(tempDir, 'events.jsonl'),
    });

    const indexing = new IndexingService(
      { getProjectsRoot: () => '/tmp/projects' } as never,
      {
        listActiveProjects: async () => [project],
        getMergedProviderSettings: (_project: ActiveProject, providerId: string) => ({
          ...providerSettings,
          id: providerId,
          enabled: false,
        }),
      } as never,
      {
        get: () => ({
          listConversations: async () => [],
        }),
      } as never,
      db,
      new RealtimeEventBus(),
    );

    await indexing.refreshAll();

    const tree = indexing.getTree();
    expect(tree.boundSessions).toEqual([]);
    expect(tree.projects[0]?.providers.claude.conversations[0]?.isBound).toBe(false);
    db.close();
  });

  it('keeps provider conversation tree order stationary when a bound session becomes active', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-console-indexing-'));
    const db = new AppDatabase(path.join(tempDir, 'agent-console.sqlite'));
    db.conversationIndex.replace('demo', 'codex', [
      {
        ref: 'older-created',
        kind: 'history',
        projectSlug: 'demo',
        provider: 'codex',
        title: 'Older created, active now',
        createdAt: '2026-03-07T00:00:00.000Z',
        updatedAt: '2026-03-07T03:00:00.000Z',
        isBound: false,
        degraded: false,
      },
      {
        ref: 'newer-created',
        kind: 'history',
        projectSlug: 'demo',
        provider: 'codex',
        title: 'Newer created',
        createdAt: '2026-03-07T01:00:00.000Z',
        updatedAt: '2026-03-07T01:00:00.000Z',
        isBound: false,
        degraded: false,
      },
    ]);
    db.boundSessions.upsert({
      id: 'session-active',
      provider: 'codex',
      projectSlug: 'demo',
      conversationRef: 'older-created',
      status: 'bound',
      title: 'Older created, active now',
      startedAt: '2026-03-07T00:00:00.000Z',
      updatedAt: '2026-03-07T04:00:00.000Z',
      lastOutputAt: '2026-03-07T04:00:00.000Z',
    });

    const indexing = new IndexingService(
      { getProjectsRoot: () => '/tmp/projects' } as never,
      {
        listActiveProjects: async () => [project],
        getMergedProviderSettings: () => providerSettings,
      } as never,
      {
        get: () => ({
          listConversations: async () => [],
        }),
      } as never,
      db,
      new RealtimeEventBus(),
    );

    await indexing.loadProjectMetadata({ backfillSearchIndex: true });

    expect(indexing.getTree().projects[0]?.providers.codex.conversations.map((conversation) => conversation.ref)).toEqual([
      'newer-created',
      'older-created',
    ]);
    db.close();
  });

  it('uses the batched Codex discovery path once per refresh instead of per project', async () => {
    class FakeCodexProvider extends CodexProvider {
      batchedCalls = 0;
      singleCalls = 0;

      override async listConversationsForProjects(projects: ActiveProject[], _settings: MergedProviderSettings): Promise<Map<string, ConversationSummary[]>> {
        this.batchedCalls += 1;
        return new Map(projects.map((item) => [item.slug, [{
          ref: `${item.slug}-conversation`,
          kind: 'history',
          projectSlug: item.slug,
          provider: 'codex',
          title: `${item.displayName} conversation`,
          createdAt: '2026-03-07T00:00:00.000Z',
          updatedAt: '2026-03-07T00:00:00.000Z',
          transcriptPath: `/tmp/${item.slug}.jsonl`,
          providerConversationId: `${item.slug}-conversation`,
          isBound: false,
          degraded: false,
          rawMetadata: {
            projectPaths: [item.path],
          },
        }]]));
      }

      override async listConversations(_project: ActiveProject, _settings: MergedProviderSettings): Promise<ConversationSummary[]> {
        this.singleCalls += 1;
        return [];
      }
    }

    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-console-indexing-'));
    const db = new AppDatabase(path.join(tempDir, 'agent-console.sqlite'));
    const provider = new FakeCodexProvider();
    const indexing = new IndexingService(
      { getProjectsRoot: () => tempDir } as never,
      {
        listActiveProjects: async () => [project, secondProject],
        getMergedProviderSettings: (_project: ActiveProject, providerId: string) => ({
          ...providerSettings,
          id: providerId,
          enabled: providerId === 'codex',
        }),
      } as never,
      {
        get: (providerId: string) => (providerId === 'codex'
          ? provider
          : { listConversations: async () => [] }),
      } as never,
      db,
      new RealtimeEventBus(),
    );

    await indexing.refreshAll();

    expect(provider.batchedCalls).toBe(1);
    expect(provider.singleCalls).toBe(0);
    expect(db.conversationIndex.get('demo', 'codex', 'demo-conversation')).toBeTruthy();
    expect(db.conversationIndex.get('demo-two', 'codex', 'demo-two-conversation')).toBeTruthy();
    await indexing.stop();
    db.close();
  });

  it('lets another database writer proceed between search updates in a full refresh', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-console-indexing-'));
    const databasePath = path.join(tempDir, 'agent-console.sqlite');
    const db = new AppDatabase(databasePath);
    const otherWriter = new AppDatabase(databasePath);
    otherWriter.sqlite.pragma('busy_timeout = 100');
    const conversations: ConversationSummary[] = ['first', 'second'].map((ref) => ({
      ref, kind: 'history', projectSlug: project.slug, provider: 'claude',
      title: ref, updatedAt: '2026-03-07T00:00:00.000Z', isBound: false, degraded: false,
    }));
    const indexing = new IndexingService(
      { getProjectsRoot: () => tempDir } as never,
      {
        listActiveProjects: async () => [project],
        getMergedProviderSettings: (_project: ActiveProject, providerId: string) => ({
          ...providerSettings, id: providerId, enabled: providerId === 'claude',
        }),
      } as never,
      {
        get: () => ({
          listConversations: async () => conversations,
          getConversation: async (_project: ActiveProject, ref: string) => ({
            summary: conversations.find((conversation) => conversation.ref === ref)!,
            messages: [{ id: `${ref}-message`, role: 'user', text: `${ref} searchable text`, timestamp: '2026-03-07T00:00:00.000Z' }],
          }),
        }),
      } as never,
      db,
      new RealtimeEventBus(),
    );
    const replaceConversation = db.searchIndex.replaceConversation.bind(db.searchIndex);
    let replacements = 0;
    const replacement = vi.spyOn(db.searchIndex, 'replaceConversation').mockImplementation((...args) => {
      if (++replacements === 2) otherWriter.meta.set('concurrent-write', 'succeeded');
      replaceConversation(...args);
    });

    await indexing.refreshAll();

    expect(replacements).toBe(2);
    expect(otherWriter.meta.get('concurrent-write')).toBe('succeeded');
    expect(db.searchIndex.getConversationStates(project.slug, 'claude').size).toBe(2);
    replacement.mockRestore();
    await indexing.stop();
    otherWriter.close();
    db.close();
  });

  it('coalesces concurrent explicit refreshes instead of starting overlapping scans', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-console-indexing-'));
    const db = new AppDatabase(path.join(tempDir, 'agent-console.sqlite'));
    let codexCalls = 0;
    let releaseScan: (() => void) | undefined;
    const scanGate = new Promise<void>((resolve) => {
      releaseScan = resolve;
    });

    const indexing = new IndexingService(
      { getProjectsRoot: () => tempDir } as never,
      {
        listActiveProjects: async () => [project],
        getMergedProviderSettings: (_project: ActiveProject, providerId: string) => ({
          ...providerSettings,
          id: providerId,
          enabled: providerId === 'codex',
        }),
      } as never,
      {
        get: (providerId: string) => ({
          listConversations: async () => {
            if (providerId !== 'codex') {
              return [];
            }
            codexCalls += 1;
            await scanGate;
            return [];
          },
        }),
      } as never,
      db,
      new RealtimeEventBus(),
    );

    const firstRefresh = indexing.refreshAll();
    const secondRefresh = indexing.refreshAll();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(codexCalls).toBe(1);

    releaseScan?.();
    await Promise.all([firstRefresh, secondRefresh]);

    expect(codexCalls).toBe(1);
    await indexing.stop();
    db.close();
  });

  it('keeps the earliest scheduled metadata refresh instead of postponing it on repeated change events', async () => {
    vi.useFakeTimers();
    try {
      const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-console-indexing-'));
      const db = new AppDatabase(path.join(tempDir, 'agent-console.sqlite'));
      let metadataCalls = 0;
      let codexCalls = 0;

      const indexing = new IndexingService(
        { getProjectsRoot: () => tempDir } as never,
        {
          listActiveProjects: async () => {
            metadataCalls += 1;
            return [project];
          },
          getMergedProviderSettings: (_project: ActiveProject, providerId: string) => ({
            ...providerSettings,
            id: providerId,
            enabled: providerId === 'codex',
          }),
        } as never,
        {
          get: (providerId: string) => ({
            listConversations: async () => {
              if (providerId === 'codex') {
                codexCalls += 1;
              }
              return [];
            },
          }),
        } as never,
        db,
        new RealtimeEventBus(),
      );

      indexing.scheduleRefresh(100);
      await vi.advanceTimersByTimeAsync(50);
      indexing.scheduleRefresh(100);
      await vi.advanceTimersByTimeAsync(49);

      expect(metadataCalls).toBe(0);
      expect(codexCalls).toBe(0);

      await vi.advanceTimersByTimeAsync(1);

      expect(metadataCalls).toBe(1);
      expect(codexCalls).toBe(0);
      await indexing.stop();
      db.close();
    } finally {
      vi.useRealTimers();
    }
  });
});
