import fs from 'node:fs/promises';
import { LARGE_TRANSCRIPT_STALE_THRESHOLD_BYTES, type ConversationSummary, type ProviderId } from '@agent-console/shared';
import { parseClaudeConversationFile } from '../providers/transcripts/claude.js';
import { parseCodexConversationFile } from '../providers/transcripts/codex.js';
import { parseGrokConversationFile } from '../providers/transcripts/grok.js';
import { parseVibeConversationFile } from '../providers/transcripts/vibe.js';
import { parseAntigravityConversationFile } from '../providers/transcripts/antigravity.js';
import { resolveAntigravityTranscriptPath } from '../providers/antigravity-store.js';
import type { ProviderConversation } from '../providers/types.js';

interface CachedProviderConversation {
  conversation: ProviderConversation;
  mtimeMs: number;
  size: number;
  identity: string;
  generation: number;
}

// Parsed messages retain provider metadata and normalized text, so source bytes are
// a conservative proxy for their in-memory cost. Cap the cache by total transcript
// bytes (LRU), always keeping the most recently used entry so the active conversation
// stays warm even when it alone exceeds the cap.
const MAX_CACHED_TRANSCRIPT_BYTES = 64 * 1024 * 1024;

// Serving a stale parse while the transcript is being appended to is only worth
// it when re-parsing is genuinely expensive. Below this size the fresh parse is
// fast enough for poll cadence, and staleness would hide completed messages that
// the provider already wrote mid-turn.
const STALE_WHILE_CHANGING_MIN_BYTES = LARGE_TRANSCRIPT_STALE_THRESHOLD_BYTES;

const transcriptConversationCache = new Map<string, CachedProviderConversation>();
const inFlightParses = new Map<string, { fingerprint: string; promise: Promise<ProviderConversation | null> }>();

let cachedTranscriptBytes = 0;
let nextParseGeneration = 0;

function refreshCacheRecency(key: string, entry: CachedProviderConversation): void {
  transcriptConversationCache.delete(key);
  transcriptConversationCache.set(key, entry);
}

function insertCacheEntry(key: string, entry: CachedProviderConversation): void {
  const previous = transcriptConversationCache.get(key);
  if (previous) {
    cachedTranscriptBytes -= previous.size;
    transcriptConversationCache.delete(key);
  }
  transcriptConversationCache.set(key, entry);
  cachedTranscriptBytes += entry.size;
  for (const oldestKey of transcriptConversationCache.keys()) {
    if (cachedTranscriptBytes <= MAX_CACHED_TRANSCRIPT_BYTES || oldestKey === key) {
      break;
    }
    cachedTranscriptBytes -= transcriptConversationCache.get(oldestKey)!.size;
    transcriptConversationCache.delete(oldestKey);
  }
}

function deleteCacheEntry(key: string): void {
  const existing = transcriptConversationCache.get(key);
  if (existing) {
    cachedTranscriptBytes -= existing.size;
    transcriptConversationCache.delete(key);
  }
}

interface LoadProviderConversationOptions {
  allowStaleWhileChanging?: boolean;
}

export function resolveProviderTranscriptPath(provider: ProviderId, transcriptPath: string): string {
  return provider === 'antigravity' ? resolveAntigravityTranscriptPath(transcriptPath) : transcriptPath;
}

function cacheKey(summary: ConversationSummary, transcriptPath: string): string {
  return `${summary.provider}:${summary.projectSlug}:${summary.ref}:${transcriptPath}`;
}

export async function loadProviderConversationFromSummary(
  summary: ConversationSummary,
  options: LoadProviderConversationOptions = {},
): Promise<ProviderConversation | null> {
  if (!summary.transcriptPath) {
    return null;
  }

  const transcriptPath = resolveProviderTranscriptPath(summary.provider, summary.transcriptPath);
  const key = cacheKey(summary, transcriptPath);
  try {
    const stat = await fs.stat(transcriptPath);
    const identity = `${stat.dev}:${stat.ino}`;
    const cached = transcriptConversationCache.get(key);
    const allowStale = options.allowStaleWhileChanging === true
      && stat.size >= STALE_WHILE_CHANGING_MIN_BYTES;
    if (
      cached
      && cached.identity === identity
      && (
        cached.mtimeMs === stat.mtimeMs && cached.size === stat.size
      )
    ) {
      refreshCacheRecency(key, cached);
      return cached.conversation;
    }

    const fingerprint = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    const pending = inFlightParses.get(key);
    if (pending && (pending.fingerprint === fingerprint || (allowStale && cached?.identity === identity))) {
      return allowStale && cached?.identity === identity ? cached.conversation : await pending.promise;
    }

    const generation = ++nextParseGeneration;
    const promise: Promise<ProviderConversation | null> = Promise.resolve().then(async () => {
      try {
        const parseInput = {
          filePath: transcriptPath,
          provider: summary.provider,
          projectSlug: summary.projectSlug,
          conversationRef: summary.ref,
          collectPathMetadata: false,
        };
        const parsed = summary.provider === 'claude'
          ? await parseClaudeConversationFile(parseInput)
          : summary.provider === 'grok'
            ? await parseGrokConversationFile(parseInput)
            : summary.provider === 'vibe'
              ? await parseVibeConversationFile(parseInput)
              : summary.provider === 'antigravity'
                ? await parseAntigravityConversationFile(parseInput)
                : await parseCodexConversationFile(parseInput);

        const conversation: ProviderConversation = {
          summary: parsed.summary,
          messages: parsed.displayMessages,
          allMessages: parsed.messages,
        };

        // Warm stale reads even while a newer parse runs, without replacing a
        // newer completed result when parses finish out of order.
        if ((transcriptConversationCache.get(key)?.generation ?? -1) < generation) insertCacheEntry(key, {
          conversation, mtimeMs: stat.mtimeMs, size: stat.size, identity, generation,
        });
        return conversation;
      } catch {
        if (inFlightParses.get(key)?.promise === promise && !cached) deleteCacheEntry(key);
        return null;
      } finally {
        if (inFlightParses.get(key)?.promise === promise) inFlightParses.delete(key);
      }
    });
    inFlightParses.set(key, { fingerprint, promise });
    return allowStale && cached?.identity === identity ? cached.conversation : await promise;
  } catch {
    deleteCacheEntry(key);
    return null;
  }
}
