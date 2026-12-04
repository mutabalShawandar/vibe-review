import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GitChangeProvider } from '../src/changes/GitChangeProvider';
import { GitSnapshot } from '../src/changes/GitSnapshot';
import { SnapshotIndexCache } from '../src/changes/SnapshotIndexCache';
import { runGit } from '../src/workspace/git';

// These tests run real git in a throwaway repository.
let dir: string;
const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t.t', '-c', 'user.name=t', ...args], { cwd: dir, stdio: 'pipe' });
const write = (file: string, content: string) => writeFileSync(path.join(dir, file), content);

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'vibe-review-'));
  git('init', '-q');
});
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));

describe('GitChangeProvider', () => {
  it('reports staged files in a repository with no commits yet', async () => {
    write('a.ts', 'one\ntwo\n');
    git('add', 'a.ts');

    const changes = await new GitChangeProvider(dir).getChanges();
    expect(changes).toEqual([{ path: 'a.ts', kind: 'added', ranges: [{ start: 1, end: 2 }] }]);
  });

  it('reports edits to tracked files and new untracked files', async () => {
    write('a.ts', 'one\ntwo\n');
    git('add', 'a.ts');
    git('commit', '-q', '-m', 'init');
    write('a.ts', 'one\nTWO\n');
    write('b.ts', 'new');

    const changes = await new GitChangeProvider(dir).getChanges();
    expect(changes).toEqual([
      { path: 'a.ts', kind: 'modified', ranges: [{ start: 2, end: 2 }] },
      { path: 'b.ts', kind: 'added', ranges: [{ start: 1, end: 1 }] },
    ]);
  });

  it('returns untracked files with non-ASCII names unchanged', async () => {
    write('café.ts', 'x\n');

    const changes = await new GitChangeProvider(dir).getChanges();
    expect(changes.map((c) => c.path)).toEqual(['café.ts']);
    expect(changes[0].ranges).toEqual([{ start: 1, end: 1 }]);
  });

  it('keeps all changes when an untracked symlink points nowhere', async (ctx) => {
    try {
      symlinkSync('missing-target', path.join(dir, 'broken-link'));
    } catch {
      ctx.skip(); // creating symlinks needs special rights on Windows
    }
    write('b.ts', 'new\n');

    const changes = await new GitChangeProvider(dir).getChanges();
    expect(changes.map((c) => c.path).sort()).toEqual(['b.ts', 'broken-link']);
    expect(changes.find((c) => c.path === 'broken-link')?.ranges).toEqual([]);
  });

  it('rethrows when the folder is not a git repository', async () => {
    const outside = mkdtempSync(path.join(tmpdir(), 'vibe-review-nogit-'));
    try {
      await expect(new GitChangeProvider(outside).getChanges()).rejects.toThrow();
    } finally {
      try {
        rmSync(outside, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        // best-effort cleanup of an empty temp folder; Windows may briefly lock it
      }
    }
  });
});

describe('GitChangeProvider against a snapshot', () => {
  // Same repository setup as above, plus helpers for files in subfolders, deletions and
  // checking that the user's state is left alone.
  const writeDeep = (file: string, content: string) => {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), content);
  };
  const remove = (file: string) => unlinkSync(path.join(dir, file));
  /**
   * Each test gets its own index cache, made inside its own folder (`cacheParent`), so
   * what the cache leaves behind can be checked exactly and never mixes with temporary
   * folders made at the same time by other test files. `gitCalls` records every git
   * command the cache starts, to see which work was skipped.
   */
  let cacheParent: string;
  let cache: SnapshotIndexCache;
  let gitCalls: string[][];
  const newCache = (maxEntries?: number) =>
    new SnapshotIndexCache({
      maxEntries,
      parentDir: cacheParent,
      run: (cwd, args, options) => {
        gitCalls.push(args);
        return runGit(cwd, args, options);
      },
    });
  /** How many recorded git calls were this command, e.g. "read-tree". */
  const callsOf = (command: string) => gitCalls.filter((args) => args.includes(command)).length;
  const sinceSnapshot = (tree: string, root = dir, withCache = cache) =>
    new GitChangeProvider(root, { kind: 'tree', tree }, withCache).getChanges();
  /** The folders of the kept indexes, one per snapshot tree. */
  const keptIndexes = async () => {
    const folder = await cache.folderPath();
    return folder && existsSync(folder) ? readdirSync(folder) : [];
  };
  /** Sorted by path, so tests do not depend on the order git lists things in. */
  const byPath = (changes: { path: string }[]) => [...changes].sort((a, b) => a.path.localeCompare(b.path));
  const indexBytes = () => {
    const file = path.join(dir, '.git', 'index');
    return existsSync(file) ? readFileSync(file) : undefined;
  };
  /** --no-optional-locks: reading the status must not itself rewrite the index. */
  const status = () => git('--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all').toString();
  beforeEach(() => {
    // Byte-exact line endings on Windows, so line numbers are about our code only.
    git('config', 'core.autocrlf', 'false');
    cacheParent = mkdtempSync(path.join(tmpdir(), 'vibe-review-cache-test-'));
    gitCalls = [];
    cache = newCache();
  });
  afterEach(async () => {
    await cache.dispose();
    rmSync(cacheParent, { recursive: true, force: true, maxRetries: 3 });
  });

  it('reports only the edits, new files and deletions made after the snapshot', async () => {
    write('.gitignore', '*.log\n');
    write('tracked.ts', 'one\ntwo\nthree\nfour\n');
    write('gone.ts', 'a\nb\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'init');
    // Before the snapshot: an edit to a tracked file and two files the user never added.
    write('tracked.ts', 'ONE\ntwo\nthree\nfour\n');
    write('loose.ts', 'loose\n');
    write('loose-edited.ts', 'x\ny\nz\n');
    const { tree } = await new GitSnapshot(dir).take();

    // After the snapshot.
    write('tracked.ts', 'ONE\ntwo\nthree\nFOUR\n'); // line 4 only; line 1 was before
    write('loose-edited.ts', 'x\nY\nz\n'); // untracked in the user's index, edited after
    write('fresh.ts', 'new\nfile\n');
    write('debug.log', 'ignored\n');
    remove('gone.ts');

    expect(byPath(await sinceSnapshot(tree))).toEqual([
      // A deleted file is reported as the HEAD diff reports it: the line before the cut.
      { path: 'fresh.ts', kind: 'added', ranges: [{ start: 1, end: 2 }] },
      { path: 'gone.ts', kind: 'deleted', ranges: [{ start: 1, end: 1 }] },
      { path: 'loose-edited.ts', kind: 'modified', ranges: [{ start: 2, end: 2 }] },
      { path: 'tracked.ts', kind: 'modified', ranges: [{ start: 4, end: 4 }] },
    ]);
    // Same deletion shape as against HEAD, which also still sees the pre-snapshot edit.
    expect((await new GitChangeProvider(dir).getChanges()).find((c) => c.path === 'gone.ts')).toEqual({
      path: 'gone.ts',
      kind: 'deleted',
      ranges: [{ start: 1, end: 1 }],
    });
  });

  it('returns nothing when nothing changed since the snapshot', async () => {
    write('tracked.ts', 'one\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'init');
    write('tracked.ts', 'edited before\n');
    write('loose.ts', 'never added\n');
    const { tree } = await new GitSnapshot(dir).take();

    expect(await sinceSnapshot(tree)).toEqual([]);
  });

  it('only reports the workspace subfolder, with paths relative to it', async () => {
    writeDeep('app/inside.ts', 'a\nb\n');
    writeDeep('app/gone.ts', 'x\n');
    writeDeep('other/outside.ts', 'o\n');
    write('root.ts', 'r\n');
    // Works without any commit at all: the snapshot is the only baseline.
    const { tree } = await new GitSnapshot(path.join(dir, 'app')).take();

    writeDeep('app/inside.ts', 'a\nB\n');
    writeDeep('app/sub/new.ts', 'n\n');
    remove('app/gone.ts');
    writeDeep('other/outside.ts', 'changed\n');
    writeDeep('other/new.ts', 'n\n');
    write('root.ts', 'changed\n');

    expect(byPath(await sinceSnapshot(tree, path.join(dir, 'app')))).toEqual([
      { path: 'gone.ts', kind: 'deleted', ranges: [{ start: 1, end: 1 }] },
      { path: 'inside.ts', kind: 'modified', ranges: [{ start: 2, end: 2 }] },
      { path: 'sub/new.ts', kind: 'added', ranges: [{ start: 1, end: 1 }] },
    ]);
  });

  it("leaves the user's index and status alone and removes its temporary index", async () => {
    write('a.ts', 'committed\n');
    write('b.ts', 'b\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'init');
    // A staged edit, an untracked file: things a careless diff could disturb.
    write('a.ts', 'staged\n');
    git('add', 'a.ts');
    write('loose.ts', 'loose\n');
    const { tree } = await new GitSnapshot(dir).take();
    write('a.ts', 'after\n');
    write('later.ts', 'later\n');
    remove('b.ts');

    git('status'); // let git settle any pending index refresh first, so the check is fair
    const indexBefore = indexBytes();
    const statusBefore = status();

    const expected = ['modified a.ts', 'deleted b.ts', 'added later.ts'];
    // Twice: the first call builds the kept index, the second reuses it.
    for (let call = 0; call < 2; call++) {
      expect(byPath(await sinceSnapshot(tree)).map((c) => `${c.kind} ${c.path}`)).toEqual(expected);
    }
    expect(indexBytes()).toEqual(indexBefore);
    expect(status()).toBe(statusBefore);

    // The only thing left is the cache folder, and dispose removes it too.
    expect(readdirSync(cacheParent)).toHaveLength(1);
    await cache.dispose();
    expect(readdirSync(cacheParent)).toEqual([]);
  });

  it('rejects anything that is not a full object id, and cleans up when git fails', async () => {
    write('a.ts', 'a\n');

    await expect(sinceSnapshot('--output=x')).rejects.toThrow(/Not a git tree id/);
    await expect(sinceSnapshot('HEAD')).rejects.toThrow(/Not a git tree id/);
    // Well formed but not in the repository: git fails in the kept index and again in the
    // one-shot fallback, so git's error reaches the caller, and both are cleaned up.
    await expect(sinceSnapshot('0'.repeat(40))).rejects.toThrow();
    await cache.idle();
    expect(await keptIndexes()).toEqual([]);
    await cache.dispose();
    expect(readdirSync(cacheParent)).toEqual([]);
  });


  describe('kept index', () => {
    /** A file plus a snapshot of it, the starting point of every test below. */
    const snapshotOf = async (content = 'one\ntwo\n') => {
      write('a.ts', content);
      return (await new GitSnapshot(dir).take()).tree;
    };
    const lineTwoEdited = [{ path: 'a.ts', kind: 'modified', ranges: [{ start: 2, end: 2 }] }];

    it('reuses the index: the second call skips read-tree, and later edits are seen', async () => {
      const tree = await snapshotOf();
      write('a.ts', 'one\nTWO\n');

      const first = await sinceSnapshot(tree);
      const second = await sinceSnapshot(tree);
      expect(first).toEqual(lineTwoEdited);
      expect(second).toEqual(first);

      write('a.ts', 'ONE\nTWO\n');
      write('b.ts', 'new\n');
      expect(byPath(await sinceSnapshot(tree))).toEqual([
        { path: 'a.ts', kind: 'modified', ranges: [{ start: 1, end: 2 }] },
        { path: 'b.ts', kind: 'added', ranges: [{ start: 1, end: 1 }] },
      ]);
      // Filled once, refreshed on every call.
      expect(callsOf('read-tree')).toBe(1);
      expect(callsOf('update-index')).toBe(3);
      expect(await keptIndexes()).toHaveLength(1);
    });

    it('serves two calls at the same moment from one index', async () => {
      const tree = await snapshotOf();
      write('a.ts', 'one\nTWO\n');

      const results = await Promise.all([sinceSnapshot(tree), sinceSnapshot(tree)]);

      expect(results).toEqual([lineTwoEdited, lineTwoEdited]);
      expect(callsOf('read-tree')).toBe(1);
      expect(await keptIndexes()).toHaveLength(1);
    });

    it('keeps only the most recent trees and deletes the others', async () => {
      cache = newCache(1);
      const older = await snapshotOf('old\n');
      const newer = await snapshotOf('new\n');

      expect(await sinceSnapshot(older)).toEqual([{ path: 'a.ts', kind: 'modified', ranges: [{ start: 1, end: 1 }] }]);
      const [olderFolder] = await keptIndexes();
      expect(await sinceSnapshot(newer)).toEqual([]);
      await cache.idle();

      // Only the newer tree's index is left; the older one was deleted.
      const kept = await keptIndexes();
      expect(kept).toHaveLength(1);
      expect(kept).not.toContain(olderFolder);
      // Asking for the older tree again works; its index is simply built again.
      expect(await sinceSnapshot(older)).toHaveLength(1);
      expect(callsOf('read-tree')).toBe(3);
    });

    it('falls back to a fresh index when the kept one is corrupt or locked', async () => {
      write('same.ts', 'never edited\n'); // in the snapshot and unchanged since
      const tree = await snapshotOf();
      write('a.ts', 'one\nTWO\n');
      /** A file inside the folder of the (only) kept index. */
      const keptFile = async (name: string) =>
        path.join((await cache.folderPath()) ?? '', (await keptIndexes())[0], name);

      expect(await sinceSnapshot(tree)).toEqual(lineTwoEdited);
      // Corrupt the kept index: the call still gives the right answer, and the bad entry
      // is dropped (the next call builds a new one).
      writeFileSync(await keptFile('index'), 'not an index');
      expect(await sinceSnapshot(tree)).toEqual(lineTwoEdited);
      await cache.idle();
      expect(await keptIndexes()).toEqual([]);

      expect(await sinceSnapshot(tree)).toEqual(lineTwoEdited);
      // A lock file left behind (as after a crashed git). It only bites when git has to
      // write the index: here an unchanged file's timestamp moves, so the refresh must
      // store the new timestamp, cannot take the lock, and fails. Same outcome.
      writeFileSync(await keptFile('index.lock'), '');
      const minuteAgo = new Date(Date.now() - 60_000);
      utimesSync(path.join(dir, 'same.ts'), minuteAgo, minuteAgo);
      expect(await sinceSnapshot(tree)).toEqual(lineTwoEdited);
      await cache.idle();
      expect(await keptIndexes()).toEqual([]);
    });

    it('after dispose, removes its folder and keeps answering without keeping anything', async () => {
      const tree = await snapshotOf();
      write('a.ts', 'one\nTWO\n');
      expect(await sinceSnapshot(tree)).toEqual(lineTwoEdited);
      expect(readdirSync(cacheParent)).toHaveLength(1);

      await cache.dispose();
      expect(readdirSync(cacheParent)).toEqual([]);

      expect(await sinceSnapshot(tree)).toEqual(lineTwoEdited);
      expect(readdirSync(cacheParent)).toEqual([]);
    });
  });
});
