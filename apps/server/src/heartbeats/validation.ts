import { z } from 'zod';

export const heartbeatInterval = z.number().int().min(60).max(604800);
export const heartbeatEnd = z.string().datetime({ offset: true });
const field = (max: number) => z.string().trim().min(1).max(max);
const id = z.string().uuid();
const cadence = { intervalSeconds: heartbeatInterval, endsAt: heartbeatEnd.optional(), endOnFinish: z.boolean().optional() };
const checker = {
  ...cadence, role: field(1000), prompt: field(12000), maxRounds: z.number().int().min(1).max(4).default(2),
  skipNoActivity: z.boolean().optional(),
};

export const agentHeartbeatAction = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('create'), targetAssignmentId: id.optional(), ...checker }).strict(),
  z.object({ operation: z.literal('list'), offset: z.number().int().min(0).optional() }).strict(),
  z.object({ operation: z.literal('stop'), id }).strict(),
]);
export type AgentHeartbeatAction = z.infer<typeof agentHeartbeatAction>;

export const ownerHeartbeatInput = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('checker'), voice: z.literal('owner').default('owner'), sessionId: id, ...checker }).strict(),
  z.object({ kind: z.literal('static'), voice: z.literal('owner').default('owner'), sessionId: id, ...cadence,
    endsAt: heartbeatEnd, prompt: z.string().min(8).max(12000).startsWith('Bryan: ') }).strict(),
]);
