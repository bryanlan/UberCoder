#!/usr/bin/env node
// Inventory and guarded cleanup of agent-created Git worktrees. Contract: docs/worktree-lifecycle.md.
// Reads Console state read-only. It retires a worktree held only by finished assignments by saving
// its uncommitted work and unpushed commits to origin first; it never deletes unknown local files,
// unpushed work or a branch whose commits no kept ref holds.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

// Console schema versions whose assignment, scope and binding semantics this script was reviewed against.
export const SUPPORTED_SCHEMA_VERSIONS = [17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29];
export const DEFAULT_COOLDOWN_HOURS = 24;
const CACHEDIR_SIGNATURE = 'Signature: 8a477f597d28d172789f06886806bc55';
const DISPOSABLE_DIR_NAMES = new Set(['__pycache__']);
const PROTECTED_DIR_NAMES = new Set(['.venv', 'venv', 'var', 'dist', 'build']);
const OPERATION_MARKERS = ['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'sequencer'];
// Entries Git keeps in every linked worktree's private directory. Anything else is unexplained state.
const ORDINARY_GITDIR_ENTRIES = new Set(['HEAD', 'ORIG_HEAD', 'logs', 'index', 'gitdir', 'commondir', 'COMMIT_EDITMSG', 'FETCH_HEAD', 'AUTO_MERGE', 'locked']);
// Session daemons that mark themselves non-dumpable, so /proc hides their cwd and files. They never
// work inside source trees. Any other uninspectable process of this user makes the run inventory-only.
const OPAQUE_DAEMONS = new Set(['systemd', '(sd-pam)', 'gpg-agent', 'ssh-agent', 'gvfsd-admin', 'gnome-keyring-d']);
const QUARANTINE = /^\.retiring-(.+)-(\d+)-(\d+)$/;
const REPORTS_KEPT = 72;
const HOUR = 3_600_000;
// How far below a scratch root (such as /tmp) to look for build caches, and how long Docker build
// cache may sit unused before it goes.
const SCRATCH_DEPTH = 4;
const BUILD_CACHE_HOURS = 168;
const DAY = 24 * HOUR;
// Branches that preserve uncommitted work from a retired worktree. They expire once the work they
// were saved on top of reaches the default branch, or after SNAPSHOT_EXPIRY_DAYS.
// Repositories and paths that Bryan manages by hand. The sweep keeps its pre-retirement behaviour
// there: it never snapshots or pushes, and a finished assignment's resumable session still holds the worktree.
const RETIRE_EXCLUDED_REPOS = new Set(['waltium-planner', 'waltium-calc-engine', 'youtube-topic-maker', 'waltiumweb', 'workflow_optimizer']);
const RETIRE_EXCLUDED_PATHS = /business[-_ ]?plan|bizplan/i;
// A retirement pushes uncommitted files to origin, so it refuses secrets, client-looking data and large drops.
const RETIRE_SECRET_NAME = /(^|\/)(\.env(\.[^/]*)?|\.netrc|id_(rsa|ed25519|ecdsa)|[^/]*\.(pem|key|p12|pfx|kdbx))$|credential|secret|password|token/i;
const RETIRE_DATA_NAME = /\.(csv|xlsx?|ods|sqlite3?|db|pdf|docx?|zip|tar|tgz)$|(^|\/)\.scratch|ledger|bank|statement|client/i;
const RETIRE_MAX_BYTES = 25 * 1024 * 1024;
const NETWORK_TIMEOUT_MS = 120_000;
const SNAPSHOT_PREFIXES = ['snapshot/', 'worktree-snapshot/'];
export const SNAPSHOT_EXPIRY_DAYS = 30;

const expandHome = (value) => value.replace(/^~(?=\/|$)/, os.homedir());

function realpathOrSelf(value) {
  try { return fs.realpathSync(value); } catch { return path.resolve(value); }
}

function git(cwd, args, options = {}) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' }, ...options,
  });
}

function mtimeMs(target) {
  try { return fs.lstatSync(target).mtimeMs; } catch { return 0; }
}

const isWithin = (target, root) => target === root || target.startsWith(`${root}/`);

// A safety check declined to delete something. Reported as `refused`, not as a failed run.
class Refusal extends Error {}
// A final check found recent use; the next run looks again. Reported as `skipped`.
class Skip extends Error {}

const outcomeOf = (error) => `${error instanceof Refusal ? 'refused' : error instanceof Skip ? 'skipped' : 'failed'}: ${String(error.stderr || error.message).trim().split('\n')[0]}`;

export function processStart(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? '';
  } catch { return ''; }
}

export function loadConsoleConfig(configPath) {
  const file = expandHome(configPath ?? process.env.AGENT_CONSOLE_CONFIG ?? '~/.config/agent-console/config.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  const projectPaths = Object.values(config.projects ?? {}).map((project) => project?.path).filter(Boolean);
  const repoPaths = [...new Set([...projectPaths, ...(config.coordination?.pilotPaths ?? [])].map(expandHome))];
  return {
    databasePath: expandHome(config.databasePath ?? '~/.local/share/agent-console/agent-console.sqlite'),
    repoPaths, projectPaths: projectPaths.map((value) => realpathOrSelf(expandHome(value))),
  };
}

function parseWorktreeList(text) {
  const entries = [];
  let current;
  for (const line of text.split('\n')) {
    if (line.startsWith('worktree ')) { current = { path: line.slice(9) }; entries.push(current); continue; }
    if (!current || !line) continue;
    const [key, ...rest] = line.split(' ');
    const value = rest.join(' ');
    if (key === 'HEAD') current.head = value;
    else if (key === 'branch') current.branch = value;
    else if (key === 'detached') current.detached = true;
    else if (key === 'bare') current.bare = true;
    else if (key === 'locked') current.locked = value || true;
    else if (key === 'prunable') current.prunable = value || true;
  }
  return entries;
}

export function discoverRepositories(repoPaths) {
  const repositories = new Map();
  for (const candidate of repoPaths) {
    if (!fs.existsSync(candidate)) continue;
    let commonDir;
    try { commonDir = git(candidate, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim(); } catch { continue; }
    if (repositories.has(commonDir)) continue;
    const entries = parseWorktreeList(git(candidate, ['worktree', 'list', '--porcelain']));
    const [main, ...linked] = entries;
    if (!main || main.bare) continue;
    repositories.set(commonDir, { main: main.path, linked: linked.map((entry) => ({ ...entry, path: realpathOrSelf(entry.path) })) });
  }
  return [...repositories.values()];
}

// One read transaction over the Console tables that define who may still use a checkout.
export function readConsoleSnapshot(databasePath) {
  let Database;
  try { Database = createRequire(import.meta.url)('better-sqlite3'); } catch (error) {
    return { ok: false, reason: `better-sqlite3 is unavailable: ${error.message}` };
  }
  let db;
  try {
    db = new Database(databasePath, { readonly: true, fileMustExist: true });
    return db.transaction(() => {
      const version = db.prepare('select max(version) as version from schema_version').get()?.version;
      if (!SUPPORTED_SCHEMA_VERSIONS.includes(version)) {
        return { ok: false, reason: `Console schema version ${version} is not one this sweep was reviewed for (${SUPPORTED_SCHEMA_VERSIONS.join(', ')}).` };
      }
      return {
        ok: true, version,
        assignments: db.prepare('select id, provider, native_session_id as nativeSessionId, description, status, pid, process_start as processStart from coordination_assignments').all(),
        scopes: db.prepare('select assignment_id as assignmentId, checkout from coordination_scopes').all(),
        bindings: db.prepare(`select id, provider, conversation_ref as conversationRef, resume_conversation_ref as resumeConversationRef
          from bound_sessions where should_restore = 1 and status != 'ended'`).all(),
        pendingBindings: db.prepare(`select substr(key, length('console-session:') + 1) as assignmentId, value as bindingId
          from meta where key like 'console-session:%'`).all(),
      };
    }).deferred();
  } catch (error) {
    return { ok: false, reason: `Console database could not be read: ${error.message}` };
  } finally { db?.close(); }
}

// Lists each announced checkout with its assignment and why that assignment may still use it.
// `live` means its process runs now, or an open assignment recorded no process to check.
function consoleOwners(snapshot) {
  const restorable = new Set();
  for (const binding of snapshot.bindings) {
    for (const ref of [binding.conversationRef, binding.resumeConversationRef]) if (ref) restorable.add(`${binding.provider}:${ref}`);
  }
  const restorableIds = new Set(snapshot.bindings.map((binding) => binding.id));
  const pending = new Map(snapshot.pendingBindings.map((row) => [row.assignmentId, row.bindingId]));
  const assignments = new Map(snapshot.assignments.map((assignment) => {
    const why = [];
    const open = assignment.status === 'active' || assignment.status === 'waiting';
    const running = Boolean(assignment.processStart) && processStart(assignment.pid) === assignment.processStart;
    if (open) why.push(`assignment is ${assignment.status}`);
    if (running) why.push('assignment process is running');
    const restorableSession = restorable.has(`${assignment.provider}:${assignment.nativeSessionId}`) || restorableIds.has(pending.get(assignment.id));
    // A finished assignment no longer holds its worktree, whatever Console could still restore (Bryan, 2026-11-29).
    if (restorableSession && assignment.status !== 'finished') why.push('Console can resume its session');
    const live = running || (open && !assignment.processStart);
    return [assignment.id, { id: assignment.id, description: assignment.description, status: assignment.status, consumer: why, live, restorableSession }];
  }));
  return snapshot.scopes.map((scope) => ({ checkout: realpathOrSelf(scope.checkout), assignment: assignments.get(scope.assignmentId) }))
    .filter((row) => row.assignment);
}

// Reads one process's cwd, root, open files and absolute paths in its arguments.
// `denied` means the kernel refused access to a process this user owns.
function inspectProcess(pid, uid) {
  let ours = false;
  let name = '';
  try {
    // Zombie and dead tasks hold no working directory or open files.
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    if (/^[ZX]/.test(stat.slice(stat.lastIndexOf(')') + 2))) return undefined;
    ours = fs.statSync(`/proc/${pid}`).uid === uid; name = fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim();
  } catch (error) {
    return error.code === 'ENOENT' || error.code === 'ESRCH' ? undefined : { name: '?', start: '', denied: true, paths: [] };
  }
  const paths = [];
  let denied = false;
  const read = (fn) => {
    try { return fn(); } catch (error) {
      if (ours && error.code !== 'ENOENT' && error.code !== 'ESRCH') denied = true;
      return undefined;
    }
  };
  for (const link of ['cwd', 'root', 'exe']) { const value = read(() => fs.readlinkSync(`/proc/${pid}/${link}`)); if (value) paths.push(value.replace(/ \(deleted\)$/, '')); }
  for (const fd of read(() => fs.readdirSync(`/proc/${pid}/fd`)) ?? []) {
    const target = read(() => fs.readlinkSync(`/proc/${pid}/fd/${fd}`));
    if (target) paths.push(target.replace(/ \(deleted\)$/, ''));
  }
  const args = read(() => fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8')) ?? '';
  for (const match of args.matchAll(/\/[^\s\0'"`=,;:()<>|]+/g)) paths.push(match[0]);
  return { name, start: processStart(pid), denied: denied && !OPAQUE_DAEMONS.has(name), paths: paths.filter((value) => value.startsWith('/') && value !== '/') };
}

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Every path a live process holds. A process that stays unreadable through three retries makes
// visibility incomplete; processes mid-exec are briefly unreadable and settle within the retries.
export function scanProcesses(excludePid = process.pid) {
  const references = [];
  const uid = process.getuid();
  let init = '';
  try { init = fs.readFileSync('/proc/1/comm', 'utf8').trim(); } catch { /* unreadable */ }
  if (init !== 'systemd' && init !== 'init') return { references, complete: false, hidden: [`process 1 is ${init || 'unreadable'}, not the host init; this is an isolated process view`] };
  let pids = [];
  try { pids = fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name) && Number(name) !== excludePid); } catch { return { references, complete: false, hidden: ['/proc'] }; }
  let pending = pids.map((pid) => ({ pid, first: inspectProcess(pid, uid) })).filter((item) => item.first);
  for (const item of pending) if (!item.first.denied) references.push(...item.first.paths.map((value) => ({ pid: Number(item.pid), path: value })));
  pending = pending.filter((item) => item.first.denied);
  for (let attempt = 0; attempt < 3 && pending.length; attempt += 1) {
    pause(200);
    pending = pending.filter((item) => {
      const again = inspectProcess(item.pid, uid);
      if (!again || again.start !== item.first.start) return false;
      if (again.denied) return true;
      references.push(...again.paths.map((value) => ({ pid: Number(item.pid), path: value })));
      return false;
    });
  }
  const hidden = pending.map((item) => {
    let parent = '';
    try { const stat = fs.readFileSync(`/proc/${item.pid}/stat`, 'utf8'); parent = ` (${stat.slice(stat.lastIndexOf(')') + 2).split(' ').slice(0, 2).join(', parent ')})`; } catch { /* exited */ }
    return `${item.pid} ${item.first.name}${parent}`;
  });
  return { references, complete: hidden.length === 0, hidden };
}

function mountPoints() {
  try {
    return fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n').filter(Boolean)
      .map((line) => line.split(' ')[4].replace(/\\([0-7]{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8))));
  } catch { return undefined; }
}

function assertNoMountsWithin(root) {
  const mounts = mountPoints();
  if (!mounts) throw new Error('mount table is unreadable');
  const inside = mounts.find((mount) => isWithin(mount, root));
  if (inside) throw new Refusal(`mount point at ${inside}`);
}

function containingWorktree(target, worktrees) {
  for (let current = path.resolve(target); ; current = path.dirname(current)) {
    if (worktrees.has(current)) return current;
    if (current === path.dirname(current)) return undefined;
  }
}

function validCacheDirTag(directory) {
  try {
    const tag = path.join(directory, 'CACHEDIR.TAG');
    if (!fs.lstatSync(tag).isFile()) return false;
    const fd = fs.openSync(tag, 'r');
    try {
      const buffer = Buffer.alloc(CACHEDIR_SIGNATURE.length);
      fs.readSync(fd, buffer, 0, buffer.length, 0);
      return buffer.toString('latin1') === CACHEDIR_SIGNATURE;
    } finally { fs.closeSync(fd); }
  } catch { return false; }
}

// Splits `git status -z` output into changed paths and ignored paths.
function parseStatus(text) {
  const tokens = text.split('\0');
  const changed = [];
  const ignored = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.length < 4) continue;
    const code = token.slice(0, 2);
    const file = token.slice(3);
    if (code === '!!') ignored.push(file);
    else changed.push({ code, file });
    if (code[0] === 'R' || code[0] === 'C') index += 1;
  }
  return { changed, ignored };
}

// Finds the disposable root (tagged cache or named directory) that contains an ignored path, if any.
function disposableRoot(root, relative, tagCache) {
  const parts = relative.replace(/\/$/, '').split('/');
  for (let length = 1; length <= parts.length; length += 1) {
    const name = parts[length - 1];
    if (PROTECTED_DIR_NAMES.has(name) || name.startsWith('.env')) return undefined;
    const candidate = parts.slice(0, length).join('/');
    if (DISPOSABLE_DIR_NAMES.has(name)) return { path: candidate, tagged: false };
    if (!tagCache.has(candidate)) tagCache.set(candidate, validCacheDirTag(path.join(root, candidate)));
    if (tagCache.get(candidate)) return { path: candidate, tagged: true };
  }
  return undefined;
}

function safeDirectories(directory) {
  try {
    return fs.readdirSync(directory, { withFileTypes: true }).filter((item) => item.isDirectory()).map((item) => path.join(directory, item.name));
  } catch { return []; }
}

// Latest write to a build cache: the cache directory and two levels below it, where Cargo writes.
function cacheActivity(absolute) {
  let activity = mtimeMs(absolute);
  for (const child of safeDirectories(absolute)) {
    activity = Math.max(activity, mtimeMs(child));
    for (const grandchild of safeDirectories(child)) activity = Math.max(activity, mtimeMs(grandchild));
  }
  return activity;
}

// Commits reachable only from this worktree's HEAD reflog or ORIG_HEAD.
function readIfPresent(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return ''; throw error; }
}

function reflogOnlyCommits(main, gitDir) {
  const commits = new Set();
  for (const line of readIfPresent(path.join(gitDir, 'logs/HEAD')).split('\n')) {
    const [previous, next] = line.split(' ');
    if (next) { commits.add(previous); commits.add(next); }
  }
  const orig = readIfPresent(path.join(gitDir, 'ORIG_HEAD')).trim();
  if (orig) commits.add(orig);
  commits.delete('0000000000000000000000000000000000000000');
  if (!commits.size) return false;
  return git(main, ['rev-list', '--stdin', '--max-count=1'], { input: `${[...commits].join('\n')}\n--not\n--all\n` }).trim() !== '';
}

export function inspectWorktree(repository, entry) {
  const worktree = entry.path;
  const facts = {
    path: worktree, main: repository.main, branch: entry.branch?.replace(/^refs\/heads\//, ''), head: entry.head,
    detached: Boolean(entry.detached), locked: Boolean(entry.locked), managed: path.basename(path.dirname(worktree)).endsWith('-wt'),
    missing: Boolean(entry.prunable) || !fs.existsSync(worktree),
  };
  if (facts.missing) return facts;
  const gitDir = git(worktree, ['rev-parse', '--absolute-git-dir']).trim();
  facts.operation = OPERATION_MARKERS.find((marker) => fs.existsSync(path.join(gitDir, marker)));
  facts.privateState = fs.readdirSync(gitDir).filter((name) => !ORDINARY_GITDIR_ENTRIES.has(name));
  facts.reflogOnly = reflogOnlyCommits(repository.main, gitDir);
  const status = parseStatus(git(worktree, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching']));
  facts.changed = status.changed.length;
  facts.hiddenIndex = git(worktree, ['ls-files', '-v']).split('\n').some((line) => /^[a-z]|^S /.test(line));
  const tagCache = new Map();
  const roots = new Map();
  facts.localFiles = [];
  for (const file of status.ignored) {
    const disposable = disposableRoot(worktree, file, tagCache);
    if (disposable) roots.set(disposable.path, disposable);
    else facts.localFiles.push(file);
  }
  for (const root of roots.keys()) {
    const holdsWork = status.changed.some((change) => change.file === root || change.file.startsWith(`${root}/`));
    if (holdsWork || git(worktree, ['ls-files', '-z', '--', root]).length) { roots.delete(root); facts.localFiles.push(`${root}/ (holds tracked or untracked files)`); }
  }
  facts.disposableRoots = [...roots.keys()];
  facts.cacheRoots = [...roots.values()].filter((root) => root.tagged).map((root) => root.path);
  // The worktree root's own mtime is not a signal: deleting a top-level cache changes it.
  let activity = Math.max(...['HEAD', 'index', 'logs/HEAD'].map((name) => mtimeMs(path.join(gitDir, name))));
  try { activity = Math.max(activity, Number(git(worktree, ['log', '-1', '--format=%ct', 'HEAD']).trim()) * 1000); } catch { /* unborn */ }
  for (const change of status.changed) activity = Math.max(activity, mtimeMs(path.join(worktree, change.file)));
  for (const cacheRoot of facts.cacheRoots) activity = Math.max(activity, cacheActivity(path.join(worktree, cacheRoot)));
  facts.activityMs = activity;
  facts.pushRemote = git(repository.main, ['remote']).split('\n').includes('origin') ? 'origin' : null;
  facts.retireExcluded = RETIRE_EXCLUDED_REPOS.has(path.basename(repository.main)) || RETIRE_EXCLUDED_PATHS.test(`${worktree} ${facts.branch ?? ''}`);
  facts.containedIn = [];
  if (!facts.detached && facts.head) {
    const refs = git(repository.main, ['for-each-ref', '--contains', facts.head, '--format=%(refname)', 'refs/heads/', 'refs/remotes/']).split('\n');
    facts.containedIn = refs.filter((ref) => ref && ref !== entry.branch && !ref.endsWith(`/${facts.branch}`) && !ref.endsWith('/HEAD'));
  }
  return facts;
}

// Pure decision for one worktree. Removal needs release evidence; cache reclamation needs only quiescence.
export function classify(facts, now, cooldownMs) {
  if (facts.missing) return { state: 'missing', action: 'none', reason: 'Directory is missing; Git metadata is left for a human prune.' };
  if (!facts.managed) return { state: 'unmanaged', action: 'none', reason: 'Not under an agent <repo>-wt directory.' };
  if (facts.locked) return { state: 'locked', action: 'none', reason: 'Parked with git worktree lock.' };
  if (QUARANTINE.test(path.basename(facts.path)) && !facts.ownQuarantine) return { state: 'quarantined', action: 'none', reason: 'Left by an interrupted sweep; the next applying sweep moves it back.' };
  if (facts.consumers.length) return { state: 'in-use', action: 'none', reason: facts.consumers.join('; ') };
  const idle = now - facts.activityMs >= cooldownMs;
  const reclaim = facts.cacheRoots.length ? 'reclaim-cache' : 'none';
  // A session Console could resume keeps its worktree; nothing runs there, so idle caches may go.
  if (facts.resumers.length) return { state: 'resumable', action: idle ? reclaim : 'none', reason: `${facts.resumers.join('; ')}; no process runs in it.` };
  if (!idle) return { state: 'recent', action: 'none', reason: `Active within the last ${cooldownMs / HOUR}h.` };
  if (facts.detached) return { state: 'detached', action: reclaim, reason: 'Detached HEAD; its commit may have no other reference.' };
  if (facts.operation) return { state: 'git-operation', action: reclaim, reason: `Git operation in progress (${facts.operation}).` };
  if (facts.privateState.length) return { state: 'private-git-state', action: reclaim, reason: `Worktree Git directory holds ${facts.privateState.join(', ')}.` };
  if (facts.reflogOnly) return { state: 'reflog-only-commits', action: reclaim, reason: 'Its HEAD history holds commits no ref contains.' };
  if (facts.hiddenIndex) return { state: 'hidden-index', action: reclaim, reason: 'Index has assume-unchanged or skip-worktree entries.' };
  // Every owner is finished: save what the branch alone does not hold to origin, then remove the directory.
  if (facts.owner === 'released' && facts.owners.every((owner) => owner.status === 'finished') && facts.pushRemote && !facts.retireExcluded && !facts.localFiles.length && (facts.changed || !facts.containedIn.length)) {
    return { state: 'retire', action: 'retire', reason: `${facts.changed ? `${facts.changed} uncommitted paths and ` : ''}${facts.containedIn.length ? 'branch' : 'unmerged branch'} commits are pushed to ${facts.pushRemote} first; owners are finished.` };
  }
  if (facts.changed) return { state: 'dirty', action: reclaim, reason: `${facts.changed} uncommitted or untracked paths.` };
  if (facts.localFiles.length) return { state: 'local-files', action: reclaim, reason: `Ignored local files: ${facts.localFiles.slice(0, 5).join(', ')}${facts.localFiles.length > 5 ? ', …' : ''}` };
  if (facts.owner === 'released') return { state: 'removable', action: 'remove', reason: 'Owning assignments finished or ended and no session can resume.' };
  if (facts.containedIn.length) return { state: 'removable', action: 'remove', reason: `Branch tip is already in ${facts.containedIn[0].replace(/^refs\/(heads|remotes)\//, '')}.` };
  return { state: 'unreleased', action: reclaim, reason: 'No owner record and the branch has commits found nowhere else.' };
}

// Gathers the shared signals once: Console owners keyed by worktree, and host process references.
function gatherSignals(options, worktreePaths) {
  const snapshot = readConsoleSnapshot(options.databasePath);
  const scan = scanProcesses();
  const owners = snapshot.ok ? consoleOwners(snapshot).map((row) => ({ ...row, worktree: containingWorktree(row.checkout, worktreePaths) })) : [];
  const references = scan.references.map((ref) => ({ ...ref, worktree: containingWorktree(ref.path, worktreePaths) })).filter((ref) => ref.worktree);
  return { snapshot, scan, owners, references };
}

// `consolePath` is the path Console knows the worktree by; it differs from `entry.path` while quarantined.
function assess(options, repository, entry, signals, consolePath = entry.path) {
  let facts;
  try { facts = inspectWorktree(repository, entry); } catch (error) {
    return { path: entry.path, main: repository.main, branch: entry.branch, state: 'error', action: 'none', reason: String(error.stderr || error.message).trim().split('\n')[0] };
  }
  facts.consumers = [];
  facts.resumers = [];
  facts.ownQuarantine = consolePath !== entry.path;
  const announced = signals.owners.filter((row) => row.worktree === consolePath);
  for (const row of announced) {
    if (row.assignment.status === 'finished' && row.assignment.restorableSession && facts.retireExcluded) {
      facts.resumers.push(`Console can resume its session (${row.assignment.id.slice(0, 8)} ${row.assignment.description.slice(0, 60)}); this repository is managed by hand`);
    }
    if (!row.assignment.consumer.length) continue;
    (row.assignment.live ? facts.consumers : facts.resumers)
      .push(`${row.assignment.consumer.join(', ')} (${row.assignment.id.slice(0, 8)} ${row.assignment.description.slice(0, 60)})`);
  }
  facts.owner = !announced.length ? 'none' : facts.consumers.length || facts.resumers.length ? 'consumer' : 'released';
  facts.owners = announced.map((row) => ({ id: row.assignment.id, status: row.assignment.status, description: row.assignment.description }));
  const pids = [...new Set(signals.references.filter((ref) => ref.worktree === entry.path || ref.worktree === consolePath).map((ref) => ref.pid))];
  if (pids.length) facts.consumers.push(`process ${pids.slice(0, 5).join(', ')} references it`);
  if (options.projectPaths.some((project) => isWithin(project, consolePath) || isWithin(project, entry.path))) facts.consumers.push('a Console project points inside it');
  if (!signals.snapshot.ok) facts.consumers.push(`Console state is unavailable: ${signals.snapshot.reason}`);
  if (!signals.scan.complete) facts.consumers.push(`process visibility is incomplete (${signals.scan.hidden.slice(0, 3).join(', ')})`);
  return { ...facts, ...classify(facts, options.now, options.cooldownMs) };
}

// Fresh signals for one worktree immediately before acting on it.
function reassess(options, repository, entry, consolePath = entry.path) {
  return assess(options, repository, entry, gatherSignals(options, new Set([entry.path, consolePath])), consolePath);
}

function isVirtualEnvironment(directory) {
  // uv tags virtual environments with CACHEDIR.TAG too.
  try {
    return fs.lstatSync(path.join(directory, 'pyvenv.cfg'), { throwIfNoEntry: false }) !== undefined;
  } catch (error) {
    if (error.code === 'ENOTDIR') return false;
    throw error;
  }
}

// Walks a disposable directory without following links; refuses Git data, secrets, environments
// and device or mount boundaries anywhere below it. Returns its size in bytes.
// `uid` refuses entries another user owns; `writtenBefore` skips a cache with any entry written later.
function verifyDisposable(directory, rootDevice, { uid, writtenBefore } = {}) {
  assertNoMountsWithin(directory);
  if (isVirtualEnvironment(directory)) throw new Refusal(`virtual environment at ${directory}`);
  let bytes = 0;
  const pending = [directory];
  while (pending.length) {
    const current = pending.pop();
    for (const item of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, item.name);
      if (item.name === '.git' || item.name === '.venv' || item.name === 'venv' || item.name === 'pyvenv.cfg' || item.name.startsWith('.env')) throw new Refusal(`protected entry at ${full}`);
      const stat = fs.lstatSync(full);
      if (stat.dev !== rootDevice) throw new Refusal(`device boundary at ${full}`);
      if (uid !== undefined && stat.uid !== uid) throw new Refusal(`another user's entry at ${full}`);
      if (writtenBefore !== undefined && stat.mtimeMs > writtenBefore) throw new Skip(`written within the cooldown at ${full}`);
      bytes += stat.blocks * 512;
      if (stat.isDirectory()) pending.push(full);
    }
  }
  return bytes;
}

function reclaimCache(worktree, relative, writtenBefore) {
  const absolute = path.join(worktree, relative);
  const stat = fs.lstatSync(absolute);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Refusal(`${relative} is not a plain directory`);
  if (stat.dev !== fs.lstatSync(worktree).dev) throw new Refusal(`${relative} is on another device`);
  if (!validCacheDirTag(absolute)) throw new Refusal(`${relative} lost its CACHEDIR.TAG`);
  if (git(worktree, ['ls-files', '-z', '--', relative]).length) throw new Refusal(`${relative} contains tracked files`);
  if (git(worktree, ['ls-files', '-z', '--others', '--exclude-standard', '--', relative]).length) throw new Refusal(`${relative} contains untracked files`);
  const bytes = verifyDisposable(absolute, stat.dev, { writtenBefore });
  fs.rmSync(absolute, { recursive: true });
  return bytes;
}

// Build caches agents leave in scratch space such as /tmp: directories this user owns with a valid
// CACHEDIR.TAG, up to SCRATCH_DEPTH levels down, on the scratch root's device. Never follows links.
function findScratchCaches(root) {
  const found = [];
  const table = mountPoints();
  if (!table) return found;
  const mounts = new Set(table);
  let device;
  try { device = fs.lstatSync(root).dev; } catch { return found; }
  const pending = [{ directory: root, depth: 0 }];
  while (pending.length) {
    const { directory, depth } = pending.pop();
    let items = [];
    try { items = fs.readdirSync(directory, { withFileTypes: true }); } catch { continue; }
    for (const item of items) {
      if (!item.isDirectory() || item.name === '.git' || item.name === 'node_modules' || PROTECTED_DIR_NAMES.has(item.name) || item.name.startsWith('.env')) continue;
      const full = path.join(directory, item.name);
      let stat;
      try { stat = fs.lstatSync(full); } catch { continue; }
      if (stat.uid !== process.getuid() || stat.dev !== device || mounts.has(full)) continue;
      if (validCacheDirTag(full)) found.push(full);
      else if (depth + 1 < SCRATCH_DEPTH) pending.push({ directory: full, depth: depth + 1 });
    }
  }
  return found.sort();
}

function assessScratch(cache, scan, now, cooldownMs) {
  if (isVirtualEnvironment(cache)) return { path: cache, state: 'protected', action: 'none', reason: `virtual environment at ${cache}` };
  const pids = [...new Set(scan.references.filter((ref) => isWithin(ref.path, cache)).map((ref) => ref.pid))];
  if (pids.length) return { path: cache, state: 'in-use', action: 'none', reason: `process ${pids.slice(0, 5).join(', ')} references it` };
  if (!scan.complete) return { path: cache, state: 'in-use', action: 'none', reason: 'process visibility is incomplete' };
  if (now - cacheActivity(cache) < cooldownMs) return { path: cache, state: 'recent', action: 'none', reason: `Written within the last ${cooldownMs / HOUR}h.` };
  return { path: cache, state: 'idle', action: 'reclaim-cache', reason: 'Idle build cache in scratch space.' };
}

// A scratch cache inside a Git checkout gets the same tracked and untracked checks as a worktree cache.
function reclaimScratchCache(cache, root, writtenBefore) {
  const stat = fs.lstatSync(cache);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Refusal('not a plain directory');
  if (stat.uid !== process.getuid()) throw new Refusal('owned by another user');
  if (!validCacheDirTag(cache)) throw new Refusal('lost its CACHEDIR.TAG');
  const mounts = mountPoints();
  if (!mounts) throw new Refusal('mount table is unreadable');
  for (let current = path.dirname(cache); current !== root && isWithin(current, root); current = path.dirname(current)) {
    if (mounts.includes(current)) throw new Refusal(`mount point at ${current}`);
  }
  // Every enclosing checkout, up to the filesystem root: the scratch root may sit inside one (TMPDIR
  // in a repository), and an outer repository can track files a nested one ignores.
  for (let current = path.dirname(cache); ; current = path.dirname(current)) {
    let marker;
    try { marker = fs.lstatSync(path.join(current, '.git')); } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw new Refusal(`cannot check ${current} for a checkout`);
    }
    if (marker) {
      const relative = path.relative(current, cache);
      let held;
      try {
        held = git(current, ['ls-files', '-z', '--', relative]).length || git(current, ['ls-files', '-z', '--others', '--exclude-standard', '--', relative]).length;
      } catch { throw new Refusal(`its checkout ${current} could not be read`); }
      if (held) throw new Refusal(`holds tracked or untracked files of ${current}`);
    }
    if (current === path.dirname(current)) break;
  }
  const bytes = verifyDisposable(cache, stat.dev, { uid: process.getuid(), writtenBefore });
  // The walk may take time. Check the root again before removing it.
  if (isVirtualEnvironment(cache)) throw new Refusal(`virtual environment at ${cache}`);
  fs.rmSync(cache, { recursive: true });
  return bytes;
}

function sweepScratch(candidates, scan, options, apply) {
  const roots = [...new Set(candidates)].filter((root, _, all) => !all.some((other) => other !== root && isWithin(root, other)));
  const results = roots.flatMap((root) => findScratchCaches(root).map((cache) => ({ ...assessScratch(cache, scan, options.now, options.cooldownMs), root })));
  if (!apply) return results;
  for (const result of results.filter((item) => item.action === 'reclaim-cache')) {
    try {
      const current = assessScratch(result.path, scanProcesses(), options.now, options.cooldownMs);
      if (current.state === 'protected') throw new Refusal(current.reason);
      if (current.action !== 'reclaim-cache') { result.outcome = `skipped: now ${current.state} (${current.reason})`; continue; }
      result.reclaimedBytes = reclaimScratchCache(result.path, result.root, options.now - options.cooldownMs);
      result.outcome = 'reclaimed';
    } catch (error) {
      result.outcome = outcomeOf(error);
    }
  }
  return results;
}

export function realDocker(args) {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 600_000 });
}

const firstLine = (error) => String(error.stderr || error.message).trim().split('\n')[0];

// Docker storage nothing can use again: anonymous volumes no container references, once older than
// the cooldown, and build cache unused for BUILD_CACHE_HOURS. Named volumes are never touched.
function sweepDocker(docker, options, apply) {
  try { docker(['version', '--format', '{{.Server.Version}}']); } catch (error) { return { available: false, reason: firstLine(error), volumes: [] }; }
  const dangling = () => new Set(docker(['volume', 'ls', '-q', '--filter', 'dangling=true']).split('\n').filter(Boolean));
  let names;
  try { names = [...dangling()].sort(); } catch (error) { return { available: false, reason: `volume listing failed: ${firstLine(error)}`, volumes: [] }; }
  const volumes = names.map((name) => {
    try {
      const info = JSON.parse(docker(['volume', 'inspect', name]))[0];
      const anonymous = Object.hasOwn(info.Labels ?? {}, 'com.docker.volume.anonymous');
      const old = options.now - Date.parse(info.CreatedAt) >= options.cooldownMs;
      const reason = !anonymous ? 'Named volume; kept.' : old ? 'Anonymous volume no container uses.' : `Created within the last ${options.cooldownMs / HOUR}h.`;
      return { name, createdAt: info.CreatedAt, action: anonymous && old ? 'remove' : 'none', reason };
    } catch (error) {
      return { name, createdAt: '', action: 'none', reason: `Could not be inspected: ${firstLine(error)}` };
    }
  });
  const state = { available: true, volumes, buildCache: { action: `prune unused for ${BUILD_CACHE_HOURS}h` } };
  if (!apply) return state;
  for (const volume of volumes.filter((item) => item.action === 'remove')) {
    try {
      if (!dangling().has(volume.name)) { volume.outcome = 'skipped: now in use'; continue; }
      docker(['volume', 'rm', volume.name]);
      volume.outcome = 'removed';
    } catch (error) {
      volume.outcome = /in use/i.test(firstLine(error)) ? 'skipped: now in use' : `failed: ${firstLine(error)}`;
    }
  }
  try {
    const output = docker(['builder', 'prune', '--force', '--filter', `until=${BUILD_CACHE_HOURS}h`]);
    state.buildCache.outcome = `pruned ${/Total[^:\n]*:\s*(\S+)/.exec(output)?.[1] ?? 'nothing'}`;
  } catch (error) { state.buildCache.outcome = `failed: ${firstLine(error)}`; }
  return state;
}

// Local branch inventory for one repository. Kept refs are the ones this sweep never deletes and
// that hold commits safely: the default branch, remote-tracking branches, tags and every branch a
// worktree has checked out. A local branch never counts its own remote copy (`origin/<name>`):
// pushing is not landing.
// Branches a worktree holds: checked out, or reserved by a rebase (including the stack branches
// `--update-refs` will move) or a bisect that detached its HEAD. Git skips a worktrees directory it
// cannot read, so an unreadable one fails the repository's branch assessment.
function heldBranches(main, commonDir) {
  const held = new Set(parseWorktreeList(git(main, ['worktree', 'list', '--porcelain'])).map((entry) => entry.branch).filter(Boolean));
  let linked = [];
  try { linked = fs.readdirSync(path.join(commonDir, 'worktrees')).map((name) => path.join(commonDir, 'worktrees', name)); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  for (const gitDir of [commonDir, ...linked]) {
    for (const file of ['rebase-merge/head-name', 'rebase-apply/head-name']) {
      const name = readIfPresent(path.join(gitDir, file)).trim();
      if (name.startsWith('refs/heads/')) held.add(name);
    }
    for (const line of readIfPresent(path.join(gitDir, 'rebase-merge', 'update-refs')).split('\n')) {
      if (line.startsWith('refs/heads/')) held.add(line.trim());
    }
    const bisect = readIfPresent(path.join(gitDir, 'BISECT_START')).trim();
    if (bisect) held.add(`refs/heads/${bisect}`);
  }
  return held;
}

// Quotes one argument for the recorded recovery commands, which run in a POSIX shell.
const shellQuote = (value) => (/^[A-Za-z0-9_./:@=+-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`);

function branchFacts(repository) {
  const main = repository.main;
  const commonDir = git(main, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim();
  const checkedOut = heldBranches(main, commonDir);
  const refs = git(main, ['for-each-ref', '--format=%(refname)%09%(objectname)%09%(committerdate:unix)%09%(upstream)%09%(parent)%09%(symref)', 'refs/heads/', 'refs/remotes/', 'refs/tags/'])
    .split('\n').filter(Boolean).map((line) => {
      const [name, sha, committed, upstream, parents, symref] = line.split('\t');
      return { name, sha, committedMs: Number(committed) * 1000, upstream, firstParent: parents.split(' ')[0] || null, symref };
    });
  const local = refs.filter((ref) => ref.name.startsWith('refs/heads/'));
  const originHead = git(main, ['for-each-ref', '--format=%(symref)', 'refs/remotes/origin/HEAD']).trim().replace(/^refs\/remotes\/origin\//, '');
  const defaultNames = new Set(['main', 'master', ...(originHead ? [originHead] : [])]);
  const remotes = refs.filter((ref) => ref.name.startsWith('refs/remotes/') && !ref.name.endsWith('/HEAD'));
  const defaults = [...local.filter((ref) => defaultNames.has(ref.name.slice(11))), ...remotes.filter((ref) => defaultNames.has(ref.name.split('/').slice(3).join('/')))];
  // A checked-out snapshot is not a kept ref: it expires by age once released.
  const anchors = [...defaults, ...remotes.filter((ref) => !defaults.includes(ref)),
    ...local.filter((ref) => checkedOut.has(ref.name) && !defaults.includes(ref) && !SNAPSHOT_PREFIXES.some((prefix) => ref.name.startsWith(`refs/heads/${prefix}`)))];
  // A remote upstream that only this branch tracks is its own pushed copy under another name.
  // One several branches track, such as a program's integration branch, is a landing target.
  const trackers = new Map();
  for (const ref of local) if (ref.upstream.startsWith('refs/remotes/')) trackers.set(ref.upstream, (trackers.get(ref.upstream) ?? 0) + 1);
  const ownUpstream = new Map(local.filter((ref) => trackers.get(ref.upstream) === 1 && !defaults.some((entry) => entry.name === ref.upstream))
    .map((ref) => [ref.name, ref.upstream]));
  const landedIn = new Map();
  const pushedTo = new Map();
  for (const anchor of anchors) {
    const own = anchor.name.startsWith('refs/remotes/') ? `refs/heads/${anchor.name.split('/').slice(3).join('/')}` : anchor.name;
    for (const name of git(main, ['for-each-ref', '--format=%(refname)', '--merged', anchor.sha, 'refs/heads/']).split('\n')) {
      if (!name || landedIn.has(name)) continue;
      if ((name === own && anchor.name !== own) || ownUpstream.get(name) === anchor.name) pushedTo.set(name, anchor.name);
      else if (name !== own) landedIn.set(name, anchor);
    }
  }
  for (const tag of refs.filter((ref) => ref.name.startsWith('refs/tags/'))) {
    for (const name of git(main, ['for-each-ref', '--format=%(refname)', '--merged', tag.name, 'refs/heads/']).split('\n')) {
      if (name && !landedIn.has(name)) landedIn.set(name, tag);
    }
  }
  const trackedLocally = new Set(local.map((ref) => ref.upstream).filter((upstream) => upstream.startsWith('refs/heads/')));
  const symrefTargets = new Set(refs.map((ref) => ref.symref).filter(Boolean));
  const refShas = new Map(refs.map((ref) => [ref.name, ref.sha]));
  // Every kept ref, tags included: commits they hold are safe.
  const kept = [...anchors, ...refs.filter((ref) => ref.name.startsWith('refs/tags/'))].map((ref) => ref.name);
  return { main, commonDir, checkedOut, local, defaults, defaultNames, landedIn, pushedTo, trackedLocally, symrefTargets, refShas, anchors: kept };
}

const shortRef = (name) => name.replace(/^refs\/(heads|remotes|tags)\//, '');

function isAncestor(main, commit, target) {
  try { git(main, ['merge-base', '--is-ancestor', commit, target]); return true; } catch (error) {
    if (error.status === 1) return false;
    throw error;
  }
}

// Time of the newest entry in a branch reflog. File times are no signal: `git gc` rewrites every
// reflog when it expires old entries.
function lastReflogMs(file) {
  const last = readIfPresent(file).trimEnd().split('\n').at(-1) ?? '';
  const seconds = Number(last.split('\t')[0].split(' ').at(-2));
  return Number.isFinite(seconds) ? seconds * 1000 : 0;
}

// True when a branch's reflog names a commit no kept ref holds, such as the old tip of a branch
// that was reset. Deleting the branch would delete that history too.
function reflogOnlyBranchCommits(facts, ref) {
  const commits = new Set();
  for (const line of readIfPresent(path.join(facts.commonDir, 'logs', ref.name)).split('\n')) {
    const [previous, next] = line.split(' ');
    if (next) { commits.add(previous); commits.add(next); }
  }
  for (const commit of commits) if (/^0+$/.test(commit)) commits.delete(commit);
  if (!commits.size) return false;
  return git(facts.main, ['rev-list', '--ignore-missing', '--stdin', '--max-count=1'], { input: `${[...commits].join('\n')}\n--not\n${facts.anchors.join('\n')}\n` }).trim() !== '';
}

function assessBranch(facts, ref) {
  const name = ref.name.slice(11);
  const reflog = lastReflogMs(path.join(facts.commonDir, 'logs', ref.name));
  // Deletion requires the reflog to be exactly as assessed.
  const reflogText = readIfPresent(path.join(facts.commonDir, 'logs', ref.name));
  const result = { main: facts.main, branch: name, sha: ref.sha, committedAt: new Date(ref.committedMs).toISOString(), activityMs: Math.max(ref.committedMs, reflog), reflogText };
  result.checkedOut = facts.checkedOut.has(ref.name);
  result.protected = ref.symref ? `Symbolic ref to ${shortRef(ref.symref)}.` : facts.defaultNames.has(name) ? 'Default branch.'
    : facts.trackedLocally.has(ref.name) ? 'Another local branch tracks it.' : facts.symrefTargets.has(ref.name) ? 'A symbolic ref points to it.' : null;
  result.snapshot = SNAPSHOT_PREFIXES.some((prefix) => name.startsWith(prefix));
  const anchor = facts.landedIn.get(ref.name);
  result.landedIn = !anchor ? null : anchor.name.startsWith('refs/tags/') ? `tag ${shortRef(anchor.name)}` : shortRef(anchor.name);
  // The kept ref that holds this branch's work; deletion verifies it is unchanged.
  result.witness = anchor ? { ref: anchor.name, sha: anchor.sha } : null;
  result.pushedTo = facts.pushedTo.has(ref.name) ? shortRef(facts.pushedTo.get(ref.name)) : null;
  return result;
}

// Pure decision for one local branch. Deletion needs proof that a kept ref holds its work, or an
// expired snapshot. `checkDeferred` runs the slower Git checks only when they can decide.
// Patch equivalence (`git cherry`) is deliberately not proof: it ignores whitespace, which
// changes behavior in Python.
export function classifyBranch(facts, now, cooldownMs, checkDeferred = () => ({})) {
  if (facts.checkedOut) return { state: 'checked-out', action: 'none', reason: 'Checked out in a worktree, or held by a rebase or bisect in progress.' };
  if (facts.protected) return { state: 'protected', action: 'none', reason: facts.protected };
  if (now - facts.activityMs < cooldownMs) return { state: 'recent', action: 'none', reason: `Updated within the last ${cooldownMs / HOUR}h.` };
  const deferred = facts.landedIn || facts.snapshot ? checkDeferred(facts) : {};
  if (facts.landedIn) {
    if (deferred.reflogOnly) return { state: 'reflog-only-commits', action: 'none', reason: 'Its reflog holds commits no kept branch has; Git expires such entries after 30 days.' };
    return { state: 'landed', action: 'delete', reason: `Its commits are already in ${facts.landedIn}.` };
  }
  if (facts.snapshot) {
    if (deferred.baseIn) return { state: 'snapshot-expired', action: 'delete', reason: `Snapshot whose base is now in ${deferred.baseIn}.` };
    const expires = Date.parse(facts.committedAt) + SNAPSHOT_EXPIRY_DAYS * DAY;
    if (now >= expires) return { state: 'snapshot-expired', action: 'delete', reason: `Snapshot older than ${SNAPSHOT_EXPIRY_DAYS} days.` };
    return { state: 'snapshot', action: 'none', reason: `Snapshot kept until its base reaches the default branch or ${new Date(expires).toISOString().slice(0, 10)}.` };
  }
  return { state: 'unlanded', action: 'none', reason: facts.pushedTo
    ? `Only its own remote copy ${facts.pushedTo} holds its commits; pushing is not landing.`
    : 'Has commits no kept branch holds.' };
}

// Classifies every local branch of one repository. Branches of worktrees removed in this run were
// still checked out when assessed, so they wait for a later run.
function assessBranches(options, repository, facts) {
  try { facts ??= branchFacts(repository); } catch (error) {
    return [{ main: repository.main, branch: null, state: 'error', action: 'none', reason: String(error.stderr || error.message).trim().split('\n')[0] }];
  }
  const defaults = facts.defaults.map((ref) => ref.name);
  const witnessOf = (name) => (name ? { ref: name, sha: facts.refShas.get(name) } : null);
  let found = {};
  const deferred = (branch) => {
    const ref = facts.local.find((entry) => entry.name === `refs/heads/${branch.branch}`);
    if (branch.landedIn) return { reflogOnly: reflogOnlyBranchCommits(facts, ref) };
    const baseIn = ref?.firstParent && defaults.find((target) => isAncestor(facts.main, ref.firstParent, target));
    found = { baseIn: baseIn ? shortRef(baseIn) : null, witness: witnessOf(baseIn) };
    return found;
  };
  return facts.local.map((ref) => {
    const branch = assessBranch(facts, ref);
    found = {};
    try {
      const decision = classifyBranch(branch, options.now, options.cooldownMs, deferred);
      // An expired snapshot by age has no witness: its deletion is the expiry policy itself.
      const witness = decision.action !== 'delete' ? null : branch.landedIn ? branch.witness : found.witness ?? null;
      return { ...branch, ...decision, witness };
    } catch (error) {
      return { ...branch, state: 'error', action: 'none', reason: String(error.stderr || error.message).trim().split('\n')[0] };
    }
  });
}


// Deletes each planned branch after a fresh assessment of its repository. One ref transaction
// deletes the branch only at its assessed commit and only while the kept ref that holds its work
// is unchanged. `onBranchDelete` lets tests act before the final checks and before the transaction.
function applyBranchActions(options, repositories, branches) {
  for (const repository of repositories) {
    const planned = branches.filter((item) => item.main === repository.main && item.action === 'delete');
    if (!planned.length) continue;
    let facts;
    try { facts = branchFacts(repository); } catch { /* reported by the reassessment below */ }
    const reassessed = assessBranches(options, repository, facts);
    const failure = reassessed.find((item) => item.branch === null);
    const fresh = new Map(reassessed.map((item) => [item.branch, item]));
    for (const item of planned) {
      const current = fresh.get(item.branch);
      if (failure) { item.outcome = `failed: reassessment failed: ${failure.reason}`; continue; }
      if (current?.state === 'error') { item.outcome = `failed: reassessment failed: ${current.reason}`; continue; }
      if (!current || current.sha !== item.sha || current.action !== 'delete') {
        item.outcome = `skipped: now ${current ? `${current.state} (${current.reason})` : 'gone'}`;
        continue;
      }
      const ref = `refs/heads/${item.branch}`;
      // Report the decision actually applied: its basis may differ from the first assessment.
      Object.assign(item, { state: current.state, reason: current.reason, witness: current.witness });
      try {
        options.onBranchDelete?.(item, 'checks');
        if (heldBranches(repository.main, facts.commonDir).has(ref)) throw new Skip('checked out in a worktree');
        // Narrow the window for reflog changes and for a pruned ref that held older reflog commits.
        if (readIfPresent(path.join(facts.commonDir, 'logs', ref)) !== current.reflogText) throw new Skip('reflog changed since assessment');
        if (current.state === 'landed' && reflogOnlyBranchCommits(facts, { name: ref })) throw new Skip('its reflog now holds commits no kept branch has');
        options.onBranchDelete?.(item, 'transaction');
        const verify = current.witness ? `verify ${current.witness.ref} ${current.witness.sha}\n` : '';
        try { git(repository.main, ['update-ref', '--stdin'], { input: `${verify}option no-deref\ndelete ${ref} ${item.sha}\n` }); } catch (error) {
          const message = String(error.stderr || error.message).trim().split('\n')[0];
          // Only a concurrent ref change is a skip; any other failure, such as permissions, fails the run.
          if (/ is at [0-9a-f]+ but expected [0-9a-f]+$|unable to resolve reference '[^']+'$/.test(message)) throw new Skip(`changed during deletion: ${message}`);
          throw error;
        }
        // `git update-ref` does not check worktrees: restore a branch checked out in that instant.
        if (heldBranches(repository.main, facts.commonDir).has(ref)) {
          git(repository.main, ['update-ref', ref, item.sha, '0'.repeat(item.sha.length)]);
          throw new Skip('checked out during deletion; restored');
        }
        try { git(repository.main, ['config', '--remove-section', `branch.${item.branch}`]); } catch { /* no branch configuration */ }
        item.outcome = 'deleted';
        item.recovery = `git -C ${shellQuote(repository.main)} branch -- ${shellQuote(item.branch)} ${item.sha}`;
      } catch (error) { item.outcome = outcomeOf(error); }
    }
  }
}

// Moves the worktree out of its known path first, so no agent can adopt or write to it,
// then re-verifies it there before Git deletes it. Anything unexpected moves it back.
function removeWorktree(options, repository, entry) {
  const quarantine = path.join(path.dirname(entry.path), `.retiring-${path.basename(entry.path)}-${process.pid}-${processStart(process.pid)}`);
  if (fs.existsSync(quarantine)) throw new Error(`${quarantine} already exists`);
  assertNoMountsWithin(entry.path);
  git(repository.main, ['worktree', 'move', entry.path, quarantine]);
  options.onQuarantine?.(quarantine);
  const moved = { ...entry, path: quarantine };
  const check = reassess(options, repository, moved, entry.path);
  try {
    if (check.action !== 'remove') throw new Error(`now ${check.state} (${check.reason})`);
    const device = fs.lstatSync(quarantine).dev;
    for (const root of check.disposableRoots) verifyDisposable(path.join(quarantine, root), device);
    git(repository.main, ['worktree', 'remove', quarantine]);
    return 'removed';
  } catch (error) {
    if (fs.existsSync(quarantine)) git(repository.main, ['worktree', 'move', quarantine, entry.path]);
    return `skipped after quarantine: ${String(error.stderr || error.message).trim().split('\n')[0]}`;
  }
}

const networkEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? 'ssh -o BatchMode=yes -o ConnectTimeout=30' };
const gitNetwork = (cwd, args) => git(cwd, args, { env: networkEnv, timeout: NETWORK_TIMEOUT_MS });

// Refuses to publish uncommitted paths that look like secrets, client data, links or bulk drops.
function checkSnapshotContent(worktree) {
  const status = parseStatus(git(worktree, ['status', '--porcelain=v1', '-z', '--untracked-files=all']));
  let bytes = 0;
  for (const { code, file } of status.changed) {
    if (RETIRE_EXCLUDED_PATHS.test(file)) throw new Refusal(`${file} belongs to the business plan`);
    const stat = fs.lstatSync(path.join(worktree, file), { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) throw new Refusal(`${file} is a symbolic link`);
    // Files Git already tracks are in the repository; only new files can publish something new.
    const added = code === '??' || code[0] === 'A';
    if (added && RETIRE_SECRET_NAME.test(file)) throw new Refusal(`${file} looks like a secret`);
    if (added && RETIRE_DATA_NAME.test(file)) throw new Refusal(`${file} is untracked and looks like data or client material`);
    bytes += stat?.isFile() ? stat.size : 0;
  }
  if (bytes > RETIRE_MAX_BYTES) throw new Refusal(`uncommitted files total ${Math.round(bytes / 1e6)} MB`);
}

// The default branch refs that exist: origin's HEAD, then main and master, local and remote.
const defaultRefs = (main) => ['refs/remotes/origin/HEAD', 'refs/remotes/origin/main', 'refs/remotes/origin/master', 'refs/heads/main', 'refs/heads/master']
  .filter((ref) => { try { git(main, ['rev-parse', '--verify', '-q', ref]); return true; } catch { return false; } });
const remoteSha = (main, remote, ref) => gitNetwork(main, ['ls-remote', remote, `refs/heads/${ref}`]).split('\t')[0].trim() || null;
const hasCommit = (main, sha) => { try { git(main, ['cat-file', '-e', `${sha}^{commit}`]); return true; } catch { return false; } };
const contains = (main, ancestor, descendant) => { try { git(main, ['merge-base', '--is-ancestor', ancestor, descendant]); return true; } catch { return false; } };

// Pushes `sha` to a branch name nobody holds, or to `<name>-<short sha>` when that name is taken. Never forces.
function pushNewBranch(main, remote, name, sha) {
  for (const candidate of [name, `${name}-${sha.slice(0, 7)}`]) {
    const existing = remoteSha(main, remote, candidate);
    if (existing === sha) return candidate;
    if (existing) continue;
    gitNetwork(main, ['push', '--no-verify', remote, `${sha}:refs/heads/${candidate}`]);
    if (remoteSha(main, remote, candidate) !== sha) throw new Error(`${remote} does not show ${candidate} at ${sha.slice(0, 7)} after the push`);
    return candidate;
  }
  throw new Error(`${name} is taken on ${remote} by other commits`);
}

// Retires a worktree whose owners are all finished: commits uncommitted work to a snapshot branch,
// pushes it and the worktree's branch to origin, verifies both, then removes the directory.
// Any failure puts the worktree back; the next run tries again.
function retireWorktree(options, repository, entry) {
  const { main } = repository;
  const quarantine = path.join(path.dirname(entry.path), `.retiring-${path.basename(entry.path)}-${process.pid}-${processStart(process.pid)}`);
  if (fs.existsSync(quarantine)) throw new Error(`${quarantine} already exists`);
  assertNoMountsWithin(entry.path);
  git(repository.main, ['worktree', 'move', entry.path, quarantine]);
  options.onQuarantine?.(quarantine);
  const check = reassess(options, repository, { ...entry, path: quarantine }, entry.path);
  const branch = entry.branch.replace(/^refs\/heads\//, '');
  const tip = entry.head;
  const date = new Date(options.now).toISOString().slice(0, 10).replaceAll('-', '');
  const snapshotName = `snapshot/${path.basename(entry.path)}-${date}`;
  const remote = check.pushRemote;
  const pushed = [];
  let snapshotBranch;
  try {
    if (check.action !== 'retire') throw new Skip(`now ${check.state} (${check.reason})`);
    if (check.changed) {
      checkSnapshotContent(quarantine);
      snapshotBranch = `snapshot-retire-${process.pid}`;
      const hooksOff = ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=worktree-sweep', '-c', 'user.email=worktree-sweep@localhost'];
      git(quarantine, [...hooksOff, 'switch', '-q', '-c', snapshotBranch]);
      git(quarantine, [...hooksOff, 'add', '-A']);
      git(quarantine, [...hooksOff, 'commit', '-q', '--no-verify', '-m', `Snapshot of ${branch} saved by the worktree sweep: owners finished`]);
      const snapshotSha = git(quarantine, ['rev-parse', 'HEAD']).trim();
      pushed.push({ ref: pushNewBranch(main, remote, snapshotName, snapshotSha), sha: snapshotSha, snapshot: true });
    }
    // The branch itself: pushed when origin holds none of its commits and the push is a fast-forward.
    // A tip already in origin's default branch needs no branch of its own.
    const remoteBranch = remoteSha(main, remote, branch);
    if (defaultRefs(main).some((ref) => ref.startsWith('refs/remotes/') && contains(main, tip, ref))) {
      /* merged and on origin */
    } else if (remoteBranch === tip || (remoteBranch && hasCommit(main, remoteBranch) && contains(main, tip, remoteBranch))) {
      pushed.push({ ref: branch, sha: remoteBranch, branch: true });
    } else if (!remoteBranch || (hasCommit(main, remoteBranch) && contains(main, remoteBranch, tip))) {
      gitNetwork(main, ['push', '--no-verify', remote, `${tip}:refs/heads/${branch}`]);
      if (remoteSha(main, remote, branch) !== tip) throw new Error(`${remote} does not show ${branch} at ${tip.slice(0, 7)} after the push`);
      pushed.push({ ref: branch, sha: tip, branch: true });
    } else if (!pushed.some((item) => item.snapshot)) {
      pushed.push({ ref: pushNewBranch(main, remote, snapshotName, tip), sha: tip, snapshot: true });
    }
    const device = fs.lstatSync(quarantine).dev;
    for (const root of check.disposableRoots) verifyDisposable(path.join(quarantine, root), device);
    git(main, ['worktree', 'remove', quarantine]);
  } catch (error) {
    if (snapshotBranch && fs.existsSync(quarantine)) {
      // Put the worktree back as it was: same branch, same files, nothing staged by us.
      try {
        git(quarantine, ['symbolic-ref', 'HEAD', entry.branch]);
        git(quarantine, ['reset', '-q', '--mixed', tip]);
        git(main, ['branch', '-D', '--', snapshotBranch]);
        // The abandoned snapshot commit would otherwise sit only in the HEAD reflog, which keeps the worktree from ever retiring.
        git(quarantine, ['reflog', 'expire', '--expire=never', '--expire-unreachable=now', 'HEAD']);
      } catch { /* the next run sees a clean worktree on the snapshot branch and retries */ }
    }
    if (fs.existsSync(quarantine)) git(main, ['worktree', 'move', quarantine, entry.path]);
    throw error;
  }
  // Local branches go only when origin holds their commits and their reflog names nothing else.
  const deleted = [];
  const onBranch = pushed.find((item) => item.branch);
  const reflogCommits = () => { try { return git(main, ['reflog', 'show', '--format=%H', `refs/heads/${branch}`]).split('\n').filter(Boolean); } catch { return []; } };
  const tracked = git(main, ['for-each-ref', '--format=%(upstream:short)', 'refs/heads/']).split('\n');
  if (snapshotBranch) { try { git(main, ['branch', '-D', '--', snapshotBranch]); deleted.push(snapshotBranch); } catch { /* kept */ } }
  if (onBranch && !tracked.includes(branch) && git(main, ['rev-parse', `refs/heads/${branch}`]).trim() === tip
    && reflogCommits().every((commit) => hasCommit(main, commit) && contains(main, commit, onBranch.sha))) {
    try { git(main, ['branch', '-D', '--', branch]); deleted.push(branch); } catch { /* kept */ }
  }
  return {
    outcome: 'retired',
    retired: {
      branch, sha: tip, remote, pushed: pushed.map(({ ref, sha }) => ({ ref, sha })),
      // A snapshot holds work no default branch has, so the branch counts as unmerged even when its tip landed.
      merged: !pushed.some((item) => item.snapshot) && defaultRefs(main).some((ref) => contains(main, tip, ref)),
      localBranchDeleted: deleted.includes(branch),
    },
    recovery: `git -C ${shellQuote(main)} fetch ${remote} ${shellQuote(pushed.find((item) => item.snapshot)?.ref ?? branch)} && git -C ${shellQuote(main)} worktree add -b ${shellQuote(`${branch}-restored`)} -- ${shellQuote(entry.path)} FETCH_HEAD`,
  };
}

// Moves worktrees left in quarantine by an interrupted sweep back to their original path.
function restoreQuarantined(repositories) {
  const restored = [];
  for (const repository of repositories) {
    for (const entry of repository.linked) {
      const match = QUARANTINE.exec(path.basename(entry.path));
      if (!match || processStart(Number(match[2])) === match[3]) continue;
      const original = path.join(path.dirname(entry.path), match[1]);
      if (fs.existsSync(original)) { restored.push({ path: entry.path, outcome: `left in place: ${original} exists` }); continue; }
      try {
        git(repository.main, ['worktree', 'move', entry.path, original]);
        restored.push({ path: original, outcome: `restored from ${entry.path}` });
      } catch (error) {
        restored.push({ path: entry.path, outcome: `failed: ${String(error.stderr || error.message).trim().split('\n')[0]}` });
      }
    }
  }
  return restored;
}

function applyActions(options, repositories, results) {
  const entries = new Map(repositories.flatMap((repository) => repository.linked.map((entry) => [entry.path, { repository, entry }])));
  for (const result of results) {
    if (result.action === 'none') continue;
    const { repository, entry } = entries.get(result.path);
    try {
      const current = reassess(options, repository, entry);
      if (current.action !== result.action) {
        result.outcome = `skipped: now ${current.state} (${current.reason})`;
      } else if (result.action === 'remove') {
        result.outcome = removeWorktree(options, repository, entry);
        if (result.outcome === 'removed') result.recovery = `git -C ${shellQuote(repository.main)} worktree add -- ${shellQuote(result.path)} ${shellQuote(result.branch)}`;
      } else if (result.action === 'retire') {
        Object.assign(result, retireWorktree(options, repository, entry));
      } else {
        result.reclaimedBytes = 0;
        const done = [];
        for (const root of current.cacheRoots) {
          const again = reassess(options, repository, entry);
          if (again.action !== 'reclaim-cache' || !again.cacheRoots.includes(root)) break;
          result.reclaimedBytes += reclaimCache(result.path, root, options.now - options.cooldownMs);
          done.push(root);
        }
        result.outcome = done.length === current.cacheRoots.length ? `reclaimed ${done.join(', ')}` : `skipped: changed after reclaiming ${done.join(', ') || 'nothing'}`;
      }
    } catch (error) {
      result.outcome = outcomeOf(error);
    }
  }
}

function acquireLock(reportDir) {
  const lock = path.join(reportDir, 'sweep.lock');
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, start: processStart(process.pid) }), { flag: 'wx', mode: 0o600 });
      return () => fs.rmSync(lock, { force: true });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let holder = {};
      try { holder = JSON.parse(fs.readFileSync(lock, 'utf8')); } catch { /* torn write */ }
      if (holder.start && processStart(holder.pid) === holder.start) throw new Error(`Another sweep (pid ${holder.pid}) is running.`);
      fs.rmSync(lock, { force: true });
    }
  }
  throw new Error('Could not take the sweep lock.');
}

function writeReport(reportDir, report) {
  const name = `${report.startedAt.replace(/[:.]/g, '-')}.json`;
  const body = JSON.stringify(report, null, 1);
  fs.writeFileSync(path.join(reportDir, name), body, { mode: 0o600 });
  fs.writeFileSync(path.join(reportDir, 'latest.json.tmp'), body, { mode: 0o600 });
  fs.renameSync(path.join(reportDir, 'latest.json.tmp'), path.join(reportDir, 'latest.json'));
  const old = fs.readdirSync(reportDir).filter((file) => /^\d{4}-.*\.json$/.test(file)).sort().slice(0, -REPORTS_KEPT);
  for (const file of old) fs.rmSync(path.join(reportDir, file), { force: true });
  return path.join(reportDir, name);
}

// `onQuarantine` lets tests act inside the window between quarantine and the final check.
// Scratch roots and Docker are opt-in, so a library caller never touches the host's /tmp or Docker by default.
export function runSweep({ configPath, reportDir, summaryPath, apply = false, repoFilter = [], now = Date.now(), cooldownHours = DEFAULT_COOLDOWN_HOURS, onQuarantine, onBranchDelete, scratchRoots = [], docker } = {}) {
  const startedAt = new Date().toISOString();
  const config = loadConsoleConfig(configPath);
  const directory = expandHome(reportDir ?? '~/.local/share/agent-console/worktree-sweep');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const release = acquireLock(directory);
  try {
    const options = { ...config, now, cooldownMs: cooldownHours * HOUR, onQuarantine, onBranchDelete };
    const filters = repoFilter.map((value) => realpathOrSelf(expandHome(value)));
    const scope = () => discoverRepositories(config.repoPaths)
      .filter((repository) => !filters.length || filters.includes(realpathOrSelf(repository.main)));
    let repositories = scope();
    const restored = apply ? restoreQuarantined(repositories) : [];
    if (restored.length) repositories = scope();
    const signals = gatherSignals(options, new Set(repositories.flatMap((repository) => repository.linked.map((entry) => entry.path))));
    const results = repositories.flatMap((repository) => repository.linked.map((entry) => assess(options, repository, entry, signals)));
    const branches = repositories.flatMap((repository) => assessBranches(options, repository));
    for (const item of branches) if (item.state === 'error') item.outcome = `failed: ${item.reason}`;
    const usable = signals.snapshot.ok && signals.scan.complete;
    if (apply && usable) {
      applyActions(options, repositories, results);
      applyBranchActions(options, repositories, branches);
    }
    const scratch = sweepScratch(scratchRoots.map((root) => realpathOrSelf(expandHome(root))), signals.scan, options, apply && usable);
    const report = {
      startedAt: new Date(now).toISOString(), apply, cooldownHours, usable,
      consoleState: signals.snapshot.ok ? `schema ${signals.snapshot.version}` : signals.snapshot.reason,
      processVisibility: signals.scan.complete ? 'complete' : `incomplete: ${signals.scan.hidden.slice(0, 5).join(', ')}`,
      restored, worktrees: results, scratch,
      retiredUnmerged: results.filter((item) => item.outcome === 'retired' && !item.retired.merged).map((item) => ({ main: item.main, path: item.path, ...item.retired })),
      branches: branches.map(({ main, branch, sha, committedAt, state, action, reason, witness, outcome, recovery }) => ({ main, branch, sha, committedAt, state, action, reason, witness, outcome, recovery })),
      docker: docker ? sweepDocker(docker, options, apply && usable) : { available: false, reason: 'not requested', volumes: [] },
    };
    report.file = writeReport(directory, report);
    if (report.retiredUnmerged.length) {
      // Reports rotate after 72 runs; this ledger lists every retired branch still awaiting a merge-or-drop decision.
      fs.appendFileSync(path.join(directory, 'retired-unmerged.jsonl'), report.retiredUnmerged.map((item) => `${JSON.stringify({ at: report.startedAt, report: report.file, ...item })}\n`).join(''));
    }
    if (summaryPath) writeSummary(summaryPath, report, startedAt);
    return report;
  } finally { release(); }
}

export function summarize(report) {
  const lines = [`Worktree sweep ${report.apply ? '(apply)' : '(dry run)'} at ${report.startedAt}; Console: ${report.consoleState}; processes: ${report.processVisibility}`];
  const counts = new Map();
  for (const item of report.worktrees) counts.set(item.state, (counts.get(item.state) ?? 0) + 1);
  lines.push(`${report.worktrees.length} linked worktrees: ${[...counts].map(([state, count]) => `${state} ${count}`).join(', ')}`);
  const planned = report.worktrees.filter((item) => item.action !== 'none');
  lines.push(`Planned: retire ${planned.filter((item) => item.action === 'retire').length} (push, then remove), remove ${planned.filter((item) => item.action === 'remove').length}, reclaim caches in ${planned.filter((item) => item.action === 'reclaim-cache').length}`);
  const deletable = report.branches.filter((item) => item.action === 'delete');
  lines.push(`${report.branches.length} local branches: delete ${deletable.filter((item) => item.state === 'landed').length} landed and ${deletable.filter((item) => item.state === 'snapshot-expired').length} expired snapshots; keep ${report.branches.filter((item) => item.state === 'unlanded').length} unlanded and ${report.branches.filter((item) => item.state === 'snapshot').length} snapshots`);
  lines.push(`Tagged scratch directories: ${report.scratch.length}, idle ${report.scratch.filter((item) => item.action === 'reclaim-cache').length}, protected ${report.scratch.filter((item) => item.state === 'protected').length}`);
  lines.push(report.docker.available
    ? `Docker: ${report.docker.volumes.filter((item) => item.action === 'remove').length} orphaned anonymous volumes of ${report.docker.volumes.length} unused; build cache: ${report.docker.buildCache.outcome ?? report.docker.buildCache.action}`
    : `Docker: skipped (${report.docker.reason})`);
  if (report.apply) {
    const bytes = report.worktrees.reduce((sum, item) => sum + (item.reclaimedBytes ?? 0), 0);
    const scratchBytes = report.scratch.reduce((sum, item) => sum + (item.reclaimedBytes ?? 0), 0);
    const items = allItems(report);
    const failed = items.filter((item) => item.outcome?.startsWith('failed'));
    lines.push(`Done: removed ${report.worktrees.filter((item) => item.outcome === 'removed').length}, deleted branches ${report.branches.filter((item) => item.outcome === 'deleted').length}, cache GB freed ${(bytes / 1e9).toFixed(1)} in worktrees and ${(scratchBytes / 1e9).toFixed(1)} in scratch, Docker volumes removed ${report.docker.volumes.filter((item) => item.outcome === 'removed').length}, skipped on recheck ${items.filter((item) => item.outcome?.startsWith('skipped')).length}, failed ${failed.length}`);
    lines.push(`Retired ${report.worktrees.filter((item) => item.outcome === 'retired').length} finished worktrees after pushing them to origin; ${report.retiredUnmerged.length} branches are not in the default branch and need a merge-or-drop decision`);
    for (const item of report.retiredUnmerged) lines.push(`  UNMERGED ${item.main} ${item.branch} (${item.sha.slice(0, 7)}) on ${item.remote}: ${item.pushed.map((ref) => ref.ref).join(', ')}`);
    for (const item of failed) lines.push(`  FAILED ${item.path ?? item.name ?? `${item.main} ${item.branch ?? 'branches'}`}: ${item.outcome}`);
    for (const item of items.filter((entry) => entry.outcome?.startsWith('refused'))) lines.push(`  REFUSED ${item.path}: ${item.outcome}`);
    for (const item of report.restored) lines.push(`  QUARANTINE ${item.path}: ${item.outcome}`);
  }
  if (!report.usable) lines.push('No changes are allowed while Console state or process visibility is unavailable.');
  lines.push(`Report: ${report.file}`);
  return lines.join('\n');
}

// Every acted-on item: worktrees, quarantine restorations, scratch caches, Docker volumes and build cache.
const allItems = (report) => [...report.worktrees, ...report.restored, ...report.scratch, ...report.branches, ...report.docker.volumes,
  ...(report.docker.buildCache?.outcome ? [{ name: 'Docker build cache', ...report.docker.buildCache }] : [])];

// Scheduler summary: one JSON object for Waltium Control.
function writeSummary(file, report, startedAt) {
  const items = report.worktrees;
  const removed = items.filter((item) => item.outcome === 'removed').length;
  const retired = items.filter((item) => item.outcome === 'retired').length;
  const reclaimed = [...items, ...report.scratch].reduce((sum, item) => sum + (item.reclaimedBytes ?? 0), 0);
  const gb = (reclaimed / 1e9).toFixed(1);
  const volumes = report.docker.volumes.filter((item) => item.outcome === 'removed').length;
  const deleted = report.branches.filter((item) => item.outcome === 'deleted');
  const landed = deleted.filter((item) => item.state === 'landed').length;
  const snapshots = deleted.length - landed;
  const failed = allItems(report).filter((item) => item.outcome?.startsWith('failed'));
  const refused = [...items, ...report.scratch].filter((item) => item.outcome?.startsWith('refused'));
  const protectedScratch = report.scratch.filter((item) => item.state === 'protected').length;
  const protectedSummary = protectedScratch
    ? `It kept ${protectedScratch} tagged virtual environment${protectedScratch === 1 ? '' : 's'}. ` : '';
  const kept = items.filter((item) => ['dirty', 'local-files', 'unreleased', 'detached', 'git-operation', 'private-git-state', 'reflog-only-commits', 'hidden-index'].includes(item.state)).length;
  const status = !report.usable || failed.length ? 'failed' : 'updated';
  const dashboard = report.usable
    ? `Removed ${removed} idle worktrees, retired ${retired} finished worktrees (${report.retiredUnmerged.length} with unmerged branches pushed to origin), ${landed} landed branches, ${snapshots} expired snapshot branches and ${volumes} orphaned Docker volumes and freed ${gb} GB of build caches; ${kept} worktrees kept for unsaved or unique content${failed.length ? `; ${failed.length} failed` : ''}.`
    : `Changed nothing: ${report.consoleState.startsWith('schema') ? `process visibility ${report.processVisibility}` : report.consoleState}`;
  const summary = {
    job_key: process.env.WALTIUM_JOB_KEY ?? null, run_id: process.env.WALTIUM_RUN_ID ?? null,
    started_at: startedAt, finished_at: new Date().toISOString(), status, dashboard_summary: dashboard,
    plain_english_summary: `${dashboard} The sweep checked ${items.length} agent worktrees across Console repositories and ${report.scratch.length} tagged directories in scratch space such as /tmp. ${protectedSummary}It deletes a local branch only after 24 idle hours when its commits are already in a kept branch (the default branch, a remote branch, a tag or a checked-out branch) and its reflog holds nothing else, and it deletes snapshot branches once their base reaches the default branch or after ${SNAPSHOT_EXPIRY_DAYS} days; ${report.branches.filter((item) => item.state === 'unlanded').length} branches with unlanded commits stay. A worktree held only by finished assignments is retired: uncommitted work goes to a pushed snapshot branch and unpushed commits are pushed before the directory is removed, and each unmerged branch is listed for a merge-or-drop decision. It never deletes ignored local files, unpushed work or a worktree a live or disconnected session can still use, and it never pushes from repositories Bryan manages by hand. Docker: ${report.docker.available ? `${volumes} anonymous volumes no container used were removed and build cache unused for a week was ${report.docker.buildCache.outcome ?? 'left'}` : `skipped (${report.docker.reason})`}. ${refused.length ? `Safety checks blocked ${refused.length} planned cache deletions. ` : ''}The full report is ${report.file}.`,
    llm_usage: { provider: null, models: [], input_tokens: 0, output_tokens: 0, total_tokens: 0 },
    targets: [
      ...failed.map((item) => ({ path: item.path ?? item.name ?? `${item.main} ${item.branch ?? 'branches'}`, status: 'failed', plain_english_summary: item.outcome })),
      ...refused.map((item) => ({ path: item.path, status: 'refused', plain_english_summary: item.outcome })),
    ],
    issues: failed.map((item) => `${item.path ?? item.name ?? `${item.main} ${item.branch ?? 'branches'}`}: ${item.outcome}`), follow_up: [...refused.map((item) => `${item.path}: ${item.outcome}`), ...report.retiredUnmerged.map((item) => `Retired but unmerged: ${item.main} ${item.branch} is on ${item.remote} as ${item.pushed.map((ref) => ref.ref).join(', ')}; merge to main or drop it.`)],
    report_file: report.file,
  };
  fs.writeFileSync(file, `${JSON.stringify(summary, null, 1)}\n`);
}

function main(argv) {
  const [command, ...rest] = argv;
  if (!['status', 'sweep'].includes(command)) {
    process.stderr.write('Usage: worktree-sweep.mjs status|sweep [--apply] [--json] [--repo <path>]... [--config <file>] [--report-dir <dir>] [--summary-path <file>]\n');
    return 64;
  }
  const options = { repoFilter: [] };
  let json = false;
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index];
    if (flag === '--apply' && command === 'sweep') options.apply = true;
    else if (flag === '--json') json = true;
    else if (flag === '--repo') options.repoFilter.push(rest[++index]);
    else if (flag === '--config') options.configPath = rest[++index];
    else if (flag === '--report-dir') options.reportDir = rest[++index];
    else if (flag === '--summary-path') options.summaryPath = rest[++index];
    else { process.stderr.write(`Unknown option ${flag}\n`); return 64; }
  }
  const report = runSweep({ ...options, scratchRoots: [...new Set([os.tmpdir(), '/tmp'].map(realpathOrSelf))], docker: realDocker });
  process.stdout.write(`${json ? JSON.stringify(report, null, 1) : summarize(report)}\n`);
  if (!report.usable) return 2;
  return allItems(report).some((item) => item.outcome?.startsWith('failed')) ? 1 : 0;
}

if (process.argv[1] && realpathOrSelf(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
