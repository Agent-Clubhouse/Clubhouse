import { removeTestTempDirSync } from '../../../test/temp-dir';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const hooks = vi.hoisted(() => ({
  /** Called before each exclusive create in the archive; may throw or return bytes to write instead. */
  beforeWrite: null as null | ((file: string, bytes: Buffer) => Buffer | void),
  /** Called before each unlink; may throw. */
  beforeUnlink: null as null | ((file: string) => void),
}));

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return {
    ...actual,
    open: async (file: string, flags: string | number, mode?: number) => {
      const handle = await actual.open(file, flags, mode);
      if (flags !== 'wx' || !hooks.beforeWrite) return handle;
      const hook = hooks.beforeWrite;
      const write = handle.writeFile.bind(handle);
      // Swap only this handle's write: the hook may fail it or change the bytes written.
      (handle as { writeFile: unknown }).writeFile = async (bytes: Buffer) => {
        const out = hook(file, bytes);
        return write(out ?? bytes);
      };
      return handle;
    },
    unlink: async (file: string) => {
      hooks.beforeUnlink?.(file);
      return actual.unlink(file);
    },
  };
});

vi.mock('./log-service', () => ({ appLog: vi.fn() }));

import { appLog } from './log-service';
import { archiveSavedDispatcherLead, RETIRED_RECOVERY_DIR } from './retired-dispatcher-lead';

describe('archiveSavedDispatcherLead (#5646)', () => {
  let dir: string;
  beforeEach(() => {
    vi.clearAllMocks();
    hooks.beforeWrite = null;
    hooks.beforeUnlink = null;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-lead-'));
  });
  afterEach(() => {
    removeTestTempDirSync(dir);
  });

  const outbox = JSON.stringify({ v: 1, items: [{ id: 'm1', text: 'synthetic typed text' }] });
  const lead = JSON.stringify({ record: { v: 1, lead: 'abc', rev: 3 }, heard: {} });
  const others = ['settings.json', 'dispatcher.json', 'pairing-bindings.json', 'annex-peers.json', 'dispatcher-lead-notes.txt'];
  const stale = [
    'dispatcher-lead.json', 'dispatcher-lead.json.unreadable', 'dispatcher-lead.json.unreadable.3', '.dispatcher-lead.json.tmp-4242-7',
    'dispatcher-lead-outbox.json', 'dispatcher-lead-outbox.json.unreadable.1', 'dispatcher-lead-outbox.json.tmp-12-1',
  ];
  const bytesOf = (name: string) => (name.includes('outbox') ? `${outbox}:${name}` : `${lead}:${name}`);
  const archives = () => {
    const root = path.join(dir, RETIRED_RECOVERY_DIR);
    return fs.existsSync(root) ? fs.readdirSync(root).sort().map((d) => path.join(root, d)) : [];
  };
  const archived = (archive: string) => Object.fromEntries(fs.readdirSync(archive).sort().map((n) => [n, fs.readFileSync(path.join(archive, n), 'utf8')]));
  const seed = (names: string[]) => { for (const name of names) fs.writeFileSync(path.join(dir, name), bytesOf(name)); };
  const leftInPlace = () => fs.readdirSync(dir).filter((n) => n !== RETIRED_RECOVERY_DIR).sort();
  const expectNoPathsLogged = () => {
    for (const call of vi.mocked(appLog).mock.calls) expect(JSON.stringify(call)).not.toContain(dir);
  };

  it('copies every Lead file and its copies byte for byte, then removes the originals', async () => {
    seed([...stale, ...others]);
    const result = await archiveSavedDispatcherLead(dir);

    expect(result.failure).toBeUndefined();
    expect(result.archived).toEqual([...stale].sort());
    expect(result.removed).toEqual([...stale].sort());
    expect(leftInPlace()).toEqual([...others].sort());
    const [archive] = archives();
    expect(archives()).toHaveLength(1);
    expect(archived(archive)).toEqual(Object.fromEntries([...stale].sort().map((n) => [n, bytesOf(n)])));
    expect(appLog).toHaveBeenCalledTimes(1);
    expect(appLog).toHaveBeenCalledWith('core:dispatcher', 'info', expect.stringContaining('Lead'), { meta: { archived: 7, removed: 7 } });
  });

  it('copies unreadable, malformed, empty and binary files without parsing them', async () => {
    fs.writeFileSync(path.join(dir, 'dispatcher-lead.json'), '{"record": [not json');
    fs.writeFileSync(path.join(dir, 'dispatcher-lead-outbox.json'), '');
    fs.writeFileSync(path.join(dir, 'dispatcher-lead-outbox.json.unreadable'), Buffer.from([0xff, 0xfe, 0x00]));

    const result = await archiveSavedDispatcherLead(dir);
    expect(result.failure).toBeUndefined();
    expect(leftInPlace()).toEqual([]);
    const [archive] = archives();
    expect(fs.readFileSync(path.join(archive, 'dispatcher-lead.json'), 'utf8')).toBe('{"record": [not json');
    expect(fs.readFileSync(path.join(archive, 'dispatcher-lead-outbox.json')).length).toBe(0);
    expect([...fs.readFileSync(path.join(archive, 'dispatcher-lead-outbox.json.unreadable'))]).toEqual([0xff, 0xfe, 0x00]);
  });

  it('keeps every original and removes nothing when a copy fails', async () => {
    seed([...stale, ...others]);
    let n = 0;
    hooks.beforeWrite = () => { if (++n === 3) throw Object.assign(new Error('ENOSPC: no space'), { code: 'ENOSPC' }); };

    const result = await archiveSavedDispatcherLead(dir);
    expect(result.failure).toBe('copy_failed');
    expect(result.removed).toEqual([]);
    expect(leftInPlace()).toEqual([...stale, ...others].sort());
    for (const name of stale) expect(fs.readFileSync(path.join(dir, name), 'utf8')).toBe(bytesOf(name));
    expect(appLog).toHaveBeenCalledWith('core:dispatcher', 'warn', 'Retired Lead files kept', { meta: { kind: 'copy_failed' } });
    expectNoPathsLogged();
  });

  it('keeps every original and removes nothing when a copy comes back short', async () => {
    seed(stale);
    hooks.beforeWrite = (file, bytes) => (file.endsWith('dispatcher-lead-outbox.json') ? bytes.subarray(0, 5) : undefined);

    const result = await archiveSavedDispatcherLead(dir);
    expect(result.failure).toBe('copy_mismatch');
    expect(result.removed).toEqual([]);
    for (const name of stale) expect(fs.readFileSync(path.join(dir, name), 'utf8')).toBe(bytesOf(name));
    expect(appLog).toHaveBeenCalledWith('core:dispatcher', 'warn', 'Retired Lead files kept', { meta: { kind: 'copy_mismatch' } });
    expectNoPathsLogged();
  });

  it('runs again after a start that stopped mid-copy: the partial folder stays and a new one gets everything', async () => {
    seed(stale);
    let n = 0;
    hooks.beforeWrite = () => { if (++n === 2) throw new Error('process stopped'); };
    await archiveSavedDispatcherLead(dir);
    const [partial] = archives();
    const partialContents = archived(partial);
    expect(Object.keys(partialContents).length).toBeGreaterThan(0);

    hooks.beforeWrite = null;
    vi.clearAllMocks();
    const result = await archiveSavedDispatcherLead(dir);
    expect(result.failure).toBeUndefined();
    expect(leftInPlace()).toEqual([]);
    const all = archives();
    expect(all).toHaveLength(2);
    expect(archived(partial)).toEqual(partialContents);
    const complete = all.find((a) => a !== partial)!;
    expect(archived(complete)).toEqual(Object.fromEntries([...stale].sort().map((n) => [n, bytesOf(n)])));
  });

  it('keeps an original whose removal fails; its copy is already archived and the next start copies it again', async () => {
    seed(['dispatcher-lead-outbox.json', 'dispatcher-lead.json']);
    hooks.beforeUnlink = (file) => { if (file.endsWith('dispatcher-lead-outbox.json')) throw new Error('EBUSY'); };

    const result = await archiveSavedDispatcherLead(dir);
    expect(result.failure).toBe('remove_failed');
    expect(result.removed).toEqual(['dispatcher-lead.json']);
    expect(leftInPlace()).toEqual(['dispatcher-lead-outbox.json']);
    expect(archived(archives()[0])['dispatcher-lead-outbox.json']).toBe(bytesOf('dispatcher-lead-outbox.json'));

    hooks.beforeUnlink = null;
    await archiveSavedDispatcherLead(dir);
    expect(leftInPlace()).toEqual([]);
    expect(archives()).toHaveLength(2);
  });

  it('is idempotent: once the originals are gone a run creates nothing and logs nothing', async () => {
    seed(['dispatcher-lead-outbox.json']);
    await archiveSavedDispatcherLead(dir);
    vi.clearAllMocks();
    const before = archives();
    expect(await archiveSavedDispatcherLead(dir)).toEqual({ archived: [], removed: [] });
    expect(archives()).toEqual(before);
    expect(appLog).not.toHaveBeenCalled();
  });

  it('never creates the recovery folder when there is nothing to copy', async () => {
    seed(others);
    expect(await archiveSavedDispatcherLead(dir)).toEqual({ archived: [], removed: [] });
    expect(fs.existsSync(path.join(dir, RETIRED_RECOVERY_DIR))).toBe(false);
  });

  it('archives again into a new folder when an older build writes the outbox again', async () => {
    seed(['dispatcher-lead-outbox.json']);
    await archiveSavedDispatcherLead(dir);
    const [first] = archives();
    fs.writeFileSync(path.join(dir, 'dispatcher-lead-outbox.json'), 'second synthetic outbox');

    await archiveSavedDispatcherLead(dir);
    const all = archives();
    expect(all).toHaveLength(2);
    expect(archived(first)).toEqual({ 'dispatcher-lead-outbox.json': bytesOf('dispatcher-lead-outbox.json') });
    expect(archived(all.find((a) => a !== first)!)).toEqual({ 'dispatcher-lead-outbox.json': 'second synthetic outbox' });
    expect(leftInPlace()).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('leaves a symlink with a Lead name and its target alone', async () => {
    const target = path.join(dir, 'elsewhere.json');
    fs.writeFileSync(target, 'not ours');
    fs.symlinkSync(target, path.join(dir, 'dispatcher-lead-outbox.json'));
    seed(['dispatcher-lead.json']);

    const result = await archiveSavedDispatcherLead(dir);
    expect(result.archived).toEqual(['dispatcher-lead.json']);
    expect(fs.lstatSync(path.join(dir, 'dispatcher-lead-outbox.json')).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(target, 'utf8')).toBe('not ours');
    expect(fs.readdirSync(archives()[0])).toEqual(['dispatcher-lead.json']);
  });

  it.skipIf(process.platform === 'win32')('removes nothing when the recovery folder name is a symlink', async () => {
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-lead-elsewhere-'));
    try {
      fs.symlinkSync(elsewhere, path.join(dir, RETIRED_RECOVERY_DIR));
      seed(stale);
      const result = await archiveSavedDispatcherLead(dir);
      expect(result.failure).toBe('archive_unavailable');
      expect(fs.readdirSync(elsewhere)).toEqual([]);
      for (const name of stale) expect(fs.readFileSync(path.join(dir, name), 'utf8')).toBe(bytesOf(name));
      expectNoPathsLogged();
    } finally {
      removeTestTempDirSync(elsewhere);
    }
  });

  it.skipIf(process.platform === 'win32')('keeps every original when one cannot be read', async () => {
    seed(stale);
    fs.chmodSync(path.join(dir, 'dispatcher-lead-outbox.json'), 0o000);
    const result = await archiveSavedDispatcherLead(dir);
    fs.chmodSync(path.join(dir, 'dispatcher-lead-outbox.json'), 0o600);
    if (process.getuid?.() === 0) return; // root reads mode 000
    expect(result.failure).toBe('copy_failed');
    expect(leftInPlace()).toEqual([...stale].sort());
  });

  it('leaves look-alike names alone, since the app did not write them', async () => {
    const lookAlikes = [
      'dispatcher-lead.json.bak', 'dispatcher-lead.json~', 'dispatcher-lead.json.unreadable.0', 'dispatcher-lead.json.unreadable.x',
      '.dispatcher-lead.json.tmp-', '.dispatcher-lead.json.tmp-0-1', 'dispatcher-lead-outbox.json.old', 'my-dispatcher-lead.json',
      'Dispatcher-Lead.json', 'dispatcher-leadXjson', 'dispatcher-lead-outboxXjson',
    ];
    for (const name of lookAlikes) fs.writeFileSync(path.join(dir, name), '{}');
    expect(await archiveSavedDispatcherLead(dir)).toEqual({ archived: [], removed: [] });
    expect(fs.readdirSync(dir).sort()).toEqual([...lookAlikes].sort());
    expect(appLog).not.toHaveBeenCalled();
  });

  it('skips a folder with a matching name and still archives the rest', async () => {
    fs.mkdirSync(path.join(dir, 'dispatcher-lead.json.unreadable'));
    seed(['dispatcher-lead.json']);
    const result = await archiveSavedDispatcherLead(dir);
    expect(result.removed).toEqual(['dispatcher-lead.json']);
    expect(fs.statSync(path.join(dir, 'dispatcher-lead.json.unreadable')).isDirectory()).toBe(true);
  });

  it('logs a fixed kind, never throws, when the folder cannot be read', async () => {
    expect((await archiveSavedDispatcherLead(path.join(dir, 'missing'))).failure).toBe('list_failed');
    expect(appLog).toHaveBeenCalledWith('core:dispatcher', 'warn', 'Retired Lead files kept', { meta: { kind: 'list_failed' } });
    expectNoPathsLogged();
  });
});
