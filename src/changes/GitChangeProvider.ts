import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { Baseline, ChangeSet, FileChange } from '../core/types';
import { runGit } from '../workspace/git';
import { parseUnifiedDiff } from './parseUnifiedDiff';
import { type TempIndex, withTempIndex } from './tempIndex';

/** A full git object id: 40 hex digits (SHA-1) or 64 (SHA-256). */
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * Asks git "what is different from the baseline right now?" and returns it as a
 * ChangeSet. The baseline is the last commit by default, or a snapshot tree (see
 * GitSnapshot). Covers two sources: edits to files the baseline has (including
 * deletions) and brand-new files the baseline does not have.
 */
export class GitChangeProvider {
  /**
   * @param root the workspace folder; all returned paths are relative to it.
   * @param baseline what to compare with; HEAD when left out.
   */
  constructor(
    private readonly root: string,
    private readonly baseline: Baseline = { kind: 'head' },
  ) {}

  async getChanges(): Promise<ChangeSet> {
    if (this.baseline.kind === 'tree') {
      return this.readChangesSinceTree(this.baseline.tree);
    }
    const [edited, untracked] = await Promise.all([this.readTrackedChanges(), this.readUntrackedFiles()]);
    return [...edited, ...untracked];
  }

  /**
   * Everything that changed since a snapshot tree was saved.
   *
   * The HEAD logic below cannot simply be pointed at the tree, because it relies on the
   * user's index (their staging area) to know which files exist:
   *  - `git ls-files --others` lists files missing from the USER'S index. A file that was
   *    untracked when the snapshot was taken is already in the snapshot, so it is not new.
   *  - `git diff <tree>` only looks at paths in the user's index. A snapshot file that the
   *    user never added would show as deleted, and files created since would be missed.
   *
   * So instead we build a private index that describes the snapshot (`git read-tree`) and
   * ask the same two questions against it. The user's index is never read or written,
   * and nothing is added to git's object store, so this is safe to run on every refresh.
   */
  private async readChangesSinceTree(tree: string): Promise<FileChange[]> {
    // Only a full object id is accepted: it is what Snapshot.tree holds, and it can never
    // be mistaken for an option ("-x") or a path by git.
    if (!OBJECT_ID.test(tree)) {
      throw new Error(`Not a git tree id: ${tree}`);
    }

    return withTempIndex(async (index) => {
      // Fill the private index with every file of the snapshot. read-tree always loads the
      // whole tree, wherever it runs, so the workspace folder works as the place to run it.
      await index.git(this.root, ['read-tree', tree]);

      // read-tree leaves every entry without file timestamps, so git cannot tell which
      // files are untouched and treats them all as maybe-changed. Refreshing once records
      // the timestamps of files whose content still matches (it only hashes them; nothing
      // is written to the object store). Measured on a 3000-file repository: diff + list
      // took 1.9-7.8 s without this step and 0.7-2.0 s with it, because the diff otherwise
      // unpacks every snapshot file to compare it line by line. -q: files that do differ
      // are expected here, so they must not make the command fail.
      await index.git(this.root, ['update-index', '-q', '--refresh']);

      // Both questions only read the private index, so they can run side by side.
      const [edited, added] = await Promise.all([
        this.readEditsSinceTree(index, tree),
        this.readFilesNotInIndex(index),
      ]);
      return [...edited, ...added];
    });
  }

  /** Files of the snapshot that were edited or deleted since. */
  private async readEditsSinceTree(index: TempIndex, tree: string): Promise<FileChange[]> {
    // Same flags as the HEAD diff below (see there). Run in the workspace folder, so
    // --relative limits it to that folder and gives paths relative to it. With the private
    // index, git compares the files on disk against the snapshot's content, and a snapshot
    // file that is gone from disk is reported as deleted, exactly as for HEAD.
    // The "--" ends the list of revisions, so the id is never read as a path.
    const diff = await index.git(this.root, ['diff', '-U0', '--relative', '--no-color', '--no-ext-diff', tree, '--']);
    return parseUnifiedDiff(diff);
  }

  /** Edits to files git already tracks. */
  private async readTrackedChanges(): Promise<FileChange[]> {
    // Before the first commit there is no HEAD to compare against (an "unborn" branch).
    // Then the only tracked files are the staged ones, and `git diff --cached` lists them.
    // Limitation: edits made after staging are not seen until the first commit exists.
    const base = (await this.hasCommits()) ? ['HEAD'] : ['--cached'];

    const diff = await this.git(
      // -U0: no context lines, so hunks cover exactly the changed lines
      // --relative: paths relative to the workspace folder, not the repo root
      // --no-color / --no-ext-diff: keep the output plain text we can parse
      // HEAD: compare the working tree (staged + unstaged edits) to the last commit
      ['diff', '-U0', '--relative', '--no-color', '--no-ext-diff', ...base],
    );
    return parseUnifiedDiff(diff);
  }

  /**
   * True if HEAD exists. Exit code 1 means "no such commit" (empty repo); any other
   * failure (git missing, not a repository) is a real error and is rethrown.
   */
  private async hasCommits(): Promise<boolean> {
    try {
      await this.git(['rev-parse', '--verify', '--quiet', 'HEAD']);
      return true;
    } catch (error) {
      if ((error as { code?: unknown }).code === 1) {
        return false;
      }
      throw error;
    }
  }

  /** New files git does not track yet, respecting .gitignore. They count as fully changed. */
  private async readUntrackedFiles(): Promise<FileChange[]> {
    return this.readFilesNotInIndex();
  }

  /**
   * Files on disk that are missing from an index, respecting .gitignore. They count as
   * fully changed. Without `index` this is the user's index (untracked files); with a
   * private index holding a snapshot it is the files created since that snapshot.
   * Only the workspace folder is listed, with paths relative to it.
   */
  private async readFilesNotInIndex(index?: TempIndex): Promise<FileChange[]> {
    // -z separates paths with a NUL byte and turns off git's quoting of unusual names,
    // so tabs, quotes, backslashes and newlines in file names come through unchanged.
    const args = ['ls-files', '--others', '--exclude-standard', '-z'];
    const output = await (index ? index.git(this.root, args) : this.git(args));
    const files = output.split('\0').filter((file) => file.length > 0);

    return Promise.all(
      files.map(async (file) => ({
        path: file,
        kind: 'added' as const,
        ranges: await this.wholeFileRange(file),
      })),
    );
  }

  /**
   * The range covering every line of a file. Empty (but still reported as changed) for
   * files with no readable text: empty files, binaries, symbolic links, and files that
   * vanished between listing and reading. One bad entry must not hide all other changes.
   */
  private async wholeFileRange(file: string): Promise<FileChange['ranges']> {
    try {
      const fullPath = path.join(this.root, file);
      // lstat does not follow links, so a dangling symlink is detected instead of throwing.
      if ((await fs.lstat(fullPath)).isSymbolicLink()) {
        return [];
      }

      const content = await fs.readFile(fullPath);
      if (content.length === 0 || content.includes(0)) {
        return []; // empty file, or a 0 byte means binary: no meaningful lines
      }
      const newlines = content.filter((byte) => byte === 0x0a).length;
      const endsWithNewline = content[content.length - 1] === 0x0a;
      return [{ start: 1, end: endsWithNewline ? newlines : newlines + 1 }];
    } catch {
      return [];
    }
  }

  private git(args: string[]): Promise<string> {
    return runGit(this.root, args);
  }
}
