import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InstallationId } from '../../../shared/mcp-installation';
import { installationName, VaultSlotStore } from './vault-slot-store';

const id = 'installation/../example' as InstallationId;
const current = () => true;
let root: string;
let dir: string;
let file: string;
let slots: VaultSlotStore;

// Windows mode bits cannot establish an owner-only ACL. The adapter refuses it.
describe.skipIf(process.platform === 'win32')('installation slot files (requires POSIX permissions)', () => {
  beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vault-slots-')));
    dir = path.join(root, 'mcp-installations', 'v1');
    file = path.join(dir, installationName(id) + '.slots');
    slots = new VaultSlotStore(root, id);
    slots.replace('old', current);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('restricts modes and uses an opaque filename independent of the payload', () => {
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(dir)).toEqual([expect.stringMatching(/^[0-9a-f]{64}\.slots$/)]);
    slots.replace('new', current);
    expect(new VaultSlotStore(root, id).read()).toBe('new');
    slots.replace(null, current);
    expect(slots.read()).toBeNull();
  });

  it.each(['file-sync', 'rename', 'directory-sync'] as const)('preserves one whole snapshot on %s failure', phase => {
    const sync = fs.fsyncSync;
    const rename = fs.renameSync;
    const order: string[] = [];
    function step(name: string) {
      order.push(name);
      if (phase === name) throw new Error('interrupted');
    }
    vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
      const info = fs.fstatSync(fd);
      if (!info.isDirectory()) expect(info.mode & 0o777).toBe(0o600);
      step(info.isDirectory() ? 'directory-sync' : 'file-sync');
      sync(fd);
    });
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      step('rename');
      rename(from, to);
    });
    expect(() => slots.replace('next', current)).toThrow('vault unavailable');
    const steps = ['file-sync', 'rename', 'directory-sync'];
    expect(order).toEqual(steps.slice(0, steps.indexOf(phase) + 1));
    expect(slots.read()).toBe(phase === 'directory-sync' ? 'next' : 'old');
    expect(fs.readdirSync(dir)).toEqual([path.basename(file)]);
  });

  it('rechecks the writer before publication and rejects swapped directories', () => {
    let calls = 0;
    expect(() => slots.replace('next', () => ++calls === 1)).toThrow();
    expect(slots.read()).toBe('old');
    fs.renameSync(dir, dir + '-original');
    fs.mkdirSync(dir, { mode: 0o700 });
    expect(() => slots.read()).toThrow();
    expect(() => slots.replace('next', current)).toThrow();
  });

  it.each(['symlink', 'hardlink', 'mode'] as const)('refuses a %s violation on read and write', kind => {
    const other = path.join(root, 'other');
    if (kind === 'symlink') {
      fs.renameSync(file, other);
      fs.symlinkSync(other, file);
    } else if (kind === 'hardlink') fs.linkSync(file, other);
    else fs.chmodSync(file, 0o644);
    expect(() => slots.read()).toThrow();
    expect(() => slots.replace('next', current)).toThrow();
  });
});
