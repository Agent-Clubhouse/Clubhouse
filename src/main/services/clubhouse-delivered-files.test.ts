import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import * as reader from './read-only-worktree-file';
import { getBaseDirPath } from './base-dir';
import {
  assertSameWorktree, DeliveredReceiptError, forgetDeliveredFiles, readDeliveredFiles,
  saveDeliveredFiles, sha256, witnessWorktree, type WorktreeWitness,
} from './clubhouse-delivered-files';

vi.mock('./base-dir', () => ({ getBaseDirPath: vi.fn() }));

const hash = sha256('instructions');
const entry = { kind: 'exact', sha256: hash };
const wholeFile = { sha256: sha256('managed config'), mode: 0o644 };
const config = { kind: 'config', sha256: hash };
let root: string;
let tree: string;
let witness: WorktreeWitness;

beforeEach(async () => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-')));
  vi.mocked(getBaseDirPath).mockReturnValue(path.join(root, 'private'));
  tree = path.join(root, 'worktree');
  fs.mkdirSync(tree);
  witness = (await witnessWorktree(tree))!;
});
afterEach(() => {
  vi.restoreAllMocks();
  removeTestTempDirSync(root);
});

describe('private delivery receipts', () => {
  it('keys by real path and merges concurrent writes, including a hash invalidated during delivery', async () => {
    expect(witness.file).toBe(path.join(root, 'private', 'delivered-files', sha256(tree) + '.json'));
    expect(await readDeliveredFiles(tree)).toEqual(new Map());
    await Promise.all([
      saveDeliveredFiles(witness, [
        ['AGENTS.md', hash], ['CLAUDE.md', hash], ['.github/copilot-instructions.md', hash], ['.mcp.json', hash],
      ]),
      saveDeliveredFiles(witness, [['AGENTS.md', null], ['.github/mcp.json', hash]]),
    ]);
    expect(Object.fromEntries(await readDeliveredFiles(tree))).toEqual({
      'AGENTS.md': { kind: 'exact', sha256: null }, 'CLAUDE.md': entry,
      '.github/copilot-instructions.md': entry, '.mcp.json': { kind: 'config', sha256: hash },
      '.github/mcp.json': { kind: 'config', sha256: hash },
    });
    expect(fs.readdirSync(tree)).toEqual([]);
    if (process.platform !== 'win32') {
      expect(fs.statSync(witness.file).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.dirname(witness.file)).mode & 0o777).toBe(0o700);
    }
  });

  it('never issues an empty receipt for traversal, absolute or unrecognized paths', async () => {
    await saveDeliveredFiles(witness, [['../AGENTS.md', hash], [path.join(tree, 'CLAUDE.md'), hash], ['README.md', hash]]);
    expect(fs.existsSync(witness.file)).toBe(false);
  });

  it.each([
    { version: 2 },
    { unexpected: true },
    { worktree: 'v2:01:2:3:none' },
    { files: {} },
    { files: { '../AGENTS.md': entry } },
    { files: { '.mcp.json': entry } },
    { files: { 'AGENTS.md': { ...entry, sha256: hash.toUpperCase() } } },
    { files: { 'AGENTS.md': { ...entry, wholeFile } } },
    { files: { '.mcp.json': { ...config, wholeFile: { sha256: wholeFile.sha256 } } } },
    { files: { '.mcp.json': { ...config, wholeFile: { ...wholeFile, sha256: 'unknown' } } } },
    { files: { '.mcp.json': { ...config, wholeFile: { ...wholeFile, mode: 0o755 } } } },
    { files: { '.mcp.json': { ...config, sha256: null, wholeFile } } },
    { files: { '.mcp.json': { ...config, pending: '3f32996e-efa2-4f52-a37e-1bb20219c985' } } },
    { files: { '.mcp.json': { ...config, sha256: null, pending: 'unknown' } } },
  ])('refuses to read or overwrite a malformed receipt %j', async (damage) => {
    await saveDeliveredFiles(witness, [['AGENTS.md', hash]]);
    const raw = JSON.stringify({ version: 1, worktree: witness.identity, files: { 'AGENTS.md': entry }, ...damage });
    fs.writeFileSync(witness.file, raw);
    await expect(readDeliveredFiles(tree)).rejects.toBeInstanceOf(DeliveredReceiptError);
    await expect(saveDeliveredFiles(witness, [['CLAUDE.md', hash]])).rejects.toBeInstanceOf(DeliveredReceiptError);
    expect(fs.readFileSync(witness.file, 'utf8')).toBe(raw);
  });

  it('accepts exactly 16 KiB, refusing one extra byte or a leading BOM even for valid JSON', async () => {
    await saveDeliveredFiles(witness, [['AGENTS.md', hash]]);
    const raw = fs.readFileSync(witness.file, 'utf8');
    fs.writeFileSync(witness.file, raw.padEnd(16 * 1024));
    expect((await readDeliveredFiles(tree)).get('AGENTS.md')).toEqual(entry);
    fs.appendFileSync(witness.file, ' ');
    await expect(readDeliveredFiles(tree)).rejects.toThrow(/could not be read/);
    fs.writeFileSync(witness.file, '\uFEFF' + raw);
    await expect(readDeliveredFiles(tree)).rejects.toThrow(/does not parse/);
  });

  it('rejects a receipt swapped after a successful bounded read', async () => {
    await saveDeliveredFiles(witness, [['AGENTS.md', hash]]);
    const read = reader.readOnlyWorktreeFile;
    vi.spyOn(reader, 'readOnlyWorktreeFile').mockImplementationOnce(async (...args) => {
      const result = await read(...args);
      // The descriptor has closed. Keep the original alive so its inode cannot be reused.
      fs.renameSync(witness.file, path.join(root, 'old'));
      fs.writeFileSync(witness.file, '{}', { mode: 0o600 });
      return result;
    });
    await expect(readDeliveredFiles(tree)).rejects.toThrow(/could not be read/);
  });

  it('propagates publication failure, removes staging and allows a later update', async () => {
    await saveDeliveredFiles(witness, [['AGENTS.md', hash]]);
    const failure = Object.assign(new Error('full'), { code: 'ENOSPC' });
    vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(failure);
    await expect(saveDeliveredFiles(witness, [['AGENTS.md', null]])).rejects.toBe(failure);
    expect(fs.readdirSync(path.dirname(witness.file))).toEqual([path.basename(witness.file)]);
    expect((await readDeliveredFiles(tree)).get('AGENTS.md')).toEqual(entry);
    await saveDeliveredFiles(witness, [['AGENTS.md', null]]);
    expect((await readDeliveredFiles(tree)).get('AGENTS.md')?.sha256).toBeNull();
  });

  it('rejects a regular file where the private folder should be', async () => {
    fs.mkdirSync(getBaseDirPath());
    fs.writeFileSync(path.dirname(witness.file), '', { mode: 0o600 });
    await expect(readDeliveredFiles(tree)).rejects.toThrow(/folder is not private/);
  });

  it('rejects a directory in place of the receipt before trying to read it', async () => {
    fs.mkdirSync(witness.file, { recursive: true, mode: 0o700 });
    await expect(readDeliveredFiles(tree)).rejects.toThrow(/not a private file/);
  });

  it.skipIf(process.platform === 'win32')('rejects another owner even with private permissions', async () => {
    await saveDeliveredFiles(witness, [['AGENTS.md', hash]]);
    vi.spyOn(process, 'getuid').mockReturnValue(fs.statSync(witness.file).uid + 1);
    await expect(readDeliveredFiles(tree)).rejects.toThrow(/not private/);
  });

  it.skipIf(process.platform === 'win32')('never follows a receipt symlink or replaces its target', async () => {
    await saveDeliveredFiles(witness, [['CLAUDE.md', hash]]);
    const target = path.join(root, 'outside');
    fs.renameSync(witness.file, target);
    const before = fs.readFileSync(target);
    fs.symlinkSync(target, witness.file);
    await expect(readDeliveredFiles(tree)).rejects.toThrow(/not a private file/);
    await expect(saveDeliveredFiles(witness, [['CLAUDE.md', null]])).rejects.toThrow(/not a private file/);
    expect(fs.readFileSync(target)).toEqual(before);
    expect(fs.lstatSync(witness.file).isSymbolicLink()).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('refuses shared permissions on either the file or its folder', async () => {
    await saveDeliveredFiles(witness, [['AGENTS.md', hash]]);
    fs.chmodSync(witness.file, 0o640);
    await expect(readDeliveredFiles(tree)).rejects.toThrow(/not a private file/);
    fs.chmodSync(witness.file, 0o600);
    fs.chmodSync(path.dirname(witness.file), 0o720);
    await expect(saveDeliveredFiles(witness, [['CLAUDE.md', hash]])).rejects.toThrow(/folder is not private/);
  });
});

describe('worktree identity and cleanup', () => {
  it('canonicalizes aliases but refuses a different real path even for the same identity', async () => {
    const alias = path.join(root, 'alias');
    fs.symlinkSync(tree, alias, process.platform === 'win32' ? 'junction' : 'dir');
    expect(await witnessWorktree(alias)).toEqual(witness);
    fs.renameSync(tree, path.join(root, 'moved'));
    await expect(assertSameWorktree(witness, path.join(root, 'moved'), { goneIsFine: true })).rejects.toThrow(/replaced/);
    expect(await witnessWorktree(path.join(tree, 'missing'))).toBeNull();
  });

  it('binds a linked worktree to both the trimmed gitfile and the directory it points to', async () => {
    const file = path.join(tree, '.git');
    const control = path.join(tree, 'git-control');
    fs.mkdirSync(control);
    const target = fs.statSync(control, { bigint: true });
    const link = 'gitdir: git-control';
    fs.writeFileSync(file, link.padEnd(16 * 1024));
    const linked = (await witnessWorktree(tree))!;
    expect(linked.identity).toBe(witness.identity!.replace(/none$/, `file:${sha256(link)}:${target.dev}:${target.ino}`));
    fs.renameSync(control, path.join(root, 'pruned'));
    await expect(assertSameWorktree(linked, tree, { goneIsFine: true })).rejects.toThrow(/replaced/);
    expect((await witnessWorktree(tree))?.identity).toMatch(/:0:0$/);
    fs.appendFileSync(file, ' ');
    await expect(witnessWorktree(tree)).rejects.toThrow(/not a git link/);
  });

  it.skipIf(process.platform === 'win32')('rejects a symbolic .git entry even if its target looks valid', async () => {
    const outside = path.join(root, 'gitfile');
    fs.writeFileSync(outside, 'gitdir: ../control');
    fs.symlinkSync(outside, path.join(tree, '.git'));
    await expect(witnessWorktree(tree)).rejects.toThrow(/not a git link/);
  });

  it('clears damaged receipts only after removal', async () => {
    await saveDeliveredFiles(witness, [['AGENTS.md', hash]]);
    fs.writeFileSync(witness.file, '{');
    await forgetDeliveredFiles(witness);
    expect(fs.existsSync(witness.file)).toBe(true);
    fs.rmdirSync(tree);
    await forgetDeliveredFiles(witness);
    expect(fs.existsSync(witness.file)).toBe(false);
  });

  it('rejects a changed Git identity except for folder-only cleanup and never inherits old entries', async () => {
    await saveDeliveredFiles(witness, [['AGENTS.md', hash]]);
    fs.mkdirSync(path.join(tree, '.git'));
    await expect(assertSameWorktree(witness, tree)).rejects.toThrow(/replaced/);
    await assertSameWorktree(witness, tree, { folderOnly: true });
    await expect(saveDeliveredFiles(witness, [['CLAUDE.md', hash]])).rejects.toThrow(/replaced/);
    expect(await readDeliveredFiles(tree)).toEqual(new Map());
    const next = (await witnessWorktree(tree))!;
    await saveDeliveredFiles(next, [['CLAUDE.md', hash]]);
    expect(Object.fromEntries(await readDeliveredFiles(tree))).toEqual({ 'CLAUDE.md': entry });
    fs.renameSync(tree, path.join(root, 'retired'));
    await forgetDeliveredFiles(witness);
    expect(fs.existsSync(next.file)).toBe(true);
    await forgetDeliveredFiles(next);
    expect(fs.existsSync(next.file)).toBe(false);
  });

  it('retains live receipts and only tolerates a missing worktree with explicit consent', async () => {
    await saveDeliveredFiles(witness, [['AGENTS.md', hash]]);
    await forgetDeliveredFiles(witness);
    expect(fs.existsSync(witness.file)).toBe(true);
    fs.rmdirSync(tree);
    await expect(assertSameWorktree(witness, tree)).rejects.toThrow(/replaced/);
    await assertSameWorktree(witness, tree, { goneIsFine: true });
    const gone = (await witnessWorktree(tree))!;
    expect(gone).toEqual({ ...witness, identity: null });
    await expect(saveDeliveredFiles(gone, [['AGENTS.md', hash]])).rejects.toBeInstanceOf(DeliveredReceiptError);
    await forgetDeliveredFiles(gone);
    expect(fs.existsSync(witness.file)).toBe(false);
  });
});
