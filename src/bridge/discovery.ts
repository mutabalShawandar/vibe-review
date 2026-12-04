import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';

/**
 * The discovery file: how a local tool finds the bridge of the VS Code window that has a
 * given folder open.
 *
 * One file per workspace folder, `<extension globalStorage>/bridges/<id>.json`, where `<id>`
 * is `folderId(folder)`. A Claude Code hook script (step 13) knows its project folder (the
 * `cwd` of the event), computes the same id, reads the file and talks to `port` with `token`.
 *
 * The file holds a secret (the token). globalStorage lives in the user's own profile folder
 * (e.g. `%APPDATA%\Code\User\globalStorage\<extension>` on Windows, `~/.config/Code/...` on
 * Linux), which other users of the machine cannot read; on Linux and macOS the file is
 * also created with mode 0o600 (owner read/write only). Windows ignores the mode; there the
 * profile folder's permissions do the job.
 *
 * Two windows on the same folder: the last one to start wins. Its file replaces the other
 * window's file, and a window only deletes the file on shutdown when it still holds its own
 * pid and token (see removeDiscoveryFile), so it never deletes the winner's file.
 *
 * Plain TypeScript without the `vscode` module, unit tested in test/BridgeServer.test.ts.
 */

/** What the discovery file contains (as JSON). */
export interface DiscoveryInfo {
  /** The port the bridge listens on, always on 127.0.0.1. */
  port: number;
  /** Send it as `Authorization: Bearer <token>` with every request. 64 hex characters. */
  token: string;
  /** The process id of the VS Code extension host that runs the bridge. */
  pid: number;
  /** The workspace folder, as VS Code gives it (not normalised). */
  folder: string;
  /** When the bridge started, as an ISO 8601 string. */
  startedAt: string;
}

/**
 * Turns a folder path into the one spelling used for its id, so the extension and a hook
 * script get the same id for the same folder:
 *  - on Windows: backslashes become forward slashes and the whole path is lower-cased
 *    (`C:\Users\Me\App` -> `c:/users/me/app`). Windows paths are case-insensitive, and
 *    VS Code and other tools (Claude Code's `cwd`) do not always agree on the case, of the
 *    drive letter or of anything else.
 *  - on Linux and macOS the case is kept: there `/app` and `/App` are different folders.
 *  - everywhere: trailing slashes are removed (but the root `/` or `c:/` stays).
 * On Linux and macOS a backslash is an ordinary file name character, so it is left alone.
 *
 * @param platform which rules to use; the current one by default. Tests pass it explicitly.
 */
export function normaliseFolderPath(folder: string, platform: NodeJS.Platform = process.platform): string {
  let result = folder;
  if (platform === 'win32') {
    result = result.replace(/\\/g, '/').toLowerCase();
  }
  // Remove trailing slashes, but never the slash of a root (`/`, `c:/`).
  while (result.length > 1 && result.endsWith('/') && !/^[a-z]:\/$/.test(result)) {
    result = result.slice(0, -1);
  }
  return result;
}

/** The id of a folder's discovery file: the first 16 hex characters of sha256 of the normalised path. */
export function folderId(folder: string, platform: NodeJS.Platform = process.platform): string {
  return createHash('sha256').update(normaliseFolderPath(folder, platform), 'utf8').digest('hex').slice(0, 16);
}

/** Where the discovery file for `folder` lives inside `dir` (the `bridges` folder). */
export function discoveryFilePath(dir: string, folder: string): string {
  return path.join(dir, `${folderId(folder)}.json`);
}

/**
 * Writes the discovery file atomically: first to a temporary file in the same folder, then
 * renamed over the real name. A reader therefore sees the old file or the new one, never
 * half of one. Returns the file's path.
 */
export async function writeDiscoveryFile(dir: string, info: DiscoveryInfo): Promise<string> {
  await fs.mkdir(dir, { recursive: true });
  const target = discoveryFilePath(dir, info.folder);
  // Unique per process and call, so two windows writing at once never share a temp file.
  const temp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  // 0o600: only the owner may read the token. Windows ignores the mode (see the comment at the top).
  const mode = process.platform === 'win32' ? undefined : 0o600;
  try {
    await fs.writeFile(temp, JSON.stringify(info, null, 2), { encoding: 'utf8', mode });
    await renameWithRetry(temp, target);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
  return target;
}

/**
 * Deletes the discovery file, but only if it still describes this bridge (same pid and
 * token). Another window on the same folder may have replaced it since; then it is theirs
 * and stays. Never throws: this runs on shutdown, where nobody could handle an error.
 *
 * There is a tiny window between reading and deleting in which another window could write
 * its file, which would then be deleted. That window simply starts its bridge again on the
 * next reload; a lock file would cost more than this rare case.
 */
export async function removeDiscoveryFile(dir: string, owner: Pick<DiscoveryInfo, 'folder' | 'pid' | 'token'>): Promise<void> {
  const target = discoveryFilePath(dir, owner.folder);
  try {
    const current = JSON.parse(await fs.readFile(target, 'utf8')) as Partial<DiscoveryInfo>;
    if (current.pid === owner.pid && current.token === owner.token) {
      await fs.rm(target, { force: true });
    }
  } catch {
    // Missing or unreadable: nothing of ours to delete.
  }
}

/**
 * fs.rename, retried a few times on Windows, where replacing a file fails with EPERM, EACCES
 * or EBUSY while another process (a hook script, a virus scanner) has it open for a moment.
 */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 4 || !(code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
    }
  }
}
