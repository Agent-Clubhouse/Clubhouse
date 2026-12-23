import { describe, expect, it } from 'vitest';
import { orIfMissing } from './missing-file';

describe('orIfMissing', () => {
  it('gives what was read, or the fallback when nothing is there', async () => {
    await expect(orIfMissing(Promise.resolve('text'), null)).resolves.toBe('text');
    await expect(orIfMissing<string | null>(Promise.reject(Object.assign(new Error('gone'), { code: 'ENOENT' })), null)).resolves.toBeNull();
  });

  it('throws any other failure', async () => {
    await expect(orIfMissing<string | null>(Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' })), null)).rejects.toThrow('denied');
  });
});
