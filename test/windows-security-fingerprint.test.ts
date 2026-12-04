import { expect, it } from 'vitest';
import { parseWindowsSecurityFingerprint, windowsSecuritySnapshotFailure } from './windows-security-fingerprint';

const PRIVATE = 'PRIVATE-SID-ACL-TOKEN-PATH';
it.each(['ENOENT', 'EACCES', 'EPERM', 'ENOEXEC', 'EINVAL'])('reports a bounded spawn failure for %s', code => {
  expect(windowsSecuritySnapshotFailure({ code, message: PRIVATE, path: PRIVATE, stdout: PRIVATE, stderr: PRIVATE })).toEqual({ category: 'spawn_failed', stage: 'unknown' });
});
it.each([1, 2, 255, -1073741819, 0xffffffff])('keeps only the native exit status %s', code => {
  const result = windowsSecuritySnapshotFailure({ code, message: PRIVATE, stdout: PRIVATE, stderr: `${PRIVATE}\n[clubhouse-security-stage:acl_read]\n` });
  expect(result).toEqual({ category: `exit_${code}`, stage: 'acl_read' });
  expect(JSON.stringify(result)).not.toContain(PRIVATE);
});
it.each(['input', 'acl_read', 'descriptor', 'hash', 'output'])('retains only the fixed PowerShell %s stage', stage => {
  expect(windowsSecuritySnapshotFailure({ code: 1, stderr: `[clubhouse-security-stage:${stage}]\r\n` })).toEqual({ category: 'exit_1', stage });
});
it.each(['ETIMEDOUT', 'ERR_CHILD_PROCESS_TIMEOUT'])('names the timeout category for %s without diagnostics', code => {
  expect(windowsSecuritySnapshotFailure({ code, message: PRIVATE })).toEqual({ category: 'timeout', stage: 'unknown' });
});
it.each([0, NaN, Infinity, 1.5, 0x100000000, -0x80000001, PRIVATE, undefined])('refuses an unrecognized or invalid exit code %s', code => {
  expect(windowsSecuritySnapshotFailure({ code, message: PRIVATE })).toEqual({ category: 'parse_failed', stage: 'unknown' });
});
it.each([
  `[clubhouse-security-stage:${PRIVATE}]\n`,
  `[clubhouse-security-stage:acl_read]\n[clubhouse-security-stage:hash]\n`,
  `[clubhouse-security-stage:acl_read_${PRIVATE}]\n`,
  `${PRIVATE.repeat(4096)}\n[clubhouse-security-stage:acl_read]\n`,
])('does not expose unknown, ambiguous or oversized stage diagnostics (%#)', stderr => {
  expect(windowsSecuritySnapshotFailure({ code: 1, stderr })).toEqual({ category: 'exit_1', stage: 'unknown' });
});
it('keeps an unreadable error object inside the closed failure boundary', () => {
  expect(windowsSecuritySnapshotFailure({ get code() { throw new Error(PRIVATE); } })).toEqual({ category: 'parse_failed', stage: 'unknown' });
});
it('accepts the same SHA-256 fingerprint format', () => {
  expect(parseWindowsSecurityFingerprint(` ${'A'.repeat(43)}=\r\n`)).toBe(`${'A'.repeat(43)}=`);
});
it.each([null, '', PRIVATE, ` ${PRIVATE} `, 'A'.repeat(43), `${'A'.repeat(43)}=${PRIVATE}`, ' '.repeat(129)])('reports malformed output without copying it (%#)', stdout => {
  expect(() => parseWindowsSecurityFingerprint(stdout)).toThrow('Windows visible-security snapshot failed (category=parse_failed, stage=output)');
  try { parseWindowsSecurityFingerprint(stdout); } catch (error) { expect(String(error)).not.toContain(PRIVATE); }
});
