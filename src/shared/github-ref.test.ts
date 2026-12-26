import { describe, expect, it } from 'vitest';
import { GITHUB_NAME_RE, GITHUB_SHA_RE, isGithubRepo } from './github-ref';

const longest = 'a'.repeat(100);
const tooLong = longest + 'b';

describe('GITHUB_NAME_RE', () => {
  it.each(['a', '.', '-', '_', 'Aa0._-9', longest])('accepts %j', (name) => {
    expect(GITHUB_NAME_RE.test(name)).toBe(true);
  });

  it.each(['', tooLong, 'a b', 'a/b', 'a+b', 'café', 'name\n'])('rejects %j', (name) => {
    expect(GITHUB_NAME_RE.test(name)).toBe(false);
  });
});

describe('GITHUB_SHA_RE', () => {
  it.each(['0aF9beC', 'ABCDEF0', 'abcdef0', 'a'.repeat(40)])('accepts %j', (sha) => {
    expect(GITHUB_SHA_RE.test(sha)).toBe(true);
  });

  it.each(['a'.repeat(6), 'f'.repeat(41), 'abcdefg', 'abc_def', 'abcdef0\n'])('rejects %j', (sha) => {
    expect(GITHUB_SHA_RE.test(sha)).toBe(false);
  });
});

describe('isGithubRepo', () => {
  it.each(['owner/name', 'a/b', 'A_b-2/.repo', longest + '/' + longest])('accepts %j', (repo) => {
    expect(isGithubRepo(repo)).toBe(true);
  });

  it.each(['owner', 'a/b/c', 'a/b/', '/name', 'owner/', '/'])('requires exactly two nonempty components in %j', (repo) => {
    expect(isGithubRepo(repo)).toBe(false);
  });

  it.each(['.', '..', 'bad name', ' leading', 'trailing ', tooLong])('rejects %j in either component', (part) => {
    expect(isGithubRepo(part + '/repo')).toBe(false);
    expect(isGithubRepo('owner/' + part)).toBe(false);
  });

  it.each(['.a', 'a.', '...'])('allows %j in either component', (part) => {
    expect(isGithubRepo(part + '/repo')).toBe(true);
    expect(isGithubRepo('owner/' + part)).toBe(true);
  });
});
