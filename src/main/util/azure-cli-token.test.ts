import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  _setAzureCliExecForTesting, azureCliExtraPaths, azureCliTokenArgs, fetchAzureCliAccessToken,
} from './azure-cli-token';

const cli = vi.hoisted(() => ({
  env: vi.fn(),
  find: vi.fn(),
  launch: vi.fn(),
  exec: vi.fn(),
}));
vi.mock('./shell', () => ({ getShellEnvironment: cli.env }));
vi.mock('../orchestrators/shared', () => ({ findBinaryInPath: cli.find }));
vi.mock('./process-launch', () => ({ resolveProcessLaunch: cli.launch }));
vi.mock('node:child_process', () => ({ execFile: cli.exec }));

const tenant = 'abcdef12-3456-7890-abcd-ef1234567890';
const args = ['account', 'get-access-token', '--scope', 'https://ai.azure.com/.default', '--output', 'json'];
const env = { PATH: 'login-shell-path', ProgramFiles: 'D:\\Apps' };

beforeEach(() => {
  cli.exec.mockImplementation((_file, _args, _opts, done) => done(null, '{}'));
  cli.env.mockReturnValue(env);
  cli.find.mockReturnValue('az.cmd');
  cli.launch.mockReturnValue({ binary: 'cmd.exe', args: ['/c', 'wrapped'], windowsVerbatimArguments: true });
});

afterEach(() => {
  _setAzureCliExecForTesting();
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

describe('Azure CLI credential boundary', () => {
  it('checks both Windows installations and the POSIX package locations in order', () => {
    const suffix = '\\Microsoft SDKs\\Azure\\CLI2\\wbin\\az.cmd';
    expect(azureCliExtraPaths('win32', { ...env, 'ProgramFiles(x86)': 'E:\\Legacy' }))
      .toEqual(['D:\\Apps' + suffix, 'E:\\Legacy' + suffix]);
    expect(azureCliExtraPaths('win32', {}))
      .toEqual(['C:\\Program Files' + suffix, 'C:\\Program Files (x86)' + suffix]);
    expect(azureCliExtraPaths('darwin')).toEqual(['/opt/homebrew/bin/az', '/usr/local/bin/az', '/usr/bin/az']);
  });

  it.each(['find', 'launch'] as const)('reports missing executables at %s without exposing paths or running az', async (stage) => {
    cli[stage].mockImplementation(() => { throw new Error('private path'); });
    expect(await fetchAzureCliAccessToken()).toStrictEqual({ ok: false, code: 'not_found' });
    expect(cli.exec).not.toHaveBeenCalled();
  });

  it('passes only the fixed scope and normalized tenant to the batch-aware launcher', async () => {
    cli.exec.mockImplementation((_file, _args, _opts, done) => done(null, '{"accessToken":"  first  "}'));
    expect(await fetchAzureCliAccessToken('  ' + tenant.toUpperCase())).toEqual({ ok: true, token: 'first' });
    expect(cli.find).toHaveBeenCalledWith(['az'], azureCliExtraPaths(process.platform, env));
    expect(cli.launch).toHaveBeenCalledWith('az.cmd', [...args, '--tenant', tenant], env, process.cwd(), { allowBatch: true });
    expect(cli.exec).toHaveBeenCalledWith('cmd.exe', ['/c', 'wrapped'], {
      encoding: 'utf8', shell: false, env, windowsVerbatimArguments: true,
      windowsHide: true, timeout: 14_000, maxBuffer: 256 * 1024,
    }, expect.any(Function));
  });

  it('rejects extra arguments before environment lookup or launch', async () => {
    expect(await fetchAzureCliAccessToken(tenant + ' & echo secret')).toEqual({ ok: false, code: 'exec_failed' });
    expect(cli.env).not.toHaveBeenCalled();
    expect(cli.exec).not.toHaveBeenCalled();
  });

  it('gets fresh credentials with a separate default argv on every request', async () => {
    const run = vi.fn().mockResolvedValueOnce('{"accessToken":"one","expiresOn":"2099"}')
      .mockResolvedValueOnce('{"accessToken":"two"}');
    _setAzureCliExecForTesting(run);
    azureCliTokenArgs()?.push('--debug');
    expect(await fetchAzureCliAccessToken()).toEqual({ ok: true, token: 'one' });
    expect(await fetchAzureCliAccessToken('  ')).toEqual({ ok: true, token: 'two' });
    expect(run).toHaveBeenCalledWith('az', args, expect.any(Object));
    expect(cli.find).not.toHaveBeenCalled();
    expect(cli.launch).not.toHaveBeenCalled();
  });

  it.each([
    [{ code: 'ENOENT' }, 'not_found'],
    [{ code: 'ETIMEDOUT' }, 'timeout'],
    [{ signal: 'SIGTERM' }, 'timeout'],
    [{ killed: true }, 'timeout'],
    [{ code: 'ENOENT', killed: true }, 'not_found'],
    [{ code: 1 }, 'exec_failed'],
  ] as const)('classifies %j without exposing process diagnostics', async (error, code) => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    cli.exec.mockImplementation((_file, _args, _opts, done) =>
      done({ ...error, message: 'secret', stderr: 'sensitive' }, '{"accessToken":"partial"}'));
    expect(await fetchAzureCliAccessToken()).toStrictEqual({ ok: false, code });
    expect(logged).not.toHaveBeenCalled();
  });

  it('applies the 16,384-character limit after trimming', async () => {
    const token = 'x'.repeat(16 * 1024);
    _setAzureCliExecForTesting(async () => JSON.stringify({ accessToken: ' ' + token + ' ' }));
    expect(await fetchAzureCliAccessToken()).toEqual({ ok: true, token });
    _setAzureCliExecForTesting(async () => JSON.stringify({ accessToken: token + 'x' }));
    expect(await fetchAzureCliAccessToken()).toStrictEqual({ ok: false, code: 'bad_output' });
  });

  it('rejects malformed JSON, missing credentials and control characters', async () => {
    for (const stdout of ['private text', 'null', '[]', '{}', '{"accessToken":123}', '{"accessToken":"   "}', '{"accessToken":"abc\\ndef"}']) {
      _setAzureCliExecForTesting(async () => stdout);
      expect(await fetchAzureCliAccessToken()).toStrictEqual({ ok: false, code: 'bad_output' });
    }
  });
});
