import { describe, expect, it } from 'vitest';
import { parseProxyPath, assertPortAllowed } from '../src/proxy/localhost-proxy.js';
import type { ActiveProject } from '../src/projects/project-service.js';

const project: ActiveProject = {
  slug: 'demo',
  directoryName: 'demo',
  displayName: 'Demo',
  rootPath: '/srv/demo',
  path: '/srv/demo',
  matchPaths: ['/srv/demo'],
  allowedLocalhostPorts: [3000, 5173],
  tags: [],
  config: { active: true, explicit: false, displayName: 'Demo', allowedLocalhostPorts: [3000, 5173], tags: [], providers: {} },
};

describe('proxy allowlisting', () => {
  it('parses proxy URLs and enforces project port allowlists', () => {
    const parsed = parseProxyPath('/proxy/demo/5173/socket.io/?EIO=4');
    expect(parsed).toEqual({ projectSlug: 'demo', port: 5173, proxiedPath: '/socket.io/?EIO=4' });
    expect(parseProxyPath('/proxy/demo/3000')).toEqual({ projectSlug: 'demo', port: 3000, proxiedPath: '/' });
    expect(parseProxyPath('/proxy/demo/3000/')).toEqual({ projectSlug: 'demo', port: 3000, proxiedPath: '/' });
    expect(parseProxyPath('/proxy/demo/3000?a=1')).toEqual({ projectSlug: 'demo', port: 3000, proxiedPath: '/?a=1' });
    expect(() => assertPortAllowed(project.allowedLocalhostPorts, 5173)).not.toThrow();
    expect(() => assertPortAllowed(project.allowedLocalhostPorts, 9999)).toThrow(/allowlisted/);
  });

  it('rejects invalid ports, traversal/control slugs, malformed encoding, and protocol-relative paths', () => {
    for (const bad of [
      undefined,
      '',
      '/not-proxy/demo/3000',
      '/proxy//3000',
      '/proxy/demo/0',
      '/proxy/demo/03000',
      '/proxy/demo/65536',
      '/proxy/demo/99999',
      '/proxy/./3000',
      '/proxy/../3000',
      '/proxy/%2e%2e/3000',
      '/proxy/a%2Fb/3000',
      '/proxy/a%5Cb/3000',
      '/proxy/bad%00slug/3000',
      '/proxy/%ZZ/3000',
      '/proxy/demo/3000//evil.example/x',
    ]) {
      expect(parseProxyPath(bad), `expected undefined for ${String(bad)}`).toBeUndefined();
    }

    for (const badPort of [0, -1, 65536, 3000.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => assertPortAllowed([badPort, 3000], badPort)).toThrow(/allowlisted/);
    }
    expect(() => assertPortAllowed([], 3000)).toThrow(/allowlisted/);
  });
});
