/**
 * Structural filter for Clubhouse-generated per-session MCP and hook config
 * files before capturing checkpoints, diffs, exports, or restores.
 *
 * Pure user-authored files are returned unchanged (exact bytes kept). Files
 * mixing user-authored settings and app-managed entries keep only the
 * user-authored content. Files generated wholly by Clubhouse are marked to
 * omit. Malformed, over-bound, or unrecognized callback files fail closed
 * with `refuse`.
 */

import * as path from 'path';
import { parse as parseNativeToml, type TomlTable } from 'smol-toml';
import { parseTOML, getStaticTOMLValue, type AST } from 'toml-eslint-parser';
import {
  CLUBHOUSE_NONCE_ENV,
  isEnvReference,
} from './clubhouse-mcp/injection';
import {
  cutRanges,
  parseJsonc,
  toPlain,
  type JsoncMember,
  type JsoncNode,
} from '../orchestrators/antigravity/profile-reads';
import { isCopilotClubhouseHookEntry } from '../orchestrators/copilot-hooks-document';
import { isClubhouseHookCommand } from './clubhouse-owned-files';
import { ANTIGRAVITY_STATUS_HOOK_NAME } from '../../shared/providers/antigravity';
import { isPlainRecord, isRecord, onlyKeys } from '../../shared/records';

/**
 * Worktree-relative paths (POSIX separators) where providers let Clubhouse
 * write per-session MCP bridge or hook config. Matched case-insensitively.
 */
export const SESSION_CONFIG_FILES: readonly string[] = [
  '.mcp.json',                    // Claude Code MCP (and Copilot shadow)
  '.claude/settings.local.json',  // Claude Code hooks
  '.codex/config.toml',           // Codex MCP (TOML)
  '.codex/hooks.json',            // Codex hooks
  '.github/mcp.json',             // Copilot MCP
  '.github/hooks/hooks.json',     // Copilot hooks
  '.agents/mcp_config.json',      // Antigravity MCP
  '.agents/hooks.json',           // Antigravity hooks
];

/**
 * Git pathspecs that exclude/match every session config path at root or nested
 * directories, case-insensitively, without failing when a path is gitignored.
 */
export const SESSION_CONFIG_EXCLUDE_SPECS: readonly string[] = SESSION_CONFIG_FILES.map(
  (file) => `:(exclude,glob,icase)**/${file}`,
);
export const SESSION_CONFIG_LIST_SPECS: readonly string[] = SESSION_CONFIG_FILES.map(
  (file) => `:(glob,icase)**/${file}`,
);

/** Maximum session config file size parsed in memory (matches CODEX_MCP_EDIT_LIMITS.bytes). */
export const MAX_SESSION_CONFIG_BYTES = 2 * 1024 * 1024;

export type SessionConfigFilterResult =
  | { kind: 'unchanged' }
  | { kind: 'omit' }
  | { kind: 'replace'; content: string }
  | { kind: 'refuse'; reason: string };

export type SessionConfigSideResult =
  | { kind: 'absent' }
  | { kind: 'unchanged'; content: string }
  | { kind: 'omit' }
  | { kind: 'replace'; content: string }
  | { kind: 'refuse'; reason: string };

export type SessionConfigDiffResult =
  | { kind: 'refuse'; reason: string }
  | { kind: 'ok'; original: string; modified: string; beforePresent: boolean; afterPresent: boolean; changed: boolean };

const SESSION_CONFIG_REFUSAL_INSTRUCTIONS: Readonly<Record<string, string>> = {
  invalid_json: 'Fix the JSON syntax or remove the generated config file before retrying.',
  invalid_jsonc: 'Fix the JSONC syntax or remove the generated config file before retrying.',
  invalid_toml: 'Fix the TOML syntax or remove the generated config file before retrying.',
  unsupported_json_root: 'Replace the file with a valid JSON object or remove it before retrying.',
  duplicate_key: 'Remove duplicate keys from the config file before retrying.',
  invalid_container_shape: 'Fix the malformed config section or remove the file before retrying.',
  invalid_mcp_servers: 'Fix the [mcp_servers] table in the TOML config or remove the file before retrying.',
  unrecognized_hook_callback: 'Remove the custom Clubhouse callback entry or replace literal values with environment variable references.',
  json_edit_failed: 'Simplify or remove the generated session entries in this config file before retrying.',
  jsonc_edit_failed: 'Simplify or remove the generated session entries in this config file before retrying.',
  toml_unsupported_session_shape: 'Remove the inline Clubhouse session entry from the TOML config before retrying.',
  toml_edit_overlap: 'Remove the generated Clubhouse entries from the TOML config before retrying.',
  toml_edit_failed: 'Remove the generated Clubhouse entries from the TOML config before retrying.',
  toml_edit_incomplete: 'Remove the generated Clubhouse entries from the TOML config before retrying.',
  session_config_too_large: 'Trim or remove the oversized session config file (limit 2 MiB) before retrying.',
  session_config_binary: 'Replace the binary session config file with plain UTF-8 text or remove it before retrying.',
  session_config_invalid_utf8: 'Re-save the session config file as valid UTF-8 text or remove it before retrying.',
  session_config_symlink: 'Replace the symbolic link at this session config path with a regular file or remove it.',
  session_config_unsupported_mode: 'Replace this session config path with a regular file or remove it before retrying.',
  session_config_unsupported_type: 'Replace this session config path with a regular file or remove it before retrying.',
  session_config_outside_worktree: 'Move or replace the session config file so it resides inside the worktree.',
  session_config_conflicted: 'Resolve its merge conflict: keep a side that isn’t only Clubhouse’s entries with `git checkout --ours -- <file>` (or `--theirs`) in the worktree’s top folder, or delete the file, then use Stage on that file.',
  session_config_renamed: 'Remove generated Clubhouse entries from the renamed config file before saving.',
  session_config_in_unpushed_commit: 'Amend or drop the unpushed commit containing generated Clubhouse session config before pushing.',
  session_config_skip_worktree_edit: 'It has edits git leaves out because the file is marked skip-worktree. To save them, run `git update-index --no-skip-worktree -- <file>` in the worktree’s top folder, or copy them somewhere else and undo them, then retry.',
  session_config_assume_unchanged_edit: 'It has edits git leaves out because the file is marked assume-unchanged. To save them, run `git update-index --no-assume-unchanged -- <file>` in the worktree’s top folder, or copy them somewhere else and undo them, then retry.',
  session_config_diff_too_large: 'Reduce the size of changes in the session config file before retrying.',
  session_config_unreadable: 'Check permissions for the session config file and retry.',
  session_config_git_read_failed: 'Check the git repository state for the session config file and retry.',
};

/** `relPath` as one argument of a command, in double quotes where they work because Windows shells take those too. */
function quoteCommandPath(relPath: string): string {
  if (/^[\w./-]+$/.test(relPath)) return relPath;
  return /["$`\\!]/.test(relPath) ? `'${relPath.replace(/'/g, "'\\''")}'` : `"${relPath}"`;
}

/** Plain-English guidance for a session config refusal reason (never leaks content or raw codes). */
export function sessionConfigRefusalMessage(reason: string, relPath?: string): string {
  const instruction = SESSION_CONFIG_REFUSAL_INSTRUCTIONS[reason]
    ?? 'Inspect, fix, or remove the session config file before retrying.';
  if (!relPath) return `Cannot process session config. ${instruction}`;
  const target = normalizeSessionConfigPath(relPath);
  return `Cannot process session config "${target}". ${instruction.replace('<file>', () => quoteCommandPath(target))}`;
}

/**
 * Raised when a session config file cannot be classified safely (malformed,
 * over-bound, binary/non-UTF-8, symlink, conflicted, or unrecognized callback).
 * Never includes file contents or runtime values.
 */
export class SessionConfigRefusalError extends Error {
  readonly code = 'session_config_refused' as const;
  constructor(readonly reason: string, readonly relPath?: string) {
    super(sessionConfigRefusalMessage(reason, relPath));
    this.name = 'SessionConfigRefusalError';
  }
}

const SESSION_CONFIG_FILES_LOWER = SESSION_CONFIG_FILES.map((file) => file.toLowerCase());
const SESSION_HEADER_KEY = 'x-clubhouse-nonce';
/** The fields that carry headers, with what makes a value a literal: two of them hold an environment variable's name. */
const HEADER_MAPS: ReadonlyMap<string, (value: unknown) => boolean> = new Map([
  ['headers', isLiteralEnvValue],
  ['http_headers', isLiteralEnvValue],
  ['headersFromEnv', isLiteralEnvMappingValue],
  ['env_http_headers', isLiteralEnvMappingValue],
]);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const HOOK_HOST = String.raw`(?:127\.0\.0\.1|localhost|\[::1\])`;
const HOOK_PORT = String.raw`(?:\$\{CLUBHOUSE_HOOK_PORT\}|%CLUBHOUSE_HOOK_PORT%|\d{1,5})`;
const HOOK_AGENT = String.raw`(?:\$\{CLUBHOUSE_AGENT_ID\}|%CLUBHOUSE_AGENT_ID%|[A-Za-z0-9_.:-]+)`;
const HOOK_EVENT = String.raw`(?:/[A-Za-z][A-Za-z0-9_-]*)?`;
const HOOK_HEADER_VALUE = String.raw`(?:\$\{CLUBHOUSE_HOOK_NONCE\}|%CLUBHOUSE_HOOK_NONCE%|[A-Za-z0-9._:-]+)`;
const HOOK_URL_RE = new RegExp(`^http://${HOOK_HOST}:${HOOK_PORT}/hook/${HOOK_AGENT}${HOOK_EVENT}$`, 'i');

const POSIX_HOOK_CURL_RE = new RegExp(
  String.raw`^(?:cat \| )?curl -s -X POST http://${HOOK_HOST}:${HOOK_PORT}/hook/${HOOK_AGENT}${HOOK_EVENT}` +
  String.raw`(?: -H (?:'Content-Type: application/json'|"Content-Type: application/json"))?` +
  String.raw`(?: -H (?:"X-Clubhouse-Nonce: ${HOOK_HEADER_VALUE}"|'X-Clubhouse-Nonce: ${HOOK_HEADER_VALUE}'))?` +
  String.raw`(?: --data-binary @-| -d @-)?(?: \|\| true)?$`,
);

const WIN_HOOK_CURL_RE = new RegExp(
  String.raw`^curl(?:\.exe)? -s -X POST http://${HOOK_HOST}:${HOOK_PORT}/hook/${HOOK_AGENT}${HOOK_EVENT}` +
  String.raw`(?: -H "Content-Type: application/json")?` +
  String.raw`(?: -H "X-Clubhouse-Nonce: ${HOOK_HEADER_VALUE}")?` +
  String.raw`(?: -d @-| --data-binary @-)?(?: \|\| \(exit /b 0\))?$`,
  'i',
);

const POWERSHELL_IRM_RE = new RegExp(
  String.raw`^(?:Invoke-RestMethod|irm)\b.*\bhttp://${HOOK_HOST}:${HOOK_PORT}/hook/${HOOK_AGENT}${HOOK_EVENT}\b.*X-Clubhouse-Nonce`,
  'i',
);

const ANTIGRAVITY_WRAPPER_RE = /^\{ (.+); \} >\/dev\/null 2>&1; printf '%s\\n' '(?:\{\}|\{"decision":"allow"\})'$/;

const LITERAL_HEADER_RE = /X-Clubhouse-Nonce\s*:\s*(?!(?:\$\{CLUBHOUSE_HOOK_NONCE\}|%CLUBHOUSE_HOOK_NONCE%|\$(?:env:)?CLUBHOUSE_HOOK_NONCE)(?=[\s"'`]|$))([^\s"'`]+)/i;
const LITERAL_ENV_ASSIGN_RE = /CLUBHOUSE_HOOK_NONCE\s*=\s*(?!(?:\$\{[^}]+\}|\$(?:env:)?[A-Za-z_][A-Za-z0-9_]*|%[^%]+%)(?=[\s"'`]|$))([^\s"'`]+)/;
const LOOPBACK_HOOK_SUBSTRING_RE = new RegExp(`http://${HOOK_HOST}:${HOOK_PORT}/hook/`, 'i');

type ObjectNode = JsoncNode & { kind: 'object' };
type ArrayNode = JsoncNode & { kind: 'array' };

/** Normalize POSIX/Windows relative paths (collapsing `.`, `..`, `//`, and `\`). */
export function normalizeSessionConfigPath(relPath: string): string {
  const posix = relPath.replace(/\\/g, '/');
  const normalized = path.posix.normalize(posix);
  return normalized.replace(/^\/+/, '').replace(/\/+$/, '');
}

function matchesSuffix(relPath: string, suffix: string): boolean {
  const normalized = normalizeSessionConfigPath(relPath).toLowerCase();
  const target = suffix.toLowerCase();
  return normalized === target || normalized.endsWith(`/${target}`);
}

/** Whether `relPath` is a provider config file Clubhouse may write per session (case-insensitive). */
export function isSessionConfigPath(relPath: string): boolean {
  const normalized = normalizeSessionConfigPath(relPath).toLowerCase();
  return SESSION_CONFIG_FILES_LOWER.some((file) => normalized === file || normalized.endsWith(`/${file}`));
}

function isTomlConfigPath(relPath: string): boolean {
  return normalizeSessionConfigPath(relPath).toLowerCase().endsWith('.toml');
}

function isAntigravityJsoncPath(relPath: string): boolean {
  return matchesSuffix(relPath, '.agents/mcp_config.json') || matchesSuffix(relPath, '.agents/hooks.json');
}

const isPlainTable = (value: unknown): value is TomlTable => isPlainRecord(value);

function stripSurroundingQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function hasSessionHeaderKey(map: unknown): boolean {
  return isRecord(map) && Object.keys(map).some((k) => k.toLowerCase() === SESSION_HEADER_KEY);
}

function isLoopbackMcpUrl(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  try {
    const parsed = new URL(stripSurroundingQuotes(raw));
    if (parsed.protocol !== 'http:') return false;
    if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return false;
    return parsed.pathname === '/mcp' || parsed.pathname.startsWith('/mcp/');
  } catch {
    // telemetry-exempt: an unparseable URL is not the loopback bridge; the caller treats it as user-owned
    return false;
  }
}

/** Whether a parsed MCP server definition is Clubhouse's app-managed bridge entry. */
function isAppManagedMcpEntry(entry: unknown): boolean {
  if (!isRecord(entry)) return false;

  if (typeof entry.command === 'string') {
    const cmdBase = path.win32.basename(stripSurroundingQuotes(entry.command)).toLowerCase();
    const args = entry.args;
    if ((cmdBase === 'node' || cmdBase === 'node.exe')
      && Array.isArray(args)
      && args.length === 1
      && typeof args[0] === 'string'
      && path.win32.basename(stripSurroundingQuotes(args[0])).toLowerCase() === 'clubhouse-mcp-bridge.js') {
      return true;
    }
  }

  return (isLoopbackMcpUrl(entry.url) || isLoopbackMcpUrl(entry.serverUrl))
    && [...HEADER_MAPS.keys()].some((field) => hasSessionHeaderKey(entry[field]));
}

function isLiteralEnvValue(value: unknown): boolean {
  return !isEnvReference(value);
}

function isLiteralEnvMappingValue(value: unknown): boolean {
  if (typeof value !== 'string') return true;
  return !ENV_VAR_NAME_RE.test(value) && !isEnvReference(value);
}

/** Whether `key`, in the table or field named `parentKey`, holds this session's nonce itself rather than a reference to it. */
function isLiteralSessionValue(key: string, parentKey: string, value: unknown): boolean {
  if (key === CLUBHOUSE_NONCE_ENV) return isLiteralEnvValue(value);
  return key.toLowerCase() === SESSION_HEADER_KEY && !!HEADER_MAPS.get(parentKey)?.(value);
}

// ── Strict hook matching ──────────────────────────────────────────────────

function isStrictHookCurlCommand(command: string): boolean {
  return isClubhouseHookCommand(command)
    || POSIX_HOOK_CURL_RE.test(command)
    || WIN_HOOK_CURL_RE.test(command);
}

function isStrictHookCommand(command: string): boolean {
  if (isStrictHookCurlCommand(command)) return true;
  const wrapped = ANTIGRAVITY_WRAPPER_RE.exec(command);
  return wrapped !== null && isStrictHookCurlCommand(wrapped[1]);
}

function isStrictPowerShellHookCommand(command: string): boolean {
  return isStrictHookCurlCommand(command) || POWERSHELL_IRM_RE.test(command);
}

function isStrictExecHook(exec: string, args: unknown): boolean {
  const base = path.win32.basename(stripSurroundingQuotes(exec)).toLowerCase();
  if (base !== 'curl' && base !== 'curl.exe') return false;
  if (!Array.isArray(args) || !args.every((item) => typeof item === 'string')) return false;
  const list = args as string[];
  const hasUrl = list.some((item) => HOOK_URL_RE.test(stripSurroundingQuotes(item)));
  if (!hasUrl) return false;
  const hasPost = list.some((item, idx) => item === '-X' && list[idx + 1]?.toUpperCase() === 'POST')
    || list.some((item) => item.toUpperCase() === '-XPOST');
  const hasHeader = list.some((item) => /^X-Clubhouse-Nonce\s*:/i.test(stripSurroundingQuotes(item)));
  return hasPost || hasHeader;
}

/** The field a hook runs, the fields Clubhouse may write beside it, and what makes it Clubhouse's own. The first field present decides. */
const HOOK_FORMS: ReadonlyArray<[field: string, beside: string[], isStrict: (run: string, args: unknown) => boolean]> = [
  ['bash', ['timeoutSec'], isStrictHookCommand],
  ['powershell', ['timeoutSec'], isStrictPowerShellHookCommand],
  ['exec', ['args', 'timeoutSec'], isStrictExecHook],
  ['command', ['async', 'timeout'], isStrictHookCommand],
];

function isStrictClubhouseHookEntry(entry: unknown): boolean {
  if (!isRecord(entry)) return false;
  if (isCopilotClubhouseHookEntry(entry)) return true;
  const kind = entry.type ?? 'command';
  if (kind !== 'command') return false;

  const form = HOOK_FORMS.find(([field]) => field in entry);
  if (!form) return false;
  const [field, beside, isStrict] = form;
  const run = entry[field];
  return onlyKeys(entry, ['type', field, ...beside]) && typeof run === 'string' && isStrict(run, entry.args);
}

function stringHasUnrecognizedCallback(text: string): boolean {
  if (LITERAL_HEADER_RE.test(text) || LITERAL_ENV_ASSIGN_RE.test(text)) return true;
  return LOOPBACK_HOOK_SUBSTRING_RE.test(text) && /X-Clubhouse-Nonce|CLUBHOUSE_HOOK_NONCE/i.test(text);
}

function hookHasUnrecognizedCallback(entry: unknown): boolean {
  if (!isRecord(entry)) return false;
  const texts: unknown[] = [entry.command, entry.bash, entry.powershell, entry.exec, ...(Array.isArray(entry.args) ? entry.args : [])];
  if (texts.some((text) => typeof text === 'string' && stringHasUnrecognizedCallback(text))) return true;
  if (isRecord(entry.headers) && Object.entries(entry.headers).some(([k, v]) => k.toLowerCase() === SESSION_HEADER_KEY && isLiteralEnvValue(v))) return true;
  return isRecord(entry.env) && CLUBHOUSE_NONCE_ENV in entry.env && isLiteralEnvValue(entry.env[CLUBHOUSE_NONCE_ENV]);
}

type HookStripOutcome =
  | { kind: 'ok'; hooks: Record<string, unknown>; removedAny: boolean }
  | { kind: 'refuse'; reason: string };

/**
 * Strip strict Clubhouse hook entries without dropping non-array keys (such as
 * `enabled: true`) or user-authored empty containers. Marks `removedAny` only
 * when at least one Clubhouse hook entry was actually removed.
 */
function stripHooksMapStrict(hooksMap: Record<string, unknown>): HookStripOutcome {
  let removedAny = false;
  const cleaned: Record<string, unknown> = {};

  for (const [eventKey, entries] of Object.entries(hooksMap)) {
    if (!Array.isArray(entries)) {
      cleaned[eventKey] = entries;
      continue;
    }

    let eventRemovedAny = false;
    const kept: unknown[] = [];

    for (const entry of entries) {
      const group: { hooks: unknown[]; matcher?: unknown } | null = isRecord(entry) && Array.isArray(entry.hooks) ? { ...entry, hooks: entry.hooks as unknown[] } : null;
      const hooks = group ? group.hooks : [entry];
      const userHooks = hooks.filter((hook) => !isStrictClubhouseHookEntry(hook));
      if (userHooks.some(hookHasUnrecognizedCallback)) return { kind: 'refuse', reason: 'unrecognized_hook_callback' };
      if (userHooks.length === hooks.length) {
        kept.push(entry);
        continue;
      }
      eventRemovedAny = true;
      removedAny = true;
      if (!group) continue;
      const onlyAppGroup = userHooks.length === 0
        && onlyKeys(group, ['hooks', 'matcher'])
        && (group.matcher === undefined || group.matcher === '' || group.matcher === '*');
      if (!onlyAppGroup) kept.push({ ...group, hooks: userHooks });
    }

    if (kept.length > 0 || !eventRemovedAny) {
      cleaned[eventKey] = kept;
    }
  }

  return { kind: 'ok', hooks: cleaned, removedAny };
}

// ── JSONC helpers (Antigravity) ───────────────────────────────────────────

/** Recursively detect duplicate object keys anywhere in a JSON/JSONC AST, including array elements. */
function hasAnyDuplicateKey(node: JsoncNode): boolean {
  if (node.kind === 'object') {
    const seen = new Set<string>();
    for (const member of node.members) {
      if (seen.has(member.key)) return true;
      seen.add(member.key);
      if (hasAnyDuplicateKey(member.value)) return true;
    }
    return false;
  }
  return node.kind === 'array' && node.items.some(hasAnyDuplicateKey);
}

/** Strings go first, so what looks like a comment inside one doesn't count. */
function hasJsoncComments(text: string): boolean {
  return /\/[/*]/.test(text.replace(/"[^"\\]*(?:\\[\s\S][^"\\]*)*"?/g, '""'));
}

/** Advance past whitespace and JSONC comments starting at `pos`. */
function skipJsoncTrivia(text: string, pos: number, limit: number): number {
  return pos + /^(?:[ \t\r\n]+|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*/.exec(text.slice(pos, limit))![0].length;
}

function parseJsoncObject(text: string): ObjectNode | null {
  try {
    const root = parseJsonc(text);
    return root.kind === 'object' ? root : null;
  } catch {
    // telemetry-exempt: parse failure is surfaced to callers as a fail-closed refusal.
    return null;
  }
}

/**
 * Exact semantic equality for JSON/JSONC values parsed into JS values.
 * Uses `Object.is` so `Infinity` (e.g. `1e400`) does not collapse into `null`
 * and `-0` does not collapse into `0`.
 */
function deepJsonEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, idx) => deepJsonEqual(item, b[idx]));
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  const recA = a as Record<string, unknown>;
  const recB = b as Record<string, unknown>;
  return keysA.every((key) => Object.prototype.hasOwnProperty.call(recB, key) && deepJsonEqual(recA[key], recB[key]));
}

/**
 * CRLF-safe span removal for one item (object member or array element) in a
 * JSON/JSONC container, preserving surrounding comments and formatting.
 * Only absorbs a preceding line break when nothing non-whitespace follows the
 * removed item on its line, so a `//` comment on the previous line can never
 * swallow a remaining same-line sibling or closing delimiter.
 */
function jsoncItemRemoval(
  text: string,
  containerStart: number,
  containerEnd: number,
  itemStart: number,
  itemEnd: number,
  prevEnd: number | null,
  nextStart: number | null,
): Array<[number, number]> {
  let j = itemStart;
  while (j > containerStart + 1 && (text[j - 1] === ' ' || text[j - 1] === '\t')) j--;

  const leadingStartIfLineEmpty = (afterCutPos: number): number => {
    let tail = afterCutPos;
    while (text[tail] === ' ' || text[tail] === '\t') tail++;
    if (tail < text.length && text[tail] !== '\r' && text[tail] !== '\n') return itemStart;
    if (j >= 2 && text[j - 2] === '\r' && text[j - 1] === '\n') return j - 2;
    if (j >= 1 && text[j - 1] === '\n') return j - 1;
    return itemStart;
  };

  const b = itemEnd;
  let k = b;
  while (text[k] === ' ' || text[k] === '\t') k++;
  if (text[k] === ',') {
    const a = leadingStartIfLineEmpty(k + 1);
    let end = k + 1;
    if (a === itemStart) {
      while (text[end] === ' ' || text[end] === '\t') end++;
      if (text[end] === '\r' || text[end] === '\n') end = k + 1;
    }
    return [[a, end]];
  }

  const a = leadingStartIfLineEmpty(b);
  const nextLimit = nextStart ?? (containerEnd - 1);
  const afterComma = skipJsoncTrivia(text, b, nextLimit);
  if (afterComma < nextLimit && text[afterComma] === ',') {
    return [[a, b], [afterComma, afterComma + 1]];
  }

  if (prevEnd !== null) {
    const commaPos = skipJsoncTrivia(text, prevEnd, a);
    if (commaPos < a && text[commaPos] === ',') {
      if (a === itemStart && commaPos + 1 === j) {
        return [[commaPos, b]];
      }
      return [[commaPos, commaPos + 1], [a, b]];
    }
  }
  return [[a, b]];
}

/** CRLF-safe span removal for one member of a JSON/JSONC object, preserving surrounding comments. */
function jsoncMemberRemoval(text: string, obj: ObjectNode, index: number): Array<[number, number]> {
  const m = obj.members[index];
  return jsoncItemRemoval(
    text,
    obj.start,
    obj.end,
    m.keyStart,
    m.value.end,
    index > 0 ? obj.members[index - 1].value.end : null,
    index + 1 < obj.members.length ? obj.members[index + 1].keyStart : null,
  );
}

/** CRLF-safe span removal for one element of a JSON/JSONC array, preserving surrounding comments. */
function jsoncArrayElementRemoval(text: string, arr: ArrayNode, index: number): Array<[number, number]> {
  const item = arr.items[index];
  return jsoncItemRemoval(
    text,
    arr.start,
    arr.end,
    item.start,
    item.end,
    index > 0 ? arr.items[index - 1].end : null,
    index + 1 < arr.items.length ? arr.items[index + 1].start : null,
  );
}

function findMember(obj: ObjectNode, key: string): { member: JsoncMember; index: number } | undefined {
  const index = obj.members.findIndex((m) => m.key === key);
  return index >= 0 ? { member: obj.members[index], index } : undefined;
}

/** The text without this object's literal nonce in `env`, or null when it has none. */
function scrubJsoncEnv(text: string, owner: ObjectNode, removeEmptyContainer: boolean): string | null {
  const found = findMember(owner, 'env');
  if (!found || found.member.value.kind !== 'object') return null;
  const env = found.member.value;
  const idx = env.members.findIndex((m) => m.key === CLUBHOUSE_NONCE_ENV && isLiteralEnvValue(toPlain(m.value)));
  if (idx < 0) return null;
  if (removeEmptyContainer && env.members.length === 1) {
    return cutRanges(text, jsoncMemberRemoval(text, owner, found.index));
  }
  return cutRanges(text, jsoncMemberRemoval(text, env, idx));
}

/** The text without the first literal session header this server carries, or null when it has none. */
function scrubJsoncHeader(text: string, server: ObjectNode, removeEmptyContainer: boolean): string | null {
  for (const [headerKey, isLiteral] of HEADER_MAPS) {
    const found = findMember(server, headerKey);
    if (!found || found.member.value.kind !== 'object') continue;
    const headers = found.member.value;
    const idx = headers.members.findIndex((m) => m.key.toLowerCase() === SESSION_HEADER_KEY && isLiteral(toPlain(m.value)));
    if (idx >= 0) {
      if (removeEmptyContainer && headers.members.length === 1) {
        return cutRanges(text, jsoncMemberRemoval(text, server, found.index));
      }
      return cutRanges(text, jsoncMemberRemoval(text, headers, idx));
    }
  }
  return null;
}

/** The text without the first app-managed server entry or literal runtime field, or null when there is none left. */
function removeFirstRuntimeField(text: string, root: ObjectNode, removeEmptyContainers: boolean): string | null {
  for (const containerKey of ['mcpServers', 'mcp_servers']) {
    const found = findMember(root, containerKey);
    if (!found || found.member.value.kind !== 'object') continue;
    const servers = found.member.value;
    for (let i = 0; i < servers.members.length; i++) {
      const server = servers.members[i].value;
      if (isAppManagedMcpEntry(toPlain(server))) {
        if (removeEmptyContainers && servers.members.length === 1) {
          return cutRanges(text, jsoncMemberRemoval(text, root, found.index));
        }
        return cutRanges(text, jsoncMemberRemoval(text, servers, i));
      }
      if (server.kind !== 'object') continue;
      const scrubbed = scrubJsoncEnv(text, server, removeEmptyContainers)
        ?? scrubJsoncHeader(text, server, removeEmptyContainers);
      if (scrubbed !== null) return scrubbed;
    }
  }
  return scrubJsoncEnv(text, root, removeEmptyContainers);
}

/**
 * Remove the first strict Clubhouse hook entry under `root[hookKey]` by source
 * span, cascading removal to now-empty matcher groups, event arrays, and the
 * `hookKey` container itself following the exact rules of `stripHooksMapStrict`.
 */
function removeFirstClubhouseHook(text: string, root: ObjectNode, hookKey: string): string | null {
  const hookMember = findMember(root, hookKey);
  if (!hookMember || hookMember.member.value.kind !== 'object') return null;
  const hooksObj = hookMember.member.value;

  const removeEventEntry = (eventIdx: number, entriesArr: ArrayNode, entryIdx: number): string => {
    if (entriesArr.items.length === 1) {
      if (hooksObj.members.length === 1) {
        return cutRanges(text, jsoncMemberRemoval(text, root, hookMember.index));
      }
      return cutRanges(text, jsoncMemberRemoval(text, hooksObj, eventIdx));
    }
    return cutRanges(text, jsoncArrayElementRemoval(text, entriesArr, entryIdx));
  };

  for (let eventIdx = 0; eventIdx < hooksObj.members.length; eventIdx++) {
    const eventMember = hooksObj.members[eventIdx];
    if (eventMember.value.kind !== 'array') continue;
    const entriesArr = eventMember.value;

    for (let entryIdx = 0; entryIdx < entriesArr.items.length; entryIdx++) {
      const entryNode = entriesArr.items[entryIdx];
      const innerHooksMember = entryNode.kind === 'object' ? findMember(entryNode, 'hooks') : undefined;
      if (entryNode.kind === 'object' && innerHooksMember?.member.value.kind === 'array') {
        const innerHooksArr = innerHooksMember.member.value;
        const hIdx = innerHooksArr.items.findIndex((item) => isStrictClubhouseHookEntry(toPlain(item)));
        if (hIdx < 0) continue;

        if (innerHooksArr.items.length === 1) {
          const plainGroup = toPlain(entryNode);
          const onlyAppGroup = isRecord(plainGroup)
            && onlyKeys(plainGroup, ['hooks', 'matcher'])
            && (plainGroup.matcher === undefined || plainGroup.matcher === '' || plainGroup.matcher === '*');
          if (onlyAppGroup) {
            return removeEventEntry(eventIdx, entriesArr, entryIdx);
          }
        }
        return cutRanges(text, jsoncArrayElementRemoval(text, innerHooksArr, hIdx));
      }

      if (isStrictClubhouseHookEntry(toPlain(entryNode))) {
        return removeEventEntry(eventIdx, entriesArr, entryIdx);
      }
    }
  }

  return null;
}

/** Takes this object's literal nonce out of `env`, optionally removing `env` when nothing else is there. */
function scrubPlainEnv(owner: Record<string, unknown>, removeEmptyContainer: boolean): boolean {
  if (!isRecord(owner.env) || !(CLUBHOUSE_NONCE_ENV in owner.env) || !isLiteralEnvValue(owner.env[CLUBHOUSE_NONCE_ENV])) return false;
  const envCopy = { ...owner.env };
  delete envCopy[CLUBHOUSE_NONCE_ENV];
  if (Object.keys(envCopy).length > 0 || !removeEmptyContainer) owner.env = envCopy;
  else delete owner.env;
  return true;
}

function scrubPlainRuntimeFields(
  entry: Record<string, unknown>,
  removeEmptyContainers: boolean,
): { entry: Record<string, unknown>; changed: boolean } {
  const copy: Record<string, unknown> = { ...entry };
  let changed = scrubPlainEnv(copy, removeEmptyContainers);

  for (const [headerKey, isLiteral] of HEADER_MAPS) {
    const headerVal = copy[headerKey];
    if (!isRecord(headerVal)) continue;
    const headerCopy = { ...headerVal };
    let fieldChanged = false;
    for (const [k, v] of Object.entries(headerCopy)) {
      if (k.toLowerCase() === SESSION_HEADER_KEY && isLiteral(v)) {
        delete headerCopy[k];
        fieldChanged = true;
      }
    }
    if (fieldChanged) {
      changed = true;
      if (Object.keys(headerCopy).length > 0 || !removeEmptyContainers) copy[headerKey] = headerCopy;
      else delete copy[headerKey];
    }
  }

  return { entry: changed ? copy : entry, changed };
}

type PlainFilterOutcome =
  | { kind: 'ok'; expected: Record<string, unknown>; changed: boolean }
  | { kind: 'refuse'; reason: string };

/** Reference semantic filter used to validate span-edited JSON/JSONC output fail-closed. */
function filterPlainSessionConfig(
  parsed: Record<string, unknown>,
  hookKeys: readonly string[],
  removeEmptyContainers: boolean,
): PlainFilterOutcome {
  const expected: Record<string, unknown> = { ...parsed };
  let changed = false;

  // Validate and filter MCP server containers
  for (const containerKey of ['mcpServers', 'mcp_servers'] as const) {
    if (!(containerKey in expected)) continue;
    const servers = expected[containerKey];
    if (!isRecord(servers)) return { kind: 'refuse', reason: 'invalid_container_shape' };

    let containerChanged = false;
    const kept: Record<string, unknown> = {};
    for (const [name, rawEntry] of Object.entries(servers)) {
      if (isAppManagedMcpEntry(rawEntry)) {
        containerChanged = true;
        continue;
      }
      if (isRecord(rawEntry)) {
        const scrubbed = scrubPlainRuntimeFields(rawEntry, removeEmptyContainers);
        if (scrubbed.changed) containerChanged = true;
        kept[name] = scrubbed.entry;
      } else {
        kept[name] = rawEntry;
      }
    }
    if (containerChanged) {
      changed = true;
      if (Object.keys(kept).length > 0 || !removeEmptyContainers) expected[containerKey] = kept;
      else delete expected[containerKey];
    }
  }

  // Scrub top-level `env` in settings files
  if ('env' in expected) {
    if (!isRecord(expected.env)) return { kind: 'refuse', reason: 'invalid_container_shape' };
    if (scrubPlainEnv(expected, removeEmptyContainers)) changed = true;
  }

  // Strict hook filtering (never drop non-array keys or empty containers)
  for (const hookKey of hookKeys) {
    if (!(hookKey in expected)) continue;
    const hooksVal = expected[hookKey];
    if (!isRecord(hooksVal)) return { kind: 'refuse', reason: 'invalid_container_shape' };
    const stripped = stripHooksMapStrict(hooksVal);
    if (stripped.kind === 'refuse') return stripped;
    if (stripped.removedAny) {
      changed = true;
      if (Object.keys(stripped.hooks).length > 0) expected[hookKey] = stripped.hooks;
      else delete expected[hookKey];
    }
  }

  return { kind: 'ok', expected, changed };
}

function sanitizeJsoncSessionConfig(relPath: string, content: string): SessionConfigFilterResult {
  if (content.replace(/^\uFEFF/, '').trim() === '') return { kind: 'unchanged' };

  const initialRoot = parseJsoncObject(content);
  if (!initialRoot) return { kind: 'refuse', reason: 'invalid_jsonc' };
  if (hasAnyDuplicateKey(initialRoot)) return { kind: 'refuse', reason: 'duplicate_key' };

  // Validate managed container shapes up front (fail closed on malformed containers).
  for (const key of ['mcpServers', 'mcp_servers', 'env', 'hooks', ANTIGRAVITY_STATUS_HOOK_NAME] as const) {
    const found = findMember(initialRoot, key);
    if (!found) continue;
    if (found.member.value.kind !== 'object') return { kind: 'refuse', reason: 'invalid_container_shape' };
  }

  const initialPlain = toPlain(initialRoot);
  if (!isRecord(initialPlain)) return { kind: 'refuse', reason: 'invalid_jsonc' };

  const hookKeys = matchesSuffix(relPath, '.agents/hooks.json') ? [ANTIGRAVITY_STATUS_HOOK_NAME, 'hooks'] : ['hooks'];
  const reference = filterPlainSessionConfig(initialPlain, hookKeys, false);
  if (reference.kind === 'refuse') return reference;
  if (!reference.changed) return { kind: 'unchanged' };

  // Iteratively strip app-managed MCP server entries, literal runtime fields, and hooks by span.
  let current = content;
  for (;;) {
    const root = parseJsoncObject(current);
    if (!root) return { kind: 'refuse', reason: 'jsonc_edit_failed' };

    let next = removeFirstRuntimeField(current, root, false);
    if (next === null) {
      for (const hookKey of hookKeys) {
        next = removeFirstClubhouseHook(current, root, hookKey);
        if (next !== null) break;
      }
    }
    if (next === null) break;
    if (next.length >= current.length) return { kind: 'refuse', reason: 'jsonc_edit_failed' };
    current = next;
  }

  // Fail closed: re-parse JSONC and verify exact semantic equivalence across MCP, env/headers, and hooks.
  const finalRoot = parseJsoncObject(current);
  if (!finalRoot || hasAnyDuplicateKey(finalRoot) || !deepJsonEqual(toPlain(finalRoot), reference.expected)) {
    return { kind: 'refuse', reason: 'jsonc_edit_failed' };
  }

  if (!hasJsoncComments(current) && isEmptySessionConfigSkeleton(relPath, current)) {
    return { kind: 'omit' };
  }
  return { kind: 'replace', content: current };
}

// ── Strict JSON sanitization ──────────────────────────────────────────────

function sanitizeStrictJsonSessionConfig(relPath: string, content: string): SessionConfigFilterResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    // telemetry-exempt: invalid JSON is returned as a refuse result the caller handles
    return { kind: 'refuse', reason: 'invalid_json' };
  }
  if (!isRecord(parsed)) return { kind: 'refuse', reason: 'unsupported_json_root' };
  let astRoot: JsoncNode;
  try {
    astRoot = parseJsonc(content);
  } catch {
    // telemetry-exempt: invalid JSONC is returned as a refuse result the caller handles
    return { kind: 'refuse', reason: 'invalid_json' };
  }
  if (astRoot.kind !== 'object') return { kind: 'refuse', reason: 'unsupported_json_root' };
  if (hasAnyDuplicateKey(astRoot)) return { kind: 'refuse', reason: 'duplicate_key' };

  const reference = filterPlainSessionConfig(parsed, ['hooks'], true);
  if (reference.kind === 'refuse') return reference;
  if (!reference.changed) return { kind: 'unchanged' };

  const { expected } = reference;
  const keys = Object.keys(expected);
  if (keys.length === 0) return { kind: 'omit' };
  if (matchesSuffix(relPath, '.github/hooks/hooks.json') && keys.length === 1 && keys[0] === 'version' && expected.version === 1) {
    return { kind: 'omit' };
  }

  let edited = content;
  for (;;) {
    const root = parseJsoncObject(edited);
    if (!root) return { kind: 'refuse', reason: 'json_edit_failed' };
    const next = removeFirstRuntimeField(edited, root, true)
      ?? removeFirstClubhouseHook(edited, root, 'hooks');
    if (next === null) break;
    if (next.length >= edited.length) return { kind: 'refuse', reason: 'json_edit_failed' };
    edited = next;
  }

  // Fail closed: re-parse strict JSON and verify exact semantic equivalence against the reference filter.
  let reparsed: unknown;
  try {
    reparsed = JSON.parse(edited);
  } catch {
    // telemetry-exempt: parse failure triggers fail-closed refusal without leaking config contents.
    return { kind: 'refuse', reason: 'json_edit_failed' };
  }
  const verifiedAst = parseJsoncObject(edited);
  if (!verifiedAst || hasAnyDuplicateKey(verifiedAst) || !deepJsonEqual(reparsed, expected)) {
    return { kind: 'refuse', reason: 'json_edit_failed' };
  }

  return { kind: 'replace', content: edited };
}

// ── Structural TOML sanitization (Codex) ──────────────────────────────────

interface TextEdit {
  start: number;
  end: number;
  replacement: string;
}

function tomlKeyParts(key: AST.TOMLKey): string[] {
  return key.keys.map((part) => (part.type === 'TOMLBare' ? part.name : part.value));
}

function lineRemovalRange(text: string, range: [number, number]): [number, number] {
  let a = range[0];
  while (a > 0 && (text[a - 1] === ' ' || text[a - 1] === '\t')) a--;
  let b = range[1];
  while (b < text.length && (text[b] === ' ' || text[b] === '\t')) b++;
  if (text[b] === '#') {
    while (b < text.length && text[b] !== '\r' && text[b] !== '\n') b++;
  }
  if (text[b] === '\r' && text[b + 1] === '\n') b += 2;
  else if (text[b] === '\n') b += 1;
  return [a, b];
}

function isLiteralTomlSessionKeyValue(fullPath: (string | number)[], node: AST.TOMLKeyValue): boolean {
  const lastKey = fullPath[fullPath.length - 1];
  if (typeof lastKey !== 'string') return false;
  const parentKey = fullPath.slice(0, -1).reverse().find((seg): seg is string => typeof seg === 'string') ?? '';
  let value: unknown;
  try { value = getStaticTOMLValue(node.value); }
  catch { /* telemetry-exempt: a non-static TOML value is not a literal session value */ return false; }

  return isLiteralSessionValue(lastKey, parentKey, value);
}

function isBridgePath(fullPath: (string | number)[], bridgeNames: ReadonlySet<string>): boolean {
  return fullPath.length >= 2
    && fullPath[0] === 'mcp_servers'
    && typeof fullPath[1] === 'string'
    && bridgeNames.has(fullPath[1]);
}

/** Rewrite an inline table recursively, returning replacement text if anything inside changed. */
function rewriteInlineTable(
  text: string,
  inline: AST.TOMLInlineTable,
  prefix: (string | number)[],
  bridgeNames: ReadonlySet<string>,
): { changed: boolean; text: string } {
  let changed = false;
  const kept: string[] = [];

  for (const child of inline.body) {
    const full = [...prefix, ...tomlKeyParts(child.key)];
    if (isBridgePath(full, bridgeNames) || isLiteralTomlSessionKeyValue(full, child)) {
      changed = true;
      continue;
    }
    if (child.value.type === 'TOMLInlineTable') {
      const nested = rewriteInlineTable(text, child.value, full, bridgeNames);
      if (nested.changed) {
        changed = true;
        kept.push(`${text.slice(child.range[0], child.value.range[0])}${nested.text}`);
        continue;
      }
    }
    kept.push(text.slice(child.range[0], child.range[1]));
  }

  return { changed, text: kept.length ? `{ ${kept.join(', ')} }` : '{}' };
}

function hasAnyRemainingSessionMaterialToml(doc: TomlTable): boolean {
  if (isPlainTable(doc.mcp_servers) && Object.values(doc.mcp_servers).some(isAppManagedMcpEntry)) return true;
  const walk = (obj: unknown, parentKey: string): boolean => {
    if (Array.isArray(obj)) return obj.some((item) => walk(item, parentKey));
    if (!isPlainTable(obj)) return false;
    for (const [k, v] of Object.entries(obj)) {
      if (isLiteralSessionValue(k, parentKey, v) || walk(v, k)) return true;
    }
    return false;
  };
  return walk(doc, '');
}

/** The file as both parsers read it, or null when either can't. */
function parseToml(content: string): { doc: TomlTable; ast: AST.TOMLProgram } | null {
  try {
    return { doc: parseNativeToml(content, { integersAsBigInt: 'asNeeded' }), ast: parseTOML(content, { tomlVersion: '1.0.0' }) };
  } catch {
    // telemetry-exempt: unparseable TOML is returned as null for the caller to refuse
    return null;
  }
}

const isEmptyToml = ({ doc, ast }: { doc: TomlTable; ast: AST.TOMLProgram }) => Object.keys(doc).length === 0 && ast.comments.length === 0;

function sanitizeTomlSessionConfig(content: string): SessionConfigFilterResult {
  const parsed = parseToml(content);
  if (!parsed) return { kind: 'refuse', reason: 'invalid_toml' };
  const { doc: nativeDoc, ast } = parsed;

  const bridgeNames = new Set<string>();
  if ('mcp_servers' in nativeDoc) {
    if (!isPlainTable(nativeDoc.mcp_servers)) return { kind: 'refuse', reason: 'invalid_mcp_servers' };
    for (const [name, serverVal] of Object.entries(nativeDoc.mcp_servers)) {
      if (isAppManagedMcpEntry(serverVal)) bridgeNames.add(name);
    }
  }

  const edits: TextEdit[] = [];

  const cutLines = (range: [number, number]) => {
    const [start, end] = lineRemovalRange(content, range);
    edits.push({ start, end, replacement: '' });
  };

  const handleKeyValue = (kv: AST.TOMLKeyValue, prefix: (string | number)[]): boolean => {
    const full = [...prefix, ...tomlKeyParts(kv.key)];
    if (isBridgePath(full, bridgeNames) || isLiteralTomlSessionKeyValue(full, kv)) {
      cutLines(kv.range);
      return true;
    }
    if (kv.value.type === 'TOMLInlineTable') {
      const rewritten = rewriteInlineTable(content, kv.value, full, bridgeNames);
      if (rewritten.changed) {
        if (rewritten.text === '{}' && full.length === 1 && full[0] === 'mcp_servers') {
          cutLines(kv.range);
          return true;
        }
        edits.push({ start: kv.value.range[0], end: kv.value.range[1], replacement: rewritten.text });
      }
    }
    return false;
  };

  for (const entry of ast.body[0].body) {
    if (entry.type === 'TOMLTable') {
      if (isBridgePath(entry.resolvedKey, bridgeNames)) {
        cutLines(entry.range);
        continue;
      }
      const removed = entry.body.filter((child) => handleKeyValue(child, entry.resolvedKey));
      // If we emptied a `[mcp_servers]` container table by removing bridge keys, drop the empty header too.
      if (removed.length > 0 && removed.length === entry.body.length && entry.resolvedKey.length === 1 && entry.resolvedKey[0] === 'mcp_servers') {
        // Replace individual child edits with removing the whole table range.
        while (edits.length && edits[edits.length - 1].start >= entry.range[0]) edits.pop();
        cutLines(entry.range);
      }
    } else if (entry.type === 'TOMLKeyValue') {
      handleKeyValue(entry, []);
    }
  }

  if (edits.length === 0) {
    if (hasAnyRemainingSessionMaterialToml(nativeDoc)) {
      return { kind: 'refuse', reason: 'toml_unsupported_session_shape' };
    }
    return { kind: 'unchanged' };
  }

  // Apply non-overlapping edits in reverse offset order.
  edits.sort((a, b) => a.start - b.start);
  for (let i = 1; i < edits.length; i++) {
    if (edits[i].start < edits[i - 1].end) return { kind: 'refuse', reason: 'toml_edit_overlap' };
  }
  let edited = content;
  for (let i = edits.length - 1; i >= 0; i--) {
    const e = edits[i];
    edited = edited.slice(0, e.start) + e.replacement + edited.slice(e.end);
  }

  // Collapse runs of 3+ blank lines while preserving CRLF vs LF.
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const collapsed = edited
    .replace(/(?:\r?\n){3,}/g, `${eol}${eol}`)
    .replace(/^(?:\r?\n)+/, '');

  const verified = parseToml(collapsed);
  if (!verified) return { kind: 'refuse', reason: 'toml_edit_failed' };
  if (hasAnyRemainingSessionMaterialToml(verified.doc)) return { kind: 'refuse', reason: 'toml_edit_incomplete' };
  if (isEmptyToml(verified)) return { kind: 'omit' };

  const trimmedEnd = collapsed.replace(/(?:\r?\n)+$/, '');
  return { kind: 'replace', content: `${trimmedEnd}${eol}` };
}

// ── Public API ────────────────────────────────────────────────────────────

/**
 * Filter Clubhouse-generated session config from `content` at `relPath`.
 * Returns `unchanged` when no app-managed entries are present, `omit` when
 * the file was wholly generated by Clubhouse, `replace` with only user-authored
 * content, or `refuse` when malformed/over-bound/ambiguous.
 */
export function sanitizeSessionConfig(relPath: string, content: string): SessionConfigFilterResult {
  if (!isSessionConfigPath(relPath)) return { kind: 'unchanged' };
  if (Buffer.byteLength(content, 'utf8') > MAX_SESSION_CONFIG_BYTES) {
    return { kind: 'refuse', reason: 'session_config_too_large' };
  }
  if (isTomlConfigPath(relPath)) {
    return sanitizeTomlSessionConfig(content);
  }
  if (isAntigravityJsoncPath(relPath)) {
    return sanitizeJsoncSessionConfig(relPath, content);
  }
  return sanitizeStrictJsonSessionConfig(relPath, content);
}

/**
 * Whether `content` at `relPath` is an empty skeleton with no user-authored
 * servers, hooks, or settings. Used for HEAD reconciliation on omit.
 */
export function isEmptySessionConfigSkeleton(relPath: string, content: string): boolean {
  if (!isSessionConfigPath(relPath)) return false;
  if (Buffer.byteLength(content, 'utf8') > MAX_SESSION_CONFIG_BYTES) return false;

  if (isTomlConfigPath(relPath)) {
    const toml = parseToml(content);
    return !!toml && isEmptyToml(toml);
  }

  if (hasJsoncComments(content)) return false;

  if (isAntigravityJsoncPath(relPath) && content.replace(/^\uFEFF/, '').trim() === '') {
    return true;
  }

  let parsed: unknown;
  try {
    const node = parseJsonc(content);
    if (node.kind !== 'object' || hasAnyDuplicateKey(node)) return false;
    parsed = toPlain(node);
  } catch {
    // telemetry-exempt: unparseable JSONC is not an empty session config
    return false;
  }
  if (!isRecord(parsed)) return false;

  const keys = Object.keys(parsed);
  if (keys.length === 0) return true;

  const isEmptyRecord = (value: unknown) => isRecord(value) && Object.keys(value).length === 0;
  if (matchesSuffix(relPath, '.github/hooks/hooks.json')) {
    return keys.every((key) => (key === 'version' ? parsed.version === 1 : key === 'hooks' && isEmptyRecord(parsed.hooks)));
  }
  const [only] = keys;
  return keys.length === 1 && (only === 'mcpServers' || only === 'mcp_servers' || only === 'hooks') && isEmptyRecord(parsed[only]);
}

function canonicalJsonNode(text: string, node: JsoncNode): string {
  if (node.kind === 'array') {
    return `[${node.items.map((item) => canonicalJsonNode(text, item)).join(',')}]`;
  }
  if (node.kind === 'object') {
    const sorted = [...node.members].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    return `{${sorted.map((m) => `${JSON.stringify(m.key)}:${canonicalJsonNode(text, m.value)}`).join(',')}}`;
  }
  if (typeof node.value === 'number') {
    return text.slice(node.start, node.end);
  }
  return JSON.stringify(node.value);
}

/** Canonical sorted-key JSON representation, or null if invalid, commented, or has duplicate keys. */
export function canonicalJsonText(text: string): string | null {
  if (hasJsoncComments(text)) return null;
  try {
    const node = parseJsonc(text);
    if (hasAnyDuplicateKey(node)) return null;
    return canonicalJsonNode(text, node);
  } catch {
    // telemetry-exempt: unparseable JSONC has no canonical form; the caller handles null
    return null;
  }
}

/** Strict size, NUL-byte, and UTF-8 check for a session config's raw bytes or text. */
export function decodeSessionConfigBuffer(raw: Buffer | string): { ok: true; text: string } | { ok: false; reason: string } {
  if (Buffer.byteLength(raw, 'utf8') > MAX_SESSION_CONFIG_BYTES) {
    return { ok: false, reason: 'session_config_too_large' };
  }
  if (raw.includes('\0')) {
    return { ok: false, reason: 'session_config_binary' };
  }
  if (typeof raw === 'string') return { ok: true, text: raw };
  try {
    return { ok: true, text: new TextDecoder('utf-8', { fatal: true }).decode(raw) };
  } catch {
    // telemetry-exempt: invalid UTF-8 is returned as a typed refusal
    return { ok: false, reason: 'session_config_invalid_utf8' };
  }
}

/** Decode and filter one side (`null` = absent) of a session config file, failing closed on any ambiguity. */
export function filterSessionConfigSide(relPath: string, raw: Buffer | string | null): SessionConfigSideResult {
  if (raw === null) return { kind: 'absent' };
  const decoded = decodeSessionConfigBuffer(raw);
  if (decoded.ok === false) return { kind: 'refuse', reason: decoded.reason };
  const filtered = sanitizeSessionConfig(relPath, decoded.text);
  return filtered.kind === 'unchanged' ? { kind: 'unchanged', content: decoded.text } : filtered;
}

/** `filterSessionConfigSide`, throwing instead of refusing. The error names `errorPath`. */
export function filterSessionConfigSideOrThrow(
  relPath: string,
  raw: Buffer | string | null,
  errorPath = relPath,
): Exclude<SessionConfigSideResult, { kind: 'refuse' }> {
  const side = filterSessionConfigSide(relPath, raw);
  if (side.kind === 'refuse') throw new SessionConfigRefusalError(side.reason, errorPath);
  return side;
}

function isEquivalentSessionConfigText(relPath: string, a: string, b: string): boolean {
  if (a === b) return true;
  if (isTomlConfigPath(relPath)) {
    return a.replace(/(?:\r?\n)+$/, '') === b.replace(/(?:\r?\n)+$/, '');
  }
  const canonA = canonicalJsonText(a);
  const canonB = canonicalJsonText(b);
  return canonA !== null && canonA === canonB;
}

/**
 * Filter and reconcile a `(before, after)` pair for a session config path.
 * Fails closed (`refuse`) if either side cannot be classified safely.
 * Preserves tracked empty skeletons and avoids spurious formatting diffs when
 * removing Clubhouse entries leaves content equivalent to the clean base.
 */
export function reconcileSessionConfigDiff(
  relPath: string,
  beforeRaw: Buffer | string | null,
  afterRaw: Buffer | string | null,
): SessionConfigDiffResult {
  const before = filterSessionConfigSide(relPath, beforeRaw);
  if (before.kind === 'refuse') return before;
  const after = filterSessionConfigSide(relPath, afterRaw);
  if (after.kind === 'refuse') return after;

  let beforePresent = before.kind === 'unchanged' || before.kind === 'replace';
  let original = beforePresent ? (before as { content: string }).content : '';

  let afterPresent = false;
  let modified = '';

  if (after.kind === 'omit') {
    if (before.kind === 'unchanged' && isEmptySessionConfigSkeleton(relPath, original)) {
      afterPresent = true;
      modified = original;
    }
  } else if (after.kind === 'unchanged') {
    afterPresent = true;
    modified = after.content;
    if (before.kind === 'replace' && isEquivalentSessionConfigText(relPath, original, modified)) {
      original = modified;
    }
  } else if (after.kind === 'replace') {
    afterPresent = true;
    modified = beforePresent && isEquivalentSessionConfigText(relPath, original, after.content) ? original : after.content;
  }

  // Also check if before was omit while after was a clean empty skeleton (reverse direction)
  if (!beforePresent && before.kind === 'omit' && afterPresent && after.kind === 'unchanged' && isEmptySessionConfigSkeleton(relPath, modified)) {
    beforePresent = true;
    original = modified;
  }

  const changed = beforePresent !== afterPresent || original !== modified;
  return { kind: 'ok', original, modified, beforePresent, afterPresent, changed };
}

/** `reconcileSessionConfigDiff`, throwing instead of refusing. */
export function reconcileSessionConfigDiffOrThrow(
  relPath: string,
  beforeRaw: Buffer | string | null,
  afterRaw: Buffer | string | null,
): Extract<SessionConfigDiffResult, { kind: 'ok' }> {
  const diff = reconcileSessionConfigDiff(relPath, beforeRaw, afterRaw);
  if (diff.kind === 'refuse') throw new SessionConfigRefusalError(diff.reason, relPath);
  return diff;
}
