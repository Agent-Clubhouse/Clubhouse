import { describe, expect, it } from 'vitest';
import { canWatchExactly, WATCH_NOISE_DIRS } from './file-watch-noise';

describe('file watch noise folders (#5594)', () => {
  it('lists coverage with the other folders the watchers drop', () => {
    expect(WATCH_NOISE_DIRS).toEqual(['node_modules', '.git', '.webpack', 'dist', '.next', '__pycache__', 'coverage']);
  });

  it.each([
    ['dist/app.js', true],
    ['node_modules/@scope/pkg/index.js', true],
    ['dist/[id].js', false],
    ['dist/a(1).js', false],
    ['dist/{a,b}.js', false],
    ['dist/*.js', false],
    ['dist/a b.js', true],
    ['/etc/passwd', false],
    ['C:/proj/dist/app.js', false],
    ['c:dist/app.js', false],
    ['~/dist/app.js', false],
    ['~', false],
    ['~user/dist/app.js', true],
    ['dist/../a.js', false],
    ['dist//a.js', false],
    ['', false],
  ])('canWatchExactly(%s) is %s', (relativePath, expected) => {
    expect(canWatchExactly(relativePath)).toBe(expected);
  });
});
