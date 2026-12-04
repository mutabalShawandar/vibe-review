import { MANUAL_LABEL, SESSION_START_LABEL } from '../core/snapshotLabels';
import type { BaselineInfo, CompareTarget, SnapshotSummary } from '../core/types';

// Names for what the diagram compares with, shared by the "Compare with" menu in the webview
// and the status bar in the host, so both always say the same thing. Plain functions without
// VS Code or React, so they are unit tested (test/compareWith.test.ts).

/** One entry of the "Compare with" menu. */
export interface CompareMenuEntry {
  /** The value of the menu option; see `menuValue` and `TAKE_SNAPSHOT_VALUE`. */
  value: string;
  label: string;
}

/** The menu value of the entry that takes a new snapshot instead of picking one. */
export const TAKE_SNAPSHOT_VALUE = 'take';

/** The menu value that stands for a compare target (a menu option value must be a string). */
export function menuValue(target: CompareTarget): string {
  return target.kind === 'head' ? 'head' : `snapshot:${target.id}`;
}

/** The compare target of a menu value, or undefined for "Take snapshot now" and anything unknown. */
export function targetOf(value: string): CompareTarget | undefined {
  if (value === 'head') {
    return { kind: 'head' };
  }
  if (value.startsWith('snapshot:')) {
    return { kind: 'snapshot', id: value.slice('snapshot:'.length) };
  }
  return undefined;
}

/**
 * The entries of the "Compare with" menu, in order: the last commit, this window's session
 * start (when it was taken), every other snapshot newest first with its time, and finally
 * the entry that takes a new snapshot.
 * @param now the current time, so a snapshot from today shows only its time.
 */
export function compareMenu(info: BaselineInfo, now: Date = new Date()): CompareMenuEntry[] {
  const entries: CompareMenuEntry[] = [{ value: 'head', label: 'Last commit (HEAD)' }];
  const session = info.snapshots.find((snapshot) => snapshot.id === info.sessionId);
  if (session) {
    entries.push({ value: menuValue({ kind: 'snapshot', id: session.id }), label: 'Session start' });
  }
  for (const snapshot of info.snapshots) {
    if (snapshot !== session) {
      entries.push({ value: menuValue({ kind: 'snapshot', id: snapshot.id }), label: capitalize(snapshotName(snapshot, now)) });
    }
  }
  entries.push({ value: TAKE_SNAPSHOT_VALUE, label: 'Take snapshot now' });
  return entries;
}

/**
 * What the diagram compares with, in a few lowercase words for "3 changed since ...", or
 * undefined when it is the last commit (then the status bar says nothing extra, as before).
 * E.g. "session start", "snapshot 14:32".
 */
export function describeBaseline(info: BaselineInfo | null | undefined, now: Date = new Date()): string | undefined {
  if (!info || info.current.kind === 'head') {
    return undefined;
  }
  if (info.current.id === info.sessionId) {
    return SESSION_START_LABEL;
  }
  const id = info.current.id;
  const snapshot = info.snapshots.find((candidate) => candidate.id === id);
  return snapshot ? snapshotName(snapshot, now) : 'a snapshot';
}

/**
 * A snapshot that is not this window's session start, named by why it was taken and when:
 * "snapshot 14:32" (taken by hand), "earlier session 14:32" (the session start of an earlier
 * window), or its own label for anything else ("last prompt 14:32", later on).
 */
function snapshotName(snapshot: SnapshotSummary, now: Date): string {
  const kind =
    snapshot.label === MANUAL_LABEL ? 'snapshot' : snapshot.label === SESSION_START_LABEL ? 'earlier session' : snapshot.label;
  return `${kind} ${formatTime(new Date(snapshot.createdAt), now)}`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * A short local time: "14:32" for today, "Dec 3 14:32" for another day. Built by hand
 * instead of with toLocaleString, so it is short and the same on every machine.
 */
export function formatTime(time: Date, now: Date = new Date()): string {
  const clock = `${String(time.getHours()).padStart(2, '0')}:${String(time.getMinutes()).padStart(2, '0')}`;
  const sameDay =
    time.getFullYear() === now.getFullYear() && time.getMonth() === now.getMonth() && time.getDate() === now.getDate();
  return sameDay ? clock : `${MONTHS[time.getMonth()]} ${time.getDate()} ${clock}`;
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
