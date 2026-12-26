import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { inspectPluginInstall, pluginPayloadDigest } from './plugin-install-identity';

// Give the fault-injection tests their own exports to spy on. All operations default to real I/O.
vi.mock('fs', async original => ({ ...await original<typeof import('fs')>() }));

// The inspector uses the string-name overload, without Dirent or Buffer options.
const listing: { readdirSync(dir: fs.PathLike): string[] } = fs;
const sha256 = (input: string | Buffer) => createHash('sha256').update(input).digest('hex');
const jsonDigest = (value: unknown) => sha256(JSON.stringify(value));
const unsupported = 'unsupported_plugin_installation_layout';
const changed = 'plugin_installation_changed';

describe('pluginPayloadDigest', () => {
  it('hashes JSON in path order, independent of input order but sensitive to content', () => {
    const expected = jsonDigest([['a', 'z'], ['b', 'a']]);
    expect(pluginPayloadDigest([['b', 'a'], ['a', 'z']])).toBe(expected);
    expect(pluginPayloadDigest([['a', 'z'], ['b', 'a']])).toBe(expected);
    expect(pluginPayloadDigest([['a', 'y'], ['b', 'a']])).not.toBe(expected);
    expect(pluginPayloadDigest([])).toBe(sha256('[]'));
  });

  it('compares paths without stringifying each pair', () => {
    // As strings, "a!,x" precedes "a,y" even though "a" is the shorter prefix.
    expect(pluginPayloadDigest([['a!', 'x'], ['a', 'y']])).toBe(jsonDigest([['a', 'y'], ['a!', 'x']]));
  });
});

describe('inspectPluginInstall', () => {
  let root: string;
  let file: string;
  beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-')));
    file = path.join(root, 'a.js');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    removeTestTempDirSync(root);
  });

  it('binds identity to directory and file metadata, and payload only to sorted paths and full bytes', () => {
    const dir = path.join(root, 'a');
    const nested = path.join(dir, 'entry.js');
    const content = Buffer.concat([Buffer.alloc(256 * 1024, 0xf0), Buffer.from('tail')]);
    fs.mkdirSync(dir);
    fs.writeFileSync(nested, content);
    fs.writeFileSync(file, '');

    const stamp = (name: string) => {
      const s = fs.lstatSync(name);
      return [s.dev, s.ino, s.birthtimeMs, s.size, s.mtimeMs, s.ctimeMs, s.mode, s.uid, s.gid];
    };
    const { dev, ino, birthtimeMs } = fs.lstatSync(root);
    const nestedHash = sha256(content);
    const emptyHash = sha256('');
    const expected = {
      rootIdentity: jsonDigest([dev, ino, birthtimeMs]),
      identity: jsonDigest([
        ['', stamp(root)], ['a', stamp(dir)],
        ['a/entry.js', stamp(nested), nestedHash], ['a.js', stamp(file), emptyHash],
      ]),
      // Traversal visits a/ first, but '.' sorts before '/' in the payload.
      payloadDigest: jsonDigest([['a.js', emptyHash], ['a/entry.js', nestedHash]]),
    };
    expect(inspectPluginInstall(root)).toStrictEqual(expected);
    vi.spyOn(listing, 'readdirSync').mockReturnValueOnce(['a.js', 'a']);
    expect(inspectPluginInstall(root)).toStrictEqual(expected);
  });

  it('rejects a regular file as the installation root', () => {
    fs.writeFileSync(file, 'entry');
    expect(() => inspectPluginInstall(file)).toThrow(unsupported);
  });

  it('refuses directory links at the root or inside it', () => {
    const target = path.join(root, 'target');
    const link = path.join(root, 'link');
    fs.mkdirSync(target);
    fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => inspectPluginInstall(link)).toThrow(unsupported);
    expect(() => inspectPluginInstall(root)).toThrow(unsupported);
  });

  it('rejects file symlinks', ({ skip }) => {
    fs.writeFileSync(file, 'entry');
    try {
      fs.symlinkSync(file, path.join(root, 'alias'), 'file');
    } catch (error) {
      if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') {
        skip('Creating symlinks requires Windows Developer Mode or privilege');
      }
      throw error;
    }
    expect(() => inspectPluginInstall(root)).toThrow(unsupported);
  });

  it('rejects multiply linked files', () => {
    fs.writeFileSync(file, 'entry');
    fs.linkSync(file, path.join(root, 'alias'));
    expect(() => inspectPluginInstall(root)).toThrow(unsupported);
  });

  describe('inspection limits and changes during inspection', () => {
    beforeEach(() => fs.writeFileSync(file, 'x'));

    it('rejects a non-regular entry before attempting to open it', () => {
      const lstat = fs.lstatSync;
      vi.spyOn(fs, 'lstatSync').mockImplementation(name => {
        const s = lstat(name);
        if (name === file) s.isFile = () => false;
        return s;
      });
      const open = vi.spyOn(fs, 'openSync');
      expect(() => inspectPluginInstall(root)).toThrow(unsupported);
      expect(open).not.toHaveBeenCalled();
    });

    it('resumes a short read at the actual offset and requests only the remaining bytes', () => {
      fs.writeFileSync(file, 'abc');
      const read = fs.readSync;
      const reads = vi.spyOn(fs, 'readSync').mockImplementationOnce((fd, buffer) => read(fd, buffer, 0, 1, 0));
      expect(inspectPluginInstall(root).payloadDigest).toBe(jsonDigest([['a.js', sha256('abc')]]));
      expect(reads).toHaveBeenNthCalledWith(2, expect.any(Number), expect.any(Buffer), 0, 2, 1);
    });

    it.each([0o4000, 0o2000, 0o1000])('rejects special mode bit %i before opening', bit => {
      const lstat = fs.lstatSync;
      vi.spyOn(fs, 'lstatSync').mockImplementation(name => {
        const s = lstat(name);
        if (name === file) s.mode |= bit;
        return s;
      });
      const open = vi.spyOn(fs, 'openSync');
      expect(() => inspectPluginInstall(root)).toThrow(unsupported);
      expect(open).not.toHaveBeenCalled();
    });

    it('permits 4096 entries across the tree and refuses the next one', () => {
      // Model one directory with 4095 empty subdirectories.
      const parent = path.join(root, 'parent');
      const names = Array.from({ length: 4095 }, (_, i) => String(i));
      vi.spyOn(fs, 'lstatSync').mockReturnValue(fs.statSync(root));
      vi.spyOn(listing, 'readdirSync').mockImplementation(dir => {
        if (dir === root) return ['parent'];
        return dir === parent ? names : [];
      });
      expect(inspectPluginInstall(root).payloadDigest).toBe(sha256('[]'));
      names.push('overflow');
      expect(() => inspectPluginInstall(root)).toThrow('plugin_inspection_budget');
    });

    it('applies the 64 MiB limit cumulatively, before opening the offending file', () => {
      const last = path.join(root, 'b.js');
      fs.writeFileSync(last, '');
      const lstat = fs.lstatSync;
      let size = 64 * 1024 * 1024 - 1;
      vi.spyOn(fs, 'lstatSync').mockImplementation(name => {
        const s = lstat(name);
        if (name === last) s.size = size;
        return s;
      });
      // Exactly at the limit we reach open. Stop there without reading a large file.
      const open = fs.openSync;
      vi.spyOn(fs, 'openSync').mockImplementation((name, flags) => {
        if (name === last) throw new Error('reached last file');
        return open(name, flags);
      });
      expect(() => inspectPluginInstall(root)).toThrow('reached last file');
      size++;
      expect(() => inspectPluginInstall(root)).toThrow(unsupported);
    });

    it.each(['open', 'after read', 'file path', 'directory', 'premature EOF'])(
      'rejects a change at %s and closes the descriptor', stage => {
        const open = vi.spyOn(fs, 'openSync');
        const close = vi.spyOn(fs, 'closeSync');
        const read = vi.spyOn(fs, 'readSync');
        const stat = fs.lstatSync(file);
        const different = fs.lstatSync(file);
        different.ino = stat.ino === 0 ? 1 : 0;
        if (stage === 'open') vi.spyOn(fs, 'fstatSync').mockReturnValueOnce(different);
        if (stage === 'after read') vi.spyOn(fs, 'fstatSync').mockReturnValueOnce(stat).mockReturnValueOnce(different);
        if (stage === 'premature EOF') read.mockReturnValueOnce(0);
        if (stage === 'file path' || stage === 'directory') {
          const target = stage === 'file path' ? file : root;
          const lstat = fs.lstatSync;
          vi.spyOn(fs, 'lstatSync').mockImplementation(name => {
            const s = lstat(name);
            if (name === target && read.mock.calls.length) s.ctimeMs++;
            return s;
          });
        }
        expect(() => inspectPluginInstall(root)).toThrow(changed);
        if (stage === 'open') expect(read).not.toHaveBeenCalled();
        const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
        expect(open).toHaveBeenCalledExactlyOnceWith(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
        expect(close).toHaveBeenCalledExactlyOnceWith(open.mock.results[0].value);
      },
    );
  });
});
