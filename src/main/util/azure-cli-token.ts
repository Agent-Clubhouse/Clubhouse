/**
 * Reads an Entra access token for Azure Cognitive Services / Foundry from the
 * person's existing Azure CLI sign-in (`az account get-access-token --resource
 * https://cognitiveservices.azure.com --output json`) with no shell.
 *
 * Security:
 * - Never invokes a shell (`execFile` with `shell: false`).
 * - Never logs, throws or returns stdout, stderr, error messages, or token text.
 * - Never reads or stores API keys.
 * - Callers wrap the token immediately in `AzureVoiceCredential.entraToken`
 *   and keep it strictly in main memory.
 */
import { execFile } from 'node:child_process';
import { AZURE_VOICE_LIVE_TOKEN_RESOURCE } from '../../shared/voice';

const AZ_TIMEOUT_MS = 14_000;
const AZ_MAX_BUFFER_BYTES = 256 * 1024;

export type AzureCliTokenErrorCode = 'not_found' | 'timeout' | 'exec_failed' | 'bad_output';

export type AzureCliTokenResult =
  | { ok: true; token: string }
  | { ok: false; code: AzureCliTokenErrorCode };

export type AzureCliExecFn = (
  file: string,
  args: readonly string[],
  options: { shell: false; timeout: number; maxBuffer: number; windowsHide: true },
) => Promise<string>;

const defaultExec: AzureCliExecFn = (file, args, options) => new Promise((resolve, reject) => {
  execFile(file, [...args], { ...options, encoding: 'utf8' }, (err, stdout) => {
    if (err) {
      reject(err);
      return;
    }
    resolve(typeof stdout === 'string' ? stdout : '');
  });
});

let execOverride: AzureCliExecFn | undefined;

/** Tests only: replace the `az` process runner so tests never invoke `az`. */
export function _setAzureCliExecForTesting(fn?: AzureCliExecFn): void {
  execOverride = fn;
}

/** Exact CLI arguments passed to `az` without a shell. Exported for tests. */
export const AZURE_CLI_TOKEN_ARGS: readonly string[] = Object.freeze([
  'account',
  'get-access-token',
  '--resource',
  AZURE_VOICE_LIVE_TOKEN_RESOURCE,
  '--output',
  'json',
]);

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Fetch an Entra bearer token from the person's existing `az` CLI sign-in.
 * Returns only `{ ok: true, token }` or a fixed error code; never leaks output.
 */
export async function fetchAzureCliAccessToken(): Promise<AzureCliTokenResult> {
  const runner = execOverride ?? defaultExec;
  let stdout: string;
  try {
    stdout = await runner('az', AZURE_CLI_TOKEN_ARGS, {
      shell: false,
      timeout: AZ_TIMEOUT_MS,
      maxBuffer: AZ_MAX_BUFFER_BYTES,
      windowsHide: true,
    });
  } catch (err) {
    // telemetry-exempt: classified into fixed codes only; error text could contain CLI stderr.
    const e = err as { code?: unknown; killed?: unknown; signal?: unknown } | null;
    if (e?.code === 'ENOENT') return { ok: false, code: 'not_found' };
    if (e?.killed === true || e?.code === 'ETIMEDOUT' || e?.signal === 'SIGTERM') return { ok: false, code: 'timeout' };
    return { ok: false, code: 'exec_failed' };
  }
  try {
    const parsed: unknown = JSON.parse(stdout);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, code: 'bad_output' };
    const raw = (parsed as { accessToken?: unknown }).accessToken;
    const token = typeof raw === 'string' ? raw.trim() : '';
    if (!token || token.length > 16 * 1024 || hasControlChar(token)) return { ok: false, code: 'bad_output' };
    return { ok: true, token };
  } catch {
    // telemetry-exempt: fixed error code only; stdout is never logged.
    return { ok: false, code: 'bad_output' };
  }
}
