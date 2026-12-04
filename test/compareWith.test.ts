import { describe, expect, it } from 'vitest';
import { compareMenu, describeBaseline, formatTime, menuValue, targetOf } from '../src/ui/compareWith';
import type { BaselineInfo, SnapshotSummary } from '../src/ui/messages';

// Local times, so the expected "14:32" holds in every time zone.
const NOW = new Date(2026, 11, 4, 16, 0);
const at = (day: number, hour: number, minute: number) => new Date(2026, 11, day, hour, minute).toISOString();
const snapshot = (id: string, label: string, createdAt: string): SnapshotSummary => ({ id, label, createdAt });

const manualLate = snapshot('3-c', 'manual', at(4, 14, 32));
const session = snapshot('2-b', 'session start', at(4, 9, 5));
const manualYesterday = snapshot('1-a', 'manual', at(3, 18, 7));
const otherWindow = snapshot('0-z', 'session start', at(2, 8, 0));
const info = (current: BaselineInfo['current'], sessionId?: string): BaselineInfo => ({
  current,
  sessionId,
  snapshots: [manualLate, session, manualYesterday, otherWindow],
});

describe('Compare with menu', () => {
  it('lists HEAD, the session start, the other snapshots newest first, then Take snapshot now', () => {
    expect(compareMenu(info({ kind: 'head' }, '2-b'), NOW)).toEqual([
      { value: 'head', label: 'Last commit (HEAD)' },
      { value: 'snapshot:2-b', label: 'Session start' },
      { value: 'snapshot:3-c', label: 'Snapshot 14:32' },
      { value: 'snapshot:1-a', label: 'Snapshot Dec 3 18:07' },
      { value: 'snapshot:0-z', label: 'Earlier session Dec 2 08:00' },
      { value: 'take', label: 'Take snapshot now' },
    ]);
  });

  it('has no Session start entry before the session snapshot exists', () => {
    const labels = compareMenu({ current: { kind: 'head' }, snapshots: [] }, NOW).map((entry) => entry.label);
    expect(labels).toEqual(['Last commit (HEAD)', 'Take snapshot now']);
  });

  it('turns entries into targets and back', () => {
    expect(targetOf(menuValue({ kind: 'head' }))).toEqual({ kind: 'head' });
    expect(targetOf(menuValue({ kind: 'snapshot', id: '3-c' }))).toEqual({ kind: 'snapshot', id: '3-c' });
    expect(targetOf('take')).toBeUndefined();
  });
});

describe('describeBaseline (status bar)', () => {
  it('says nothing extra for HEAD or outside a git repository', () => {
    expect(describeBaseline(info({ kind: 'head' }), NOW)).toBeUndefined();
    expect(describeBaseline(null, NOW)).toBeUndefined();
  });

  it('names the session start and snapshots briefly', () => {
    expect(describeBaseline(info({ kind: 'snapshot', id: '2-b' }, '2-b'), NOW)).toBe('session start');
    expect(describeBaseline(info({ kind: 'snapshot', id: '3-c' }, '2-b'), NOW)).toBe('snapshot 14:32');
    expect(describeBaseline(info({ kind: 'snapshot', id: '0-z' }, '2-b'), NOW)).toBe('earlier session Dec 2 08:00');
  });
});

describe('formatTime', () => {
  it('shows only the time for today and adds the date otherwise', () => {
    expect(formatTime(new Date(2026, 11, 4, 9, 5), NOW)).toBe('09:05');
    expect(formatTime(new Date(2025, 11, 4, 9, 5), NOW)).toBe('Dec 4 09:05');
  });
});
