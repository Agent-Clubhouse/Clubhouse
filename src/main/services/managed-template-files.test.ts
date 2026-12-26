import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import * as buffer from '../util/fill-buffer';
import { readTemplatePrimary } from './managed-template-files';

// Keep the real filesystem and make individual syscall boundaries spyable.
vi.mock('node:fs', async original => ({ ...await original<typeof import('node:fs')>() }));

const limit = 4 * 1024 * 1024;
const changed = 'template_source_changed';
const unavailable = 'template_source_unavailable';
const posix = it.skipIf(process.platform === 'win32');
let root: string;
let directory: string;
let file: string;

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tmpl-')));
  directory = path.join(root, 'catalog');
  fs.mkdirSync(directory);
  file = path.join(directory, 'template.json');
});

afterEach(() => {
  vi.restoreAllMocks();
  removeTestTempDirSync(root);
});

describe('readTemplatePrimary', () => {
  it('reads exactly 4 MiB of UTF-8 JSON, including multibyte text, and rejects one extra byte', () => {
    const json = '"é"'.padEnd(limit - 1);
    fs.writeFileSync(file, json);
    const read = readTemplatePrimary(file);
    expect(read.value).toBe('é');
    expect(read.size).toBe(limit);
    expect(read.namespaceCurrent()).toBeUndefined();
    expect(read.current()).toBeUndefined();
    fs.appendFileSync(file, ' ');
    const fill = vi.spyOn(buffer, 'fillBufferSync');
    const close = vi.spyOn(fs, 'closeSync');
    expect(() => readTemplatePrimary(file)).toThrow(unavailable);
    expect(fill).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['invalid UTF-8 in a quoted string', Buffer.from([34, 0xff, 34]), TypeError],
    ['a leading BOM retained by the decoder', Buffer.from('\ufeff{}'), SyntaxError],
    ['malformed JSON', Buffer.from('{'), SyntaxError],
  ] as const)('rejects %s and closes its descriptor even with missing allowed', (_reason, data, error) => {
    fs.writeFileSync(file, data);
    const open = vi.spyOn(fs, 'openSync');
    const close = vi.spyOn(fs, 'closeSync');
    expect(() => readTemplatePrimary(file, true)).toThrow(error);
    expect(open).toHaveBeenCalledExactlyOnceWith(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    expect(close).toHaveBeenCalledExactlyOnceWith(open.mock.results[0].value);
  });

  it('distinguishes absence from JSON null and notices creation and deletion', () => {
    expect(() => readTemplatePrimary(file)).toThrow(expect.objectContaining({ code: 'ENOENT' }));
    const absent = readTemplatePrimary(file, true);
    expect(absent).toMatchObject({ value: null, size: 0, signature: 'missing' });
    expect(absent.current()).toBeUndefined();
    fs.writeFileSync(file, 'null');
    expect(absent.current).toThrow(changed);
    const present = readTemplatePrimary(file, true);
    expect(present.value).toBeNull();
    expect(present.signature).not.toBe('missing');
    fs.unlinkSync(file);
    expect(present.current).toThrow(changed);
  });

  it('never treats a non-directory parent as missing', () => {
    fs.writeFileSync(file, '{}');
    expect(() => readTemplatePrimary(path.join(file, 'nested'), true)).toThrow(unavailable);
  });

  posix('rejects a directory as the primary', () => {
    expect(() => readTemplatePrimary(directory, true)).toThrow(unavailable);
  });

  it('distinguishes a changed file from a changed namespace', () => {
    fs.writeFileSync(file, '{"a":1}');
    const read = readTemplatePrimary(file);
    fs.writeFileSync(file, '{"a":2}');
    expect(read.namespaceCurrent()).toBeUndefined();
    expect(read.current).toThrow(changed);
  });

  it('detects metadata drift and replacement even when the bytes are identical', () => {
    fs.writeFileSync(file, '{}');
    const read = readTemplatePrimary(file);
    fs.utimesSync(file, 1_600_000_000, 1_600_000_000);
    expect(read.current).toThrow(changed);
    const touched = readTemplatePrimary(file);
    fs.renameSync(file, path.join(directory, 'old'));
    fs.writeFileSync(file, '{}');
    expect(touched.current).toThrow(changed);
  });

  it('rejects a replaced ancestor even if the original child directory is moved back', () => {
    const child = path.join(directory, 'child');
    fs.mkdirSync(child);
    const nested = path.join(child, 'part');
    fs.writeFileSync(nested, '{}');
    const read = readTemplatePrimary(nested);
    const old = path.join(root, 'old');
    fs.renameSync(directory, old);
    fs.mkdirSync(directory);
    fs.renameSync(path.join(old, 'child'), child);
    const open = vi.spyOn(fs, 'openSync');
    expect(read.namespaceCurrent).toThrow(changed);
    expect(read.current).toThrow(changed);
    expect(open).not.toHaveBeenCalled();
  });

  it('allows ordinary missing parents to appear, then pins their identities', () => {
    const child = path.join(directory, 'new');
    const read = readTemplatePrimary(path.join(child, 'part'), true);
    expect(read.namespaceCurrent()).toBeUndefined();
    fs.mkdirSync(child);
    expect(read.current()).toBeUndefined();
    fs.renameSync(child, path.join(directory, 'old'));
    fs.mkdirSync(child);
    expect(read.namespaceCurrent).toThrow(changed);
    expect(read.current).toThrow(changed);
  });

  it('pins all missing ancestors that appeared together in a single check', () => {
    const parent = path.join(directory, 'new');
    const child = path.join(parent, 'child');
    const read = readTemplatePrimary(path.join(child, 'part'), true);
    fs.mkdirSync(child, { recursive: true });
    read.namespaceCurrent();
    const old = path.join(directory, 'old');
    fs.renameSync(parent, old);
    fs.mkdirSync(parent);
    fs.renameSync(path.join(old, 'child'), child);
    expect(read.namespaceCurrent).toThrow(changed);
  });

  it('refuses a file appearing in place of a missing directory', () => {
    const read = readTemplatePrimary(path.join(file, 'nested'), true);
    fs.writeFileSync(file, '{}');
    expect(read.namespaceCurrent).toThrow(changed);
  });

  posix('rejects a newly introduced directory symlink', () => {
    const alias = path.join(root, 'alias');
    const read = readTemplatePrimary(path.join(alias, 'part'), true);
    fs.symlinkSync(directory, alias);
    expect(read.namespaceCurrent).toThrow(changed);
  });

  posix('detects a directory symlink retargeted to a different tree', () => {
    const alias = path.join(root, 'alias');
    fs.symlinkSync(directory, alias);
    const read = readTemplatePrimary(path.join(alias, 'part'), true);
    expect(read.current()).toBeUndefined();
    fs.unlinkSync(alias);
    fs.symlinkSync(root, alias);
    expect(read.namespaceCurrent).toThrow(changed);
    expect(read.current).toThrow(changed);
  });

  posix('tracks the literal directory link even if the directory stamps agree', () => {
    const alias = path.join(root, 'alias');
    fs.symlinkSync(directory, alias);
    const read = readTemplatePrimary(path.join(alias, 'part'), true);
    vi.spyOn(fs, 'readlinkSync').mockReturnValueOnce('./catalog');
    expect(read.namespaceCurrent).toThrow(changed);
  });

  posix('checks the leaf link text, its identity and the resolved file independently', () => {
    const alias = path.join(directory, 'alias');
    fs.writeFileSync(file, '{}');
    fs.symlinkSync(file, alias);
    const read = readTemplatePrimary(alias);
    vi.spyOn(fs, 'readlinkSync').mockReturnValueOnce('./template.json');
    expect(read.current).toThrow(changed);
    fs.renameSync(alias, path.join(directory, 'old'));
    fs.symlinkSync(file, alias);
    expect(read.current).toThrow(changed);
    const replaced = readTemplatePrimary(alias);
    fs.utimesSync(file, 1_600_000_000, 1_600_000_000);
    expect(replaced.current).toThrow(changed);
  });

  posix('detects a retargeted leaf symlink with identical destination bytes', () => {
    const other = path.join(directory, 'other');
    const alias = path.join(directory, 'alias');
    fs.writeFileSync(file, '{}');
    fs.writeFileSync(other, '{}');
    fs.symlinkSync(file, alias);
    const read = readTemplatePrimary(alias);
    expect(read.current()).toBeUndefined();
    fs.unlinkSync(alias);
    fs.symlinkSync(other, alias);
    expect(read.current).toThrow(changed);
  });
});

// Inject one observation after an actual read to isolate races without timing
// assumptions, concurrent writers or dependence on filesystem clock resolution.
function afterRead(change: (bytes: Buffer) => void) {
  const fill = buffer.fillBufferSync;
  vi.spyOn(buffer, 'fillBufferSync').mockImplementationOnce((fd, bytes) => {
    const size = fill(fd, bytes);
    change(bytes);
    return size;
  });
}

describe('template read consistency', () => {
  beforeEach(() => { fs.writeFileSync(file, '{}'); });

  it('probes past the expected length and refuses a short read even if the stat is stable', () => {
    const fill = vi.spyOn(buffer, 'fillBufferSync').mockReturnValueOnce(1);
    expect(() => readTemplatePrimary(file)).toThrow(changed);
    expect(fill.mock.calls[0][1]).toHaveLength(3);
  });

  it('detects different bytes even when all file stamps match', () => {
    const read = readTemplatePrimary(file);
    afterRead(bytes => { bytes.write('[]'); });
    expect(read.current).toThrow(changed);
  });

  it('propagates read failures and closes the open file', () => {
    const failure = Object.assign(new Error('read failed'), { code: 'EIO' });
    const fill = vi.spyOn(buffer, 'fillBufferSync').mockImplementationOnce(() => { throw failure; });
    const close = vi.spyOn(fs, 'closeSync');
    expect(() => readTemplatePrimary(file, true)).toThrow(failure);
    expect(close).toHaveBeenCalledExactlyOnceWith(fill.mock.calls[0][0]);
  });

  it.each(['dev', 'ino', 'birthtimeNs', 'size', 'mtimeNs', 'ctimeNs'] as const)(
    'rejects a change in descriptor %s during the read', field => {
      const drift = fs.statSync(file, { bigint: true });
      drift[field] += 1n;
      afterRead(() => { vi.spyOn(fs, 'fstatSync').mockReturnValueOnce(drift); });
      const close = vi.spyOn(fs, 'closeSync');
      expect(() => readTemplatePrimary(file)).toThrow(changed);
      expect(close).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['statSync', 'lstatSync'] as const)('rechecks the path using %s after reading', method => {
    const drift = fs.statSync(file, { bigint: true });
    drift.ino += 1n;
    const inspect = fs[method];
    afterRead(() => {
      vi.spyOn(fs, method).mockImplementationOnce(p => p === file ? drift : inspect(p, { bigint: true }));
    });
    expect(() => readTemplatePrimary(file)).toThrow(changed);
  });

  it.each(['statSync', 'lstatSync'] as const)('pins both inode and birth time from directory %s', method => {
    const read = readTemplatePrimary(file);
    for (const field of ['ino', 'birthtimeNs'] as const) {
      const drift = fs.statSync(directory, { bigint: true });
      drift[field] += 1n;
      vi.spyOn(fs, method).mockReturnValueOnce(drift);
      expect(read.namespaceCurrent).toThrow(changed);
    }
  });

  posix('refuses a replaced leaf symlink even if the open file and its path still agree', () => {
    const alias = path.join(directory, 'link');
    fs.symlinkSync(file, alias);
    afterRead(() => {
      fs.renameSync(alias, path.join(directory, 'old'));
      fs.symlinkSync(file, alias);
    });
    expect(() => readTemplatePrimary(alias)).toThrow(changed);
  });

  posix('rechecks the directory namespace after reading a stable file through an alias', () => {
    const alias = path.join(root, 'alias');
    fs.symlinkSync(directory, alias);
    afterRead(() => {
      fs.renameSync(alias, path.join(root, 'old'));
      fs.symlinkSync(directory, alias);
    });
    expect(() => readTemplatePrimary(path.join(alias, 'template.json'))).toThrow(changed);
  });
});
