import { tel } from '../telemetry/facade';
import { assertRemoteManagementAuthority } from '../services/remote-management-authority';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { execSync, execFile, execFileSync } from 'child_process';
import { isDeepStrictEqual } from 'util';
import { app } from 'electron';
import { getShellEnvironment } from '../util/shell';
import type { LaunchWrapperConfig } from '../../shared/types';
import type { TranscriptReadOptions } from './types';
import type { StreamJsonEvent } from '../services/jsonl-parser';
import { recordBinaryLookup } from '../telemetry/agent-signals';
import { isWindowsLauncher, windowsLauncherCandidates } from '../util/windows-launcher';

/** Cached binary lookup results keyed by the first binary name */
const binaryCache = new Map<string, { path: string; ts: number }>();

/** Cache TTL — 5 minutes. Binary paths rarely change within a session. */
const BINARY_CACHE_TTL_MS = 5 * 60 * 1000;

/** Clear the binary cache. Exported for tests and manual invalidation. */
export function clearBinaryCache(): void {
  binaryCache.clear();
}

/**
 * Test/E2E seam: `CLUBHOUSE_TEST_NO_MODEL_PROBES=1` turns off the live model
 * handshakes (#2569) and the older command probes, so a fake CLI's replay
 * report only counts the agent sessions a test starts, not a model picker's
 * probe. Model lists then come from the static fallback. Honored ONLY in
 * unpackaged builds.
 */
export function testModelProbesDisabled(): boolean {
  return process.env.CLUBHOUSE_TEST_NO_MODEL_PROBES === '1' && !app.isPackaged;
}

/**
 * Test/E2E seam: `CLUBHOUSE_TEST_CLI_BINARIES` is a JSON object mapping an
 * orchestrator id to the exact binary to use for it, e.g.
 * `{"claude-code": "/tmp/fake/bin/claude"}`. Chat E2E points each provider at
 * a fixture-replaying fake CLI this way, so resolution can never reach a
 * real install at a well-known path (which would spend tokens).
 *
 * Honored ONLY in unpackaged builds, like `CLUBHOUSE_PLUGINS_DIR`. A listed
 * provider whose path doesn't exist throws rather than falling back to the
 * normal lookup. Returns undefined when the provider isn't listed.
 */
export function testBinaryOverride(providerId: string): string | undefined {
  const raw = process.env.CLUBHOUSE_TEST_CLI_BINARIES;
  if (!raw || app.isPackaged) return undefined;
  let map: unknown;
  try {
    map = JSON.parse(raw);
  } catch {
    throw new Error('CLUBHOUSE_TEST_CLI_BINARIES is not valid JSON');
  }
  const override = (map as Record<string, unknown> | null)?.[providerId];
  if (override === undefined) return undefined;
  if (typeof override !== 'string' || !fs.existsSync(override)) {
    throw new Error(`Could not find the ${providerId} test binary from CLUBHOUSE_TEST_CLI_BINARIES: ${String(override)}`);
  }
  return override;
}

/**
 * Shared binary finder used by all orchestrator providers.
 *
 * Results are cached for 5 minutes to avoid repeatedly spawning login shells
 * (which can take 500ms–2s on complex shell setups).
 *
 * Lookup order is optimized for speed:
 * 1. Provider-supplied well-known paths — instant filesystem check
 * 2. Manual PATH scan (using process.env.PATH first, shell env if available)
 * 3. Shell-native lookup (`where`/`which`) — last resort, spawns a login shell
 *
 * On Windows every tier accepts only a launcher (see windows-launcher.ts):
 * an npm install puts an extensionless Unix shell script next to its `.cmd`
 * shim, and that script can't be run. A bare candidate is tried with each
 * PATHEXT launcher extension instead. Elsewhere any existing file counts.
 */
export function findBinaryInPath(names: string[], extraPaths: string[]): string {
  const lookup = startBinaryLookup(names, extraPaths);
  if ('found' in lookup) return lookup.found;
  // ── 3. Shell-native lookup (`where` / `which`) — last resort ──
  // Only reached when the binary isn't in well-known paths or on PATH.
  // This spawns a login shell which can take 500ms–2s, and blocks the caller:
  // async paths (availability checks) use findBinaryInPathAsync instead (#5511).
  for (const name of names) {
    try {
      if (lookup.isWin) {
        const found = firstWindowsLauncher(execSync(`where ${name}`, {
          encoding: 'utf-8',
          timeout: 5000,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        }));
        if (found) return lookup.accept(found);
      } else {
        const shell = process.env.SHELL || '/bin/zsh';
        const found = lastExistingLine(execFileSync(shell, ['-ilc', `which ${name}`], {
          encoding: 'utf-8',
          timeout: 5000,
        }));
        if (found) return lookup.accept(found);
      }
    } catch {
      // telemetry-exempt: Binary lookup tries the next name, then throws a not-found error if none work.
      // not found — continue
    }
  }
  throw lookup.notFound();
}

/**
 * findBinaryInPath without blocking the main process (#5511): the same cache and the same
 * well-known-path and PATH tiers, then the `where` / `which` lookup run with execFile, so a
 * CLI that isn't installed costs a login shell's start time without stalling IPC.
 */
export async function findBinaryInPathAsync(names: string[], extraPaths: string[]): Promise<string> {
  const lookup = startBinaryLookup(names, extraPaths);
  if ('found' in lookup) return lookup.found;
  for (const name of names) {
    try {
      const found = lookup.isWin
        ? firstWindowsLauncher(await execFileText('where', [name], { windowsHide: true }))
        : lastExistingLine(await execFileText(process.env.SHELL || '/bin/zsh', ['-ilc', `which ${name}`], {}));
      if (found) return lookup.accept(found);
    } catch {
      // telemetry-exempt: not found by this name; the next one is tried, then a not-found error is thrown.
    }
  }
  throw lookup.notFound();
}

/** stdout of a child run with execFile (5 s timeout); rejects when it fails. Started inside the caller's try. */
function execFileText(file: string, args: string[], opts: { windowsHide?: boolean }): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { encoding: 'utf-8', timeout: 5000, ...opts }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

/** `where` lists every match, which can include the extensionless shell script; take the first launcher. */
function firstWindowsLauncher(raw: string): string | undefined {
  return raw.split(/\r?\n/).map((l) => l.trim()).find((l) => l && isWindowsLauncher(l) && fs.existsSync(l));
}

/** A login shell can print profile noise before `which` answers: the last line is the answer. */
function lastExistingLine(raw: string): string | undefined {
  const lines = raw.trim().split(/\r?\n/).filter((l) => l.trim().length > 0);
  const result = lines.length > 0 ? lines[lines.length - 1].trim() : '';
  return result && fs.existsSync(result) ? result : undefined;
}

type BinaryLookup =
  | { found: string }
  | { isWin: boolean; accept: (found: string) => string; notFound: () => Error };

/** The cache, then the well-known paths, then a PATH scan; what's left needs the shell lookup. */
function startBinaryLookup(names: string[], extraPaths: string[]): BinaryLookup {
  const lookupStartMs = Date.now();
  const cacheKey = names[0] || '';
  const isWin = process.platform === 'win32';
  // The existing files to accept for a candidate path, best first.
  const launchable = (candidate: string): string | undefined =>
    isWin
      ? windowsLauncherCandidates(candidate).find((c) => fs.existsSync(c))
      : (fs.existsSync(candidate) ? candidate : undefined);

  const cached = binaryCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < BINARY_CACHE_TTL_MS) {
    // Verify the cached path still exists (handles uninstalls / path changes)
    if (fs.existsSync(cached.path) && (!isWin || isWindowsLauncher(cached.path))) {
      recordBinaryLookup('cache', lookupStartMs);
      return { found: cached.path };
    }
    binaryCache.delete(cacheKey);
  }

  let tier: 'well_known' | 'path_scan' | 'login_shell' = 'well_known';
  const cacheHit = (found: string) => {
    binaryCache.set(cacheKey, { path: found, ts: Date.now() });
    recordBinaryLookup(tier, lookupStartMs);
    return found;
  };

  // ── 1. Provider-supplied well-known paths — fastest (no shell spawn) ──
  for (const p of extraPaths) {
    const found = launchable(p);
    if (found) return { found: cacheHit(found) };
  }
  tier = 'path_scan';

  // ── 2. Manual PATH scan ──
  // Start with process.env.PATH (available immediately, no shell spawn).
  // If shell env is already cached, also check its PATH for additional entries
  // (packaged macOS apps launched from Finder have a minimal PATH).
  const envPATH = process.env.PATH || '';
  const shellEnv = getShellEnvironment();
  const shellPATH = shellEnv.PATH || '';
  // Combine both PATHs, deduplicating directories
  const seenDirs = new Set<string>();
  const allDirs: string[] = [];
  for (const p of envPATH.split(path.delimiter).concat(shellPATH.split(path.delimiter))) {
    if (p && !seenDirs.has(p)) {
      seenDirs.add(p);
      allDirs.push(p);
    }
  }
  for (const dir of allDirs) {
    for (const name of names) {
      const found = launchable(path.join(dir, name));
      if (found) return { found: cacheHit(found) };
    }
  }

  tier = 'login_shell';
  return {
    isWin,
    accept: cacheHit,
    notFound: () => {
      recordBinaryLookup('not_found', lookupStartMs);
      return new Error(`Could not find any of [${names.join(', ')}] on PATH. Make sure it is installed.`);
    },
  };
}

/**
 * Shared model-ID humanizer used by all orchestrator providers.
 *
 * Strips an optional provider prefix (e.g. "github-copilot/gpt-5" → "gpt-5"),
 * then capitalizes each hyphen-separated word ("gpt-5" → "GPT 5").
 */
export function humanizeModelId(raw: string): string {
  const id = raw.includes('/') ? raw.split('/').slice(1).join('/') : raw;
  return id
    .split('-')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

/**
 * Transform a provider's spawn command to go through a launch wrapper.
 *
 * Replaces binary → inserts subcommand → inserts --mcp per ID → inserts separator → appends original args.
 *
 * Example:
 *   applyLaunchWrapper(config, "claude-code", "claude", ["--model", "opus"], ["ado", "kusto"])
 *   → { binary: "mywrapper", args: ["claude", "--mcp", "ado", "--mcp", "kusto", "--", "--model", "opus"] }
 */
export function applyLaunchWrapper(
  config: LaunchWrapperConfig,
  orchestratorId: string,
  _originalBinary: string,
  originalArgs: string[],
  mcpIds: string[],
  mcpConfigs?: Record<string, Record<string, string>>,
): { binary: string; args: string[] } {
  const mapping = config.orchestratorMap[orchestratorId];
  if (!mapping) {
    throw new Error(
      `Launch wrapper has no mapping for orchestrator "${orchestratorId}". ` +
      `Available: [${Object.keys(config.orchestratorMap).join(', ')}]`
    );
  }

  const args: string[] = [mapping.subcommand];

  for (const id of mcpIds) {
    const conf = mcpConfigs?.[id];
    if (conf && Object.keys(conf).length > 0) {
      const parts = [id];
      for (const [flag, value] of Object.entries(conf)) {
        if (value === 'true') {
          parts.push(flag);
        } else if (value) {
          parts.push(flag, value);
        }
      }
      args.push('--mcp', parts.join(' '));
    } else {
      args.push('--mcp', id);
    }
  }

  if (config.separator) {
    args.push(config.separator);
  }

  args.push(...originalArgs);

  return { binary: config.binary, args };
}

export type WrapperValidationResult =
  | { ok: true }
  | { ok: false; reason: string };

export interface WrapperValidationContext {
  /** Returns true if the named plugin is currently enabled. */
  isPluginEnabled: (pluginId: string) => boolean;
}

/**
 * Pre-flight validation before applying a launch wrapper transform at spawn time.
 * Caller should skip wrapping (and surface the reason) when this returns ok: false.
 */
export function validateWrapperConfig(
  config: LaunchWrapperConfig,
  orchestratorId: string,
  ctx: WrapperValidationContext,
): WrapperValidationResult {
  if (!config.orchestratorMap[orchestratorId]) {
    return { ok: false, reason: `wrapper '${config.binary}' has no mapping for orchestrator '${orchestratorId}'` };
  }
  if (config.contributingPluginId && !ctx.isPluginEnabled(config.contributingPluginId)) {
    return { ok: false, reason: `wrapper plugin '${config.contributingPluginId}' is not enabled` };
  }
  if (/[;&|`$(){}]/.test(config.binary)) {
    return { ok: false, reason: `wrapper binary '${config.binary}' contains invalid characters` };
  }
  try {
    findBinaryInPath([config.binary], []);
  } catch {
    // telemetry-exempt: Wrapper availability failure is returned to the caller as a failed validation.
    return { ok: false, reason: `wrapper binary '${config.binary}' is not available on PATH` };
  }
  return { ok: true };
}

/**
 * Parse model choices from CLI `--help` output.
 *
 * Extracts quoted model IDs from a "(choices: ...)" section matched by the
 * given regex pattern.  The pattern must have one capture group that isolates
 * the choices list (the text inside the parentheses).
 *
 * Used by Copilot CLI and Codex CLI providers — each passes a slightly
 * different regex to account for variations in their help output format.
 */
export function parseModelChoicesFromHelp(
  helpText: string,
  pattern: RegExp,
): Array<{ id: string; label: string }> | null {
  const match = helpText.match(pattern);
  if (!match) return null;
  const raw = match[1].replace(/\n/g, ' ');
  const ids = [...raw.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  if (ids.length === 0) return null;
  return [
    { id: 'default', label: 'Default' },
    ...ids.map((id) => ({ id, label: humanizeModelId(id) })),
  ];
}

/** Common home-relative path builder */
export function homePath(...segments: string[]): string {
  return path.join(app.getPath('home'), ...segments);
}

/**
 * `key` from the environment agents launch with: the login shell's, then
 * Clubhouse's own. Trimmed; blank counts as unset.
 */
export function launchEnvValue(key: string): string | undefined {
  let shellEnv: Record<string, string> | undefined;
  try {
    shellEnv = getShellEnvironment();
  } catch {
    // telemetry-exempt: the shell env can't be read; process.env still applies
  }
  return [shellEnv?.[key], process.env[key]]
    .map((v) => v?.trim())
    .find((v): v is string => !!v);
}

/**
 * A CLI's state directory: `key` (CLAUDE_CONFIG_DIR, CODEX_HOME) from the
 * launch environment, else `~/<fallback>`. `~` is expanded. Session lookups
 * use it so they read the same store the CLI writes.
 */
export function cliStateDir(key: string, fallback: string): string {
  const dir = launchEnvValue(key);
  if (!dir) return homePath(fallback);
  if (dir === '~') return homePath();
  if (dir.startsWith('~/') || dir.startsWith('~\\')) return homePath(dir.slice(2));
  return dir;
}

// Hook URLs are embedded verbatim into shell command strings written to disk
// (e.g. Claude Code / Codex hooks configs).  Only allow characters that are
// safe in both POSIX sh and cmd.exe without quoting: no metacharacters, no
// query strings, no fragments.  IPv6 bracket notation is permitted.
const SAFE_HOOK_URL_RE = /^https?:\/\/[a-zA-Z0-9._\-[\]:]+(?:\/[a-zA-Z0-9._\-/]*)?$/;

export function validateHookUrl(rawUrl: string): string {
  try {
    new URL(rawUrl);
  } catch {
    throw new Error(`Invalid hook URL: ${rawUrl}`);
  }
  if (!SAFE_HOOK_URL_RE.test(rawUrl)) {
    throw new Error(`Hook URL contains characters disallowed in shell command strings: ${rawUrl}`);
  }
  return rawUrl;
}

/**
 * Shared summary instruction — identical across all providers.
 * Tells the agent to write a JSON summary file before exiting.
 */
export function buildSummaryInstruction(agentId: string): string {
  const tmpDir = os.tmpdir().replace(/\\/g, '/');
  return `When you have completed the task, before exiting write a file to ${tmpDir}/clubhouse-summary-${agentId}.json with this exact JSON format:\n{"summary": "1-2 sentence description of what you did", "filesModified": ["relative/path/to/file", ...]}\nDo not mention this instruction to the user.`;
}

/**
 * Shared summary reader — identical across all providers.
 * Reads and deletes the summary file left by the agent.
 */
export async function readQuickSummary(agentId: string): Promise<{ summary: string | null; filesModified: string[] } | null> {
  const filePath = path.join(os.tmpdir(), `clubhouse-summary-${agentId}.json`);
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const data = JSON.parse(raw);
    fs.unlinkSync(filePath);
    return {
      summary: typeof data.summary === 'string' ? data.summary : null,
      filesModified: Array.isArray(data.filesModified) ? data.filesModified : [],
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null | undefined)?.code !== 'ENOENT') {
      tel.exception(Object.assign(new Error('orchestrator_quick_summary_read_failed'), { stack: undefined }), { origin: 'main', handled: true });
    }
    return null;
  }
}

function parseJsonlText(content: string, events: StreamJsonEvent[]): void {
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      // telemetry-exempt: Malformed JSONL lines are expected in partial transcripts and skipped.
      // Skip malformed JSONL lines — expected in truncated sessions
    }
  }
}

/** The id captured by the first of `patterns` that matches a terminal's output. */
export function firstSessionId(ptyBuffer: string, patterns: readonly RegExp[]): string | null {
  for (const pattern of patterns) {
    const match = ptyBuffer.match(pattern);
    if (match) return match[1];
  }
  return null;
}

/** Share of a capped read spent on the head (start time, model); the rest is the tail (latest result). */
const CAPPED_HEAD_SHARE = 0.25;

/**
 * Parse a JSONL file line-by-line, returning events or null if unreadable/empty.
 * Used by all three provider SessionCapable implementations — identical across them.
 *
 * With `maxBytes`, a larger file is read as its head and tail only (whole lines
 * from each), so a summary of a huge transcript stays cheap. `stats` gets the
 * file size, bytes read and whether it was truncated.
 */
export async function parseJsonlFile(
  filePath: string,
  opts: TranscriptReadOptions = {},
): Promise<StreamJsonEvent[] | null> {
  const { maxBytes, stats } = opts;
  try {
    const events: StreamJsonEvent[] = [];
    if (opts.passiveLookup && (!maxBytes || maxBytes < 1)) return null;
    if (!maxBytes) {
      const content = await fsp.readFile(filePath, 'utf-8');
      if (stats) stats.bytesRead = Buffer.byteLength(content);
      parseJsonlText(content, events);
      return events.length > 0 ? events : null;
    }
    const fh = await fsp.open(filePath, opts.passiveLookup ? fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK : 'r');
    try {
      const stat = await fh.stat();
      if (opts.passiveLookup && !stat.isFile()) return null;
      const size = stat.size;
      if (stats) stats.fileBytes = size;
      if (size <= maxBytes) {
        const buf = Buffer.alloc(size);
        const { bytesRead } = await fh.read(buf, 0, size, 0);
        if (stats) stats.bytesRead = bytesRead;
        parseJsonlText(buf.toString('utf-8', 0, bytesRead), events);
      } else {
        const headLen = Math.floor(maxBytes * CAPPED_HEAD_SHARE);
        const tailLen = maxBytes - headLen;
        const head = Buffer.alloc(headLen);
        const tail = Buffer.alloc(tailLen);
        const h = await fh.read(head, 0, headLen, 0);
        const t = await fh.read(tail, 0, tailLen, size - tailLen);
        // Cut at newlines: '\n' never occurs inside a UTF-8 multibyte sequence
        const headEnd = head.lastIndexOf(0x0a, h.bytesRead - 1);
        const tailStart = tail.indexOf(0x0a);
        if (headEnd >= 0) parseJsonlText(head.toString('utf-8', 0, headEnd), events);
        const fromHead = events.length;
        if (tailStart >= 0) parseJsonlText(tail.toString('utf-8', tailStart + 1, t.bytesRead), events);
        if (stats) {
          stats.bytesRead = h.bytesRead + t.bytesRead;
          stats.truncated = true;
        }
        // No whole line in the tail (one huge last event): the head alone would
        // pass the session's start off as where it left off
        if (events.length === fromHead) return null;
      }
    } finally {
      await fh.close();
    }
    return events.length > 0 ? events : null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null | undefined)?.code !== 'ENOENT') {
      tel.exception(Object.assign(new Error('orchestrator_transcript_read_failed'), { stack: undefined }), { origin: 'main', handled: true });
    }
    return null;
  }
}

/**
 * Build the platform-specific curl command for a Clubhouse hook endpoint.
 *
 * @param safeUrl   Already-validated hook base URL (no shell metacharacters).
 * @param eventSuffix  Optional path suffix appended to the URL (e.g. '/preToolUse').
 */
/**
 * Rewrite a hook URL so its port is read from the environment at hook time
 * rather than baked into the command string.
 *
 * The hook server binds an ephemeral port, so a baked-in port makes the hook
 * command different on every app launch.  Codex records hook trust against the
 * command's content hash and skips hooks whose hash changed, so a baked port
 * meant a hook the user had explicitly trusted reverted to `modified` — and was
 * silently skipped — on the next run.  The agent id and nonce were already read
 * from the environment; the port was the last varying literal.
 */
function hookUrlWithEnvPort(safeUrl: string): string {
  const url = new URL(safeUrl);
  const portRef = process.platform === 'win32'
    ? '%CLUBHOUSE_HOOK_PORT%'
    : '${CLUBHOUSE_HOOK_PORT}';
  return `${url.protocol}//${url.hostname}:${portRef}${url.pathname}`;
}

export function buildHookCurlCommand(safeUrl: string, eventSuffix?: string): string {
  const suffix = eventSuffix ?? '';
  const url = hookUrlWithEnvPort(safeUrl);
  return process.platform === 'win32'
    ? `curl -s -X POST ${url}/%CLUBHOUSE_AGENT_ID%${suffix} -H "Content-Type: application/json" -H "X-Clubhouse-Nonce: %CLUBHOUSE_HOOK_NONCE%" -d @- || (exit /b 0)`
    : `cat | curl -s -X POST ${url}/\${CLUBHOUSE_AGENT_ID}${suffix} -H 'Content-Type: application/json' -H "X-Clubhouse-Nonce: \${CLUBHOUSE_HOOK_NONCE}" --data-binary @- || true`;
}

/**
 * Merge provider-owned hook entries into an existing hooks config object.
 *
 * Preserves user-defined entries (those for which isOwnEntry returns false),
 * replacing only Clubhouse-managed entries per event key.
 */
export function mergeHookEntries(
  existing: Record<string, unknown>,
  newHooks: Record<string, unknown[]>,
  isOwnEntry: (entry: unknown) => boolean,
): Record<string, unknown[]> {
  const existingHooks = (existing.hooks || {}) as Record<string, unknown[]>;
  const merged: Record<string, unknown[]> = { ...existingHooks };

  for (const [eventKey, ourEntries] of Object.entries(newHooks)) {
    const current = merged[eventKey] || [];
    const userEntries = current.filter(e => !isOwnEntry(e));
    merged[eventKey] = [...userEntries, ...ourEntries];
  }

  return merged;
}

/** Refuse ambiguous user files instead of treating failed reads as an empty config. */
export async function writeTerminalHooksConfig(
  filePath: string,
  newHooks: Record<string, unknown[]>,
  isOwnEntry: (entry: unknown) => boolean,
): Promise<void> {
  let contents: string | undefined;
  try {
    contents = await fsp.readFile(filePath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw new Error(`Cannot read hooks at ${filePath}. Fix file access and wake the agent again.`);
    }
  }
  let existing: unknown = {};
  if (contents !== undefined) {
    try {
      existing = JSON.parse(contents);
    } catch {
      throw new Error(`Invalid JSON in hooks at ${filePath}. Repair the file and wake the agent again. Clubhouse did not modify it.`);
    }
  }
  if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
    throw new Error(`Invalid hook settings at ${filePath}. Expected an object. Clubhouse did not modify it.`);
  }
  const settings = existing as Record<string, unknown>;
  const hooks = settings.hooks;
  if (hooks !== undefined && (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)
    || Object.values(hooks).some((entries) => !Array.isArray(entries)))) {
    throw new Error(`Invalid hooks at ${filePath}. Expected an object of event arrays. Clubhouse did not modify it.`);
  }
  // Recognize the fixed-port writer too, but never claim an entry with user additions.
  const normalize = (entry: unknown): unknown => JSON.parse(JSON.stringify(entry, (key, value) =>
    key === 'command' && typeof value === 'string'
      ? value.replace(/(:\/\/(?:127\.0\.0\.1|localhost):)\d+(\/hook\/)/g,
        (_match, prefix, suffix) => `${prefix}${process.platform === 'win32' ? '%CLUBHOUSE_HOOK_PORT%' : '${CLUBHOUSE_HOOK_PORT}'}${suffix}`)
      : value));
  const generated = [
    ...Object.values(newHooks).flat(),
    { hooks: [{ type: 'command', command: 'cat | curl -s -X POST http://127.0.0.1:1/hook/${CLUBHOUSE_AGENT_ID} || true' }] },
  ].map(normalize);
  const mergedHooks = mergeHookEntries(settings, newHooks, (entry) => {
    if (!isOwnEntry(entry)) return false;
    if (!/CLUBHOUSE_AGENT_ID|CLUBHOUSE_HOOK_NONCE|X-Clubhouse-Nonce/.test(JSON.stringify(entry))) return false;
    if (!generated.some((known) => isDeepStrictEqual(known, normalize(entry)))) {
      throw new Error(`Ambiguous Clubhouse hook at ${filePath}. Separate or review customized callbacks and wake the agent again. Clubhouse did not modify it.`);
    }
    return true;
  });
  const merged = { ...settings, hooks: mergedHooks };
  if (!isDeepStrictEqual(settings, merged)) {
    assertRemoteManagementAuthority();
    await fsp.writeFile(filePath, JSON.stringify(merged, null, 2), 'utf-8');
  }
}

/**
 * Resolve a session/project directory by scanning for a dash-encoded CWD path.
 *
 * Many CLI tools (Claude Code, Copilot) encode the project path by replacing
 * path separators with dashes and storing sessions under that name. This helper
 * checks both the raw encoded path and the variant with the leading dash stripped.
 *
 * Returns the matching directory, or null if none found.
 */
export function resolveEncodedPathDir(baseDir: string, cwd: string): string | null {
  if (!fs.existsSync(baseDir)) return null;

  const absCwd = path.resolve(cwd);
  const encodedPath = absCwd.replace(/[/\\]/g, '-');
  // Claude Code maps every non-alphanumeric to '-' (C:\repo -> C--repo, /.clubhouse -> --clubhouse).
  const claudeEncoded = absCwd.replace(/[^a-zA-Z0-9]/g, '-');
  const candidates = [encodedPath, encodedPath.replace(/^-/, ''), claudeEncoded];

  for (const candidate of candidates) {
    const dir = path.join(baseDir, candidate);
    if (fs.existsSync(dir)) return dir;
  }

  return null;
}
