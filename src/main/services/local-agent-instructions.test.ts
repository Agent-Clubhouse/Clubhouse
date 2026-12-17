import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
vi.mock('fs', async original => {
  const actual = await original<typeof import('fs')>();
  return { ...actual, fstatSync: vi.fn(actual.fstatSync), fchmodSync: vi.fn(actual.fchmodSync), readFileSync: vi.fn(actual.readFileSync) };
});
vi.mock('fs/promises', async original => {
  const actual = await original<typeof import('fs/promises')>();
  return { ...actual, writeFile: vi.fn(actual.writeFile), rename: vi.fn(actual.rename) };
});
import { walkLocalInstructions, createLocalInstructionsEditor, LocalInstructionsStaleError } from './local-agent-instructions';
import { replaceInstructionFileIfUnchanged } from '../orchestrators/instruction-file-replace';
let root: string, file: string;
let editor: ReturnType<typeof createLocalInstructionsEditor>;
const owner = {}, serialize = <T>(run: () => Promise<T>) => run();
let audit: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.clearAllMocks();
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'local-instruction-token-')));
  file = path.join(root, 'AGENTS.md'); fs.writeFileSync(file, 'old');
  editor = createLocalInstructionsEditor(); audit = vi.fn(async () => {});
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });
const read = () => editor.read(owner, async () => ({ key: 'selection', file, root }), serialize, audit);

it('replaces a regular source and returns a fresh token, without exposing paths', async () => {
  const view = await read();
  expect(Object.keys(view).sort()).toEqual(['text', 'token']);
  const result = await editor.save(owner, view.token, 'new');
  expect(result.status).toBe('saved');
  if (result.status !== 'saved') throw new Error('Expected saved');
  expect(result.view.token).not.toBe(view.token);
  expect(result.view.text).toBe('new');
  expect(await editor.save(owner, view.token, 'replay')).toEqual({ status: 'read_retired' });
  expect(await editor.save(owner, result.view.token, 'second')).toMatchObject({ status: 'saved' });
  expect(fs.readFileSync(file, 'utf8')).toBe('second');
});
it.each(['relative', 'absolute', 'directory', 'outside', 'dotdot'])('follows %s chains and keeps every link inode, metadata and text intact', async kind => {
  const dir = path.join(root, 'target-dir'); fs.mkdirSync(dir);
  const target = path.join(dir, 'actual.md'); fs.writeFileSync(target, 'old');
  fs.unlinkSync(file);
  let outside: string | undefined;
  if (kind === 'outside') {
    outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outside-instructions-')));
    fs.writeFileSync(path.join(outside, 'actual.md'), 'old');
    fs.symlinkSync(path.join(outside, 'actual.md'), file);
  } else if (kind === 'directory') {
    fs.symlinkSync('target-dir', path.join(root, 'dir-link'));
    fs.symlinkSync('dir-link/actual.md', file);
  } else if (kind === 'dotdot') {
    fs.mkdirSync(path.join(dir, 'child')); fs.symlinkSync('target-dir/child', path.join(root, 'dir-link'));
    fs.symlinkSync('dir-link/../actual.md', file);
  } else {
    fs.symlinkSync(kind === 'absolute' ? target : 'target-dir/actual.md', path.join(root, 'second'));
    fs.symlinkSync('second', file);
  }
  const links = ['AGENTS.md', 'second', 'dir-link'].map(name => path.join(root, name)).filter(name => fs.existsSync(name));
  const before = links.map(name => ({ stat: fs.lstatSync(name, { bigint: true }), text: fs.readlinkSync(name) }));
  try {
    const view = await read(); expect(view.text).toBe('old');
    expect(await editor.save(owner, view.token, 'new')).toMatchObject({ status: 'saved' });
    expect(fs.readFileSync(outside ? path.join(outside, 'actual.md') : target, 'utf8')).toBe('new');
    links.forEach((link, index) => {
      const now = fs.lstatSync(link, { bigint: true });
      for (const field of ['dev', 'ino', 'mode', 'size', 'mtimeNs', 'ctimeNs'] as const) expect(now[field]).toBe(before[index].stat[field]);
      expect(fs.readlinkSync(link)).toBe(before[index].text);
    });
  } finally { if (outside) fs.rmSync(outside, { recursive: true, force: true }); }
});
it.each(['content', 'same-text-inode', 'retarget', 'refile', 'dangling', 'parent'])('refuses %s drift with zero editor effect', async kind => {
  const target = path.join(root, 'target'); fs.writeFileSync(target, 'old');
  fs.unlinkSync(file); fs.symlinkSync('target', file);
  const view = await read();
  audit.mockImplementationOnce(async () => {
    if (kind === 'content') fs.writeFileSync(target, 'changed');
    if (kind === 'same-text-inode') { fs.renameSync(target, target + '.old'); fs.writeFileSync(target, 'old'); }
    if (['retarget', 'refile', 'dangling'].includes(kind)) {
      fs.unlinkSync(file);
      if (kind === 'refile') fs.writeFileSync(file, 'old');
      else fs.symlinkSync(kind === 'dangling' ? 'missing' : 'other', file);
      if (kind === 'retarget') fs.writeFileSync(path.join(root, 'other'), 'old');
    }
    if (kind === 'parent') { fs.renameSync(root, root + '.moved'); fs.mkdirSync(root); }
  });
  try {
    expect((await editor.save(owner, view.token, 'NEVER')).status).not.toBe('saved');
    expect(fsp.writeFile).not.toHaveBeenCalled(); expect(fsp.rename).not.toHaveBeenCalled();
    expect(fs.readFileSync(kind === 'parent' ? path.join(root + '.moved', 'target') : target, 'utf8')).toBe(kind === 'content' ? 'changed' : 'old');
  } finally { if (kind === 'parent') fs.rmSync(root + '.moved', { recursive: true, force: true }); }
});
it.each(['dangling', 'loop', 'unreadable'])('never publishes an absent-editable read for %s', async kind => {
  if (kind === 'unreadable') vi.mocked(fs.readFileSync).mockImplementationOnce(() => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); });
  else { fs.unlinkSync(file); fs.symlinkSync(kind === 'loop' ? 'AGENTS.md' : 'missing', file); }
  await expect(read()).rejects.toThrow();
  expect(fsp.writeFile).not.toHaveBeenCalled(); expect(fsp.rename).not.toHaveBeenCalled();
});
it('does not change the local literal UTF-8 replacement or size policy', async () => {
  fs.writeFileSync(file, Buffer.concat([Buffer.from([0xff]), Buffer.from('\uFEFF' + 'x'.repeat(2 * 1024 * 1024 + 1))]));
  const view = await read(); expect(view.text.startsWith('\uFFFD\uFEFF')).toBe(true);
  expect(await editor.save(owner, view.token, '\uFEFFlocal')).toMatchObject({ status: 'saved' });
  expect(fs.readFileSync(file, 'utf8')).toBe('\uFEFFlocal');
});
it('creates genuine absence exclusively and returns a fresh paired view', async () => {
  fs.unlinkSync(file); file = path.join(root, 'new-parent', 'AGENTS.md');
  const view = await read(); expect(view.text).toBe('');
  const result = await editor.save(owner, view.token, 'created');
  expect(result).toMatchObject({ status: 'saved', view: { text: 'created' } });
  expect(fsp.writeFile).toHaveBeenCalledWith(file, 'created', { encoding: 'utf8', flag: 'wx' });
});
it('does not replace a newly created empty file with an absent read token', async () => {
  fs.unlinkSync(file); const view = await read(); fs.writeFileSync(file, '');
  expect(await editor.save(owner, view.token, 'NEVER')).toEqual({ status: 'stale' });
  expect(fsp.writeFile).not.toHaveBeenCalled(); expect(fs.readFileSync(file, 'utf8')).toBe('');
});
it('the wx race cannot overwrite an intervening creator', async () => {
  fs.unlinkSync(file); const view = await read();
  const real = await vi.importActual<typeof import('fs/promises')>('fs/promises');
  vi.mocked(fsp.writeFile).mockImplementationOnce(async (...args) => {
    fs.writeFileSync(file, 'winner'); return real.writeFile(...args);
  });
  expect((await editor.save(owner, view.token, 'NEVER')).status).not.toBe('saved');
  expect(fs.readFileSync(file, 'utf8')).toBe('winner');
});
it('uses a private temp in the target directory, checks staged fstat before authorization, then restores mode before rename', async () => {
  const posixModes = process.platform !== 'win32';
  if (posixModes) fs.chmodSync(file, 0o640);
  const events: string[] = [];
  const real = await vi.importActual<typeof import('fs/promises')>('fs/promises');
  vi.mocked(fsp.rename).mockImplementationOnce(async (from, to) => {
    events.push('rename'); expect(path.dirname(String(from))).toBe(path.dirname(file));
    if (posixModes) expect(fs.statSync(from).mode & 0o777).toBe(0o640);
    return real.rename(from, to);
  });
  await replaceInstructionFileIfUnchanged(file, 'old', 'new', {
    prepare: async () => {},
    check: stage => {
      if (stage !== 'replace') return;
      const temp = path.join(root, fs.readdirSync(root).find(name => name.endsWith('.tmp'))!);
      // Windows inherits ACLs; chmod does not implement POSIX permission bits.
      if (posixModes) expect(fs.statSync(temp).mode & 0o777).toBe(0o600);
      // The last fstat belongs to the staged descriptor, before this callback.
      const call = vi.mocked(fs.fstatSync).mock.results.slice(-1)[0];
      expect(call.value.ino).toBe(fs.statSync(temp, { bigint: true }).ino);
      expect(fs.fchmodSync).not.toHaveBeenCalled(); events.push('authorize');
    },
  });
  expect(events).toEqual(['authorize', 'rename']);
  if (posixModes) {
    expect(fs.fchmodSync).toHaveBeenCalledWith(expect.any(Number), 0o640);
    expect(fs.statSync(file).mode & 0o777).toBe(0o640);
  }
});
it('a changed staged temp cannot authorize replacement (#4143)', async () => {
  let prepares = 0;
  const authorize = vi.fn();
  await expect(replaceInstructionFileIfUnchanged(file, 'old', 'new', {
    prepare: async () => { if (++prepares === 2) fs.writeFileSync(path.join(root, fs.readdirSync(root).find(name => name.endsWith('.tmp'))!), 'corrupt'); },
    check: authorize,
  })).rejects.toThrow('instructions_temp_changed');
  expect(authorize).toHaveBeenCalledExactlyOnceWith('temporary-write');
  expect(fs.fchmodSync).not.toHaveBeenCalled(); expect(fsp.rename).not.toHaveBeenCalled();
});
it.each(['EXDEV', 'post-effect'])('reports %s honestly, without copy or replay', async kind => {
  const view = await read();
  const real = await vi.importActual<typeof import('fs/promises')>('fs/promises');
  vi.mocked(fsp.rename).mockImplementationOnce(async (from, to) => {
    if (kind === 'post-effect') await real.rename(from, to);
    throw Object.assign(new Error(kind), { code: kind });
  });
  expect(await editor.save(owner, view.token, 'new')).toEqual({ status: 'unknown' });
  expect(fs.readFileSync(file, 'utf8')).toBe(kind === 'EXDEV' ? 'old' : 'new');
  expect(fs.readdirSync(root)).toEqual(['AGENTS.md']);
  expect(await editor.save(owner, view.token, 'again')).toEqual({ status: 'read_retired' });
});
it('refuses a different document and a changed selection', async () => {
  let key = 'first';
  const view = await editor.read(owner, async () => ({ key, file, root }), serialize, audit);
  expect(await editor.save({}, view.token, 'NEVER')).toEqual({ status: 'read_retired' });
  key = 'other';
  expect(await editor.save(owner, view.token, 'NEVER')).toEqual({ status: 'stale' });
  expect(fsp.writeFile).not.toHaveBeenCalled();
});
it('checks the original target again immediately before replacement', async () => {
  const view = await read();
  const real = await vi.importActual<typeof import('fs/promises')>('fs/promises');
  vi.mocked(fsp.writeFile).mockImplementationOnce(async (...args) => { await real.writeFile(...args); fs.writeFileSync(file, 'late'); });
  expect((await editor.save(owner, view.token, 'NEVER')).status).not.toBe('saved');
  expect(fsp.rename).not.toHaveBeenCalled(); expect(fs.readFileSync(file, 'utf8')).toBe('late');
});

it('a read error during save has zero effect', async () => {
  const view = await read();
  audit.mockImplementationOnce(async () => {
    vi.mocked(fs.readFileSync).mockImplementationOnce(() => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); });
  });
  expect(await editor.save(owner, view.token, 'NEVER')).toEqual({ status: 'not_applied' });
  expect(fsp.writeFile).not.toHaveBeenCalled(); expect(fsp.rename).not.toHaveBeenCalled();
  expect(fs.readFileSync(file, 'utf8')).toBe('old');
});
it('a target parent that cannot accept a temp fails without touching the primary', async () => {
  const view = await read();
  vi.mocked(fsp.writeFile).mockRejectedValueOnce(Object.assign(new Error('EACCES'), { code: 'EACCES' }));
  expect(await editor.save(owner, view.token, 'NEVER')).toEqual({ status: 'not_applied' });
  expect(fsp.rename).not.toHaveBeenCalled(); expect(fs.readFileSync(file, 'utf8')).toBe('old');
});

it('a post-effect read failure reports unknown', async () => {
  const view = await read();
  const real = await vi.importActual<typeof import('fs/promises')>('fs/promises');
  vi.mocked(fsp.rename).mockImplementationOnce(async (...args) => {
    await real.rename(...args);
    vi.mocked(fs.readFileSync).mockImplementationOnce(() => { throw new Error('post-effect read failed'); });
  });
  expect(await editor.save(owner, view.token, 'new')).toEqual({ status: 'unknown' });
  expect(fs.readFileSync(file, 'utf8')).toBe('new');
});
it('checks synchronous selection ownership again at the final write boundary', async () => {
  let live = true;
  const view = await editor.read(owner, async () => ({ key: 'same', file, root, current: () => { if (!live) throw new Error('retired'); } }), serialize, audit);
  const real = await vi.importActual<typeof import('fs/promises')>('fs/promises');
  vi.mocked(fsp.writeFile).mockImplementationOnce(async (...args) => { await real.writeFile(...args); live = false; });
  expect(await editor.save(owner, view.token, 'NEVER')).toEqual({ status: 'not_applied' });
  expect(fsp.rename).not.toHaveBeenCalled(); expect(fs.readFileSync(file, 'utf8')).toBe('old');
});
it('maps LocalInstructionsStaleError to stale without treating plain message-matching errors as stale', async () => {
  let staleFailure: Error | null = null;
  const staleView = await editor.read(owner, async () => ({ key: 'same', file, root, current: () => { if (staleFailure) throw staleFailure; } }), serialize, async () => { await audit(); });
  staleFailure = new LocalInstructionsStaleError();
  expect(await editor.save(owner, staleView.token, 'NEVER')).toEqual({ status: 'stale' });
  expect(fsp.writeFile).not.toHaveBeenCalled(); expect(fsp.rename).not.toHaveBeenCalled();

  staleFailure = null;
  const plainView = await editor.read(owner, async () => ({ key: 'same', file, root, current: () => { if (staleFailure) throw staleFailure; } }), serialize, async () => { await audit(); });
  staleFailure = new Error('local_instructions_stale');
  expect(await editor.save(owner, plainView.token, 'NEVER')).toEqual({ status: 'not_applied' });
  expect(fsp.writeFile).not.toHaveBeenCalled(); expect(fsp.rename).not.toHaveBeenCalled();
});

it('creates a genuine missing primary through a directory link containing dotdot', async () => {
  fs.unlinkSync(file); fs.mkdirSync(path.join(root, 'child'));
  fs.symlinkSync('child/..', path.join(root, 'directory-link'));
  file = path.join(root, 'directory-link', 'new-parent', 'AGENTS.md');
  const linkBefore = fs.lstatSync(path.join(root, 'directory-link'), { bigint: true });
  const view = await read();
  expect(await editor.save(owner, view.token, 'created')).toMatchObject({ status: 'saved' });
  expect(fs.readFileSync(path.join(root, 'new-parent', 'AGENTS.md'), 'utf8')).toBe('created');
  expect(fs.lstatSync(path.join(root, 'directory-link'), { bigint: true }).ino).toBe(linkBefore.ino);
});

/** Synthetic Windows namespace: these tests run on macOS/Linux as well as Windows. */
function windowsNamespace(nodes: Record<string, 'directory' | 'file' | { link: string }>) {
  const entries = new Map(Object.entries(nodes).map(([name, node], index) => [path.win32.normalize(name).toLowerCase(), { node, ino: BigInt(index + 1) }]));
  const lookup = (name: string) => {
    const entry = entries.get(path.win32.normalize(name).toLowerCase());
    if (!entry) throw Object.assign(new Error(`missing fixture: ${name}`), { code: 'ENOENT' });
    return entry;
  };
  return {
    lstat: vi.fn((name: string) => {
      const { node, ino } = lookup(name);
      return { dev: 1n, ino, mode: 0n, size: 3n, mtimeNs: 1n, ctimeNs: 1n,
        isDirectory: () => node === 'directory', isFile: () => node === 'file', isSymbolicLink: () => typeof node === 'object' } as fs.BigIntStats;
    }),
    readlink: (name: string) => {
      const { node } = lookup(name);
      if (typeof node !== 'object') throw new Error('fixture is not a link');
      return node.link;
    },
  };
}
it.each([
  ['C:\\', 'C:\\work\\AGENTS.md'],
  ['C:/', 'C:/work/AGENTS.md'],
  ['c:\\', 'c:\\WORK/AGENTS.md'],
  ['\\\\server\\share\\', '\\\\server\\share\\work\\AGENTS.md'],
  ['\\\\?\\C:\\', '\\\\?\\C:\\work\\AGENTS.md'],
])('walks Windows root %s exactly once, without mistaking an existing file for absence', (anchor, primary) => {
  const io = windowsNamespace({ [anchor]: 'directory', [path.win32.join(anchor, 'work')]: 'directory', [primary]: 'file' });
  const result = walkLocalInstructions(primary, path.win32, io);
  expect(result.missing).toBe(false);
  expect(path.win32.normalize(result.file)).toBe(path.win32.normalize(primary));
  expect(io.lstat.mock.calls.map(([file]) => path.win32.normalize(file).toLowerCase())).toEqual([
    path.win32.normalize(anchor).toLowerCase(), path.win32.join(anchor, 'work').toLowerCase(), path.win32.normalize(primary).toLowerCase(),
  ]);
});
it.each(['D:\\Target', 'D:/Target', '\\\\host\\share\\Target', '\\Target', '..\\Target'])('resolves Windows directory link %s from its proper root', target => {
  const targetDir = path.win32.isAbsolute(target)
    ? target.startsWith('\\') && !target.startsWith('\\\\') ? 'C:' + target : target
    : path.win32.join('C:\\work', target);
  const targetRoot = path.win32.parse(targetDir).root;
  const io = windowsNamespace({
    'C:\\': 'directory', 'C:\\work': 'directory', 'C:\\work\\link': { link: target },
    [targetRoot]: 'directory', [targetDir]: 'directory', [path.win32.join(targetDir, 'AGENTS.md')]: 'file',
  });
  const result = walkLocalInstructions('C:\\work\\link\\AGENTS.md', path.win32, io);
  expect(result.missing).toBe(false);
  expect(result.file).toBe(path.win32.normalize(path.win32.join(targetDir, 'AGENTS.md')));
  expect(result.rows).toContainEqual(expect.objectContaining({ path: 'C:\\work\\link', kind: 'link', link: target }));
  expect(result.rows).toContainEqual(expect.objectContaining({ path: targetRoot, kind: 'directory' }));
});
it('distinguishes genuine Windows absence from a dangling link', () => {
  const io = windowsNamespace({ 'C:\\': 'directory', 'C:\\work': 'directory', 'C:\\work\\link': { link: 'D:\\missing' }, 'D:\\': 'directory' });
  expect(walkLocalInstructions('C:\\work\\absent.md', path.win32, io)).toMatchObject({ missing: true, file: 'C:\\work\\absent.md' });
  expect(() => walkLocalInstructions('C:\\work\\link', path.win32, io)).toThrow(/missing fixture/);
});
it.each(['ENOENT', 'EACCES', 'EINVAL'])('never classifies an unresolvable Windows root (%s) as an absent file', code => {
  const io = { lstat: () => { throw Object.assign(new Error(code), { code }); }, readlink: () => '' };
  expect(() => walkLocalInstructions('C:\\work\\AGENTS.md', path.win32, io)).toThrow(code);
});
it('propagates Windows component read errors and refuses ambient drive-relative selections/links', () => {
  const io = windowsNamespace({ 'C:\\': 'directory', 'C:\\work': 'directory', 'C:\\work\\link': { link: 'D:target' } });
  expect(() => walkLocalInstructions('C:work\\AGENTS.md', path.win32, io)).toThrow('invalid_selection');
  expect(() => walkLocalInstructions('\\work\\AGENTS.md', path.win32, io)).toThrow('invalid_selection');
  expect(() => walkLocalInstructions('C:\\work\\link', path.win32, io)).toThrow('invalid_link');
  const lstat = io.lstat.getMockImplementation()!;
  io.lstat.mockImplementationOnce(lstat).mockImplementationOnce(() => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); });
  expect(() => walkLocalInstructions('C:\\work\\AGENTS.md', path.win32, io)).toThrow('EACCES');
});

it('fails a Windows chain loop rather than publishing absence', () => {
  const io = windowsNamespace({ 'C:\\': 'directory', 'C:\\work': 'directory', 'C:\\work\\AGENTS.md': { link: 'AGENTS.md' } });
  expect(() => walkLocalInstructions('C:\\work\\AGENTS.md', path.win32, io)).toThrow('link_loop');
});
