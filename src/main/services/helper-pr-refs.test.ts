import { describe, expect, it, vi } from 'vitest';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));

import { pullRequestRefs } from './helper-pr-refs';

const numbers = (note: string) => pullRequestRefs(note, 'acme/app').map((ref) => Number(ref.ref.split('/').pop()));

describe('pullRequestRefs', () => {
  it('writes a short form as a URL in the given repository', () => {
    expect(pullRequestRefs('PR #12', 'acme/app')).toEqual([{ kind: 'pr', ref: 'https://github.com/acme/app/pull/12' }]);
  });

  it.each<[string, number[]]>([
    ['#12', [12]],
    ['PR 12', [12]],
    ['PR: #12.', [12]],
    ['Pushed as PR #1234, fixes #99', [1234]],
    ['pull request 45 is green', [45]],
    ['PRs #12, #13 and #14', [12, 13, 14]],
    ['squash-merged as #12', [12]],
    ['#12 was merged', [12]],
    ['acme/app PR #12', [12]],
    ['PR #12, then PR #12 again', [12]],
  ])('reads %j', (note, expected) => {
    expect(numbers(note)).toEqual(expected);
  });

  it.each([
    'fixes #12', 'See issue #12', 'issue #12 merged', 'Merged the fix for #12', 'feat: search (#12)', 'Work on #12 is done',
    'other/repo#12 merged', 'other/repo PR #12', 'https://github.com/other/repo/pull/12', 'https://github.com/acme/app/issues/12',
    'follow-up to PR #12', 'reverts PR #12', 'reviewed PR #12', 'stacked on PR #12', 'not merged #12',
    'PR 2', 'PR 13 of 15', 'PR 12 files changed', 'PR 2026-12-22', 'PR #0', '',
  ])('records nothing for %j', (note) => {
    expect(numbers(note)).toEqual([]);
  });
});
