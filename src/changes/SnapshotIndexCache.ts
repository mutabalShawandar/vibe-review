import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { runGit } from '../workspace/git';
import { type GitRunner, TEMP_INDEX_DIR_PREFIX, type TempIndex, tempIndexAt, withTempIndex } from './tempIndex';

/** Settings for a cache. All optional; the defaults are what the extension uses. */
export interface SnapshotIndexCacheOptions {
  /** How many snapshot indexes to keep at once. Older ones are deleted. Default 4. */
  maxEntries?: number;
  /** Where the cache folder is made. Default: the system temp folder. */
  parentDir?: string;
  /** What starts git. Default runGit; tests pass a wrapper that records the calls. */
  run?: GitRunner;
}

/** One kept index file: the snapshot `tree` of the repository at `top`. */
interface Entry {
  /** Map key, so the entry can check whether it is still the one in the map. */
  key: string;
  /** Folder of its own inside the cache folder; holds `index` and git's `index.lock`. */
  folder: string;
  /** True once `git read-tree` filled the index. Until then the file may not exist. */
  filled: boolean;
  /**
   * The tail of the queue of work on this index. Each new job waits for it, so only one
   * git process uses the file at a time. It never rejects (errors are caught).
   */
  queue: Promise<unknown>;
}

/**
 * Keeps a private git index per snapshot, so comparing with a snapshot again is cheap.
 *
 * Why: comparing the working tree with a snapshot needs an index that describes the
 * snapshot (see GitChangeProvider). Building one means `git read-tree` and then
 * `git update-index --refresh`, which hashes every file, because a fresh index knows no
 * file timestamps. Kept between calls, the index remembers the timestamps, so the next
 * refresh only looks at timestamps (stat) and hashes just the files that changed since.
 * Live refresh compares on every file change, so this is the common case.
 *
 * Measured on a 3000-file repository (13 MB), whole diff + list of new files, warm disk
 * cache: a new index every call took 340-1300 ms; the first cached call about the same
 * (370-1500 ms, it does the same work plus one lookup); every later call 110-270 ms.
 *
 * Safety rules, same as the one-shot path:
 *  - the user's own index is never read or written (GIT_INDEX_FILE points at our file),
 *  - nothing is written to git's object store (read-tree and refresh only read objects),
 *  - every git call gets `-c core.splitIndex=false` (TEMP_INDEX_CONFIG), so no
 *    `sharedindex.*` files appear in .git.
 *
 * The cache folder belongs to this process (a fresh mkdtemp), so two VS Code windows on
 * the same repository never share, or fight over, one index file.
 *
 * Anything going wrong with a kept file (corrupt, a lock left behind, deleted by a temp
 * cleaner) drops that entry and redoes the work through the one-shot path, so callers
 * only ever see errors the one-shot path would also give.
 */
export class SnapshotIndexCache {
  /** Kept indexes by repository top + tree id. Map order is use order: oldest first. */
  private readonly entries = new Map<string, Entry>();
  /** Repository top folder per workspace folder, looked up once (one git process saved per call). */
  private readonly tops = new Map<string, Promise<string>>();
  /** The cache folder, made on first use. A promise, so concurrent first calls share it. */
  private folder: Promise<string> | undefined;
  /** Numbers the entry folders, so a dropped entry and its replacement never share a file. */
  private nextId = 0;
  private disposed = false;
  /** Deletions of dropped entries that are still waiting for their last job. */
  private readonly dropping = new Set<Promise<unknown>>();

  private readonly maxEntries: number;
  private readonly parentDir: string;
  private readonly run: GitRunner;

  constructor(options: SnapshotIndexCacheOptions = {}) {
    this.maxEntries = Math.max(1, Math.floor(options.maxEntries ?? 4));
    this.parentDir = options.parentDir ?? tmpdir();
    this.run = options.run ?? runGit;
  }

  /**
   * Run `fn` with a private index that describes snapshot `tree`, refreshed against the
   * files on disk right now. `fn` may only read the index (diff, ls-files).
   *
   * @param cwd the workspace folder; git is run there.
   * @param tree a full tree id; the caller checks its shape.
   */
  async withSnapshotIndex<T>(cwd: string, tree: string, fn: (index: TempIndex) => Promise<T>): Promise<T> {
    if (this.disposed) {
      return this.oneShot(cwd, tree, fn);
    }
    try {
      return await this.cached(cwd, tree, fn);
    } catch {
      // Whatever went wrong, the one-shot path decides: it either works (the kept file
      // was the problem, and `cached` already dropped it) or fails with its own error,
      // which is then the honest one to show.
      return this.oneShot(cwd, tree, fn);
    }
  }

  /**
   * Delete every kept index and the cache folder. Waits for running jobs first, so no
   * git process is left writing into a folder that is being removed. After this, calls
   * still work but take the one-shot path and keep nothing.
   */
  async dispose(): Promise<void> {
    this.disposed = true;
    const entries = [...this.entries.values()];
    this.entries.clear();
    this.tops.clear();
    await Promise.all([...entries.map((entry) => entry.queue), ...this.dropping]);
    const folder = this.folder;
    this.folder = undefined;
    if (folder) {
      // The folder promise may have failed (no temp folder could be made); nothing to remove then.
      const made = await folder.catch(() => undefined);
      if (made) {
        await fs.rm(made, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  }

  /** Resolves when every queued job and every pending deletion has finished. For tests. */
  async idle(): Promise<void> {
    await Promise.all([...[...this.entries.values()].map((entry) => entry.queue), ...this.dropping]);
  }

  /** The cache folder, if one was made. For tests and diagnostics. */
  async folderPath(): Promise<string | undefined> {
    return this.folder?.catch(() => undefined);
  }

  /** The cached path: find or make the entry, then queue the job on it. */
  private async cached<T>(cwd: string, tree: string, fn: (index: TempIndex) => Promise<T>): Promise<T> {
    const top = await this.topOf(cwd);
    // Disposed while we waited: make no new folder (nothing would remove it). The
    // caller falls back to the one-shot path. Checked again below for the same reason;
    // a folder made in between is still removed, since dispose waits for it.
    if (this.disposed) {
      throw new Error('cache disposed');
    }
    const root = await this.cacheFolder();
    if (this.disposed) {
      throw new Error('cache disposed');
    }

    // From here to the queue append there is no await, so concurrent callers for the
    // same tree always find (and share) the same entry.
    const entry = this.entryFor(`${top}\0${tree}`, root);
    const job = entry.queue.then(() => this.runOnEntry(entry, cwd, tree, fn));
    entry.queue = job.catch(() => undefined);

    try {
      return await job;
    } catch (error) {
      this.drop(entry);
      throw error;
    }
  }

  /** The job itself, run when it is this entry's turn. */
  private async runOnEntry<T>(entry: Entry, cwd: string, tree: string, fn: (index: TempIndex) => Promise<T>): Promise<T> {
    const index = tempIndexAt(path.join(entry.folder, 'index'), this.run);
    if (!entry.filled) {
      // First use: describe the snapshot. Done once per entry.
      await fs.mkdir(entry.folder, { recursive: true });
      await index.git(cwd, ['read-tree', tree]);
      entry.filled = true;
    }
    // Every use: let git compare file timestamps with the ones it stored last time. Files
    // that did not change cost one stat; changed ones are hashed (no objects written).
    // -q: files that differ from the snapshot are expected and must not fail the command.
    await index.git(cwd, ['update-index', '-q', '--refresh']);
    return fn(index);
  }

  /** The entry for `key`, made if missing, and marked as most recently used. */
  private entryFor(key: string, root: string): Entry {
    let entry = this.entries.get(key);
    if (entry) {
      this.entries.delete(key); // re-inserted below, which moves it to the end (newest)
    } else {
      entry = { key, folder: path.join(root, String(this.nextId++)), filled: false, queue: Promise.resolve() };
    }
    this.entries.set(key, entry);

    // Too many: forget the least recently used ones (the first in the map).
    for (const old of this.entries.values()) {
      if (this.entries.size <= this.maxEntries) {
        break;
      }
      this.drop(old);
    }
    return entry;
  }

  /**
   * Forget an entry and delete its folder once the jobs already queued on it are done.
   * Later calls make a new entry with a new folder, so they never wait for this one.
   */
  private drop(entry: Entry): void {
    if (this.entries.get(entry.key) === entry) {
      this.entries.delete(entry.key);
    }
    const removal = entry.queue.then(() =>
      fs.rm(entry.folder, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined),
    );
    entry.queue = removal;
    this.dropping.add(removal);
    void removal.then(() => this.dropping.delete(removal));
  }

  /** Today's path, with nothing kept: a fresh index, filled and refreshed, then removed. */
  private oneShot<T>(cwd: string, tree: string, fn: (index: TempIndex) => Promise<T>): Promise<T> {
    return withTempIndex(async (index) => {
      // read-tree always loads the whole tree, wherever it runs.
      await index.git(cwd, ['read-tree', tree]);
      // read-tree leaves every entry without file timestamps, so git treats every file as
      // maybe-changed. Refreshing once records the timestamps of files whose content still
      // matches (it only hashes them). Measured on a 3000-file repository: diff + list took
      // 1.9-7.8 s without this step and 0.7-2.0 s with it, because the diff otherwise
      // unpacks every snapshot file to compare it line by line. -q: files that differ are
      // expected and must not fail the command.
      await index.git(cwd, ['update-index', '-q', '--refresh']);
      return fn(index);
    }, this.parentDir);
  }

  /** The top folder of the repository holding `cwd`. Failures are not remembered. */
  private topOf(cwd: string): Promise<string> {
    let top = this.tops.get(cwd);
    if (!top) {
      top = this.run(cwd, ['rev-parse', '--show-toplevel']).then((output) => output.trim());
      this.tops.set(cwd, top);
      top.catch(() => this.tops.delete(cwd));
    }
    return top;
  }

  /** The cache folder, made on first use. A failure is not remembered either. */
  private cacheFolder(): Promise<string> {
    if (!this.folder) {
      const made = fs.mkdtemp(path.join(this.parentDir, TEMP_INDEX_DIR_PREFIX));
      this.folder = made;
      made.catch(() => {
        if (this.folder === made) {
          this.folder = undefined;
        }
      });
    }
    return this.folder;
  }
}

/**
 * The cache the extension shares between every GitChangeProvider, since callers make a
 * new provider for each question. Disposed when the extension deactivates.
 */
export const snapshotIndexCache = new SnapshotIndexCache();
