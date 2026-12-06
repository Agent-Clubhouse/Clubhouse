import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeTestTempDirSync } from '../../../../test/temp-dir';
import {
  assertSafeScribeDeletePath,
  ensureContainedPrivateDir,
  getScribeEpisodesDir,
  getScribeFindingsDir,
  getScribeFindingsIndexPath,
  getScribeRawDir,
  getScribeRegistryPath,
  getScribeRootPath,
  getScribeWorkDir,
  isPathContainedIn,
  validateScribeId,
} from './scribe-paths';

describe('scribe-paths containment and Windows safety (#4754)', () => {
  let tmpBase: string;

  beforeEach(() => {
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'scribe-paths-'));
  });

  afterEach(() => {
    removeTestTempDirSync(tmpBase);
  });

  it('builds store layout paths as sibling to dispatcher under baseDir without POSIX literals', () => {
    const root = getScribeRootPath(tmpBase);
    expect(root).toBe(path.join(tmpBase, 'scribe'));
    expect(getScribeRegistryPath(root)).toBe(path.join(root, 'scribes.json'));
    expect(getScribeRawDir(root, 'scribe-1')).toBe(path.join(root, 'raw', 'scribe-1'));
    expect(getScribeEpisodesDir(root, 'scribe-1')).toBe(path.join(root, 'episodes', 'scribe-1'));
    expect(getScribeFindingsDir(root)).toBe(path.join(root, 'findings'));
    expect(getScribeFindingsIndexPath(root)).toBe(path.join(root, 'findings', 'index.json'));
    expect(getScribeWorkDir(root, 'scribe-1')).toBe(path.join(root, 'work', 'scribe-1'));
  });

  it('validates scribe/finding IDs and rejects traversal, separators, and Windows reserved names', () => {
    expect(validateScribeId('scribe_1-alpha.v2')).toBe('scribe_1-alpha.v2');
    for (const bad of [
      '',
      '   ',
      '.',
      '..',
      '../escape',
      '..\\escape',
      'a/b',
      'a\\b',
      'C:drive',
      'scribe\0null',
      'trailing.',
      'trailing ',
      '.leadingdot',
      '-leadingdash',
      'CON',
      'con',
      'PRN.txt',
      'AUX',
      'NUL',
      'COM1',
      'LPT9.json',
      'a'.repeat(129),
    ]) {
      expect(() => validateScribeId(bad), `expected ${JSON.stringify(bad)} to be rejected`).toThrow();
    }
  });

  it('evaluates Windows path containment with backslashes, drive-letter case, and cross-drive rejection', () => {
    const winRoot = 'C:\\Users\\Alice\\.clubhouse\\scribe';
    expect(isPathContainedIn(winRoot, 'C:\\Users\\Alice\\.clubhouse\\scribe\\raw\\s1\\events-1.jsonl', 'win32', path.win32)).toBe(true);
    expect(isPathContainedIn(winRoot, 'c:\\users\\alice\\.clubhouse\\scribe\\raw\\s1\\events-1.jsonl', 'win32', path.win32)).toBe(true);
    expect(isPathContainedIn(winRoot, 'C:\\Users\\Alice\\.clubhouse\\scribe', 'win32', path.win32)).toBe(true);
    // Sibling prefix must NOT be treated as contained
    expect(isPathContainedIn(winRoot, 'C:\\Users\\Alice\\.clubhouse\\scribe-other\\file.jsonl', 'win32', path.win32)).toBe(false);
    // Traversal out of root
    expect(isPathContainedIn(winRoot, 'C:\\Users\\Alice\\.clubhouse\\scribe\\..\\dispatcher\\memory\\index.md', 'win32', path.win32)).toBe(false);
    // Different drive letter
    expect(isPathContainedIn(winRoot, 'D:\\Users\\Alice\\.clubhouse\\scribe\\raw\\s1\\events-1.jsonl', 'win32', path.win32)).toBe(false);
    // UNC path outside local drive root
    expect(isPathContainedIn(winRoot, '\\\\server\\share\\scribe\\raw\\s1\\events-1.jsonl', 'win32', path.win32)).toBe(false);
  });

  it('creates 0o700 directories and rejects symlinked roots or subdirectories', async () => {
    const root = getScribeRootPath(tmpBase);
    const rawDir = getScribeRawDir(root, 'scribe-1');
    const identity = await ensureContainedPrivateDir(root, rawDir);
    expect(identity.ino).toBeGreaterThan(0n);
    if (process.platform !== 'win32') {
      expect(fs.statSync(root).mode & 0o777).toBe(0o700);
      expect(fs.statSync(rawDir).mode & 0o777).toBe(0o700);
    }

    // Create an external folder and symlink a subdirectory inside raw/ pointing outside
    const outsideDir = path.join(tmpBase, 'outside-user-data');
    fs.mkdirSync(outsideDir, { recursive: true });
    const symlinkedScribeDir = path.join(root, 'raw', 'evil-link');
    fs.symlinkSync(outsideDir, symlinkedScribeDir, 'dir');

    await expect(ensureContainedPrivateDir(root, symlinkedScribeDir)).rejects.toThrow(/symlink|contained|private/i);
  });

  it('refuses to authorize deletion of files outside managed raw/episodes segments or in findings/', async () => {
    const root = getScribeRootPath(tmpBase);
    const rawDir = getScribeRawDir(root, 'scribe-1');
    const findingsDir = getScribeFindingsDir(root);
    await ensureContainedPrivateDir(root, rawDir);
    await ensureContainedPrivateDir(root, findingsDir);

    const validSegment = path.join(rawDir, 'events-000001765000000000-000001.jsonl');
    fs.writeFileSync(validSegment, '{"kind":"event"}\n');
    await expect(assertSafeScribeDeletePath(root, validSegment, 'raw')).resolves.toBeUndefined();

    // Finding files are never eligible for FIFO deletion
    const findingFile = path.join(findingsDir, 'fnd_1.json');
    fs.writeFileSync(findingFile, '{}');
    await expect(assertSafeScribeDeletePath(root, findingFile, 'raw')).rejects.toThrow();
    await expect(assertSafeScribeDeletePath(root, findingFile, 'episodes')).rejects.toThrow();

    // User file outside scribe store
    const outsideFile = path.join(tmpBase, 'user-notes.txt');
    fs.writeFileSync(outsideFile, 'precious data');
    await expect(assertSafeScribeDeletePath(root, outsideFile, 'raw')).rejects.toThrow();

    // Arbitrary non-segment file inside raw/
    const strayFile = path.join(rawDir, 'notes.txt');
    fs.writeFileSync(strayFile, 'keep me');
    await expect(assertSafeScribeDeletePath(root, strayFile, 'raw')).rejects.toThrow();

    // Symlink inside raw/ pretending to be a segment pointing outside
    const linkSeg = path.join(rawDir, 'events-000001765000000001-000002.jsonl');
    fs.symlinkSync(outsideFile, linkSeg);
    await expect(assertSafeScribeDeletePath(root, linkSeg, 'raw')).rejects.toThrow();
  });
});
