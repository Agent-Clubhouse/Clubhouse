/** Actual CLI-home/shell-cache composition; shell execution and all file IO are inert. */
import { afterEach, expect, it, vi } from 'vitest';
import * as path from 'path';
vi.mock('child_process', async original => ({ ...await original<typeof import('child_process')>(), execSync: vi.fn(() => ''), execFile: vi.fn(), execFileSync: vi.fn() }));
vi.mock('electron', () => ({ app: { getPath: () => path.resolve('/fake/home'), isPackaged: false } }));
vi.mock('fs/promises', () => ({ realpath: vi.fn(async value => path.resolve(value)), stat: vi.fn(async () => ({ dev: 1n, ino: 1n })) }));
vi.mock('./read-only-worktree-file', () => ({ readOnlyWorktreeFile: vi.fn(async () => ({ state: 'missing' })) }));
import { execSync, execFile, execFileSync } from 'child_process';
import * as fs from 'fs/promises';
import { getShellEnvironment, invalidateShellEnvironmentCache, isShellEnvironmentCached } from '../util/shell';
import { readCliConfigScopes } from './cli-config-scopes';
import { readOnlyWorktreeFile } from './read-only-worktree-file';
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); invalidateShellEnvironmentCache(); });
it.each(['darwin', 'linux'])('B: a cold %s cache refuses before any shell, cache warm-up or source IO', async platform => {
  vi.stubGlobal('process', Object.create(process, { platform: { value: platform } })); invalidateShellEnvironmentCache();
  expect(isShellEnvironmentCached()).toBe(false);
  for (const provider of ['claude-code', 'codex-cli', 'copilot-cli'] as const) expect(await readCliConfigScopes(provider)).toEqual({ status: 'unavailable', scopes: [] });
  expect(isShellEnvironmentCached()).toBe(false); expect(execSync).not.toHaveBeenCalled(); expect(execFile).not.toHaveBeenCalled(); expect(execFileSync).not.toHaveBeenCalled();
  expect(fs.realpath).not.toHaveBeenCalled(); expect(readOnlyWorktreeFile).not.toHaveBeenCalled();
});
it('uses a committed POSIX cache without executing or warming a shell again', async () => {
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'darwin' } })); invalidateShellEnvironmentCache();
  getShellEnvironment(); expect(execSync).toHaveBeenCalledOnce(); vi.mocked(execSync).mockClear();
  expect((await readCliConfigScopes('copilot-cli')).status).toBe('ok'); expect(readOnlyWorktreeFile).toHaveBeenCalled();
  expect(execSync).not.toHaveBeenCalled(); expect(execFile).not.toHaveBeenCalled();
});
it('keeps Windows process-env directory resolution passive even with an empty cache', async () => {
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } })); vi.stubEnv('COPILOT_HOME', path.resolve('/fake/copilot-user')); invalidateShellEnvironmentCache();
  const result = await readCliConfigScopes('copilot-cli'); expect(result.status).toBe('ok');
  expect(result.scopes.find(source => source.scope === 'global')?.file).toBe(path.join(path.resolve('/fake/copilot-user'), 'settings.json'));
  expect(execSync).not.toHaveBeenCalled(); expect(execFile).not.toHaveBeenCalled(); expect(execFileSync).not.toHaveBeenCalled();
});
