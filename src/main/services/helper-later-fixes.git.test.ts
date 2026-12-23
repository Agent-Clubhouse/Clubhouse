import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import type { HelperLifecycleEvalRecord } from '../../shared/helper-evals';
import { findLaterFixes } from './helper-later-fixes';

const DAY = 24 * 60 * 60;
const START = Date.UTC(2026, 10, 1) / 1000;
const NOW = (START + 30 * DAY) * 1000;
const BODY = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n');

let root: string;
let repo: string;

/** One fast-import commit: `changes` are file commands. */
function commit(mark: number, ref: string, day: number, message: string, changes: string[], parents: number[] = []): string {
  const [from, ...merged] = parents;
  return [
    `commit ${ref}`, `mark :${mark}`, `committer Fixture <test@example.invalid> ${START + day * DAY} +0000`,
    `data ${Buffer.byteLength(message)}`, message,
    ...(from ? [`from :${from}`] : []), ...merged.map((parent) => `merge :${parent}`), ...changes, '',
  ].join('\n');
}
const write = (file: string, text: string) => `M 100644 inline ${file}\ndata ${Buffer.byteLength(text)}\n${text}`;

function record(evalId: string, pull: number, projectId = 'project-1'): HelperLifecycleEvalRecord {
  return {
    evalId, projectId, mission: { summary: 'Work', taskProfile: 'implementation', difficulty: null }, execution: { createdAtMs: START * 1000 },
    outcome: { runOutcome: 'completed', artifacts: [{ kind: 'pr', ref: `https://github.com/acme/widgets/pull/${pull}` }] },
  } as unknown as HelperLifecycleEvalRecord;
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'later-fixes-'));
  repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const main = 'refs/remotes/origin/main';
  const side = 'refs/heads/side';
  const stream = [
    commit(1, main, -2, 'Start', [write('src/a.ts', BODY), write('src/b.ts', BODY)]),
    commit(2, main, 1, 'Add the thing (#10)', [write('src/a.ts', `${BODY}\nmore`)], [1]),
    commit(3, side, 1, 'wip', [write('src/b.ts', `${BODY}\nside`)], [1]),
    commit(4, main, 2, 'Merge pull request #11 from acme/side\n\nExtend the other thing', [write('src/b.ts', `${BODY}\nside`)], [2, 3]),
    commit(5, main, 3, 'Move the thing (#12)', ['R src/a.ts src/moved.ts'], [4]),
    commit(6, main, 4, 'Fix the moved thing (#13)', [write('src/moved.ts', `${BODY}\nmore fixed`)], [5]),
    commit(7, main, 5, 'Revert "Extend the other thing" (#14)\n\nReverts acme/widgets#11', [write('src/b.ts', BODY)], [6]),
    commit(8, main, 20, 'Unrelated (#15)', [write('docs/x.md', 'x')], [7]),
    // The local branch is behind, so reading it would miss the later changes.
    'reset refs/heads/main\nfrom :2\n',
  ].join('\n');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  fs.appendFileSync(path.join(repo, '.git', 'config'), '\n[remote "origin"]\n\turl = https://github.com/acme/widgets.git\n[diff]\n\trenames = false\n[log]\n\tshowSignature = true\n');
  execFileSync('git', ['fast-import', '--quiet'], { cwd: repo, input: stream });
});
afterAll(() => { removeTestTempDirSync(root); });

const find = (records: HelperLifecycleEvalRecord[], options: { maxCommits?: number; dir?: string } = {}) =>
  findLaterFixes(records, { now: NOW, projectPaths: new Map([['project-1', options.dir ?? repo]]), maxCommits: options.maxCommits });

describe('later fixes from a real repository', () => {
  it('reads squash merges, merge commits, renames and reverts from the fetched default branch', async () => {
    const found = await find([record('squash', 10), record('merge', 11), record('last', 15)]);
    expect(found.get('squash')).toMatchObject({ status: 'checked', changes: [{ pullRequest: 10 }], candidates: [{ pullRequest: 13, sharedFiles: 1, titleWord: 'fix' }] });
    expect(found.get('merge')).toMatchObject({ status: 'checked', changes: [{ pullRequest: 11 }], candidates: [{ pullRequest: 14, reasons: ['reverts_it', 'same_files_and_fix_title'] }] });
    expect(found.get('last')).toMatchObject({ status: 'unknown', unknownReason: 'history_behind' });
  });

  it('follows renames whatever rename limit the user has set', async () => {
    const dir = path.join(root, 'renames');
    fs.cpSync(repo, dir, { recursive: true });
    fs.appendFileSync(path.join(dir, '.git', 'config'), '\n[diff]\n\trenameLimit = 1\n');
    const main = 'refs/remotes/origin/main';
    const files = ['one', 'two', 'three'];
    const text = (name: string) => Array.from({ length: 30 }, (_, i) => `${name} ${i}`).join('\n');
    const stream = [
      commit(1, main, 21, 'Add three (#20)', files.map((name) => write(`src/${name}.ts`, text(name)))).replace(/\n(?=M 100644)/, `\nfrom ${main}^0\n`),
      commit(2, main, 22, 'Move three (#21)', files.flatMap((name) => [`D src/${name}.ts`, write(`src/new-${name}.ts`, `${text(name)}\nmoved`)]), [1]),
      commit(3, main, 23, 'Fix two (#22)', [write('src/new-two.ts', `${text('two')}\nfixed`)], [2]),
      commit(4, main, 29, 'Unrelated (#23)', [write('docs/y.md', 'y')], [3]),
    ].join('\n');
    execFileSync('git', ['fast-import', '--quiet'], { cwd: dir, input: stream });
    expect((await find([record('one', 20)], { dir })).get('one')).toMatchObject({ status: 'checked', candidates: [{ pullRequest: 22 }] });
  });

  it('doesn\'t take an upstream for origin when origin\'s address has a space', async () => {
    const dir = path.join(root, 'spaced');
    fs.cpSync(repo, dir, { recursive: true });
    execFileSync('git', ['remote', 'set-url', 'origin', '/some folder/widgets.git'], { cwd: dir });
    execFileSync('git', ['remote', 'add', 'upstream', 'https://github.com/acme/widgets.git'], { cwd: dir });
    expect((await find([record('one', 10)], { dir })).get('one')).toMatchObject({ status: 'unknown', unknownReason: 'other_repository' });
  });

  it('doesn\'t take the cut end of a shallow clone for a change of every file', async () => {
    const dir = path.join(root, 'shallow');
    fs.cpSync(repo, dir, { recursive: true });
    const cut = execFileSync('git', ['log', '--format=%H', '--grep=(#10)', 'refs/remotes/origin/main'], { cwd: dir, encoding: 'utf-8' });
    fs.writeFileSync(path.join(dir, '.git', 'shallow'), cut);
    const found = await find([record('cut', 10), record('kept', 12)], { dir });
    expect(found.get('cut')).toMatchObject({ status: 'unknown', unknownReason: 'merge_not_found' });
    expect(found.get('kept')).toMatchObject({ status: 'checked' });
  });

  it('is unknown past the commit limit, not clear', async () => {
    const found = await find([record('old', 10), record('new', 13)], { maxCommits: 3 });
    expect(found.get('old')).toMatchObject({ status: 'unknown', unknownReason: 'over_limit' });
    expect(found.get('new')).toMatchObject({ status: 'checked' });
  });

  it('is unknown when the folder is gone or isn\'t a repository', async () => {
    for (const dir of [path.join(root, 'gone'), root]) {
      expect((await find([record('one', 10)], { dir })).get('one')).toMatchObject({ status: 'unknown', unknownReason: 'no_repository' });
    }
  });

  it('writes nothing to the repository', async () => {
    const refs = () => execFileSync('git', ['for-each-ref'], { cwd: repo, encoding: 'utf-8' });
    const before = [refs(), fs.readdirSync(path.join(repo, '.git')).sort()];
    await find([record('one', 10)]);
    expect([refs(), fs.readdirSync(path.join(repo, '.git')).sort()]).toEqual(before);
  });
});
