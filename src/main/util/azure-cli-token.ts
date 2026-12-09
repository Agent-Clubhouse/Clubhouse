/**
 * Reads an Entra access token for Microsoft Foundry Voice Live (CLI v2 scope
 * `https://ai.azure.com/.default`) from the person's existing Azure CLI
 * sign-in:
 *   `az account get-access-token --scope https://ai.azure.com/.default --output json`
 * adding `--tenant <guid>` when a resource's tenant is chosen (#5296). The
 * same runner reads an Azure Resource Manager token, to find that resource,
 * and `az account list`. Nothing here ever runs `az account set`.
 *
 * Binary & environment resolution:
 * - Reuses Clubhouse's existing CLI binary finder (`findBinaryInPath`) and
 *   login-shell environment (`getShellEnvironment`) so Finder/Dock-launched
 *   macOS apps find Homebrew / user-installed `az`.
 * - Reuses `resolveProcessLaunch(..., { allowBatch: true })` so Windows
 *   `az.cmd` launches safely through System32 `cmd.exe`. Args are fixed; the one
 *   variable is a tenant ID, passed only after it is checked to be a GUID.
 * - Two fixed scopes (Voice Live, and Resource Manager for discovery): no
 *   hostname-derived scope and no dual-audience retry.
 *
 * Security:
 * - Never invokes `execFile` with `shell: true`.
 * - Never logs, throws or returns stdout, stderr, error messages, or token text.
 * - Never reads or stores API keys.
 * - Callers wrap the token immediately in `AzureVoiceCredential.entraToken`
 *   and keep it strictly in main memory.
 */
import { execFile } from 'node:child_process';
import * as path from 'node:path';
import { AZURE_VOICE_LIVE_TOKEN_SCOPE } from '../../shared/voice';
import { isAzureGuid } from '../../shared/voice-azure-resource';
import { findBinaryInPath } from '../orchestrators/shared';
import { resolveProcessLaunch } from './process-launch';
import { getShellEnvironment } from './shell';

const AZ_TIMEOUT_MS = 14_000;
const AZ_MAX_BUFFER_BYTES = 256 * 1024;
/** A sign-in with hundreds of subscriptions lists well past the token buffer. */
const AZ_ACCOUNT_LIST_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

export type AzureCliTokenErrorCode = 'not_found' | 'timeout' | 'exec_failed' | 'bad_output';

/** Voice Live itself, or Azure Resource Manager (read-only discovery). */
export type AzureCliTokenAudience = 'voice' | 'management';

export const AZURE_MANAGEMENT_TOKEN_SCOPE = 'https://management.azure.com/.default';

export type AzureCliTokenResult =
  | { ok: true; token: string }
  | { ok: false; code: AzureCliTokenErrorCode };

export interface AzureCliExecOptions {
  shell: false;
  timeout: number;
  maxBuffer: number;
  windowsHide: true;
  env?: NodeJS.ProcessEnv;
  windowsVerbatimArguments?: boolean;
}

export type AzureCliExecFn = (
  file: string,
  args: readonly string[],
  options: AzureCliExecOptions,
) => Promise<string>;

export type AzureCliResolveFn = (names: string[], extraPaths: string[]) => string;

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
let resolveOverride: AzureCliResolveFn | undefined;
let envOverride: (() => Record<string, string>) | undefined;

/** Tests only: replace the `az` process runner so tests never invoke `az`. */
export function _setAzureCliExecForTesting(fn?: AzureCliExecFn): void {
  execOverride = fn;
}

/** Tests only: replace binary lookup so tests never probe the host filesystem or PATH. */
export function _setAzureCliResolverForTesting(fn?: AzureCliResolveFn): void {
  resolveOverride = fn;
}

/** Tests only: replace shell env lookup. */
export function _setAzureCliEnvForTesting(fn?: () => Record<string, string>): void {
  envOverride = fn;
}

/**
 * Exact fixed CLI v2 arguments passed to `az` for a Voice Live token with no tenant chosen.
 * References:
 * - https://learn.microsoft.com/en-us/azure/ai-services/speech-service/voice-live-api-reference-2026-07-15#authentication
 * - https://learn.microsoft.com/en-us/cli/azure/account#az-account-get-access-token
 */
export const AZURE_CLI_TOKEN_ARGS: readonly string[] = Object.freeze([
  'account',
  'get-access-token',
  '--scope',
  AZURE_VOICE_LIVE_TOKEN_SCOPE,
  '--output',
  'json',
]);

/** Well-known install paths checked by `findBinaryInPath` before scanning PATH. */
export function azureCliExtraPaths(
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string> = process.env as Record<string, string>,
): string[] {
  if (platform === 'win32') {
    const pf = env.ProgramFiles || 'C:\\Program Files';
    const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    return [
      path.win32.join(pf, 'Microsoft SDKs', 'Azure', 'CLI2', 'wbin', 'az.cmd'),
      path.win32.join(pf86, 'Microsoft SDKs', 'Azure', 'CLI2', 'wbin', 'az.cmd'),
    ];
  }
  return ['/opt/homebrew/bin/az', '/usr/local/bin/az', '/usr/bin/az'];
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Arguments for one token request. Throws for a tenant that isn't a GUID, so it never reaches argv. */
export function azureCliTokenArgs(options: { tenantId?: string; audience?: AzureCliTokenAudience } = {}): string[] {
  const args = [...AZURE_CLI_TOKEN_ARGS];
  if (options.audience === 'management') args.splice(args.indexOf('--scope') + 1, 1, AZURE_MANAGEMENT_TOKEN_SCOPE);
  if (options.tenantId !== undefined) {
    if (!isAzureGuid(options.tenantId)) throw new TypeError('That Azure tenant ID is not a GUID.');
    args.push('--tenant', options.tenantId);
  }
  return args;
}

/** Run `az` with these arguments, answering its stdout or a fixed code. Never leaks stdout, stderr or error text. */
async function runAz(
  args: readonly string[],
  maxBuffer: number,
): Promise<{ ok: true; stdout: string } | { ok: false; code: AzureCliTokenErrorCode }> {
  const env = envOverride ? envOverride() : getShellEnvironment();
  let binary: string;
  if (resolveOverride) {
    try {
      binary = resolveOverride(['az'], azureCliExtraPaths(process.platform, env));
    } catch {
      // telemetry-exempt: classified as fixed `not_found` code.
      return { ok: false, code: 'not_found' };
    }
  } else if (execOverride) {
    // When tests inject only the exec runner, avoid probing the host's real filesystem/PATH.
    binary = 'az';
  } else {
    try {
      binary = findBinaryInPath(['az'], azureCliExtraPaths(process.platform, env));
    } catch {
      // telemetry-exempt: classified as fixed `not_found` code.
      return { ok: false, code: 'not_found' };
    }
  }

  let launch: { binary: string; args: string[]; windowsVerbatimArguments?: boolean };
  try {
    // On POSIX, returns { binary, args } unchanged.
    // On Windows, safely wraps `az.cmd` through System32 cmd.exe.
    launch = execOverride && !resolveOverride
      ? { binary, args: [...args] }
      : resolveProcessLaunch(binary, [...args], env, process.cwd(), { allowBatch: true });
  } catch {
    // telemetry-exempt: classified as fixed `not_found` code (missing Windows executable).
    return { ok: false, code: 'not_found' };
  }

  const runner = execOverride ?? defaultExec;
  try {
    const stdout = await runner(launch.binary, launch.args, {
      shell: false,
      timeout: AZ_TIMEOUT_MS,
      maxBuffer,
      windowsHide: true,
      env,
      ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    return { ok: true, stdout };
  } catch (err) {
    // telemetry-exempt: classified into fixed codes only; error text could contain CLI stderr.
    const e = err as { code?: unknown; killed?: unknown; signal?: unknown } | null;
    if (e?.code === 'ENOENT') return { ok: false, code: 'not_found' };
    if (e?.killed === true || e?.code === 'ETIMEDOUT' || e?.signal === 'SIGTERM') return { ok: false, code: 'timeout' };
    return { ok: false, code: 'exec_failed' };
  }
}

/**
 * Fetch an Entra bearer token from the person's existing `az` CLI sign-in, for
 * a tenant when one is given. Returns only `{ ok: true, token }` or a fixed
 * error code (`not_found` when `az` isn't installed, separate from
 * `exec_failed` when not signed in). Never leaks stdout, stderr or token text.
 */
export async function fetchAzureCliAccessToken(
  options: { tenantId?: string; audience?: AzureCliTokenAudience } = {},
): Promise<AzureCliTokenResult> {
  let args: string[];
  try {
    args = azureCliTokenArgs(options);
  } catch {
    // telemetry-exempt: a bad tenant ID is refused with a fixed code before `az` runs.
    return { ok: false, code: 'exec_failed' };
  }
  const ran = await runAz(args, AZ_MAX_BUFFER_BYTES);
  if (ran.ok === false) return ran;
  try {
    const parsed: unknown = JSON.parse(ran.stdout);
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

/** Reads the CLI's cached subscriptions: no network, and it changes nothing. */
export const AZURE_CLI_ACCOUNT_LIST_ARGS: readonly string[] = Object.freeze(['account', 'list', '--output', 'json']);

export interface AzureCliSubscription {
  id: string;
  name: string;
  tenantId: string;
}

export type AzureCliSubscriptionsResult =
  | { ok: true; subscriptions: AzureCliSubscription[] }
  | { ok: false; code: AzureCliTokenErrorCode };

/** The enabled subscriptions the Azure CLI knows. Empty when nobody is signed in. */
export async function listAzureCliSubscriptions(): Promise<AzureCliSubscriptionsResult> {
  const ran = await runAz(AZURE_CLI_ACCOUNT_LIST_ARGS, AZ_ACCOUNT_LIST_MAX_BUFFER_BYTES);
  if (ran.ok === false) return ran;
  try {
    const parsed: unknown = JSON.parse(ran.stdout);
    if (!Array.isArray(parsed)) return { ok: false, code: 'bad_output' };
    const subscriptions: AzureCliSubscription[] = [];
    for (const entry of parsed as unknown[]) {
      const { id, name, tenantId, state } = (entry ?? {}) as { id?: unknown; name?: unknown; tenantId?: unknown; state?: unknown };
      if (!isAzureGuid(id) || !isAzureGuid(tenantId) || (typeof state === 'string' && state !== 'Enabled')) continue;
      // `az login --allow-no-subscriptions` lists a tenant under its own ID; it is not a subscription.
      if (id.toLowerCase() === tenantId.toLowerCase()) continue;
      subscriptions.push({ id: id.toLowerCase(), name: typeof name === 'string' ? name : id, tenantId: tenantId.toLowerCase() });
    }
    return { ok: true, subscriptions };
  } catch {
    // telemetry-exempt: fixed error code only; stdout is never logged.
    return { ok: false, code: 'bad_output' };
  }
}
