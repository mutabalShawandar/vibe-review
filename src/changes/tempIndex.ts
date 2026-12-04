import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { runGit } from '../workspace/git';

/**
 * Settings for every git call that may write the temporary index. With split index on
 * (`core.splitIndex`), git writes an index in two parts and puts the shared part,
 * `sharedindex.<sha>`, in the real .git folder, so each use would leave a new file
 * there. Turning it off makes git write the temporary index whole, inside our temp
 * folder. Reading a copied split index still works: git finds its shared part in .git.
 */
export const TEMP_INDEX_CONFIG = ['-c', 'core.splitIndex=false'];

/** Start of the name of every temporary folder, so stray ones are easy to recognise. */
export const TEMP_INDEX_DIR_PREFIX = 'vibe-review-index-';

/**
 * The start of the name for a new temporary folder of this process:
 * `vibe-review-index-<pid>-`, to which mkdtemp adds six random characters. The process id
 * says who owns the folder, so the sweep on startup (see tempFolderSweep.ts) can tell the
 * folders of a crashed VS Code from those of a window that is still running.
 */
export function tempIndexDirPrefix(): string {
  return `${TEMP_INDEX_DIR_PREFIX}${process.pid}-`;
}

/** A private index file that lives only for the duration of one `withTempIndex` call. */
export interface TempIndex {
  /** Absolute path of the index file. It does not exist until something writes it. */
  path: string;
  /** Environment that points git at this index instead of the user's (GIT_INDEX_FILE). */
  env: Record<string, string>;
  /**
   * Run git in `cwd` against this index: adds the environment above and the settings in
   * TEMP_INDEX_CONFIG, so no call can forget either one.
   */
  git(cwd: string, args: string[]): Promise<string>;
}

/** Runs git; the same shape as runGit, so tests can pass a recording wrapper instead. */
export type GitRunner = typeof runGit;

/**
 * Describe the private index file at `indexPath`: the environment that points git at it,
 * and a git runner that always uses that environment and TEMP_INDEX_CONFIG.
 * @param run what actually starts git; runGit unless a test wants to watch the calls.
 */
export function tempIndexAt(indexPath: string, run: GitRunner = runGit): TempIndex {
  // Every git call made through `git` below sees this variable, so they all read and
  // write this index instead of .git/index.
  const env = { GIT_INDEX_FILE: indexPath };
  return {
    path: indexPath,
    env,
    git: (cwd, args) => run(cwd, [...TEMP_INDEX_CONFIG, ...args], { env }),
  };
}

/**
 * Give `fn` a private, empty git index and delete it afterwards, also when `fn` fails.
 *
 * The user's own index (.git/index, their staging area) is never read or written by
 * git calls made through `index.git`: GIT_INDEX_FILE redirects every index access to
 * our file. This is how Vibe Review can build snapshots and diff against them without
 * disturbing what the user has staged.
 *
 * @param parentDir where the temporary folder is made; the system temp folder by default.
 */
export async function withTempIndex<T>(
  fn: (index: TempIndex) => Promise<T>,
  parentDir: string = tmpdir(),
): Promise<T> {
  // A fresh folder per call: git also creates "<index>.lock" next to the index file,
  // and deleting the whole folder afterwards cleans up both.
  const tempDir = await fs.mkdtemp(path.join(parentDir, tempIndexDirPrefix()));

  try {
    return await fn(tempIndexAt(path.join(tempDir, 'index')));
  } finally {
    // Always clean up, also when git failed halfway. maxRetries helps on Windows,
    // where a file can stay locked for a moment after the git process exits.
    await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 3 });
  }
}
