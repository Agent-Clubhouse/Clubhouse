import { expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { parseWindowsSecurityFingerprint, windowsSecuritySnapshotFailure, windowsSecuritySnapshotCommand, windowsSecuritySnapshotError, windowsPowerShell51Host } from './windows-security-fingerprint';

const UNKNOWN_DETAILS = { lookup: 'unknown', facts: { commandResolves: null, targetExists: null, parentExists: null } };
const PRIVATE = 'PRIVATE-SID-ACL-TOKEN-PATH';
it.each(['ENOENT', 'EACCES', 'EPERM', 'ENOEXEC', 'EINVAL'])('reports a bounded spawn failure for %s', code => {
  expect(windowsSecuritySnapshotFailure({ code, message: PRIVATE, path: PRIVATE, stdout: PRIVATE, stderr: PRIVATE })).toEqual({ category: 'spawn_failed', stage: 'unknown', reason: 'unknown', ...UNKNOWN_DETAILS });
});
it.each([1, 2, 255, -1073741819, 0xffffffff])('keeps only the native exit status %s', code => {
  const result = windowsSecuritySnapshotFailure({ code, message: PRIVATE, stdout: PRIVATE, stderr: `${PRIVATE}\n[clubhouse-security-stage:acl_read]\n` });
  expect(result).toEqual({ category: `exit_${code}`, stage: 'acl_read', reason: 'unknown', ...UNKNOWN_DETAILS });
  expect(JSON.stringify(result)).not.toContain(PRIVATE);
});
it.each(['input', 'acl_read', 'descriptor', 'hash', 'output'])('retains only the fixed PowerShell %s stage', stage => {
  expect(windowsSecuritySnapshotFailure({ code: 1, stderr: `[clubhouse-security-stage:${stage}]\r\n` })).toEqual({ category: 'exit_1', stage, reason: 'unknown', ...UNKNOWN_DETAILS });
});
it.each(['ETIMEDOUT', 'ERR_CHILD_PROCESS_TIMEOUT'])('names the timeout category for %s without diagnostics', code => {
  expect(windowsSecuritySnapshotFailure({ code, message: PRIVATE })).toEqual({ category: 'timeout', stage: 'unknown', reason: 'unknown', ...UNKNOWN_DETAILS });
});
it.each([0, NaN, Infinity, 1.5, 0x100000000, -0x80000001, PRIVATE, undefined])('refuses an unrecognized or invalid exit code %s', code => {
  expect(windowsSecuritySnapshotFailure({ code, message: PRIVATE })).toEqual({ category: 'parse_failed', stage: 'unknown', reason: 'unknown', ...UNKNOWN_DETAILS });
});
it.each([
  `[clubhouse-security-stage:${PRIVATE}]\n`,
  `[clubhouse-security-stage:acl_read]\n[clubhouse-security-stage:hash]\n`,
  `[clubhouse-security-stage:acl_read_${PRIVATE}]\n`,
  `${PRIVATE.repeat(4096)}\n[clubhouse-security-stage:acl_read]\n`,
])('does not expose unknown, ambiguous or oversized stage diagnostics (%#)', stderr => {
  expect(windowsSecuritySnapshotFailure({ code: 1, stderr })).toEqual({ category: 'exit_1', stage: 'unknown', reason: 'unknown', ...UNKNOWN_DETAILS });
});
it('keeps an unreadable error object inside the closed failure boundary', () => {
  expect(windowsSecuritySnapshotFailure({ get code() { throw new Error(PRIVATE); } })).toEqual({ category: 'parse_failed', stage: 'unknown', reason: 'unknown', ...UNKNOWN_DETAILS });
});
it('accepts the same SHA-256 fingerprint format', () => {
  expect(parseWindowsSecurityFingerprint(` ${'A'.repeat(43)}=\r\n`)).toBe(`${'A'.repeat(43)}=`);
});
it.each([null, '', PRIVATE, ` ${PRIVATE} `, 'A'.repeat(43), `${'A'.repeat(43)}=${PRIVATE}`, ' '.repeat(129)])('reports malformed output without copying it (%#)', stdout => {
  expect(() => parseWindowsSecurityFingerprint(stdout)).toThrow('Windows visible-security snapshot failed (category=parse_failed, stage=output, reason=unknown, lookup=unknown, command=unknown, target=unknown, parent=unknown)');
  try { parseWindowsSecurityFingerprint(stdout); } catch (error) { expect(String(error)).not.toContain(PRIVATE); }
});

it.each(['empty_input', 'bom_input', 'line_ending_input', 'input_mismatch', 'access_denied', 'not_found', 'invalid_argument', 'invalid_input', 'path_too_long', 'read_error', 'unavailable', 'unsupported_host', 'unknown'])(
  'retains only the closed snapshot reason %s', reason => {
    const result = windowsSecuritySnapshotFailure({ code: 1, message: PRIVATE, stdout: PRIVATE,
      stderr: `${PRIVATE}\n[clubhouse-security-stage:acl_read]\n[clubhouse-security-reason:${reason}]\r\n` });
    expect(result).toEqual({ category: 'exit_1', stage: 'acl_read', reason, ...UNKNOWN_DETAILS });
    expect(JSON.stringify(result)).not.toContain(PRIVATE);
  },
);
it.each([
  `[clubhouse-security-reason:${PRIVATE}]\n`,
  '[clubhouse-security-reason:access_denied]\n[clubhouse-security-reason:not_found]\n',
  `${PRIVATE.repeat(4096)}\n[clubhouse-security-reason:access_denied]\n`,
])('refuses unknown, duplicate or oversized reason markers (%#)', stderr => {
  expect(windowsSecuritySnapshotFailure({ code: 1, stderr })).toEqual({ category: 'exit_1', stage: 'unknown', reason: 'unknown', ...UNKNOWN_DETAILS });
});
it.each(['C:\\fake path\\file.txt', "C:\\fake\\雪';throw 'PRIVATE'\\file.txt", '\\\\?\\C:\\fake\\file.txt'])(
  'keeps the literal target off the PowerShell command and verifies its exact stdin digest (%#)', target => {
    const command = windowsSecuritySnapshotCommand(target);
    expect(command).not.toContain(target);
    expect(command).toContain(createHash('sha256').update(target, 'utf8').digest('hex'));
    expect(command).toContain('[System.IO.FileInfo]::new($p)');
    expect(command).toContain("$entry.GetAccessControl('Owner,Group,Access')");
    expect(command).not.toContain('$acl=Get-Acl');
    expect(command).not.toContain('[System.IO.File]::GetAccessControl');
    expect(command).toContain("$PSVersionTable.PSEdition -ne 'Desktop'");
    expect(command).toContain('$PSVersionTable.PSVersion.Major -ne 5');
    expect(command).toContain('$PSVersionTable.PSVersion.Minor -ne 1');
    expect(command).not.toContain('Set-Acl');
    expect(command).not.toContain('-Audit');
  },
);

it.each(['initial', 'after_refusal'] as const)('names the closed %s snapshot phase without private error fields', phase => {
  const failure = windowsSecuritySnapshotFailure({ code: 1, message: PRIVATE, stdout: PRIVATE,
    stderr: '[clubhouse-security-stage:acl_read]\n[clubhouse-security-reason:not_found]\n' });
  const error = windowsSecuritySnapshotError(failure, phase);
  expect(error.message).toBe(`Windows visible-security snapshot failed (category=exit_1, stage=acl_read, reason=not_found, snapshot=${phase}, lookup=unknown, command=unknown, target=unknown, parent=unknown)`);
  expect(error.message).not.toContain(PRIVATE);
  expect(() => parseWindowsSecurityFingerprint(PRIVATE, phase)).toThrow(`snapshot=${phase}`);
});
it('does not expose an unknown snapshot phase', () => {
  const failure = windowsSecuritySnapshotFailure({ code: 1 });
  const error = windowsSecuritySnapshotError(failure, PRIVATE as never);
  expect(error.message).not.toContain(PRIVATE);
  expect(error.message).not.toContain('snapshot=');
});

it.each(['CommandNotFound', 'GetAcl_PathNotFound', 'other', 'unknown'])(
  'retains the closed lookup identity %s', lookup => {
    const failure = windowsSecuritySnapshotFailure({ code: 1, message: PRIVATE,
      stderr: `${PRIVATE}\n[clubhouse-security-lookup:${lookup}]\n[clubhouse-security-facts:command=true,target=false,parent=true]\n` });
    expect(failure.lookup).toBe(lookup);
    expect(failure.facts).toEqual({ commandResolves: true, targetExists: false, parentExists: true });
    const error = windowsSecuritySnapshotError(failure, 'initial');
    expect(error.message).toContain(`lookup=${lookup}, command=true, target=false, parent=true`);
    expect(error.message).not.toContain(PRIVATE);
  },
);
it.each([
  [`[clubhouse-security-lookup:${PRIVATE}]\n`, '[clubhouse-security-facts:command=true,target=false,parent=true]\n', 'unknown', { commandResolves: true, targetExists: false, parentExists: true }],
  ['[clubhouse-security-lookup:CommandNotFound]\n[clubhouse-security-lookup:GetAcl_PathNotFound]\n', '', 'unknown', UNKNOWN_DETAILS.facts],
  ['', `[clubhouse-security-facts:command=${PRIVATE},target=true,parent=true]\n`, 'unknown', UNKNOWN_DETAILS.facts],
  ['', '[clubhouse-security-facts:command=true,target=true,parent=true]\n[clubhouse-security-facts:command=false,target=false,parent=false]\n', 'unknown', UNKNOWN_DETAILS.facts],
  ['', `${PRIVATE.repeat(4096)}\n[clubhouse-security-facts:command=true,target=true,parent=true]\n`, 'unknown', UNKNOWN_DETAILS.facts],
])('bounds unknown, duplicate or oversized lookup facts (%#)', (lookupMarker, factsMarker, lookup, facts) => {
  const failure = windowsSecuritySnapshotFailure({ code: 1, stderr: `${lookupMarker}${factsMarker}` });
  expect(failure.lookup).toBe(lookup);
  expect(failure.facts).toEqual(facts);
  expect(JSON.stringify(failure)).not.toContain(PRIVATE);
});
it('keeps unperformed existence probes explicitly unknown', () => {
  const failure = windowsSecuritySnapshotFailure({ code: 1,
    stderr: '[clubhouse-security-facts:command=false,target=unknown,parent=unknown]\n' });
  expect(failure.facts).toEqual({ commandResolves: false, targetExists: null, parentExists: null });
  expect(windowsSecuritySnapshotError(failure).message).toContain('command=false, target=unknown, parent=unknown');
});

it.each(['C:\\Windows', 'D:\\WinRoot', 'C:\\Windows Host'])(
  'pins the Windows PowerShell 5.1 executable under the supplied system root (%#)', systemRoot => {
    expect(windowsPowerShell51Host(systemRoot)).toBe(`${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`);
  },
);
it.each([undefined, null, 1, '', 'relative', `C:\\${PRIVATE}\0`])('refuses an unavailable or invalid host root without exposing it (%#)', root => {
  expect(() => windowsPowerShell51Host(root)).toThrow(/^Windows PowerShell 5.1 host unavailable$/);
});
