import Database from 'better-sqlite3';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrateDatabase } from '../src/db/schema.js';
import { runSweep, summarize, type SweepReport, type WorktreeResult } from '../../../scripts/worktree-sweep.mjs';

const HOUR = 3_600_000;
const NOW = Date.now() + 48 * HOUR;
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: gitEnv });

let root: string;
let repo: string;
let origin: string;
let db: Database.Database;
const wt = (name: string) => path.join(root, 'repo-wt', name);
const write = (file: string, text = 'x') => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };

function lane(name: string, status: string, options: { commit?: boolean; binding?: boolean; branch?: string } = {}) {
  const branch = options.branch ?? name;
  git(repo, 'worktree', 'add', '-q', wt(name), '-b', branch, 'main');
  if (options.commit !== false) { write(path.join(wt(name), `${name}.txt`)); git(wt(name), 'add', '.'); git(wt(name), 'commit', '-qm', name); }
  claim(name, `a-${name}`, status, options.binding);
}

function claim(name: string, assignment: string, status: string, binding = true) {
  db.prepare('insert or ignore into coordination_assignments values(?,?,?,?,?,?,?,?,?,?)')
    .run(assignment, 'codex', `native-${assignment}`, 'hash', `Lane ${name}`, status, 0, '', 'start', 'seen');
  db.prepare('insert into coordination_scopes values(?,?,?,?)').run(assignment, wt(name), path.join(repo, '.git'), 'work');
  if (binding) {
    db.prepare(`insert into bound_sessions (id, provider, project_slug, conversation_ref, resume_conversation_ref, tmux_session_name, status, should_restore, started_at, updated_at)
      values (?, 'codex', 'repo', ?, ?, ?, 'bound', 1, 'start', 'now')`).run(`b-${assignment}`, `ref-${assignment}`, `native-${assignment}`, `tmux-${assignment}`);
  }
}

const sweep = (apply: boolean): SweepReport => runSweep({ configPath: path.join(root, 'config.json'), reportDir: path.join(root, 'reports'), apply, now: NOW });
const byName = (report: SweepReport) => new Map(report.worktrees.map((item: WorktreeResult) => [path.basename(item.path), item]));
const remoteRefs = () => git(origin, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/').split('\n').filter(Boolean);

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-retire-')));
  repo = path.join(root, 'repo');
  origin = path.join(root, 'origin.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  write(path.join(repo, '.gitignore'), 'target/\n.env\n');
  write(path.join(repo, 'a.txt'), 'a');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-q', 'origin', 'main');
  // Origin refuses any branch whose name starts with fail-, to exercise a failed push.
  write(path.join(origin, 'hooks', 'pre-receive'), '#!/bin/sh\nwhile read old new ref; do case "$ref" in refs/heads/fail-*|refs/heads/snapshot/fail-*) echo refused >&2; exit 1;; esac; done\n');
  fs.chmodSync(path.join(origin, 'hooks', 'pre-receive'), 0o755);

  // Fixture database: no per-insert fsync (dozens of inserts); on a busy disk each one made setup slower than the 10 s hook timeout.
  db = new Database(path.join(root, 'console.sqlite'));
  db.pragma('synchronous = OFF');
  db.pragma('journal_mode = MEMORY');
  migrateDatabase(db);
  write(path.join(root, 'config.json'), JSON.stringify({
    databasePath: path.join(root, 'console.sqlite'), projects: { repo: { path: repo } }, coordination: { pilotPaths: [] },
  }));

  // A finished lane whose session Console could still restore, with commits origin does not have.
  lane('finished-unmerged', 'finished');
  // A finished lane with uncommitted and untracked work.
  lane('finished-dirty', 'finished');
  write(path.join(wt('finished-dirty'), 'notes.md'), 'unsaved draft');
  write(path.join(wt('finished-dirty'), 'finished-dirty.txt'), 'edited');
  // A finished lane whose launch Console still holds as pending counts as finished too.
  lane('finished-pending', 'finished', { binding: false });
  db.prepare(`insert into bound_sessions (id, provider, project_slug, conversation_ref, resume_conversation_ref, tmux_session_name, status, should_restore, started_at, updated_at)
    values ('b-pending', 'codex', 'repo', 'pending:b-pending', null, 'tmux-pending', 'starting', 1, 'start', 'now')`).run();
  db.prepare('insert into meta values(?,?)').run('console-session:a-finished-pending', 'b-pending');
  // Its work is already in main.
  lane('finished-merged', 'finished', { commit: false });
  // Held by a live lane, and by a finished lane plus a disconnected one.
  lane('active-lane', 'active');
  lane('shared', 'finished');
  claim('shared', 'a-shared-other', 'disconnected');
  // The push is refused for these two.
  lane('fail-push', 'finished');
  lane('fail-dirty', 'finished', { branch: 'fail-dirty' });
  write(path.join(wt('fail-dirty'), 'draft.md'), 'unsaved');
  // A finished lane that tries to publish a secret, and one in a business-plan worktree.
  lane('leaks', 'finished');
  write(path.join(wt('leaks'), 'api-token.txt'), 'abc');
  lane('business-plan-update', 'finished');
  // A disconnected lane with no restorable session still counts as a claimant: its dirty worktree stays.
  lane('disconnected-dirty', 'disconnected', { binding: false });
  write(path.join(wt('disconnected-dirty'), 'wip.md'), 'wip');
  // Its tip is merged and pushed, but the uncommitted draft still needs a snapshot and a decision.
  lane('merged-dirty', 'finished', { commit: false });
  write(path.join(wt('merged-dirty'), 'draft.md'), 'draft');
  // Env files, and business-plan paths, are never published.
  lane('leaks-env', 'finished');
  write(path.join(wt('leaks-env'), '.env.local'), 'KEY=1');
  lane('plan-file', 'finished', { commit: false });
  write(path.join(wt('plan-file'), 'bizplan_research', 'notes.md'), 'v1');
  git(wt('plan-file'), 'add', '.'); git(wt('plan-file'), 'commit', '-qm', 'plan notes');
  write(path.join(wt('plan-file'), 'bizplan_research', 'notes.md'), 'v2');
  db.close();
});

afterAll(() => { if (root) fs.rmSync(root, { recursive: true, force: true }); });

let applied: Map<string, WorktreeResult>;

describe('retiring worktrees held only by finished assignments', () => {
  it('plans retirement without changing anything on a dry run', () => {
    const report = sweep(false);
    const states = Object.fromEntries([...byName(report)].map(([name, item]) => [name, `${item.state}/${item.action}`]));
    expect(states).toEqual({
      'finished-unmerged': 'retire/retire', 'finished-pending': 'retire/retire', 'finished-dirty': 'retire/retire', 'finished-merged': 'removable/remove',
      'active-lane': 'in-use/none', shared: 'resumable/none', 'fail-push': 'retire/retire', 'fail-dirty': 'retire/retire',
      leaks: 'retire/retire', 'business-plan-update': 'resumable/none',
      'disconnected-dirty': 'dirty/none', 'merged-dirty': 'retire/retire', 'leaks-env': 'retire/retire', 'plan-file': 'retire/retire',
    });
    for (const name of Object.keys(states)) expect(fs.existsSync(wt(name)), name).toBe(true);
    expect(remoteRefs()).toEqual(['main']);
  });

  it('pushes, verifies and removes finished worktrees; keeps every other one', () => {
    const report = sweep(true);
    const items = byName(report);
    applied = items;

    // Unmerged commits: pushed under the branch's own name, directory and local branch gone.
    const unmerged = items.get('finished-unmerged')!;
    expect(unmerged.outcome).toBe('retired');
    expect(fs.existsSync(wt('finished-unmerged'))).toBe(false);
    expect(remoteRefs()).toContain('finished-unmerged');
    expect(git(origin, 'rev-parse', 'finished-unmerged').trim()).toBe(unmerged.retired!.sha);
    expect(git(repo, 'branch', '--list', 'finished-unmerged').trim()).toBe('');
    expect(unmerged.retired!.merged).toBe(false);

    expect(items.get('finished-pending')?.outcome).toBe('retired');
    expect(fs.existsSync(wt('finished-pending'))).toBe(false);

    // Dirty: a snapshot branch holds the uncommitted and untracked files; nothing is left behind.
    const dirty = items.get('finished-dirty')!;
    expect(dirty.outcome).toBe('retired');
    expect(fs.existsSync(wt('finished-dirty'))).toBe(false);
    const snapshot = remoteRefs().find((ref) => ref.startsWith('snapshot/finished-dirty-'))!;
    expect(snapshot).toMatch(/^snapshot\/finished-dirty-\d{8}$/);
    expect(git(origin, 'show', `${snapshot}:notes.md`)).toBe('unsaved draft');
    expect(git(origin, 'show', `${snapshot}:finished-dirty.txt`)).toBe('edited');
    expect(git(origin, 'rev-parse', `${snapshot}^`).trim()).toBe(dirty.retired!.sha);
    expect(git(repo, 'branch', '--list', 'finished-dirty', 'snapshot-retire-*').trim()).toBe('');
    expect(dirty.recovery).toContain('fetch origin');

    // Merged: the ordinary removal keeps its branch.
    expect(items.get('finished-merged')?.outcome).toBe('removed');
    expect(fs.existsSync(wt('finished-merged'))).toBe(false);

    // Live, shared and hand-managed worktrees stay.
    // Merged branch plus uncommitted draft: the snapshot is pushed, the merged branch name is not.
    const mergedDirty = items.get('merged-dirty')!;
    expect(mergedDirty.outcome).toBe('retired');
    expect(fs.existsSync(wt('merged-dirty'))).toBe(false);
    expect(remoteRefs()).not.toContain('merged-dirty');
    expect(git(origin, 'show', `${remoteRefs().find((ref) => ref.startsWith('snapshot/merged-dirty-'))}:draft.md`)).toBe('draft');

    for (const name of ['active-lane', 'shared', 'business-plan-update', 'disconnected-dirty']) {
      expect(fs.existsSync(wt(name)), name).toBe(true);
      expect(items.get(name)?.outcome, name).toBeUndefined();
    }
    expect(remoteRefs()).not.toContain('active-lane');
    expect(remoteRefs()).not.toContain('business-plan-update');

    // The report lists what still needs a merge-or-drop decision.
    expect(report.retiredUnmerged.map((item) => item.branch).sort()).toEqual(['finished-dirty', 'finished-pending', 'finished-unmerged', 'merged-dirty']);
    const text = summarize(report);
    expect(text).toContain('UNMERGED');
    expect(text).toContain('finished-unmerged');
    expect(fs.readFileSync(path.join(root, 'reports', 'retired-unmerged.jsonl'), 'utf8')).toContain('"branch":"finished-unmerged"');
  });

  it('keeps a worktree, as it was, when the push is refused', () => {
    // Origin rejects fail-* branches and snapshot/fail-* names, so both lanes fail on their first push.
    expect(applied.get('fail-push')?.outcome).toMatch(/^failed:/);
    expect(fs.existsSync(wt('fail-push'))).toBe(true);
    expect(git(wt('fail-push'), 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('fail-push');
    expect(applied.get('fail-dirty')?.outcome).toMatch(/^failed:/);
    expect(fs.existsSync(wt('fail-dirty'))).toBe(true);
    expect(git(wt('fail-dirty'), 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('fail-dirty');
    expect(fs.readFileSync(path.join(wt('fail-dirty'), 'draft.md'), 'utf8')).toBe('unsaved');
    expect(git(wt('fail-dirty'), 'status', '--porcelain').trim()).toContain('draft.md');
    expect(git(repo, 'branch', '--list', 'snapshot-retire-*').trim()).toBe('');
    expect(remoteRefs().filter((ref) => ref.includes('fail-'))).toEqual([]);
    // The next run plans the same retirement again.
    expect(byName(sweep(false)).get('fail-dirty')?.action).toBe('retire');
  });

  it('refuses to publish an untracked file that looks like a secret', () => {
    const leak = applied.get('leaks')!;
    expect(leak.outcome).toMatch(/^refused: .*api-token\.txt/);
    expect(fs.existsSync(path.join(wt('leaks'), 'api-token.txt'))).toBe(true);
    expect(remoteRefs()).not.toContain('leaks');
    expect(applied.get('leaks-env')?.outcome).toMatch(/^refused: .*\.env\.local/);
    expect(applied.get('plan-file')?.outcome).toMatch(/^refused: .*business plan/);
    expect(fs.existsSync(wt('plan-file'))).toBe(true);
    expect(remoteRefs().filter((ref) => ref.includes('plan-file') || ref.includes('leaks'))).toEqual([]);
  });
});
