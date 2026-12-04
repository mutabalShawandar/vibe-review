import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { runGit } from '../workspace/git';

/** One saved copy of the working tree. */
export interface Snapshot {
  /** Short unique name, e.g. "1764848000123-a1b2c3". Sorts by creation time. */
  id: string;
  /** The private ref that keeps it alive, e.g. "refs/vibe-review/snapshots/<id>". */
  ref: string;
  /** The commit that wraps the tree (it carries the label and the time). */
  commit: string;
  /** The tree object holding the files themselves. This is what later diffs compare to. */
  tree: string;
  /** What the snapshot is for, e.g. "session start" or "last prompt". One line. */
  label: string;
  /** When it was taken, as an ISO 8601 string. */
  createdAt: string;
}

/** All snapshot refs live below this prefix, out of sight of branches, tags and the stash. */
export const SNAPSHOT_REF_PREFIX = 'refs/vibe-review/snapshots/';

/** Shape of an id: milliseconds since 1970, a dash, then random hex. */
const ID_PATTERN = /^(\d+)-([0-9a-f]+)$/;

/**
 * Wraps a snapshot tree in a commit. A fixed name means this works on machines where
 * the user never configured `user.name` / `user.email`, and makes it obvious in any git
 * tool who made these commits.
 */
const IDENTITY_ENV: Record<string, string> = {
  GIT_AUTHOR_NAME: 'Vibe Review',
  GIT_AUTHOR_EMAIL: 'vibe-review@localhost',
  GIT_COMMITTER_NAME: 'Vibe Review',
  GIT_COMMITTER_EMAIL: 'vibe-review@localhost',
};

/**
 * Settings for every git call that writes the temporary index. With split index on
 * (`core.splitIndex`), git writes an index in two parts and puts the shared part,
 * `sharedindex.<sha>`, in the real .git folder, so each snapshot would leave a new file
 * there. Turning it off makes git write the temporary index whole, inside our temp
 * folder. Reading a copied split index still works: git finds its shared part in .git.
 */
const TEMP_INDEX_CONFIG = ['-c', 'core.splitIndex=false'];

/**
 * Saves the working tree of a repository into git's object store, without touching
 * anything the user sees: not their index (staging area), not HEAD, not branches, not
 * the stash, not the files on disk. Later a diff against a snapshot shows only what
 * changed since that moment (for example, since the agent's last prompt).
 *
 * How it works, in short:
 *  1. copy the user's index to a temporary file (a cheap, fast starting point),
 *  2. point git at that copy with GIT_INDEX_FILE and run `git add -A` into it, so the copy
 *     now describes the working tree exactly (edits, new files, deletions; .gitignore respected),
 *  3. `git write-tree` turns that index into a tree object,
 *  4. `git commit-tree` wraps the tree in a commit and `git update-ref` stores it under
 *     refs/vibe-review/snapshots/<id>, so `git gc` keeps it.
 *
 * Whole repository, not just the workspace folder: when the workspace folder is a
 * subfolder of the repository, the snapshot still covers the whole repository. A git
 * tree is always rooted at the repository top, and diffing a later state against it can
 * be narrowed to the folder with a pathspec or `--relative` (as GitChangeProvider does).
 * Snapshotting only the subfolder would need a different tree shape for every folder
 * and buy nothing, since unchanged files cost no extra storage in git.
 */
export class GitSnapshot {
  /** The id of the last snapshot made by this process, to keep ids strictly increasing. */
  private static lastTime = 0;

  /** @param root the workspace folder; may be the repository root or any folder inside it. */
  constructor(private readonly root: string) {}

  /**
   * Save the current working tree and return a description of the snapshot.
   * @param label a short note about why it was taken; newlines are turned into spaces.
   */
  async take(label = 'snapshot'): Promise<Snapshot> {
    const top = await this.repositoryRoot();
    const cleanLabel = label.replace(/\s+/g, ' ').trim() || 'snapshot';
    const time = GitSnapshot.nextTime();
    const id = `${time}-${randomBytes(3).toString('hex')}`;
    const createdAt = new Date(time).toISOString();

    const tree = await this.writeWorkingTree(top);

    // The parent is the current commit, when there is one. That records which commit the
    // snapshot was taken on top of. In a repository with no commits yet (an "unborn"
    // HEAD) there is nothing to point at, so the commit simply has no parent.
    const head = await this.headCommit(top);
    const parentArgs = head ? ['-p', head] : [];

    // commit-tree only creates a commit object; it never moves HEAD or any branch.
    // The label is the first line (git's "subject"), so listing can read it back cheaply.
    const message = `${cleanLabel}\n\nVibe Review snapshot ${id}\nCreated: ${createdAt}\n`;
    const commit = (
      await runGit(top, ['commit-tree', tree, ...parentArgs, '-m', message], { env: IDENTITY_ENV })
    ).trim();

    // A ref under our own prefix keeps the commit (and so the tree) safe from `git gc`.
    // The empty old-value ("") makes update-ref refuse if the ref somehow already exists.
    const ref = SNAPSHOT_REF_PREFIX + id;
    await runGit(top, ['update-ref', ref, commit, '']);

    return { id, ref, commit, tree, label: cleanLabel, createdAt };
  }

  /** All snapshots of this repository, newest first. */
  async list(): Promise<Snapshot[]> {
    const top = await this.repositoryRoot();
    // One line per ref, fields separated by NUL (a byte no ref name or one-line label holds).
    // %(tree) is the tree of the commit the ref points to; %(subject) is the label line.
    const output = await runGit(top, [
      'for-each-ref',
      '--format=%(refname)%00%(objectname)%00%(tree)%00%(subject)',
      SNAPSHOT_REF_PREFIX,
    ]);

    const snapshots: Snapshot[] = [];
    for (const line of output.split('\n')) {
      if (line.length === 0) {
        continue;
      }
      const [ref, commit, tree, label = ''] = line.split('\0');
      const id = ref.slice(SNAPSHOT_REF_PREFIX.length);
      const match = ID_PATTERN.exec(id);
      if (!match) {
        continue; // not one of ours (someone made a ref by hand); leave it alone
      }
      const createdAt = new Date(Number(match[1])).toISOString();
      snapshots.push({ id, ref, commit, tree, label, createdAt });
    }

    // The id starts with the creation time in milliseconds, so comparing the numbers
    // orders by time; ties (same millisecond, other process) fall back to the id text.
    return snapshots.sort((a, b) => timeOf(b.id) - timeOf(a.id) || b.id.localeCompare(a.id));
  }

  /** Delete one snapshot. Does nothing if it does not exist. */
  async delete(id: string): Promise<void> {
    // Only accept well-formed ids, so a strange argument can never reach outside our prefix.
    if (!ID_PATTERN.test(id)) {
      throw new Error(`Not a snapshot id: ${id}`);
    }
    const top = await this.repositoryRoot();
    const exists = (await this.list()).some((snapshot) => snapshot.id === id);
    if (exists) {
      // Removing the ref lets git's normal garbage collection reclaim the objects later.
      await runGit(top, ['update-ref', '-d', SNAPSHOT_REF_PREFIX + id]);
    }
  }

  /**
   * Delete all but the newest `keep` snapshots. Returns the ids that were deleted.
   * @param keep how many to keep; 0 deletes them all.
   */
  async prune(keep: number): Promise<string[]> {
    const top = await this.repositoryRoot();
    const old = (await this.list()).slice(Math.max(0, Math.floor(keep)));
    for (const snapshot of old) {
      await runGit(top, ['update-ref', '-d', snapshot.ref]);
    }
    return old.map((snapshot) => snapshot.id);
  }

  /**
   * Write the working tree into a tree object through a private, temporary index and
   * return the tree's id. The user's own index is only ever read (copied), never written.
   */
  private async writeWorkingTree(top: string): Promise<string> {
    // A fresh folder per snapshot: git also creates "<index>.lock" next to the index file,
    // and deleting the whole folder afterwards cleans up both.
    const tempDir = await fs.mkdtemp(path.join(tmpdir(), 'vibe-review-index-'));
    const tempIndex = path.join(tempDir, 'index');
    // Every git call below sees this variable, so they all read and write the temporary
    // index instead of .git/index.
    const env = { GIT_INDEX_FILE: tempIndex };

    try {
      await this.seedIndex(top, tempIndex, env);

      // -A: add new files, record edits, and drop files deleted from disk. Untracked
      // files listed in .gitignore (and .git/info/exclude, core.excludesFile) are skipped,
      // exactly as they would be for a normal `git add -A`. Run from the top so it covers
      // the whole repository, and with an explicit "." so the scope never depends on
      // git version defaults.
      //
      // Known limitation: an embedded git repository with no commits inside the workspace
      // (a folder with its own .git but nothing committed) makes `git add -A` fail, so the
      // whole snapshot fails. The user's state is still untouched in that case: only the
      // temporary index was being written, and it is removed below.
      await runGit(top, [...TEMP_INDEX_CONFIG, 'add', '-A', '--', '.'], { env });

      return (await runGit(top, [...TEMP_INDEX_CONFIG, 'write-tree'], { env })).trim();
    } finally {
      // Always clean up, also when git failed halfway. maxRetries helps on Windows,
      // where a file can stay locked for a moment after the git process exits.
      await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  /**
   * Give the temporary index a good starting point. Starting from a copy of the user's
   * index is the fast path: it already holds the file timestamps git uses to skip
   * re-reading unchanged files, so `git add -A` only hashes what actually changed.
   * Staged-but-different content in the copy does not matter: `git add -A` replaces
   * every entry with what is on disk.
   */
  private async seedIndex(top: string, tempIndex: string, env: Record<string, string>): Promise<void> {
    // --git-path resolves worktrees and unusual layouts; the answer may be relative to `top`.
    const realIndex = path.resolve(top, (await runGit(top, ['rev-parse', '--git-path', 'index'])).trim());
    try {
      await fs.copyFile(realIndex, tempIndex);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }

    // No index yet (a brand-new repository, or one where it was deleted). Fill the temporary
    // index from the last commit if there is one; otherwise leave it absent, and
    // `git add -A` creates it from nothing.
    if (await this.headCommit(top)) {
      await runGit(top, [...TEMP_INDEX_CONFIG, 'read-tree', 'HEAD'], { env });
    }
  }

  /** The commit HEAD points to, or undefined in a repository with no commits yet. */
  private async headCommit(top: string): Promise<string | undefined> {
    try {
      return (await runGit(top, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])).trim();
    } catch (error) {
      // Exit code 1 with --quiet means "no such commit" (unborn HEAD). Anything else
      // (git missing, not a repository) is a real problem and is passed on.
      if ((error as { code?: unknown }).code === 1) {
        return undefined;
      }
      throw error;
    }
  }

  /** The top folder of the repository that contains the workspace folder. */
  private async repositoryRoot(): Promise<string> {
    return (await runGit(this.root, ['rev-parse', '--show-toplevel'])).trim();
  }

  /**
   * The current time in milliseconds, but always later than the previous call's answer,
   * so two snapshots taken in the same millisecond still get distinct, ordered ids.
   */
  private static nextTime(): number {
    GitSnapshot.lastTime = Math.max(Date.now(), GitSnapshot.lastTime + 1);
    return GitSnapshot.lastTime;
  }
}

/** The creation time encoded at the start of an id. */
function timeOf(id: string): number {
  return Number(ID_PATTERN.exec(id)?.[1] ?? 0);
}
