import { describe, expect, it } from 'vitest';
import type { HelperLifecycleEvalRecord } from '../../shared/helper-evals';
import { findLaterFixes, fixTitleWord, laterFixesIn, type MainlineCommit, parseMainline } from './helper-later-fixes';

const DAY = 24 * 60 * 60 * 1000;
const START = Date.UTC(2026, 10, 1);
const NOW = START + 30 * DAY;
const REPO = 'acme/widgets';

const sha = (n: number) => n.toString(16).padStart(40, '0');

function record(over: { pulls?: (number | string)[]; landingCommit?: string; headSha?: string; createdAtMs?: number; taskProfile?: string; projectId?: string | null; evalId?: string } = {}): HelperLifecycleEvalRecord {
  return {
    evalId: over.evalId ?? 'eval-1',
    projectId: over.projectId === undefined ? 'project-1' : over.projectId,
    mission: { summary: 'Work', taskProfile: over.taskProfile ?? 'implementation', difficulty: null },
    execution: { createdAtMs: over.createdAtMs ?? START },
    outcome: {
      runOutcome: 'completed',
      handoff: { how: 'merged', atMs: START, note: '', ...(over.landingCommit ? { landingCommit: over.landingCommit } : {}), ...(over.headSha ? { headSha: over.headSha } : {}) },
      artifacts: (over.pulls ?? []).map((pull) => ({ kind: 'pr' as const, ref: typeof pull === 'string' ? pull : `https://github.com/${REPO}/pull/${pull}` })),
    },
  } as unknown as HelperLifecycleEvalRecord;
}

type Later = Partial<Omit<MainlineCommit, 'files'>> & { day: number; files?: (string | [from: string, to: string])[] };

/** A main line: the helper's PR #10 lands on day 0, then `later`, then something unrelated on day 20. */
function history(later: Later[], options: { landed?: Later; quietAfter?: boolean; truncated?: boolean } = {}) {
  const all: Later[] = [
    { day: -1, title: 'Before', files: ['src/a.ts'] },
    options.landed ?? { day: 0, title: 'Add the thing (#10)', pullRequest: 10, files: ['src/a.ts', 'src/b.ts', 'package-lock.json'] },
    ...later,
    ...(options.quietAfter ? [] : [{ day: 20, title: 'Unrelated (#99)', pullRequest: 99, files: ['docs/x.md'] }]),
  ];
  return {
    truncated: options.truncated ?? false,
    commits: all.map(({ day, files = [], ...commit }, index): MainlineCommit => ({
      sha: sha(index + 1), parents: [sha(index)], atMs: START + day * DAY + 60_000, title: 'Change', pullRequest: null, revertedShas: [], revertedPulls: [],
      ...commit,
      files: files.map((file) => (typeof file === 'string' ? { path: file } : { from: file[0], path: file[1] })),
    })),
  };
}
const LANDED = sha(2);

const look = (later: Later[], options: Parameters<typeof history>[1] & { now?: number; record?: HelperLifecycleEvalRecord; repo?: string | null } = {}) => {
  const subject = options.record ?? record({ pulls: [10] });
  return laterFixesIn([subject], history(later, options), options.repo === undefined ? REPO : options.repo, options.now ?? NOW).get(subject.evalId)!;
};
const fix = (day: number, over: Partial<Later> = {}): Later => ({ day, title: 'Fix the thing (#11)', pullRequest: 11, files: ['src/a.ts'], ...over });

describe('later fix candidates', () => {
  it('takes a fix to the same files on day 6 and keeps why it matched', () => {
    expect(look([fix(6)])).toEqual({
      status: 'checked',
      changes: [{ commit: LANDED, pullRequest: 10, mergedAtMs: START + 60_000 }],
      candidates: [{
        commit: sha(3), pullRequest: 11, mergedAtMs: START + 6 * DAY + 60_000, follows: LANDED,
        reasons: ['same_files_and_fix_title'], titleWord: 'fix', sharedFiles: 1,
      }],
      candidatesOmitted: 0,
    });
  });

  it.each<[string, Later]>([
    ['a fix on day 8', fix(8)],
    ['a feature in the same files', fix(3, { title: 'feat: extend the thing (#11)' })],
    ['a fix elsewhere', fix(3, { files: ['src/other.ts'] })],
    ['a fix that shares only a lockfile', fix(3, { files: ['package-lock.json'] })],
    ['a revert of something else in the same files', fix(3, { title: 'Revert "Other work (#7)" (#11)' })],
  ])('does not take %s', (_name, later) => {
    expect(look([later])).toMatchObject({ status: 'checked', candidates: [] });
  });

  it.each<[string, Partial<Later>]>([
    ['by commit', { title: 'Undo it', revertedShas: [LANDED] }],
    ['by quoted title and number', { title: 'Revert "Add the thing (#10)" (#11)' }],
    ['by quoted title', { title: 'Revert "Add the thing" (#11)' }],
    ['by "Reverts owner/repo#N"', { title: 'Revert it', revertedPulls: [{ repo: REPO, number: 10 }] }],
    ['in its own words', { title: 'revert: hold the thing (#10) for now (#11)' }],
  ])('takes a revert that names the change %s, even with no file left in common', (_name, over) => {
    expect(look([fix(2, { files: [], ...over })]).candidates).toMatchObject([{ reasons: ['reverts_it'], sharedFiles: 0 }]);
  });

  it('does not take a revert of the same number in another repository, or of a revert', () => {
    expect(look([fix(2, { title: 'Revert it', files: [], revertedPulls: [{ repo: 'acme/other', number: 10 }] })]).candidates).toEqual([]);
    expect(look([fix(2, { title: 'Revert "Revert "Add the thing (#10)" (#11)" (#12)' })]).candidates).toEqual([]);
  });

  it('follows a file through renames', () => {
    const later: Later[] = [
      { day: 1, title: 'Move things (#12)', files: [['src/a.ts', 'src/moved.ts']] },
      { day: 2, title: 'Move again (#13)', files: [['src/moved.ts', 'src/deep/moved.ts']] },
      fix(3, { files: ['src/deep/moved.ts'] }),
      fix(4, { files: ['src/moved.ts'] }),
    ];
    expect(look(later).candidates).toMatchObject([{ commit: sha(5), sharedFiles: 1 }]);
  });

  it('is pending until 7 days have passed, with what was found so far', () => {
    expect(look([], { now: START + 6 * DAY, quietAfter: true })).toMatchObject({ status: 'pending', candidates: [] });
    expect(look([fix(1)], { now: START + 6 * DAY, quietAfter: true })).toMatchObject({ status: 'pending', candidates: [{ pullRequest: 11 }] });
  });

  it('is unknown when local history stops before the 7 days do', () => {
    expect(look([fix(1)], { quietAfter: true })).toMatchObject({ status: 'unknown', unknownReason: 'history_behind', candidates: [{ pullRequest: 11 }] });
  });

  it.each<[string, Parameters<typeof look>[1]]>([
    ['merge_not_found', { record: record({ pulls: [44] }) }],
    ['merge_not_found', { record: record({ pulls: [10, 44] }) }],
    ['merge_not_found', { record: record({ pulls: [10], createdAtMs: START + 2 * DAY }) }],
    ['over_limit', { record: record({ pulls: [44] }), truncated: true }],
    ['other_repository', { record: record({ pulls: ['https://github.com/acme/other/pull/10'] }) }],
    ['other_repository', { repo: null }],
    ['only_common_files', { landed: { day: 0, title: 'Bump (#10)', pullRequest: 10, files: ['package.json', 'yarn.lock'] } }],
  ])('is unknown, never clear: %s', (unknownReason, options) => {
    expect(look([], options)).toMatchObject({ status: 'unknown', unknownReason });
  });

  it('finds the change by the landing commit, or by the HEAD a merge commit brought in', () => {
    expect(look([fix(1)], { record: record({ landingCommit: LANDED.slice(0, 40) }), repo: null })).toMatchObject({ status: 'checked', candidates: [{}] });
    const landed: Later = { day: 0, title: 'Add the thing', parents: [sha(1), 'f'.repeat(40)], files: ['src/a.ts'] };
    expect(look([fix(1)], { landed, record: record({ headSha: 'f'.repeat(40) }) })).toMatchObject({ status: 'checked', candidates: [{}] });
  });

  it('does not take the main line commit a helper merely stood on for its work', () => {
    expect(look([fix(1)], { record: record({ headSha: LANDED }) })).toMatchObject({ status: 'unknown', unknownReason: 'merge_not_found', changes: [] });
  });

  it('marks a candidate that is the same helper\'s own next change', () => {
    expect(look([fix(1)], { record: record({ pulls: [10, 11] }) }).candidates).toMatchObject([{ pullRequest: 11, sameHelper: true }]);
  });

  it('ignores a file that more than a tenth of the commits touch', () => {
    const busy = Array.from({ length: 60 }, (_, i): Later => ({ day: 8 + i / 10, title: `Change ${i}`, files: i % 5 ? [] : ['src/a.ts'] }));
    expect(look([fix(1), ...busy]).candidates).toEqual([]);
    expect(look([fix(1, { files: ['src/b.ts'] }), ...busy]).candidates).toHaveLength(1);
  });

  it('lists five candidates and counts the rest', () => {
    const found = look(Array.from({ length: 7 }, (_, i) => fix(1 + i / 10)));
    expect(found.candidates).toHaveLength(5);
    expect(found.candidatesOmitted).toBe(2);
  });
});

describe('reading a title', () => {
  it.each([
    ['fix(ui): line up', 'fix'], ['Fix a crash (#1)', 'fix'], ['Stop the regression', 'regression'], ['hotfix!: x', 'hotfix'],
    ['feat: add a fix button', null], ['docs: how to fix it', null], ['Add a prefix', null], ['Show the fixture', null],
  ])('%s', (title, word) => { expect(fixTitleWord(title)).toBe(word); });
});

describe('parsing the log', () => {
  it('reads squash and merge commits, oldest first, with renames and odd paths', () => {
    const entry = (n: number, parents: string, message: string, files: string) => `\0${sha(n)}\0${parents}\0${100 + n}\0${message}\n\0\n\n${files}\n`;
    const { commits, truncated } = parseMainline(
      entry(3, `${sha(2)} ${sha(9)}`, 'Merge pull request #7 from acme/branch\n\nThe real title', 'R090\told.ts\tnew name.ts\nC100\tx.ts\ty.ts')
      + entry(2, sha(1), 'Fix #3 properly (#5)\n\nThis reverts commit 1234567.\nReverts acme/widgets#4', 'M\tä.ts\nD\tgone.ts'),
      2,
    );
    expect(truncated).toBe(true);
    expect(commits).toEqual([
      { sha: sha(2), parents: [sha(1)], atMs: 102_000, title: 'Fix #3 properly (#5)', pullRequest: 5, revertedShas: ['1234567'], revertedPulls: [{ repo: 'acme/widgets', number: 4 }], files: [{ path: 'ä.ts' }, { path: 'gone.ts' }] },
      { sha: sha(3), parents: [sha(2), sha(9)], atMs: 103_000, title: 'The real title', pullRequest: 7, revertedShas: [], revertedPulls: [], files: [{ path: 'new name.ts', from: 'old.ts' }, { path: 'y.ts' }] },
    ]);
    expect(parseMainline('')).toEqual({ commits: [], truncated: false });
  });
});

describe('records that need no history', () => {
  it('says why, without looking for a project', async () => {
    const found = await findLaterFixes([
      record({ evalId: 'review', taskProfile: 'review', pulls: [10] }),
      record({ evalId: 'none' }),
      record({ evalId: 'homeless', pulls: [10], projectId: null }),
      record({ evalId: 'removed', pulls: [10] }),
    ], { now: NOW, projectPaths: new Map() });
    expect(found.get('review')).toMatchObject({ status: 'not_applicable' });
    expect(found.get('none')).toMatchObject({ status: 'unknown', unknownReason: 'no_pull_request' });
    expect(found.get('homeless')).toMatchObject({ status: 'unknown', unknownReason: 'no_repository' });
    expect(found.get('removed')).toMatchObject({ status: 'unknown', unknownReason: 'no_repository' });
  });
});
