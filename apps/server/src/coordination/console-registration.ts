// Registers a Console-launched conversation that has no session-start hook (Mistral Vibe) with the coordination
// service directly, and writes the same client credential the hook would write so the coordination MCP can authenticate.
// The session-start context is returned for the first prompt of a new conversation. Later inbox delivery stays on the
// Console's existing guarded wake; Vibe has no per-turn hook and this module does not install one.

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

/** The token already published for this conversation, when the file still names the same session. */
function existingCredential(file: string, input: ConsoleRegistrationInput): string | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { token?: unknown; provider?: unknown; nativeSessionId?: unknown };
    if (parsed.provider !== input.provider || parsed.nativeSessionId !== input.nativeSessionId) return undefined;
    return typeof parsed.token === 'string' && parsed.token ? parsed.token : undefined;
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
 * The block the SessionStart hook would have injected, labelled so it cannot be mistaken for the person's message.
 * Built only for a new conversation; a resume already has it in the saved history.
 */
const SESSION_START_HEADER = '[Agent Console coordination — session start]\n';

export function formatSessionStartContext(
  result: {
    assignment: { id: string; status: string; continuation: unknown; supervisorId: string | null; awaiting: string | null; recovery: unknown; task?: unknown };
    pendingMessageCount: number;
    mailNotice?: unknown;
    messages: Array<{ channel?: string }>;
    authority?: unknown;
    latestHumanInput?: { id?: string };
  },
  assignmentId: string,
  helper: string,
): string {
  const authorityVersion = JSON.stringify(result.authority ?? []);
  const introduction = coordinationIntroduction({
    assignmentId, helper, unattended: result.assignment.continuation === 'unattended', grants: result.authority !== undefined,
  });
  const authority = `Console authority record (Bryan grants, distinct from peer information): ${authorityVersion}\n`;
  const humanInput = result.latestHumanInput?.id
    ? `Latest Console human message ID: ${result.latestHumanInput.id}. Use agent_grants list to read its recorded words when recording a grant.\n`
    : '';
  const assignment = {
    id: result.assignment.id,
    status: result.assignment.status,
    continuation: result.assignment.continuation,
    supervisorId: result.assignment.supervisorId,
    awaiting: result.assignment.awaiting,
    recovery: result.assignment.recovery,
    task: result.assignment.task,
  };
  const currentState = `Console current assignment state (backend-owned): ${JSON.stringify({ assignment, pendingMessageCount: result.pendingMessageCount })}\n`;
  const data = JSON.stringify({
    mailNotice: result.mailNotice,
    supervisorInstructions: result.messages.filter(message => message.channel === 'supervisor'),
    workerReports: result.messages.filter(message => message.channel === 'worker'),
    messages: result.messages.filter(message => message.channel !== 'supervisor' && message.channel !== 'worker'),
  });
  return `${SESSION_START_HEADER}${introduction}${authority}${humanInput}${currentState}${PEER_DATA_LEAD}${data}`;
}

/**
 * The person's own text of a first prompt that carries the session-start block. A transport that prepends the block to the
 * prompt (Vibe) stores both as one user message; the block ends with its one-line JSON data and a blank line.
 */
export function withoutSessionStartContext(text: string): string {
  if (!text.startsWith(SESSION_START_HEADER)) return text;
  const lead = text.indexOf(PEER_DATA_LEAD);
  if (lead < 0) return text;
  const end = text.indexOf('\n\n', lead + PEER_DATA_LEAD.length);
  return end < 0 ? '' : text.slice(end + 2);
}

/**
 * Registers the live process and writes `runtime/coordination/clients/<sha256>.json` plus the owner locator.
 * Returns session-start context only when `fresh` is true. A failure is logged by the caller; this function returns
 * nothing rather than throwing when the process is already gone.
 */
export function registerConsoleConversation(
  service: CoordinationService,
  runtimeDir: string,
  input: ConsoleRegistrationInput,
): { startupContext?: string } {
  const start = processStart(input.pid);
  if (!start) return {};
  const key = createHash('sha256').update(`${input.provider}:${input.nativeSessionId}`).digest('hex');
  const clientsDir = path.join(runtimeDir, 'coordination', 'clients');
  const statePath = path.join(clientsDir, `${key}.json`);
  // Keep the token the hook would keep. A new token after the process has been replaced is refused, and the
  // conversation would lose its coordination credential.
  const token = existingCredential(statePath, input) ?? randomBytes(32).toString('hex');
  const registered = service.register({
    provider: input.provider,
    nativeSessionId: input.nativeSessionId,
    token,
    pid: input.pid,
    cwd: input.cwd,
    consoleSessionId: input.conversationId,
  });
  if (!registered.enabled || !registered.assignmentId) return {};
  writePrivate(statePath, {
    token,
    provider: input.provider,
    nativeSessionId: input.nativeSessionId,
    assignmentId: registered.assignmentId,
    ownerPid: input.pid,
    ownerStart: start,
  });
  writePrivate(path.join(runtimeDir, 'coordination', 'owners', `${input.pid}-${start}.json`), { statePath });
  if (!input.fresh) return {};
  const polled = service.poll(registered.assignmentId);
  return { startupContext: formatSessionStartContext(polled, registered.assignmentId, coordinationHelperPath()) };
}
