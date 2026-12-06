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
  parseJsonc,
  toPlain,
  type JsoncMember,
  type JsoncNode,
} from '../orchestrators/antigravity/profile-reads';
import { isCopilotClubhouseHookEntry } from '../orchestrators/copilot-hooks-document';
import { isClubhouseHookCommand } from './clubhouse-owned-files';
import { ANTIGRAVITY_STATUS_HOOK_NAME } from '../../shared/providers/antigravity';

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
  session_config_conflicted: 'Resolve the merge conflict in the session config file before retrying.',
  session_config_renamed: 'Remove generated Clubhouse entries from the renamed config file before saving.',
  session_config_in_unpushed_commit: 'Amend or drop the unpushed commit containing generated Clubhouse session config before pushing.',
  session_config_diff_too_large: 'Reduce the size of changes in the session config file before retrying.',
  session_config_unreadable: 'Check permissions for the session config file and retry.',
  session_config_git_read_failed: 'Check the git repository state for the session config file and retry.',
};

/** Plain-English guidance for a session config refusal reason (never leaks content or raw codes). */
export function sessionConfigRefusalMessage(reason: string, relPath?: string): string {
  const instruction = SESSION_CONFIG_REFUSAL_INSTRUCTIONS[reason]
    ?? 'Inspect, fix, or remove the session config file before retrying.';
  const target = relPath ? ` "${normalizeSessionConfigPath(relPath)}"` : '';
  return `Cannot process session config${target}. ${instruction}`;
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

/** Normalize POSIX/Windows relative paths (collapsing `.`, `..`, `//`, and `\`). */
export function normalizeSessionConfigPath(relPath: string): string {
  const posix = relPath.replace(/\\/g, '/');
  const normalized = path.posix.normalize(posix);
  return normalized.replace(/^\/+/, '').replace(/\/+$/, '');
}

function normalizeRelPath(relPath: string): string {
  return normalizeSessionConfigPath(relPath);
}

function matchesSuffix(relPath: string, suffix: string): boolean {
  const normalized = normalizeRelPath(relPath).toLowerCase();
  const target = suffix.toLowerCase();
  return normalized === target || normalized.endsWith(`/${target}`);
}

/** Whether `relPath` is a provider config file Clubhouse may write per session (case-insensitive). */
export function isSessionConfigPath(relPath: string): boolean {
  const normalized = normalizeRelPath(relPath).toLowerCase();
  return SESSION_CONFIG_FILES_LOWER.some((file) => normalized === file || normalized.endsWith(`/${file}`));
}

function isTomlConfigPath(relPath: string): boolean {
  return normalizeRelPath(relPath).toLowerCase().endsWith('.toml');
}

function isAntigravityJsoncPath(relPath: string): boolean {
  return matchesSuffix(relPath, '.agents/mcp_config.json') || matchesSuffix(relPath, '.agents/hooks.json');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isPlainTable(value: unknown): value is TomlTable {
  if (!isRecord(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOnlyKeys(obj: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(obj).every((key) => allowed.includes(key));
}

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

  if (isLoopbackMcpUrl(entry.url) || isLoopbackMcpUrl(entry.serverUrl)) {
    if (
      hasSessionHeaderKey(entry.headers)
      || hasSessionHeaderKey(entry.headersFromEnv)
      || hasSessionHeaderKey(entry.http_headers)
      || hasSessionHeaderKey(entry.env_http_headers)
    ) {
      return true;
    }
  }

  return false;
}

function isLiteralEnvValue(value: unknown): boolean {
  return !isEnvReference(value);
}

function isLiteralEnvMappingValue(value: unknown): boolean {
  if (typeof value !== 'string') return true;
  return !ENV_VAR_NAME_RE.test(value) && !isEnvReference(value);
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

function isStrictClubhouseHookEntry(entry: unknown): boolean {
  if (!isRecord(entry)) return false;
  if (isCopilotClubhouseHookEntry(entry)) return true;
  const kind = entry.type ?? 'command';
  if (kind !== 'command') return false;

  if ('bash' in entry) {
    return hasOnlyKeys(entry, ['type', 'bash', 'timeoutSec'])
      && typeof entry.bash === 'string'
      && isStrictHookCommand(entry.bash);
  }
  if ('powershell' in entry) {
    return hasOnlyKeys(entry, ['type', 'powershell', 'timeoutSec'])
      && typeof entry.powershell === 'string'
      && isStrictPowerShellHookCommand(entry.powershell);
  }
  if ('exec' in entry) {
    return hasOnlyKeys(entry, ['type', 'exec', 'args', 'timeoutSec'])
      && typeof entry.exec === 'string'
      && isStrictExecHook(entry.exec, entry.args);
  }
  return hasOnlyKeys(entry, ['type', 'command', 'async', 'timeout'])
    && typeof entry.command === 'string'
    && isStrictHookCommand(entry.command);
}

function stringHasUnrecognizedCallback(text: string): boolean {
  if (LITERAL_HEADER_RE.test(text) || LITERAL_ENV_ASSIGN_RE.test(text)) return true;
  if (LOOPBACK_HOOK_SUBSTRING_RE.test(text) && /X-Clubhouse-Nonce|CLUBHOUSE_HOOK_NONCE/i.test(text)) return true;
  return false;
}

function hookHasUnrecognizedCallback(entry: unknown): boolean {
  if (!isRecord(entry)) return false;
  for (const field of ['command', 'bash', 'powershell', 'exec'] as const) {
    const val = entry[field];
    if (typeof val === 'string' && stringHasUnrecognizedCallback(val)) return true;
  }
  if (Array.isArray(entry.args)) {
    for (const arg of entry.args) {
      if (typeof arg === 'string' && stringHasUnrecognizedCallback(arg)) return true;
    }
  }
  if (isRecord(entry.headers)) {
    for (const [k, v] of Object.entries(entry.headers)) {
      if (k.toLowerCase() === SESSION_HEADER_KEY && isLiteralEnvValue(v)) return true;
    }
  }
  if (isRecord(entry.env) && CLUBHOUSE_NONCE_ENV in entry.env && isLiteralEnvValue(entry.env[CLUBHOUSE_NONCE_ENV])) {
    return true;
  }
  return false;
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
    if (entries.length === 0) {
      cleaned[eventKey] = entries;
      continue;
    }

    let eventRemovedAny = false;
    const kept: unknown[] = [];

    for (const entry of entries) {
      if (isRecord(entry) && Array.isArray(entry.hooks)) {
        if (entry.hooks.length === 0) {
          kept.push(entry);
          continue;
        }
        const userHooks: unknown[] = [];
        let groupRemoved = false;
        for (const hook of entry.hooks) {
          if (isStrictClubhouseHookEntry(hook)) {
            groupRemoved = true;
          } else {
            if (hookHasUnrecognizedCallback(hook)) {
              return { kind: 'refuse', reason: 'unrecognized_hook_callback' };
            }
            userHooks.push(hook);
          }
        }
        if (!groupRemoved) {
          kept.push(entry);
          continue;
        }
        eventRemovedAny = true;
        removedAny = true;
        const onlyAppGroup = userHooks.length === 0
          && hasOnlyKeys(entry, ['hooks', 'matcher'])
          && (entry.matcher === undefined || entry.matcher === '' || entry.matcher === '*');
        if (!onlyAppGroup) {
          kept.push({ ...entry, hooks: userHooks });
        }
      } else if (isStrictClubhouseHookEntry(entry)) {
        eventRemovedAny = true;
        removedAny = true;
      } else {
        if (hookHasUnrecognizedCallback(entry)) {
          return { kind: 'refuse', reason: 'unrecognized_hook_callback' };
        }
        kept.push(entry);
      }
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
  if (node.kind === 'array') {
    return node.items.some(hasAnyDuplicateKey);
  }
  return false;
}

function hasJsoncComments(text: string): boolean {
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  let inString = false;
  while (i < text.length) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') { i += 2; continue; }
      if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === '"') { inString = true; i++; continue; }
    if (ch === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) return true;
    i++;
  }
  return false;
}

/** Advance past whitespace and JSONC comments starting at `pos`. */
function skipJsoncTrivia(text: string, pos: number, limit: number): number {
  let i = pos;
  while (i < limit) {
    const c = text[i];
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n') { i++; continue; }
    if (c === '/' && text[i + 1] === '/') {
      while (i < limit && text[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      if (close < 0 || close + 2 > limit) return limit;
      i = close + 2;
      continue;
    }
    break;
  }
  return i;
}

function cutRanges(text: string, ranges: Array<[number, number]>): string {
  let out = text;
  for (const [a, b] of [...ranges].sort((x, y) => y[0] - x[0])) {
    out = out.slice(0, a) + out.slice(b);
  }
  return out;
}

/** CRLF-safe span removal for one member of a JSONC object, preserving surrounding comments. */
function jsoncMemberRemoval(text: string, obj: ObjectNode, index: number): Array<[number, number]> {
  const m = obj.members[index];
  let a = m.keyStart;
  let j = a;
  while (j > obj.start + 1 && (text[j - 1] === ' ' || text[j - 1] === '\t')) j--;
  if (j >= 2 && text[j - 2] === '\r' && text[j - 1] === '\n') a = j - 2;
  else if (j >= 1 && text[j - 1] === '\n') a = j - 1;

  const b = m.value.end;
  let k = b;
  while (text[k] === ' ' || text[k] === '\t') k++;
  if (text[k] === ',') return [[a, k + 1]];

  if (index > 0) {
    const commaPos = skipJsoncTrivia(text, obj.members[index - 1].value.end, a);
    if (text[commaPos] === ',') return [[commaPos, commaPos + 1], [a, b]];
  }
  return [[a, b]];
}

function findMember(obj: ObjectNode, key: string): { member: JsoncMember; index: number } | undefined {
  const index = obj.members.findIndex((m) => m.key === key);
  return index >= 0 ? { member: obj.members[index], index } : undefined;
}

function scrubJsoncEnvObject(text: string, envObj: ObjectNode): { text: string; changed: boolean } {
  const idx = envObj.members.findIndex((m) => m.key === CLUBHOUSE_NONCE_ENV && isLiteralEnvValue(toPlain(m.value)));
  if (idx < 0) return { text, changed: false };
  return { text: cutRanges(text, jsoncMemberRemoval(text, envObj, idx)), changed: true };
}

function scrubJsoncHeaderObject(
  text: string,
  headerObj: ObjectNode,
  mappingMode: boolean,
): { text: string; changed: boolean } {
  const idx = headerObj.members.findIndex((m) => {
    if (m.key.toLowerCase() !== SESSION_HEADER_KEY) return false;
    const plain = toPlain(m.value);
    return mappingMode ? isLiteralEnvMappingValue(plain) : isLiteralEnvValue(plain);
  });
  if (idx < 0) return { text, changed: false };
  return { text: cutRanges(text, jsoncMemberRemoval(text, headerObj, idx)), changed: true };
}

function sanitizeJsoncSessionConfig(relPath: string, content: string): SessionConfigFilterResult {
  if (content.replace(/^\uFEFF/, '').trim() === '') return { kind: 'unchanged' };

  let current = content;
  let changed = false;

  const parseRoot = (text: string): ObjectNode | null => {
    let root: JsoncNode;
    try { root = parseJsonc(text); }
    catch { return null; }
    return root.kind === 'object' ? root : null;
  };

  const initialRoot = parseRoot(current);
  if (!initialRoot) return { kind: 'refuse', reason: 'invalid_jsonc' };
  if (hasAnyDuplicateKey(initialRoot)) return { kind: 'refuse', reason: 'duplicate_key' };

  // Validate managed container shapes up front (fail closed on malformed containers).
  for (const key of ['mcpServers', 'mcp_servers', 'env', 'hooks', ANTIGRAVITY_STATUS_HOOK_NAME] as const) {
    const found = findMember(initialRoot, key);
    if (!found) continue;
    if (found.member.value.kind !== 'object') return { kind: 'refuse', reason: 'invalid_container_shape' };
  }

  // Iteratively strip app-managed MCP server entries and literal runtime fields by span.
  for (;;) {
    const root = parseRoot(current);
    if (!root) return { kind: 'refuse', reason: 'jsonc_edit_failed' };

    let stepApplied = false;

    for (const containerKey of ['mcpServers', 'mcp_servers'] as const) {
      const container = findMember(root, containerKey);
      if (!container || container.member.value.kind !== 'object') continue;
      const serversObj = container.member.value;

      for (let i = 0; i < serversObj.members.length; i++) {
        const serverMember = serversObj.members[i];
        const plain = toPlain(serverMember.value);
        if (isAppManagedMcpEntry(plain)) {
          current = cutRanges(current, jsoncMemberRemoval(current, serversObj, i));
          changed = true;
          stepApplied = true;
          break;
        }
        if (serverMember.value.kind === 'object') {
          const envMember = findMember(serverMember.value, 'env');
          if (envMember && envMember.member.value.kind === 'object') {
            const scrubbed = scrubJsoncEnvObject(current, envMember.member.value);
            if (scrubbed.changed) {
              current = scrubbed.text;
              changed = true;
              stepApplied = true;
              break;
            }
          }
          for (const [headerKey, mappingMode] of [
            ['headers', false],
            ['http_headers', false],
            ['headersFromEnv', true],
            ['env_http_headers', true],
          ] as const) {
            const hm = findMember(serverMember.value, headerKey);
            if (hm && hm.member.value.kind === 'object') {
              const scrubbed = scrubJsoncHeaderObject(current, hm.member.value, mappingMode);
              if (scrubbed.changed) {
                current = scrubbed.text;
                changed = true;
                stepApplied = true;
                break;
              }
            }
          }
          if (stepApplied) break;
        }
      }
      if (stepApplied) break;
    }

    if (stepApplied) continue;

    // Top-level `env` literal scrubbing
    const topEnv = findMember(root, 'env');
    if (topEnv && topEnv.member.value.kind === 'object') {
      const scrubbed = scrubJsoncEnvObject(current, topEnv.member.value);
      if (scrubbed.changed) {
        current = scrubbed.text;
        changed = true;
        continue;
      }
    }

    break;
  }

  // Handle hooks in `.agents/hooks.json` (and any top-level `hooks` object).
  for (const hookKey of matchesSuffix(relPath, '.agents/hooks.json') ? [ANTIGRAVITY_STATUS_HOOK_NAME, 'hooks'] : ['hooks']) {
    const root = parseRoot(current);
    if (!root) return { kind: 'refuse', reason: 'jsonc_edit_failed' };
    const found = findMember(root, hookKey);
    if (!found || found.member.value.kind !== 'object') continue;
    const plain = toPlain(found.member.value);
    if (!isRecord(plain)) return { kind: 'refuse', reason: 'invalid_container_shape' };
    const stripped = stripHooksMapStrict(plain);
    if (stripped.kind === 'refuse') return stripped;
    if (!stripped.removedAny) continue;

    changed = true;
    if (Object.keys(stripped.hooks).length === 0) {
      current = cutRanges(current, jsoncMemberRemoval(current, root, found.index));
    } else {
      const replacement = JSON.stringify(stripped.hooks, null, 2);
      current = current.slice(0, found.member.value.start) + replacement + current.slice(found.member.value.end);
    }
  }

  if (!changed) return { kind: 'unchanged' };

  const finalRoot = parseRoot(current);
  if (!finalRoot) return { kind: 'refuse', reason: 'jsonc_edit_failed' };

  if (!hasJsoncComments(current) && isEmptySessionConfigSkeleton(relPath, current)) {
    return { kind: 'omit' };
  }
  return { kind: 'replace', content: current };
}

// ── Strict JSON sanitization ──────────────────────────────────────────────

function scrubPlainRuntimeFields(entry: Record<string, unknown>): { entry: Record<string, unknown>; changed: boolean } {
  let changed = false;
  const copy: Record<string, unknown> = { ...entry };

  if (isRecord(copy.env)) {
    const envCopy = { ...copy.env };
    if (CLUBHOUSE_NONCE_ENV in envCopy && isLiteralEnvValue(envCopy[CLUBHOUSE_NONCE_ENV])) {
      delete envCopy[CLUBHOUSE_NONCE_ENV];
      changed = true;
      if (Object.keys(envCopy).length > 0) copy.env = envCopy;
      else delete copy.env;
    }
  }

  for (const [headerKey, mappingMode] of [
    ['headers', false],
    ['http_headers', false],
    ['headersFromEnv', true],
    ['env_http_headers', true],
  ] as const) {
    const headerVal = copy[headerKey];
    if (!isRecord(headerVal)) continue;
    const headerCopy = { ...headerVal };
    let fieldChanged = false;
    for (const [k, v] of Object.entries(headerCopy)) {
      if (k.toLowerCase() !== SESSION_HEADER_KEY) continue;
      if (mappingMode ? isLiteralEnvMappingValue(v) : isLiteralEnvValue(v)) {
        delete headerCopy[k];
        fieldChanged = true;
      }
    }
    if (fieldChanged) {
      changed = true;
      if (Object.keys(headerCopy).length > 0) copy[headerKey] = headerCopy;
      else delete copy[headerKey];
    }
  }

  return { entry: changed ? copy : entry, changed };
}

function sanitizeStrictJsonSessionConfig(relPath: string, content: string): SessionConfigFilterResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { kind: 'refuse', reason: 'invalid_json' };
  }
  if (!isRecord(parsed)) return { kind: 'refuse', reason: 'unsupported_json_root' };
  let astRoot: JsoncNode;
  try {
    astRoot = parseJsonc(content);
  } catch {
    return { kind: 'refuse', reason: 'invalid_json' };
  }
  if (astRoot.kind !== 'object') return { kind: 'refuse', reason: 'unsupported_json_root' };
  if (hasAnyDuplicateKey(astRoot)) return { kind: 'refuse', reason: 'duplicate_key' };

  const current: Record<string, unknown> = { ...parsed };
  let changed = false;

  // Validate and filter MCP server containers
  for (const containerKey of ['mcpServers', 'mcp_servers'] as const) {
    if (!(containerKey in current)) continue;
    const servers = current[containerKey];
    if (!isRecord(servers)) return { kind: 'refuse', reason: 'invalid_container_shape' };

    let containerChanged = false;
    const kept: Record<string, unknown> = {};
    for (const [name, rawEntry] of Object.entries(servers)) {
      if (isAppManagedMcpEntry(rawEntry)) {
        containerChanged = true;
        continue;
      }
      if (isRecord(rawEntry)) {
        const scrubbed = scrubPlainRuntimeFields(rawEntry);
        if (scrubbed.changed) containerChanged = true;
        kept[name] = scrubbed.entry;
      } else {
        kept[name] = rawEntry;
      }
    }
    if (containerChanged) {
      changed = true;
      if (Object.keys(kept).length > 0) current[containerKey] = kept;
      else delete current[containerKey];
    }
  }

  // Scrub top-level `env` in settings files
  if ('env' in current) {
    if (!isRecord(current.env)) return { kind: 'refuse', reason: 'invalid_container_shape' };
    if (CLUBHOUSE_NONCE_ENV in current.env && isLiteralEnvValue(current.env[CLUBHOUSE_NONCE_ENV])) {
      const envCopy = { ...current.env };
      delete envCopy[CLUBHOUSE_NONCE_ENV];
      changed = true;
      if (Object.keys(envCopy).length > 0) current.env = envCopy;
      else delete current.env;
    }
  }

  // Strict hook filtering (never drop non-array keys or empty containers)
  if ('hooks' in current) {
    if (!isRecord(current.hooks)) return { kind: 'refuse', reason: 'invalid_container_shape' };
    const stripped = stripHooksMapStrict(current.hooks);
    if (stripped.kind === 'refuse') return stripped;
    if (stripped.removedAny) {
      changed = true;
      if (Object.keys(stripped.hooks).length > 0) current.hooks = stripped.hooks;
      else delete current.hooks;
    }
  }

  if (!changed) return { kind: 'unchanged' };

  const keys = Object.keys(current);
  if (keys.length === 0) return { kind: 'omit' };
  if (matchesSuffix(relPath, '.github/hooks/hooks.json') && keys.length === 1 && keys[0] === 'version' && current.version === 1) {
    return { kind: 'omit' };
  }

  return { kind: 'replace', content: `${JSON.stringify(current, null, 2)}\n` };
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
  let parentKey = '';
  for (let i = fullPath.length - 2; i >= 0; i--) {
    const seg = fullPath[i];
    if (typeof seg === 'string') {
      parentKey = seg;
      break;
    }
  }
  let value: unknown;
  try { value = getStaticTOMLValue(node.value); }
  catch { return false; }

  if (lastKey === CLUBHOUSE_NONCE_ENV) {
    return isLiteralEnvValue(value);
  }
  if (lastKey.toLowerCase() === SESSION_HEADER_KEY) {
    if (parentKey === 'headers' || parentKey === 'http_headers') return isLiteralEnvValue(value);
    if (parentKey === 'headersFromEnv' || parentKey === 'env_http_headers') return isLiteralEnvMappingValue(value);
  }
  return false;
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
    if (isBridgePath(full, bridgeNames)) {
      changed = true;
      continue;
    }
    if (isLiteralTomlSessionKeyValue(full, child)) {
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
  if ('mcp_servers' in doc && isPlainTable(doc.mcp_servers)) {
    for (const val of Object.values(doc.mcp_servers)) {
      if (isAppManagedMcpEntry(val)) return true;
    }
  }
  const walk = (obj: unknown, parentKey: string): boolean => {
    if (Array.isArray(obj)) return obj.some((item) => walk(item, parentKey));
    if (!isPlainTable(obj)) return false;
    for (const [k, v] of Object.entries(obj)) {
      if (k === CLUBHOUSE_NONCE_ENV && isLiteralEnvValue(v)) return true;
      if (k.toLowerCase() === SESSION_HEADER_KEY) {
        if ((parentKey === 'headers' || parentKey === 'http_headers') && isLiteralEnvValue(v)) return true;
        if ((parentKey === 'headersFromEnv' || parentKey === 'env_http_headers') && isLiteralEnvMappingValue(v)) return true;
      }
      if (walk(v, k)) return true;
    }
    return false;
  };
  return walk(doc, '');
}

function sanitizeTomlSessionConfig(content: string): SessionConfigFilterResult {
  let nativeDoc: TomlTable;
  try {
    nativeDoc = parseNativeToml(content, { integersAsBigInt: 'asNeeded' });
  } catch {
    return { kind: 'refuse', reason: 'invalid_toml' };
  }

  let ast: AST.TOMLProgram;
  try {
    ast = parseTOML(content, { tomlVersion: '1.0.0' });
  } catch {
    return { kind: 'refuse', reason: 'invalid_toml' };
  }

  const bridgeNames = new Set<string>();
  if ('mcp_servers' in nativeDoc) {
    if (!isPlainTable(nativeDoc.mcp_servers)) return { kind: 'refuse', reason: 'invalid_mcp_servers' };
    for (const [name, serverVal] of Object.entries(nativeDoc.mcp_servers)) {
      if (isPlainTable(serverVal) && isAppManagedMcpEntry(serverVal)) {
        bridgeNames.add(name);
      }
    }
  }

  const edits: TextEdit[] = [];

  const handleKeyValue = (kv: AST.TOMLKeyValue, prefix: (string | number)[]): boolean => {
    const full = [...prefix, ...tomlKeyParts(kv.key)];
    if (isBridgePath(full, bridgeNames)) {
      const [start, end] = lineRemovalRange(content, kv.range);
      edits.push({ start, end, replacement: '' });
      return true;
    }
    if (isLiteralTomlSessionKeyValue(full, kv)) {
      const [start, end] = lineRemovalRange(content, kv.range);
      edits.push({ start, end, replacement: '' });
      return true;
    }
    if (kv.value.type === 'TOMLInlineTable') {
      const rewritten = rewriteInlineTable(content, kv.value, full, bridgeNames);
      if (rewritten.changed) {
        if (rewritten.text === '{}' && full.length === 1 && full[0] === 'mcp_servers') {
          const [start, end] = lineRemovalRange(content, kv.range);
          edits.push({ start, end, replacement: '' });
          return true;
        }
        edits.push({ start: kv.value.range[0], end: kv.value.range[1], replacement: rewritten.text });
        return false;
      }
    }
    return false;
  };

  for (const entry of ast.body[0].body) {
    if (entry.type === 'TOMLTable') {
      if (isBridgePath(entry.resolvedKey, bridgeNames)) {
        const [start, end] = lineRemovalRange(content, entry.range);
        edits.push({ start, end, replacement: '' });
        continue;
      }
      let removedCount = 0;
      for (const child of entry.body) {
        if (handleKeyValue(child, entry.resolvedKey)) removedCount++;
      }
      // If we emptied a `[mcp_servers]` container table by removing bridge keys, drop the empty header too.
      if (
        removedCount > 0
        && removedCount === entry.body.length
        && entry.resolvedKey.length === 1
        && entry.resolvedKey[0] === 'mcp_servers'
      ) {
        // Replace individual child edits with removing the whole table range.
        while (edits.length && edits[edits.length - 1].start >= entry.range[0]) edits.pop();
        const [start, end] = lineRemovalRange(content, entry.range);
        edits.push({ start, end, replacement: '' });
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

  let verifiedNative: TomlTable;
  let verifiedAst: AST.TOMLProgram;
  try {
    verifiedNative = parseNativeToml(collapsed, { integersAsBigInt: 'asNeeded' });
    verifiedAst = parseTOML(collapsed, { tomlVersion: '1.0.0' });
  } catch {
    return { kind: 'refuse', reason: 'toml_edit_failed' };
  }

  if (hasAnyRemainingSessionMaterialToml(verifiedNative)) {
    return { kind: 'refuse', reason: 'toml_edit_incomplete' };
  }

  if (Object.keys(verifiedNative).length === 0 && verifiedAst.comments.length === 0) {
    return { kind: 'omit' };
  }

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
    try {
      const doc = parseNativeToml(content, { integersAsBigInt: 'asNeeded' });
      const ast = parseTOML(content, { tomlVersion: '1.0.0' });
      return Object.keys(doc).length === 0 && ast.comments.length === 0;
    } catch {
      return false;
    }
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
    return false;
  }
  if (!isRecord(parsed)) return false;

  const keys = Object.keys(parsed);
  if (keys.length === 0) return true;

  if (matchesSuffix(relPath, '.github/hooks/hooks.json')) {
    if (keys.every((k) => k === 'version' || k === 'hooks')) {
      if ('version' in parsed && parsed.version !== 1) return false;
      if ('hooks' in parsed && (!isRecord(parsed.hooks) || Object.keys(parsed.hooks).length > 0)) return false;
      return true;
    }
    return false;
  }

  if (keys.length === 1) {
    const [only] = keys;
    const val = parsed[only];
    if ((only === 'mcpServers' || only === 'mcp_servers' || only === 'hooks') && isRecord(val) && Object.keys(val).length === 0) {
      return true;
    }
  }

  return false;
}

/**
 * Safe boolean check for whether `content` at `relPath` contains any
 * Clubhouse-generated per-session config entries. Never returns or logs values.
 */
export function hasClubhouseSessionConfig(relPath: string, content: string): boolean {
  return sanitizeSessionConfig(relPath, content).kind !== 'unchanged';
}

function canonicalValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalValue).join(',')}]`;
  if (isRecord(value)) {
    const entries = Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalValue(v)}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

/** Canonical sorted-key JSON representation, or null if invalid, commented, or has duplicate keys. */
export function canonicalJsonText(text: string): string | null {
  if (hasJsoncComments(text)) return null;
  try {
    const node = parseJsonc(text);
    if (hasAnyDuplicateKey(node)) return null;
    return canonicalValue(toPlain(node));
  } catch {
    return null;
  }
}

/** Strict size, NUL-byte, and UTF-8 check for raw session config bytes. */
export function decodeSessionConfigBuffer(raw: Buffer): { ok: true; text: string } | { ok: false; reason: string } {
  if (raw.byteLength > MAX_SESSION_CONFIG_BYTES) {
    return { ok: false, reason: 'session_config_too_large' };
  }
  if (raw.includes(0)) {
    return { ok: false, reason: 'session_config_binary' };
  }
  try {
    return { ok: true, text: new TextDecoder('utf-8', { fatal: true }).decode(raw) };
  } catch {
    return { ok: false, reason: 'session_config_invalid_utf8' };
  }
}

/** Decode and filter one side (`null` = absent) of a session config file, failing closed on any ambiguity. */
export function filterSessionConfigSide(relPath: string, raw: Buffer | string | null): SessionConfigSideResult {
  if (raw === null) return { kind: 'absent' };
  let text: string;
  if (Buffer.isBuffer(raw)) {
    const decoded = decodeSessionConfigBuffer(raw);
    if (decoded.ok === false) return { kind: 'refuse', reason: decoded.reason };
    text = decoded.text;
  } else {
    if (Buffer.byteLength(raw, 'utf8') > MAX_SESSION_CONFIG_BYTES) {
      return { kind: 'refuse', reason: 'session_config_too_large' };
    }
    if (raw.includes('\0')) {
      return { kind: 'refuse', reason: 'session_config_binary' };
    }
    text = raw;
  }
  const filtered = sanitizeSessionConfig(relPath, text);
  if (filtered.kind === 'unchanged') return { kind: 'unchanged', content: text };
  return filtered;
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

  if (after.kind === 'absent') {
    afterPresent = false;
    modified = '';
  } else if (after.kind === 'omit') {
    if (beforePresent && before.kind === 'unchanged' && isEmptySessionConfigSkeleton(relPath, original)) {
      afterPresent = true;
      modified = original;
    } else {
      afterPresent = false;
      modified = '';
    }
  } else if (after.kind === 'unchanged') {
    afterPresent = true;
    modified = after.content;
    if (beforePresent && before.kind === 'replace' && isEquivalentSessionConfigText(relPath, original, modified)) {
      original = modified;
    }
  } else {
    // after.kind === 'replace'
    afterPresent = true;
    if (beforePresent && before.kind === 'unchanged' && isEquivalentSessionConfigText(relPath, original, after.content)) {
      modified = original;
    } else if (beforePresent && before.kind === 'replace' && isEquivalentSessionConfigText(relPath, original, after.content)) {
      modified = original;
    } else {
      modified = after.content;
    }
  }

  // Also check if before was omit while after was a clean empty skeleton (reverse direction)
  if (!beforePresent && before.kind === 'omit' && afterPresent && after.kind === 'unchanged' && isEmptySessionConfigSkeleton(relPath, modified)) {
    beforePresent = true;
    original = modified;
  }

  const changed = beforePresent !== afterPresent || original !== modified;
  return { kind: 'ok', original, modified, beforePresent, afterPresent, changed };
}
