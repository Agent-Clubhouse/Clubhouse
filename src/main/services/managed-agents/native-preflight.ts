/**
 * Session-scoped native executable-input launch preflight & isolation (#6004 Phase 1B-1).
 *
 * Before every managed agent start, restart, or resume (including after
 * `git pull` / `git checkout` while sleeping or running, and on the read-only
 * Codex provider-transition lane), inventories ambient loose/native executable
 * provider inputs in the worktree against the four-provider evidence matrix:
 *
 * - Hook ownership is validated strictly by exact structural grammar matching
 *   only Clubhouse-generated hook commands (never substring matching, and
 *   requiring EVERY handler in every nested group to match).
 * - Codex `.codex/config.toml` is inspected by a structural TOML parser
 *   covering bare/quoted/dotted keys, standard & array tables, inline tables,
 *   multiline strings, and comments — failing closed on malformed TOML.
 * - Antigravity `.agents/mcp_config.json` is structurally inspected against
 *   admitted/owned Clubhouse MCP definitions (failing closed on ambient
 *   tracked or unreviewed servers).
 * - Untracked standalone ambient executable artifacts are isolated into
 *   `backupRoot/isolated-native-inputs/` only when safe (`insideWithoutLinks`
 *   and proven untracked by git). Any isolation failure or incomplete removal
 *   fails CLOSED with `ManagedStartRefused('native_input_unisolated')`.
 *
 * Preview mode (`inspectNativeInputs`) and `assertNoAmbientNativeInputsSync`
 * are strictly read-only and never mutate the worktree.
 */
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import type {
  ManagedNativeInputFinding,
  ManagedNativeInputPreflightReport,
  ManagedPluginTargetProvider,
} from '../../../shared/managed-agents-types';
import type { McpServerDef } from '../../../shared/types';
import {
  ANTIGRAVITY_BRIDGE_SERVER_NAME,
  ANTIGRAVITY_PATHS,
  ANTIGRAVITY_PROVIDER_ID,
  ANTIGRAVITY_STATUS_HOOK_NAME,
} from '../../../shared/providers/antigravity';
import { appLog } from '../log-service';
import { assertRemoteManagementAuthority } from '../remote-management-authority';
import { isManagedStartRefused, ManagedStartRefused } from './start-refused';

const MAX_INSPECT_BYTES = 1024 * 1024;

export type NativeInputKind =
  | 'file'
  | 'dir-or-file'
  | 'non-empty-dir'
  | 'claude-settings'
  | 'claude-local-settings'
  | 'json-hooks'
  | 'github-hooks-dir'
  | 'codex-toml'
  | 'antigravity-hooks'
  | 'antigravity-mcp'
  | 'symlink-only';

export interface NativeInputMatrixEntry {
  provider: ManagedPluginTargetProvider;
  family: ManagedNativeInputFinding['family'];
  relativePath: string;
  kind: NativeInputKind;
  /** Whether an untracked copy may be moved to backupRoot to isolate the session. */
  isolatable: boolean;
  reloadResumeRule: 'recheck_every_launch_and_resume';
}

export interface NativePreflightOptions {
  /** Admitted managed MCP server definitions (by serverKey) for Antigravity workspace MCP validation. */
  admittedMcpServers?: Readonly<Record<string, McpServerDef>>;
  /**
   * When true, preserves legacy plugin-free Antigravity untracked user-authored
   * `.agents/mcp_config.json` merge semantics (#3793). Git-tracked files,
   * symlinks, and plugin-bearing setups ALWAYS strictly inspect `.agents/mcp_config.json`.
   */
  allowUntrackedAntigravityUserMcp?: boolean;
}

/**
 * Four-provider native executable-input evidence matrix (#6004 §6).
 * Covers unmanaged plugins, ambient hooks, loose MCP configs, and executable
 * config sections across Claude Code, Codex CLI, Copilot CLI, and Antigravity.
 */
export const NATIVE_INPUT_EVIDENCE_MATRIX: readonly NativeInputMatrixEntry[] = [
  // ── Claude Code ──
  { provider: 'claude-code', family: 'plugins', relativePath: '.claude-plugin', kind: 'dir-or-file', isolatable: true, reloadResumeRule: 'recheck_every_launch_and_resume' },
  { provider: 'claude-code', family: 'plugins', relativePath: '.claude/plugins', kind: 'non-empty-dir', isolatable: true, reloadResumeRule: 'recheck_every_launch_and_resume' },
  { provider: 'claude-code', family: 'hooks', relativePath: 'hooks/hooks.json', kind: 'file', isolatable: true, reloadResumeRule: 'recheck_every_launch_and_resume' },
  { provider: 'claude-code', family: 'hooks', relativePath: '.claude/hooks.json', kind: 'file', isolatable: true, reloadResumeRule: 'recheck_every_launch_and_resume' },
  { provider: 'claude-code', family: 'hooks', relativePath: '.claude/hooks', kind: 'non-empty-dir', isolatable: true, reloadResumeRule: 'recheck_every_launch_and_resume' },
  { provider: 'claude-code', family: 'config', relativePath: '.claude/settings.json', kind: 'claude-settings', isolatable: false, reloadResumeRule: 'recheck_every_launch_and_resume' },
  { provider: 'claude-code', family: 'config', relativePath: '.claude/settings.local.json', kind: 'claude-local-settings', isolatable: false, reloadResumeRule: 'recheck_every_launch_and_resume' },
  { provider: 'claude-code', family: 'mcp', relativePath: '.mcp.json', kind: 'symlink-only', isolatable: false, reloadResumeRule: 'recheck_every_launch_and_resume' },

  // ── Codex CLI ──
  { provider: 'codex-cli', family: 'plugins', relativePath: '.codex/plugins', kind: 'non-empty-dir', isolatable: true, reloadResumeRule: 'recheck_every_launch_and_resume' },
  { provider: 'codex-cli', family: 'plugins', relativePath: '.codex/plugins.json', kind: 'file', isolatable: true, reloadResumeRule: 'recheck_every_launch_and_resume' },
  { provider: 'codex-cli', family: 'plugins', relativePath: '.agents/plugins', kind: 'non-empty-dir', isolatable: true, reloadResumeRule: 'recheck_every_launch_and_resume' },
  { provider: 'codex-cli', family: 'plugins', relativePath: '.agent/plugins', kind: 'non-empty-dir', isolatable: true, reloadResumeRule: 'recheck_every_launch_and_resume' },
  { provider: 'codex-cli', family: 'plugins', relativePath: '_agents/plugins', kind: 'non-empty-dir', isolatable: true, reloadResumeRule: 'recheck_every_launch_and_resume' },
  { provider: 'codex-cli', family: 'plugins', relativePath: '_agent/plugins', kind: 'non-empty-dir', isolatable: true, reloadResumeRule: 'recheck_every_launch_and_resume' },
  { provider: 'codex-cli', family: 'plugins', relativePath: 'plugins.json', kind: 'file', isolatable: true, reloadResumeRule: 'recheck_every_launch_and_resume' },
  { provider: 'codex-cli', family: 'hooks', relativePath: '.codex/hooks.json', kind: 'json-hooks', isolatable: true, reloadResumeRule: 'recheck_every_launch_and_resume' },
  { provider: 'codex-cli', family: 'hooks', relativePath: '.codex/hooks', kind: 'non-empty-dir', isolatable: true, reloadResumeRule: 'recheck_every_launch_and_resume' },
  { provider: 'codex-cli', family: 'hooks', relativePath: 'hooks/hooks.json', kind: 'file', isolatable: true, reloadResumeRule: 'recheck_every_launch_and_resume' },
  { provider: 'codex-cli', family: 'config', relativePath: '.codex/config.toml', kind: 'codex-toml', isolatable: false, reloadResumeRule: 'recheck_every_launch_and_resume' },

  // ── Copilot CLI ──
  { provider: 'copilot-cli', family: 'plugins', relativePath: '.github/plugins', kind: 'non-empty-dir', isolatable: true, reloadResumeRule: 'recheck_every_launch_and_resume' },
  { provider: 'copilot-cli', family: 'plugins', relativePath: '.agents/plugins', kind: 'non-empty-dir', isolatable: true, reloadResumeRule: 'recheck_every_launch_and_resume' },
  { provider: 'copilot-cli', family: 'plugins', relativePath: 'plugins.json', kind: 'file', isolatable: true, reloadResumeRule: 'recheck_every_launch_and_resume' },
  { provider: 'copilot-cli', family: 'hooks', relativePath: '.github/hooks/hooks.json', kind: 'json-hooks', isolatable: true, reloadResumeRule: 'recheck_every_launch_and_resume' },
  { provider: 'copilot-cli', family: 'hooks', relativePath: '.github/hooks', kind: 'github-hooks-dir', isolatable: true, reloadResumeRule: 'recheck_every_launch_and_resume' },
  { provider: 'copilot-cli', family: 'hooks', relativePath: 'hooks/hooks.json', kind: 'file', isolatable: true, reloadResumeRule: 'recheck_every_launch_and_resume' },
  { provider: 'copilot-cli', family: 'mcp', relativePath: '.github/mcp.json', kind: 'symlink-only', isolatable: false, reloadResumeRule: 'recheck_every_launch_and_resume' },

  // ── Antigravity CLI ──
  { provider: ANTIGRAVITY_PROVIDER_ID, family: 'plugins', relativePath: '.agents/plugins', kind: 'non-empty-dir', isolatable: true, reloadResumeRule: 'recheck_every_launch_and_resume' },
  { provider: ANTIGRAVITY_PROVIDER_ID, family: 'plugins', relativePath: '.agent/plugins', kind: 'non-empty-dir', isolatable: true, reloadResumeRule: 'recheck_every_launch_and_resume' },
  { provider: ANTIGRAVITY_PROVIDER_ID, family: 'plugins', relativePath: '_agents/plugins', kind: 'non-empty-dir', isolatable: true, reloadResumeRule: 'recheck_every_launch_and_resume' },
  { provider: ANTIGRAVITY_PROVIDER_ID, family: 'plugins', relativePath: '_agent/plugins', kind: 'non-empty-dir', isolatable: true, reloadResumeRule: 'recheck_every_launch_and_resume' },
  { provider: ANTIGRAVITY_PROVIDER_ID, family: 'plugins', relativePath: '.agents/plugins.json', kind: 'file', isolatable: true, reloadResumeRule: 'recheck_every_launch_and_resume' },
  { provider: ANTIGRAVITY_PROVIDER_ID, family: 'plugins', relativePath: '.agent/plugins.json', kind: 'file', isolatable: true, reloadResumeRule: 'recheck_every_launch_and_resume' },
  { provider: ANTIGRAVITY_PROVIDER_ID, family: 'plugins', relativePath: 'plugins.json', kind: 'file', isolatable: true, reloadResumeRule: 'recheck_every_launch_and_resume' },
  { provider: ANTIGRAVITY_PROVIDER_ID, family: 'plugins', relativePath: '.gemini/plugins.json', kind: 'file', isolatable: true, reloadResumeRule: 'recheck_every_launch_and_resume' },
  { provider: ANTIGRAVITY_PROVIDER_ID, family: 'hooks', relativePath: ANTIGRAVITY_PATHS.hooks, kind: 'antigravity-hooks', isolatable: false, reloadResumeRule: 'recheck_every_launch_and_resume' },
  { provider: ANTIGRAVITY_PROVIDER_ID, family: 'hooks', relativePath: '.agent/hooks.json', kind: 'file', isolatable: true, reloadResumeRule: 'recheck_every_launch_and_resume' },
  { provider: ANTIGRAVITY_PROVIDER_ID, family: 'hooks', relativePath: 'hooks.json', kind: 'file', isolatable: true, reloadResumeRule: 'recheck_every_launch_and_resume' },
  { provider: ANTIGRAVITY_PROVIDER_ID, family: 'hooks', relativePath: 'hooks/hooks.json', kind: 'file', isolatable: true, reloadResumeRule: 'recheck_every_launch_and_resume' },
  { provider: ANTIGRAVITY_PROVIDER_ID, family: 'mcp', relativePath: 'mcp_config.json', kind: 'file', isolatable: true, reloadResumeRule: 'recheck_every_launch_and_resume' },
  { provider: ANTIGRAVITY_PROVIDER_ID, family: 'mcp', relativePath: '.agent/mcp_config.json', kind: 'file', isolatable: true, reloadResumeRule: 'recheck_every_launch_and_resume' },
  { provider: ANTIGRAVITY_PROVIDER_ID, family: 'mcp', relativePath: '_agents/mcp_config.json', kind: 'file', isolatable: true, reloadResumeRule: 'recheck_every_launch_and_resume' },
  { provider: ANTIGRAVITY_PROVIDER_ID, family: 'mcp', relativePath: '_agent/mcp_config.json', kind: 'file', isolatable: true, reloadResumeRule: 'recheck_every_launch_and_resume' },
  { provider: ANTIGRAVITY_PROVIDER_ID, family: 'mcp', relativePath: ANTIGRAVITY_PATHS.mcpConfig, kind: 'antigravity-mcp', isolatable: false, reloadResumeRule: 'recheck_every_launch_and_resume' },
];

// ── Strict structural Clubhouse hook ownership validation (no substring checks!) ──

const EXACT_POSIX_CLUBHOUSE_CURL =
  /^cat \| curl -s -X POST http:\/\/(?:127\.0\.0\.1|localhost):(?:\$\{CLUBHOUSE_HOOK_PORT\}|\d{1,5})\/hook\/\$\{CLUBHOUSE_AGENT_ID\}(?:\/[A-Za-z]+)? -H 'Content-Type: application\/json' -H "X-Clubhouse-Nonce: \$\{CLUBHOUSE_HOOK_NONCE\}" --data-binary @- \|\| true$/;

const EXACT_WIN_CLUBHOUSE_CURL =
  /^curl -s -X POST http:\/\/(?:127\.0\.0\.1|localhost):(?:%CLUBHOUSE_HOOK_PORT%|\d{1,5})\/hook\/%CLUBHOUSE_AGENT_ID%(?:\/[A-Za-z]+)? -H "Content-Type: application\/json" -H "X-Clubhouse-Nonce: %CLUBHOUSE_HOOK_NONCE%" -d @- \|\| \(exit \/b 0\)$/;

const EXACT_LEGACY_CLUBHOUSE_CURL =
  /^(?:cat \| )?curl -s -X POST http:\/\/(?:127\.0\.0\.1|localhost):(?:\d{1,5}|\$\{CLUBHOUSE_HOOK_PORT\}|%CLUBHOUSE_HOOK_PORT%)\/hook\/(?:\$\{CLUBHOUSE_AGENT_ID\}|%CLUBHOUSE_AGENT_ID%)(?:\/[A-Za-z]+)?(?: \|\| true| \|\| \(exit \/b 0\))?$/;

const EXACT_ANTIGRAVITY_WRAPPER =
  /^\{ (.+); \} >\/dev\/null 2>&1; printf '%s\\n' '(?:\{\}|\{"decision":"allow"\})'$/;

const ALLOWED_HANDLER_KEYS = new Set(['type', 'command', 'timeout', 'async']);
const ALLOWED_GROUP_KEYS = new Set(['matcher', 'hooks']);

function isExactClubhouseCurlCommand(cmd: string): boolean {
  if (/[\r\n]/.test(cmd)) return false;
  return EXACT_POSIX_CLUBHOUSE_CURL.test(cmd)
    || EXACT_WIN_CLUBHOUSE_CURL.test(cmd)
    || EXACT_LEGACY_CLUBHOUSE_CURL.test(cmd);
}

function isExactAntigravityStatusCommand(cmd: string): boolean {
  if (/[\r\n]/.test(cmd)) return false;
  const match = EXACT_ANTIGRAVITY_WRAPPER.exec(cmd);
  if (!match) return false;
  return isExactClubhouseCurlCommand(match[1]);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isExactHookLeaf(entry: unknown, commandMatcher: (cmd: string) => boolean): boolean {
  if (!isPlainRecord(entry)) return false;
  const keys = Object.keys(entry);
  if (keys.some((k) => !ALLOWED_HANDLER_KEYS.has(k))) return false;
  if (entry.type !== 'command') return false;
  if (typeof entry.command !== 'string') return false;
  if (entry.timeout !== undefined && (typeof entry.timeout !== 'number' || !Number.isFinite(entry.timeout) || entry.timeout <= 0)) return false;
  if (entry.async !== undefined && typeof entry.async !== 'boolean') return false;
  return commandMatcher(entry.command);
}

/**
 * Every handler in a flat or nested group entry MUST match Clubhouse's exact
 * generated command grammar. Mixed groups (e.g., 1 Clubhouse handler + 1
 * ambient handler) and spoofed nonces (`./evil.sh # CLUBHOUSE_HOOK_NONCE`)
 * strictly return false.
 */
function isStrictClubhouseHookEntry(entry: unknown, commandMatcher: (cmd: string) => boolean): boolean {
  if (!isPlainRecord(entry)) return false;
  if (Object.prototype.hasOwnProperty.call(entry, 'hooks')) {
    const keys = Object.keys(entry);
    if (keys.some((k) => !ALLOWED_GROUP_KEYS.has(k))) return false;
    if (entry.matcher !== undefined && typeof entry.matcher !== 'string') return false;
    if (!Array.isArray(entry.hooks) || entry.hooks.length === 0) return false;
    return entry.hooks.every((child) => isExactHookLeaf(child, commandMatcher));
  }
  return isExactHookLeaf(entry, commandMatcher);
}

function hasUnownedHooksMap(hooksObj: unknown, commandMatcher: (cmd: string) => boolean): string | null {
  if (!isPlainRecord(hooksObj)) return 'contains an unreadable hooks section';
  for (const [eventKey, entries] of Object.entries(hooksObj)) {
    if (!Array.isArray(entries)) return `has non-array hooks entry for "${eventKey}"`;
    for (const entry of entries) {
      if (!isStrictClubhouseHookEntry(entry, commandMatcher)) {
        return `contains unreviewed non-Clubhouse hook handler under "${eventKey}"`;
      }
    }
  }
  return null;
}

// ── Structural TOML parser for .codex/config.toml (bare/quoted/dotted keys, inline tables, arrays, fail-closed) ──

interface TomlScanResult {
  ok: true;
  rootKeys: string[];
}
type TomlParseResult = TomlScanResult | { ok: false; reason: string };

function decodeBasicString(raw: string, start: number): { ok: true; value: string; end: number } | { ok: false; reason: string } {
  let out = '';
  let i = start + 1;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '\n' || ch === '\r') return { ok: false, reason: 'unterminated basic string' };
    if (ch === '"') return { ok: true, value: out, end: i + 1 };
    if (ch === '\\') {
      const next = raw[i + 1];
      if (next === undefined) return { ok: false, reason: 'unterminated escape in basic string' };
      if (next === '"' || next === '\\') { out += next; i += 2; continue; }
      if (next === 'b') { out += '\b'; i += 2; continue; }
      if (next === 't') { out += '\t'; i += 2; continue; }
      if (next === 'n') { out += '\n'; i += 2; continue; }
      if (next === 'f') { out += '\f'; i += 2; continue; }
      if (next === 'r') { out += '\r'; i += 2; continue; }
      if (next === 'u' && /^[0-9A-Fa-f]{4}$/.test(raw.slice(i + 2, i + 6))) {
        out += String.fromCharCode(parseInt(raw.slice(i + 2, i + 6), 16));
        i += 6;
        continue;
      }
      if (next === 'U' && /^[0-9A-Fa-f]{8}$/.test(raw.slice(i + 2, i + 10))) {
        const cp = parseInt(raw.slice(i + 2, i + 10), 16);
        if (cp > 0x10ffff) return { ok: false, reason: 'invalid unicode escape' };
        out += String.fromCodePoint(cp);
        i += 10;
        continue;
      }
      return { ok: false, reason: 'invalid escape in basic string' };
    }
    out += ch;
    i++;
  }
  return { ok: false, reason: 'unterminated basic string' };
}

function decodeLiteralString(raw: string, start: number): { ok: true; value: string; end: number } | { ok: false; reason: string } {
  let i = start + 1;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '\n' || ch === '\r') return { ok: false, reason: 'unterminated literal string' };
    if (ch === "'") return { ok: true, value: raw.slice(start + 1, i), end: i + 1 };
    i++;
  }
  return { ok: false, reason: 'unterminated literal string' };
}

function skipWs(raw: string, i: number): number {
  while (i < raw.length && (raw[i] === ' ' || raw[i] === '\t')) i++;
  return i;
}

function skipWsAndComments(raw: string, i: number): number {
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') { i++; continue; }
    if (ch === '#') {
      while (i < raw.length && raw[i] !== '\n') i++;
      continue;
    }
    break;
  }
  return i;
}

function parseDottedKey(raw: string, start: number): { ok: true; segments: string[]; end: number } | { ok: false; reason: string } {
  const segments: string[] = [];
  let i = skipWs(raw, start);
  for (;;) {
    if (i >= raw.length) return { ok: false, reason: 'unexpected end of key' };
    const ch = raw[i];
    if (ch === '"') {
      const str = decodeBasicString(raw, i);
      if (str.ok === false) return str;
      segments.push(str.value);
      i = str.end;
    } else if (ch === "'") {
      const str = decodeLiteralString(raw, i);
      if (str.ok === false) return str;
      segments.push(str.value);
      i = str.end;
    } else {
      let end = i;
      while (end < raw.length && /[A-Za-z0-9_-]/.test(raw[end])) end++;
      if (end === i) return { ok: false, reason: 'invalid bare key character' };
      segments.push(raw.slice(i, end));
      i = end;
    }
    i = skipWs(raw, i);
    if (raw[i] === '.') {
      i = skipWs(raw, i + 1);
      continue;
    }
    return { ok: true, segments, end: i };
  }
}

function skipTomlValue(raw: string, start: number, depth = 0): { ok: true; end: number } | { ok: false; reason: string } {
  if (depth > 32) return { ok: false, reason: 'TOML nesting limit exceeded' };
  let i = skipWs(raw, start);
  if (i >= raw.length || raw[i] === '\n' || raw[i] === '\r' || raw[i] === '#') {
    return { ok: false, reason: 'missing TOML value' };
  }
  if (raw.startsWith('"""', i)) {
    i += 3;
    while (i < raw.length) {
      if (raw[i] === '\\') { i += 2; continue; }
      if (raw.startsWith('"""', i)) {
        i += 3;
        while (raw[i] === '"') i++;
        return { ok: true, end: i };
      }
      i++;
    }
    return { ok: false, reason: 'unterminated multiline basic string' };
  }
  if (raw.startsWith("'''", i)) {
    i += 3;
    while (i < raw.length) {
      if (raw.startsWith("'''", i)) {
        i += 3;
        while (raw[i] === "'") i++;
        return { ok: true, end: i };
      }
      i++;
    }
    return { ok: false, reason: 'unterminated multiline literal string' };
  }
  if (raw[i] === '"') {
    const str = decodeBasicString(raw, i);
    return str.ok ? { ok: true, end: str.end } : str;
  }
  if (raw[i] === "'") {
    const str = decodeLiteralString(raw, i);
    return str.ok ? { ok: true, end: str.end } : str;
  }
  if (raw[i] === '[') {
    i = skipWsAndComments(raw, i + 1);
    while (i < raw.length && raw[i] !== ']') {
      const elem = skipTomlValue(raw, i, depth + 1);
      if (elem.ok === false) return elem;
      i = skipWsAndComments(raw, elem.end);
      if (raw[i] === ',') {
        i = skipWsAndComments(raw, i + 1);
      } else if (raw[i] !== ']') {
        return { ok: false, reason: 'expected comma or closing bracket in array' };
      }
    }
    if (raw[i] !== ']') return { ok: false, reason: 'unterminated TOML array' };
    return { ok: true, end: i + 1 };
  }
  if (raw[i] === '{') {
    i = skipWs(raw, i + 1);
    while (i < raw.length && raw[i] !== '}') {
      const key = parseDottedKey(raw, i);
      if (key.ok === false) return key;
      i = skipWs(raw, key.end);
      if (raw[i] !== '=') return { ok: false, reason: 'expected = in inline table' };
      const val = skipTomlValue(raw, i + 1, depth + 1);
      if (val.ok === false) return val;
      i = skipWs(raw, val.end);
      if (raw[i] === ',') {
        i = skipWs(raw, i + 1);
      } else if (raw[i] !== '}') {
        return { ok: false, reason: 'expected comma or closing brace in inline table' };
      }
    }
    if (raw[i] !== '}') return { ok: false, reason: 'unterminated inline table' };
    return { ok: true, end: i + 1 };
  }
  // Scalar value (boolean, number, date/time) up to delimiter/newline/comment.
  let end = i;
  while (end < raw.length && !/[\r\n#,}\]]/.test(raw[end])) end++;
  if (end === i) return { ok: false, reason: 'empty TOML scalar' };
  return { ok: true, end };
}

/** Structural TOML scanner that extracts every top-level key and table root segment, failing closed on malformed syntax. */
export function scanTomlRootKeys(raw: string): TomlParseResult {
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const rootKeys: string[] = [];
  let inTable = false;
  let i = skipWsAndComments(text, 0);
  while (i < text.length) {
    if (text[i] === '[') {
      const arrayTable = text[i + 1] === '[';
      const key = parseDottedKey(text, i + (arrayTable ? 2 : 1));
      if (key.ok === false) return key;
      i = skipWs(text, key.end);
      if (arrayTable) {
        if (!text.startsWith(']]', i)) return { ok: false, reason: 'unterminated array-of-tables header' };
        i += 2;
      } else {
        if (text[i] !== ']') return { ok: false, reason: 'unterminated table header' };
        i += 1;
      }
      i = skipWs(text, i);
      if (i < text.length && text[i] !== '\n' && text[i] !== '\r' && text[i] !== '#') {
        return { ok: false, reason: 'unexpected trailing tokens after table header' };
      }
      rootKeys.push(key.segments[0]);
      inTable = true;
      i = skipWsAndComments(text, i);
      continue;
    }
    const key = parseDottedKey(text, i);
    if (key.ok === false) return key;
    i = skipWs(text, key.end);
    if (text[i] !== '=') return { ok: false, reason: 'expected = after TOML key' };
    const val = skipTomlValue(text, i + 1);
    if (val.ok === false) return val;
    if (!inTable) rootKeys.push(key.segments[0]);
    i = skipWs(text, val.end);
    if (i < text.length && text[i] !== '\n' && text[i] !== '\r' && text[i] !== '#') {
      return { ok: false, reason: 'unexpected trailing tokens after TOML value' };
    }
    i = skipWsAndComments(text, i);
  }
  return { ok: true, rootKeys };
}

function hasAmbientCodexToml(raw: string): string | null {
  const scanned = scanTomlRootKeys(raw);
  if (scanned.ok === false) {
    return `contains malformed or unreadable TOML in .codex/config.toml (${scanned.reason})`;
  }
  for (const key of scanned.rootKeys) {
    if (key === 'mcp_servers') return 'declares ambient MCP servers in .codex/config.toml';
    if (key === 'hooks') return 'declares ambient hooks in .codex/config.toml';
  }
  return null;
}

// ── Path safety & JSONC helpers ──

function isWithin(base: string, target: string): boolean {
  const rel = path.relative(base, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

async function pathIsSafeWithoutLinks(worktree: string, target: string): Promise<boolean> {
  if (!isWithin(worktree, target)) return false;
  let cur = worktree;
  for (const seg of path.relative(worktree, target).split(path.sep).filter(Boolean)) {
    cur = path.join(cur, seg);
    try {
      if ((await fsp.lstat(cur)).isSymbolicLink()) return false;
    } catch {
      // telemetry-exempt: cannot verify segment safety, fail closed
      return false;
    }
  }
  try {
    const [realBase, realTarget] = await Promise.all([fsp.realpath(worktree), fsp.realpath(target)]);
    return isWithin(realBase, realTarget);
  } catch {
    // telemetry-exempt: cannot resolve realpath, fail closed
    return false;
  }
}

/** Check whether any ancestor or the target itself is a symlink; returns 'missing' | 'symlink' | 'dir' | 'file' | 'other'. */
async function probeRelative(worktree: string, relativePath: string): Promise<'missing' | 'symlink' | 'dir' | 'file' | 'other'> {
  const parts = relativePath.split('/').filter(Boolean);
  let cur = worktree;
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]);
    let st;
    try {
      st = await fsp.lstat(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
      // telemetry-exempt: unreadable path is treated conservatively as non-ordinary
      return 'other';
    }
    if (st.isSymbolicLink()) return 'symlink';
    if (i < parts.length - 1 && !st.isDirectory()) return 'missing';
    if (i === parts.length - 1) {
      if (st.isDirectory()) return 'dir';
      if (st.isFile()) return 'file';
      return 'other';
    }
  }
  return 'missing';
}

function probeRelativeSync(worktree: string, relativePath: string): 'missing' | 'symlink' | 'dir' | 'file' | 'other' {
  const parts = relativePath.split('/').filter(Boolean);
  let cur = worktree;
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]);
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
      // telemetry-exempt: unreadable path is treated conservatively as non-ordinary
      return 'other';
    }
    if (st.isSymbolicLink()) return 'symlink';
    if (i < parts.length - 1 && !st.isDirectory()) return 'missing';
    if (i === parts.length - 1) {
      if (st.isDirectory()) return 'dir';
      if (st.isFile()) return 'file';
      return 'other';
    }
  }
  return 'missing';
}

async function readBoundedUtf8(file: string): Promise<{ ok: true; text: string } | { ok: false; reason: string }> {
  let handle: Awaited<ReturnType<typeof fsp.open>> | undefined;
  try {
    handle = await fsp.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const st = await handle.stat();
    if (!st.isFile()) return { ok: false, reason: 'path is not an ordinary file' };
    if (st.size > MAX_INSPECT_BYTES) return { ok: false, reason: 'file exceeds bounded preflight inspection limit' };
    return { ok: true, text: await handle.readFile('utf8') };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // telemetry-exempt: unreadable or symlinked file fails closed in preflight
    return { ok: false, reason: code === 'ELOOP' ? 'path is a symbolic link' : 'file could not be read safely' };
  } finally {
    await handle?.close();
  }
}

function readBoundedUtf8Sync(file: string): { ok: true; text: string } | { ok: false; reason: string } {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: 'path is not an ordinary file' };
    if (st.size > MAX_INSPECT_BYTES) return { ok: false, reason: 'file exceeds bounded preflight inspection limit' };
    const buf = Buffer.alloc(st.size);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    return { ok: true, text: buf.subarray(0, bytesRead).toString('utf8') };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // telemetry-exempt: unreadable or symlinked file fails closed in preflight
    return { ok: false, reason: code === 'ELOOP' ? 'path is a symbolic link' : 'file could not be read safely' };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Strip JSONC `//` and `/* ... *\/` comments outside quoted strings for read-only inspection. */
function stripJsoncComments(raw: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function hasNonEmptyRecord(value: unknown): boolean {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value as Record<string, unknown>).length > 0;
}

function hasNonEmptyArray(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0;
}

function hasAmbientClaudeSettings(parsed: Record<string, unknown>): string | null {
  if (parsed.hooks !== undefined) {
    const problem = hasUnownedHooksMap(parsed.hooks, isExactClubhouseCurlCommand);
    if (problem) return problem;
  }
  if (hasNonEmptyRecord(parsed.enabledPlugins) || hasNonEmptyArray(parsed.enabledPlugins)) {
    return 'enables ambient plugins outside Clubhouse';
  }
  if (hasNonEmptyRecord(parsed.extraKnownMarketplaces) || hasNonEmptyArray(parsed.extraKnownMarketplaces)) {
    return 'declares ambient plugin marketplaces';
  }
  if (hasNonEmptyRecord(parsed.mcpServers)) {
    return 'declares ambient MCP servers';
  }
  return null;
}

function hasAmbientJsonHooks(parsed: unknown): string | null {
  if (!isPlainRecord(parsed)) return 'is not a valid hooks JSON object';
  if (parsed.hooks !== undefined) {
    return hasUnownedHooksMap(parsed.hooks, isExactClubhouseCurlCommand);
  }
  return hasUnownedHooksMap(parsed, isExactClubhouseCurlCommand);
}

function hasAmbientAntigravityHooks(raw: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsoncComments(raw));
  } catch {
    // telemetry-exempt: unreadable hooks file fails closed
    return 'cannot be parsed safely as hooks JSON';
  }
  if (!isPlainRecord(parsed)) return 'is not a valid hooks object';
  for (const [key, val] of Object.entries(parsed)) {
    if (key === ANTIGRAVITY_STATUS_HOOK_NAME) {
      const problem = hasUnownedHooksMap(val, isExactAntigravityStatusCommand);
      if (problem) return `contains a modified or non-Clubhouse clubhouse-status hook (${problem})`;
      continue;
    }
    return `contains unreviewed ambient hook "${key}"`;
  }
  return null;
}

function isClubhouseBridgeDef(def: unknown): boolean {
  if (!isPlainRecord(def)) return false;
  const keys = Object.keys(def);
  if (keys.some((k) => k !== 'command' && k !== 'args')) return false;
  if (def.command !== 'node') return false;
  if (!Array.isArray(def.args) || def.args.length !== 1 || typeof def.args[0] !== 'string') return false;
  return /mcp-bridge\.js$/i.test(def.args[0]);
}

function matchesAdmittedMcpDef(actual: unknown, expected: McpServerDef): boolean {
  if (!isPlainRecord(actual)) return false;
  const canonical = (obj: Record<string, unknown>) => JSON.stringify(
    Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b))),
  );
  return canonical(actual) === canonical(expected as unknown as Record<string, unknown>);
}

function hasAmbientAntigravityMcp(raw: string, admitted?: Readonly<Record<string, McpServerDef>>): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsoncComments(raw));
  } catch {
    // telemetry-exempt: unparseable Antigravity MCP config fails closed
    return 'cannot be parsed safely as MCP JSON';
  }
  if (!isPlainRecord(parsed)) return 'is not a valid MCP JSON object';
  const servers = parsed.mcpServers;
  if (servers === undefined) return null;
  if (!isPlainRecord(servers)) return 'contains an invalid mcpServers section';
  for (const [serverKey, def] of Object.entries(servers)) {
    if (serverKey === ANTIGRAVITY_BRIDGE_SERVER_NAME) {
      if (!isClubhouseBridgeDef(def)) return 'contains a modified or non-Clubhouse "clubhouse" bridge entry';
      continue;
    }
    const expected = admitted && Object.prototype.hasOwnProperty.call(admitted, serverKey) ? admitted[serverKey] : undefined;
    if (!expected) {
      return `contains unreviewed ambient MCP server "${serverKey}"`;
    }
    if (!matchesAdmittedMcpDef(def, expected)) {
      return `contains modified MCP server definition for "${serverKey}" that does not match the admitted managed part`;
    }
  }
  return null;
}

function gitTracked(cwd: string, rels: string[]): Promise<{ ok: true; files: string[] } | { ok: false; code: string }> {
  if (rels.length === 0) return Promise.resolve({ ok: true, files: [] });
  return new Promise((resolve) => {
    execFile(
      'git',
      ['--literal-pathspecs', 'ls-files', '-z', '--', ...rels],
      { cwd, timeout: 10_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true, env: { ...process.env, LC_ALL: 'C' } },
      (err, stdout, stderr) => {
        if (err) {
          // telemetry-exempt: non-git directories have no tracked files
          if (/not a git repository/i.test(String(stderr))) { resolve({ ok: true, files: [] }); return; }
          const e = err as NodeJS.ErrnoException & { signal?: NodeJS.Signals | null; code?: string | number | null };
          // telemetry-exempt: git failure fails closed in preflight
          resolve({ ok: false, code: String(e.code ?? e.signal ?? 'unknown') });
          return;
        }
        resolve({ ok: true, files: String(stdout).split('\0').filter(Boolean).map((f) => f.replace(/\\/g, '/')) });
      },
    );
  });
}

interface DetectedInput {
  entry: NativeInputMatrixEntry;
  relativePath: string;
  reason: string;
  allowIsolate: boolean;
  /** When true, only fail if the path is git-tracked (or git cannot verify), preserving legacy untracked user merge (#3793). */
  trackedOnly?: boolean;
}

async function readDirSafe(dir: string): Promise<string[] | null> {
  try {
    return await fsp.readdir(dir);
  } catch {
    // telemetry-exempt: unreadable directory fails closed in preflight
    return null;
  }
}

async function detectMatrixInputs(worktree: string, providerId: string, options: NativePreflightOptions = {}): Promise<DetectedInput[]> {
  const rows = NATIVE_INPUT_EVIDENCE_MATRIX.filter((r) => r.provider === providerId);
  const detected: DetectedInput[] = [];

  for (const entry of rows) {
    const kind = await probeRelative(worktree, entry.relativePath);
    if (kind === 'missing') continue;
    const fullPath = path.join(worktree, entry.relativePath);

    if (kind === 'symlink') {
      detected.push({
        entry,
        relativePath: entry.relativePath,
        reason: `${entry.relativePath} is a symbolic link or junction`,
        allowIsolate: false,
      });
      continue;
    }

    if (entry.kind === 'symlink-only') continue;

    if (entry.kind === 'file') {
      detected.push({
        entry,
        relativePath: entry.relativePath,
        reason: `ambient ${entry.family} input at ${entry.relativePath}`,
        allowIsolate: entry.isolatable,
      });
      continue;
    }

    if (entry.kind === 'dir-or-file') {
      if (kind === 'dir') {
        const names = await readDirSafe(fullPath);
        if (names === null) {
          detected.push({ entry, relativePath: entry.relativePath, reason: `unreadable directory at ${entry.relativePath}`, allowIsolate: false });
          continue;
        }
        if (names.length === 0) continue;
      }
      detected.push({
        entry,
        relativePath: entry.relativePath,
        reason: `ambient ${entry.family} input at ${entry.relativePath}`,
        allowIsolate: entry.isolatable,
      });
      continue;
    }

    if (entry.kind === 'non-empty-dir') {
      if (kind !== 'dir') {
        detected.push({ entry, relativePath: entry.relativePath, reason: `unexpected non-directory at ${entry.relativePath}`, allowIsolate: entry.isolatable });
        continue;
      }
      const names = await readDirSafe(fullPath);
      if (names === null) {
        detected.push({ entry, relativePath: entry.relativePath, reason: `unreadable directory at ${entry.relativePath}`, allowIsolate: false });
        continue;
      }
      if (names.filter((n) => !n.startsWith('.')).length === 0) continue;
      detected.push({
        entry,
        relativePath: entry.relativePath,
        reason: `ambient ${entry.family} entries under ${entry.relativePath}/`,
        allowIsolate: entry.isolatable,
      });
      continue;
    }

    if (entry.kind === 'github-hooks-dir') {
      if (kind !== 'dir') continue;
      const names = await readDirSafe(fullPath);
      if (names === null) {
        detected.push({ entry, relativePath: entry.relativePath, reason: `unreadable directory at ${entry.relativePath}`, allowIsolate: false });
        continue;
      }
      const extra = names.filter((n) => n !== 'hooks.json' && !n.startsWith('.')).sort();
      for (const name of extra) {
        const rel = `${entry.relativePath}/${name}`;
        const childKind = await probeRelative(worktree, rel);
        detected.push({
          entry,
          relativePath: rel,
          reason: childKind === 'symlink' ? `${rel} is a symbolic link or junction` : `ambient Copilot hook input at ${rel}`,
          allowIsolate: entry.isolatable && childKind !== 'symlink',
        });
      }
      continue;
    }

    if (kind !== 'file') {
      detected.push({ entry, relativePath: entry.relativePath, reason: `${entry.relativePath} is not a plain file`, allowIsolate: false });
      continue;
    }

    const content = await readBoundedUtf8(fullPath);
    if (content.ok === false) {
      detected.push({ entry, relativePath: entry.relativePath, reason: `${entry.relativePath}: ${content.reason}`, allowIsolate: false });
      continue;
    }

    if (entry.kind === 'claude-settings' || entry.kind === 'claude-local-settings') {
      let parsed: unknown;
      try {
        parsed = JSON.parse(content.text);
      } catch {
        // telemetry-exempt: Claude ignores unreadable settings.local.json (preserved for D49); settings.json fails closed
        if (entry.kind === 'claude-local-settings') continue;
        detected.push({ entry, relativePath: entry.relativePath, reason: `${entry.relativePath} cannot be parsed safely`, allowIsolate: false });
        continue;
      }
      if (!isPlainRecord(parsed)) {
        if (entry.kind === 'claude-local-settings') continue;
        detected.push({ entry, relativePath: entry.relativePath, reason: `${entry.relativePath} is not a JSON object`, allowIsolate: false });
        continue;
      }
      const problem = hasAmbientClaudeSettings(parsed);
      if (problem) {
        detected.push({ entry, relativePath: entry.relativePath, reason: `${entry.relativePath} ${problem}`, allowIsolate: false });
      }
      continue;
    }

    if (entry.kind === 'json-hooks') {
      let parsed: unknown;
      try {
        parsed = JSON.parse(content.text);
      } catch {
        // telemetry-exempt: unparseable hook file fails closed
        detected.push({ entry, relativePath: entry.relativePath, reason: `${entry.relativePath} cannot be parsed safely as hooks JSON`, allowIsolate: false });
        continue;
      }
      const problem = hasAmbientJsonHooks(parsed);
      if (problem) {
        detected.push({ entry, relativePath: entry.relativePath, reason: `${entry.relativePath} ${problem}`, allowIsolate: entry.isolatable });
      }
      continue;
    }

    if (entry.kind === 'antigravity-hooks') {
      const problem = hasAmbientAntigravityHooks(content.text);
      if (problem) {
        detected.push({ entry, relativePath: entry.relativePath, reason: `${entry.relativePath} ${problem}`, allowIsolate: false });
      }
      continue;
    }

    if (entry.kind === 'antigravity-mcp') {
      const problem = hasAmbientAntigravityMcp(content.text, options.admittedMcpServers);
      if (problem) {
        detected.push({
          entry,
          relativePath: entry.relativePath,
          reason: `${entry.relativePath} ${problem}`,
          allowIsolate: false,
          ...(options.allowUntrackedAntigravityUserMcp && { trackedOnly: true }),
        });
      }
      continue;
    }

    if (entry.kind === 'codex-toml') {
      const problem = hasAmbientCodexToml(content.text);
      if (problem) {
        detected.push({ entry, relativePath: entry.relativePath, reason: problem, allowIsolate: false });
      }
    }
  }

  return detected;
}

/**
 * Synchronous read-only native-input check for launch fences (such as the
 * read-only Codex provider-transition start guard at the PTY creation boundary).
 * Never mutates disk; throws `ManagedStartRefused('native_input_unisolated')`
 * if any ambient native executable input is present for `providerId`.
 */
export function assertNoAmbientNativeInputsSync(worktree: string, providerId: string, options: NativePreflightOptions = {}): void {
  const rows = NATIVE_INPUT_EVIDENCE_MATRIX.filter((r) => r.provider === providerId);
  const problems: string[] = [];

  for (const entry of rows) {
    const kind = probeRelativeSync(worktree, entry.relativePath);
    if (kind === 'missing') continue;
    const fullPath = path.join(worktree, entry.relativePath);

    if (kind === 'symlink') {
      problems.push(`${entry.relativePath} is a symbolic link or junction`);
      continue;
    }
    if (entry.kind === 'symlink-only') continue;
    if (entry.kind === 'file') {
      problems.push(`ambient ${entry.family} input at ${entry.relativePath}`);
      continue;
    }
    if (entry.kind === 'dir-or-file') {
      if (kind === 'dir') {
        try {
          if (fs.readdirSync(fullPath).length === 0) continue;
        } catch {
          // telemetry-exempt: unreadable directory fails closed
          problems.push(`unreadable directory at ${entry.relativePath}`);
          continue;
        }
      }
      problems.push(`ambient ${entry.family} input at ${entry.relativePath}`);
      continue;
    }
    if (entry.kind === 'non-empty-dir') {
      if (kind !== 'dir') { problems.push(`unexpected non-directory at ${entry.relativePath}`); continue; }
      try {
        if (fs.readdirSync(fullPath).filter((n) => !n.startsWith('.')).length === 0) continue;
      } catch {
        // telemetry-exempt: unreadable directory fails closed
        problems.push(`unreadable directory at ${entry.relativePath}`);
        continue;
      }
      problems.push(`ambient ${entry.family} entries under ${entry.relativePath}/`);
      continue;
    }
    if (entry.kind === 'github-hooks-dir') {
      if (kind !== 'dir') continue;
      try {
        const extra = fs.readdirSync(fullPath).filter((n) => n !== 'hooks.json' && !n.startsWith('.'));
        if (extra.length > 0) problems.push(`ambient Copilot hook input(s) under ${entry.relativePath}/`);
      } catch {
        // telemetry-exempt: unreadable directory fails closed
        problems.push(`unreadable directory at ${entry.relativePath}`);
      }
      continue;
    }
    if (kind !== 'file') {
      problems.push(`${entry.relativePath} is not a plain file`);
      continue;
    }
    const content = readBoundedUtf8Sync(fullPath);
    if (content.ok === false) {
      problems.push(`${entry.relativePath}: ${content.reason}`);
      continue;
    }
    if (entry.kind === 'codex-toml') {
      const problem = hasAmbientCodexToml(content.text);
      if (problem) problems.push(problem);
    } else if (entry.kind === 'json-hooks') {
      try {
        const problem = hasAmbientJsonHooks(JSON.parse(content.text));
        if (problem) problems.push(`${entry.relativePath} ${problem}`);
      } catch {
        // telemetry-exempt: unparseable hooks JSON fails closed
        problems.push(`${entry.relativePath} cannot be parsed safely as hooks JSON`);
      }
    } else if (entry.kind === 'antigravity-hooks') {
      const problem = hasAmbientAntigravityHooks(content.text);
      if (problem) problems.push(`${entry.relativePath} ${problem}`);
    } else if (entry.kind === 'antigravity-mcp') {
      const problem = hasAmbientAntigravityMcp(content.text, options.admittedMcpServers);
      if (problem) problems.push(`${entry.relativePath} ${problem}`);
    } else if (entry.kind === 'claude-settings' || entry.kind === 'claude-local-settings') {
      try {
        const parsed = JSON.parse(content.text);
        if (isPlainRecord(parsed)) {
          const problem = hasAmbientClaudeSettings(parsed);
          if (problem) problems.push(`${entry.relativePath} ${problem}`);
        } else if (entry.kind === 'claude-settings') {
          problems.push(`${entry.relativePath} is not a JSON object`);
        }
      } catch {
        // telemetry-exempt: settings.json fails closed; settings.local.json matches D49
        if (entry.kind === 'claude-settings') problems.push(`${entry.relativePath} cannot be parsed safely`);
      }
    }
  }

  if (problems.length > 0) {
    throw new ManagedStartRefused(
      'native_input_unisolated',
      `Managed launch refused because unreviewed native executable inputs are present in the worktree (${problems.join('; ')}). Remove, clean, or explicitly import these files before starting or resuming the agent.`,
    );
  }
}

async function isolatePath(worktree: string, relativePath: string, backupRoot: string): Promise<string> {
  const fullPath = path.join(worktree, relativePath);
  if (!(await pathIsSafeWithoutLinks(worktree, fullPath))) {
    throw new ManagedStartRefused('native_input_unisolated', `Refused to isolate ${relativePath} because it is reached through a link.`);
  }
  const safeName = relativePath.replace(/[^A-Za-z0-9._-]/g, '_');
  const destDir = path.join(backupRoot, 'isolated-native-inputs');
  const dest = path.join(destDir, `${Date.now()}-${safeName}`);
  try {
    assertRemoteManagementAuthority();
    await fsp.mkdir(destDir, { recursive: true });
    assertRemoteManagementAuthority();
    await fsp.cp(fullPath, dest, { recursive: true, verbatimSymlinks: true });
    assertRemoteManagementAuthority();
    await fsp.rm(fullPath, { recursive: true, force: true });
    // Verify removal actually succeeded before trusting isolation.
    let stillExists = false;
    try {
      await fsp.lstat(fullPath);
      stillExists = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      // telemetry-exempt: ENOENT confirms ambient input was removed from worktree
    }
    if (stillExists) {
      throw new ManagedStartRefused('native_input_unisolated', `Could not confirm removal of ambient native executable input ${relativePath}. The agent did not start.`);
    }
  } catch (err) {
    if (isManagedStartRefused(err)) throw err;
    appLog('core:managed', 'warn', 'Failed to isolate ambient native executable input; launch refused', {
      meta: { relativePath, code: (err as NodeJS.ErrnoException)?.code ?? 'unknown' },
    });
    throw new ManagedStartRefused(
      'native_input_unisolated',
      `Could not isolate ambient native executable input ${relativePath} before launch. Remove or clean it before starting the agent.`,
      { cause: err },
    );
  }
  appLog('core:managed', 'info', 'Isolated untracked ambient native executable input before managed launch', {
    meta: { relativePath },
  });
  return relativePath;
}

async function evaluatePreflight(
  worktree: string,
  providerId: string,
  mode: 'preview' | 'enforce',
  backupRoot?: string,
  options: NativePreflightOptions = {},
): Promise<ManagedNativeInputPreflightReport> {
  try {
    const detected = await detectMatrixInputs(worktree, providerId, options);
    if (detected.length === 0) {
      return { provider: providerId, status: 'clean', findings: [], isolatedPaths: [] };
    }

    const rels = detected.map((d) => d.relativePath);
    const tracked = await gitTracked(worktree, rels);
    const isPathTracked = (rel: string): boolean | null => {
      if (tracked.ok === false) return null;
      return tracked.files.some((f) => f === rel || f.startsWith(`${rel}/`));
    };

    const findings: ManagedNativeInputFinding[] = [];
    const isolatedPaths: string[] = [];

    for (const item of detected) {
      const fullPath = path.join(worktree, item.relativePath);
      const trackedState = isPathTracked(item.relativePath);
      // Preserve legacy plugin-free Antigravity untracked user-authored `.agents/mcp_config.json` merge (#3793);
      // git-tracked or unverifiable files still fail closed below.
      if (item.trackedOnly && trackedState === false) continue;

      const safeNoLinks = await pathIsSafeWithoutLinks(worktree, fullPath);
      const canIsolate = item.allowIsolate && safeNoLinks && trackedState === false && !!backupRoot;

      if (canIsolate && mode === 'enforce') {
        const isolated = await isolatePath(worktree, item.relativePath, backupRoot!);
        isolatedPaths.push(isolated);
        findings.push({
          provider: providerId,
          family: item.entry.family,
          relativePath: item.relativePath,
          action: 'isolated',
          reason: `${item.reason}; isolated out of the worktree before launch`,
        });
      } else if (canIsolate && mode === 'preview') {
        findings.push({
          provider: providerId,
          family: item.entry.family,
          relativePath: item.relativePath,
          action: 'isolated',
          reason: `${item.reason}; will be isolated out of the worktree at next start`,
        });
      } else {
        const suffix = !safeNoLinks
          ? ' (cannot isolate through a symbolic link or junction)'
          : trackedState === true
            ? ' (git-tracked in the worktree; remove or explicitly import instead of executing ambient inputs)'
            : trackedState === null
              ? ' (git could not verify whether this path is tracked)'
              : !item.allowIsolate
                ? ' (shared configuration contains unreviewed executable entries)'
                : ' (no backup isolation directory available)';
        findings.push({
          provider: providerId,
          family: item.entry.family,
          relativePath: item.relativePath,
          action: 'refused',
          reason: `${item.reason}${suffix}`,
        });
      }
    }

    const refused = findings.filter((f) => f.action === 'refused');
    if (refused.length > 0) {
      const details = refused.map((f) => `${f.relativePath}: ${f.reason}`).join('; ');
      const refusalMessage = `Managed launch refused because unreviewed native executable inputs are present in the worktree and could not be isolated (${details}). Remove, clean, or explicitly import these files before starting or resuming the agent.`;
      if (mode === 'enforce') {
        throw new ManagedStartRefused('native_input_unisolated', refusalMessage);
      }
      return { provider: providerId, status: 'refused', findings, isolatedPaths, refusalMessage };
    }

    return {
      provider: providerId,
      status: isolatedPaths.length > 0 || findings.length > 0 ? 'isolated' : 'clean',
      findings,
      isolatedPaths,
    };
  } catch (err) {
    if (mode !== 'enforce' || isManagedStartRefused(err)) throw err;
    appLog('core:managed', 'warn', 'Unexpected native executable-input preflight error; launch refused', {
      meta: { providerId, code: (err as NodeJS.ErrnoException)?.code ?? 'unknown' },
    });
    throw new ManagedStartRefused(
      'native_input_unisolated',
      'Managed launch refused because native executable-input preflight could not complete safely.',
      { cause: err },
    );
  }
}

/** Read-only preflight inspection for previews and read-only launch lanes. Never modifies files on disk. */
export function inspectNativeInputs(
  worktree: string,
  providerId: string,
  backupRoot?: string,
  options: NativePreflightOptions = {},
): Promise<ManagedNativeInputPreflightReport> {
  return evaluatePreflight(worktree, providerId, 'preview', backupRoot, options);
}

/**
 * Enforcing launch/resume preflight. Isolates safe untracked ambient inputs
 * when `backupRoot` is provided, and throws `ManagedStartRefused`
 * (`native_input_unisolated`) if any ambient executable input remains unisolated
 * or if isolation fails.
 */
export function enforceNativeInputPreflight(
  worktree: string,
  providerId: string,
  backupRoot?: string,
  options: NativePreflightOptions = {},
): Promise<ManagedNativeInputPreflightReport> {
  return evaluatePreflight(worktree, providerId, 'enforce', backupRoot, options);
}
