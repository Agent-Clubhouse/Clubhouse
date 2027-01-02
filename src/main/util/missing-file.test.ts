import { describe, expect, it } from 'vitest';
import { isMissingFileError, orIfMissing } from './missing-file';

describe('orIfMissing', () => {
  it('gives what was read, or the fallback when nothing is there', async () => {
    await expect(orIfMissing(Promise.resolve('text'), null)).resolves.toBe('text');
    await expect(orIfMissing<string | null>(Promise.reject(Object.assign(new Error('gone'), { code: 'ENOENT' })), null)).resolves.toBeNull();
  });

  it('throws any other failure including ENOTDIR', async () => {
    await expect(orIfMissing<string | null>(Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' })), null)).rejects.toThrow('denied');
    await expect(orIfMissing<string | null>(Promise.reject(Object.assign(new Error('not dir'), { code: 'ENOTDIR' })), null)).rejects.toThrow('not dir');
  });
});

describe('isMissingFileError', () => {
  it('matches ENOENT and ENOTDIR only', () => {
    expect(isMissingFileError(Object.assign(new Error('gone'), { code: 'ENOENT' }))).toBe(true);
    expect(isMissingFileError(Object.assign(new Error('not dir'), { code: 'ENOTDIR' }))).toBe(true);
    expect(isMissingFileError(Object.assign(new Error('denied'), { code: 'EACCES' }))).toBe(false);
    expect(isMissingFileError(null)).toBe(false);
  });
});
