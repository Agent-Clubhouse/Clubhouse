import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as crypto from 'crypto';
import { EventEmitter, PassThrough, Readable, Writable } from 'stream';
import type { UpdateManifest, UpdateSettings } from '../../shared/types';

// ---------------------------------------------------------------------------
// Hoisted variables for use in vi.mock factories
// ---------------------------------------------------------------------------

const { httpsGetSpy, saveSettingsSpy, mockSettings } = vi.hoisted(() => ({
  httpsGetSpy: vi.fn(),
  saveSettingsSpy: vi.fn(),
  mockSettings: {
    autoUpdate: true,
    previewChannel: false,
    lastCheck: null as string | null,
    lastCheckError: null as string | null,
    dismissedVersion: null as string | null,
    lastSeenVersion: '0.25.0' as string | null,
  },
}));

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

vi.mock('./log-service', () => ({
  appLog: vi.fn(),
  flush: vi.fn(),
  flushSync: vi.fn(),
}));

vi.mock('./settings-store', () => ({
  createSettingsStore: () => ({
    get: () => ({ ...mockSettings }),
    save: saveSettingsSpy,
    update: async (fn: (current: UpdateSettings) => UpdateSettings) => {
      const next = fn({ ...mockSettings });
      await saveSettingsSpy(next);
      return next;
    },
  }),
}));

vi.mock('https', () => ({ get: httpsGetSpy }));
vi.mock('http', () => ({ get: vi.fn() }));

vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return {
    ...actual,
    existsSync: vi.fn(() => false),
    readFileSync: vi.fn(() => { throw new Error('ENOENT'); }),
    writeFileSync: vi.fn(),
    unlinkSync: vi.fn(),
    unlink: vi.fn((_p: string, cb: () => void) => cb()),
    createWriteStream: actual.createWriteStream,
    createReadStream: actual.createReadStream,
  };
});

vi.mock('fs/promises', () => ({
  mkdir: vi.fn(async () => {}),
  access: vi.fn(async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); }),
  writeFile: vi.fn(async () => {}),
  unlink: vi.fn(async () => {}),
  rm: vi.fn(async () => {}),
  readdir: vi.fn(async () => []),
}));

// ---------------------------------------------------------------------------
// Imports
// ---------------------------------------------------------------------------

import * as fs from 'fs';
import * as fsp from 'fs/promises';
import { BrowserWindow } from 'electron';
import { _setStatusForTesting, checkForUpdates, getStatus, meetsMinSystemVersion, needsNewerSystem } from './auto-update-service';
import { appLog } from './log-service';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeManifest(version: string, overrides?: Partial<UpdateManifest>): UpdateManifest {
  const key = `${process.platform}-${process.arch}`;
  return {
    version,
    releaseDate: '2026-01-01',
    releaseNotes: 'Test notes',
    releaseMessage: 'Test Message',
    artifacts: {
      [key]: {
        url: 'https://example.com/Clubhouse-1.0.0.zip',
        sha256: 'abc123',
        size: 1000,
      },
    },
    ...overrides,
  };
}

/**
 * Mock https.get to call the callback synchronously (so data/end listeners
 * get attached) then emit data + end on the next tick.
 */
function mockHttpsGet(statusCode: number, body: string) {
  httpsGetSpy.mockImplementation((_url: string, _opts: unknown, cb: (res: unknown) => void) => {
    const res = new EventEmitter() as EventEmitter & {
      statusCode: number;
      headers: Record<string, string>;
      resume: () => void;
      pipe: (dest: unknown) => unknown;
    };
    res.statusCode = statusCode;
    res.headers = {};
    res.resume = vi.fn();
    res.pipe = vi.fn((dest) => dest);

    // Call callback synchronously so fetchJSON attaches data/end listeners
    cb(res);

    // Emit data + end on next tick (listeners are already attached)
    process.nextTick(() => {
      res.emit('data', Buffer.from(body));
      res.emit('end');
    });

    const req = new EventEmitter();
    return req;
  });
}

function mockHttpsGetError(errorMessage: string) {
  httpsGetSpy.mockImplementation((_url: string, _opts: unknown, _cb: unknown) => {
    const req = new EventEmitter();
    process.nextTick(() => req.emit('error', new Error(errorMessage)));
    return req;
  });
}

// ---------------------------------------------------------------------------
// Tests — paths that DON'T involve downloading (resolve before download)
// ---------------------------------------------------------------------------

describe('checkForUpdates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSettings.autoUpdate = true;
    mockSettings.previewChannel = false;
    mockSettings.lastCheck = null;
    mockSettings.dismissedVersion = null;
    mockSettings.lastSeenVersion = '0.25.0';
  });

  it('ignores the chatCliDenylist field that manifests used to carry (#3515)', async () => {
    const chatCliDenylist = [{ provider: 'claude-code', versions: ['2.1.250'], reason: 'hangs' }];
    mockHttpsGet(200, JSON.stringify(makeManifest('0.0.0', { chatCliDenylist })));
    const result = await checkForUpdates(true);
    expect(result.state).toBe('idle');
    expect(appLog).not.toHaveBeenCalledWith('update:check', 'warn', expect.stringContaining('denylist'), expect.anything());
  });

  it('skips check when autoUpdate is false and not manual', async () => {
    mockSettings.autoUpdate = false;
    const result = await checkForUpdates(false);
    expect(httpsGetSpy).not.toHaveBeenCalled();
    expect(result.state).toBe('idle');
  });

  it('keeps the launch notice in broadcasts and the manual check reply', async () => {
    vi.stubEnv('CLUBHOUSE_DISABLE_AUTO_UPDATE', '1');
    vi.stubEnv('CLUBHOUSE_USER_DATA', '/tmp/test-profile');
    const send = vi.fn();
    const windows = vi.spyOn(BrowserWindow, 'getAllWindows').mockReturnValue([{ webContents: { send } } as unknown as BrowserWindow]);
    try {
      mockHttpsGet(200, JSON.stringify(makeManifest('0.0.0')));
      const result = await checkForUpdates(true);
      expect(httpsGetSpy).toHaveBeenCalled();
      expect(send).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ state: 'checking', autoUpdatesDisabledForLaunch: true }));
      expect(send).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ state: 'idle', autoUpdatesDisabledForLaunch: true }));
      expect(result).toMatchObject({ state: 'idle', autoUpdatesDisabledForLaunch: true });
    } finally {
      windows.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('proceeds with fetch when autoUpdate is false but check is manual', async () => {
    mockSettings.autoUpdate = false;
    // Use a version that's NOT newer so we don't enter download flow
    const manifest = makeManifest('0.0.0');
    mockHttpsGet(200, JSON.stringify(manifest));

    const result = await checkForUpdates(true);
    expect(httpsGetSpy).toHaveBeenCalled();
    expect(result.state).toBe('idle');
  });

  it('returns idle when current version is up to date', async () => {
    const manifest = makeManifest('0.0.0');
    mockHttpsGet(200, JSON.stringify(manifest));

    const result = await checkForUpdates(true);
    expect(result.state).toBe('idle');
  });

  describe('last check record (#3231)', () => {
    const lastSaved = () => saveSettingsSpy.mock.calls.at(-1)?.[0];

    it('saves the time and clears the error when up to date', async () => {
      mockSettings.lastCheckError = 'old failure';
      mockHttpsGet(200, JSON.stringify(makeManifest('0.0.0')));
      const before = Date.now();
      await checkForUpdates(true);
      expect(saveSettingsSpy).toHaveBeenCalledTimes(1);
      expect(Date.parse(lastSaved().lastCheck)).toBeGreaterThanOrEqual(before);
      expect(lastSaved().lastCheckError).toBeNull();
    });

    it('saves the time when the update is dismissed', async () => {
      mockSettings.dismissedVersion = '1.0.0';
      mockHttpsGet(200, JSON.stringify(makeManifest('1.0.0')));
      await checkForUpdates(false);
      expect(lastSaved().lastCheck).toEqual(expect.any(String));
      expect(lastSaved().lastCheckError).toBeNull();
    });

    it('saves the time when the manifest has no artifact for this platform', async () => {
      mockHttpsGet(200, JSON.stringify(makeManifest('99.0.0', { artifacts: {} })));
      await checkForUpdates(true);
      expect(lastSaved().lastCheck).toEqual(expect.any(String));
      expect(lastSaved().lastCheckError).toBeNull();
    });

    it('saves the time and the reason when the check fails', async () => {
      mockHttpsGet(404, '');
      const before = Date.now();
      const result = await checkForUpdates(true);
      expect(result.state).toBe('error');
      expect(Date.parse(lastSaved().lastCheck)).toBeGreaterThanOrEqual(before);
      expect(lastSaved().lastCheckError).toBe('HTTP 404');
    });

    it('keeps settings changed while the check was in flight', async () => {
      mockHttpsGet(200, JSON.stringify(makeManifest('0.0.0')));
      const pending = checkForUpdates(true);
      mockSettings.previewChannel = true;
      await pending;
      expect(lastSaved().previewChannel).toBe(true);
    });
  });

  it('skips dismissed version on non-manual check', async () => {
    const manifest = makeManifest('1.0.0');
    mockSettings.dismissedVersion = '1.0.0';
    mockHttpsGet(200, JSON.stringify(manifest));

    const result = await checkForUpdates(false);
    expect(result.state).toBe('idle');
  });

  it('returns idle when no artifact for current platform', async () => {
    const manifest = makeManifest('1.0.0', {
      artifacts: { 'fake-platform-fake-arch': { url: 'x', sha256: 'y' } },
    });
    mockHttpsGet(200, JSON.stringify(manifest));

    const result = await checkForUpdates(true);
    expect(result.state).toBe('idle');
  });

  describe('minSystemVersion (#2924)', () => {
    const key = `${process.platform}-${process.arch}`;
    const withMin = (min?: string) => makeManifest('99.0.0', {
      artifacts: { [key]: { url: 'https://example.com/Clubhouse-99.0.0.zip', sha256: 'abc123', size: 1000, ...(min !== undefined && { minSystemVersion: min }) } },
    });
    const original = process.getSystemVersion;
    afterEach(() => { process.getSystemVersion = original; });

    it('skips an update the OS is too old for, and says why', async () => {
      process.getSystemVersion = () => '12.7.4';
      mockHttpsGet(200, JSON.stringify(withMin('13.0')));
      const result = await checkForUpdates(true);
      expect(result.state).toBe('idle');
      expect(result.availableVersion).toBeNull();
      expect(appLog).toHaveBeenCalledWith('update:check', 'warn', expect.stringContaining('needs a newer OS'), expect.objectContaining({
        meta: expect.objectContaining({ systemVersion: '12.7.4', minSystemVersion: '13.0' }),
      }));
    });

    it('needs a newer OS only when a minimum is set and the OS is known to be below it', () => {
      const artifact = { url: 'u', sha256: 's' };
      expect(needsNewerSystem({ ...artifact, minSystemVersion: '13.0' }, '12.7.4')).toBe(true);
      expect(needsNewerSystem({ ...artifact, minSystemVersion: '13.0' }, '13.0')).toBe(false);
      expect(needsNewerSystem({ ...artifact, minSystemVersion: '13.0' }, '14.2.1')).toBe(false);
      expect(needsNewerSystem(artifact, '12.0')).toBe(false);
      expect(needsNewerSystem({ ...artifact, minSystemVersion: '13.0' }, null)).toBe(false);
    });

    it('compares dotted versions part by part', () => {
      expect(meetsMinSystemVersion('13', '13.0.0')).toBe(true);
      expect(meetsMinSystemVersion('13.0.1', '13.1')).toBe(false);
      expect(meetsMinSystemVersion('10.0.19045', '10.0.17763')).toBe(true);
      expect(meetsMinSystemVersion('12.7.4', '13.0')).toBe(false);
      expect(meetsMinSystemVersion('26.1', '13.0')).toBe(true);
      expect(meetsMinSystemVersion('13.0', 'not a version')).toBe(true);
      expect(meetsMinSystemVersion('', '13.0')).toBe(true);
    });
  });

  describe('an update already downloaded (#3104)', () => {
    const ready = { state: 'ready' as const, availableVersion: '0.99.0', releaseNotes: null, releaseMessage: null, downloadProgress: 100, downloadPath: '/tmp/Clubhouse-0.99.0.zip', error: null, artifactUrl: 'https://example.com/Clubhouse-0.99.0.zip' };
    afterEach(() => _setStatusForTesting({ ...ready, state: 'idle', availableVersion: null, downloadPath: null, artifactUrl: null, downloadProgress: 0 } as never));

    it('stays ready when a later check fails', async () => {
      _setStatusForTesting(ready as never);
      mockHttpsGet(500, 'Internal Server Error');
      const result = await checkForUpdates(false, 'periodic');
      expect(result).toMatchObject({ state: 'ready', availableVersion: '0.99.0', artifactUrl: ready.artifactUrl, error: null });
    });

    // Windows hands the download to Squirrel, so there is no download of ours to fail.
    it.skipIf(process.platform === 'win32')('stays ready when a newer version fails to download', async () => {
      _setStatusForTesting(ready as never);
      let call = 0;
      httpsGetSpy.mockImplementation((_url: string, _opts: unknown, cb: (res: unknown) => void) => {
        call++;
        const res = Object.assign(new EventEmitter(), { statusCode: call <= 1 ? 200 : 500, headers: {}, resume: vi.fn(), pipe: vi.fn((d) => d) });
        cb(res);
        if (call <= 1) process.nextTick(() => { res.emit('data', Buffer.from(JSON.stringify(makeManifest('99.1.0')))); res.emit('end'); });
        else process.nextTick(() => res.emit('end'));
        return Object.assign(new EventEmitter(), { on: vi.fn().mockReturnThis(), destroy: vi.fn(), setTimeout: vi.fn() });
      });
      const result = await checkForUpdates(false, 'periodic');
      expect(result).toMatchObject({ state: 'ready', availableVersion: '0.99.0', artifactUrl: ready.artifactUrl });
    });

    it('doesn\'t show checking for a background check while ready', async () => {
      _setStatusForTesting(ready as never);
      mockHttpsGet(500, 'Internal Server Error');
      const pending = checkForUpdates(false, 'periodic');
      expect(getStatus().state).toBe('ready');
      await pending;
      // A manual check still shows that it's checking.
      _setStatusForTesting(ready as never);
      const manual = checkForUpdates(true);
      expect(getStatus().state).toBe('checking');
      await manual;
    });

    it('stays ready when the newest manifest has no artifact for this platform', async () => {
      _setStatusForTesting(ready as never);
      mockHttpsGet(200, JSON.stringify(makeManifest('99.1.0', { artifacts: { 'fake-platform-fake-arch': { url: 'x', sha256: 'y' } } })));
      const result = await checkForUpdates(false, 'periodic');
      expect(result).toMatchObject({ state: 'ready', availableVersion: '0.99.0' });
    });
  });

  it('sets error state on non-retryable HTTP error', async () => {
    mockHttpsGet(500, 'Internal Server Error');
    const result = await checkForUpdates(true);
    expect(result.state).toBe('error');
    expect(result.error).toContain('HTTP 500');
  });

  it('sets error state on invalid JSON response', async () => {
    mockHttpsGet(200, 'not valid json');
    const result = await checkForUpdates(true);
    expect(result.state).toBe('error');
  });

  it('fetches both manifests when preview channel is enabled', async () => {
    mockSettings.previewChannel = true;
    // Both manifests report an old version → idle, no download
    const manifest = makeManifest('0.0.0');
    mockHttpsGet(200, JSON.stringify(manifest));

    const result = await checkForUpdates(true);
    // At least 2 calls: stable + preview
    expect(httpsGetSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(result.state).toBe('idle');
  });
});

// ---------------------------------------------------------------------------
// Tests with fake timers for retry delays
// ---------------------------------------------------------------------------

describe('checkForUpdates (retry paths)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    mockSettings.autoUpdate = true;
    mockSettings.previewChannel = false;
    mockSettings.lastCheck = null;
    mockSettings.dismissedVersion = null;
    mockSettings.lastSeenVersion = '0.25.0';
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('sets error state on transient network failure after retries', async () => {
    mockHttpsGetError('connect ECONNREFUSED 127.0.0.1:443');

    const promise = checkForUpdates(true);
    // 3 retries: 5s, 10s, 20s
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(20_000);

    const result = await promise;
    expect(result.state).toBe('error');
    expect(result.error).toContain('ECONNREFUSED');
  });

  it('handles request timeout with retries', async () => {
    httpsGetSpy.mockImplementation((_url: string, _opts: unknown, _cb: unknown) => {
      const req = new EventEmitter();
      process.nextTick(() => req.emit('timeout'));
      req.destroy = vi.fn(() => {
        process.nextTick(() => req.emit('error', new Error('Request timed out')));
        return req as ReturnType<typeof req.destroy>;
      });
      return req;
    });

    const promise = checkForUpdates(true);
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(20_000);

    const result = await promise;
    expect(result.state).toBe('error');
    expect(result.error).toContain('timed out');
  });
});

// ---------------------------------------------------------------------------
// Download precheck (A1) and retry cleanup (A2) warnings
// ---------------------------------------------------------------------------

describe('downloadUpdate installer precheck and retry cleanup (A1 & A2)', () => {
  const payload = Buffer.from('verified-clubhouse-installer-bytes');
  const goodSha = crypto.createHash('sha256').update(payload).digest('hex');
  const darwinKey = `darwin-${process.arch}`;

  function fsError(code: string, message = `fs failed at /tmp/Clubhouse-99.0.0.zip (${code})`): NodeJS.ErrnoException {
    return Object.assign(new Error(message), { code });
  }

  function oddError(code: unknown): NodeJS.ErrnoException {
    return Object.assign(new Error('fs failed at /Users/alice/secret/Clubhouse-99.0.0.zip'), { code: code as string | undefined });
  }

  function downloadManifest(version = '99.0.0', size = payload.length, sha256 = goodSha): UpdateManifest {
    return makeManifest(version, {
      artifacts: {
        [darwinKey]: {
          url: `https://example.com/Clubhouse-${version}.zip`,
          sha256,
          size,
        },
      },
    });
  }

  const downloadWarnCalls = () => vi.mocked(appLog).mock.calls.filter(
    ([ns, level]) => ns === 'update:download' && level === 'warn',
  );

  let platformSpy: { mockRestore(): void } | undefined;
  let writeStreamSpy: { mockRestore(): void } | undefined;
  let readStreamSpy: { mockRestore(): void } | undefined;
  let writtenBytes = Buffer.alloc(0);

  function stubStreams(initialReadBytes?: Buffer): void {
    writtenBytes = Buffer.alloc(0);
    let readCall = 0;
    writeStreamSpy = vi.spyOn(fs, 'createWriteStream').mockImplementation((() => {
      const chunks: Buffer[] = [];
      return Object.assign(
        new Writable({
          write(chunk, _enc, done) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            done();
          },
          final(done) {
            writtenBytes = Buffer.concat(chunks);
            done();
          },
        }),
        { close: vi.fn() },
      );
    }) as unknown as typeof fs.createWriteStream);
    readStreamSpy = vi.spyOn(fs, 'createReadStream').mockImplementation((() => {
      readCall++;
      const bytes = readCall === 1 && initialReadBytes !== undefined ? initialReadBytes : writtenBytes;
      return Readable.from([bytes]);
    }) as unknown as typeof fs.createReadStream);
  }

  function mockManifestAndDownload(
    manifest: UpdateManifest,
    downloadSteps: Array<{ kind: 'body'; body: Buffer } | { kind: 'error'; message: string }>,
  ): void {
    let call = 0;
    httpsGetSpy.mockImplementation((_url: string, _opts: unknown, cb: (res: unknown) => void) => {
      call++;
      const req = Object.assign(new EventEmitter(), { destroy: vi.fn(), setTimeout: vi.fn() });
      if (call === 1) {
        const res = Object.assign(new EventEmitter(), {
          statusCode: 200,
          headers: {},
          resume: vi.fn(),
          pipe: vi.fn((dest: unknown) => dest),
        });
        cb(res);
        process.nextTick(() => {
          res.emit('data', Buffer.from(JSON.stringify(manifest)));
          res.emit('end');
        });
        return req;
      }
      const step = downloadSteps[Math.min(call - 2, downloadSteps.length - 1)];
      if (step.kind === 'error') {
        process.nextTick(() => req.emit('error', new Error(step.message)));
        return req;
      }
      const stream = new PassThrough();
      const res = Object.assign(stream, {
        statusCode: 200,
        headers: { 'content-length': String(step.body.length) },
        complete: true,
      });
      cb(res);
      process.nextTick(() => {
        stream.end(step.body);
      });
      return req;
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockSettings.autoUpdate = true;
    mockSettings.previewChannel = false;
    mockSettings.lastCheck = null;
    mockSettings.dismissedVersion = null;
    mockSettings.lastSeenVersion = '0.25.0';
    platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    vi.mocked(fsp.access).mockReset();
    vi.mocked(fsp.access).mockRejectedValue(fsError('ENOENT'));
    vi.mocked(fsp.unlink).mockReset();
    vi.mocked(fsp.unlink).mockResolvedValue(undefined);
    vi.mocked(fsp.writeFile).mockReset();
    vi.mocked(fsp.writeFile).mockResolvedValue(undefined);
    vi.mocked(fsp.mkdir).mockReset();
    vi.mocked(fsp.mkdir).mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    writeStreamSpy?.mockRestore();
    writeStreamSpy = undefined;
    readStreamSpy?.mockRestore();
    readStreamSpy = undefined;
    platformSpy?.mockRestore();
    platformSpy = undefined;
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

  it('stays silent on A1 ENOENT access and completes download through size and SHA gates', async () => {
    stubStreams();
    mockManifestAndDownload(downloadManifest('99.1.0'), [{ kind: 'body', body: payload }]);

    const result = await checkForUpdates(true);
    expect(result.state).toBe('ready');
    expect(result.availableVersion).toBe('99.1.0');
    expect(downloadWarnCalls()).toEqual([]);
  });

  it.each([
    ['EACCES', fsError('EACCES'), 'EACCES'],
    ['ENOTDIR', fsError('ENOTDIR'), 'ENOTDIR'],
    ['malformed code', oddError('E_CUSTOM /Users/alice/Clubhouse.zip'), 'unknown'],
  ])('warns once on A1 non-ENOENT access (%s) and continues download with size and SHA gates', async (_label, error, expectedCode) => {
    vi.mocked(fsp.access).mockRejectedValueOnce(error);
    stubStreams();
    mockManifestAndDownload(downloadManifest('99.2.0'), [{ kind: 'body', body: payload }]);

    const result = await checkForUpdates(true);
    expect(result.state).toBe('ready');
    expect(downloadWarnCalls()).toEqual([
      ['update:download', 'warn', 'Could not prepare update installer path', {
        meta: { op: 'cached-installer-access', code: expectedCode },
      }],
    ]);
  });

  it('still enforces the size gate after an A1 access warning', async () => {
    vi.mocked(fsp.access).mockRejectedValueOnce(fsError('EPERM'));
    stubStreams();
    mockManifestAndDownload(downloadManifest('99.3.0', payload.length, goodSha), [
      { kind: 'body', body: payload.subarray(0, 4) },
    ]);

    const result = await checkForUpdates(true);
    expect(result.state).toBe('error');
    expect(result.error).toContain('Partial download');
    expect(downloadWarnCalls()).toEqual([
      ['update:download', 'warn', 'Could not prepare update installer path', {
        meta: { op: 'cached-installer-access', code: 'EPERM' },
      }],
    ]);
  });

  it('stays silent when A1 stale installer unlink after SHA mismatch hits ENOENT', async () => {
    vi.mocked(fsp.access).mockResolvedValueOnce(undefined);
    vi.mocked(fsp.unlink).mockRejectedValueOnce(fsError('ENOENT'));
    stubStreams(Buffer.from('stale-cached-installer'));
    mockManifestAndDownload(downloadManifest('99.4.0'), [{ kind: 'body', body: payload }]);

    const result = await checkForUpdates(true);
    expect(result.state).toBe('ready');
    expect(downloadWarnCalls()).toEqual([]);
  });

  it.each([
    ['EBUSY', fsError('EBUSY'), 'EBUSY'],
    ['malformed code', oddError('LEAK /tmp/Clubhouse-99.5.0.zip'), 'unknown'],
  ])('warns once on A1 stale installer unlink failure (%s) after SHA mismatch and still enforces SHA gate', async (_label, error, expectedCode) => {
    vi.mocked(fsp.access).mockResolvedValueOnce(undefined);
    vi.mocked(fsp.unlink).mockRejectedValueOnce(error);
    stubStreams(Buffer.from('stale-cached-installer'));
    const badDownload = Buffer.alloc(payload.length, 0x78);
    mockManifestAndDownload(downloadManifest('99.5.0', payload.length, goodSha), [
      { kind: 'body', body: badDownload },
    ]);

    const result = await checkForUpdates(true);
    expect(result.state).toBe('error');
    expect(result.error).toContain('SHA-256');
    expect(downloadWarnCalls()).toEqual([
      ['update:download', 'warn', 'Could not prepare update installer path', {
        meta: { op: 'stale-installer-unlink', code: expectedCode },
      }],
    ]);
  });

  it.each([
    ['EACCES', fsError('EACCES'), 'EACCES'],
    ['malformed code', oddError('RETRY_SECRET /Users/alice/tmp'), 'unknown'],
  ])('keeps A2 ENOENT silent, warns once on non-ENOENT (%s), and continues retry to ready', async (_label, error, expectedCode) => {
    vi.useFakeTimers();
    vi.mocked(fsp.unlink)
      .mockRejectedValueOnce(fsError('ENOENT'))
      .mockRejectedValueOnce(error);
    stubStreams();
    mockManifestAndDownload(downloadManifest('99.6.0'), [
      { kind: 'error', message: 'read ECONNRESET' },
      { kind: 'body', body: payload },
    ]);

    const pending = checkForUpdates(true);
    await vi.advanceTimersByTimeAsync(5_000);
    const result = await pending;

    expect(result.state).toBe('ready');
    expect(result.availableVersion).toBe('99.6.0');
    expect(downloadWarnCalls()).toEqual([
      ['update:download', 'warn', 'Could not prepare update installer path', {
        meta: { op: 'retry-installer-unlink', code: expectedCode },
      }],
    ]);
  });
});
