import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** Extra settings for one git call. */
export interface RunGitOptions {
  /**
   * Environment variables added on top of this process's own environment, e.g.
   * GIT_INDEX_FILE to point git at a private index instead of the user's.
   */
  env?: Record<string, string>;
}

/** Run a git command inside `cwd` and return its output. Rejects if git fails. */
export async function runGit(cwd: string, args: string[], options: RunGitOptions = {}): Promise<string> {
  // core.quotepath=false keeps non-ASCII file names readable instead of "\303\244" escapes.
  const { stdout } = await execFileAsync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd,
    maxBuffer: 64 * 1024 * 1024, // big outputs are normal after an AI rewrites many files
    // Only pass `env` when asked: leaving it undefined inherits process.env exactly as before.
    env: options.env ? { ...process.env, ...options.env } : undefined,
  });
  return stdout;
}
