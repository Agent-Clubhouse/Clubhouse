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
 * - Codex `.codex/config.toml` is read as TOML 1.0, failing closed on
 *   anything malformed.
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
import { stripComments } from 'jsonc-parser';
import { parseTOML, type AST } from 'toml-eslint-parser';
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
import { isInjectedClubhouseBridge } from '../clubhouse-mcp/bridge-script';
import { isCopilotClubhouseHookEntry } from '../../orchestrators/copilot-hooks-document';
import {
  committedOwnership,
  stripOwned,
  type CommittedOwnership,
} from '../../orchestrators/antigravity/workspace-json';
import { isManagedStartRefused, ManagedStartRefused } from './start-refused';
import { insideWithoutLinks, trackedFiles } from './worktree-paths';
import { errorText } from '../../../shared/error-text';
import { isRecord } from '../../../shared/records';

const MAX_INSPECT_BYTES = 1024 * 1024;

export type NativeInputKind =
  | 'file'
  | 'dir-or-file'
  | 'non-empty-dir'
  | 'claude-settings'
  | 'claude-local-settings'
  | 'json-hooks'
  | 'copilot-hooks'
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
  /** Enforcing only: called right before an input is removed from the worktree; throwing keeps it there. */
  beforeRemove?: () => Promise<void>;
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
  { provider: 'copilot-cli', family: 'hooks', relativePath: '.github/hooks/hooks.json', kind: 'copilot-hooks', isolatable: true, reloadResumeRule: 'recheck_every_launch_and_resume' },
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

function isExactHookLeaf(entry: unknown, commandMatcher: (cmd: string) => boolean): boolean {
  if (!isRecord(entry)) return false;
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
  if (!isRecord(entry)) return false;
  if (Object.prototype.hasOwnProperty.call(entry, 'hooks')) {
    const keys = Object.keys(entry);
    if (keys.some((k) => !ALLOWED_GROUP_KEYS.has(k))) return false;
    if (entry.matcher !== undefined && typeof entry.matcher !== 'string') return false;
    if (!Array.isArray(entry.hooks) || entry.hooks.length === 0) return false;
    return entry.hooks.every((child) => isExactHookLeaf(child, commandMatcher));
  }
  return isExactHookLeaf(entry, commandMatcher);
}

function unownedHookProblem(hooks: Record<string, unknown>, isOwned: (entry: unknown) => boolean, name: string): string | null {
  for (const [eventKey, entries] of Object.entries(hooks)) {
    if (!Array.isArray(entries)) return `has non-array hooks entry for "${eventKey}"`;
    for (const entry of entries) {
      if (!isOwned(entry)) return `contains unreviewed non-Clubhouse ${name} handler under "${eventKey}"`;
    }
  }
  return null;
}

function hasUnownedHooksMap(hooksObj: unknown, commandMatcher: (cmd: string) => boolean): string | null {
  if (!isRecord(hooksObj)) return 'contains an unreadable hooks section';
  return unownedHookProblem(hooksObj, (entry) => isStrictClubhouseHookEntry(entry, commandMatcher), 'hook');
}

// ── TOML scan of .codex/config.toml ──

type TomlScanResult = { ok: true; rootKeys: string[] } | { ok: false; reason: string };

const MAX_TOML_DEPTH = 32;

function nestedTooDeep(node: AST.TOMLContentNode, depth = 0): boolean {
  if (depth > MAX_TOML_DEPTH) return true;
  if (node.type === 'TOMLArray') return node.elements.some((element) => nestedTooDeep(element, depth + 1));
  return node.type === 'TOMLInlineTable' && node.body.some(({ value }) => nestedTooDeep(value, depth + 1));
}

/** Every top-level key and table name, or why the text isn't valid TOML 1.0. Anything the parser can't read is refused. */
export function scanTomlRootKeys(raw: string): TomlScanResult {
  // TOML has no lone carriage return, but the parser ends a line there, so a comment could hide what follows.
  if (LONE_CARRIAGE_RETURN.test(raw)) return { ok: false, reason: 'carriage return without a line feed' };
  try {
    const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    // The line feed: without one, the parser drops what follows a date and a space at the very end.
    const rows = parseTOML(`${text}\n`, { tomlVersion: '1.0.0' }).body[0].body;
    if (rows.flatMap((row) => (row.type === 'TOMLTable' ? row.body : [row])).some(({ value }) => nestedTooDeep(value))) {
      return { ok: false, reason: 'TOML nesting limit exceeded' };
    }
    return { ok: true, rootKeys: [...new Set(rows.map(({ key: { keys: [first] } }) => (first.type === 'TOMLBare' ? first.name : first.value)))] };
  } catch (err) {
    // telemetry-exempt: the reason is part of the start refusal
    return { ok: false, reason: err instanceof RangeError ? 'too long a string or too deeply nested to check' : errorText(err) };
  }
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

/** Check whether any ancestor inside `worktree` or the target itself is a symlink; returns 'missing' | 'symlink' | 'dir' | 'file' | 'other'. */
function probeRelative(worktree: string, relativePath: string): 'missing' | 'symlink' | 'dir' | 'file' | 'other' {
  const parts = relativePath.split('/').filter(Boolean);
  let cur = worktree;
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]);
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing';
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

function readBoundedUtf8(file: string): { ok: true; text: string } | { ok: false; reason: string } {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: 'path is not an ordinary file' };
    if (st.size > MAX_INSPECT_BYTES) return { ok: false, reason: 'file exceeds bounded preflight inspection limit' };
    return { ok: true, text: fs.readFileSync(fd, 'utf8') };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // telemetry-exempt: unreadable or symlinked file fails closed in preflight
    return { ok: false, reason: code === 'ELOOP' ? 'path is a symbolic link' : 'file could not be read safely' };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Readers disagree on whether a lone carriage return ends a line, so a file with one counts as unreadable. */
const LONE_CARRIAGE_RETURN = /\r(?!\n)/;

function hasEntries(value: unknown): boolean {
  return Array.isArray(value) ? value.length > 0 : isRecord(value) && Object.keys(value).length > 0;
}

function hasAmbientClaudeSettings(parsed: Record<string, unknown>): string | null {
  if (parsed.hooks !== undefined) {
    const problem = hasUnownedHooksMap(parsed.hooks, isExactClubhouseCurlCommand);
    if (problem) return problem;
  }
  if (hasEntries(parsed.enabledPlugins)) {
    return 'enables ambient plugins outside Clubhouse';
  }
  if (hasEntries(parsed.extraKnownMarketplaces)) {
    return 'declares ambient plugin marketplaces';
  }
  if (isRecord(parsed.mcpServers) && hasEntries(parsed.mcpServers)) {
    return 'declares ambient MCP servers';
  }
  return null;
}

function hasAmbientJsonHooks(parsed: unknown): string | null {
  if (!isRecord(parsed)) return 'is not a valid hooks JSON object';
  if (parsed.hooks !== undefined) {
    return hasUnownedHooksMap(parsed.hooks, isExactClubhouseCurlCommand);
  }
  return hasUnownedHooksMap(parsed, isExactClubhouseCurlCommand);
}

/**
 * Provider-specific strict validation for Copilot CLI `.github/hooks/hooks.json`,
 * matching the exact `{ version: 1, hooks: { <event>: [{ type: 'command', bash, timeoutSec }] } }`
 * structure emitted by `CopilotCliProvider.writeHooksConfig`.
 */
function hasAmbientCopilotHooks(parsed: unknown): string | null {
  if (!isRecord(parsed)) return 'is not a valid Copilot hooks JSON object';
  for (const key of Object.keys(parsed)) {
    if (key !== 'version' && key !== 'hooks') {
      return `contains unreviewed top-level Copilot hooks key "${key}"`;
    }
  }
  if (parsed.version !== undefined && parsed.version !== 1) {
    return 'uses an unsupported Copilot hooks version';
  }
  if (!isRecord(parsed.hooks)) return 'contains an unreadable Copilot hooks section';
  return unownedHookProblem(parsed.hooks, isCopilotClubhouseHookEntry, 'Copilot hook');
}

function hasAmbientAntigravityHooks(raw: string): string | null {
  if (LONE_CARRIAGE_RETURN.test(raw)) return 'cannot be parsed safely as hooks JSON';
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripComments(raw));
  } catch {
    // telemetry-exempt: unreadable hooks file fails closed
    return 'cannot be parsed safely as hooks JSON';
  }
  if (!isRecord(parsed)) return 'is not a valid hooks object';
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

/**
 * Read committed Antigravity MCP ownership hashes for `<worktree>/.agents/mcp_config.json`
 * strictly read-only (never mutating disk or receipts). Pending records never confer ownership.
 */
async function readCommittedAntigravityMcpOwnership(worktree: string): Promise<CommittedOwnership | null> {
  try {
    const realWorktree = await fsp.realpath(worktree);
    const realFile = path.join(realWorktree, ...ANTIGRAVITY_PATHS.mcpConfig.split('/'));
    return await committedOwnership(realFile);
  } catch {
    // telemetry-exempt: receipt store unavailable or unreadable; fail closed with no assumed ownership
    return null;
  }
}

function isClubhouseBridgeDef(def: unknown): boolean {
  if (!isRecord(def)) return false;
  const keys = Object.keys(def);
  if (keys.some((k) => k !== 'command' && k !== 'args')) return false;
  return isInjectedClubhouseBridge(ANTIGRAVITY_BRIDGE_SERVER_NAME, def);
}

function matchesAdmittedMcpDef(actual: unknown, expected: McpServerDef): boolean {
  if (!isRecord(actual)) return false;
  const canonical = (obj: Record<string, unknown>) => JSON.stringify(
    Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b))),
  );
  return canonical(actual) === canonical(expected as unknown as Record<string, unknown>);
}

function hasAmbientAntigravityMcp(
  raw: string,
  admitted?: Readonly<Record<string, McpServerDef>>,
  committedOwned?: CommittedOwnership | null,
): string | null {
  if (LONE_CARRIAGE_RETURN.test(raw)) return 'cannot be parsed safely as MCP JSON';
  let effectiveRaw = raw;
  if (committedOwned && Object.keys(committedOwned.members).length > 0) {
    const stripped = stripOwned(raw, committedOwned, () => true);
    if (stripped.ok === false) {
      return `cannot be parsed safely as MCP JSON (${stripped.reason})`;
    }
    effectiveRaw = stripped.text;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripComments(effectiveRaw));
  } catch {
    // telemetry-exempt: unparseable Antigravity MCP config fails closed
    return 'cannot be parsed safely as MCP JSON';
  }
  if (!isRecord(parsed)) return 'is not a valid MCP JSON object';
  const servers = parsed.mcpServers;
  if (servers === undefined) return null;
  if (!isRecord(servers)) return 'contains an invalid mcpServers section';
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

interface DetectedInput {
  entry: NativeInputMatrixEntry;
  relativePath: string;
  reason: string;
  allowIsolate: boolean;
  /** When true, only fail if the path is git-tracked (or git cannot verify), preserving legacy untracked user merge (#3793). */
  trackedOnly?: boolean;
}

/** An absent worktree (not created yet or virtual test path) contains no ambient executable inputs. */
function isWorktreeAbsent(worktree: string): boolean {
  try {
    fs.lstatSync(worktree);
    return false;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return true;
    throw err;
  }
}

function matrixRows(providerId: string): NativeInputMatrixEntry[] {
  return NATIVE_INPUT_EVIDENCE_MATRIX.filter((r) => r.provider === providerId);
}

/**
 * Every ambient native input in the worktree, in matrix order. Synchronous, so that the launch
 * fences and the preflight share it. Without `committedOwned`, Antigravity MCP entries that
 * Clubhouse wrote earlier count as ambient unless they are admitted.
 */
function detectMatrixInputs(
  worktree: string,
  providerId: string,
  options: NativePreflightOptions,
  committedOwned?: CommittedOwnership | null,
): DetectedInput[] {
  const detected: DetectedInput[] = [];

  for (const entry of matrixRows(providerId)) {
    const { relativePath } = entry;
    const kind = probeRelative(worktree, relativePath);
    if (kind === 'missing') continue;
    const fullPath = path.join(worktree, relativePath);
    const report = (reason: string, allowIsolate = false) => {
      detected.push({ entry, relativePath, reason, allowIsolate });
    };
    const listed = (): string[] => {
      try {
        return fs.readdirSync(fullPath);
      } catch {
        // telemetry-exempt: an unreadable directory is reported as a problem of its own
        report(`unreadable directory at ${relativePath}`);
        return [];
      }
    };

    if (kind === 'symlink') {
      report(`${relativePath} is a symbolic link or junction`);
      continue;
    }

    if (entry.kind === 'symlink-only') continue;

    if (entry.kind === 'file') {
      report(`ambient ${entry.family} input at ${relativePath}`, entry.isolatable);
      continue;
    }

    if (entry.kind === 'dir-or-file') {
      if (kind === 'dir' && listed().length === 0) continue;
      report(`ambient ${entry.family} input at ${relativePath}`, entry.isolatable);
      continue;
    }

    if (entry.kind === 'non-empty-dir') {
      if (kind !== 'dir') {
        report(`unexpected non-directory at ${relativePath}`, entry.isolatable);
        continue;
      }
      if (!listed().some((n) => !n.startsWith('.'))) continue;
      report(`ambient ${entry.family} entries under ${relativePath}/`, entry.isolatable);
      continue;
    }

    if (entry.kind === 'github-hooks-dir') {
      if (kind !== 'dir') continue;
      const extra = listed().filter((n) => n !== 'hooks.json' && !n.startsWith('.')).sort();
      for (const name of extra) {
        const rel = `${relativePath}/${name}`;
        const childKind = probeRelative(worktree, rel);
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
      report(`${relativePath} is not a plain file`);
      continue;
    }

    const content = readBoundedUtf8(fullPath);
    if (content.ok === false) {
      report(`${relativePath}: ${content.reason}`);
      continue;
    }

    if (entry.kind === 'claude-settings' || entry.kind === 'claude-local-settings') {
      let parsed: unknown;
      try {
        parsed = JSON.parse(content.text);
      } catch {
        // telemetry-exempt: Claude ignores unreadable settings.local.json (preserved for D49); settings.json fails closed
        if (entry.kind === 'claude-settings') report(`${relativePath} cannot be parsed safely`);
        continue;
      }
      if (!isRecord(parsed)) {
        if (entry.kind === 'claude-settings') report(`${relativePath} is not a JSON object`);
        continue;
      }
      const problem = hasAmbientClaudeSettings(parsed);
      if (problem) report(`${relativePath} ${problem}`);
      continue;
    }

    if (entry.kind === 'json-hooks' || entry.kind === 'copilot-hooks') {
      let parsed: unknown;
      try {
        parsed = JSON.parse(content.text);
      } catch {
        // telemetry-exempt: unparseable hook file fails closed
        report(`${relativePath} cannot be parsed safely as hooks JSON`);
        continue;
      }
      const problem = entry.kind === 'copilot-hooks'
        ? hasAmbientCopilotHooks(parsed)
        : hasAmbientJsonHooks(parsed);
      if (problem) report(`${relativePath} ${problem}`, entry.isolatable);
      continue;
    }

    if (entry.kind === 'antigravity-hooks') {
      const problem = hasAmbientAntigravityHooks(content.text);
      if (problem) report(`${relativePath} ${problem}`);
      continue;
    }

    if (entry.kind === 'antigravity-mcp') {
      const problem = hasAmbientAntigravityMcp(content.text, options.admittedMcpServers, committedOwned);
      if (problem) {
        detected.push({
          entry,
          relativePath,
          reason: `${relativePath} ${problem}`,
          allowIsolate: false,
          ...(options.allowUntrackedAntigravityUserMcp && { trackedOnly: true }),
        });
      }
      continue;
    }

    if (entry.kind === 'codex-toml') {
      const problem = hasAmbientCodexToml(content.text);
      if (problem) report(problem);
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
  try {
    if (isWorktreeAbsent(worktree)) return;
  } catch {
    // telemetry-exempt: unreadable worktree falls through to fail-closed check below
  }
  // Extra Copilot hook files are named together here, not one by one. `trackedOnly` is ignored: git can't be asked synchronously.
  const problems = [...new Set(detectMatrixInputs(worktree, providerId, options).map((d) => (
    d.relativePath === d.entry.relativePath ? d.reason : `ambient Copilot hook input(s) under ${d.entry.relativePath}/`
  )))];

  if (problems.length > 0) {
    throw new ManagedStartRefused(
      'native_input_unisolated',
      `Managed launch refused because unreviewed native executable inputs are present in the worktree (${problems.join('; ')}). Remove, clean, or explicitly import these files before starting or resuming the agent.`,
    );
  }
}

async function isolatePath(worktree: string, relativePath: string, backupRoot: string, beforeRemove?: () => Promise<void>): Promise<string> {
  const fullPath = path.join(worktree, relativePath);
  if (!(await insideWithoutLinks(worktree, fullPath))) {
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
    // After the copy, which takes time, so that nothing comes between this and the removal.
    await beforeRemove?.();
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
    const absent = isWorktreeAbsent(worktree);
    const committedOwned = !absent && matrixRows(providerId).some((r) => r.kind === 'antigravity-mcp')
      ? await readCommittedAntigravityMcpOwnership(worktree)
      : null;
    const detected = absent ? [] : detectMatrixInputs(worktree, providerId, options, committedOwned);
    if (detected.length === 0) {
      return { provider: providerId, status: 'clean', findings: [], isolatedPaths: [] };
    }

    const rels = detected.map((d) => d.relativePath);
    const tracked = await trackedFiles(worktree, rels, 4 * 1024 * 1024);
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

      const safeNoLinks = await insideWithoutLinks(worktree, fullPath);
      const canIsolate = item.allowIsolate && safeNoLinks && trackedState === false && !!backupRoot;

      const found = (action: ManagedNativeInputFinding['action'], suffix: string) => {
        findings.push({ provider: providerId, family: item.entry.family, relativePath: item.relativePath, action, reason: `${item.reason}${suffix}` });
      };

      if (canIsolate && mode === 'enforce') {
        isolatedPaths.push(await isolatePath(worktree, item.relativePath, backupRoot!, options.beforeRemove));
        found('isolated', '; isolated out of the worktree before launch');
      } else if (canIsolate) {
        found('isolated', '; will be isolated out of the worktree at next start');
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
        found('refused', suffix);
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
