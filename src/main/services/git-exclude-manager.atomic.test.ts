/** Disposable native files; injected publication failures never touch a real repository. */
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { removeTestTempDir } from '../../../test/temp-dir';

const fixture = vi.hoisted(() => ({
  failCopy: false, failOpen: false, delays: [] as number[], events: [] as string[],
  failure: Object.assign(new Error('rename refused'), { code: 'EEXIST' }),
}));
vi.mock('fs', async original => ({ ...await original<typeof import('fs')>(), promises: await import('fs/promises') }));
vi.mock('fs/promises', async original => {
  const actual = await original<typeof import('fs/promises')>();
  return {
    ...actual,
    open: vi.fn(async (...args: Parameters<typeof actual.open>) => {
      if (fixture.failOpen) throw Object.assign(new Error('staging denied'), { code: 'EACCES' });
      const handle = await actual.open(...args);
      const write = handle.writeFile.bind(handle), sync = handle.sync.bind(handle), close = handle.close.bind(handle);
      vi.spyOn(handle, 'writeFile').mockImplementation(async (...params) => { await write(...params); fixture.events.push('written'); });
      vi.spyOn(handle, 'sync').mockImplementation(async () => { await sync(); fixture.events.push('synced'); });
      vi.spyOn(handle, 'close').mockImplementation(async () => { await close(); fixture.events.push('closed'); fixture.failOpen = true; });
      return handle;
    }),
    rename: vi.fn(async (..._args: Parameters<typeof actual.rename>) => {
      expect(fixture.events.slice(0, 3)).toEqual(['written', 'synced', 'closed']);
      throw fixture.failure;
    }),
    copyFile: vi.fn(async (...args: Parameters<typeof actual.copyFile>) => {
      expect(fixture.events.slice(0, 3)).toEqual(['written', 'synced', 'closed']);
      // Reopening has been forbidden since close; recovery must use this candidate.
      if (fixture.failCopy) throw Object.assign(new Error('copy refused'), { code: 'ENOSPC' });
      await actual.copyFile(...args);
    }),
    rm: vi.fn(actual.rm),
  };
});
import { addExclusions } from './git-exclude-manager';
import { _setRenameSleepForTesting, RENAME_RETRY_DELAYS_MS } from '../util/atomic-file';

let root: string, exclude: string, restoreSleep: () => void;
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const original = '# keep\n*.log\n';
const replacement = '# keep\n*.log\n# >>> durable\nkept\n# <<< durable\n';
beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'exclude-atomic-')));
  exclude = path.join(root, '.git', 'info', 'exclude');
  fs.mkdirSync(path.dirname(exclude), { recursive: true }); fs.writeFileSync(exclude, original);
  fixture.failCopy = false; fixture.failOpen = false; fixture.events = []; fixture.delays = [];
  restoreSleep = _setRenameSleepForTesting(async ms => { fixture.delays.push(ms); });
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
});
afterEach(async () => {
  Object.defineProperty(process, 'platform', platform); restoreSleep();
  await removeTestTempDir(root);
});

it.each([false, true])('keeps the single flushed candidate until copy recovery finishes (copy fails: %s)', async failCopy => {
  fixture.failCopy = failCopy;
  const saving = addExclusions(root, 'durable', ['kept']);
  if (failCopy) await expect(saving).rejects.toBe(fixture.failure);
  else await expect(saving).resolves.toBeUndefined();
  const [temp, target] = vi.mocked(fsp.rename).mock.calls[0];
  expect(target).toBe(exclude);
  expect(fsp.copyFile).toHaveBeenCalledExactlyOnceWith(temp, exclude);
  expect(fsp.open).toHaveBeenCalledTimes(1);
  expect(fixture.events).toEqual(['written', 'synced', 'closed']);
  expect(fsp.rename).toHaveBeenCalledTimes(RENAME_RETRY_DELAYS_MS.length + 1);
  expect(fixture.delays).toEqual([...RENAME_RETRY_DELAYS_MS]);
  expect(fs.readFileSync(exclude, 'utf8')).toBe(failCopy ? original : replacement);
  if (failCopy) {
    expect(fsp.rm).not.toHaveBeenCalled();
    expect(fs.readFileSync(temp, 'utf8')).toBe(replacement);
    expect(fs.readdirSync(path.dirname(exclude)).sort()).toEqual([path.basename(String(temp)), 'exclude'].sort());
  } else {
    expect(fsp.rm).toHaveBeenCalledExactlyOnceWith(temp, { force: true });
    expect(fs.existsSync(temp)).toBe(false);
    expect(fs.readdirSync(path.dirname(exclude))).toEqual(['exclude']);
  }
});
