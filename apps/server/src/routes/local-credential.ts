import fs from 'node:fs';
import path from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import type { FastifyRequest } from 'fastify';

export function isLoopback(request: FastifyRequest): boolean {
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.ip);
}

export function localCredential(runtimeDir: string, request: FastifyRequest): boolean {
  if (!isLoopback(request)) return false;
  const header = request.headers.authorization;
  if (!header?.startsWith('Bearer ')) return false;
  let fd: number | undefined;
  try {
    fd = fs.openSync(path.join(runtimeDir, 'person-message.key'), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 512 || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) return false;
    const expected = Buffer.from(fs.readFileSync(fd, 'utf8').trim()), actual = Buffer.from(header.slice(7));
    return expected.length >= 32 && expected.length === actual.length && timingSafeEqual(expected, actual);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
