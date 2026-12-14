import fs from 'node:fs';
import path from 'node:path';

export type TranscriptWatchEvent = 'add' | 'change' | 'unlink';

export interface TranscriptDirectoryWatcherOptions {
  /** Directories watched with their subdirectories, or single files watched through their parent directory. */
  roots: string[];
  /** Subdirectory levels below a root directory that are watched; matches chokidar's `depth`. */
  depth: number;
  /** True for a directory the watcher must not descend into. */
  skipDirectory: (directory: string) => boolean;
  /** True for a file whose events are reported. */
  includeFile: (file: string) => boolean;
  onEvent: (event: TranscriptWatchEvent, file: string) => void;
  /** Called once when the host refuses a watch, typically because the user-wide inotify limit is reached. */
  onWatchLimit?: (error: NodeJS.ErrnoException, directory: string) => void;
}

interface WatchedDirectory {
  watcher: fs.FSWatcher;
  depth: number;
  /** Set when the directory is watched only for some roots inside it: names of those roots. */
  onlyNames?: Set<string>;
  files: Set<string>;
}

/**
 * Watches transcript folders with one inotify watch per directory, never per file: a directory watch
 * already reports creation, writes and removal of the files inside it. The number of watches therefore
 * tracks the number of folders, not the number of saved conversations.
 */
export class TranscriptDirectoryWatcher {
  private readonly directories = new Map<string, WatchedDirectory>();
  private closed = false;
  private limitReported = false;

  constructor(private readonly options: TranscriptDirectoryWatcherOptions) {}

  async start(): Promise<void> {
    for (const root of this.options.roots) {
      if (this.closed) return;
      if (statSafe(root)?.isDirectory()) {
        this.addTree(root, 0, false);
      } else {
        this.addRootThroughParent(root);
      }
    }
  }

  /** Number of directories currently watched; one inotify watch each. */
  get watchCount(): number {
    return this.directories.size;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const entry of this.directories.values()) entry.watcher.close();
    this.directories.clear();
  }

  /**
   * Watches a file root, or a directory root that does not exist yet, through its parent directory,
   * so an atomic replace of the file or a later creation of the directory is still seen.
   */
  private addRootThroughParent(root: string): void {
    const directory = path.dirname(root);
    const name = path.basename(root);
    const existing = this.directories.get(directory);
    if (existing) {
      existing.onlyNames?.add(name);
      if (statSafe(root)?.isFile()) existing.files.add(name);
      return;
    }
    if (!statSafe(directory)?.isDirectory()) return;
    const files = new Set<string>();
    if (statSafe(root)?.isFile()) files.add(name);
    this.watchDirectory(directory, { depth: -1, onlyNames: new Set([name]), files });
  }

  /** Watches `directory` and its subdirectories; reports files found when `reportFiles` (a directory created after start). */
  private addTree(directory: string, depth: number, reportFiles: boolean): void {
    if (this.closed || this.directories.has(directory) || this.options.skipDirectory(directory)) return;
    const files = new Set<string>();
    const entry = this.watchDirectory(directory, { depth, files });
    if (!entry) return;
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const dirent of dirents) {
      const child = path.join(directory, dirent.name);
      if (dirent.isDirectory()) {
        if (depth < this.options.depth) this.addTree(child, depth + 1, reportFiles);
      } else if (dirent.isFile() && this.options.includeFile(child)) {
        files.add(dirent.name);
        if (reportFiles) this.options.onEvent('add', child);
      }
    }
  }

  private watchDirectory(directory: string, init: Omit<WatchedDirectory, 'watcher'>): WatchedDirectory | undefined {
    let watcher: fs.FSWatcher;
    try {
      watcher = fs.watch(directory, { persistent: false }, (_eventType, filename) => {
        if (filename) this.handle(directory, filename.toString());
      });
    } catch (error) {
      this.reportWatchError(error as NodeJS.ErrnoException, directory);
      return undefined;
    }
    watcher.on('error', () => this.dropDirectory(directory));
    const entry = { ...init, watcher };
    this.directories.set(directory, entry);
    return entry;
  }

  private handle(directory: string, name: string): void {
    if (this.closed) return;
    const entry = this.directories.get(directory);
    if (!entry) return;
    if (entry.onlyNames && !entry.onlyNames.has(name)) return;
    const child = path.join(directory, name);
    const stats = statSafe(child);
    if (stats?.isDirectory()) {
      if (this.directories.has(child)) return;
      if (entry.onlyNames) {
        this.addTree(child, 0, true);
      } else if (entry.depth < this.options.depth) {
        this.addTree(child, entry.depth + 1, true);
      }
      return;
    }
    if (!stats) {
      if (this.directories.has(child)) {
        this.dropTree(child);
        return;
      }
      if (entry.files.delete(name)) this.options.onEvent('unlink', child);
      return;
    }
    if (!stats.isFile() || !this.options.includeFile(child)) return;
    if (entry.files.has(name)) {
      this.options.onEvent('change', child);
    } else {
      entry.files.add(name);
      this.options.onEvent('add', child);
    }
  }

  private dropDirectory(directory: string): void {
    const entry = this.directories.get(directory);
    if (!entry) return;
    entry.watcher.close();
    this.directories.delete(directory);
  }

  private dropTree(directory: string): void {
    const prefix = directory + path.sep;
    for (const [watched, entry] of [...this.directories]) {
      if (watched !== directory && !watched.startsWith(prefix)) continue;
      for (const name of entry.files) this.options.onEvent('unlink', path.join(watched, name));
      this.dropDirectory(watched);
    }
  }

  private reportWatchError(error: NodeJS.ErrnoException, directory: string): void {
    if (error.code !== 'ENOSPC' && error.code !== 'EMFILE') return;
    if (this.limitReported) return;
    this.limitReported = true;
    this.options.onWatchLimit?.(error, directory);
  }
}

function statSafe(target: string): fs.Stats | undefined {
  try {
    return fs.statSync(target);
  } catch {
    return undefined;
  }
}
