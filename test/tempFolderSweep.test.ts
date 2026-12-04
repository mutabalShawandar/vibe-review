import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isProcessAlive, shouldDeleteTempFolder, sweepTempFolders } from '../src/changes/tempFolderSweep';
import { tempIndexDirPrefix } from '../src/changes/tempIndex';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 4, 12, 0);
const LIVE = 4242;
const DEAD = 5151;
const isAlive = (pid: number) => pid === LIVE;

describe('shouldDeleteTempFolder', () => {
  it('deletes the folder of a process that is gone, at any age', () => {
    expect(shouldDeleteTempFolder(`vibe-review-index-${DEAD}-aB3xYz`, NOW, NOW, isAlive)).toBe(true);
    expect(shouldDeleteTempFolder(`vibe-review-index-${DEAD}-aB3xYz`, NOW - 2 * DAY, NOW, isAlive)).toBe(true);
  });

  it('keeps the folder of a running process, unless it is older than 7 days (process ids get reused)', () => {
    expect(shouldDeleteTempFolder(`vibe-review-index-${LIVE}-aB3xYz`, NOW - 6 * DAY, NOW, isAlive)).toBe(false);
    expect(shouldDeleteTempFolder(`vibe-review-index-${LIVE}-aB3xYz`, NOW - 8 * DAY, NOW, isAlive)).toBe(true);
  });

  it('deletes a folder in the old naming (no process id) only after a day', () => {
    expect(shouldDeleteTempFolder('vibe-review-index-aB3xYz', NOW - 23 * 60 * 60 * 1000, NOW, isAlive)).toBe(false);
    expect(shouldDeleteTempFolder('vibe-review-index-aB3xYz', NOW - 2 * DAY, NOW, isAlive)).toBe(true);
  });

  it('never touches folders that are not ours, or of a shape we never make', () => {
    const old = NOW - 30 * DAY;
    expect(shouldDeleteTempFolder('vibe-review-snap-aB3xYz', old, NOW, isAlive)).toBe(false);
    expect(shouldDeleteTempFolder('something-else', old, NOW, isAlive)).toBe(false);
    expect(shouldDeleteTempFolder('vibe-review-index-', old, NOW, isAlive)).toBe(false);
    expect(shouldDeleteTempFolder('vibe-review-index-../x', old, NOW, isAlive)).toBe(false);
    expect(shouldDeleteTempFolder('vibe-review-index-toolongname', old, NOW, isAlive)).toBe(false);
  });
});

describe('isProcessAlive', () => {
  it('sees this process, and not a process id that cannot exist', () => {
    expect(isProcessAlive(process.pid)).toBe(true);
    expect(isProcessAlive(2 ** 30)).toBe(false);
  });
});

describe('sweepTempFolders', () => {
  let parent: string;
  beforeEach(() => {
    parent = mkdtempSync(path.join(tmpdir(), 'vibe-review-sweep-'));
  });
  afterEach(() => rmSync(parent, { recursive: true, force: true, maxRetries: 3 }));

  /** A folder with an index file inside, everything last changed `age` ago. */
  const make = (name: string, age: number) => {
    const folder = path.join(parent, name);
    mkdirSync(path.join(folder, '0'), { recursive: true });
    writeFileSync(path.join(folder, '0', 'index'), 'x');
    const time = new Date(NOW - age);
    for (const target of [path.join(folder, '0', 'index'), path.join(folder, '0'), folder]) {
      utimesSync(target, time, time);
    }
    return folder;
  };

  it('deletes the leftovers of gone and stale processes and keeps everything else', async () => {
    make(`vibe-review-index-${DEAD}-aaaaaa`, 0); // owner gone
    make(`vibe-review-index-${LIVE}-bbbbbb`, 0); // owner running
    make(`vibe-review-index-${LIVE}-cccccc`, 8 * DAY); // owner id probably reused
    make(`vibe-review-index-${process.pid}-dddddd`, 30 * DAY); // our own: never
    make('vibe-review-index-eeeeee', 2 * DAY); // old naming, stale
    make('vibe-review-index-ffffff', 0); // old naming, recent
    make('unrelated-folder', 30 * DAY);
    writeFileSync(path.join(parent, `vibe-review-index-${DEAD}-file00`), 'a file, not a folder');

    const deleted = await sweepTempFolders({ parentDir: parent, nowMs: NOW, isAlive });

    expect(deleted.sort()).toEqual([`vibe-review-index-${LIVE}-cccccc`, `vibe-review-index-${DEAD}-aaaaaa`, 'vibe-review-index-eeeeee']);
    expect(readdirSync(parent).sort()).toEqual(
      [
        `vibe-review-index-${LIVE}-bbbbbb`,
        `vibe-review-index-${process.pid}-dddddd`,
        `vibe-review-index-${DEAD}-file00`,
        'vibe-review-index-ffffff',
        'unrelated-folder',
      ].sort(),
    );
  });

  it('counts a recently written index inside as in use (a long-running window)', async () => {
    const folder = make(`vibe-review-index-${LIVE}-gggggg`, 10 * DAY);
    const recent = new Date(NOW - DAY);
    utimesSync(path.join(folder, '0', 'index'), recent, recent);

    expect(await sweepTempFolders({ parentDir: parent, nowMs: NOW, isAlive })).toEqual([]);
  });

  it('gives an empty answer for a parent folder that does not exist', async () => {
    expect(await sweepTempFolders({ parentDir: path.join(parent, 'missing') })).toEqual([]);
  });

  it('names new folders after this process', () => {
    expect(tempIndexDirPrefix()).toBe(`vibe-review-index-${process.pid}-`);
  });
});
