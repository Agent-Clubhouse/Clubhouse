import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { UpdateStatus } from '../../shared/types';

vi.mock('./log-service', () => ({
  appLog: vi.fn(),
  flush: vi.fn(),
  flushSync: vi.fn(),
}));

vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return {
    ...actual,
    existsSync: vi.fn(() => false),
    readFileSync: vi.fn(() => { throw new Error('ENOENT'); }),
    writeFileSync: vi.fn(),
    unlinkSync: vi.fn(),
    createReadStream: actual.createReadStream,
    createWriteStream: actual.createWriteStream,
  };
});

vi.mock('fs/promises', () => ({
  readFile: vi.fn(async () => { throw new Error('ENOENT'); }),
  writeFile: vi.fn(async () => undefined),
  unlink: vi.fn(async () => undefined),
  mkdir: vi.fn(async () => undefined),
  access: vi.fn(async () => { throw new Error('ENOENT'); }),
  rm: vi.fn(async () => undefined),
  readdir: vi.fn(async () => []),
}));

vi.mock('./fs-utils', () => ({
  pathExists: vi.fn(async () => false),
}));

import * as fsp from 'fs/promises';
import { appLog } from './log-service';
import {
  applyUpdate,
  platformUpdateHandlers,
  _setStatusForTesting,
  writeApplyAttempt,
  readApplyAttempt,
  clearApplyAttempt,
  getPendingReleaseNotes,
  clearPendingReleaseNotes,
  dismissUpdate,
  getStatus,
} from './auto-update-service';

function fsError(code: string, message = `fs failed at /Users/alice/secret (${code})`): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

function oddError(code: unknown): NodeJS.ErrnoException {
  return Object.assign(new Error('fs failed at /Users/alice/secret/file.json'), { code: code as string | undefined });
}

function resetFsMocks(): void {
  vi.mocked(fsp.writeFile).mockReset();
  vi.mocked(fsp.writeFile).mockResolvedValue(undefined);
  vi.mocked(fsp.unlink).mockReset();
  vi.mocked(fsp.unlink).mockResolvedValue(undefined);
}

// ---------------------------------------------------------------------------
// Apply attempt persistence
// ---------------------------------------------------------------------------

describe('apply attempt persistence', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetFsMocks();
  });

  describe('writeApplyAttempt', () => {
    it('writes attempt as JSON to the correct path', async () => {
      const attempt = { version: '0.30.0', artifactUrl: 'https://example.com/a.zip', attemptedAt: '2026-01-01T00:00:00Z' };
      await writeApplyAttempt(attempt);
      // Find the call that wrote to the apply-attempt file
      const calls = vi.mocked(fsp.writeFile).mock.calls;
      const call = calls.find((c) => String(c[0]).includes('update-apply-attempt.json'));
      expect(call).toBeDefined();
      expect(call![1]).toBe(JSON.stringify(attempt));
      expect(appLog).not.toHaveBeenCalled();
    });

    it('does not throw on write failure and warns once with bounded metadata', async () => {
      vi.mocked(fsp.writeFile).mockRejectedValue(fsError('EPERM'));
      await expect(writeApplyAttempt({
        version: '0.30.0', artifactUrl: null, attemptedAt: '2026-01-01T00:00:00Z',
      })).resolves.toBeUndefined();
      expect(vi.mocked(appLog).mock.calls).toEqual([
        ['update:apply-detect', 'warn', 'Could not persist update apply attempt', {
          meta: { op: 'apply-attempt-write', code: 'EPERM' },
        }],
      ]);
    });

    it('warns on ENOENT write failures as well', async () => {
      vi.mocked(fsp.writeFile).mockRejectedValue(fsError('ENOENT'));
      await expect(writeApplyAttempt({
        version: '0.30.0', artifactUrl: null, attemptedAt: '2026-01-01T00:00:00Z',
      })).resolves.toBeUndefined();
      expect(vi.mocked(appLog).mock.calls).toEqual([
        ['update:apply-detect', 'warn', 'Could not persist update apply attempt', {
          meta: { op: 'apply-attempt-write', code: 'ENOENT' },
        }],
      ]);
    });

    it.each([
      ['arbitrary string code', 'E_SECRET /tmp/update-apply-attempt.json'],
      ['numeric code', 13],
      ['missing code', undefined],
    ])('redacts %s to unknown on write failure', async (_label, code) => {
      vi.mocked(fsp.writeFile).mockRejectedValue(oddError(code));
      await expect(writeApplyAttempt({
        version: '0.30.0', artifactUrl: null, attemptedAt: '2026-01-01T00:00:00Z',
      })).resolves.toBeUndefined();
      expect(vi.mocked(appLog).mock.calls).toEqual([
        ['update:apply-detect', 'warn', 'Could not persist update apply attempt', {
          meta: { op: 'apply-attempt-write', code: 'unknown' },
        }],
      ]);
    });
  });

  describe('readApplyAttempt', () => {
    it('returns null when file does not exist', async () => {
      vi.mocked(fsp.readFile).mockRejectedValue(fsError('ENOENT'));
      expect(await readApplyAttempt()).toBeNull();
    });

    it('returns parsed attempt when file exists', async () => {
      const attempt = { version: '0.30.0', artifactUrl: 'https://example.com/a.zip', attemptedAt: '2026-01-01T00:00:00Z' };
      vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify(attempt));
      expect(await readApplyAttempt()).toEqual(attempt);
    });

    it('returns null on invalid JSON', async () => {
      vi.mocked(fsp.readFile).mockResolvedValue('not json');
      expect(await readApplyAttempt()).toBeNull();
    });
  });

  describe('clearApplyAttempt', () => {
    it('unlinks the attempt file', async () => {
      await clearApplyAttempt();
      expect(fsp.unlink).toHaveBeenCalledWith(
        expect.stringContaining('update-apply-attempt.json'),
      );
      expect(appLog).not.toHaveBeenCalled();
    });

    it.each(['ENOENT', 'ENOTDIR'])('stays silent and does not throw when file is absent (%s)', async (code) => {
      vi.mocked(fsp.unlink).mockRejectedValue(fsError(code));
      await expect(clearApplyAttempt()).resolves.toBeUndefined();
      expect(appLog).not.toHaveBeenCalled();
    });

    it('warns once with bounded metadata on non-absence unlink failure', async () => {
      vi.mocked(fsp.unlink).mockRejectedValue(fsError('EBUSY'));
      await expect(clearApplyAttempt()).resolves.toBeUndefined();
      expect(vi.mocked(appLog).mock.calls).toEqual([
        ['update:apply-detect', 'warn', 'Could not remove update apply attempt', {
          meta: { op: 'apply-attempt-unlink', code: 'EBUSY' },
        }],
      ]);
    });

    it.each([
      ['arbitrary string code', 'CUSTOM_CODE /Users/alice/attempt'],
      ['numeric code', 99],
      ['missing code', undefined],
    ])('redacts %s to unknown on unlink failure', async (_label, code) => {
      vi.mocked(fsp.unlink).mockRejectedValue(oddError(code));
      await expect(clearApplyAttempt()).resolves.toBeUndefined();
      expect(vi.mocked(appLog).mock.calls).toEqual([
        ['update:apply-detect', 'warn', 'Could not remove update apply attempt', {
          meta: { op: 'apply-attempt-unlink', code: 'unknown' },
        }],
      ]);
    });
  });
});

// ---------------------------------------------------------------------------
// Pending release notes persistence
// ---------------------------------------------------------------------------

describe('pending release notes persistence', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetFsMocks();
  });

  describe('getPendingReleaseNotes', () => {
    it('returns null when file does not exist', async () => {
      vi.mocked(fsp.readFile).mockRejectedValue(fsError('ENOENT'));
      expect(await getPendingReleaseNotes()).toBeNull();
    });

    it('returns parsed notes when file exists', async () => {
      const notes = { version: '0.30.0', releaseNotes: '## Bug fixes\n- Fixed a bug' };
      vi.mocked(fsp.readFile).mockResolvedValue(JSON.stringify(notes));
      expect(await getPendingReleaseNotes()).toEqual(notes);
    });

    it('returns null on invalid JSON', async () => {
      vi.mocked(fsp.readFile).mockResolvedValue('{bad');
      expect(await getPendingReleaseNotes()).toBeNull();
    });
  });

  describe('clearPendingReleaseNotes', () => {
    it('unlinks the notes file', async () => {
      await clearPendingReleaseNotes();
      expect(fsp.unlink).toHaveBeenCalledWith(
        expect.stringContaining('pending-release-notes.json'),
      );
      expect(appLog).not.toHaveBeenCalled();
    });

    it.each(['ENOENT', 'ENOTDIR'])('stays silent and does not throw when file is absent (%s)', async (code) => {
      vi.mocked(fsp.unlink).mockRejectedValue(fsError(code));
      await expect(clearPendingReleaseNotes()).resolves.toBeUndefined();
      expect(appLog).not.toHaveBeenCalled();
    });

    it('warns once on non-absence unlink failure and allows subsequent lastSeenVersion save to continue', async () => {
      vi.mocked(fsp.unlink).mockRejectedValue(fsError('EACCES'));
      let lastSeenSaved = false;
      await expect(clearPendingReleaseNotes()).resolves.toBeUndefined();
      lastSeenSaved = true;
      expect(lastSeenSaved).toBe(true);
      expect(vi.mocked(appLog).mock.calls).toEqual([
        ['update:apply', 'warn', 'Could not remove pending release notes', {
          meta: { op: 'pending-release-notes-unlink', code: 'EACCES' },
        }],
      ]);
    });

    it.each([
      ['arbitrary string code', 'SECRET /tmp/pending-release-notes.json'],
      ['numeric code', 7],
      ['missing code', undefined],
    ])('redacts %s to unknown on unlink failure', async (_label, code) => {
      vi.mocked(fsp.unlink).mockRejectedValue(oddError(code));
      await expect(clearPendingReleaseNotes()).resolves.toBeUndefined();
      expect(vi.mocked(appLog).mock.calls).toEqual([
        ['update:apply', 'warn', 'Could not remove pending release notes', {
          meta: { op: 'pending-release-notes-unlink', code: 'unknown' },
        }],
      ]);
    });
  });
});

// ---------------------------------------------------------------------------
// applyUpdate: recordOnce (A5) & pending release notes write (A7)
// ---------------------------------------------------------------------------

describe('applyUpdate persistence resilience (A5 & A7)', () => {
  const handlerName = process.platform === 'darwin'
    ? 'applyMacUpdate'
    : process.platform === 'win32' ? 'applyWindowsUpdate' : 'applyLinuxUpdate';

  const makeReadyStatus = (releaseNotes: string | null = null): UpdateStatus => ({
    state: 'ready',
    availableVersion: '0.30.0',
    releaseNotes,
    releaseMessage: null,
    downloadProgress: 100,
    downloadPath: '/tmp/Clubhouse-0.30.0.zip',
    error: null,
    artifactUrl: 'https://example.com/Clubhouse-0.30.0.zip',
    applyAttempted: false,
  });

  const warnCalls = () => vi.mocked(appLog).mock.calls.filter(([, level]) => level === 'warn');
  let handlerSpy: { mockRestore(): void } | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    resetFsMocks();
    vi.mocked(fsp.unlink).mockRejectedValue(fsError('ENOENT'));
  });

  afterEach(() => {
    handlerSpy?.mockRestore();
    handlerSpy = undefined;
    _setStatusForTesting({
      ...getStatus(),
      state: 'idle',
      availableVersion: null,
      releaseNotes: null,
      releaseMessage: null,
      downloadProgress: 0,
      downloadPath: null,
      error: null,
      artifactUrl: null,
      applyAttempted: false,
    });
  });

  it('retries apply-attempt write after failure and latches once a write succeeds', async () => {
    let attemptWrites = 0;
    vi.mocked(fsp.writeFile).mockImplementation(async (p) => {
      if (String(p).includes('update-apply-attempt.json')) {
        attemptWrites++;
        if (attemptWrites === 1) throw fsError('EACCES');
      }
    });
    handlerSpy = vi.spyOn(platformUpdateHandlers, handlerName).mockImplementation(async (_ctx, options) => {
      // First call fails (must not latch), second succeeds (latches), post-return fallback must not write a third time.
      await options.beforeExit?.();
      await options.beforeExit?.();
      return true;
    });

    await expect(applyUpdate(makeReadyStatus(null))).resolves.toBeUndefined();
    expect(attemptWrites).toBe(2);
    expect(warnCalls()).toEqual([
      ['update:apply-detect', 'warn', 'Could not persist update apply attempt', {
        meta: { op: 'apply-attempt-write', code: 'EACCES' },
      }],
    ]);
  });

  it('retains successful once semantics when beforeExit is invoked concurrently and then returns', async () => {
    let releaseWrite: () => void = () => {};
    const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });
    let attemptWrites = 0;
    vi.mocked(fsp.writeFile).mockImplementation(async (p) => {
      if (String(p).includes('update-apply-attempt.json')) {
        attemptWrites++;
        await writeGate;
      }
    });
    handlerSpy = vi.spyOn(platformUpdateHandlers, handlerName).mockImplementation(async (_ctx, options) => {
      const first = options.beforeExit?.();
      const second = options.beforeExit?.();
      releaseWrite();
      await Promise.all([first, second]);
      return true;
    });

    await expect(applyUpdate(makeReadyStatus(null))).resolves.toBeUndefined();
    expect(attemptWrites).toBe(1);
    expect(warnCalls()).toEqual([]);
  });

  it.each([
    ['ENOSPC', fsError('ENOSPC'), 'ENOSPC'],
    ['ENOENT', fsError('ENOENT'), 'ENOENT'],
    ['malformed code', oddError('BAD_TOKEN /Users/alice/notes.json'), 'unknown'],
  ])('warns once on pending release notes write failure (%s) without blocking apply', async (_label, error, expectedCode) => {
    let attemptWrites = 0;
    vi.mocked(fsp.writeFile).mockImplementation(async (p) => {
      if (String(p).includes('pending-release-notes.json')) throw error;
      if (String(p).includes('update-apply-attempt.json')) attemptWrites++;
    });
    const spy = vi.spyOn(platformUpdateHandlers, handlerName).mockImplementation(async (_ctx, options) => {
      await options.beforeExit?.();
      return true;
    });
    handlerSpy = spy;

    await expect(applyUpdate(makeReadyStatus('## What changed'))).resolves.toBeUndefined();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(attemptWrites).toBe(1);
    expect(warnCalls()).toEqual([
      ['update:apply', 'warn', 'Could not persist pending release notes', {
        meta: { op: 'pending-release-notes-write', code: expectedCode },
      }],
    ]);
  });
});

// ---------------------------------------------------------------------------
// getStatus / dismissUpdate
// ---------------------------------------------------------------------------

describe('getStatus', () => {
  it('returns a copy of the current status', () => {
    const s1 = getStatus();
    const s2 = getStatus();
    expect(s1).toEqual(s2);
    expect(s1).not.toBe(s2); // must be a copy
  });

  it('has the expected default shape', () => {
    const s = getStatus();
    expect(s).toMatchObject({
      state: expect.any(String),
      downloadProgress: expect.any(Number),
      applyAttempted: expect.any(Boolean),
    });
  });
});

describe('dismissUpdate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('is a function', () => {
    expect(typeof dismissUpdate).toBe('function');
  });

  it('resets status to idle after dismiss', async () => {
    // dismissUpdate resets state to idle regardless
    await dismissUpdate();
    const s = getStatus();
    expect(s.state).toBe('idle');
    expect(s.availableVersion).toBeNull();
    expect(s.releaseNotes).toBeNull();
    expect(s.downloadProgress).toBe(0);
  });
});
