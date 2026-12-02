import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
vi.mock('fs', async original => ({ ...await original<typeof import('fs')>() }));
vi.mock('fs/promises', async original => ({ ...await original<typeof import('fs/promises')>() }));
import { createLocalCodexMcpEditor, type LocalCodexMcpSelection } from './local-codex-mcp';
const initial = '# human settings 😀\r\nmodel="keep"\r\n[mcp_servers.a]\r\ncommand = "node" # retain\r\nfuture = { x = 9223372036854775807 }\r\n';
const change = [{ id: JSON.stringify(['mcp_servers', 'a', 'command']), value: '"next"' }];
let root: string, file: string, owner: object, selection: LocalCodexMcpSelection, editor: ReturnType<typeof createLocalCodexMcpEditor>;
beforeEach(async () => {
  root = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'codex-write-'))); file = path.join(root, '.codex/config.toml');
  await fsp.mkdir(path.dirname(file)); await fsp.writeFile(file, initial, { mode: 0o640 });
  owner = {}; selection = { root, key: 'original agent/provider', current: () => {} }; editor = createLocalCodexMcpEditor();
});
afterEach(async () => { editor.close(); vi.restoreAllMocks(); await fsp.rm(root, { recursive: true, force: true }); });
const text = () => fsp.readFile(file, 'utf8');
const names = () => fsp.readdir(path.dirname(file));
function hold() { let release!: () => void; const promise = new Promise<void>(r => { release = r; }); return { promise, release }; }
it('atomically replaces only approved value bytes, preserves mode and cleans its private temporary', async () => {
  const before = await fsp.stat(file), view = await editor.read(owner, selection);
  expect(view).toMatchObject({ token: expect.stringMatching(/^[a-f0-9]{64}$/), values: [expect.objectContaining({ path: ['mcp_servers', 'a', 'command'] })] });
  expect(await editor.save(owner, view.token, change, selection)).toEqual({ status: 'saved' });
  expect(await text()).toBe(initial.replace('"node"', '"next"'));
  expect((await fsp.stat(file)).mode & 0o777).toBe(before.mode & 0o777); expect(await names()).toEqual(['config.toml']);
  expect(await editor.save(owner, view.token, change, selection)).toEqual({ status: 'read_retired' });
});
it('a no-op is byte/mtime/inode identical and performs no temporary write', async () => {
  const before = await fsp.stat(file, { bigint: true }), view = await editor.read(owner, selection);
  const open = vi.spyOn(fsp, 'open'); expect(await editor.save(owner, view.token, [], selection)).toEqual({ status: 'unchanged' });
  expect(open).not.toHaveBeenCalled(); expect(await fsp.stat(file, { bigint: true })).toMatchObject({ ino: before.ino, mtimeNs: before.mtimeNs }); expect(await text()).toBe(initial);
});
it('keeps owner tokens private and rejects altered target selection without affecting the original file', async () => {
  const view = await editor.read(owner, selection);
  expect(await editor.save({}, view.token, change, selection)).toEqual({ status: 'read_retired' });
  expect(await editor.save(owner, view.token, change, { ...selection, key: 'different provider' })).toEqual({ status: 'stale' }); expect(await text()).toBe(initial);
});
it.each(['content', 'same-length', 'inode', 'parent', 'root', 'target'])('refuses stale %s without a primary write', async kind => {
  const view = await editor.read(owner, selection);
  if (kind === 'content' || kind === 'same-length') await fsp.writeFile(file, kind === 'content' ? initial + '# unrelated edit' : initial.replace('"keep"', '"kept"'));
  if (kind === 'inode') { await fsp.rename(file, file + '.old'); await fsp.writeFile(file, initial); }
  if (kind === 'parent') { await fsp.rename(path.dirname(file), path.join(root, 'old')); await fsp.mkdir(path.dirname(file)); await fsp.writeFile(file, initial); }
  if (kind === 'root') { await fsp.rename(root, root + '.old'); await fsp.mkdir(root); await fsp.mkdir(path.dirname(file)); await fsp.writeFile(file, initial); }
  const live = kind !== 'target'; if (!live) selection.current = () => { throw new Error('private target error'); };
  const before = await text(); expect((await editor.save(owner, view.token, change, selection)).status).toBe('stale'); expect(await text()).toBe(before);
  if (kind === 'root') await fsp.rm(root + '.old', { recursive: true, force: true });
});
it.each(['file-link', 'parent-link', 'hardlink', 'directory', 'missing', 'invalid', 'utf8'])('refuses %s reads without creating or repairing config', async kind => {
  if (kind === 'file-link') { await fsp.rename(file, file + '.real'); await fsp.symlink(file + '.real', file); }
  if (kind === 'parent-link') { await fsp.rename(path.dirname(file), path.join(root, 'actual')); await fsp.symlink(path.join(root, 'actual'), path.dirname(file), 'junction'); }
  if (kind === 'hardlink') await fsp.link(file, file + '.link');
  if (kind === 'directory') { await fsp.unlink(file); await fsp.mkdir(file); }
  if (kind === 'missing') await fsp.unlink(file);
  if (kind === 'invalid') await fsp.writeFile(file, 'private="unclosed');
  if (kind === 'utf8') await fsp.writeFile(file, Buffer.from([0xff]));
  const before = await names(); await expect(editor.read(owner, selection)).rejects.toThrow('codex_mcp_edit_unavailable'); expect(await names()).toEqual(before);
});
it('rejects malformed proposals with no filesystem effects', async () => {
  const view = await editor.read(owner, selection);
  expect(await editor.save(owner, view.token, [{ ...change[0], value: '"x"\nmodel="injected"' }], selection)).toEqual({ status: 'not_applied' });
  expect(await text()).toBe(initial); expect(await names()).toEqual(['config.toml']);
});
it('serializes competing saves: one saved result, one stale original read', async () => {
  const first = await editor.read(owner, selection), second = await editor.read(owner, selection);
  const results = await Promise.all([editor.save(owner, first.token, change, selection), editor.save(owner, second.token, [{ ...change[0], value: '"other"' }], selection)]);
  expect(results.map(r => r.status)).toEqual(['saved', 'stale']); expect(await text()).toBe(initial.replace('"node"', '"next"'));
});
it('reserves a token synchronously and never duplicates an uncertain/in-flight write', async () => {
  const view = await editor.read(owner, selection), barrier = hold(); let started = false;
  const selected = { ...selection, prepare: async () => { started = true; await barrier.promise; } };
  const first = editor.save(owner, view.token, change, selected); await vi.waitFor(() => expect(started).toBe(true));
  expect(await editor.save(owner, view.token, change, selected)).toEqual({ status: 'read_retired' }); barrier.release(); expect((await first).status).toBe('saved');
});
it.each(['owner', 'close', 'document', 'time'])('retires %s authority during an awaited selection check', async kind => {
  let clock = 1, live = true; editor = createLocalCodexMcpEditor(() => clock);
  selection.current = () => { if (!live) throw new Error('retired'); };
  const view = await editor.read(owner, selection), barrier = hold(); let started = false;
  const pending = editor.save(owner, view.token, change, { ...selection, prepare: async () => { started = true; await barrier.promise; } });
  await vi.waitFor(() => expect(started).toBe(true));
  if (kind === 'owner') editor.retire(owner); if (kind === 'close') editor.close(); if (kind === 'document') live = false; if (kind === 'time') clock = 400_000;
  barrier.release(); expect((await pending).status).toBe('stale'); expect(await text()).toBe(initial);
});
it.each(['temp-open', 'temp-sync', 'final-sync', 'rename'])('reports %s failures honestly without silent retries', async kind => {
  const view = await editor.read(owner, selection);
  if (kind === 'temp-open') vi.spyOn(fsp, 'open').mockRejectedValueOnce(new Error('PRIVATE_NATIVE_ERROR'));
  if (kind === 'temp-sync') {
    const realOpen = fsp.open; vi.spyOn(fsp, 'open').mockImplementationOnce(async (...args: Parameters<typeof fsp.open>) => { const out = await realOpen(...args); vi.spyOn(out, 'sync').mockRejectedValueOnce(new Error('PRIVATE_NATIVE_ERROR')); return out; });
  }
  if (kind === 'final-sync') vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => { throw new Error('PRIVATE_NATIVE_ERROR'); });
  if (kind === 'rename') vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('PRIVATE_NATIVE_ERROR'); });
  const result = await editor.save(owner, view.token, change, selection);
  expect(result.status).toBe(kind === 'rename' ? 'unknown' : 'not_applied'); expect(JSON.stringify(result)).not.toContain('PRIVATE'); expect(await text()).toBe(initial); expect(await names()).toEqual(['config.toml']);
});
it('rechecks complete expected contents after async preparation immediately before replacement', async () => {
  const view = await editor.read(owner, selection); let count = 0;
  const result = await editor.save(owner, view.token, change, { ...selection, prepare: async () => { if (++count === 2) await fsp.writeFile(file, initial.replace('keep', 'kept')); } });
  expect(result.status).toBe('stale'); expect(await text()).toContain('kept'); expect(await names()).toEqual(['config.toml']);
});
it.each(['swap', 'tamper'])('refuses staged-file %s before rename and withholds cleanup of an unowned replacement', async kind => {
  const view = await editor.read(owner, selection); let count = 0;
  const result = await editor.save(owner, view.token, change, { ...selection, prepare: async () => {
    if (++count !== 2) return;
    const temporary = path.join(path.dirname(file), (await names()).find(n => n.endsWith('.tmp'))!);
    if (kind === 'swap') { await fsp.rename(temporary, temporary + '.owned'); await fsp.writeFile(temporary, 'unowned'); }
    else await fsp.writeFile(temporary, 'tampered');
  } });
  expect(result.status).toBe('not_applied'); expect(await text()).toBe(initial);
  if (kind === 'swap') expect(result.cleanupFailed).toBe(true); else expect(await names()).toEqual(['config.toml']);
});
it('reports post-rename uncertainty instead of claiming failure or replaying the operation', async () => {
  const view = await editor.read(owner, selection), rename = fs.renameSync;
  vi.spyOn(fs, 'renameSync').mockImplementationOnce((...args: Parameters<typeof fs.renameSync>) => { rename(...args); throw new Error('PRIVATE_AFTER_COMMIT'); });
  expect(await editor.save(owner, view.token, change, selection)).toMatchObject({ status: 'unknown' }); expect(await text()).toBe(initial.replace('"node"', '"next"'));
  expect(await editor.save(owner, view.token, change, selection)).toEqual({ status: 'read_retired' });
});
it('retires an in-flight original read before it can mint a fresh owner token', async () => {
  const barrier = hold(); let started = false;
  const read = editor.read(owner, { ...selection, prepare: async () => { started = true; await barrier.promise; } });
  const refused = expect(read).rejects.toThrow('codex_mcp_edit_unavailable'); await vi.waitFor(() => expect(started).toBe(true));
  editor.retire(owner); barrier.release(); await refused;
});
it('keeps a withheld uncommitted temporary private if rename fails after original mode was restored', async () => {
  let live = true; selection.current = () => { if (!live) throw new Error('retired'); };
  const view = await editor.read(owner, selection);
  vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { live = false; throw new Error('rename failed'); });
  const result = await editor.save(owner, view.token, change, selection);
  expect(result).toMatchObject({ status: 'unknown', cleanupFailed: true });
  const temporary = path.join(path.dirname(file), (await names()).find(n => n.endsWith('.tmp'))!);
  if (process.platform !== 'win32') expect((await fsp.stat(temporary)).mode & 0o777).toBe(0o600);
  expect(await text()).toBe(initial);
});
it.each(["'''new\r\nline\r\n'''", '"""new\r\nline\r\n"""', "'''new\rline'''"])('review B1: refuses CR/multiline env replacement and preserves a readable original: %j', async value => {
  const raw = '[mcp_servers.s]\ncommand="node"\nenv = { X = "old" }\n'; await fsp.writeFile(file, raw);
  const view = await editor.read(owner, selection), before = await fsp.stat(file, { bigint: true });
  expect(await editor.save(owner, view.token, [{ id: JSON.stringify(['mcp_servers', 's', 'env', 'X']), value }], selection)).toEqual({ status: 'not_applied' });
  expect(await text()).toBe(raw); expect((await fsp.stat(file, { bigint: true })).mtimeNs).toBe(before.mtimeNs);
  expect(await names()).toEqual(['config.toml']); expect((await editor.read(owner, selection)).values).toHaveLength(2);
});
