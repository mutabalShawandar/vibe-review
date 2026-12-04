import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GitSnapshot, SNAPSHOT_REF_PREFIX } from '../src/changes/GitSnapshot';

// These tests run real git in a throwaway repository.
let dir: string;
const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t.t', '-c', 'user.name=t', '-c', 'core.quotepath=false', ...args], {
    cwd: dir,
    stdio: 'pipe',
  }).toString();
const write = (file: string, content: string) => {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), content);
};

/** Paths stored in a tree, sorted. */
const filesIn = (tree: string) =>
  git('ls-tree', '-r', '-z', '--name-only', tree)
    .split('\0')
    .filter((file) => file.length > 0)
    .sort();
/** Content of one file inside a tree. */
const contentIn = (tree: string, file: string) => git('cat-file', 'blob', `${tree}:${file}`);

/** The user's index file, byte for byte (undefined if there is none yet). */
const indexBytes = () => {
  const file = path.join(dir, '.git', 'index');
  return existsSync(file) ? readFileSync(file) : undefined;
};

/** Every file on disk outside .git, with its content. */
const workingFiles = (folder = dir, prefix = ''): Record<string, string> => {
  const result: Record<string, string> = {};
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (entry.name === '.git') {
      continue;
    }
    const relative = prefix + entry.name;
    if (entry.isDirectory()) {
      Object.assign(result, workingFiles(path.join(folder, entry.name), `${relative}/`));
    } else {
      result[relative] = readFileSync(path.join(folder, entry.name)).toString('base64');
    }
  }
  return result;
};

/**
 * Everything the user can see about their repository. --no-optional-locks stops
 * `git status` from refreshing (rewriting) the index, so reading it changes nothing.
 */
const userState = () => ({
  status: git('--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all'),
  stash: git('stash', 'list'),
  // all refs except ours: branches, tags, the stash ref
  refs: git('for-each-ref', '--format=%(refname) %(objectname)')
    .split('\n')
    .filter((line) => !line.startsWith(SNAPSHOT_REF_PREFIX))
    .join('\n'),
  head: git('symbolic-ref', '-q', 'HEAD'),
  headCommit: (() => {
    try {
      return git('rev-parse', '--verify', '--quiet', 'HEAD');
    } catch {
      return 'unborn';
    }
  })(),
  files: workingFiles(),
});

/**
 * Temporary index folders left in the system temp folder by GitSnapshot. Only this test
 * process's own (the name holds the process id), so folders of other test files running at
 * the same time, or the startup sweep deleting a crashed run's folders, cannot disturb the count.
 */
const leftoverTempIndexes = () =>
  readdirSync(tmpdir()).filter((name) => name.startsWith(`vibe-review-index-${process.pid}-`));

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'vibe-review-snap-'));
  git('init', '-q', '-b', 'main');
  // Keep line endings byte-exact on Windows, so content checks are about our code only.
  git('config', 'core.autocrlf', 'false');
});
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));

describe('GitSnapshot', () => {
  it('saves modified, new and deleted files, and skips ignored ones', async () => {
    write('.gitignore', '*.log\nbuild/\n');
    write('kept.ts', 'same\n');
    write('edited.ts', 'old\n');
    write('removed.ts', 'bye\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'init');

    write('edited.ts', 'new\n');
    write('fresh.ts', 'brand new\n');
    unlinkSync(path.join(dir, 'removed.ts'));
    write('debug.log', 'ignored\n');
    write('build/out.js', 'ignored\n');

    const snapshot = await new GitSnapshot(dir).take('test');

    expect(filesIn(snapshot.tree)).toEqual(['.gitignore', 'edited.ts', 'fresh.ts', 'kept.ts']);
    expect(contentIn(snapshot.tree, 'edited.ts')).toBe('new\n');
    expect(contentIn(snapshot.tree, 'fresh.ts')).toBe('brand new\n');
    expect(contentIn(snapshot.tree, 'kept.ts')).toBe('same\n');
  });

  it('leaves the index, status, stash, refs, HEAD and files exactly as they were', async () => {
    write('a.txt', 'committed\n');
    write('b.txt', 'b\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'init');
    git('branch', 'other');

    // Staged content A, then the file is edited again on disk to B.
    write('a.txt', 'A\n');
    git('add', 'a.txt');
    write('a.txt', 'B\n');
    // Plus an unstaged edit, an untracked file and a deleted tracked file.
    write('new.txt', 'untracked\n');
    unlinkSync(path.join(dir, 'b.txt'));

    // Let git settle any pending index refresh first, so the comparison below is fair.
    git('status');
    const indexBefore = indexBytes();
    const before = userState();

    const snapshot = await new GitSnapshot(dir).take('check');

    expect(indexBytes()).toEqual(indexBefore);
    expect(userState()).toEqual(before);
    // The index still holds A; the snapshot holds what is on disk, B.
    expect(git('cat-file', 'blob', ':a.txt')).toBe('A\n');
    expect(contentIn(snapshot.tree, 'a.txt')).toBe('B\n');
    expect(filesIn(snapshot.tree)).toEqual(['a.txt', 'new.txt']);
    // The snapshot commit sits on top of HEAD but HEAD did not move.
    expect(git('rev-parse', `${snapshot.commit}^`).trim()).toBe(before.headCommit.trim());
  });

  it('leaves no new files in .git when the repository uses a split index', async () => {
    git('config', 'core.splitIndex', 'true');
    write('a.txt', 'committed\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'init');
    git('update-index', '--split-index');
    write('a.txt', 'A\n');
    git('add', 'a.txt');
    write('a.txt', 'B\n');
    write('new.txt', 'untracked\n');
    // The user's index really is split: its shared part lives next to it in .git.
    const gitEntries = () => readdirSync(path.join(dir, '.git')).sort();
    expect(gitEntries().some((name) => name.startsWith('sharedindex.'))).toBe(true);

    git('status');
    const entriesBefore = gitEntries();
    const indexBefore = indexBytes();
    const before = userState();

    const snapshot = await new GitSnapshot(dir).take();

    expect(gitEntries()).toEqual(entriesBefore);
    expect(indexBytes()).toEqual(indexBefore);
    expect(userState()).toEqual(before);
    expect(git('cat-file', 'blob', ':a.txt')).toBe('A\n');
    expect(filesIn(snapshot.tree)).toEqual(['a.txt', 'new.txt']);
    expect(contentIn(snapshot.tree, 'a.txt')).toBe('B\n');
    expect(contentIn(snapshot.tree, 'new.txt')).toBe('untracked\n');
  });

  it('works in a repository with no commits yet', async () => {
    write('staged.txt', 'staged\n');
    git('add', 'staged.txt');
    write('loose.txt', 'loose\n');
    const indexBefore = indexBytes();
    const before = userState();

    const snapshot = await new GitSnapshot(dir).take('first');

    expect(filesIn(snapshot.tree)).toEqual(['loose.txt', 'staged.txt']);
    // No parent commit: the cat-file output has no "parent" line.
    expect(git('cat-file', '-p', snapshot.commit)).not.toMatch(/^parent /m);
    expect(indexBytes()).toEqual(indexBefore);
    expect(userState()).toEqual(before);
  });

  it('works in a brand-new repository without an index file', async () => {
    write('only.txt', 'x\n');
    expect(indexBytes()).toBeUndefined();

    const snapshot = await new GitSnapshot(dir).take();

    expect(filesIn(snapshot.tree)).toEqual(['only.txt']);
    expect(indexBytes()).toBeUndefined(); // still no index: we never created the user's one
    expect(snapshot.label).toBe('snapshot');
  });

  it('snapshots the whole repository when the workspace is a subfolder', async () => {
    write('root.txt', 'root\n');
    write('app/inner.txt', 'inner\n');

    const snapshot = await new GitSnapshot(path.join(dir, 'app')).take();

    expect(filesIn(snapshot.tree)).toEqual(['app/inner.txt', 'root.txt']);
  });

  it('keeps file names with spaces and non-ASCII characters intact', async () => {
    write('with space.txt', 'one\n');
    write('café/ünïcødé 名前.txt', 'two\n');

    const snapshot = await new GitSnapshot(dir).take();

    expect(filesIn(snapshot.tree)).toEqual(['café/ünïcødé 名前.txt', 'with space.txt']);
    expect(contentIn(snapshot.tree, 'café/ünïcødé 名前.txt')).toBe('two\n');
  });

  it('stores the snapshot under a private ref with a commit made by Vibe Review', async () => {
    write('a.txt', 'a\n');

    const snapshot = await new GitSnapshot(dir).take('session\nstart');

    expect(snapshot.ref).toBe(`${SNAPSHOT_REF_PREFIX}${snapshot.id}`);
    expect(git('rev-parse', snapshot.ref).trim()).toBe(snapshot.commit);
    expect(git('rev-parse', `${snapshot.commit}^{tree}`).trim()).toBe(snapshot.tree);
    expect(snapshot.label).toBe('session start'); // newlines folded into one line
    expect(git('log', '-1', '--format=%an|%cn|%s', snapshot.commit).trim()).toBe(
      'Vibe Review|Vibe Review|session start',
    );
    expect(Number.isNaN(Date.parse(snapshot.createdAt))).toBe(false);
  });

  it('lists snapshots newest first', async () => {
    write('a.txt', '1\n');
    const snapshots = new GitSnapshot(dir);
    const first = await snapshots.take('one');
    write('a.txt', '2\n');
    const second = await snapshots.take('two');
    const third = await snapshots.take('three');

    const listed = await snapshots.list();

    expect(listed.map((s) => s.id)).toEqual([third.id, second.id, first.id]);
    expect(listed[0]).toEqual(third);
    expect(listed.map((s) => s.label)).toEqual(['three', 'two', 'one']);
  });

  it('prunes all but the newest N, and deletes one by id', async () => {
    // Three snapshots are enough for every case below; each one costs several git
    // processes, which is slow on Windows, so take no more than needed.
    write('a.txt', 'a\n');
    const snapshots = new GitSnapshot(dir);
    const [oldest, middle, newest] = [
      await snapshots.take('s0'),
      await snapshots.take('s1'),
      await snapshots.take('s2'),
    ];
    const ids = async () => (await snapshots.list()).map((s) => s.id);

    // Delete one by id; deleting it again is a no-op; a malformed id is rejected
    // before git is ever asked.
    await snapshots.delete(oldest.id);
    expect(await ids()).toEqual([newest.id, middle.id]);
    await snapshots.delete(oldest.id); // already gone: no error
    await expect(snapshots.delete('../../heads/main')).rejects.toThrow();

    // Keep the newest 1: the older one is deleted and its id returned.
    expect(await snapshots.prune(1)).toEqual([middle.id]);
    expect(await ids()).toEqual([newest.id]);

    // Keep none: everything goes.
    expect(await snapshots.prune(0)).toEqual([newest.id]);
    expect(await ids()).toEqual([]);
  });

  it('removes the temporary index, also when git fails', async () => {
    write('a.txt', 'a\n');
    const before = leftoverTempIndexes();
    await new GitSnapshot(dir).take();
    expect(leftoverTempIndexes()).toEqual(before);

    // A nested repository with no commit checked out makes `git add -A` fail.
    git('init', '-q', 'nested');
    write('nested/file.txt', 'x\n');
    const indexBefore = indexBytes();
    await expect(new GitSnapshot(dir).take()).rejects.toThrow();
    expect(leftoverTempIndexes()).toEqual(before);
    expect(indexBytes()).toEqual(indexBefore);
    // Only the first, successful snapshot got a ref; the failed one left nothing behind.
    expect(await new GitSnapshot(dir).list()).toHaveLength(1);
  });
});
