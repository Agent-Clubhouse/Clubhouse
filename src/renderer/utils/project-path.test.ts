import { expect, it } from 'vitest';
import { findProjectByPath, sameProjectPath } from './project-path';

it('normalizes case, every Windows separator and trailing separators on either path', () => {
  window.clubhouse.platform = 'win32';
  expect(sameProjectPath('C:\\Work\\App\\/', 'c:/work/app')).toBe(true);
  expect(sameProjectPath('//Server/Team/Repo', '\\\\server\\team\\REPO\\\\')).toBe(true);
  expect(sameProjectPath('C:\\Work\\App', 'D:\\Work\\App')).toBe(false);
});

it.each(['darwin', 'linux'] as const)('preserves case and literal internal backslashes on %s', platform => {
  window.clubhouse.platform = platform;
  expect(sameProjectPath('/work/app///', '/work/app')).toBe(true);
  expect(sameProjectPath('/work/App', '/work/app')).toBe(false);
  expect(sameProjectPath('/work\\app', '/work/app')).toBe(false);
});

it('returns the first matching project itself, with no fallback for children or missing projects', () => {
  window.clubhouse.platform = 'win32';
  const first = { path: 'C:\\Work\\Repo', id: 'first' };
  const projects = [{ path: 'C:/Work/Reports' }, first, { path: 'c:/work/repo/' }] as const;
  expect(findProjectByPath(projects, 'c:/work/repo/')).toBe(first);
  expect(findProjectByPath(projects, 'c:/work/repo/src')).toBeUndefined();
  expect(findProjectByPath([], first.path)).toBeUndefined();
});
