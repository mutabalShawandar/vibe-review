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
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GitChangeProvider } from '../src/changes/GitChangeProvider';
import { GitSnapshot } from '../src/changes/GitSnapshot';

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
  const sinceSnapshot = (tree: string, root = dir) =>
    new GitChangeProvider(root, { kind: 'tree', tree }).getChanges();
  /** Sorted by path, so tests do not depend on the order git lists things in. */
  const byPath = (changes: { path: string }[]) => [...changes].sort((a, b) => a.path.localeCompare(b.path));
  const indexBytes = () => {
    const file = path.join(dir, '.git', 'index');
    return existsSync(file) ? readFileSync(file) : undefined;
  };
  /** --no-optional-locks: reading the status must not itself rewrite the index. */
  const status = () => git('--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all').toString();
  /**
   * Run `fn` with the system temp folder pointed at a fresh private folder, and return
   * what is left in it afterwards. Private, so temporary indexes made at the same time by
   * other test files (running in other processes) can never be mistaken for ours.
   */
  const leftInTemp = async (fn: () => Promise<unknown>) => {
    const privateTemp = mkdtempSync(path.join(tmpdir(), 'vibe-review-tmp-'));
    const saved = { TMP: process.env.TMP, TEMP: process.env.TEMP, TMPDIR: process.env.TMPDIR };
    // os.tmpdir() reads TMP/TEMP on Windows and TMPDIR elsewhere, on every call.
    Object.assign(process.env, { TMP: privateTemp, TEMP: privateTemp, TMPDIR: privateTemp });
    try {
      await fn();
      return readdirSync(privateTemp);
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
      rmSync(privateTemp, { recursive: true, force: true, maxRetries: 3 });
    }
  };

  beforeEach(() => {
    // Byte-exact line endings on Windows, so line numbers are about our code only.
    git('config', 'core.autocrlf', 'false');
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

    let changes: { path: string; kind: string }[] = [];
    const left = await leftInTemp(async () => {
      changes = await sinceSnapshot(tree);
    });

    expect(byPath(changes).map((c) => `${c.kind} ${c.path}`)).toEqual([
      'modified a.ts',
      'deleted b.ts',
      'added later.ts',
    ]);
    expect(indexBytes()).toEqual(indexBefore);
    expect(status()).toBe(statusBefore);
    expect(left).toEqual([]);
  });

  it('rejects anything that is not a full object id, and cleans up when git fails', async () => {
    write('a.ts', 'a\n');

    await expect(sinceSnapshot('--output=x')).rejects.toThrow(/Not a git tree id/);
    await expect(sinceSnapshot('HEAD')).rejects.toThrow(/Not a git tree id/);
    // Well formed but not in the repository: git fails inside the temporary index,
    // which must still be removed.
    const left = await leftInTemp(() => expect(sinceSnapshot('0'.repeat(40))).rejects.toThrow());
    expect(left).toEqual([]);
  });
});
