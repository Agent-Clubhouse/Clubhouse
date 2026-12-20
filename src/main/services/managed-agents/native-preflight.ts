/**
 * Session-scoped native executable-input launch preflight & isolation (#6004 Phase 1B-1).
 *
 * Before every managed agent start, restart, or resume (including after
 * `git pull` / `git checkout` while sleeping or running), inventories ambient
 * loose/native executable provider inputs in the worktree against the
 * four-provider evidence matrix:
 *
 * - Untracked standalone ambient executable artifacts (unmanaged plugin
 *   manifests/bundles, ambient hook files, loose MCP configs) are isolated out
 *   of the worktree into `backupRoot/isolated-native-inputs/` when safe
 *   (`insideWithoutLinks` and proven untracked by git).
 * - Tracked ambient executable inputs, symlinks/junctions, shared config files
 *   carrying unreviewed executable entries, or any input when git status or
 *   backup isolation cannot be verified FAIL CLOSED with `ManagedStartRefused`
 *   (`native_input_unisolated`).
 *
 * Preview mode (`inspectNativeInputs`) is strictly read-only and never mutates
 * the worktree.
 */
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import type {
  ManagedNativeInputFinding,
  ManagedNativeInputPreflightReport,
  ManagedPluginTargetProvider,
} from '../../../shared/managed-agents-types';
import { ANTIGRAVITY_PATHS, ANTIGRAVITY_PROVIDER_ID, ANTIGRAVITY_STATUS_HOOK_NAME } from '../../../shared/providers/antigravity';
import { isClubhouseHookEntry, stripClubhouseHooks } from '../config-pipeline';
import { appLog } from '../log-service';
import { assertRemoteManagementAuthority } from '../remote-management-authority';
import { ManagedStartRefused } from './start-refused';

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
  { provider: ANTIGRAVITY_PROVIDER_ID, family: 'mcp', relativePath: ANTIGRAVITY_PATHS.mcpConfig, kind: 'symlink-only', isolatable: false, reloadResumeRule: 'recheck_every_launch_and_resume' },
];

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

async function readBoundedUtf8(file: string): Promise<{ ok: true; text: string } | { ok: false; reason: string }> {
  try {
    const st = await fsp.lstat(file);
    if (st.isSymbolicLink() || !st.isFile()) return { ok: false, reason: 'path is not an ordinary file' };
    if (st.size > MAX_INSPECT_BYTES) return { ok: false, reason: 'file exceeds bounded preflight inspection limit' };
    return { ok: true, text: await fsp.readFile(file, 'utf8') };
  } catch {
    // telemetry-exempt: unreadable file fails closed in preflight
    return { ok: false, reason: 'file could not be read safely' };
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
    if (!parsed.hooks || typeof parsed.hooks !== 'object' || Array.isArray(parsed.hooks)) {
      return 'contains an unreadable hooks section';
    }
    const stripped = stripClubhouseHooks(parsed);
    if (hasNonEmptyRecord(stripped.hooks)) {
      return 'contains unreviewed non-Clubhouse hooks';
    }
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
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return 'is not a valid hooks JSON object';
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.hooks !== undefined) {
    if (!obj.hooks || typeof obj.hooks !== 'object' || Array.isArray(obj.hooks)) {
      return 'contains an unreadable hooks section';
    }
    const stripped = stripClubhouseHooks(obj);
    if (hasNonEmptyRecord(stripped.hooks)) {
      return 'contains unreviewed non-Clubhouse hook handlers';
    }
    return null;
  }
  // Top-level event map (e.g. { PreToolUse: [...] })
  const stripped = stripClubhouseHooks({ hooks: obj });
  if (hasNonEmptyRecord(stripped.hooks)) {
    return 'contains unreviewed non-Clubhouse hook handlers';
  }
  return null;
}

function isClubhouseAntigravityHookGroup(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const events = Object.values(value as Record<string, unknown>);
  if (events.length === 0) return true;
  for (const entries of events) {
    if (!Array.isArray(entries)) return false;
    for (const entry of entries) {
      if (!isClubhouseHookEntry(entry)) return false;
    }
  }
  return true;
}

function hasAmbientAntigravityHooks(raw: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsoncComments(raw));
  } catch {
    // telemetry-exempt: unreadable hooks file fails closed
    return 'cannot be parsed safely as hooks JSON';
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return 'is not a valid hooks object';
  }
  const obj = parsed as Record<string, unknown>;
  for (const [key, val] of Object.entries(obj)) {
    if (key === ANTIGRAVITY_STATUS_HOOK_NAME) {
      if (!isClubhouseAntigravityHookGroup(val)) {
        return 'contains a modified or non-Clubhouse clubhouse-status hook';
      }
      continue;
    }
    return `contains unreviewed ambient hook "${key}"`;
  }
  return null;
}

function hasAmbientCodexToml(raw: string): string | null {
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    if (/^\[\s*mcp_servers(?:\.|\s*\])/.test(line) || /^mcp_servers(?:\.|\s*=)/.test(line)) {
      return 'declares ambient MCP servers in .codex/config.toml';
    }
    if (/^\[\s*hooks(?:\.|\s*\])/.test(line) || /^hooks(?:\.|\s*=)/.test(line)) {
      return 'declares ambient hooks in .codex/config.toml';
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
}

async function readDirSafe(dir: string): Promise<string[] | null> {
  try {
    return await fsp.readdir(dir);
  } catch {
    // telemetry-exempt: unreadable directory fails closed in preflight
    return null;
  }
}

async function detectMatrixInputs(worktree: string, providerId: string): Promise<DetectedInput[]> {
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
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        if (entry.kind === 'claude-local-settings') continue;
        detected.push({ entry, relativePath: entry.relativePath, reason: `${entry.relativePath} is not a JSON object`, allowIsolate: false });
        continue;
      }
      const problem = hasAmbientClaudeSettings(parsed as Record<string, unknown>);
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

    if (entry.kind === 'codex-toml') {
      const problem = hasAmbientCodexToml(content.text);
      if (problem) {
        detected.push({ entry, relativePath: entry.relativePath, reason: problem, allowIsolate: false });
      }
    }
  }

  return detected;
}

async function isolatePath(worktree: string, relativePath: string, backupRoot: string): Promise<string> {
  const fullPath = path.join(worktree, relativePath);
  if (!(await pathIsSafeWithoutLinks(worktree, fullPath))) {
    throw new ManagedStartRefused('native_input_unisolated', `Refused to isolate ${relativePath} because it is reached through a link.`);
  }
  const safeName = relativePath.replace(/[^A-Za-z0-9._-]/g, '_');
  const destDir = path.join(backupRoot, 'isolated-native-inputs');
  const dest = path.join(destDir, `${Date.now()}-${safeName}`);
  assertRemoteManagementAuthority();
  await fsp.mkdir(destDir, { recursive: true });
  assertRemoteManagementAuthority();
  await fsp.cp(fullPath, dest, { recursive: true, verbatimSymlinks: true });
  assertRemoteManagementAuthority();
  await fsp.rm(fullPath, { recursive: true, force: true });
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
): Promise<ManagedNativeInputPreflightReport> {
  const detected = await detectMatrixInputs(worktree, providerId);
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
}

/** Read-only preflight inspection for previews. Never modifies files on disk. */
export function inspectNativeInputs(worktree: string, providerId: string, backupRoot?: string): Promise<ManagedNativeInputPreflightReport> {
  return evaluatePreflight(worktree, providerId, 'preview', backupRoot);
}

/**
 * Enforcing launch/resume preflight. Isolates safe untracked ambient inputs
 * when `backupRoot` is provided, and throws `ManagedStartRefused`
 * (`native_input_unisolated`) if any ambient executable input remains unisolated.
 */
export function enforceNativeInputPreflight(worktree: string, providerId: string, backupRoot?: string): Promise<ManagedNativeInputPreflightReport> {
  return evaluatePreflight(worktree, providerId, 'enforce', backupRoot);
}
