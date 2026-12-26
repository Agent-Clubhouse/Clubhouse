import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type ExecFile = (
  file: string, args: string[], options: { timeout: number },
  callback: (error: Error | null, stdout: unknown) => void,
) => void;

const { app, access, execFile } = vi.hoisted(() => ({
  app: { isPackaged: true },
  access: vi.fn<(path: string) => Promise<void>>(),
  execFile: vi.fn<ExecFile>(),
}));
vi.mock('electron', () => ({ app }));
vi.mock('fs', () => ({ promises: { access } }));
vi.mock('child_process', () => ({ execFile }));

const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
const dpkgPaths = ['/var/lib/dpkg/info/clubhouse.list', '/var/lib/dpkg/info/Clubhouse.list'];

function rpmResult(stdout: unknown, error: Error | null = null): ExecFile {
  return (_file, _args, _options, done) => done(error, stdout);
}

async function loadDetector(platform: NodeJS.Platform = 'linux') {
  // The module owns the cached promise. Load it before changing the platform seen by Node.
  vi.resetModules();
  const { getInstallKind } = await import('./install-kind');
  Object.defineProperty(process, 'platform', { value: platform });
  return getInstallKind;
}

beforeEach(() => {
  vi.stubEnv('APPIMAGE', undefined);
  app.isPackaged = true;
  access.mockRejectedValue(new Error('no dpkg record'));
  execFile.mockImplementation(rpmResult('', new Error('rpm unavailable')));
});

afterEach(() => {
  Object.defineProperty(process, 'platform', platformDescriptor);
  vi.unstubAllEnvs();
});

describe('getInstallKind', () => {
  it.each([
    ['darwin', false, 'dev'],
    ['linux', false, 'dev'],
    ['darwin', true, 'mac_zip'],
    ['win32', true, 'squirrel'],
    ['freebsd', true, 'linux_other'],
    ['linux', true, 'appimage'],
  ] as const)('classifies %s with isPackaged=%s as %s without package probes', async (platform, packaged, kind) => {
    app.isPackaged = packaged;
    vi.stubEnv('APPIMAGE', '/opt/Clubhouse.AppImage');
    const getInstallKind = await loadDetector(platform);
    await expect(getInstallKind()).resolves.toBe(kind);
    expect(access).not.toHaveBeenCalled();
    expect(execFile).not.toHaveBeenCalled();
  });

  it('skips Linux package detection in unpackaged builds without APPIMAGE', async () => {
    app.isPackaged = false;
    const getInstallKind = await loadDetector();
    await expect(getInstallKind()).resolves.toBe('dev');
    expect(access).not.toHaveBeenCalled();
    expect(execFile).not.toHaveBeenCalled();
  });

  it.each([1, 2])('stops after dpkg probe %i succeeds, even with an empty APPIMAGE', async (attempt) => {
    vi.stubEnv('APPIMAGE', '');
    if (attempt === 2) access.mockRejectedValueOnce(new Error('missing lowercase package'));
    access.mockResolvedValueOnce(undefined);
    const getInstallKind = await loadDetector();
    await expect(getInstallKind()).resolves.toBe('deb');
    expect(access.mock.calls).toEqual(dpkgPaths.slice(0, attempt).map(path => [path]));
    expect(execFile).not.toHaveBeenCalled();
  });

  it.each([1, 2])('accepts a trimmed mixed-case package prefix on rpm probe %i', async (attempt) => {
    if (attempt === 2) execFile.mockImplementationOnce(rpmResult('other-1.0'));
    execFile.mockImplementationOnce(rpmResult(' \tClUbHoUsE-1.2.3.x86_64\n'));
    const getInstallKind = await loadDetector();
    await expect(getInstallKind()).resolves.toBe('rpm');
    expect(access.mock.calls).toEqual(dpkgPaths.map(path => [path]));
    expect(access.mock.invocationCallOrder[1]).toBeLessThan(execFile.mock.invocationCallOrder[0]);
    expect(execFile.mock.calls).toEqual(['clubhouse', 'Clubhouse'].slice(0, attempt).map(name => [
      'rpm', ['-q', name], { timeout: 3000 }, expect.any(Function),
    ]));
  });

  it.each([
    ['an error despite matching output', rpmResult('clubhouse-1', new Error('failed'))],
    ['non-string output', rpmResult(Buffer.from('clubhouse-1'))],
    ['a match away from the prefix', rpmResult('other-clubhouse')],
  ] as const)('rejects %s and tries both rpm names', async (_reason, result) => {
    execFile.mockImplementation(result);
    const getInstallKind = await loadDetector();
    await expect(getInstallKind()).resolves.toBe('linux_other');
    expect(execFile).toHaveBeenCalledTimes(2);
  });

  it('shares one in-flight probe and retains the same settled promise', async () => {
    access.mockResolvedValueOnce(undefined);
    const getInstallKind = await loadDetector();
    const first = getInstallKind();
    expect(getInstallKind()).toBe(first);
    await expect(first).resolves.toBe('deb');
    expect(getInstallKind()).toBe(first);
    expect(access).toHaveBeenCalledTimes(1);
    expect(execFile).not.toHaveBeenCalled();
  });

  it('caches the fallback when a probe throws before it can call back', async () => {
    execFile.mockImplementation(() => { throw new Error('unexpected launch failure'); });
    const getInstallKind = await loadDetector();
    const first = getInstallKind();
    await expect(first).resolves.toBe('linux_other');
    expect(getInstallKind()).toBe(first);
    expect(execFile).toHaveBeenCalledTimes(1);
  });
});
