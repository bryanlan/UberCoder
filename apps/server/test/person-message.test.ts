import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { registerSessionRoutes } from '../src/routes/sessions.js';
import { heartbeatOwnerActivityKey } from '../src/heartbeats/input.js';
import { registerPersonMessageRoutes } from '../src/routes/person-message.js';
import { LiveOutputReader } from '../src/sessions/live-output/reader.js';
import { eventLogLines, settle, structuredSessionFixture } from './helpers/structured-session-fixture.js';
import { project, provider, providerSettings } from './helpers/session-fixtures.js';

describe('local person-message route', () => {
  it('requires an owner-only credential and loopback, validates prefix and delivers through the real structured input journal', async () => {
    const f = structuredSessionFixture();
    const app = fastify();
    try {
      const { session } = await f.bindNew();
      registerPersonMessageRoutes(app, f.root, f.manager,
        { getProjectBySlug: async () => project, getMergedProviderSettings: () => providerSettings } as never,
        { get: () => provider } as never, new LiveOutputReader(), f.db);
      await registerSessionRoutes(app, { ensureAuthenticated: async () => undefined } as never, f.db, {} as never, f.manager);
      const url = `/api/local/person-message/${session.id}/input`;
      const key = path.join(f.root, 'person-message.key');
      const token = randomBytes(32).toString('hex');
      const headers = { authorization: `Bearer ${token}` };
      expect((await app.inject({ method: 'POST', url, payload: { text: 'Bryan: test' } })).statusCode).toBe(401);
      fs.writeFileSync(key, token, { mode: 0o600 });
      expect((await app.inject({ method: 'POST', url, headers, remoteAddress: '192.0.2.1', payload: { text: 'Bryan: test' } })).statusCode).toBe(401);
      fs.chmodSync(key, 0o644);
      expect((await app.inject({ method: 'POST', url, headers, payload: { text: 'Bryan: test' } })).statusCode).toBe(401);
      fs.chmodSync(key, 0o600);
      expect((await app.inject({ method: 'POST', url, headers, payload: { text: 'test' } })).statusCode).toBe(400);
      expect((await app.inject({ method: 'POST', url, headers, payload: { text: 'Bryan: how is progress?' } })).statusCode).toBe(200);
      expect(f.calls(session.conversationRef, 'sendTurn')[0]?.args[0]).toMatchObject({ text: 'Bryan: how is progress?' });
      const read = await app.inject({ url: `/api/local/person-message/${session.id}/messages`, headers });
      expect(read.statusCode).toBe(200);
      expect(read.json().messages.some((m: { text: string }) => m.text === 'Bryan: how is progress?')).toBe(true);
      expect(f.db.meta.get(heartbeatOwnerActivityKey(session.id))).toBeFalsy();

      // The browser's ordinary input endpoint and the local route use the same
      // provider input, typed-input journal, event line and display metadata.
      f.thread(session.conversationRef).completeTurn();
      await settle();
      const ui = await app.inject({ method: 'POST', url: `/api/sessions/${session.id}/input`,
        payload: { text: 'Bryan: how is progress?' } });
      expect(ui.statusCode).toBe(200);
      expect(f.db.meta.get(heartbeatOwnerActivityKey(session.id))).toBeTruthy();
      const calls = f.calls(session.conversationRef, 'sendTurn').map(call => call.args[0] as Record<string, unknown>);
      const stable = ({ clientMessageId, ...input }: Record<string, unknown>) => input;
      expect(stable(calls[0]!)).toEqual(stable(calls[1]!));
      const events = eventLogLines(f.row(session.id)).filter(line => line.type === 'user-input');
      const eventShape = (event: { type: string; text: string }) => ({ ...event, timestamp: 'same format' });
      expect(events).toHaveLength(2);
      expect(eventShape(events[0]!)).toEqual(eventShape(events[1]!));
      const messages = (await app.inject({ url: `/api/local/person-message/${session.id}/messages`, headers })).json().messages;
      expect(messages).toHaveLength(2);
      expect(messages.map(({ id, timestamp, ...record }: Record<string, unknown>) => record)).toEqual([
        { role: 'user', text: 'Bryan: how is progress?' }, { role: 'user', text: 'Bryan: how is progress?' },
      ]);
    } finally { await app.close(); await f.cleanup(); }
  });
});
