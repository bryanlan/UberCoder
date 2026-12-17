import { createHash } from 'node:crypto';
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import type { FastifyReply, FastifyRequest } from 'fastify';

const gzipAsync = promisify(gzip);

export const JSON_GZIP_THRESHOLD_BYTES = 1_024;
export const JSON_GZIP_LEVEL = 4;

export interface CachedJsonRepresentation {
  readonly etag: string;
  readonly identity: Buffer;
  gzipPromise?: Promise<Buffer>;
}

function headerToString(header: string | string[] | undefined): string {
  if (Array.isArray(header)) return header.join(', ');
  return typeof header === 'string' ? header : '';
}

function parseQValue(params: string[]): number {
  for (const param of params) {
    const trimmed = param.trim();
    if (!/^q\s*=/i.test(trimmed)) continue;
    const raw = trimmed.slice(trimmed.indexOf('=') + 1).trim();
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) return 0;
    return parsed;
  }
  return 1;
}

/** Negotiates gzip vs identity according to Accept-Encoding quality values, exclusions (q=0) and wildcard (*). */
export function negotiateJsonEncoding(acceptEncodingHeader: string | string[] | undefined): {
  useGzip: boolean;
  allowIdentity: boolean;
} {
  const raw = headerToString(acceptEncodingHeader).trim();
  if (!raw) return { useGzip: false, allowIdentity: true };

  let gzipQ: number | undefined;
  let identityQ: number | undefined;
  let wildcardQ: number | undefined;

  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const [encodingRaw, ...params] = trimmed.split(';');
    const encoding = (encodingRaw ?? '').trim().toLowerCase();
    if (!encoding) continue;
    const q = parseQValue(params);
    if (encoding === 'gzip' || encoding === 'x-gzip') {
      gzipQ = gzipQ === undefined ? q : Math.max(gzipQ, q);
    } else if (encoding === 'identity') {
      identityQ = identityQ === undefined ? q : Math.max(identityQ, q);
    } else if (encoding === '*') {
      wildcardQ = wildcardQ === undefined ? q : Math.max(wildcardQ, q);
    }
  }

  const effectiveGzipQ = gzipQ ?? (wildcardQ !== undefined ? wildcardQ : 0);
  const effectiveIdentityQ = identityQ ?? (wildcardQ !== undefined ? wildcardQ : 1);
  return {
    useGzip: effectiveGzipQ > 0 && effectiveGzipQ >= effectiveIdentityQ,
    allowIdentity: effectiveIdentityQ > 0,
  };
}

function normalizeWeakEtag(tag: string): string {
  const trimmed = tag.trim();
  return trimmed.startsWith('W/') ? trimmed.slice(2).trim() : trimmed;
}

/** RFC 9110 weak comparison for If-None-Match, supporting comma-separated validator lists and `*`. */
export function matchesIfNoneMatch(ifNoneMatchHeader: string | string[] | undefined, etag: string): boolean {
  const raw = headerToString(ifNoneMatchHeader).trim();
  if (!raw) return false;
  if (raw === '*') return true;
  const target = normalizeWeakEtag(etag);
  // ETags are quoted strings, so split on commas outside quotes.
  const tags: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === '"' && raw[i - 1] !== '\\') {
      inQuotes = !inQuotes;
      current += ch;
    } else if (ch === ',' && !inQuotes) {
      if (current.trim()) tags.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) tags.push(current.trim());
  return tags.some((candidate) => candidate === '*' || normalizeWeakEtag(candidate) === target);
}

export function appendVaryHeader(reply: FastifyReply, field: string): void {
  const existing = reply.getHeader('vary');
  const existingRaw = Array.isArray(existing) ? existing.join(', ') : typeof existing === 'string' ? existing : '';
  const values = existingRaw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  if (values.includes('*')) return;
  if (!values.some((item) => item.toLowerCase() === field.toLowerCase())) {
    values.push(field);
  }
  reply.header('Vary', values.join(', '));
}

export function createCachedJsonRepresentation(value: unknown, etagPrefix = 'json'): CachedJsonRepresentation {
  const identity = Buffer.from(JSON.stringify(value), 'utf8');
  const digest = createHash('sha256').update(identity).digest('base64url').slice(0, 22);
  return {
    etag: `W/"${etagPrefix}-${digest}"`,
    identity,
  };
}

function getOrCompressGzip(cached: CachedJsonRepresentation): Promise<Buffer> {
  if (!cached.gzipPromise) {
    cached.gzipPromise = gzipAsync(cached.identity, { level: JSON_GZIP_LEVEL }).catch((error) => {
      cached.gzipPromise = undefined;
      throw error;
    });
  }
  return cached.gzipPromise;
}

export async function sendCachedJsonResponse(
  request: FastifyRequest,
  reply: FastifyReply,
  cached: CachedJsonRepresentation,
  options: {
    allowNotModified?: boolean;
    cacheControl?: string;
    statusCode?: number;
  } = {},
): Promise<FastifyReply> {
  appendVaryHeader(reply, 'Accept-Encoding');
  reply.header('ETag', cached.etag);
  if (options.cacheControl !== undefined) {
    reply.header('Cache-Control', options.cacheControl);
  }

  if (options.allowNotModified !== false && matchesIfNoneMatch(request.headers['if-none-match'], cached.etag)) {
    return reply.code(304).send();
  }

  const statusCode = options.statusCode ?? 200;
  reply.type('application/json; charset=utf-8');

  const { useGzip, allowIdentity } = negotiateJsonEncoding(request.headers['accept-encoding']);
  if (useGzip && cached.identity.byteLength >= JSON_GZIP_THRESHOLD_BYTES) {
    try {
      const compressed = await getOrCompressGzip(cached);
      reply.header('Content-Encoding', 'gzip');
      return reply.code(statusCode).send(compressed);
    } catch (error) {
      request.log.warn({ err: error }, 'Failed to gzip JSON response; falling back to identity.');
      if (!allowIdentity) {
        return reply.code(500).send({ error: 'Unable to encode response.' });
      }
    }
  }

  return reply.code(statusCode).send(cached.identity);
}

export async function sendJsonResponse(
  request: FastifyRequest,
  reply: FastifyReply,
  value: unknown,
  options: {
    cacheControl?: string;
    statusCode?: number;
  } = {},
): Promise<FastifyReply> {
  appendVaryHeader(reply, 'Accept-Encoding');
  if (options.cacheControl !== undefined) {
    reply.header('Cache-Control', options.cacheControl);
  }

  const statusCode = options.statusCode ?? 200;
  const identity = Buffer.from(JSON.stringify(value), 'utf8');
  reply.type('application/json; charset=utf-8');

  const { useGzip, allowIdentity } = negotiateJsonEncoding(request.headers['accept-encoding']);
  if (useGzip && identity.byteLength >= JSON_GZIP_THRESHOLD_BYTES) {
    try {
      const compressed = await gzipAsync(identity, { level: JSON_GZIP_LEVEL });
      reply.header('Content-Encoding', 'gzip');
      return reply.code(statusCode).send(compressed);
    } catch (error) {
      request.log.warn({ err: error }, 'Failed to gzip JSON response; falling back to identity.');
      if (!allowIdentity) {
        return reply.code(500).send({ error: 'Unable to encode response.' });
      }
    }
  }

  return reply.code(statusCode).send(identity);
}
