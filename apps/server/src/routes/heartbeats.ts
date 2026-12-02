import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { OperatorHeartbeat } from '@agent-console/shared';
import type { AppDatabase } from '../db/database.js';
import type { SessionManager } from '../sessions/session-manager.js';
import type { AuthService } from '../security/auth-service.js';
import type { HeartbeatCheckers } from '../heartbeats/checker.js';
import { heartbeatView, scheduleEndError, type Heartbeat } from '../heartbeats/store.js';
import { ownerHeartbeatInput } from '../heartbeats/validation.js';
import { isLoopback, localCredential } from './local-credential.js';

const ids = z.object({ id: z.string().uuid() });
const number = z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const page = z.object({ sessionId: z.string().uuid().optional(), offset: number.default(0),
  status: z.enum(['all', 'live']).default('all') }).strict();
const eventsPage = z.object({ after: number.optional(), before: number.optional() }).strict()
  .refine(query => query.after === undefined || query.before === undefined);
const silent = { logLevel: 'silent', bodyLimit: 48 * 1024 } as const;

export function registerHeartbeatRoutes(app: FastifyInstance, runtimeDir: string, sessions: SessionManager,
  auth: AuthService, checkers: HeartbeatCheckers, db: AppDatabase): void {
  const store = sessions.heartbeats;
  // Operator views name the target conversation; agent views never carry it.
  const operatorView = (row: Heartbeat): OperatorHeartbeat => {
    const session = sessions.getSessionById(row.sessionId);
    if (!session) return { ...heartbeatView(row), target: null };
    const { projectSlug, provider, conversationRef } = session;
    const conversation = conversationRef.startsWith('pending:') ? db.pendingConversations.get(conversationRef)
      : db.conversationIndex.get(projectSlug, provider, conversationRef);
    const title = db.titleOverrides.get(projectSlug, provider, conversationRef)?.title ?? conversation?.title ?? session.title ?? null;
    return { ...heartbeatView(row), target: { title, projectSlug, provider, conversationRef } };
  };
  const list = (input: z.infer<typeof page>) => {
    const rows = store.listOperator(input.sessionId, input.offset, input.status === 'live');
    return { heartbeats: rows.slice(0, 50).map(operatorView), nextOffset: rows.length > 50 ? input.offset + 50 : null };
  };
  const events = (id: string, query: z.infer<typeof eventsPage>) =>
    query.before === undefined ? store.events(id, query.after ?? 0) : store.eventsBefore(id, query.before);
  const idFrom = (request: FastifyRequest) => {
    const params = ids.safeParse(request.params);
    return params.success ? params.data.id : undefined;
  };

  app.get('/api/local/heartbeats', silent, (request, reply) => {
    if (!localCredential(runtimeDir, request)) return reply.code(401).send({ error: 'Local credential required.' });
    reply.header('Cache-Control', 'no-store');
    const input = page.safeParse(request.query);
    return input.success ? list(input.data) : reply.code(400).send({ error: 'Invalid heartbeat query.' });
  });

  app.post('/api/local/heartbeats', silent, (request, reply) => {
    if (!localCredential(runtimeDir, request)) return reply.code(401).send({ error: 'Local credential required.' });
    const input = ownerHeartbeatInput.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid heartbeat.' });
    const session = sessions.getSessionById(input.data.sessionId);
    if (!session || session.status !== 'bound' || !session.shouldRestore || session.conversationRef.startsWith('pending:')) {
      return reply.code(404).send({ error: 'Restorable session not found.' });
    }
    const assignmentId = sessions.heartbeatAssignmentId(session);
    const endsAt = input.data.endsAt ? Date.parse(input.data.endsAt) : null;
    const endError = scheduleEndError(endsAt, input.data.intervalSeconds, Date.now());
    if (endError) return reply.code(400).send({ error: endError });
    const row = store.create({ ...input.data, creator: 'operator', assignmentId, endsAt });
    return reply.code(201).send({ heartbeat: heartbeatView(row) });
  });

  app.delete('/api/local/heartbeats/:id', silent, (request, reply) => {
    if (!localCredential(runtimeDir, request)) return reply.code(401).send({ error: 'Local credential required.' });
    const id = idFrom(request);
    if (!id || !store.get(id)) return reply.code(404).send({ error: 'Heartbeat not found.' });
    return { stopped: store.end(id, 'operator', 'stopped') };
  });

  app.get('/api/local/heartbeats/:id/events', silent, (request, reply) => {
    if (!localCredential(runtimeDir, request)) return reply.code(401).send({ error: 'Local credential required.' });
    reply.header('Cache-Control', 'no-store');
    const id = idFrom(request), query = eventsPage.safeParse(request.query);
    if (!id || !store.get(id)) return reply.code(404).send({ error: 'Heartbeat not found.' });
    return query.success ? events(id, query.data) : reply.code(400).send({ error: 'Invalid event query.' });
  });

  app.get('/api/heartbeats', silent, async (request, reply) => {
    await auth.ensureAuthenticated(request, reply);
    reply.header('Cache-Control', 'no-store');
    const input = page.safeParse(request.query);
    return input.success ? list(input.data) : reply.code(400).send({ error: 'Invalid heartbeat query.' });
  });

  app.get('/api/heartbeats/:id', silent, async (request, reply) => {
    await auth.ensureAuthenticated(request, reply);
    reply.header('Cache-Control', 'no-store');
    const id = idFrom(request), row = id ? store.get(id) : undefined;
    return row ? { heartbeat: operatorView(row) } : reply.code(404).send({ error: 'Heartbeat not found.' });
  });

  app.get('/api/heartbeats/:id/events', silent, async (request, reply) => {
    await auth.ensureAuthenticated(request, reply);
    reply.header('Cache-Control', 'no-store');
    const id = idFrom(request), query = eventsPage.safeParse(request.query);
    if (!id || !store.get(id)) return reply.code(404).send({ error: 'Heartbeat not found.' });
    return query.success ? events(id, query.data) : reply.code(400).send({ error: 'Invalid event query.' });
  });

  app.delete('/api/heartbeats/:id', silent, async (request, reply) => {
    try {
      await auth.ensureAuthenticated(request, reply);
    } catch { return; }
    const id = idFrom(request);
    if (!id || !store.get(id)) return reply.code(404).send({ error: 'Heartbeat not found.' });
    return { stopped: store.end(id, 'operator', 'stopped') };
  });

  app.post('/api/local/heartbeat-runs/:id/input', silent, async (request, reply) => {
    const id = idFrom(request);
    if (!id || !isLoopback(request) || !checkers.authorize(id, request.headers.authorization)) {
      return reply.code(401).send({ error: 'Run credential required.' });
    }
    const body = z.object({ text: z.string().trim().min(1).max(12000) }).strict().safeParse(request.body);
    return body.success ? checkers.send(id, body.data.text) : reply.code(400).send({ error: 'Invalid message.' });
  });

  app.get('/api/local/heartbeat-runs/:id/reply', silent, (request, reply) => {
    const id = idFrom(request);
    if (!id || !isLoopback(request) || !checkers.authorize(id, request.headers.authorization)) {
      return reply.code(401).send({ error: 'Run credential required.' });
    }
    reply.header('Cache-Control', 'no-store');
    return checkers.reply(id);
  });
}
