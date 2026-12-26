import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { captureInstructionDisplayWitness as capture } from './instruction-display-witness';

// Keep the real operations, with writable exports for the isolated platform and stat checks.
vi.mock('fs', async original => ({ ...await original<typeof fs>() }));
vi.mock('path', async original => ({ ...await original<typeof path>() }));

describe('captureInstructionDisplayWitness', () => {
  let root: string;
  beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'witness-')));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    removeTestTempDirSync(root);
  });

  it.each([
    '', '/file', 'dir/', 'dir//file', '.', '..', 'dir/./file', 'dir/../file',
    '\\file', 'dir\\', 'dir\\\\file', 'dir\\.\\file', 'dir\\..\\file',
  ])('rejects invalid relative path %j', relative => {
    expect(() => capture(root, relative)).toThrow(/^instruction_path_unavailable$/);
  });

  it('rejects an absolute path to an existing file', () => {
    const file = path.join(root, 'file');
    fs.writeFileSync(file, '');
    expect(() => capture(root, file)).toThrow(/^instruction_path_unavailable$/);
  });

  it('rejects an absolute drive path even without an empty first segment', () => {
    vi.spyOn(path, 'isAbsolute').mockImplementation(path.win32.isAbsolute);
    expect(() => capture(root, 'C:\\dir\\notes')).toThrow(/^instruction_path_unavailable$/);
  });

  it('allows 4096 characters but refuses 4097 before filesystem access', () => {
    // Stop at a short missing directory so OS path/component limits do not decide the result.
    const relative = 'a/' + 'x'.repeat(4094);
    expect(capture(root, relative).current()).toBe(true);
    expect(() => capture(root, relative + 'x')).toThrow(/^instruction_path_unavailable$/);
  });

  it('allows 32 segments but refuses 33', () => {
    const relative = 'a/'.repeat(31) + 'file';
    expect(capture(root, relative).current()).toBe(true);
    expect(() => capture(root, 'a/' + relative)).toThrow(/^instruction_path_unavailable$/);
  });

  it('requires a directory root, directory parents and a regular file leaf', () => {
    const file = path.join(root, 'file');
    fs.writeFileSync(file, '');
    fs.mkdirSync(path.join(root, 'dir'));
    expect(() => capture(file, 'notes')).toThrow(/^instruction_root_unavailable$/);
    expect(() => capture(root, 'file/notes')).toThrow(/^instruction_parent_unavailable$/);
    expect(() => capture(root, 'dir')).toThrow(/^instruction_file_unavailable$/);
  });

  it.skipIf(process.platform === 'win32')('refuses both intermediate and leaf symlinks', () => {
    const dir = path.join(root, 'dir');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'notes'), '');
    fs.symlinkSync(dir, path.join(root, 'alias'));
    fs.symlinkSync(path.join(dir, 'notes'), path.join(root, 'link'));
    expect(() => capture(root, 'alias/notes')).toThrow(/^instruction_link_unavailable$/);
    expect(() => capture(root, 'link')).toThrow(/^instruction_link_unavailable$/);
  });

  it.skipIf(process.platform === 'win32')('tracks the canonical root path even when its inode stays the same', () => {
    const dir = path.join(root, 'dir');
    const moved = path.join(root, 'moved');
    const alias = path.join(root, 'alias');
    fs.mkdirSync(dir);
    fs.symlinkSync(dir, alias);
    const receipt = capture(alias, 'missing');
    expect(receipt.current()).toBe(true);
    fs.renameSync(dir, moved);
    fs.unlinkSync(alias);
    fs.symlinkSync(moved, alias);
    expect(receipt.current()).toBe(false);
  });

  it('observes a missing parent, then a missing leaf, then creation', () => {
    const parent = capture(root, 'dir/notes');
    expect(parent.current()).toBe(true);
    fs.mkdirSync(path.join(root, 'dir'));
    expect(parent.current()).toBe(false);
    const leaf = capture(root, 'dir/notes');
    expect(leaf.current()).toBe(true);
    fs.writeFileSync(path.join(root, 'dir', 'notes'), '');
    expect(leaf.current()).toBe(false);
  });

  it('propagates a non-ENOENT read failure at capture but fails closed on recheck', () => {
    // The invalid filename reaches lstat only after its parent appears.
    const relative = 'dir/bad\0name';
    const receipt = capture(root, relative);
    fs.mkdirSync(path.join(root, 'dir'));
    expect(() => capture(root, relative)).toThrow(expect.objectContaining({ code: 'ERR_INVALID_ARG_VALUE' }));
    expect(receipt.current()).toBe(false);
  });

  it.each(['/', '\\'])('tracks edits and deletion under a %j separator', separator => {
    fs.mkdirSync(path.join(root, 'dir'));
    const file = path.join(root, 'dir', 'notes');
    fs.writeFileSync(file, 'first');
    const relative = ['dir', 'notes'].join(separator);
    const original = capture(root, relative);
    expect(original.current()).toBe(true);
    fs.appendFileSync(file, ' edit');
    expect(original.current()).toBe(false);
    const edited = capture(root, relative);
    expect(edited.current()).toBe(true);
    fs.unlinkSync(file);
    expect(edited.current()).toBe(false);
  });

  it('detects a changed mtime without changing the contents', () => {
    const file = path.join(root, 'notes');
    fs.writeFileSync(file, 'unchanged');
    const receipt = capture(root, 'notes');
    fs.utimesSync(file, 946684800, 946684800);
    expect(receipt.current()).toBe(false);
  });

  it.each(['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'] as const)('detects a change in only the leaf %s', field => {
    const file = path.join(root, 'notes');
    fs.writeFileSync(file, 'unchanged');
    const receipt = capture(root, 'notes');
    // A real edit may change several of these together. Vary one bigint by its smallest unit.
    const lstat = fs.lstatSync;
    const changed = lstat(file, { bigint: true });
    changed[field] += 1n;
    vi.spyOn(fs, 'lstatSync').mockImplementation((name, options) => name === file ? changed : lstat(name, options));
    expect(receipt.current()).toBe(false);
  });

  it('detects a replaced parent even when the leaf remains absent', () => {
    const dir = path.join(root, 'dir');
    fs.mkdirSync(dir);
    const receipt = capture(root, 'dir/missing');
    fs.renameSync(dir, path.join(root, 'old'));
    fs.mkdirSync(dir);
    expect(receipt.current()).toBe(false);
  });

  it('invalidates a missing file on root replacement or removal', () => {
    const dir = path.join(root, 'dir');
    fs.mkdirSync(dir);
    const receipt = capture(dir, 'missing');
    fs.renameSync(dir, path.join(root, 'old'));
    fs.mkdirSync(dir);
    expect(receipt.current()).toBe(false);
    const replacement = capture(dir, 'missing');
    fs.rmdirSync(dir);
    expect(replacement.current()).toBe(false);
  });
});
