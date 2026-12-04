import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';

const STAGES = ['input', 'acl_read', 'descriptor', 'hash', 'output'] as const;
type Stage = (typeof STAGES)[number] | 'unknown';
const REASONS = ['empty_input', 'bom_input', 'line_ending_input', 'input_mismatch', 'access_denied', 'not_found', 'invalid_argument', 'invalid_input', 'path_too_long', 'read_error', 'unavailable', 'unknown'] as const;
export type WindowsSecuritySnapshotPhase = 'initial' | 'after_refusal';
type Reason = (typeof REASONS)[number];
type Category = 'spawn_failed' | 'timeout' | 'parse_failed' | `exit_${number}`;
export interface WindowsSecuritySnapshotFailure { category: Category; stage: Stage; reason: Reason }
const REASON_MARKER = /^\[clubhouse-security-reason:([a-z_]+)\]\r?$/gm;
const MARKER = /^\[clubhouse-security-stage:([a-z_]+)\]\r?$/gm;

/** Only fixed stage names and bounded native exit codes leave this boundary. */
export function windowsSecuritySnapshotFailure(error: unknown): WindowsSecuritySnapshotFailure {
  try {
    const value = error && typeof error === 'object' ? error as Record<string, unknown> : {};
    const code = value.code, stderr = value.stderr;
    const markers = typeof stderr === 'string' && stderr.length <= 4096 ? [...stderr.matchAll(MARKER)] : [];
    const reasonMarkers = typeof stderr === 'string' && stderr.length <= 4096 ? [...stderr.matchAll(REASON_MARKER)] : [];
    const reason = reasonMarkers.length === 1 ? REASONS.find(name => name === reasonMarkers[0][1]) ?? 'unknown' : 'unknown';
    const stage = markers.length === 1 ? STAGES.find(name => name === markers[0][1]) ?? 'unknown' : 'unknown';
    if (code === 'ETIMEDOUT' || code === 'ERR_CHILD_PROCESS_TIMEOUT') return { category: 'timeout', stage, reason };
    if (typeof code === 'string' && ['ENOENT', 'EACCES', 'EPERM', 'ENOEXEC', 'EINVAL'].includes(code)) return { category: 'spawn_failed', stage, reason };
    // Include signed/unsigned Windows process exit statuses, never arbitrary error text.
    if (typeof code === 'number' && Number.isInteger(code) && code !== 0 && code >= -0x80000000 && code <= 0xffffffff) return { category: `exit_${code}`, stage, reason };
    return { category: 'parse_failed', stage, reason };
  } catch { return { category: 'parse_failed', stage: 'unknown', reason: 'unknown' }; }
}

export function windowsSecuritySnapshotError(failure: WindowsSecuritySnapshotFailure, phase?: WindowsSecuritySnapshotPhase): Error {
  const snapshot = phase === 'initial' || phase === 'after_refusal' ? `, snapshot=${phase}` : '';
  return new Error(`Windows visible-security snapshot failed (category=${failure.category}, stage=${failure.stage}, reason=${failure.reason}${snapshot})`);
}

export function parseWindowsSecurityFingerprint(stdout: unknown, phase?: WindowsSecuritySnapshotPhase): string {
  if (typeof stdout !== 'string' || stdout.length > 128 || !/^[A-Za-z0-9+/]{43}=$/.test(stdout.trim())) throw windowsSecuritySnapshotError({ category: 'parse_failed', stage: 'output', reason: 'unknown' }, phase);
  return stdout.trim();
}

/** Only the expected input digest enters the script; the target stays on stdin. */
export function windowsSecuritySnapshotCommand(target: string): string {
  const expectedInputDigest = createHash('sha256').update(target, 'utf8').digest('hex');
  return `
$ErrorActionPreference='Stop';$stage='input';$reason='unknown';
try {
  [Console]::InputEncoding=[Text.Encoding]::UTF8;
  $p=[Console]::In.ReadToEnd();
  if($p.Length -eq 0){$reason='empty_input';throw 'snapshot input rejected'}
  if($p[0] -eq [char]0xFEFF){$reason='bom_input';throw 'snapshot input rejected'}
  if($p.EndsWith("\`r") -or $p.EndsWith("\`n")){$reason='line_ending_input';throw 'snapshot input rejected'}
  [byte[]]$inputBytes=[Text.Encoding]::UTF8.GetBytes($p);
  $inputDigest=[BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($inputBytes)).Replace('-','').ToLowerInvariant();
  if($inputDigest -ne '${expectedInputDigest}'){$reason='input_mismatch';throw 'snapshot input rejected'}
  $stage='acl_read';$acl=Get-Acl -LiteralPath $p;
  $stage='descriptor';[byte[]]$bytes=$acl.GetSecurityDescriptorBinaryForm();
  $stage='hash';$fingerprint=[Convert]::ToBase64String([Security.Cryptography.SHA256]::Create().ComputeHash($bytes));
  $stage='output';[Console]::Out.WriteLine($fingerprint);
} catch {
  $failure=$_;
  if($reason -eq 'unknown') {
    $reason=switch($failure.CategoryInfo.Category.ToString()) {
      'PermissionDenied' {'access_denied'}
      'SecurityError' {'access_denied'}
      'ObjectNotFound' {'not_found'}
      'InvalidArgument' {'invalid_argument'}
      'InvalidData' {'invalid_input'}
      'ReadError' {'read_error'}
      'OpenError' {'read_error'}
      'ResourceUnavailable' {'unavailable'}
      'NotInstalled' {'unavailable'}
      default {'unknown'}
    };
    $exception=$failure.Exception;
    for($i=0;$i -lt 4 -and $null -ne $exception;$i++) {
      if($exception -is [IO.PathTooLongException]){$reason='path_too_long';break}
      if($exception -is [UnauthorizedAccessException]){$reason='access_denied';break}
      if($exception -is [IO.FileNotFoundException] -or $exception -is [IO.DirectoryNotFoundException]){$reason='not_found';break}
      $exception=$exception.InnerException;
    }
  }
  [Console]::Error.WriteLine('[clubhouse-security-stage:'+$stage+']');
  [Console]::Error.WriteLine('[clubhouse-security-reason:'+$reason+']');
  exit 1;
}`;
}

/** Compare visible security without putting descriptor bytes, SIDs or paths in failures. */
export async function windowsSecurityFingerprint(target: string, phase: WindowsSecuritySnapshotPhase): Promise<string> {
  const pending = promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', windowsSecuritySnapshotCommand(target)]);
  pending.child.stdin!.end(target);
  const result = await pending.catch(error => { throw windowsSecuritySnapshotError(windowsSecuritySnapshotFailure(error), phase); });
  return parseWindowsSecurityFingerprint(result.stdout, phase);
}
