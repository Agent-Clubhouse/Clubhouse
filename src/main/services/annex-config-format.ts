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

/* args: absent and empty values stay; secret flags are redacted inline or in the next argument.
 * env: absent and empty values stay; secret keys and secret-shaped values are redacted.
 * Paths: relative and tilde paths stay; absolute ones become their base name. Control characters stay. */
