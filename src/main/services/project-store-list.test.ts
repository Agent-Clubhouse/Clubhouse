/**
 * list() on a real disk (#4474): it parses projects.json once per version of
 * the file, and returns what a fresh read would.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

const base = vi.hoisted(() => ({ dir: '' }));

vi.mock('./base-dir', () => ({ getBaseDirPath: () => base.dir }));
// A copy of the real module, so a test can watch or fail single calls.
vi.mock('fs', async (original) => ({
  ...await original<typeof import('fs')>(),
  promises: await import('fs/promises'),
}));
vi.mock('fs/promises', async (importOriginal) => ({ ...await importOriginal<typeof import('fs/promises')>() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./finished-quick-agents-store', () => ({ moveFinishedQuickAgents: vi.fn() }));
vi.mock('./badge-settings', () => ({ getSettings: vi.fn(), saveSettings: vi.fn() }));
vi.mock('./sound-service', () => ({ getSettings: vi.fn(), saveSettings: vi.fn() }));

import { appLog } from './log-service';
import { moveFinishedQuickAgents } from './finished-quick-agents-store';
import { list, peekListedProject, peekListedProjects, peekProjectsChecked, update } from './project-store';

const one = { id: 'proj_one', name: 'One', path: path.resolve('/one') };
const two = { id: 'proj_two', name: 'Two', path: path.resolve('/two') };
const registry = (...projects: unknown[]) => JSON.stringify({ version: 1, projects });

let storePath: string;
const put = (text: string) => fsp.writeFile(storePath, text, 'utf-8');
const onDisk = async () => JSON.parse(await fsp.readFile(storePath, 'utf-8'));
const diskFull = () => Object.assign(new Error('no space left'), { code: 'ENOSPC' });

beforeEach(async () => {
  base.dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'project-store-list-'));
  storePath = path.join(base.dir, 'projects.json');
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await fsp.rm(base.dir, { recursive: true, force: true });
});

describe('list() with an unchanged file', () => {
  it('neither reads the file nor creates the folder again', async () => {
    await put(registry(one, two));
    await list();
    const read = vi.spyOn(fsp, 'readFile');
    const mkdir = vi.spyOn(fsp, 'mkdir');

    for (let i = 0; i < 1000; i++) await list();

    expect(read).not.toHaveBeenCalled();
    expect(mkdir).not.toHaveBeenCalled();
    await expect(list()).resolves.toEqual([one, two]);
  });

  it('gives each caller its own copy', async () => {
    await put(registry(one, two));
    const first = await list();
    first[0].name = 'Changed by a caller';
    first.pop();
    const second = await list();
    second[0].name = 'Changed again';

    await expect(list()).resolves.toEqual([one, two]);
  });

  it('gives them without waiting once read, and not while they are changing', async () => {
    await put(registry(one, two));
    expect(peekListedProjects()).toBeUndefined();
    await list();
    const peeked = peekListedProjects();
    expect(peeked).toEqual([one, two]);
    peeked![0].name = 'edited copy';
    expect(peekListedProjects()).toEqual([one, two]);
    expect(peekListedProject(two.path)).toEqual(two);
    const changing = update(one.id, { displayName: 'New' });
    expect(peekListedProjects()).toBeUndefined();
    await changing;
  });

  it('warns about a malformed entry once', async () => {
    await put(registry(one, { nonsense: true }));

    for (let i = 0; i < 3; i++) await expect(list()).resolves.toEqual([one]);

    expect(vi.mocked(appLog).mock.calls.filter(([, , message]) => message.startsWith('Dropped 1 malformed'))).toHaveLength(1);
  });
});

describe('list() after the file changes', () => {
  it('sees an edit made outside the app', async () => {
    await put(registry(one));
    await list();

    await put(registry(one, two));

    await expect(list()).resolves.toEqual([one, two]);
  });

  it('sees a replacement with the same size and modification time', async () => {
    const when = new Date('2026-01-01T00:00:00Z');
    await put(registry(one));
    await fsp.utimes(storePath, when, when);
    await list();

    const replacement = path.join(base.dir, 'replacement.json');
    await fsp.writeFile(replacement, registry({ ...one, name: 'Uno' }), 'utf-8');
    await fsp.utimes(replacement, when, when);
    await fsp.rename(replacement, storePath);

    await expect(list()).resolves.toEqual([{ ...one, name: 'Uno' }]);
  });

  it('sees a change made through the store', async () => {
    await put(registry(one, two));
    await list();

    await update(one.id, { displayName: 'Renamed' });

    await expect(list()).resolves.toEqual([{ ...one, displayName: 'Renamed' }, two]);
  });
});

describe('list() with a file in an older format', () => {
  it('migrates it once', async () => {
    await put(JSON.stringify([one, two]));
    const open = vi.spyOn(fsp, 'open');
    const rename = vi.spyOn(fsp, 'rename');

    await expect(list()).resolves.toEqual([one, two]);
    expect(open).toHaveBeenCalledTimes(2);
    expect(open.mock.calls.map(([file]) => path.basename(String(file)))).toEqual([
      expect.stringMatching(/^\.projects\.json\.bak\.tmp-\d+-\d+$/),
      expect.stringMatching(/^\.projects\.json\.tmp-\d+-\d+$/),
    ]);
    expect(rename.mock.calls.map(([, to]) => String(to))).toEqual([`${storePath}.bak`, storePath]);

    open.mockClear();
    rename.mockClear();
    for (let i = 0; i < 2; i++) await expect(list()).resolves.toEqual([one, two]);
    expect(open).not.toHaveBeenCalled();
    expect(rename).not.toHaveBeenCalled();
    await expect(onDisk()).resolves.toEqual({ version: 1, projects: [one, two] });
  });

  it('does not try a failed rewrite again on every call', async () => {
    await put(JSON.stringify([one, two]));
    const rename = vi.spyOn(fsp, 'rename').mockRejectedValue(diskFull());

    for (let i = 0; i < 5; i++) await expect(list()).resolves.toEqual([one, two]);

    expect(rename).toHaveBeenCalledTimes(1);
    await expect(onDisk()).resolves.toEqual([one, two]);
  });

  it('does not merge duplicates again on every call when the rewrite fails', async () => {
    const again = { ...one, id: 'proj_again', color: 'red' };
    await put(registry(one, again));
    vi.spyOn(fsp, 'rename').mockRejectedValue(diskFull());

    for (let i = 0; i < 5; i++) await expect(list()).resolves.toEqual([{ ...one, color: 'red' }]);

    expect(moveFinishedQuickAgents).toHaveBeenCalledTimes(1);
  });

  it('tries a failed rewrite again after a short wait', async () => {
    // Only the clock is faked: the disk is real.
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.now();
    await put(registry(one, { ...one, id: 'proj_again' }));
    const rename = vi.spyOn(fsp, 'rename').mockRejectedValueOnce(diskFull());
    await list();

    vi.setSystemTime(start + 29_999);
    await list();
    expect(rename.mock.calls.map(([, to]) => String(to))).toEqual([`${storePath}.bak`]);
    await expect(peekProjectsChecked({ strict: true })).resolves.toMatchObject({ readable: false });

    vi.setSystemTime(start + 30_000);
    await expect(list()).resolves.toEqual([one]);
    expect(rename.mock.calls.map(([, to]) => String(to))).toEqual([`${storePath}.bak`, `${storePath}.bak`, storePath]);
    await expect(peekProjectsChecked({ strict: true })).resolves.toEqual({ projects: [one], readable: true });
    rename.mockClear();
    await expect(list()).resolves.toEqual([one]);
    expect(rename).not.toHaveBeenCalled();
  });

  it('rewrites it with the next change', async () => {
    await put(JSON.stringify([one, two]));
    const rename = vi.spyOn(fsp, 'rename').mockRejectedValue(diskFull());
    await list();
    rename.mockRestore();

    await update(one.id, { displayName: 'Renamed' });

    await expect(onDisk()).resolves.toMatchObject({ version: 1, projects: [{ ...one, displayName: 'Renamed' }, two] });
    await expect(list()).resolves.toEqual([{ ...one, displayName: 'Renamed' }, two]);
  });
});
