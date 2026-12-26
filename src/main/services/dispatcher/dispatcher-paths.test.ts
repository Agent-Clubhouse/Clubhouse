import * as path from 'path';
import { app } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getControllerHelperDir, getControllerHelperWorktreePath, getDispatcherChatPath, getDispatcherFolders,
  getDispatcherHelpersPath, getDispatcherMemoryPath, getDispatcherNotesArchivePath, getDispatcherNotesPath,
  getDispatcherPath, isDispatcherChatPath, isDispatcherCoordinatorPath, isDispatcherHelpersPath, isDispatcherPath,
} from './dispatcher-paths';

const home = path.resolve('Home With Spaces');
const base = path.join(home, '.clubhouse-dev');
const appStub = app as { isPackaged: boolean };
const packaged = appStub.isPackaged;

beforeEach(() => {
  appStub.isPackaged = false;
  vi.spyOn(app, 'getPath').mockImplementation(name => name === 'home' ? home : path.resolve('user-data'));
});

afterEach(() => {
  appStub.isPackaged = packaged;
  vi.restoreAllMocks();
});

describe('Dispatcher layout', () => {
  it.each([false, true])('uses the home-based app directory (packaged = %s)', (installed) => {
    appStub.isPackaged = installed;
    const root = path.join(home, installed ? '.clubhouse' : '.clubhouse-dev');
    const coordinator = path.join(root, 'dispatcher');
    const chat = path.join(root, 'dispatcher-chat');
    expect(getDispatcherPath()).toBe(coordinator);
    expect(getDispatcherChatPath()).toBe(chat);
    expect(getDispatcherFolders()).toEqual([coordinator, chat]);
    expect(getDispatcherHelpersPath()).toBe(path.join(root, 'dispatcher-helpers'));
    expect(getDispatcherNotesPath()).toBe(path.join(coordinator, 'notes'));
    expect(getDispatcherNotesArchivePath()).toBe(path.join(coordinator, 'notes-archive'));
    expect(getDispatcherMemoryPath()).toBe(path.join(coordinator, 'memory'));
  });

  it.each([
    { folder: 'dispatcher', matches: isDispatcherCoordinatorPath },
    { folder: 'dispatcher-chat', matches: isDispatcherChatPath },
    { folder: 'dispatcher-helpers', matches: isDispatcherHelpersPath },
  ])('recognizes only the normalized $folder root', ({ folder, matches }) => {
    const root = path.join(base, folder);
    const normalized = [base, 'old', '..', folder, '.', ''].join(path.sep);
    expect(matches(normalized)).toBe(true);
    expect(matches(root.toUpperCase())).toBe(process.platform === 'win32');
    expect(matches(root.split(path.sep).join(path.sep === '/' ? '\\' : '/'))).toBe(process.platform === 'win32');
    for (const other of [undefined, null, '', base, path.join(root, 'child'), root + '-copy', path.join(home, folder)]) {
      expect(matches(other)).toBe(false);
    }
    expect(isDispatcherPath(normalized)).toBe(folder !== 'dispatcher-helpers');
  });

  it('does not treat descendants or the retired assistant as Dispatcher roots', () => {
    for (const p of [getDispatcherMemoryPath(), getControllerHelperDir('agent'), path.join(base, 'assistant'), undefined]) {
      expect(isDispatcherPath(p)).toBe(false);
    }
  });
});

describe('controller helper paths', () => {
  it.each(['a', '7b_C.d-2', 'A'.repeat(128)])('isolates the worktree below helper %s', id => {
    const dir = path.join(base, 'dispatcher-helpers', id);
    expect(getControllerHelperDir(id)).toBe(dir);
    expect(getControllerHelperWorktreePath(id)).toBe(path.join(dir, 'worktree'));
  });

  it.each([
    '', '.', '..', '.hidden', '-flag', '_prefix', 'a'.repeat(129), 'has space', 'nul\0byte',
    '../escape', '..\\escape', 'a/../b', 'a\\b', '/absolute', 'C:\\absolute', '\\\\host\\share', 'file:stream',
  ])('rejects %j before building a helper or worktree path', id => {
    expect(() => getControllerHelperDir(id)).toThrow(/Invalid controller helper id/);
  });

  it('applies the same validation before appending the worktree subdirectory', () => {
    expect(() => getControllerHelperWorktreePath('../escape')).toThrow(/Invalid controller helper id/);
  });
});
