import { afterAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  checkoutFingerprint, CHECKOUT_MAX_BYTES, CHECKOUT_MAX_DEPTH, CHECKOUT_INSPECTION_MS,
} from './checkout';

vi.mock('fs', async (original) => ({ ...await original<typeof import('fs')>() }));

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'import-checkout-proof-')));
let index = 0;
const folder = () => {
  const directory = path.join(root, `case-${++index}`);
  fs.mkdirSync(directory);
  return directory;
};
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }); });

describe('bounded whole-checkout proof across authority awaits', () => {
  it('accepts exactly 64 MiB and refuses one more byte without modifying the checkout', () => {
    const directory = folder();
    const file = path.join(directory, 'content');
    fs.writeFileSync(file, '');
    fs.truncateSync(file, CHECKOUT_MAX_BYTES);
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      expect(() => checkoutFingerprint(directory)).not.toThrow();
      fs.truncateSync(file, CHECKOUT_MAX_BYTES + 1);
      expect(() => checkoutFingerprint(directory)).toThrow(expect.objectContaining({ reason: 'checkout_inspection_limit' }));
      expect(fs.statSync(file).size).toBe(CHECKOUT_MAX_BYTES + 1);
    } finally { clock.mockRestore(); }
  });

  it('streams exactly 20,000 entries over a real file and refuses 20,001 before opening files', () => {
    const directory = folder();
    const file = path.join(directory, 'entry');
    const content = 'real entry bytes\n';
    fs.writeFileSync(file, content);
    const entry = fs.readdirSync(directory, { withFileTypes: true })[0];
    let entries = 20_000;
    let directoryReads = 0;
    const opendir = fs.opendirSync;
    const stream = vi.spyOn(fs, 'opendirSync').mockImplementation((name, options) => {
      const handle = opendir(name, options);
      let remaining = entries;
      handle.readSync = () => {
        directoryReads++;
        return remaining-- > 0 ? entry : null;
      };
      return handle;
    });
    // Count native operations without retaining 60,000 spy argument/result
    // records. The filesystem streaming and file bytes remain real.
    const open = Object.getOwnPropertyDescriptor(fs, 'openSync')!;
    const read = Object.getOwnPropertyDescriptor(fs, 'readSync')!;
    const nativeOpen = fs.openSync;
    const nativeRead = fs.readSync;
    let opens = 0;
    let reads = 0;
    let bytesRead = 0;
    Object.defineProperty(fs, 'openSync', { configurable: true, value: (...args: unknown[]) => {
      opens++;
      return Reflect.apply(nativeOpen, fs, args);
    } });
    Object.defineProperty(fs, 'readSync', { configurable: true, value: (...args: unknown[]) => {
      reads++;
      const bytes = Reflect.apply(nativeRead, fs, args) as number;
      bytesRead += bytes;
      return bytes;
    } });
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      expect(checkoutFingerprint(directory)).toMatch(/^[a-f0-9]{64}$/);
      expect(directoryReads).toBe(20_001);
      expect(opens).toBe(20_000);
      expect(reads).toBe(40_000);
      expect(bytesRead).toBe(Buffer.byteLength(content) * 20_000);
      entries = 20_001;
      directoryReads = 0;
      opens = 0;
      reads = 0;
      expect(() => checkoutFingerprint(directory)).toThrow(expect.objectContaining({ reason: 'checkout_inspection_limit' }));
      expect(directoryReads).toBe(20_001);
      expect(opens).toBe(0);
      expect(reads).toBe(0);
      expect(fs.readFileSync(file, 'utf8')).toBe(content);
    } finally {
      clock.mockRestore();
      stream.mockRestore();
      Object.defineProperty(fs, 'openSync', open);
      Object.defineProperty(fs, 'readSync', read);
    }
  });

  it('accepts depth 128 and refuses another component', () => {
    const directory = folder();
    const deepest = path.join(directory, ...Array<string>(CHECKOUT_MAX_DEPTH).fill('d'));
    fs.mkdirSync(deepest, { recursive: true });
    // Pin the elapsed-time budget so only the depth boundary is under test; walking
    // 128 nested directories can exceed the 250 ms wall clock on a busy Windows runner.
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      expect(() => checkoutFingerprint(directory)).not.toThrow();
      fs.mkdirSync(path.join(deepest, 'one-more'));
      expect(() => checkoutFingerprint(directory)).toThrow(expect.objectContaining({ reason: 'checkout_inspection_limit' }));
    } finally { clock.mockRestore(); }
  });

  it('refuses inspection past its elapsed-time budget between filesystem operations', () => {
    const directory = folder();
    const clock = vi.spyOn(performance, 'now').mockReturnValueOnce(0).mockReturnValue(CHECKOUT_INSPECTION_MS + 1);
    try {
      expect(() => checkoutFingerprint(directory)).toThrow(expect.objectContaining({ reason: 'checkout_inspection_limit' }));
    } finally { clock.mockRestore(); }
  });

  it('detects changed bytes even when size and mtime are restored, and never follows links or app runtime aliases', () => {
    const directory = folder();
    const file = path.join(directory, 'file');
    fs.writeFileSync(file, 'original');
    const stat = fs.statSync(file);
    const before = checkoutFingerprint(directory);
    fs.writeFileSync(file, 'replaced');
    fs.utimesSync(file, stat.atime, stat.mtime);
    expect(checkoutFingerprint(directory)).not.toBe(before);
    const outside = path.join(root, 'outside');
    fs.writeFileSync(outside, 'keep');
    fs.symlinkSync(outside, path.join(directory, 'link'));
    expect(() => checkoutFingerprint(directory)).toThrow(expect.objectContaining({ reason: 'checkout_changed' }));
    fs.unlinkSync(path.join(directory, 'link'));
    fs.mkdirSync(path.join(directory, '.Clubhouse-Dev.'));
    expect(() => checkoutFingerprint(directory)).toThrow(expect.objectContaining({ reason: 'repository_app_state' }));
    expect(fs.readFileSync(outside, 'utf8')).toBe('keep');
  });
});
