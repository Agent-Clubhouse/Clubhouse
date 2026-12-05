import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { removeTestTempDir, removeTestTempDirSync } from './temp-dir';

const directories: string[] = [];
function fixture(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-test-cleanup-'));
  directories.push(directory);
  fs.mkdirSync(path.join(directory, 'nested'));
  fs.writeFileSync(path.join(directory, 'nested', 'fixture.txt'), 'fixture');
  return directory;
}
afterEach(async () => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) await removeTestTempDir(directory);
});

it('removes nested temp contents asynchronously with the bounded Node retry policy', async () => {
  const directory = fixture();
  const remove = vi.spyOn(fs.promises, 'rm');
  await removeTestTempDir(directory);
  expect(fs.existsSync(directory)).toBe(false);
  expect(remove).toHaveBeenCalledExactlyOnceWith(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
it('preserves synchronous teardown and applies the same bounded retry policy', () => {
  const directory = fixture();
  const remove = vi.spyOn(fs, 'rmSync');
  expect(removeTestTempDirSync(directory)).toBeUndefined();
  expect(fs.existsSync(directory)).toBe(false);
  expect(remove).toHaveBeenCalledExactlyOnceWith(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
it('keeps missing-directory cleanup idempotent', async () => {
  const directory = fixture();
  removeTestTempDirSync(directory);
  await expect(removeTestTempDir(directory)).resolves.toBeUndefined();
  expect(() => removeTestTempDirSync(directory)).not.toThrow();
});
it('propagates an asynchronous removal failure instead of accepting incomplete cleanup', async () => {
  const directory = fixture();
  const failure = Object.assign(new Error('fixture removal refused'), { code: 'EACCES' });
  vi.spyOn(fs.promises, 'rm').mockRejectedValueOnce(failure);
  await expect(removeTestTempDir(directory)).rejects.toBe(failure);
  expect(fs.existsSync(directory)).toBe(true);
});
it('propagates a synchronous removal failure instead of accepting incomplete cleanup', () => {
  const directory = fixture();
  const failure = Object.assign(new Error('fixture removal refused'), { code: 'EACCES' });
  vi.spyOn(fs, 'rmSync').mockImplementationOnce(() => { throw failure; });
  expect(() => removeTestTempDirSync(directory)).toThrow(failure);
  expect(fs.existsSync(directory)).toBe(true);
});
