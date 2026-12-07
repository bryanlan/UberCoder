import { z } from 'zod';
import { PROVIDERS } from '@agent-console/shared';

export const grantDefinitionSchema = z.object({
  grantee: z.object({ kind: z.enum(['session', 'assignment', 'project']), id: z.string().min(1).max(200) }),
  actions: z.array(z.enum(['launch_session', 'restart_session', 'close_session'])).min(1).default(['launch_session', 'restart_session', 'close_session']),
  scope: z.string().trim().min(1).max(20_000),
  projectSlugs: z.array(z.string().min(1)).default([]),
  limits: z.object({ maxConcurrentSessions: z.number().int().positive().nullable().default(null), models: z.array(z.string().min(1)).default([]) }).default({ maxConcurrentSessions: null, models: [] }),
  expiry: z.object({ kind: z.enum(['until_revoked', 'assignment_finished']).default('until_revoked'), assignmentId: z.string().uuid().optional() })
    .default({ kind: 'until_revoked' }),
}).strict();

export const grantAgentSchema = z.object({
  action: z.enum(['list', 'record', 'request', 'launch', 'restart', 'close', 'cancel', 'launch_status', 'correct_projects']),
  assignmentId: z.string().uuid(), token: z.string().min(32).max(256),
  consoleSessionId: z.string().uuid().optional(),
  projectSlugCorrections: z.record(z.string().min(1), z.string().min(1)).optional(),
  definition: grantDefinitionSchema.optional(), humanMessageId: z.string().min(1).optional(),
  reason: z.string().trim().min(1).max(2000).optional(), grantId: z.string().uuid().optional(),
  sessionId: z.string().uuid().optional(), targetAssignmentId: z.string().uuid().optional(), requestId: z.string().uuid().optional(),
  projectSlug: z.string().min(1).optional(), provider: z.enum(PROVIDERS).optional(),
  model: z.string().min(1).max(160).optional(), effort: z.string().min(1).max(40).optional(),
  // Launch flags were command-line arguments of the tmux transport, and the structured transport passes none. An empty list is
  // still accepted because existing callers send `flags: []`; any flag fails the request instead of being dropped in silence.
  flags: z.array(z.string()).max(0, { message: 'Launch flags are not supported: sessions run on the structured transport, which takes no command-line flags. Send no flags.' }).optional(),
  prompt: z.string().min(1).max(100_000).optional(), title: z.string().min(1).max(300).optional(),
  supervisorId: z.string().uuid().optional(),
}).strict();
