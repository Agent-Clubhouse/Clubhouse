import { describe, expect, it } from 'vitest';
import {
  matchesPathPrefix,
  normalizeGitRelPath,
  pathScopeArgs,
  validateBaseRef,
  validateBranchName,
  validateCommitHash,
  validateFilePath,
  validateRemoteName,
} from './git-arguments';

describe('git names and revisions', () => {
  it('allows branch slashes and interior dashes, but rejects options and null bytes', () => {
    expect(() => validateBranchName('feature/add-tests')).not.toThrow();
    expect(() => validateBranchName('--help')).toThrow(/Invalid branch name/);
    expect(() => validateBranchName('main\0suffix')).toThrow(/Invalid branch name/);
  });

  it.each(['', '-v', 'origin\0x', 'a b', 'a\tb', 'a\nb'])('rejects remote %j', name => {
    expect(() => validateRemoteName(name)).toThrow('Invalid remote name');
  });

  it('accepts a remote name containing an interior dash', () => {
    expect(() => validateRemoteName('my-origin')).not.toThrow();
  });

  it.each(['', '--all', 'base\0x', 'main:file', 'a..b'])('rejects base %j', ref => {
    expect(() => validateBaseRef(ref)).toThrow(/Invalid base/);
  });

  it('accepts a single named revision', () => {
    expect(() => validateBaseRef('origin/main')).not.toThrow();
    expect(() => validateBaseRef('release-1.0')).not.toThrow();
  });

  it('accepts exactly 4 through 64 hex digits in either case', () => {
    expect(() => validateCommitHash('aB09')).not.toThrow();
    expect(() => validateCommitHash('f'.repeat(64))).not.toThrow();
    for (const hash of ['abc', 'a'.repeat(65), '123g', 'g1234', '1234z']) {
      expect(() => validateCommitHash(hash), hash).toThrow(/Invalid commit hash/);
    }
  });
});

describe('subfolder scopes', () => {
  it('omits an absent prefix and puts a present prefix after the option terminator', () => {
    expect(pathScopeArgs(undefined)).toEqual([]);
    expect(pathScopeArgs('')).toEqual([]);
    expect(pathScopeArgs('sub')).toEqual(['--', 'sub']);
    expect(pathScopeArgs('a/b')).toEqual(['--', 'a/b']);
    expect(pathScopeArgs('-folder')).toEqual(['--', '-folder']);
    expect(pathScopeArgs('a/..foo')).toEqual(['--', 'a/..foo']);
  });

  it.each(['a\0b', 'a\\b', '/a', 'a/', 'a//b', '.', 'a/./b', '..', 'a/../b', '.git', 'a/.GIT/config'])(
    'rejects unsafe prefix %j', prefix => {
      expect(() => pathScopeArgs(prefix)).toThrow('Invalid path prefix');
    },
  );

  it('matches only descendants and strips only a leading quote', () => {
    expect(matchesPathPrefix('other/file', undefined)).toBe(true);
    expect(matchesPathPrefix('other/file', '')).toBe(true);
    expect(matchesPathPrefix('sub/file', 'sub')).toBe(true);
    expect(matchesPathPrefix('sub/a"b', 'sub')).toBe(true);
    expect(matchesPathPrefix('"sub/a\\tb"', 'sub')).toBe(true);
    expect(matchesPathPrefix('sub', 'sub')).toBe(false);
    expect(matchesPathPrefix('sub2/file', 'sub')).toBe(false);
    expect(matchesPathPrefix('other/sub/file', 'sub')).toBe(false);
  });
});

describe('repository files', () => {
  it.each(['/a', 'C:a', 'z:\\a'])('rejects absolute or drive-qualified path %j', file => {
    expect(() => validateFilePath(file)).toThrow(/must be relative/);
  });

  it.each(['..', '../a', 'a/../../b', 'a\\..\\..\\b', 'a\\..\\..'])('rejects traversal in %j', file => {
    expect(() => validateFilePath(file)).toThrow(/must not traverse/);
  });

  it('rejects a null byte even inside a relative file name', () => {
    expect(() => validateFilePath('a/b\0.ts')).toThrow(/null bytes/);
  });

  it('checks the normalized path and conservatively rejects any leading double dot', () => {
    expect(() => validateFilePath('a/b.ts')).not.toThrow();
    expect(() => validateFilePath('a/../b.ts')).not.toThrow();
    expect(() => validateFilePath('a/..foo')).not.toThrow();
    expect(() => validateFilePath('..foo')).toThrow(/must not traverse/);
    expect(() => validateFilePath('a/../..foo')).toThrow(/must not traverse/);
  });

  it('uses session config normalization for mixed separators and dot segments', () => {
    expect(normalizeGitRelPath('.\\sub//old\\..\\.codex/config.toml')).toBe('sub/.codex/config.toml');
    expect(normalizeGitRelPath('/a/b/')).toBe('a/b');
  });
});
