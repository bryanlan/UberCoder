import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { CoordinationService } from '../coordination/service.js';
import type { SessionManager } from '../sessions/session-manager.js';
import type { HeartbeatRun } from './store.js';

export const CHECKER_TIMEOUT_MS = 15 * 60_000;
const MAX_OUTPUT_LINE = 8192;
const report = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('model'), model: z.enum(['claude-opus-5-5', 'gemini-4-neon']),
    reason: z.enum(['claude_quota_healthy', 'claude_quota_unavailable', 'router_error', 'opus_quota_failure']) }),
  z.object({ kind: z.literal('failed'), reason: z.enum(['runtime_error', 'invalid_verdict', 'reply_timeout', 'delivery_blocked']) }),
  z.object({ kind: z.literal('verdict'), line: z.string().trim().min(1).max(1000)
    .regex(/^(on track(?:: .+)?|redirected: .+|needs you: .+)$/), end_heartbeat: z.boolean() }),
]);

interface Exchange {
  run: HeartbeatRun;
  token: string;
  child: ChildProcess;
  rounds: number;
  answered: number;
  sending: boolean;
  pending?: { turnId: string; messageId?: string };
  report?: Extract<z.infer<typeof report>, { kind: 'failed' | 'verdict' }>;
  closed: Promise<void>;
  stopped?: string;
}

export class HeartbeatCheckers {
  private current?: Exchange;
  private closing = false;

  constructor(private readonly sessions: SessionManager, private readonly coordination: CoordinationService,
    private readonly options: {
      command: string[]; url: () => string | undefined; router: string; timeoutMs?: number;
    }) {
    sessions.heartbeats.onEnd = id => {
      if (this.current?.run.id === id) this.terminate(this.current, 'stopped');
    };
  }

  busy(): boolean { return this.current !== undefined; }

  unavailable(): { reason: string; retryAt?: number } | undefined {
    if (this.closing || !this.options.url()) return { reason: 'checker_unavailable' };
    if (this.current) return { reason: 'checker_capacity', retryAt: Date.now() + 15_000 };
  }

  start(run: HeartbeatRun): void {
    const store = this.sessions.heartbeats, url = this.options.url();
    if (this.closing || !url) return store.deferRun(run, 'checker_unavailable');
    if (this.current) return store.deferRun(run, 'checker_capacity', Date.now() + 15_000);
    if (!run.role || !run.maxRounds) return store.settle(run, 'checker_configuration', 'checker_configuration');
    const [program, ...args] = this.options.command;
    const child = spawn(program!, args, { detached: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const token = randomBytes(32).toString('hex');
    const timeoutMs = this.options.timeoutMs ?? CHECKER_TIMEOUT_MS;
    const exchange: Exchange = { run, token, child, rounds: 0, answered: 0, sending: false, closed: Promise.resolve() };
    this.current = exchange;
    const timeout = setTimeout(() => this.terminate(exchange, 'timeout'), timeoutMs);
    timeout.unref();
    exchange.closed = new Promise<void>(resolve => {
      child.once('error', () => { exchange.stopped ??= 'spawn_failed'; });
      child.once('close', code => {
        clearTimeout(timeout);
        try {
          if (this.current === exchange) this.current = undefined;
          const pending = Boolean(exchange.pending);
          this.clearRound(exchange);
          if (!store.running(run)) return;
          const final = exchange.report;
          if (!exchange.stopped && code === 0 && final?.kind === 'verdict' && exchange.answered > 0 && exchange.answered === exchange.rounds && !exchange.sending && !pending) {
            store.finishVerdict(run, final.line, final.end_heartbeat);
          } else {
            const reason = exchange.stopped ?? (final?.kind === 'failed' ? final.reason : 'runner_failed');
            store.settle(run, reason, reason);
          }
        } finally { resolve(); }
      });
    });
    // Frame and cap output before parsing. Provider stderr and raw exceptions stay out of Console logs.
    let buffer = '';
    child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
      buffer += chunk;
      let end = buffer.indexOf('\n');
      while (end >= 0) {
        if (end > MAX_OUTPUT_LINE) return this.terminate(exchange, 'invalid_runner_output');
        this.handleReport(exchange, buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        end = buffer.indexOf('\n');
      }
      if (buffer.length > MAX_OUTPUT_LINE) this.terminate(exchange, 'invalid_runner_output');
    });
    child.stdin!.on('error', () => this.terminate(exchange, 'runner_input_failed'));
    child.stdin!.write(JSON.stringify({ url, token, run_id: run.runId, role: run.role, prompt: run.prompt, voice: run.voice,
      rounds: run.maxRounds, router: this.options.router, timeout_seconds: Math.floor(timeoutMs / 1000) }) + '\n');
    // Keep stdin open as a liveness pipe. On backend crash the guardian sees EOF and kills descendants.
  }

  private handleReport(exchange: Exchange, line: string): void {
    if (exchange.stopped || !this.sessions.heartbeats.running(exchange.run)) return;
    let decoded: unknown;
    try { decoded = JSON.parse(line); } catch { this.terminate(exchange, 'invalid_runner_output'); return; }
    const result = report.safeParse(decoded);
    if (!result.success || exchange.report) {
      this.terminate(exchange, 'invalid_runner_output');
      return;
    }
    if (result.data.kind === 'model') {
      const { kind, ...model } = result.data;
      this.sessions.heartbeats.event(exchange.run, kind, model);
    } else exchange.report = result.data;
  }

  authorize(runId: string, authorization: string | undefined): boolean {
    const current = this.current;
    const token = authorization?.match(/^Bearer ([0-9a-f]{64})$/)?.[1];
    return Boolean(token && current && !current.stopped && current.run.runId === runId
      && timingSafeEqual(Buffer.from(current.token), Buffer.from(token)) && this.sessions.heartbeats.running(current.run));
  }

  async send(runId: string, text: string) {
    const exchange = this.current;
    if (!exchange || exchange.stopped || exchange.run.runId !== runId) return { reason: 'ended' };
    const { run } = exchange;
    if (exchange.pending || exchange.sending || exchange.rounds >= (run.maxRounds ?? 0)) return { reason: 'round_limit_or_pending' };
    if (run.voice === 'owner' && !text.startsWith('Bryan: ')) return { reason: 'expected_owner_prefix' };
    if (run.voice === 'agent' && (text.length > 1900 || text.startsWith('Bryan:'))) return { reason: 'invalid_peer_message' };
    exchange.sending = true;
    let messageId: string | undefined;
    try {
      const enqueue = run.voice === 'agent' ? () => {
        const id = randomUUID();
        const ok = this.coordination.enqueueHeartbeatPeer(run, id, text, Math.ceil((this.options.timeoutMs ?? CHECKER_TIMEOUT_MS) / 1000));
        if (ok) messageId = id;
        return ok;
      } : undefined;
      const delivery = await this.sessions.deliverHeartbeat(run, text, enqueue);
      if ('reason' in delivery) {
        this.sessions.heartbeats.recordRunSkip(run, delivery.reason);
        return { reason: delivery.reason };
      }
      if (exchange.stopped || !this.sessions.heartbeats.running(run)) {
        this.sessions.releaseHeartbeatReply(run.sessionId, delivery.turnId);
        return { reason: 'ended' };
      }
      exchange.pending = { turnId: delivery.turnId, messageId };
      messageId = undefined;
      exchange.rounds++;
      this.sessions.heartbeats.delivered(run, { round: exchange.rounds, text });
      return { delivered: true, round: exchange.rounds };
    } catch {
      return { reason: 'submission_failed' };
    } finally {
      exchange.sending = false;
      if (messageId) this.coordination.closeHeartbeatPeer(messageId);
    }
  }

  reply(runId: string) {
    const exchange = this.current;
    if (!exchange || exchange.stopped || exchange.run.runId !== runId || !exchange.pending) return { reason: 'no_pending_round' };
    const { turnId, messageId } = exchange.pending;
    const answer = this.sessions.heartbeatReply(exchange.run.sessionId, turnId);
    if (answer.status === 'waiting') return { pending: true };
    const supplied = messageId && this.coordination.heartbeatPeerSuppliedAt(messageId);
    this.clearRound(exchange);
    if (messageId && (!supplied || (answer.at && supplied > answer.at))) return { reason: 'peer_message_not_supplied' };
    if (answer.status === 'failed') return { reason: 'target_turn_failed' };
    if (!answer.text) return { reason: 'no_final_text' };
    exchange.answered++;
    this.sessions.heartbeats.event(exchange.run, 'reply', { round: exchange.rounds, text: answer.text });
    return { reply: answer.text };
  }

  private clearRound(exchange: Exchange): void {
    if (!exchange.pending) return;
    const { turnId, messageId } = exchange.pending;
    this.sessions.releaseHeartbeatReply(exchange.run.sessionId, turnId);
    if (messageId) this.coordination.closeHeartbeatPeer(messageId);
    exchange.pending = undefined;
  }

  private terminate(exchange: Exchange, reason: string): void {
    if (exchange.stopped) return;
    exchange.stopped = reason;
    exchange.child.stdin?.end();
    const pid = exchange.child.pid;
    if (!pid) return;
    const signal = (name: NodeJS.Signals) => {
      try { process.kill(-pid, name); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    };
    signal('SIGTERM');
    const force = setTimeout(() => signal('SIGKILL'), 5_000);
    force.unref();
    void exchange.closed.then(() => clearTimeout(force));
  }

  async close(): Promise<void> {
    this.closing = true;
    if (!this.current) return;
    const running = this.current;
    this.terminate(running, 'shutdown');
    await running.closed;
  }
}
