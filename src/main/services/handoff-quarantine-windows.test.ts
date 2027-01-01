import { execFile } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, expect, it, vi } from 'vitest';
import { createHandoffQuarantine } from './handoff-quarantine';
import { inspectWindowsQuarantineRoot, verifyWindowsQuarantineRoot } from './handoff-quarantine-windows';

const execution = vi.hoisted(() => ({ exec: vi.fn() }));
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  const { promisify } = await import('util');
  execution.exec = vi.fn(promisify(actual.execFile));
  return { ...actual, execFile: Object.assign(vi.fn(actual.execFile), { [promisify.custom]: execution.exec }) };
});
const exec = promisify(execFile);
afterEach(() => vi.unstubAllEnvs());

it('keeps hostile path characters in the environment, outside the fixed PowerShell script', async () => {
  execution.exec.mockResolvedValue({ stdout: '{"verified":true}\r\n' });
  vi.stubEnv('SystemRoot', 'D:\\CustomWin');
  const hostile = "C:\\Users\\person\\a';$(Write-Output injected);`echo`";
  await verifyWindowsQuarantineRoot(hostile, true);
  const [executable, args, options] = execution.exec.mock.calls[0];
  expect(executable).toBe('D:\\CustomWin\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  expect(args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-EncodedCommand']);
  const script = Buffer.from(args[3], 'base64').toString('utf16le');
  expect(script).not.toContain(hostile);
  expect(script).not.toMatch(/(?:Get|Set)-Acl|Get-Item|Write-Output/);
  expect(script).toContain('[System.IO.Directory]::GetAccessControl');
  expect(script).toContain('[System.IO.Directory]::SetAccessControl');
  expect(script).toContain('ReparsePoint');
  expect(script).toContain('AreAccessRulesProtected');
  expect(script).toContain("$rules.Count -ne 1");
  expect(script).toContain('ContainerInherit,ObjectInherit');
  expect(script).not.toContain('Write-Output injected');
  expect(options).toMatchObject({
    shell: false,
    windowsHide: true,
    timeout: 60_000,
    maxBuffer: 64 * 1024,
    env: { CLUBHOUSE_QUARANTINE_PATH: hostile, CLUBHOUSE_QUARANTINE_INITIALIZE: '1' },
  });
  await verifyWindowsQuarantineRoot('C:\\Users\\other', false);
  expect(execution.exec.mock.calls[1][1]).toEqual(args);
  expect(execution.exec.mock.calls[1][2].env.CLUBHOUSE_QUARANTINE_INITIALIZE).toBe('0');
});

it('falls back to C:\\Windows when SystemRoot is unset and rejects non-absolute SystemRoot without spawning PowerShell', async () => {
  const prev = process.env.SystemRoot;
  try {
    delete process.env.SystemRoot;
    execution.exec.mockResolvedValueOnce({ stdout: '{"verified":true}\r\n' });
    await verifyWindowsQuarantineRoot('C:\\Users\\me\\q', false);
    expect(execution.exec.mock.calls.at(-1)![0]).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');

    execution.exec.mockResolvedValueOnce({ stdout: '{"recoverable":true}\r\n' });
    expect(await inspectWindowsQuarantineRoot('C:\\Users\\me\\q')).toBe(true);
    expect(execution.exec.mock.calls.at(-1)![0]).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  } finally {
    if (prev !== undefined) process.env.SystemRoot = prev;
  }

  for (const unsafeRoot of ['', 'Windows', '..\\Windows', 'C:Windows']) {
    execution.exec.mockClear();
    vi.stubEnv('SystemRoot', unsafeRoot);
    await expect(verifyWindowsQuarantineRoot('C:\\Users\\me\\q', false)).rejects.toThrow('Unverified Windows quarantine root.');
    expect(await inspectWindowsQuarantineRoot('C:\\Users\\me\\q')).toBe(false);
    expect(execution.exec).not.toHaveBeenCalled();
  }
});

it.each(['', 'true', '{"verified":false}', '{"verified":true}\nextra'])('refuses unverified ACL output %j', async (stdout) => {
  execution.exec.mockResolvedValue({ stdout });
  await expect(verifyWindowsQuarantineRoot('C:\\Users\\me\\q', false)).rejects.toThrow();
});

it('refuses failed or timed out ACL checks', async () => {
  for (const error of [Object.assign(new Error('failure'), { code: 1 }), Object.assign(new Error('timeout'), { killed: true })]) {
    execution.exec.mockRejectedValueOnce(error);
    await expect(verifyWindowsQuarantineRoot('C:\\Users\\me\\q', false)).rejects.toThrow();
  }
});

it('honours the ACL subprocess budget and still fails closed on timeout', async () => {
  const timeout = Object.assign(new Error('timeout'), { code: 'ETIMEDOUT', killed: true });
  execution.exec.mockRejectedValueOnce(timeout);
  await expect(verifyWindowsQuarantineRoot('C:\\Users\\me\\q', true, 1234)).rejects.toBe(timeout);
  expect(execution.exec.mock.calls.at(-1)![2]).toMatchObject({ timeout: 1234 });
  execution.exec.mockRejectedValueOnce(timeout);
  expect(await inspectWindowsQuarantineRoot('C:\\Users\\me\\q', 1234)).toBe(false);
  expect(execution.exec.mock.calls.at(-1)![2]).toMatchObject({ timeout: 1234 });
});

it.skipIf(process.platform !== 'win32')('threads the root option into native verification and refuses a timed out root', async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-q-budget-'));
  const candidate = path.join(parent, 'q');
  execution.exec.mockRejectedValue(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT', killed: true }));
  try {
    await expect(createHandoffQuarantine(path.join(parent, 'x'.repeat(220)), {
      roots: [candidate], windows: true, verifyTimeoutMs: 1234,
    })).rejects.toMatchObject({ code: 'git_failed' });
    expect(execution.exec).toHaveBeenCalledTimes(1);
    expect(execution.exec.mock.calls[0][2]).toMatchObject({ timeout: 1234 });
    expect(fs.existsSync(candidate)).toBe(false);
  } finally { fs.rmSync(parent, { recursive: true, force: true }); }
});

it('inspects recoverability with a fixed script that checks owner, reparse points and emptiness, and never initializes', async () => {
  vi.stubEnv('SystemRoot', 'D:\\CustomWin');
  execution.exec.mockResolvedValueOnce({ stdout: '{"recoverable":true}\r\n' });
  expect(await inspectWindowsQuarantineRoot("C:\\Users\\me\\q';$(x)")).toBe(true);
  const [executable, args, options] = execution.exec.mock.calls.at(-1)!;
  expect(executable).toBe('D:\\CustomWin\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  expect(args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-EncodedCommand']);
  const script = Buffer.from(args[3], 'base64').toString('utf16le');
  expect(script).toContain('ReparsePoint');
  expect(script).toContain('GetOwner');
  expect(script).toContain('EnumerateFileSystemEntries');
  expect(script).not.toContain('SetAccessControl');
  expect(script).not.toContain("q';$(x)");
  expect(options).toMatchObject({
    shell: false,
    windowsHide: true,
    timeout: 60_000,
    maxBuffer: 64 * 1024,
    env: { CLUBHOUSE_QUARANTINE_PATH: "C:\\Users\\me\\q';$(x)" },
  });
});

it.each(['', '{"recoverable":false}', '{"recoverable":true}\nextra'])('treats unexpected inspection output %j as not recoverable', async (stdout) => {
  execution.exec.mockResolvedValueOnce({ stdout });
  expect(await inspectWindowsQuarantineRoot('C:\\Users\\me\\q')).toBe(false);
});

it('treats a failing inspection subprocess as not recoverable', async () => {
  execution.exec.mockRejectedValueOnce(Object.assign(new Error('failure'), { code: 1 }));
  expect(await inspectWindowsQuarantineRoot('C:\\Users\\me\\q')).toBe(false);
});

it.skipIf(process.platform !== 'win32')('inspects a real root: recoverable only when empty and ours', async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-q-inspect-'));
  const directory = path.join(parent, 'q'); fs.mkdirSync(directory);
  try {
    // An elevated process creates folders owned by Administrators, not its SID;
    // initializing sets the SID owner, which is what recovery requires.
    await verifyWindowsQuarantineRoot(directory, true);
    expect(await inspectWindowsQuarantineRoot(directory)).toBe(true);
    fs.writeFileSync(path.join(directory, 'file'), 'x');
    expect(await inspectWindowsQuarantineRoot(directory)).toBe(false);
    fs.rmSync(path.join(directory, 'file')); fs.rmSync(directory, { recursive: true });
    fs.mkdirSync(path.join(parent, 'target'));
    fs.symlinkSync(path.join(parent, 'target'), directory, 'junction');
    expect(await inspectWindowsQuarantineRoot(directory)).toBe(false);
  } finally { fs.rmSync(parent, { recursive: true, force: true }); }
}, 30_000); // real PowerShell ACL initialization, then three PowerShell inspections on Windows

it.skipIf(process.platform !== 'win32')('initializes and verifies a private SID/DACL and refuses inherited or broadened ACLs', async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-q-acl-'));
  const directory = path.join(parent, "q';$(Write-Output injected);`echo`");
  fs.mkdirSync(directory);
  try {
    await expect(verifyWindowsQuarantineRoot(directory, false)).rejects.toThrow();
    await verifyWindowsQuarantineRoot(directory, true);
    await verifyWindowsQuarantineRoot(directory, false);
    const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
    await exec(path.join(systemRoot, 'System32', 'icacls.exe'), [directory, '/grant', '*S-1-1-0:(OI)(CI)R']);
    await expect(verifyWindowsQuarantineRoot(directory, false)).rejects.toThrow();
  } finally { fs.rmSync(parent, { recursive: true, force: true }); }
}, 30_000); // four real PowerShell ACL verifications and an icacls grant on Windows

it.skipIf(process.platform !== 'win32')('accepts the normal LOCALAPPDATA ancestor chain', async () => {
  expect(process.env.LOCALAPPDATA).toBeDefined();
  const directory = fs.mkdtempSync(path.join(process.env.LOCALAPPDATA!, 'ch-q-acl-chain-'));
  try {
    await verifyWindowsQuarantineRoot(directory, true);
    await verifyWindowsQuarantineRoot(directory, false);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}, 30_000); // two real PowerShell ACL verifications under LOCALAPPDATA on Windows
