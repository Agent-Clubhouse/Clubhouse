import { describe, expect, it } from 'vitest';
import { errnoCode, isErrno, isMissingFile } from './errno';

describe('errno helpers', () => {
  describe('errnoCode', () => {
    it('returns the string code from Error instances and plain objects', () => {
      expect(errnoCode(Object.assign(new Error('missing'), { code: 'ENOENT' }))).toBe('ENOENT');
      expect(errnoCode({ code: 'EACCES' })).toBe('EACCES');
    });

    it('returns undefined for primitives, nullish values, arrays, and non-string codes', () => {
      expect(errnoCode(null)).toBeUndefined();
      expect(errnoCode(undefined)).toBeUndefined();
      expect(errnoCode('ENOENT')).toBeUndefined();
      expect(errnoCode(42)).toBeUndefined();
      expect(errnoCode(new Error('no code'))).toBeUndefined();
      expect(errnoCode({})).toBeUndefined();
      expect(errnoCode({ code: 404 })).toBeUndefined();
      expect(errnoCode({ code: null })).toBeUndefined();
      expect(errnoCode(Object.assign([], { code: 'ENOENT' }))).toBeUndefined();
    });
  });

  describe('isErrno', () => {
    it('matches only the requested code', () => {
      const enoent = Object.assign(new Error('missing'), { code: 'ENOENT' });
      const enotdir = Object.assign(new Error('not dir'), { code: 'ENOTDIR' });
      expect(isErrno(enoent, 'ENOENT')).toBe(true);
      expect(isErrno(enoent, 'ENOTDIR')).toBe(false);
      expect(isErrno(enotdir, 'ENOENT')).toBe(false);
      expect(isErrno(enotdir, 'ENOTDIR')).toBe(true);
      expect(isErrno(null, 'ENOENT')).toBe(false);
      expect(isErrno({ code: 123 }, '123')).toBe(false);
    });
  });

  describe('isMissingFile', () => {
    it('returns true for both ENOENT and ENOTDIR', () => {
      expect(isMissingFile(Object.assign(new Error('missing'), { code: 'ENOENT' }))).toBe(true);
      expect(isMissingFile(Object.assign(new Error('not dir'), { code: 'ENOTDIR' }))).toBe(true);
      expect(isMissingFile({ code: 'ENOENT' })).toBe(true);
      expect(isMissingFile({ code: 'ENOTDIR' })).toBe(true);
    });

    it('returns false for other errno codes and non-errno errors', () => {
      for (const code of ['EACCES', 'EPERM', 'EIO', 'EBUSY', 'EISDIR', 'EEXIST', 'ELOOP', 'EMFILE']) {
        expect(isMissingFile(Object.assign(new Error(code), { code }))).toBe(false);
      }
      expect(isMissingFile(new Error('generic'))).toBe(false);
      expect(isMissingFile(null)).toBe(false);
      expect(isMissingFile(undefined)).toBe(false);
      expect(isMissingFile('ENOENT')).toBe(false);
    });
  });
});
