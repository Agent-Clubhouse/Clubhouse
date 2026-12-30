import { describe, expect, it } from 'vitest';
import { overviewChecks, overviewPullRequestState, overviewRelativeAge, sortOverviewByRecent } from './project-overview';

describe('project overview helpers', () => {
  it('recognizes the supported pull request and CI states', () => {
    expect(overviewPullRequestState('OPEN', true)).toBe('draft');
    expect(overviewPullRequestState('OPEN', false)).toBe('open');
    expect(overviewPullRequestState('MERGED', true)).toBe('merged');
    expect(overviewPullRequestState('CLOSED', false)).toBeUndefined();
    expect(overviewChecks('SUCCESS')).toBe('passing');
    expect(overviewChecks('FAILURE')).toBe('failing');
    expect(overviewChecks('ERROR')).toBe('failing');
    expect(overviewChecks('EXPECTED')).toBe('pending');
    expect(overviewChecks('PENDING')).toBe('pending');
    expect(overviewChecks(null)).toBeUndefined();
  });

  it('formats ages without rounding into the next unit or showing negative ages', () => {
    const now = Date.parse('2026-12-30T12:00:00Z');
    expect(overviewRelativeAge('2026-12-30T11:00:01Z', now)).toBe('59m ago');
    expect(overviewRelativeAge(now - 60 * 60_000, now)).toBe('1h ago');
    expect(overviewRelativeAge(now - 24 * 60 * 60_000, now)).toBe('1d ago');
    expect(overviewRelativeAge(now + 1000, now)).toBe('just now');
    expect(overviewRelativeAge('invalid', now)).toBe('');
  });

  it('sorts a copy newest first, with stable ties and invalid dates last', () => {
    const rows: ReadonlyArray<string | number | undefined> = [undefined, 10, '2026-12-30', 'invalid', 10, 0];
    expect(sortOverviewByRecent(rows, (date) => date)).toEqual(['2026-12-30', 10, 10, 0, undefined, 'invalid']);
    expect(rows).toEqual([undefined, 10, '2026-12-30', 'invalid', 10, 0]);
  });
});
