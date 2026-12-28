import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../../test/temp-dir';
import {
  ensureContainedPrivateDir,
  getScribeRootPath,
  isPathContainedIn,
  validateScribeId,
} from './scribe-paths';

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return { ...actual, mkdir: vi.fn(actual.mkdir) };
});

describe('scribe-paths containment and Windows safety (#4754)', () => {
  let tmpBase: string;

  beforeEach(() => {
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'scribe-paths-'));
  });

  afterEach(() => {
    removeTestTempDirSync(tmpBase);
  });

  it('keeps the folder beside the Dispatcher one, under the base folder', () => {
    expect(getScribeRootPath(tmpBase)).toBe(path.join(tmpBase, 'scribe'));
  });

  it('validates ids and rejects traversal, separators, and Windows reserved names', () => {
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
    const rawDir = path.join(root, 'raw', 'scribe-1');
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

  it('allows concurrent ensureContainedPrivateDir calls on a non-existent directory with matching identity', async () => {
    const root = getScribeRootPath(tmpBase);
    const notesDir = path.join(root, 'notes');

    const identities = await Promise.all([
      ensureContainedPrivateDir(root, notesDir),
      ensureContainedPrivateDir(root, notesDir),
      ensureContainedPrivateDir(root, notesDir),
      ensureContainedPrivateDir(root, notesDir),
    ]);

    for (const id of identities) {
      expect(id.ino).toBeGreaterThan(0n);
      expect(id).toEqual(identities[0]);
    }
    if (process.platform !== 'win32') {
      expect(fs.statSync(root).mode & 0o777).toBe(0o700);
      expect(fs.statSync(notesDir).mode & 0o777).toBe(0o700);
    }
  });

  it('rejects a regular file or symlink planted during an EEXIST mkdir race without altering symlink targets', async () => {
    const root = getScribeRootPath(tmpBase);
    const fileRaceDir = path.join(root, 'file-race');
    const mkdirMock = vi.mocked(fsp.mkdir);
    const origMkdir = fs.promises.mkdir.bind(fs.promises);

    mkdirMock.mockImplementation(async (target, options) => {
      if (target === fileRaceDir && !fs.existsSync(fileRaceDir)) {
        fs.writeFileSync(fileRaceDir, 'not-a-directory');
      }
      return origMkdir(target, options);
    });
    try {
      await expect(ensureContainedPrivateDir(root, fileRaceDir)).rejects.toThrow(/symlink|non-directory|private/i);
    } finally {
      mkdirMock.mockImplementation(origMkdir);
    }

    if (process.platform !== 'win32') {
      const outsideDir = path.join(tmpBase, 'outside-race-target');
      fs.mkdirSync(outsideDir, { mode: 0o755 });
      fs.chmodSync(outsideDir, 0o755);
      const linkRaceDir = path.join(root, 'link-race');

      mkdirMock.mockImplementation(async (target, options) => {
        if (target === linkRaceDir && !fs.existsSync(linkRaceDir)) {
          fs.symlinkSync(outsideDir, linkRaceDir, 'dir');
        }
        return origMkdir(target, options);
      });
      try {
        await expect(ensureContainedPrivateDir(root, linkRaceDir)).rejects.toThrow(/symlink|non-directory|private/i);
      } finally {
        mkdirMock.mockImplementation(origMkdir);
      }
      expect(fs.statSync(outsideDir).mode & 0o777).toBe(0o755);
    }
  });
});
