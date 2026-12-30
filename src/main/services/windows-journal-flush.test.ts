import type { BigIntStats } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { createWindowsJournalAccess, createWindowsJournalFlush } from './windows-journal-flush';
import type { NativeWindowsStat, NativeWindowsSyscalls } from './windows-staged-file-io';

const inode = 2n ** 60n;
function fixture(directory = false) {
  const root = { kind: 'directory', volume: '7', fileId: 'root', attributes: 0x10, reparseTag: 0 };
  const leaf = {
    kind: directory ? 'directory' : 'file', volume: '7', fileId: 'leaf', nodeDev: '7',
    nodeIno: inode.toString(), attributes: directory ? 0x10 : 0x20, reparseTag: 0,
    links: 1, size: 12, identity: 'leaf', witness: 'initial', owned: true, privateAccess: true, safeParent: true,
  };
  const named = vi.fn(() => leaf);
  const sys = {
    openRoot: vi.fn(() => 1),
    openRelative: vi.fn(() => 2),
    close: vi.fn(),
    stat: (handle: number) => (handle === 1 ? root : leaf) as NativeWindowsStat,
    statRelative: named,
    flushDirectory: vi.fn(),
    flushFile: vi.fn(),
    read: vi.fn(() => Buffer.alloc(12)),
    write: vi.fn(),
    unlink: vi.fn(),
  };
  const flush = createWindowsJournalFlush(sys as unknown as NativeWindowsSyscalls);
  const expected = { isDirectory: () => directory, dev: 7n, ino: inode, size: 12n } as BigIntStats;
  const access = createWindowsJournalAccess(sys as unknown as NativeWindowsSyscalls);
  return { access, flush, expected, leaf, named, sys };
}

it('refuses an unavailable Windows journal backend', () => {
  expect(() => createWindowsJournalFlush(undefined)).toThrow('unavailable');
});

it.each([false, true])('flushes the witnessed path with the correct access (directory %s)', directory => {
  const { flush, expected, named, sys } = fixture(directory);
  flush('C:\\journal', expected);
  expect(sys.openRelative).toHaveBeenCalledWith(1, 'journal', {
    access: directory ? 'directoryWrite' : 'writeCheck', backupSemantics: true, openReparsePoint: true,
  });
  expect(directory ? sys.flushDirectory : sys.flushFile).toHaveBeenCalledExactlyOnceWith(2);
  expect(directory ? sys.flushFile : sys.flushDirectory).not.toHaveBeenCalled();
  expect(named).toHaveBeenCalledTimes(3);
  expect(sys.close.mock.calls).toEqual([[2], [1]]);
});

it('rejects a node inode mismatch below Number precision and closes the pins', () => {
  const { flush, expected, sys } = fixture();
  expect(() => flush('C:\\journal', { ...expected, ino: expected.ino + 1n })).toThrow('target changed');
  expect(sys.flushFile).not.toHaveBeenCalled();
  expect(sys.close.mock.calls).toEqual([[2], [1]]);
});

it('rejects a replacement name after issuing the flush', () => {
  const { flush, expected, named, sys } = fixture();
  sys.flushFile.mockImplementation(() => {
    named.mockReturnValue({ ...named(), fileId: 'replacement' });
  });
  expect(() => flush('C:\\journal', expected)).toThrow('windows_file_path_changed');
  expect(sys.close.mock.calls).toEqual([[2], [1]]);
});

it('closes opened ancestors on open failure and all pins on flush failure', () => {
  const opening = fixture();
  opening.sys.openRelative.mockImplementation(() => { throw new Error('open failed'); });
  expect(() => opening.flush('C:\\journal', opening.expected)).toThrow('open failed');
  expect(opening.sys.close.mock.calls).toEqual([[1]]);

  const flushing = fixture();
  flushing.sys.flushFile.mockImplementation(() => { throw new Error('flush failed'); });
  expect(() => flushing.flush('C:\\journal', flushing.expected)).toThrow('flush failed');
  expect(flushing.sys.close.mock.calls).toEqual([[2], [1]]);
});

it.each(['owned', 'privateAccess'] as const)('refuses native reads without %s before requesting bytes', permission => {
  const { access, expected, leaf, sys } = fixture();
  leaf[permission] = false;
  expect(() => access.read('C:\\journal', expected, leaf.witness)).toThrow('unsafe Windows journal access');
  expect(sys.read).not.toHaveBeenCalled();
});

it('refuses staging without native privacy on the created handle', () => {
  const { access, leaf, sys } = fixture();
  leaf.privateAccess = false;
  expect(() => access.stage('C:\\journal', 'private', () => {})).toThrow('unsafe Windows journal access');
  expect(sys.openRelative).toHaveBeenCalledWith(1, 'journal', expect.objectContaining({
    access: 'write', createExclusive: true, exclusive: true,
  }));
  expect(sys.write).not.toHaveBeenCalled();
});

it('withholds flushed evidence when a directory loses its write restrictions', () => {
  const { flush, expected, leaf, sys } = fixture(true);
  sys.flushDirectory.mockImplementation(() => { leaf.safeParent = false; });
  expect(() => flush('C:\\journal', expected)).toThrow('unsafe Windows journal access');
});
