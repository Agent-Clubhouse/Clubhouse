import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { win32 } from 'node:path';

const STAGES = ['input', 'acl_read', 'descriptor', 'hash', 'output'] as const;
type Stage = (typeof STAGES)[number] | 'unknown';
const REASONS = ['empty_input', 'bom_input', 'line_ending_input', 'input_mismatch', 'access_denied', 'not_found', 'invalid_argument', 'invalid_input', 'path_too_long', 'read_error', 'unavailable', 'unsupported_host', 'unknown'] as const;
export type WindowsSecuritySnapshotPhase = 'initial' | 'after_refusal';
type Reason = (typeof REASONS)[number];
const LOOKUPS = ['CommandNotFound', 'GetAcl_PathNotFound', 'other', 'unknown'] as const;
type Lookup = (typeof LOOKUPS)[number];
interface SnapshotFacts { commandResolves: boolean | null; targetExists: boolean | null; parentExists: boolean | null }
const unknownDetails = (): { lookup: Lookup; facts: SnapshotFacts } => ({ lookup: 'unknown', facts: { commandResolves: null, targetExists: null, parentExists: null } });
const parseFact = (value: string): boolean | null => value === 'true' ? true : value === 'false' ? false : null;
type Category = 'spawn_failed' | 'timeout' | 'parse_failed' | `exit_${number}`;
export interface WindowsSecuritySnapshotFailure { category: Category; stage: Stage; reason: Reason; lookup: Lookup; facts: SnapshotFacts }
const LOOKUP_MARKER = /^\[clubhouse-security-lookup:([A-Za-z_]+)\]\r?$/gm;
const FACTS_MARKER = /^\[clubhouse-security-facts:command=([a-z_]+),target=([a-z_]+),parent=([a-z_]+)\]\r?$/gm;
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
    const lookupMarkers = typeof stderr === 'string' && stderr.length <= 4096 ? [...stderr.matchAll(LOOKUP_MARKER)] : [];
    const factsMarkers = typeof stderr === 'string' && stderr.length <= 4096 ? [...stderr.matchAll(FACTS_MARKER)] : [];
    const lookup = lookupMarkers.length === 1 ? LOOKUPS.find(name => name === lookupMarkers[0][1]) ?? 'unknown' : 'unknown';
    const values = factsMarkers.length === 1 ? factsMarkers[0].slice(1) : [];
    const facts = values.length === 3 && values.every(value => ['true', 'false', 'unknown'].includes(value))
      ? { commandResolves: parseFact(values[0]), targetExists: parseFact(values[1]), parentExists: parseFact(values[2]) } : unknownDetails().facts;
    const stage = markers.length === 1 ? STAGES.find(name => name === markers[0][1]) ?? 'unknown' : 'unknown';
    if (code === 'ETIMEDOUT' || code === 'ERR_CHILD_PROCESS_TIMEOUT') return { category: 'timeout', stage, reason, lookup, facts };
    if (typeof code === 'string' && ['ENOENT', 'EACCES', 'EPERM', 'ENOEXEC', 'EINVAL'].includes(code)) return { category: 'spawn_failed', stage, reason, lookup, facts };
    // Include signed/unsigned Windows process exit statuses, never arbitrary error text.
    if (typeof code === 'number' && Number.isInteger(code) && code !== 0 && code >= -0x80000000 && code <= 0xffffffff) return { category: `exit_${code}`, stage, reason, lookup, facts };
    return { category: 'parse_failed', stage, reason, lookup, facts };
  } catch { return { category: 'parse_failed', stage: 'unknown', reason: 'unknown', ...unknownDetails() }; }
}

export function windowsSecuritySnapshotError(failure: WindowsSecuritySnapshotFailure, phase?: WindowsSecuritySnapshotPhase): Error {
  const snapshot = phase === 'initial' || phase === 'after_refusal' ? `, snapshot=${phase}` : '';
  const fact = (value: boolean | null) => value === null ? 'unknown' : String(value);
  return new Error(`Windows visible-security snapshot failed (category=${failure.category}, stage=${failure.stage}, reason=${failure.reason}${snapshot}, lookup=${failure.lookup}, command=${fact(failure.facts.commandResolves)}, target=${fact(failure.facts.targetExists)}, parent=${fact(failure.facts.parentExists)})`);
}

export function parseWindowsSecurityFingerprint(stdout: unknown, phase?: WindowsSecuritySnapshotPhase): string {
  if (typeof stdout !== 'string' || stdout.length > 128 || !/^[A-Za-z0-9+/]{43}=$/.test(stdout.trim())) throw windowsSecuritySnapshotError({ category: 'parse_failed', stage: 'output', reason: 'unknown', ...unknownDetails() }, phase);
  return stdout.trim();
}

/** Pin Windows PowerShell 5.1 (.NET Framework), never a PATH-selected pwsh host. */
export function windowsPowerShell51Host(systemRoot: unknown): string {
  if (typeof systemRoot !== 'string' || !win32.isAbsolute(systemRoot) || systemRoot.includes('\0')) throw new Error('Windows PowerShell 5.1 host unavailable');
  return win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/** Only the expected input digest enters the script; the target stays on stdin. */
export function windowsSecuritySnapshotCommand(target: string): string {
  const expectedInputDigest = createHash('sha256').update(target, 'utf8').digest('hex');
  return `
$ErrorActionPreference='Stop';$stage='input';$reason='unknown';$inputConfirmed=$false;
try {
  if($PSVersionTable.PSEdition -ne 'Desktop' -or $PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1){$reason='unsupported_host';throw 'snapshot host rejected'}
  [Console]::InputEncoding=[Text.Encoding]::UTF8;
  $p=[Console]::In.ReadToEnd();
  if($p.Length -eq 0){$reason='empty_input';throw 'snapshot input rejected'}
  if($p[0] -eq [char]0xFEFF){$reason='bom_input';throw 'snapshot input rejected'}
  if($p.EndsWith("\`r") -or $p.EndsWith("\`n")){$reason='line_ending_input';throw 'snapshot input rejected'}
  [byte[]]$inputBytes=[Text.Encoding]::UTF8.GetBytes($p);
  $inputDigest=[BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($inputBytes)).Replace('-','').ToLowerInvariant();
  if($inputDigest -ne '${expectedInputDigest}'){$reason='input_mismatch';throw 'snapshot input rejected'}
  $inputConfirmed=$true;
  $stage='acl_read';
  $entry=[System.IO.FileInfo]::new($p);
  $acl=$entry.GetAccessControl('Owner,Group,Access');
  $stage='descriptor';[byte[]]$bytes=$acl.GetSecurityDescriptorBinaryForm();
  $stage='hash';$fingerprint=[Convert]::ToBase64String([Security.Cryptography.SHA256]::Create().ComputeHash($bytes));
  $stage='output';[Console]::Out.WriteLine($fingerprint);
} catch {
  $failure=$_;
  $lookup='other';
  $id=($failure.FullyQualifiedErrorId -split ',',2)[0];
  switch($id) {
    'CommandNotFoundException' {$lookup='CommandNotFound'}
    'CouldNotAutoLoadModule' {$lookup='CommandNotFound'}
    'CouldNotAutoloadMatchingModule' {$lookup='CommandNotFound'}
    'GetAcl_PathNotFound' {$lookup='GetAcl_PathNotFound'}
    'GetAcl_PathNotFound_Exception' {$lookup='GetAcl_PathNotFound'}
  }
  $lookupException=$failure.Exception;
  for($i=0;$i -lt 4 -and $null -ne $lookupException;$i++) {
    if($lookupException -is [Management.Automation.CommandNotFoundException]){$lookup='CommandNotFound';break}
    $lookupException=$lookupException.InnerException;
  }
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
  # Probe only after the original failure: discovery can autoload a module.
  # File.Exists/Directory.Exists are direct boolean results, not ACL assertions.
  $commandFact='unknown';$targetFact='unknown';$parentFact='unknown';
  try {
    $resolved=Get-Command -Name 'Get-Acl' -CommandType Cmdlet -ErrorAction Stop;
    $commandFact=($null -ne $resolved).ToString().ToLowerInvariant();
  } catch {$commandFact='false'}
  if($inputConfirmed) {
    try {$targetFact=([IO.File]::Exists($p)).ToString().ToLowerInvariant()} catch {}
    try {$parentFact=([IO.Directory]::Exists([IO.Path]::GetDirectoryName($p))).ToString().ToLowerInvariant()} catch {}
  }
  [Console]::Error.WriteLine('[clubhouse-security-stage:'+$stage+']');
  [Console]::Error.WriteLine('[clubhouse-security-reason:'+$reason+']');
  [Console]::Error.WriteLine('[clubhouse-security-lookup:'+$lookup+']');
  [Console]::Error.WriteLine('[clubhouse-security-facts:command='+$commandFact+',target='+$targetFact+',parent='+$parentFact+']');
  exit 1;
}`;
}

/** Compare visible security without putting descriptor bytes, SIDs or paths in failures. */
export async function windowsSecurityFingerprint(target: string, phase: WindowsSecuritySnapshotPhase): Promise<string> {
  let host: string;
  try { host = windowsPowerShell51Host(process.env.SystemRoot ?? process.env.WINDIR ?? 'C:\\Windows'); }
  catch { throw windowsSecuritySnapshotError({ category: 'spawn_failed', stage: 'input', reason: 'unsupported_host', ...unknownDetails() }, phase); }
  const pending = promisify(execFile)(host, ['-NoProfile', '-NonInteractive', '-Command', windowsSecuritySnapshotCommand(target)]);
  pending.child.stdin?.end(target);
  const result = await pending.catch(error => { throw windowsSecuritySnapshotError(windowsSecuritySnapshotFailure(error), phase); });
  return parseWindowsSecurityFingerprint(result.stdout, phase);
}
