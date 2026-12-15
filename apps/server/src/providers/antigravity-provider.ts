import fs from 'node:fs/promises';
import type { ConversationSummary } from '@agent-console/shared';
import type { MergedProviderSettings } from '../config/service.js';
import type { ActiveProject } from '../projects/project-service.js';
import { pathExists, statFileSafe } from './file-utils.js';
import { compareConversationDiscoveryOrder } from './provider-utils.js';
import type { ProviderAdapter, ProviderConversation, TranscriptParseCache } from './types.js';
import { conversationBelongsToProject, loadCachedTranscriptParse } from './transcripts/base.js';
import { parseAntigravityConversationFile } from './transcripts/antigravity.js';
import {
  antigravityBrainRoot,
  antigravityTranscriptPath,
  AntigravityStoreFormatError,
  readAntigravityMetadataMap,
  resolveAntigravityTranscriptPath,
  type AntigravityConversationMeta,
} from './antigravity-store.js';

export interface AntigravityProviderLog {
  warn(fields: object, message: string): void;
}

/**
 * Past Antigravity conversations are read from `~/.gemini/antigravity-cli` (no `agy` process is needed).
 * Workspace URIs in `cache/conversation_metadata.json` decide which project owns each conversation;
 * messages come from `brain/<sessionId>/.system_generated/logs/transcript_full.jsonl` (falling back to
 * `transcript.jsonl` when the full log is absent or empty).
 */
export class AntigravityProvider implements ProviderAdapter {
  readonly id = 'antigravity' as const;

  constructor(private readonly parseCache?: TranscriptParseCache, private readonly log?: AntigravityProviderLog) {}

  async discoverLocalState(project: ActiveProject, settings: MergedProviderSettings): Promise<Record<string, unknown>> {
    return {
      antigravityHome: settings.discoveryRoot,
      brainRoot: antigravityBrainRoot(settings.discoveryRoot),
      project: project.slug,
    };
  }

  private async sessionFileFor(settings: MergedProviderSettings, sessionId: string): Promise<string | undefined> {
    if (!sessionId || sessionId.startsWith('.') || sessionId.includes('/') || sessionId.includes('\\')) return undefined;
    const candidate = resolveAntigravityTranscriptPath(antigravityTranscriptPath(settings.discoveryRoot, sessionId));
    try {
      const stat = await fs.stat(candidate);
      return stat.isFile() ? candidate : undefined;
    } catch {
      return undefined;
    }
  }

  private async sessionFiles(settings: MergedProviderSettings): Promise<Map<string, string>> {
    const brainRoot = antigravityBrainRoot(settings.discoveryRoot);
    const files = new Map<string, string>();
    if (!(await pathExists(brainRoot))) return files;
    let entries;
    try {
      entries = await fs.readdir(brainRoot, { withFileTypes: true });
    } catch {
      return files;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const transcript = await this.sessionFileFor(settings, entry.name);
      if (transcript) files.set(entry.name, transcript);
    }
    return files;
  }

  private async summaryFor(
    project: ActiveProject,
    sessionId: string,
    filePath: string,
    meta: AntigravityConversationMeta | undefined,
  ): Promise<ConversationSummary | undefined> {
    if (meta?.isInternal) return undefined;
    const fingerprint = await statFileSafe(filePath);
    if (!fingerprint) return undefined;
    try {
      const parsed = await loadCachedTranscriptParse({
        cache: this.parseCache,
        filePath,
        fingerprint,
        parse: () => parseAntigravityConversationFile(
          { filePath, provider: this.id, projectSlug: project.slug, conversationRef: sessionId },
          meta,
        ),
      });
      const belongs = parsed.projectPaths.size === 0 || conversationBelongsToProject(project.matchPaths, parsed.projectPaths);
      if (!belongs) return undefined;
      return {
        ...parsed.summary,
        ...(meta?.title ? { title: meta.title } : {}),
        projectSlug: project.slug,
        degraded: parsed.summary.degraded || parsed.projectPaths.size === 0,
      };
    } catch (error) {
      this.warnSkipped(sessionId, error);
      return undefined;
    }
  }

  private warnSkipped(sessionId: string, error: unknown): void {
    const reason = error instanceof AntigravityStoreFormatError
      ? error.reason
      : 'The Antigravity conversation transcript could not be read.';
    this.log?.warn({ sessionId, reason }, 'skipped an Antigravity conversation whose store could not be read');
  }

  async summarizeSessionForProjects(
    sessionId: string,
    projects: ActiveProject[],
    settings: MergedProviderSettings,
    options?: {
      ownerProjectSlugs?: ReadonlySet<string>;
      metadataMap?: Map<string, AntigravityConversationMeta>;
    },
  ): Promise<ConversationSummary[]> {
    if (projects.length === 0) return [];
    const filePath = await this.sessionFileFor(settings, sessionId);
    if (!filePath) return [];
    const meta = (options?.metadataMap ?? readAntigravityMetadataMap(settings.discoveryRoot)).get(sessionId);
    if (meta?.isInternal) return [];
    const matchedProjects: ActiveProject[] = [];
    const seen = new Set<string>();
    const metaPaths = meta?.workspacePaths.length ? new Set(meta.workspacePaths) : undefined;
    for (const project of projects) {
      const matchedByWorkspace = metaPaths ? conversationBelongsToProject(project.matchPaths, metaPaths) : false;
      const matchedByOwner = options?.ownerProjectSlugs?.has(project.slug) ?? false;
      if ((matchedByWorkspace || matchedByOwner) && !seen.has(project.slug)) {
        seen.add(project.slug);
        matchedProjects.push(project);
      }
    }
    if (matchedProjects.length === 0) return [];
    const fingerprint = await statFileSafe(filePath);
    if (!fingerprint) return [];
    try {
      const parsed = await loadCachedTranscriptParse({
        cache: this.parseCache,
        filePath,
        fingerprint,
        parse: () => parseAntigravityConversationFile(
          { filePath, provider: this.id, projectSlug: matchedProjects[0]!.slug, conversationRef: sessionId },
          meta,
        ),
      });
      return matchedProjects.map((project) => ({
        ...parsed.summary,
        ...(meta?.title ? { title: meta.title } : {}),
        projectSlug: project.slug,
        degraded: parsed.summary.degraded,
      }));
    } catch (error) {
      this.warnSkipped(sessionId, error);
      return [];
    }
  }

  async listConversations(project: ActiveProject, settings: MergedProviderSettings): Promise<ConversationSummary[]> {
    const files = await this.sessionFiles(settings);
    const metadataMap = readAntigravityMetadataMap(settings.discoveryRoot);
    const summaries: ConversationSummary[] = [];
    for (const [sessionId, filePath] of files) {
      const summary = await this.summaryFor(project, sessionId, filePath, metadataMap.get(sessionId));
      if (summary) summaries.push(summary);
    }
    return summaries.sort(compareConversationDiscoveryOrder);
  }

  async getConversation(
    project: ActiveProject,
    conversationRef: string,
    settings: MergedProviderSettings,
  ): Promise<ProviderConversation | null> {
    const filePath = await this.sessionFileFor(settings, conversationRef);
    if (!filePath) return null;
    const meta = readAntigravityMetadataMap(settings.discoveryRoot).get(conversationRef);
    if (meta?.isInternal) return null;
    try {
      const parsed = await parseAntigravityConversationFile(
        { filePath, provider: this.id, projectSlug: project.slug, conversationRef },
        meta,
      );
      const belongs = parsed.projectPaths.size === 0 || conversationBelongsToProject(project.matchPaths, parsed.projectPaths);
      if (!belongs) return null;
      return {
        summary: {
          ...parsed.summary,
          projectSlug: project.slug,
          degraded: parsed.summary.degraded || parsed.projectPaths.size === 0,
        },
        messages: parsed.displayMessages,
        allMessages: parsed.messages,
      };
    } catch (error) {
      this.warnSkipped(conversationRef, error);
      return null;
    }
  }
}
