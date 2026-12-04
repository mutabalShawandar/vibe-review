import { GitSnapshot, type Snapshot } from '../changes/GitSnapshot';
import { MANUAL_LABEL, SESSION_START_LABEL } from '../core/snapshotLabels';
import type { Baseline, BaselineInfo } from '../core/types';

/**
 * How many snapshots a repository keeps, in two separate budgets, so that reloading the
 * window often (each reload takes a new session start) never pushes out the snapshots the
 * user took by hand. Taking one more deletes the oldest of its own kind.
 */
export const MAX_SESSION_SNAPSHOTS = 3;
/** Everything that is not a session start (manual snapshots, later "last prompt"). */
export const MAX_SNAPSHOTS = 20;

/** The workspaceState key that remembers the choice: workspace folder -> snapshot id. */
const CHOICE_KEY = 'vibeReview.compareWith';

/**
 * Where the choice is remembered between VS Code sessions. VS Code's `workspaceState`
 * (a Memento) has this shape; tests pass a plain object.
 */
export interface ChoiceStore {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): PromiseLike<void>;
}

/** The part of GitSnapshot this service uses, so tests can pass a fake. */
export type SnapshotStore = Pick<GitSnapshot, 'take' | 'list' | 'delete'>;

/** Sent to `onDidChange` listeners. */
export interface BaselineChange {
  /** The workspace folder whose state changed. */
  root: string;
  /**
   * True when what the folder compares with changed (a pick, a new snapshot that became the
   * baseline, or the chosen one was deleted). False when only the list of snapshots changed,
   * e.g. the session snapshot was taken: then the graph does not need rebuilding.
   */
  baselineChanged: boolean;
}

/** What is known about one workspace folder. */
interface FolderState {
  /** Every snapshot of its repository, newest first. */
  snapshots: Snapshot[];
  /** The id of the snapshot it compares with; undefined means the last commit (HEAD). */
  current?: string;
}

/**
 * Owns what each workspace folder compares with: the last commit (HEAD, the default) or
 * one of its snapshots. The graph, the status bar and the debug Log Changes command all ask
 * this service, so they always agree.
 *
 * - The choice is remembered in workspaceState by snapshot id. If that snapshot no longer
 *   exists (pruned, or deleted by another window), the folder falls back to HEAD.
 * - The list of snapshots comes from git (GitSnapshot.list) and is read again after every
 *   change made through this service. Everything git goes through GitSnapshot, so the
 *   user's index, branches, stash and files are never touched.
 * - In a folder that is not a git repository there is nothing to choose: the baseline is
 *   HEAD (and GitChangeProvider reports the problem, as before) and `infoFor` gives null.
 *
 * Plain TypeScript without the `vscode` module, so it is unit tested with fakes and a real
 * temporary repository (test/BaselineService.test.ts).
 */
export class BaselineService {
  /** Per workspace folder, loaded on first use. Only successful loads are kept. */
  private readonly folders = new Map<string, Promise<FolderState>>();
  /** The session-start snapshot per folder: taken at most once per window (see startSession). */
  private readonly sessions = new Map<string, Promise<void>>();
  /** The id of this window's session-start snapshot per folder, once it was taken. */
  private readonly sessionIds = new Map<string, string>();
  private readonly listeners = new Set<(change: BaselineChange) => void>();

  /**
   * @param store where the choice is remembered (the extension passes `context.workspaceState`).
   * @param snapshotsOf the snapshots of a workspace folder; GitSnapshot by default.
   */
  constructor(
    private readonly store: ChoiceStore,
    private readonly snapshotsOf: (root: string) => SnapshotStore = (root) => new GitSnapshot(root),
  ) {}

  /** Call `listener` whenever a folder's baseline or its list of snapshots changes. */
  onDidChange(listener: (change: BaselineChange) => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  /** What GitChangeProvider should compare the folder with right now. */
  async baselineFor(root: string): Promise<Baseline> {
    const state = await this.stateOf(root);
    const chosen = state?.snapshots.find((snapshot) => snapshot.id === state.current);
    return chosen ? { kind: 'tree', tree: chosen.tree } : { kind: 'head' };
  }

  /** What the "Compare with" menu shows for the folder, or null when it is not a git repository. */
  async infoFor(root: string): Promise<BaselineInfo | null> {
    const state = await this.stateOf(root);
    if (!state) {
      return null;
    }
    const sessionId = this.sessionIds.get(root);
    return {
      current: state.current ? { kind: 'snapshot', id: state.current } : { kind: 'head' },
      // Only while the session snapshot still exists (20 later snapshots prune it).
      sessionId: state.snapshots.some((snapshot) => snapshot.id === sessionId) ? sessionId : undefined,
      snapshots: state.snapshots.map(({ id, label, createdAt }) => ({ id, label, createdAt })),
    };
  }

  /**
   * Compare the folder with a snapshot from now on, or with HEAD when `id` is undefined.
   * An id that does not exist (any more) also means HEAD.
   */
  async choose(root: string, id: string | undefined): Promise<void> {
    await this.reload(root, { current: id });
  }

  /**
   * Save the files as they are now and compare with them from here on. Then delete the
   * oldest snapshots beyond the budgets (see prune). Throws when the folder is not a git repository.
   */
  async takeSnapshot(root: string, label: string = MANUAL_LABEL): Promise<Snapshot> {
    const snapshot = await this.takeAndPrune(root, label);
    await this.reload(root, { current: snapshot.id });
    return snapshot;
  }

  /**
   * Take the "session start" snapshot of the folder, once per window: later calls return
   * the first call's promise. It is added to the menu but does not become the baseline, so
   * the default stays HEAD. Never throws (in a folder that is not a git repository there is
   * simply no session snapshot).
   *
   * For now a session starts when this window first opens the panel (see the vibeReview.open
   * command). Once agent sessions are known (Claude Code hooks), they call this instead.
   */
  startSession(root: string): Promise<void> {
    let session = this.sessions.get(root);
    if (!session) {
      session = this.takeAndPrune(root, SESSION_START_LABEL)
        .then(async (snapshot) => {
          this.sessionIds.set(root, snapshot.id);
          await this.reload(root, {}); // keep the current choice; only the list changed
        })
        .catch(() => undefined);
      this.sessions.set(root, session);
    }
    return session;
  }

  /** Take a snapshot, then delete the oldest ones beyond the budgets. */
  private async takeAndPrune(root: string, label: string): Promise<Snapshot> {
    const snapshots = this.snapshotsOf(root);
    const snapshot = await snapshots.take(label);
    await this.prune(snapshots);
    return snapshot;
  }

  /**
   * Keep the newest MAX_SESSION_SNAPSHOTS session starts and, separately, the newest
   * MAX_SNAPSHOTS of everything else; delete the rest. The just-taken snapshot is the newest
   * of its kind, so it is always kept.
   */
  private async prune(snapshots: SnapshotStore): Promise<void> {
    const all = await snapshots.list(); // newest first
    const sessions = all.filter((snapshot) => snapshot.label === SESSION_START_LABEL);
    const others = all.filter((snapshot) => snapshot.label !== SESSION_START_LABEL);
    const old = [...sessions.slice(MAX_SESSION_SNAPSHOTS), ...others.slice(MAX_SNAPSHOTS)];
    for (const snapshot of old) {
      await snapshots.delete(snapshot.id);
    }
  }

  /**
   * Read the list of snapshots again and set the folder's choice: `change.current` when
   * given (undefined there means HEAD), otherwise the choice it already had. A choice that
   * is not in the list falls back to HEAD. Then remember it and tell the listeners.
   */
  private async reload(root: string, change: { current?: string }): Promise<void> {
    const previous = await this.stateOf(root);
    const snapshots = await this.snapshotsOf(root).list();
    const wanted = 'current' in change ? change.current : previous?.current;
    const current = snapshots.some((snapshot) => snapshot.id === wanted) ? wanted : undefined;

    this.folders.set(root, Promise.resolve({ snapshots, current }));
    await this.remember(root, current);
    this.fire({ root, baselineChanged: current !== previous?.current });
  }

  /** The folder's state, loaded on first use; undefined when it is not a git repository. */
  private async stateOf(root: string): Promise<FolderState | undefined> {
    let state = this.folders.get(root);
    if (!state) {
      state = this.load(root);
      this.folders.set(root, state);
      // A failure is not kept: the folder may become a repository later (`git init`).
      const failed = state;
      failed.catch(() => {
        if (this.folders.get(root) === failed) {
          this.folders.delete(root);
        }
      });
    }
    return state.catch(() => undefined);
  }

  /** First load: the list from git and the remembered choice, if that snapshot still exists. */
  private async load(root: string): Promise<FolderState> {
    const snapshots = await this.snapshotsOf(root).list();
    const saved = this.choices()[root];
    const current = snapshots.some((snapshot) => snapshot.id === saved) ? saved : undefined;
    if (saved !== undefined && current === undefined) {
      await this.remember(root, undefined); // that snapshot is gone: forget it, back to HEAD
    }
    return { snapshots, current };
  }

  /** All remembered choices, by workspace folder. */
  private choices(): Record<string, string> {
    return this.store.get<Record<string, string>>(CHOICE_KEY) ?? {};
  }

  /** Remember the folder's choice; HEAD (undefined) is stored as no entry. */
  private async remember(root: string, id: string | undefined): Promise<void> {
    const choices = { ...this.choices() };
    if (choices[root] === id) {
      return;
    }
    if (id === undefined) {
      delete choices[root];
    } else {
      choices[root] = id;
    }
    await this.store.update(CHOICE_KEY, choices);
  }

  private fire(change: BaselineChange): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(change);
      } catch {
        // one broken listener must not keep the others from hearing about it
      }
    }
  }
}
