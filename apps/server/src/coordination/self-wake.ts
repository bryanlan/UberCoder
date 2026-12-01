import type { Heartbeat } from '../heartbeats/store.js';

export interface SelfWakeInput {
  intervalSeconds: number;
  objective: string;
  endsAt?: string;
}

export function selfWakeView(row: Heartbeat) {
  return { id: row.id, sessionId: row.sessionId, intervalSeconds: row.intervalSeconds, objective: row.prompt,
    state: row.state === 'running' ? 'submitting' : row.state === 'failed' ? 'blocked' : 'scheduled',
    nextWakeAt: new Date(row.nextFireAt).toISOString(),
    endsAt: row.endsAt == null ? undefined : new Date(row.endsAt).toISOString(),
    lastSubmittedAt: row.lastDeliveredAt == null ? undefined : new Date(row.lastDeliveredAt).toISOString(),
    reason: row.lastSkipReason ?? (row.lastOutcome === 'delivered' ? undefined : row.lastOutcome ?? undefined) };
}
