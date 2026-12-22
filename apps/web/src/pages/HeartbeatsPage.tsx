import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import type { HeartbeatEvent, OperatorHeartbeat } from '@agent-console/shared';
import { api } from '../lib/api';

const button = 'rounded-lg border border-slate-600 px-3 py-1.5 text-sm text-slate-200 hover:bg-slate-700 disabled:opacity-50';
const danger = 'rounded-lg border border-rose-500/60 px-3 py-1.5 text-sm text-rose-200 hover:bg-rose-500/15 disabled:opacity-50';
const POLL_MS = 10_000;
// Live schedules are few; the page cap only bounds a long ended history.
const MAX_PAGES = 20;

const kindLabels: Record<OperatorHeartbeat['kind'], string> = { own: 'Self-wake', checker: 'Checker', static: 'Fixed question' };
const voiceLabels: Record<OperatorHeartbeat['voice'], string> = { agent: 'Agent voice', owner: 'Your voice' };
const stateStyles: Record<OperatorHeartbeat['state'], string> = {
  scheduled: 'bg-emerald-500/15 text-emerald-300', running: 'bg-sky-500/15 text-sky-300',
  ended: 'bg-slate-700/60 text-slate-400', failed: 'bg-rose-500/15 text-rose-300',
};
const stateLabels: Record<OperatorHeartbeat['state'], string> = { scheduled: 'Scheduled', running: 'Running', ended: 'Ended', failed: 'Failed' };
const modelLabels: Record<string, string> = { 'claude-opus-5-6': 'Opus 5.6', 'claude-opus-5-5': 'Opus 5.5', 'gemini-4-neon': 'Gemini 4 Neon' };
const creatorLabel = (creator: string) => creator === 'operator' ? 'You' : creator.length > 12 ? `Agent ${creator.slice(0, 8)}` : creator;
const reasonLabels: Record<string, string> = {
  delivered: 'Delivered', verdict: 'Checker verdict', checker_verdict: 'Checker verdict, then ended', stopped: 'Stopped',
  ends_at: 'Reached its end time', assignment_finished: 'Work finished', task_done: 'Task done', restart: 'Interrupted by a Console restart',
  submission_failed: 'Message could not be submitted', no_new_activity: 'No new activity since the last check',
  checker_active: 'Another checker was running', checker_capacity: 'Checker slot busy', checker_unavailable: 'Checker unavailable',
  checker_configuration: 'Checker misconfigured', coordination_disabled: 'Coordination is off', turn_busy: 'The session was mid-turn',
  owner_active: 'You were active in the session', human_input_queued: 'Your message was queued', waiting_for_input: 'Waiting for an answer',
  approval_pending: 'Waiting for an approval', memory_pressure: 'Low memory', pressure_suspend: 'Suspended for low memory',
  manual_suspend: 'Session suspended', provider_disabled: 'Provider off', provider_failure: 'Provider failed', provider_deferred: 'Provider busy',
  restore_failed: 'Session could not be restored', model_change: 'Model change in progress', target_turn_failed: 'The session turn failed',
  no_final_text: 'The session gave no final answer', reply_timeout: 'No reply in time', invalid_verdict: 'Checker gave an invalid verdict',
  runtime_error: 'Checker runtime error', delivery_blocked: 'Delivery blocked', invalid_runner_output: 'Checker output invalid',
  claude_quota_healthy: 'Claude quota healthy', claude_quota_unavailable: 'Claude quota unavailable', router_error: 'Model router failed',
  opus_quota_failure: 'Opus quota failure',
};

export function humanReason(reason: string | null | undefined): string {
  if (!reason) return '';
  if (reasonLabels[reason]) return reasonLabels[reason];
  const words = reason.replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function cadence(seconds: number): string {
  if (seconds % 86_400 === 0) return seconds === 86_400 ? 'Daily' : `Every ${seconds / 86_400} days`;
  if (seconds % 3600 === 0) return seconds === 3600 ? 'Hourly' : `Every ${seconds / 3600} h`;
  if (seconds >= 3600) return `Every ${Math.floor(seconds / 3600)} h ${Math.round((seconds % 3600) / 60)} min`;
  return `Every ${Math.max(1, Math.round(seconds / 60))} min`;
}

export function relative(iso: string, now = Date.now()): string {
  const ms = Date.parse(iso) - now, abs = Math.abs(ms);
  if (abs < 45_000) return ms >= 0 ? 'in under a minute' : 'just now';
  const unit = abs < 3_600_000 ? [60_000, 'min'] as const : abs < 172_800_000 ? [3_600_000, 'h'] as const : [86_400_000, 'd'] as const;
  const value = Math.round(abs / unit[0]);
  return ms >= 0 ? `in ${value} ${unit[1]}` : `${value} ${unit[1]} ago`;
}

const stamp = (value: string | number) => new Date(value).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const time = (value: number) => new Date(value).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });

function endLabel(row: OperatorHeartbeat): string {
  if (row.endsAt) return `Ends ${stamp(row.endsAt)}${row.endOnFinish ? ' or when work finishes' : ''}`;
  return row.endOnFinish ? 'Ends when work finishes' : 'No end set';
}

function lastLabel(row: OperatorHeartbeat): { text: string; tone: string } {
  // Ending a schedule keeps its last skip; the end reason is the newer fact.
  if (row.lastSkipReason && !(row.state === 'ended' && row.lastOutcome)) return { text: `Skipped: ${humanReason(row.lastSkipReason)}`, tone: 'text-amber-300' };
  if (row.lastOutcome) return { text: humanReason(row.lastOutcome), tone: row.lastOutcome === 'submission_failed' || row.lastOutcome === 'restart' ? 'text-rose-300' : 'text-slate-300' };
  return { text: 'Not fired yet', tone: 'text-slate-500' };
}

function nextLabel(row: OperatorHeartbeat, now: number): string {
  if (row.state === 'ended') return '—';
  if (row.state === 'running') return 'Running now';
  return relative(row.nextFireAt, now);
}

function targetHref(row: OperatorHeartbeat): string | undefined {
  const t = row.target;
  return t ? `/projects/${encodeURIComponent(t.projectSlug)}/${t.provider}/${encodeURIComponent(t.conversationRef)}` : undefined;
}

function TargetLink({ row, className }: { row: OperatorHeartbeat; className: string }) {
  const href = targetHref(row), title = row.target?.title ?? (row.target ? 'Untitled conversation' : 'Session no longer exists');
  return href ? <Link to={href} className={`${className} hover:text-sky-300 hover:underline`}>{title}</Link> : <span className={className}>{title}</span>;
}

function StateBadge({ state }: { state: OperatorHeartbeat['state'] }) {
  return <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${stateStyles[state]}`}>{stateLabels[state]}</span>;
}

function Chip({ children }: { children: string }) {
  return <span className="rounded bg-slate-800 px-1.5 py-0.5 text-xs text-slate-300">{children}</span>;
}

async function loadAll(status: 'live' | 'all') {
  const rows: OperatorHeartbeat[] = [];
  let offset: number | null = 0, pages = 0;
  while (offset !== null && pages < MAX_PAGES) {
    const page = await api.heartbeats(offset, status);
    rows.push(...page.heartbeats); offset = page.nextOffset; pages++;
  }
  return { rows, truncated: offset !== null };
}

export function HeartbeatsPage({ csrfToken, backHref }: { csrfToken?: string; backHref: string }) {
  const cache = useQueryClient();
  const [params, setParams] = useSearchParams();
  const selectedId = params.get('id') ?? undefined, showEnded = params.get('ended') === '1';
  const setParam = (key: string, value: string | undefined) => setParams(current => {
    const next = new URLSearchParams(current);
    if (value) next.set(key, value); else next.delete(key);
    return next;
  });
  const list = useQuery({ queryKey: ['heartbeats', showEnded ? 'all' : 'live'], queryFn: () => loadAll(showEnded ? 'all' : 'live'), refetchInterval: POLL_MS });
  const stop = useMutation({ mutationFn: (id: string) => api.stopHeartbeat(id, csrfToken),
    onSettled: () => { void cache.invalidateQueries({ queryKey: ['heartbeats'] }); void cache.invalidateQueries({ queryKey: ['heartbeat'] }); } });
  const confirmStop = (row: OperatorHeartbeat) => {
    const title = row.target?.title ?? 'this session';
    if (window.confirm(`Stop the ${kindLabels[row.kind].toLowerCase()} heartbeat on “${title}”? It will not fire again.`)) stop.mutate(row.id);
  };
  const rows = list.data?.rows ?? [], now = Date.now();
  const liveCount = rows.filter(row => row.state !== 'ended').length;

  return <div className="h-full overflow-y-auto p-4 lg:p-6">
    {/* Controls sit under the title: the desktop's floating Workers bar covers the top-right corner. */}
    <div className="mb-5 max-w-2xl">
      <h1 className="text-xl font-semibold text-slate-100">Heartbeats</h1>
      <p className="mt-1 text-sm text-slate-400">Every scheduled wake, checker and fixed question across the Console. Open one to read its history, or stop it.</p>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <Link className={button} to={backHref}>Back to Console</Link>
        <label className="flex items-center gap-2 text-sm text-slate-300"><input type="checkbox" checked={showEnded}
          onChange={event => setParam('ended', event.target.checked ? '1' : undefined)} />Show ended</label>
      </div>
    </div>
    {(list.error || stop.error) && <p role="alert" className="mb-4 text-rose-300">{(stop.error ?? list.error)?.message}</p>}
    <div className={selectedId ? 'grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]' : ''}>
      <section aria-label="Heartbeat list" className={selectedId ? 'hidden lg:block' : ''}>
        {list.isLoading && <p className="text-slate-400">Loading heartbeats…</p>}
        {list.data && <p className="mb-2 text-xs uppercase tracking-wide text-slate-500">{liveCount} live{showEnded ? ` · ${rows.length - liveCount} ended` : ''}</p>}
        {list.data && !rows.length && <p className="rounded-xl border border-dashed border-slate-700 p-6 text-center text-slate-400">{showEnded ? 'No heartbeats recorded yet.' : 'No live heartbeats.'}</p>}
        <ul className="space-y-2">{rows.map(row => {
          const last = lastLabel(row), selected = row.id === selectedId;
          return <li key={row.id} data-testid="heartbeat-row"
            className={`rounded-xl border bg-slate-900/60 p-3 transition ${selected ? 'border-sky-500' : 'border-slate-700 hover:border-slate-500'} ${row.state === 'ended' ? 'opacity-70' : ''}`}>
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 items-center gap-2"><StateBadge state={row.state} /><TargetLink row={row} className="truncate font-medium text-slate-100" /></div>
                <div className="mt-1.5 flex flex-wrap gap-1.5"><Chip>{kindLabels[row.kind]}</Chip><Chip>{voiceLabels[row.voice]}</Chip><Chip>{row.once ? 'Once' : cadence(row.intervalSeconds)}</Chip></div>
              </div>
              <div className="flex shrink-0 gap-2">
                <button type="button" className={button} aria-label={`History for ${row.target?.title ?? row.id}`} onClick={() => setParam('id', row.id)}>History</button>
                {row.state !== 'ended' && <button type="button" className={danger} disabled={stop.isPending} onClick={() => confirmStop(row)}>Stop</button>}
              </div>
            </div>
            <dl className="mt-2.5 grid grid-cols-1 gap-x-4 gap-y-1 text-xs sm:grid-cols-3">
              <div><dt className="text-slate-500">Next</dt><dd className="text-slate-200" title={row.state === 'ended' ? undefined : stamp(row.nextFireAt)}>{nextLabel(row, now)}</dd></div>
              <div><dt className="text-slate-500">End</dt><dd className="text-slate-200">{endLabel(row)}</dd></div>
              <div><dt className="text-slate-500">Last</dt><dd className={last.tone}>{last.text}</dd></div>
            </dl>
          </li>;
        })}</ul>
        {list.data?.truncated && <p className="mt-3 text-xs text-slate-500">Showing the newest {MAX_PAGES * 50} schedules.</p>}
      </section>
      {selectedId && <HeartbeatDetail id={selectedId} fallback={rows.find(row => row.id === selectedId)} onClose={() => setParam('id', undefined)}
        onStop={confirmStop} stopping={stop.isPending} />}
    </div>
  </div>;
}

type Block =
  | { type: 'run'; runId: string; events: HeartbeatEvent[] }
  | { type: 'streak'; events: HeartbeatEvent[] }
  | { type: 'single'; event: HeartbeatEvent };

/** Groups a run's events together and folds repeated identical skips between runs; newest block first. */
export function timelineBlocks(events: HeartbeatEvent[]): Block[] {
  const blocks: Block[] = [], runs = new Map<string, Block & { type: 'run' }>();
  for (const event of events) {
    if (event.runId) {
      const run = runs.get(event.runId);
      if (run) { run.events.push(event); continue; }
      const block = { type: 'run' as const, runId: event.runId, events: [event] };
      runs.set(event.runId, block); blocks.push(block); continue;
    }
    const previous = blocks.at(-1);
    if (event.kind === 'skipped' && previous?.type === 'streak' && previous.events[0]!.detail.reason === event.detail.reason) {
      previous.events.push(event); continue;
    }
    blocks.push(event.kind === 'skipped' ? { type: 'streak', events: [event] } : { type: 'single', event });
  }
  return blocks.reverse();
}

const text = (value: unknown) => typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value);
const eventTone: Record<string, string> = {
  fired: 'bg-sky-400', delivered: 'bg-emerald-400', reply: 'bg-violet-400', verdict: 'bg-amber-300', model: 'bg-slate-400',
  skipped: 'bg-amber-500/70', failed: 'bg-rose-400', ended: 'bg-slate-500',
};

function eventSummary(event: HeartbeatEvent): { label: string; body?: string } {
  const d = event.detail, round = typeof d.round === 'number' ? ` (round ${d.round})` : '';
  switch (event.kind) {
    case 'fired': return { label: 'Fired' };
    case 'skipped': return { label: `Skipped — ${humanReason(text(d.reason))}` };
    case 'delivered': return { label: `Delivered${round}`, body: text(d.text) || undefined };
    case 'reply': return { label: `Reply${round}`, body: text(d.text) || undefined };
    case 'model': return { label: `Checker model: ${modelLabels[text(d.model)] ?? text(d.model)}${d.reason ? ` · ${humanReason(text(d.reason))}` : ''}` };
    case 'verdict': return { label: `Verdict: ${text(d.line)}${d.endHeartbeat ? ' · ended the heartbeat' : ''}` };
    case 'failed': return { label: `Failed — ${humanReason(text(d.reason))}` };
    case 'ended': return { label: `Ended by ${d.by === 'operator' ? 'you' : creatorLabel(text(d.by))} — ${humanReason(text(d.reason))}` };
    default: return { label: event.kind, body: Object.keys(d).length ? JSON.stringify(d) : undefined };
  }
}

function EventLine({ event }: { event: HeartbeatEvent }) {
  const summary = eventSummary(event);
  return <li className="flex gap-3">
    <span className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${eventTone[event.kind] ?? 'bg-slate-500'}`} />
    <div className="min-w-0 flex-1">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3"><span className="text-sm text-slate-200">{summary.label}</span>
        <time className="text-xs text-slate-500" title={new Date(event.at).toLocaleString()}>{time(event.at)}</time></div>
      {summary.body && <details className="mt-1"><summary className="cursor-pointer text-xs text-slate-400">Show text</summary>
        <p className="mt-1 max-h-64 overflow-y-auto whitespace-pre-wrap rounded-lg border border-slate-800 bg-slate-950 p-2 text-xs text-slate-300">{summary.body}</p></details>}
    </div>
  </li>;
}

function TimelineBlock({ block }: { block: Block }) {
  if (block.type === 'single') return <ul className="rounded-lg border border-slate-800 p-3"><EventLine event={block.event} /></ul>;
  if (block.type === 'streak') {
    const first = block.events[0]!, last = block.events.at(-1)!;
    if (block.events.length === 1) return <ul className="rounded-lg border border-slate-800 p-3"><EventLine event={first} /></ul>;
    return <div className="flex gap-3 rounded-lg border border-slate-800 p-3">
      <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-amber-500/70" />
      <div className="flex flex-1 flex-wrap items-baseline justify-between gap-x-3">
        <span className="text-sm text-slate-200">Skipped ×{block.events.length} — {humanReason(text(first.detail.reason))}</span>
        <span className="text-xs text-slate-500">{time(first.at)} – {time(last.at)}</span>
      </div>
    </div>;
  }
  const started = block.events[0]!.at;
  return <div className="rounded-lg border border-slate-700 bg-slate-900/40 p-3">
    <p className="mb-2 text-xs font-medium uppercase tracking-wide text-slate-500">Run · {stamp(started)}</p>
    <ul className="space-y-2">{block.events.map(event => <EventLine key={event.seq} event={event} />)}</ul>
  </div>;
}

function mergeEvents(a: HeartbeatEvent[], b: HeartbeatEvent[]): HeartbeatEvent[] {
  const bySeq = new Map<number, HeartbeatEvent>();
  for (const event of [...a, ...b]) bySeq.set(event.seq, event);
  return [...bySeq.values()].sort((x, y) => x.seq - y.seq);
}

function HeartbeatDetail({ id, fallback, onClose, onStop, stopping }: { id: string; fallback?: OperatorHeartbeat; onClose: () => void;
  onStop: (row: OperatorHeartbeat) => void; stopping: boolean }) {
  const detail = useQuery({ queryKey: ['heartbeat', id], queryFn: () => api.heartbeat(id), refetchInterval: POLL_MS });
  const latest = useQuery({ queryKey: ['heartbeat', id, 'events'], queryFn: () => api.heartbeatEvents(id), refetchInterval: POLL_MS });
  const [older, setOlder] = useState<{ id: string; events: HeartbeatEvent[]; before: number | null }>();
  const olderForThis = older?.id === id ? older : undefined;
  const loadOlder = useMutation({ mutationFn: (before: number) => api.heartbeatEvents(id, before),
    onSuccess: page => setOlder({ id, events: mergeEvents(olderForThis?.events ?? [], page.events), before: page.olderBefore ?? null }) });
  // Once older pages are open, keep each polled page too, so the newest window sliding forward leaves no gap.
  useEffect(() => {
    const page = latest.data?.events;
    if (page) setOlder(current => current?.id === id ? { ...current, events: mergeEvents(current.events, page) } : current);
  }, [id, latest.data]);
  const events = useMemo(() => mergeEvents(olderForThis?.events ?? [], latest.data?.events ?? []), [olderForThis, latest.data]);
  const blocks = useMemo(() => timelineBlocks(events), [events]);
  const nextBefore = olderForThis ? olderForThis.before : latest.data?.olderBefore ?? null;
  const row = detail.data?.heartbeat ?? fallback, now = Date.now();

  return <section aria-label="Heartbeat history" className="min-w-0 rounded-xl border border-slate-700 bg-slate-900/60 p-4 lg:sticky lg:top-0 lg:self-start">
    <div className="mb-3 flex items-start justify-between gap-3">
      <div className="min-w-0">
        {row ? <div className="flex min-w-0 items-center gap-2"><StateBadge state={row.state} /><TargetLink row={row} className="truncate text-lg font-semibold text-slate-100" /></div>
          : <p className="text-slate-400">{detail.error ? detail.error.message : 'Loading…'}</p>}
        {row?.target && <p className="mt-0.5 text-xs text-slate-500">{row.target.projectSlug} · {row.target.provider}</p>}
      </div>
      <div className="flex shrink-0 gap-2">
        {row && row.state !== 'ended' && <button type="button" className={danger} disabled={stopping} onClick={() => onStop(row)}>Stop</button>}
        <button type="button" className={button} onClick={onClose}>Close</button>
      </div>
    </div>
    {row && <>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm sm:grid-cols-3">
        {([
          ['Kind', kindLabels[row.kind]], ['Voice', voiceLabels[row.voice]], ['Cadence', row.once ? 'Once, at its wake time' : `${cadence(row.intervalSeconds)} ±15%`],
          ['Next', row.state === 'ended' ? '—' : `${nextLabel(row, now)} · ${stamp(row.nextFireAt)}`], ['End', endLabel(row)],
          ['Last fired', row.lastFireAt ? stamp(row.lastFireAt) : 'Never'], ['Created by', creatorLabel(row.creator)],
          ...(row.kind === 'checker' ? [['Role', row.role ?? '—'], ['Rounds', String(row.maxRounds ?? '—')]] : []),
          ...(row.skipNoActivity ? [['Idle sessions', 'Skipped']] : []),
        ] as Array<[string, string]>).map(([label, value]) => <div key={label} className="min-w-0"><dt className="text-xs text-slate-500">{label}</dt><dd className="break-words text-slate-200">{value}</dd></div>)}
      </dl>
      <h2 className="mb-1.5 mt-4 text-xs font-medium uppercase tracking-wide text-slate-500">{row.kind === 'static' ? 'Fixed text' : 'Prompt'}</h2>
      <p className="max-h-48 overflow-y-auto whitespace-pre-wrap rounded-lg border border-slate-800 bg-slate-950 p-3 text-sm text-slate-300">{row.prompt}</p>
    </>}
    <h2 className="mb-2 mt-5 text-xs font-medium uppercase tracking-wide text-slate-500">History · newest first</h2>
    {latest.error && <p role="alert" className="text-sm text-rose-300">{latest.error.message}</p>}
    {latest.isLoading && <p className="text-sm text-slate-400">Loading history…</p>}
    {latest.data && !events.length && <p className="text-sm text-slate-500">Nothing has happened yet.</p>}
    <div className="space-y-2">{blocks.map(block => <TimelineBlock key={block.type === 'single' ? `e${block.event.seq}` : `${block.type}${block.events[0]!.seq}`} block={block} />)}</div>
    {nextBefore !== null && <button type="button" className={`${button} mt-3`} disabled={loadOlder.isPending} onClick={() => loadOlder.mutate(nextBefore)}>Load older history</button>}
    {loadOlder.error && <p role="alert" className="mt-2 text-sm text-rose-300">{loadOlder.error.message}</p>}
  </section>;
}
