import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Snapshot } from '../src/changes/GitSnapshot';
import { GitChangeProvider } from '../src/changes/GitChangeProvider';
import { SnapshotIndexCache } from '../src/changes/SnapshotIndexCache';
import {
  BaselineService,
  type BaselineChange,
  type ChoiceStore,
  MAX_SESSION_SNAPSHOTS,
  MAX_SNAPSHOTS,
  type SnapshotStore,
} from '../src/workspace/BaselineService';

const ROOT = '/work/app';

/** workspaceState stand-in: a plain map. */
function memoryStore(initial: Record<string, unknown> = {}): ChoiceStore & { data: Record<string, unknown> } {
  const data = { ...initial };
  return {
    data,
    get: <T>(key: string) => data[key] as T | undefined,
    update: async (key: string, value: unknown) => {
      data[key] = value;
    },
  };
}

/** GitSnapshot stand-in: snapshots in memory, newest first, with the same id shape. */
function fakeSnapshots(existing: Snapshot[] = []): SnapshotStore & { all: Snapshot[]; taken: string[] } {
  // One repository: the service asks for it again and again, so tests pass `() => snapshots`
  // with one instance, as GitSnapshot instances of one folder all see the same refs.
  let time = 1_764_800_000_000;
  const store = {
    all: [...existing],
    taken: [] as string[],
    async take(label = 'snapshot') {
      time += 60_000;
      const id = `${time}-abc123`;
      const snapshot = { id, ref: `refs/vibe-review/snapshots/${id}`, commit: `c${time}`, tree: `t${time}`, label, createdAt: new Date(time).toISOString() };
      store.all.unshift(snapshot);
      store.taken.push(label);
      return snapshot;
    },
    async list() {
      return [...store.all];
    },
    async delete(id: string) {
      store.all = store.all.filter((snapshot) => snapshot.id !== id);
    },
  };
  return store;
}

/** A folder that is not a git repository: every git question fails. */
const notARepository: SnapshotStore = {
  take: async () => {
    throw new Error('not a git repository');
  },
  list: async () => {
    throw new Error('not a git repository');
  },
  delete: async () => {
    throw new Error('not a git repository');
  },
};

/** How many snapshots with each label are left. */
const countByLabel = (snapshots: Snapshot[]) =>
  snapshots.reduce<Record<string, number>>((counts, snapshot) => {
    counts[snapshot.label] = (counts[snapshot.label] ?? 0) + 1;
    return counts;
  }, {});

describe('BaselineService', () => {
  it('compares with HEAD until something else is picked', async () => {
    const service = new BaselineService(memoryStore(), () => fakeSnapshots());
    expect(await service.baselineFor(ROOT)).toEqual({ kind: 'head' });
    expect(await service.infoFor(ROOT)).toEqual({ current: { kind: 'head' }, sessionId: undefined, snapshots: [] });
  });

  it('takes a snapshot, makes it the baseline and remembers the choice for the next window', async () => {
    const store = memoryStore();
    const snapshots = fakeSnapshots();
    const service = new BaselineService(store, () => snapshots);

    const taken = await service.takeSnapshot(ROOT);
    expect(snapshots.taken).toEqual(['manual']);
    expect(await service.baselineFor(ROOT)).toEqual({ kind: 'tree', tree: taken.tree });

    // A new window (new service) with the same workspaceState picks it up again.
    const next = new BaselineService(store, () => snapshots);
    expect(await next.baselineFor(ROOT)).toEqual({ kind: 'tree', tree: taken.tree });
    expect((await next.infoFor(ROOT))?.current).toEqual({ kind: 'snapshot', id: taken.id });

    // Back to HEAD: nothing is remembered for the folder any more.
    await next.choose(ROOT, undefined);
    expect(await next.baselineFor(ROOT)).toEqual({ kind: 'head' });
    expect(store.data['vibeReview.compareWith']).toEqual({});
  });

  it('falls back to HEAD when the remembered snapshot no longer exists', async () => {
    const store = memoryStore({ 'vibeReview.compareWith': { [ROOT]: '1764800000000-gone00', '/other': 'x' } });
    const service = new BaselineService(store, () => fakeSnapshots());

    expect(await service.baselineFor(ROOT)).toEqual({ kind: 'head' });
    // The stale entry is forgotten; other folders' choices are kept.
    expect(store.data['vibeReview.compareWith']).toEqual({ '/other': 'x' });
  });

  it('falls back to HEAD when an unknown snapshot is picked', async () => {
    const snapshots = fakeSnapshots();
    const service = new BaselineService(memoryStore(), () => snapshots);
    await service.takeSnapshot(ROOT);
    await service.choose(ROOT, '1-nothere');
    expect(await service.baselineFor(ROOT)).toEqual({ kind: 'head' });
  });

  it('takes the session-start snapshot once, lists it, and keeps comparing with HEAD', async () => {
    const snapshots = fakeSnapshots();
    const service = new BaselineService(memoryStore(), () => snapshots);

    await Promise.all([service.startSession(ROOT), service.startSession(ROOT)]);
    await service.startSession(ROOT);

    expect(snapshots.taken).toEqual(['session start']);
    const info = await service.infoFor(ROOT);
    expect(info?.sessionId).toBe(snapshots.all[0].id);
    expect(info?.current).toEqual({ kind: 'head' });
    expect(await service.baselineFor(ROOT)).toEqual({ kind: 'head' });
  });

  it('fires onDidChange, saying whether the baseline itself changed', async () => {
    const snapshots = fakeSnapshots();
    const service = new BaselineService(memoryStore(), () => snapshots);
    const changes: BaselineChange[] = [];
    const subscription = service.onDidChange((change) => changes.push(change));

    await service.startSession(ROOT); // only the list changes
    const taken = await service.takeSnapshot(ROOT); // becomes the baseline
    await service.choose(ROOT, taken.id); // already the baseline
    await service.choose(ROOT, undefined); // back to HEAD

    expect(changes).toEqual([
      { root: ROOT, baselineChanged: false },
      { root: ROOT, baselineChanged: true },
      { root: ROOT, baselineChanged: false },
      { root: ROOT, baselineChanged: true },
    ]);

    subscription.dispose();
    await service.takeSnapshot(ROOT);
    expect(changes).toHaveLength(4);
  });

  it(`keeps at most ${MAX_SESSION_SNAPSHOTS} session starts, without pushing out manual snapshots`, async () => {
    const snapshots = fakeSnapshots();
    const store = memoryStore();
    await new BaselineService(store, () => snapshots).takeSnapshot(ROOT);
    await new BaselineService(store, () => snapshots).takeSnapshot(ROOT);
    // Five window reloads: each new window (a new service) takes its own session start.
    let last = new BaselineService(store, () => snapshots);
    for (let i = 0; i < 5; i++) {
      last = new BaselineService(store, () => snapshots);
      await last.startSession(ROOT);
    }

    expect(countByLabel(snapshots.all)).toEqual({ 'session start': 3, manual: 2 });
    // The newest session start is this window's, and it is still there.
    expect((await last.infoFor(ROOT))?.sessionId).toBe(snapshots.all[0].id);
  });

  it(`keeps at most ${MAX_SNAPSHOTS} other snapshots, leaving the session starts alone`, async () => {
    const snapshots = fakeSnapshots();
    const service = new BaselineService(memoryStore(), () => snapshots);
    await service.startSession(ROOT);
    for (let i = 0; i < 25; i++) {
      await service.takeSnapshot(ROOT);
    }

    expect(countByLabel(snapshots.all)).toEqual({ 'session start': 1, manual: MAX_SNAPSHOTS });
    const info = await service.infoFor(ROOT);
    expect(info?.sessionId).toBe(snapshots.all.find((snapshot) => snapshot.label === 'session start')?.id);
    expect(info?.current).toEqual({ kind: 'snapshot', id: snapshots.all[0].id }); // the newest
  });

  it('outside a git repository: HEAD, no menu, and the session start fails quietly', async () => {
    const service = new BaselineService(memoryStore(), () => notARepository);
    await expect(service.startSession(ROOT)).resolves.toBeUndefined();
    expect(await service.baselineFor(ROOT)).toEqual({ kind: 'head' });
    expect(await service.infoFor(ROOT)).toBeNull();
    await expect(service.takeSnapshot(ROOT)).rejects.toThrow(/not a git repository/);
  });

  it('works with real git: after a snapshot only later edits count', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'vibe-review-baseline-'));
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.email=t@t.t', '-c', 'user.name=t', ...args], { cwd: dir, stdio: 'pipe' });
    const cache = new SnapshotIndexCache(); // our own, so nothing is left in the temp folder
    try {
      git('init', '-q', '-b', 'main');
      git('config', 'core.autocrlf', 'false');
      writeFileSync(path.join(dir, 'a.ts'), 'one\n');
      git('add', '-A');
      git('commit', '-q', '-m', 'init');
      writeFileSync(path.join(dir, 'a.ts'), 'two\n'); // edited before the snapshot

      const service = new BaselineService(memoryStore());
      await service.takeSnapshot(dir);
      writeFileSync(path.join(dir, 'b.ts'), 'new\n'); // created after it

      const sinceSnapshot = await new GitChangeProvider(dir, await service.baselineFor(dir), cache).getChanges();
      expect(sinceSnapshot.map((change) => change.path)).toEqual(['b.ts']);

      await service.choose(dir, undefined);
      const sinceHead = await new GitChangeProvider(dir, await service.baselineFor(dir), cache).getChanges();
      expect(sinceHead.map((change) => change.path).sort()).toEqual(['a.ts', 'b.ts']);
    } finally {
      await cache.dispose();
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });
});
