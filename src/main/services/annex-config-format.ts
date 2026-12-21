/** Wire formatting shared by Annex config routes. No home substitution or bounds. */
import * as path from 'path';
import { isSecretKey, REDACTED, redactSecretValues } from '../telemetry/diag-redaction';
import { isSecretEnvName } from './asset-catalog/validation';

const SECRET_FLAG_RE = /^--?([A-Za-z][\w-]*)(?:=(.*))?$/;
const SECRET_FLAG_NAME_RE = /^(?:pass|pwd|pat|cred|creds|key)$/i;
const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/;
const EMBEDDED_POSIX_PATH_RE = /(^|[\s('"`])((?:\/[A-Za-z0-9._@-]+){2,}\/?)/g;
const EMBEDDED_WIN_PATH_RE = /(^|[\s('"`])([A-Za-z]:\\(?:[^\s'"`),;:]+))/g;

export function isSecretFlagName(name: string): boolean {
  const stripped = name.replace(/^--?/, '');
  return isSecretKey(name) || isSecretKey(stripped) || SECRET_FLAG_NAME_RE.test(stripped) || isSecretEnvName(stripped);
}

export function redactArgs(args: readonly string[] | undefined): string[] | undefined {
  if (!args) return undefined;
  const out: string[] = [];
  let redactNext = false;
  for (const arg of args) {
    if (redactNext) { out.push(arg ? REDACTED : arg); redactNext = false; continue; }
    const m = SECRET_FLAG_RE.exec(arg);
    if (m && isSecretFlagName(m[1])) {
      if (m[2] !== undefined) out.push(m[2] ? `${arg.slice(0, arg.indexOf('=') + 1)}${REDACTED}` : arg);
      else { out.push(arg); redactNext = true; }
      continue;
    }
    out.push(redactSecretValues(arg));
  }
  return out;
}

export function redactEnv(env: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!env) return env;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (typeof v !== 'string') out[k] = v;
    else if (v && (isSecretKey(k) || isSecretEnvName(k))) out[k] = REDACTED;
    else out[k] = redactSecretValues(v);
  }
  return out;
}

export function sanitizeDisplayPath(value: string): string {
  const clean = redactSecretValues(value);
  if (!clean.startsWith('~') && (path.isAbsolute(clean) || WINDOWS_ABS_RE.test(clean))) {
    const base = path.posix.basename(clean.replace(/\\/g, '/').replace(/\/+$/, ''));
    return clean.endsWith('/') ? `.../${base}/` : `.../${base}`;
  }
  return clean;
}

export function sanitizeEmbeddedPaths(text: string): string {
  const clean = redactSecretValues(text);
  const noPosix = clean.replace(EMBEDDED_POSIX_PATH_RE, (_m, lead: string, abs: string) => `${lead}${sanitizeDisplayPath(abs)}`);
  return noPosix.replace(EMBEDDED_WIN_PATH_RE, (_m, lead: string, abs: string) => `${lead}${sanitizeDisplayPath(abs)}`);
}

/** Route contracts describe field selection as well as the shared value rules.
 * Args preserve absent/empty values and redact inline or following secret flags;
 * env preserves absent/empty values and redacts secret keys and secret-shaped values.
 * Display paths retain relative/tilde paths and shorten absolute paths to basenames.
 * Embedded paths use the existing POSIX/Windows matching rules; control chars stay.
 */
export const ANNEX_CONFIG_FORMAT_CONTRACTS = {
  agentConfig: {
    fields: 'MCP command/args/env and config breakdown values',
    paths: 'project-relative skill paths; outside-project paths and source metadata omitted',
    secrets: 'secret values plus MCP flag and env key redaction',
  },
  managedReads: {
    fields: 'managed content, previews, consumers and inventories',
    paths: 'relative/tilde display paths retained; absolute and embedded paths shortened; consumer paths mapped to project ids',
    secrets: 'secret values plus MCP flag/env key and URL credential/query redaction; binary payloads omitted',
  },
  managedWrites: {
    fields: 'write error messages and response metadata',
    paths: 'embedded absolute paths shortened; error messages bounded by route wrapper',
    secrets: 'secret values; no additional flag or env key pass',
  },
  groupParity: {
    fields: 'group previews, names, network status and refusal text',
    paths: 'embedded absolute paths shortened; host filesystem metadata omitted',
    secrets: 'secret values; names additionally use device-name character rules; no flag/env key pass',
  },
} as const;
export type AnnexConfigFormatRoute = keyof typeof ANNEX_CONFIG_FORMAT_CONTRACTS;
