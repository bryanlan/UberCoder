import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TranscriptDirectoryWatcher, type TranscriptWatchEvent } from '../src/indexing/transcript-directory-watcher.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function setup(roots: (dir: string) => string[], depth = 4) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'transcript-watch-'));
  const events: Array<[TranscriptWatchEvent, string]> = [];
  const make = async () => {
    const watcher = new TranscriptDirectoryWatcher({
      roots: roots(dir),
      depth,
      skipDirectory: (directory) => path.basename(directory) === 'steps',
      includeFile: (file) => file.endsWith('.jsonl'),
      onEvent: (event, file) => events.push([event, path.relative(dir, file)]),
    });
    await watcher.start();
    cleanups.push(async () => {
      await watcher.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    return watcher;
  };
  return { dir, events, make };
}

async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for watch events');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('TranscriptDirectoryWatcher', () => {
  it('holds one watch per folder and none per file or skipped folder', async () => {
    const { dir, make } = await setup((d) => [path.join(d, 'sessions')]);
    fs.mkdirSync(path.join(dir, 'sessions', 'a', 'steps', '1'), { recursive: true });
    for (let i = 0; i < 20; i += 1) fs.writeFileSync(path.join(dir, 'sessions', 'a', `${i}.jsonl`), '');
    const watcher = await make();
    expect(watcher.watchCount).toBe(2);
  });

  it('reports added, changed and removed transcripts, including in folders created later', async () => {
    const { dir, events, make } = await setup((d) => [path.join(d, 'sessions')]);
    fs.mkdirSync(path.join(dir, 'sessions', 'old'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'sessions', 'old', 'chat.jsonl'), 'one\n');
    await make();
    fs.appendFileSync(path.join(dir, 'sessions', 'old', 'chat.jsonl'), 'two\n');
    fs.writeFileSync(path.join(dir, 'sessions', 'old', 'notes.txt'), 'ignored');
    await until(() => events.some(([event]) => event === 'change'));
    fs.mkdirSync(path.join(dir, 'sessions', '2026', '12'), { recursive: true });
    await new Promise((resolve) => setTimeout(resolve, 50));
    fs.writeFileSync(path.join(dir, 'sessions', '2026', '12', 'new.jsonl'), 'hi\n');
    await until(() => events.some(([event, file]) => event === 'add' && file.endsWith('new.jsonl')));
    fs.rmSync(path.join(dir, 'sessions', 'old', 'chat.jsonl'));
    await until(() => events.some(([event]) => event === 'unlink'));
    expect(events.some(([, file]) => file.endsWith('notes.txt'))).toBe(false);
    expect(events).toContainEqual(['change', path.join('sessions', 'old', 'chat.jsonl')]);
    expect(events).toContainEqual(['add', path.join('sessions', '2026', '12', 'new.jsonl')]);
    expect(events).toContainEqual(['unlink', path.join('sessions', 'old', 'chat.jsonl')]);
  });

  it('watches a file root through its folder so an atomic replace is a change', async () => {
    const { dir, events, make } = await setup((d) => [path.join(d, 'history.jsonl'), path.join(d, 'late')]);
    fs.writeFileSync(path.join(dir, 'history.jsonl'), 'a\n');
    const watcher = await make();
    expect(watcher.watchCount).toBe(1);
    fs.writeFileSync(path.join(dir, 'other.jsonl'), 'not a root\n');
    fs.writeFileSync(path.join(dir, 'history.tmp'), 'b\n');
    fs.renameSync(path.join(dir, 'history.tmp'), path.join(dir, 'history.jsonl'));
    await until(() => events.length > 0);
    expect(events).toContainEqual(['change', 'history.jsonl']);
    fs.mkdirSync(path.join(dir, 'late'));
    await until(() => watcher.watchCount === 2);
    fs.writeFileSync(path.join(dir, 'late', 'x.jsonl'), '');
    await until(() => events.some(([, file]) => file === path.join('late', 'x.jsonl')));
    expect(events.some(([, file]) => file === 'other.jsonl')).toBe(false);
  });
});
