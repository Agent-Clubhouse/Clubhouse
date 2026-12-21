import { beforeEach, describe, expect, it, vi } from 'vitest';
import { artifactWindowsSource } from './snapshot-store';
import type { NativeWindowsStat, NativeWindowsSyscalls } from '../windows-staged-file-io';
let stat: NativeWindowsStat;
let sys: NativeWindowsSyscalls;
const openRoot = vi.fn(), openRelative = vi.fn(), close = vi.fn(), extras = vi.fn(), streams = vi.fn();
beforeEach(() => {
  stat = { identity: 'volume:file', witness: 'witness', kind: 'file', links: 1, size: 4, attributes: 0x80, reparseTag: 0 } as NativeWindowsStat;
  openRoot.mockReturnValue(10); openRelative.mockReturnValue(11); close.mockImplementation(() => {});
  extras.mockReturnValue({ requestedPrimary: true, shortName: '', objectId: false, eaBytes: 0 }); streams.mockReturnValue({ complete: true, names: ['::$DATA'] });
  sys = { openRoot, openRelative, close, extras, streams, stat: () => stat, statRelative: () => stat,
    readDirectory: () => ['index.html'], read: () => Buffer.from('test') } as unknown as NativeWindowsSyscalls;
});
describe('Windows artifact native read boundary', () => {
  it('uses root/child handles with reparse-point enforcement and fd observations', () => {
    const io = artifactWindowsSource(sys), root = io.root('C:\\'), child = io.child(root, 'index.html', false);
    expect(openRoot).toHaveBeenCalledWith('C:\\', { openReparsePoint: true, backupSemantics: true, access: 'inspect' });
    expect(openRelative).toHaveBeenCalledWith(root, 'index.html', { openReparsePoint: true, backupSemantics: true, access: 'read', directory: false });
    expect(io.stat(child)).toEqual({ identity: 'volume:file', witness: 'witness', kind: 'file', links: 1, size: 4 });
    expect(io.read(child, 0, 4).toString()).toBe('test');
  });
  it('classifies junctions/reparse points as non-regular and preserves hardlink counts', () => {
    const io = artifactWindowsSource(sys); stat = { ...stat, attributes: 0x400, reparseTag: 1 };
    expect(io.stat(11).kind).toBe('other'); stat = { ...stat, attributes: 0x80, reparseTag: 0, links: 2 }; expect(io.stat(11).links).toBe(2);
  });
  it('refuses short names, ADS, incomplete stream observations and releases failed handles', () => {
    const io = artifactWindowsSource(sys);
    extras.mockReturnValueOnce({ requestedPrimary: false }); expect(() => io.child(10, 'INDEX~1.HTM', false)).toThrow('alias');
    streams.mockReturnValueOnce({ complete: true, names: ['::$DATA', ':secret:$DATA'] }); expect(() => io.child(10, 'index.html', false)).toThrow('alias');
    streams.mockReturnValueOnce({ complete: false, names: [] }); expect(() => io.child(10, 'index.html', false)).toThrow('alias');
    expect(close).toHaveBeenCalledTimes(3);
  });
});
