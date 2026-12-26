import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { errorTypeOf } from '../telemetry/types';
import {
  agentsDir, assertControllerHelperStore, branchFromProblem, clubhouseDir, isInsideDispatcherHelpersDir,
  planControllerHelperWorktree, planDurableWorktree, resolveAgentWorktreePath,
} from './agent-worktree-plan';

vi.mock('./base-dir', () => ({ getBaseDirPath: () => path.resolve('base') }));

const project = path.join('projects', 'sample');
const store = path.resolve('base', 'dispatcher-helpers');
const params = { name: 'agent', color: 'blue' };
const controller = { ...params, controllerHelper: true } as const;

function expectValidation(plan: () => unknown, message: RegExp) {
  try {
    plan();
  } catch (error) {
    expect(errorTypeOf(error)).toBe('validation');
    expect(error).toMatchObject({ message: expect.stringMatching(message) });
    return;
  }
  expect.fail('Expected validation to refuse the plan');
}

describe('durable worktrees', () => {
  it('keeps paths relative to the supplied project and derives standby from the chosen folder', () => {
    const root = path.join(project, '.clubhouse');
    expect(clubhouseDir(project)).toBe(root);
    expect(agentsDir(project)).toBe(path.join(root, 'agents'));
    expect(planDurableWorktree(project, 'agent', { folderName: 'worker_1' })).toStrictEqual({
      folder: 'worker_1', wtPath: path.join(root, 'agents', 'worker_1'), branch: 'worker_1/standby', branchNamed: false,
    });
  });

  it('preserves an explicit branch and starting point independently of the agent name', () => {
    expect(planDurableWorktree(project, 'agent', { branchName: 'fix/ui', branchFrom: 'origin/main~2' })).toStrictEqual({
      folder: 'agent', wtPath: path.join(project, '.clubhouse', 'agents', 'agent'),
      branch: 'fix/ui', branchNamed: true, branchFrom: 'origin/main~2',
    });
  });

  it.each(['..', '../peer', 'a/b', 'a\\b', 'CON', path.resolve('outside')])('rejects folder %j', (name) => {
    expect(() => resolveAgentWorktreePath(project, name)).toThrow();
  });

  it('refuses explicitly empty overrides instead of selecting defaults', () => {
    expectValidation(() => planDurableWorktree(project, 'ok', { folderName: '' }), /name for the agent/);
    expectValidation(() => planDurableWorktree(project, 'ok', { branchName: '' }), /branch name/);
  });

  it('tags validation failures in folder, branch, then starting-point order', () => {
    const bad = { branchName: 'fix//ui', branchFrom: '-a' };
    expectValidation(() => planDurableWorktree(project, 'a/b', bad), /agent name/);
    expectValidation(() => planDurableWorktree(project, 'ok', bad), /branch name/);
    expectValidation(() => planDurableWorktree(project, 'ok', { branchFrom: '' }), /branch or commit/);
  });
});

describe('branchFromProblem', () => {
  it.each(['origin/feature-x', 'refs/tags/v1.0', 'HEAD^', 'deadbeef', 'a'.repeat(256)])('accepts %s', (ref) => {
    expect(branchFromProblem(ref)).toBeNull();
  });

  it.each([
    [null, /Enter/], [42, /Enter/], ['', /Enter/], ['a'.repeat(257), /256/], ['--help', /start with -/],
    ['two words', /spaces/], ['a\u00a0b', /spaces/], ['a\0b', /control/], ['v1\x7f', /control/],
  ] as const)('explains invalid starting ref %j', (ref, problem) => {
    expect(branchFromProblem(ref)).toMatch(problem);
  });
});

describe('Dispatcher helpers', () => {
  const dir = path.join(store, 'h-1');

  it.each([undefined, ''])('uses scratch and ignores git options when target is %j', (targetProjectPath) => {
    expect(planControllerHelperWorktree('h-1', 'agent', { ...controller, targetProjectPath, folderName: '../bad', branchFrom: '-' }))
      .toStrictEqual({ folder: 'h-1', wtPath: dir, controllerHelperDir: dir, branch: '', branchNamed: false, scratchDir: true });
  });

  it('keeps the checkout under the helper id when targeting another repository', () => {
    expect(planControllerHelperWorktree('h-1', 'agent', {
      ...controller, targetProjectPath: project, folderName: 'review', branchFrom: 'v2',
    })).toStrictEqual({
      folder: 'review', branch: 'review/standby', branchNamed: false, branchFrom: 'v2',
      wtPath: path.join(dir, 'worktree'), controllerHelperDir: dir, gitRepoPath: project,
    });
  });

  it('tags invalid ids, folders and git options', () => {
    const target = { ...controller, targetProjectPath: project };
    expectValidation(() => planControllerHelperWorktree('../x', 'agent', controller), /helper id/);
    expectValidation(() => planControllerHelperWorktree('h-1', 'bad/name', target), /agent name/);
    expectValidation(() => planControllerHelperWorktree('h-1', 'agent', { ...target, folderName: '' }), /name for the agent/);
    expectValidation(() => planControllerHelperWorktree('h-1', 'agent', { ...target, branchName: '-bad' }), /branch name/);
  });

  it('allows only strict descendants after resolving traversal', () => {
    expect(isInsideDispatcherHelpersDir(dir)).toBe(true);
    expect(isInsideDispatcherHelpersDir(path.join(dir, 'worktree'))).toBe(true);
    expect(isInsideDispatcherHelpersDir(store)).toBe(false);
    expect(isInsideDispatcherHelpersDir(store + '-other')).toBe(false);
    expect(isInsideDispatcherHelpersDir([dir, '..', '..', 'escape'].join(path.sep))).toBe(false);
  });

  it('restricts controller records to the store itself and allows ordinary project helpers', () => {
    expect(() => assertControllerHelperStore(store, controller)).not.toThrow();
    for (const folder of [project, dir, path.resolve('base', 'dispatcher')]) {
      expectValidation(() => assertControllerHelperStore(folder, controller), /must be stored/);
    }
    expect(() => assertControllerHelperStore(project, { ...params, parentAgentId: 'parent' })).not.toThrow();
  });

  it.each(['dispatcher', 'dispatcher-chat'])('blocks parented helpers in %s but allows its owner', (folder) => {
    const root = path.resolve('base', folder);
    expectValidation(() => assertControllerHelperStore(root, { ...params, parentAgentId: 'parent' }), /cannot be stored/);
    expect(() => assertControllerHelperStore(root, params)).not.toThrow();
  });
});
