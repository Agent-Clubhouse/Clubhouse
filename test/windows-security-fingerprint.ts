import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const STAGES = ['input', 'acl_read', 'descriptor', 'hash', 'output'] as const;
type Stage = (typeof STAGES)[number] | 'unknown';
type Category = 'spawn_failed' | 'timeout' | 'parse_failed' | `exit_${number}`;
export interface WindowsSecuritySnapshotFailure { category: Category; stage: Stage }
const MARKER = /^\[clubhouse-security-stage:([a-z_]+)\]\r?$/gm;

/** Only fixed stage names and bounded native exit codes leave this boundary. */
export function windowsSecuritySnapshotFailure(error: unknown): WindowsSecuritySnapshotFailure {
  try {
    const value = error && typeof error === 'object' ? error as Record<string, unknown> : {};
    const code = value.code, stderr = value.stderr;
    const markers = typeof stderr === 'string' && stderr.length <= 4096 ? [...stderr.matchAll(MARKER)] : [];
    const stage = markers.length === 1 ? STAGES.find(name => name === markers[0][1]) ?? 'unknown' : 'unknown';
    if (code === 'ETIMEDOUT' || code === 'ERR_CHILD_PROCESS_TIMEOUT') return { category: 'timeout', stage };
    if (typeof code === 'string' && ['ENOENT', 'EACCES', 'EPERM', 'ENOEXEC', 'EINVAL'].includes(code)) return { category: 'spawn_failed', stage };
    // Include signed/unsigned Windows process exit statuses, never arbitrary error text.
    if (typeof code === 'number' && Number.isInteger(code) && code !== 0 && code >= -0x80000000 && code <= 0xffffffff) return { category: `exit_${code}`, stage };
    return { category: 'parse_failed', stage };
  } catch { return { category: 'parse_failed', stage: 'unknown' }; }
}

function failureError(failure: WindowsSecuritySnapshotFailure) {
  return new Error(`Windows visible-security snapshot failed (category=${failure.category}, stage=${failure.stage})`);
}

export function parseWindowsSecurityFingerprint(stdout: unknown): string {
  if (typeof stdout !== 'string' || stdout.length > 128 || !/^[A-Za-z0-9+/]{43}=$/.test(stdout.trim())) throw failureError({ category: 'parse_failed', stage: 'output' });
  return stdout.trim();
}

/** Compare visible security without putting descriptor bytes, SIDs or paths in failures. */
export async function windowsSecurityFingerprint(target: string): Promise<string> {
  const command = "$ErrorActionPreference='Stop';$stage='input';try{[Console]::InputEncoding=[Text.Encoding]::UTF8;$p=[Console]::In.ReadToEnd();$stage='acl_read';$acl=Get-Acl -LiteralPath $p;$stage='descriptor';[byte[]]$bytes=$acl.GetSecurityDescriptorBinaryForm();$stage='hash';$fingerprint=[Convert]::ToBase64String([Security.Cryptography.SHA256]::Create().ComputeHash($bytes));$stage='output';[Console]::Out.WriteLine($fingerprint)}catch{[Console]::Error.WriteLine('[clubhouse-security-stage:'+$stage+']');exit 1}";
  const pending = promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command]);
  pending.child.stdin!.end(target);
  const result = await pending.catch(error => { throw failureError(windowsSecuritySnapshotFailure(error)); });
  return parseWindowsSecurityFingerprint(result.stdout);
}
