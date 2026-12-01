export const OWNER_COOLDOWN_MS = 7 * 60_000;
export const heartbeatOwnerActivityKey = (sessionId: string) => `heartbeat-owner-activity:${sessionId}`;
export const heartbeatStopKey = (sessionId: string) => `heartbeat-stop:${sessionId}`;
export const syntheticInputKey = (messageId: string) => `synthetic-input:${messageId}`;

export interface HeartbeatBlock { reason: string; retryAt?: number }
export interface HeartbeatTurn { status: 'waiting' | 'completed' | 'failed'; text?: string; at?: string }
export type HeartbeatDelivery = { turnId: string } | HeartbeatBlock;
