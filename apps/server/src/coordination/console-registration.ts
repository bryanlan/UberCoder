// Registers a Console-launched conversation that has no native session-start/per-turn hooks (Antigravity, Mistral Vibe)
// with the coordination service directly, and writes the same client credential the hook would write so the coordination
// MCP can authenticate. Session-start context is prepended to the first prompt of a new conversation, and `nextTurnContext`
// supplies pending coordination updates (messages, mail notices, authority/state changes) before subsequent turns.

import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { CoordinationService, processStart } from './service.js';
import { PEER_DATA_LEAD, coordinationIntroduction } from '../../../../scripts/coordination-notices.mjs';

export function coordinationHelperPath(): string {
  return fileURLToPath(new URL('../../../../scripts/agent-coord.mjs', import.meta.url));
}

export interface ConsoleRegistrationInput {
  provider: string;
  nativeSessionId: string;
  conversationId: string;
  cwd: string;
  pid: number;
  /** True only for a brand-new session. Its first prompt carries the session-start context. */
  fresh: boolean;
}

export interface TurnContextUpdate {
  text: string;
  remember(): void;
}

export type TurnContextSource = () => TurnContextUpdate | undefined;

interface ClientStateFile {
  token: string;
  provider: string;
  nativeSessionId: string;
  assignmentId: string;
  ownerPid: number;
  ownerStart: string;
  assignmentState?: string;
  authorityVersion?: string;
  humanInputId?: string;
}

/** Existing state already published for this conversation, when the file still names the same session. */
function existingState(file: string, input: ConsoleRegistrationInput): Partial<ClientStateFile> | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<ClientStateFile>;
    if (parsed.provider !== input.provider || parsed.nativeSessionId !== input.nativeSessionId) return undefined;
    if (typeof parsed.token !== 'string' || !parsed.token) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

function readStateFile(file: string): Partial<ClientStateFile> | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<ClientStateFile>;
  } catch {
    return undefined;
  }
}

function writePrivate(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(value));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(temporary, file);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

/**
 * Headers labelling Console-injected coordination blocks so they cannot be mistaken for the person's own words
 * and can be stripped cleanly by transcript parsers.
 */
const SESSION_START_HEADER = '[Agent Console coordination — session start]\n';
const TURN_UPDATE_HEADER = '[Agent Console coordination — turn update]\n';
const COORDINATION_HEADERS = [SESSION_START_HEADER, TURN_UPDATE_HEADER] as const;

type PollResult = {
  assignment: { id: string; status: string; continuation: unknown; supervisorId: string | null; awaiting: string | null; recovery: unknown; task?: unknown };
  pendingMessageCount: number;
  hasMore?: boolean;
  mailNotice?: unknown;
  messages: Array<{ channel?: string }>;
  authority?: unknown;
  latestHumanInput?: { id?: string };
};

function safeJson(value: unknown): string {
  // Escape '<' so any text containing '</USER_REQUEST>' in authority, task state, or peer mail
  // cannot prematurely close Antigravity's transcript extractor.
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

function digestFields(result: PollResult): { assignment: PollResult['assignment']; assignmentState: string; authorityVersion: string; humanInputId?: string } {
  const assignment = {
    id: result.assignment.id,
    status: result.assignment.status,
    continuation: result.assignment.continuation,
    supervisorId: result.assignment.supervisorId,
    awaiting: result.assignment.awaiting,
    recovery: result.assignment.recovery,
    task: result.assignment.task,
  };
  return {
    assignment,
    assignmentState: safeJson({ assignment }),
    authorityVersion: safeJson(result.authority ?? []),
    humanInputId: result.latestHumanInput?.id,
  };
}

function formatPeerData(result: PollResult): string {
  return safeJson({
    mailNotice: result.mailNotice,
    supervisorInstructions: result.messages.filter(message => message.channel === 'supervisor'),
    workerReports: result.messages.filter(message => message.channel === 'worker'),
    messages: result.messages.filter(message => message.channel !== 'supervisor' && message.channel !== 'worker'),
  });
}

function formatCoordinationBody(
  result: PollResult,
  options: {
    introduction?: string;
    includeAuthority: boolean;
    includeHumanInput: boolean;
  },
): string {
  const { assignment, authorityVersion, humanInputId } = digestFields(result);
  const introduction = options.introduction ?? '';
  const authority = options.includeAuthority
    ? `Console authority record (Bryan grants, distinct from peer information): ${authorityVersion}\n`
    : '';
  const humanInput = options.includeHumanInput && humanInputId
    ? `Latest Console human message ID: ${humanInputId}. Use agent_grants list to read its recorded words when recording a grant.\n`
    : '';
  const currentState = `Console current assignment state (backend-owned): ${safeJson({ assignment, pendingMessageCount: result.pendingMessageCount })}\n`;
  const morePending = result.hasMore ? 'More pending; read with agent_coordination action:mail.\n' : '';
  return `${introduction}${authority}${humanInput}${currentState}${morePending}${PEER_DATA_LEAD}${formatPeerData(result)}`;
}

export function formatSessionStartContext(
  result: PollResult,
  assignmentId: string,
  helper: string,
): string {
  const introduction = coordinationIntroduction({
    assignmentId, helper, unattended: result.assignment.continuation === 'unattended', grants: result.authority !== undefined,
  });
  return `${SESSION_START_HEADER}${formatCoordinationBody(result, {
    introduction,
    includeAuthority: true,
    includeHumanInput: true,
  })}`;
}

export function formatTurnUpdateContext(
  result: PollResult,
  options: { includeAuthority: boolean; includeHumanInput: boolean },
): string {
  return `${TURN_UPDATE_HEADER}${formatCoordinationBody(result, options)}`;
}

/**
 * The person's own text of a prompt that carries a Console coordination block (session-start or turn-update).
 * Transports that prepend the block to the prompt (Antigravity, Vibe) store both as one user message; the block
 * ends with its one-line JSON data and a blank line.
 */
export function withoutCoordinationContext(text: string): string {
  if (!COORDINATION_HEADERS.some(header => text.startsWith(header))) return text;
  const lead = text.indexOf(PEER_DATA_LEAD);
  if (lead < 0) return text;
  const end = text.indexOf('\n\n', lead + PEER_DATA_LEAD.length);
  return end < 0 ? '' : text.slice(end + 2);
}

/** Backwards-compatible alias for {@link withoutCoordinationContext}. */
export const withoutSessionStartContext = withoutCoordinationContext;

function createTurnContextSource(service: CoordinationService, statePath: string): TurnContextSource {
  return () => {
    const saved = readStateFile(statePath);
    if (!saved?.assignmentId) return undefined;
    if (!service.settings.enabled) return undefined;
    let result: PollResult;
    try {
      const status = service.agentStatus(saved.assignmentId);
      if (!status.assignment) return undefined;
      if (status.assignment.status === 'finished' && status.pendingMessageCount === 0) return undefined;
      result = service.poll(saved.assignmentId, true);
    } catch {
      return undefined;
    }
    if (result.assignment.status === 'finished' && result.messages.length === 0) return undefined;
    const { assignmentState, authorityVersion, humanInputId } = digestFields(result);
    const authorityChanged = authorityVersion !== saved.authorityVersion;
    const humanInputChanged = Boolean(humanInputId && humanInputId !== saved.humanInputId);
    const stateChanged = assignmentState !== saved.assignmentState;
    if (!authorityChanged && !humanInputChanged && !stateChanged && !result.mailNotice && result.messages.length === 0) {
      return undefined;
    }
    const text = formatTurnUpdateContext(result, {
      includeAuthority: authorityChanged,
      includeHumanInput: humanInputChanged,
    });
    return {
      text,
      remember: () => {
        const latest = readStateFile(statePath) ?? saved;
        writePrivate(statePath, {
          ...latest,
          assignmentState,
          authorityVersion,
          ...(humanInputId !== undefined ? { humanInputId } : {}),
        });
      },
    };
  };
}

/**
 * Registers the live process and writes `runtime/coordination/clients/<sha256>.json` plus the owner locator.
 * Returns `startupContext` only when `fresh` is true, and always returns `nextTurnContext` for subsequent turns.
 * A failure is logged by the caller; this function returns nothing rather than throwing when the process is already gone.
 */
export function registerConsoleConversation(
  service: CoordinationService,
  runtimeDir: string,
  input: ConsoleRegistrationInput,
): { startupContext?: string; nextTurnContext?: TurnContextSource } {
  const start = processStart(input.pid);
  if (!start) return {};
  const key = createHash('sha256').update(`${input.provider}:${input.nativeSessionId}`).digest('hex');
  const clientsDir = path.join(runtimeDir, 'coordination', 'clients');
  const statePath = path.join(clientsDir, `${key}.json`);
  const previous = existingState(statePath, input);
  // Keep the token the hook would keep. A new token after the process has been replaced is refused, and the
  // conversation would lose its coordination credential.
  const token = previous?.token ?? randomBytes(32).toString('hex');
  const registered = service.register({
    provider: input.provider,
    nativeSessionId: input.nativeSessionId,
    token,
    pid: input.pid,
    cwd: input.cwd,
    consoleSessionId: input.conversationId,
  });
  if (!registered.enabled || !registered.assignmentId) return {};
  const baseRecord: ClientStateFile = {
    token,
    provider: input.provider,
    nativeSessionId: input.nativeSessionId,
    assignmentId: registered.assignmentId,
    ownerPid: input.pid,
    ownerStart: start,
    ...(previous?.assignmentState !== undefined ? { assignmentState: previous.assignmentState } : {}),
    ...(previous?.authorityVersion !== undefined ? { authorityVersion: previous.authorityVersion } : {}),
    ...(previous?.humanInputId !== undefined ? { humanInputId: previous.humanInputId } : {}),
  };
  let startupContext: string | undefined;
  if (input.fresh) {
    const polled = service.poll(registered.assignmentId);
    const { assignmentState, authorityVersion, humanInputId } = digestFields(polled);
    baseRecord.assignmentState = assignmentState;
    baseRecord.authorityVersion = authorityVersion;
    if (humanInputId !== undefined) baseRecord.humanInputId = humanInputId;
    startupContext = formatSessionStartContext(polled, registered.assignmentId, coordinationHelperPath());
  }
  writePrivate(statePath, baseRecord);
  writePrivate(path.join(runtimeDir, 'coordination', 'owners', `${input.pid}-${start}.json`), { statePath });
  return {
    ...(startupContext ? { startupContext } : {}),
    nextTurnContext: createTurnContextSource(service, statePath),
  };
}
