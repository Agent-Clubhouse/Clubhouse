import { describe, expect, it, vi } from 'vitest';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));

import { pullRequestRefs } from './helper-pr-refs';

const numbers = (note: string) => pullRequestRefs(note, 'acme/app').map((ref) => Number(ref.ref.split('/').pop()));

describe('pullRequestRefs', () => {
  it('writes a short form as a URL in the given repository', () => {
    expect(pullRequestRefs('PR #12', 'acme/app')).toEqual([{ kind: 'pr', ref: 'https://github.com/acme/app/pull/12' }]);
  });

  it.each<[string, number[]]>([
    ['PR 12', [12]],
    ['PR: #12.', [12]],
    ['Pushed as PR #1234, fixes #99', [1234]],
    ['pull request 45 is green', [45]],
    ['PRs #12, #13 and #14', [12, 13, 14]],
    ['Merged PR #12 as abc1234', [12]],
    ['Squash-merged #12 as 3129b9be4', [12]],
    ['PRs 12 and 13', [12, 13]],
    ['Pushed PRs 12 and 13.', [12, 13]],
    ['PRs #12 and 15 reviews', [12]],
    ['PRs #12 and 15', [12]],
    ['PRs #12, 99 findings fixed', [12]],
    ['PRs 12, 30 left', [12]],
    ['PRs 12 and 14 issues', [12]],
    ['PRs #12/#13', [12, 13]],
    ['PRs #12 and #13, #5937 part 2', [12, 13]],
    ['PR #12 from branch helper/fix', [12]],
    ['PR #12 changes src/main/a.ts', [12]],
    ['Based on other/repo. Pushed PR #12', [12]],
    ['acme/app PR #12', [12]],
    ['PR #12, then PR #12 again', [12]],
  ])('reads %j', (note, expected) => {
    expect(numbers(note)).toEqual(expected);
  });

  it.each([
    '#12', '#5937', 'Merged #5937 phase 2', 'merged #12', 'squash-merged as #12', '#12 was merged', '#12 as planned',
    'Merged PR #7 in other/repo', 'other/repo: merged PR #7', 'PR #7 https://github.com/other/repo/pull/7', 'PRs #7 and #8 in other/repo',
    'fixes #12', 'See issue #12', 'issue #12 merged', 'Merged the fix for #12', 'feat: search (#12)', 'Work on #12 is done',
    'other/repo#12 merged', 'other/repo PR #12', 'https://github.com/other/repo/pull/12', 'https://github.com/acme/app/issues/12',
    'follow-up to PR #12', 'reverts PR #12', 'reviewed PR #12', 'stacked on PR #12', 'not merged #12',
    'PR 2', 'PR 13 of 15', 'PR 12 files changed', 'PR 2026-12-22', 'PR #0', '',
  ])('records nothing for %j', (note) => {
    expect(numbers(note)).toEqual([]);
  });
});
