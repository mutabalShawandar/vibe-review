import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { TEMP_INDEX_DIR_PREFIX } from './tempIndex';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A folder named after a process that still runs is deleted anyway once it is this old.
 * Process ids are reused: after a reboot, a crashed window's id may belong to some other
 * program, which would otherwise protect its folder forever.
 */
export const MAX_AGE_WITH_PID_MS = 7 * DAY_MS;

/**
 * Folders from before the process id was part of the name cannot say who owns them. One
 * that has not changed for a day is not in use: a running window touches its cache folder
 * on every refresh, and a one-shot folder lives for less than a second.
 */
export const MAX_AGE_WITHOUT_PID_MS = DAY_MS;

/** `vibe-review-index-<pid>-<random>`: the name used since the process id was added. */
const WITH_PID = /^(\d+)-[A-Za-z0-9]+$/;
/** `vibe-review-index-<random>`: the older name, six characters added by mkdtemp. */
const WITHOUT_PID = /^[A-Za-z0-9]{6}$/;

/**
 * Whether a folder in the temp folder is a leftover of ours that can be deleted.
 *
 * Folders of ours are the private git indexes made by withTempIndex and SnapshotIndexCache.
 * They are normally deleted by their owner; only a crash (or a killed VS Code) leaves them.
 *
 * @param name the folder's name (not its path).
 * @param modifiedMs the last time anything in it changed, in milliseconds since 1970.
 * @param nowMs the current time, in the same unit.
 * @param isAlive whether a process with this id is running right now.
 */
export function shouldDeleteTempFolder(
  name: string,
  modifiedMs: number,
  nowMs: number,
  isAlive: (pid: number) => boolean,
): boolean {
  if (!name.startsWith(TEMP_INDEX_DIR_PREFIX)) {
    return false; // not ours
  }
  const rest = name.slice(TEMP_INDEX_DIR_PREFIX.length);
  const age = nowMs - modifiedMs;

  const withPid = WITH_PID.exec(rest);
  if (withPid) {
    // Very old: delete, whoever has this id now (see MAX_AGE_WITH_PID_MS).
    // Otherwise only when its owner is gone; a running window's folder is never touched.
    return age > MAX_AGE_WITH_PID_MS || !isAlive(Number(withPid[1]));
  }
  if (WITHOUT_PID.test(rest)) {
    return age > MAX_AGE_WITHOUT_PID_MS;
  }
  return false; // our prefix, but a shape we never make: leave it alone
}

/**
 * Whether a process with this id runs. Signal 0 sends nothing; it only checks that the
 * process exists (this works on Windows too). ESRCH means "no such process". Any other
 * error, such as EPERM (it exists but belongs to another user), counts as alive, so in
 * doubt a folder is kept.
 */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** Settings for a sweep. All optional; the defaults are what the extension uses. */
export interface SweepOptions {
  /** Where to look. Default: the system temp folder. */
  parentDir?: string;
  /** The current time in milliseconds. Default: now. */
  nowMs?: number;
  /** Whether a process runs. Default: isProcessAlive. Tests pass a fake. */
  isAlive?: (pid: number) => boolean;
  /** This process's id; its own folders are never deleted. Default: process.pid. */
  ownPid?: number;
}

/**
 * Delete the leftover private index folders of crashed VS Code windows (see
 * shouldDeleteTempFolder). Runs once when the extension starts. Returns the names deleted.
 * Never throws: a folder that cannot be read or deleted is simply skipped, and it is tried
 * again next time.
 */
export async function sweepTempFolders(options: SweepOptions = {}): Promise<string[]> {
  const parentDir = options.parentDir ?? tmpdir();
  const nowMs = options.nowMs ?? Date.now();
  const isAlive = options.isAlive ?? isProcessAlive;
  const ownPid = options.ownPid ?? process.pid;

  let names: string[];
  try {
    names = (await fs.readdir(parentDir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && entry.name.startsWith(TEMP_INDEX_DIR_PREFIX))
      .map((entry) => entry.name);
  } catch {
    return [];
  }

  const deleted: string[] = [];
  for (const name of names) {
    // Our own folders are in use right now, whatever their age.
    if (name.startsWith(`${TEMP_INDEX_DIR_PREFIX}${ownPid}-`)) {
      continue;
    }
    const folder = path.join(parentDir, name);
    try {
      if (shouldDeleteTempFolder(name, await lastModified(folder), nowMs, isAlive)) {
        await fs.rm(folder, { recursive: true, force: true, maxRetries: 3 });
        deleted.push(name);
      }
    } catch {
      // Gone already (another window swept it), or locked: skip it.
    }
  }
  return deleted;
}

/**
 * The newest modification time of a folder and of everything up to two levels inside it.
 * The folder's own time only changes when an entry is added or removed. The cache of a
 * long-running window instead rewrites `<entry>/index` (see SnapshotIndexCache), so
 * looking that deep shows that it is still in use. Nothing we make is deeper.
 */
async function lastModified(folder: string, depth = 2): Promise<number> {
  const info = await fs.stat(folder);
  let newest = info.mtimeMs;
  if (depth === 0 || !info.isDirectory()) {
    return newest;
  }
  for (const entry of await fs.readdir(folder)) {
    try {
      newest = Math.max(newest, await lastModified(path.join(folder, entry), depth - 1));
    } catch {
      // removed while we looked; ignore it
    }
  }
  return newest;
}
