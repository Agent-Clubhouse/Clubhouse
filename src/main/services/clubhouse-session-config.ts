/**
 * Filter Clubhouse-generated per-session MCP and hook entries from worktree
 * config files before capturing checkpoints, diffs, exports, or restores.
 *
 * Pure user-authored files are returned unchanged (exact bytes kept). Files
 * mixing user-authored settings and app-managed entries keep only the
 * user-authored content. Files generated wholly by Clubhouse are marked to
 * omit so checkpoints and exports never capture ephemeral runtime config.
 */

import * as path from 'path';
import {
  CLUBHOUSE_NONCE_ENV,
  isClubhouseMcpEntry,
  isEnvReference,
  scrubClubhouseNonceToml,
  stripClubhouseMcpToml,
} from './clubhouse-mcp/injection';
import { stripClubhouseHooks } from './config-pipeline';
import { ANTIGRAVITY_STATUS_HOOK_NAME } from '../../shared/providers/antigravity';

/**
 * Worktree-relative paths (POSIX separators) where providers let Clubhouse
 * write per-session MCP bridge or hook config.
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

export type SessionConfigFilterResult =
  | { kind: 'unchanged' }
  | { kind: 'omit' }
  | { kind: 'replace'; content: string };

const LOOPBACK_MCP_URL_RE = /^http:\/\/(?:127\.0\.0\.1|localhost):\d{1,5}\/mcp\/[^/\s]+$/;
const SESSION_HEADER_KEY = 'x-clubhouse-nonce';

const TOML_HEADER_RE = /^\s*\[([^\]]+)\]\s*$/;
const TOML_BRIDGE_ENV_KEY_RE = /^\s*["']?(?:CLUBHOUSE_HOOK_NONCE|CLUBHOUSE_MCP_PORT|CLUBHOUSE_MCP_FALLBACK_PORT|CLUBHOUSE_AGENT_ID|CLUBHOUSE_MCP_FALLBACK_AGENT_ID)["']?\s*=/;

function normalizeRelPath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\/+/, '');
}

function matchesSuffix(relPath: string, suffix: string): boolean {
  const normalized = normalizeRelPath(relPath);
  return normalized === suffix || normalized.endsWith(`/${suffix}`);
}

/** Whether `relPath` is a provider config file Clubhouse may write per session. */
export function isSessionConfigPath(relPath: string): boolean {
  const normalized = normalizeRelPath(relPath);
  return SESSION_CONFIG_FILES.some((file) => normalized === file || normalized.endsWith(`/${file}`));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Whether a parsed MCP server definition is Clubhouse's app-managed bridge entry. */
function isAppManagedMcpEntry(entry: unknown): boolean {
  if (isClubhouseMcpEntry(entry)) return true;
  if (!isRecord(entry)) return false;

  if (typeof entry.command === 'string') {
    const cmdBase = path.win32.basename(entry.command).toLowerCase();
    const args = entry.args;
    if ((cmdBase === 'node' || cmdBase === 'node.exe')
      && Array.isArray(args)
      && args.length === 1
      && typeof args[0] === 'string'
      && path.win32.basename(args[0]) === 'clubhouse-mcp-bridge.js') {
      return true;
    }
  }

  if (typeof entry.url === 'string' && LOOPBACK_MCP_URL_RE.test(entry.url)) {
    const hasHeader = (map: unknown): boolean =>
      isRecord(map) && Object.keys(map).some((k) => k.toLowerCase() === SESSION_HEADER_KEY);
    if (hasHeader(entry.headers) || hasHeader(entry.headersFromEnv)) return true;
  }

  return false;
}

/** Remove literal app session env/header values from a user server definition. Returns true if changed. */
function scrubServerRuntimeFields(entry: Record<string, unknown>): { entry: Record<string, unknown>; changed: boolean } {
  let changed = false;
  const copy: Record<string, unknown> = { ...entry };

  if (isRecord(copy.env)) {
    const envCopy = { ...copy.env };
    if (CLUBHOUSE_NONCE_ENV in envCopy && !isEnvReference(envCopy[CLUBHOUSE_NONCE_ENV])) {
      delete envCopy[CLUBHOUSE_NONCE_ENV];
      changed = true;
      if (Object.keys(envCopy).length > 0) copy.env = envCopy;
      else delete copy.env;
    }
  }

  if (isRecord(copy.headers)) {
    const headersCopy = { ...copy.headers };
    let headerChanged = false;
    for (const [k, v] of Object.entries(headersCopy)) {
      if (k.toLowerCase() === SESSION_HEADER_KEY && !isEnvReference(v)) {
        delete headersCopy[k];
        headerChanged = true;
      }
    }
    if (headerChanged) {
      changed = true;
      if (Object.keys(headersCopy).length > 0) copy.headers = headersCopy;
      else delete copy.headers;
    }
  }

  return { entry: changed ? copy : entry, changed };
}

/** Strip app-managed MCP bridge entries and literal session fields from a parsed JSON config. */
function stripAppManagedMcp(config: Record<string, unknown>): { cleaned: Record<string, unknown>; changed: boolean } {
  let changed = false;
  const next: Record<string, unknown> = { ...config };

  for (const containerKey of ['mcpServers', 'mcp_servers'] as const) {
    const servers = next[containerKey];
    if (!isRecord(servers)) continue;

    let containerChanged = false;
    const kept: Record<string, unknown> = {};
    for (const [name, rawEntry] of Object.entries(servers)) {
      if (isAppManagedMcpEntry(rawEntry)) {
        containerChanged = true;
        continue;
      }
      if (isRecord(rawEntry)) {
        const scrubbed = scrubServerRuntimeFields(rawEntry);
        if (scrubbed.changed) containerChanged = true;
        kept[name] = scrubbed.entry;
      } else {
        kept[name] = rawEntry;
      }
    }

    if (containerChanged) {
      changed = true;
      if (Object.keys(kept).length > 0) next[containerKey] = kept;
      else delete next[containerKey];
    }
  }

  return { cleaned: changed ? next : config, changed };
}

/** Strip Antigravity's top-level `clubhouse-status` hook member when present. */
function stripAntigravityStatusHook(config: Record<string, unknown>): { cleaned: Record<string, unknown>; changed: boolean } {
  const statusHook = config[ANTIGRAVITY_STATUS_HOOK_NAME];
  if (!isRecord(statusHook)) return { cleaned: config, changed: false };

  const before = JSON.stringify(statusHook);
  const stripped = stripClubhouseHooks({ hooks: statusHook });
  const remaining = stripped.hooks;
  const after = remaining === undefined ? '' : JSON.stringify(remaining);
  if (before === after) return { cleaned: config, changed: false };

  const next = { ...config };
  if (remaining !== undefined) next[ANTIGRAVITY_STATUS_HOOK_NAME] = remaining;
  else delete next[ANTIGRAVITY_STATUS_HOOK_NAME];
  return { cleaned: next, changed: true };
}

/** Whether `[mcp_servers.clubhouse]` in a TOML file belongs to Clubhouse's bridge. */
function hasClubhouseBridgeTomlSection(toml: string): boolean {
  let section: 'bridge' | 'env' | null = null;
  for (const rawLine of toml.split(/\r?\n/)) {
    const line = rawLine.trim();
    const header = line.match(TOML_HEADER_RE);
    if (header) {
      const key = header[1].trim();
      section = key === 'mcp_servers.clubhouse' ? 'bridge' : key === 'mcp_servers.clubhouse.env' ? 'env' : null;
      continue;
    }
    if (section === 'bridge' && line.includes('clubhouse-mcp-bridge.js')) return true;
    if (section === 'env' && TOML_BRIDGE_ENV_KEY_RE.test(line)) return true;
  }
  return false;
}

function sanitizeTomlSessionConfig(content: string): SessionConfigFilterResult {
  let next = content;
  if (hasClubhouseBridgeTomlSection(next)) {
    next = stripClubhouseMcpToml(next);
  }
  next = scrubClubhouseNonceToml(next);

  if (next === content) return { kind: 'unchanged' };
  const trimmed = next.trim();
  if (trimmed.length === 0) return { kind: 'omit' };
  return { kind: 'replace', content: `${trimmed}\n` };
}

function sanitizeJsonSessionConfig(relPath: string, content: string): SessionConfigFilterResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    // Not valid JSON: leave user bytes untouched.
    return { kind: 'unchanged' };
  }
  if (!isRecord(parsed)) return { kind: 'unchanged' };

  const mcpResult = stripAppManagedMcp(parsed);
  let current = mcpResult.cleaned;
  let changed = mcpResult.changed;

  if ('hooks' in current) {
    const beforeHooks = JSON.stringify(current.hooks);
    const stripped = stripClubhouseHooks(current);
    const afterHooks = 'hooks' in stripped ? JSON.stringify(stripped.hooks) : undefined;
    if (beforeHooks !== afterHooks) {
      current = stripped;
      changed = true;
    }
  }

  if (matchesSuffix(relPath, '.agents/hooks.json')) {
    const agyResult = stripAntigravityStatusHook(current);
    if (agyResult.changed) {
      current = agyResult.cleaned;
      changed = true;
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

/**
 * Filter Clubhouse-generated session config from `content` at `relPath`.
 * Returns `unchanged` when no app-managed entries are present, `omit` when
 * the file was wholly generated by Clubhouse, or `replace` with only the
 * remaining user-authored content.
 */
export function sanitizeSessionConfig(relPath: string, content: string): SessionConfigFilterResult {
  if (!isSessionConfigPath(relPath)) return { kind: 'unchanged' };
  if (normalizeRelPath(relPath).endsWith('.toml')) {
    return sanitizeTomlSessionConfig(content);
  }
  return sanitizeJsonSessionConfig(relPath, content);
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

/** Canonical sorted-key JSON representation, or null if not valid JSON. */
export function canonicalJsonText(text: string): string | null {
  try {
    return canonicalValue(JSON.parse(text));
  } catch {
    return null;
  }
}
