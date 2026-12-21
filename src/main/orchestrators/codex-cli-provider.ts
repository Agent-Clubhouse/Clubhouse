import { protectedMandatoryHandlers } from './managed-hook-contract';
import { tel } from '../telemetry/facade';
import { codexTerminalSettings } from '../../shared/codex-policy-settings';
import { PassiveSessionLookup } from './passive-session-lookup';
import { assertExecutionPolicy, hasExecutionPolicy } from '../../shared/execution-policy';
import type { PlanQuotaReading } from '../../shared/helper-routing';
import { probeCodexQuota } from './quota-probes';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as fsp from 'fs/promises';
import {
  OrchestratorConventions,
  ProviderCapabilities,
  SpawnOpts,
  SpawnCommandResult,
  HeadlessOpts,
  HeadlessCommandResult,
  HeadlessCapable,
  HookCapable,
  SessionCapable,
  NormalizedHookEvent,
  PERMISSION_HOOK_TIMEOUT_SEC,
  TranscriptReadOptions,
} from './types';
import type { McpServerDef } from '../../shared/types';
import type { StreamJsonEvent } from '../services/jsonl-parser';
import type { ListModelsOptions } from './types';
import { BaseProvider } from './base-provider';
import { codexContextWindowOptions, parseCodexContextCatalog, type ContextWindowOptions } from '../../shared/context-window';
import { probeCodexModels, type ModelProbeContext } from './model-probes';
import { cwdKey } from './copilot-session-store';
import { createCodexHeadlessNormalizer } from './codex-headless-events';
import { isInjectedClubhouseBridge } from '../services/clubhouse-mcp/injection';
import { cliStateDir, homePath, testModelProbesDisabled, validateHookUrl, buildHookCurlCommand, parseJsonlFile } from './shared';
import { getShellEnvironment, refreshShellEnvironment } from '../util/shell';
import { resolveProcessLaunch } from '../util/process-launch';
import { appLog } from '../services/log-service';
import { stripTerminalEscapes } from '../../shared/terminal-text';

const execFileAsync = promisify(execFile);

/** Format a string as a TOML value (double-quoted). */
function tomlValue(s: string): string {
  const escaped = s
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');
  return `"${escaped}"`;
}

/**
 * Whether an MCP server env key can go in a `-c mcp_servers.<name>.env.<key>=…`
 * override (#2932). Codex 0.163 splits the left side on every `.` (quotes don't
 * help), so a dotted key nests a table and fails the whole launch, and it splits
 * at the first `=`, so `K=X` silently sets `K`. Any other key, spaces, dashes,
 * quotes and a leading digit included, arrives as written. An empty key names no
 * variable.
 */
function isCodexEnvKey(key: string): boolean {
  return key !== '' && !key.includes('.') && !key.includes('=');
}

/**
 * Codex rollout filename: `rollout-<YYYY-MM-DDTHH-MM-SS>-<uuid>.jsonl`.
 * Capture 1 is the local-time start stamp, capture 2 the session id.
 */
const ROLLOUT_FILE_PATTERN =
  /^rollout-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

/** `sessions/YYYY/MM/DD/` is three levels; allow one spare for re-partitioning. */
const CODEX_SESSION_WALK_MAX_DEPTH = 4;

/** Upper bound on rollout files examined per listing, newest partitions first. */
const CODEX_SESSION_SCAN_LIMIT = 500;

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

/**
 * Ids Codex prints into its terminal, in order of preference: the exit hint
 * (`To continue this session, run codex resume <id>`), then the older
 * `thread_…` ids, then `thread:` / `/status`'s `Session:` / `resume` labels.
 */
const PTY_SESSION_PATTERNS = [
  new RegExp(`codex resume (${UUID})`, 'gi'),
  /thread_([a-zA-Z0-9_-]{16,})/g,
  new RegExp(`thread(?: id)?[:\\s]+(${UUID})`, 'gi'),
  new RegExp(`session(?: id)?[:\\s]+(${UUID})`, 'gi'),
  new RegExp(`resume[:\\s]+(${UUID})`, 'gi'),
];

/** How much of the terminal's end the looser id labels are searched in (the exit hint is searched everywhere). */
const PTY_ID_TAIL = 2_000;

/** How far a rollout's times may sit outside a run's window and still count as that run's (clock and flush skew). */
const RUN_WINDOW_SLACK_MS = 5_000;

/** A JSON string field read straight from text, for a meta line cut off before it parses. */
function rawJsonField(raw: string, key: string): string | undefined {
  const m = new RegExp(`"${key}"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*")`).exec(raw);
  if (!m) return undefined;
  try {
    const value: unknown = JSON.parse(m[1]);
    return typeof value === 'string' ? value : undefined;
  } catch {
    // telemetry-exempt: A truncated JSON field is optional; invalid fragments have no usable value.
    return undefined;
  }
}

/** Enough to cover the opening `session_meta` line without reading whole transcripts. */
const ROLLOUT_META_READ_BYTES = 64 * 1024;

/**
 * Convert a rollout filename stamp (`2026-09-05T17-28-00`) to an ISO string.
 * Only the time separators are dashes, so restore the colons before parsing.
 * Returns null when the stamp doesn't parse, letting callers fall back to mtime.
 */
function parseRolloutFilenameTimestamp(stamp: string): string | null {
  const [datePart, timePart] = stamp.split('T');
  if (!datePart || !timePart) return null;
  const parsed = new Date(`${datePart}T${timePart.replace(/-/g, ':')}`);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

const TOOL_VERBS: Record<string, string> = {
  shell: 'Running command',
  shell_command: 'Running command',
  apply_patch: 'Editing file',
};

// Used only when `codex debug models` is unavailable or unparseable.  Codex
// renames its catalog frequently, so treat this as a last resort rather than a
// maintained list — the live query below is the real source.
const FALLBACK_MODEL_OPTIONS = [
  { id: 'default', label: 'Default' },
  { id: 'gpt-5.6-sol', label: 'GPT-5.6-Sol' },
  { id: 'gpt-5.5', label: 'GPT-5.5' },
  { id: 'gpt-5.4-mini', label: 'GPT-5.4-Mini' },
];

/** One entry of `codex debug models` output. */
interface CodexModelEntry {
  slug?: unknown;
  display_name?: unknown;
  /** 'list' for picker-visible models; 'hide' for internal ones (e.g. codex-auto-review). */
  visibility?: unknown;
  /** Ascending catalog rank — lower is more prominent. */
  priority?: unknown;
}

/**
 * Parse `codex debug models` JSON into picker options.
 *
 * Codex's `--help` has no `(choices: …)` list for `--model`, so the previous
 * help-scraping parser always returned null and the static fallback was used
 * unconditionally — offering models that no longer exist.  `codex debug models`
 * emits the live catalog instead.
 *
 * Returns null (→ static fallback) when the output isn't the expected shape.
 */
export function parseCodexDebugModels(stdout: string): Array<{ id: string; label: string }> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    // telemetry-exempt: Unsupported or non-JSON model output selects the static model list.
    return null;
  }

  const models = (parsed as { models?: unknown } | null)?.models;
  if (!Array.isArray(models)) return null;

  const visible = (models as CodexModelEntry[])
    .filter((m) => typeof m?.slug === 'string' && m.slug.length > 0)
    // 'hide' models are excluded from Codex's own picker; treat a missing
    // visibility as listable so a schema change doesn't empty the menu.
    .filter((m) => m.visibility === undefined || m.visibility === 'list')
    .sort((a, b) => {
      const pa = typeof a.priority === 'number' ? a.priority : Number.MAX_SAFE_INTEGER;
      const pb = typeof b.priority === 'number' ? b.priority : Number.MAX_SAFE_INTEGER;
      return pa - pb;
    })
    .map((m) => ({
      id: m.slug as string,
      label: typeof m.display_name === 'string' && m.display_name.length > 0
        ? m.display_name
        : (m.slug as string),
    }));

  if (visible.length === 0) return null;

  return [{ id: 'default', label: 'Default' }, ...visible];
}

// Codex uses sandbox-based permissions rather than per-tool permissions.
// These map to general categories for compatibility with the permission UI.
const DEFAULT_DURABLE_PERMISSIONS = ['shell(git:*)', 'shell(npm:*)', 'shell(npx:*)'];
const DEFAULT_QUICK_PERMISSIONS = [...DEFAULT_DURABLE_PERMISSIONS, 'shell(*)', 'apply_patch'];

/**
 * Codex hook event names → normalised kinds.
 *
 * Codex's own event set (HookEventName, per `codex app-server
 * generate-json-schema`) is:
 *
 *   SessionStart  SessionEnd  PreToolUse  PostToolUse  PermissionRequest
 *   PreCompact    PostCompact UserPromptSubmit  SubagentStart  SubagentStop
 *   Stop          Interrupt
 *
 * This map was previously copied from the Claude Code provider and listed two
 * events Codex does not have — `PostToolUseFailure` and `Notification` — while
 * omitting every Codex-specific one.  Neither phantom could ever match, so
 * tool-error and notification events were simply never delivered.
 *
 * `SessionEnd` is deliberately absent: Codex emits both `Stop` (turn finished)
 * and `SessionEnd` (process exiting), and mapping both to 'stop' would report
 * the agent idle twice per session.  `Stop` is the one that means "turn done".
 */
const EVENT_NAME_MAP: Record<string, NormalizedHookEvent['kind']> = {
  PreToolUse: 'pre_tool',
  PostToolUse: 'post_tool',
  PermissionRequest: 'permission_request',
  Stop: 'stop',
  Interrupt: 'stop',
  PostCompact: 'notification',
  SessionStart: 'notification',
  UserPromptSubmit: 'notification',
};

/**
 * Autonomy flags for an unattended Codex session.
 *
 * `--full-auto` was removed from the Codex CLI; the sandbox and approval
 * policies are now separate axes.  'skip-all' means the user explicitly asked
 * for no sandbox and no approvals, which is a different thing from 'auto'
 * (sandboxed, but never stops to ask).
 */
function codexAutonomyArgs(permissionMode: SpawnOpts['permissionMode']): string[] {
  const policy = codexTerminalSettings({ freeAgentMode: true, permissionMode });
  if (policy.sandbox === 'danger-full-access') {
    return ['--dangerously-bypass-approvals-and-sandbox'];
  }
  return ['--sandbox', policy.sandbox!, '--ask-for-approval', policy.approvalPolicy!];
}

export class CodexCliProvider extends BaseProvider implements HeadlessCapable, HookCapable, SessionCapable {
  readonly id = 'codex-cli' as const;
  readonly displayName = 'Codex CLI';
  readonly shortName = 'CX';
  readonly badge = 'Beta';

  readonly conventions: OrchestratorConventions = {
    configDir: '.codex',
    localInstructionsFile: 'AGENTS.md',
    legacyInstructionsFile: 'AGENTS.md',
    mcpConfigFile: '.codex/config.toml',
    skillsDir: 'skills',
    // Codex documents .agents/skills for repository skills (Copilot reads it too);
    // .codex/skills is undocumented and may need a trusted project.
    skillsRoot: '.agents/skills',
    previousSkillsRoots: ['.codex/skills'],
    agentTemplatesDir: 'agents',
    localSettingsFile: 'config.toml',
    // Codex reads hooks from .codex/hooks.json, not from config.toml
    hooksFile: 'hooks.json',
    settingsFormat: 'toml',
  };

  // ── BaseProvider configuration ──────────────────────────────────────────

  protected readonly binaryNames = ['codex'];

  protected getExtraBinaryPaths(): string[] {
    const paths = [
      homePath('.local', 'bin', 'codex'),
      homePath('.npm-global', 'bin', 'codex'),
    ];
    if (process.platform === 'win32') {
      // Windows apps inherit the full persistent user/system environment, so
      // unlike packaged macOS apps they do not need version-manager paths here.
      paths.push(
        homePath('AppData', 'Roaming', 'npm', 'codex.cmd'),
        homePath('AppData', 'Roaming', 'npm', 'codex'),
      );
    } else {
      paths.push(
        '/usr/local/bin/codex',
        '/opt/homebrew/bin/codex',
        // Node version manager locations — common when codex is installed via npm
        homePath('.volta', 'bin', 'codex'),
        homePath('.local', 'share', 'pnpm', 'codex'),
        homePath('.local', 'share', 'fnm', 'aliases', 'default', 'bin', 'codex'),
        // NVM installs — nvm creates a `current` symlink to the active version
        homePath('.nvm', 'current', 'bin', 'codex'),
        // Bun global installs
        homePath('.bun', 'bin', 'codex'),
      );
    }
    return paths;
  }

  protected getInstructionsPath(worktreePath: string): string {
    return path.join(worktreePath, 'AGENTS.md');
  }

  protected readonly toolVerbs = TOOL_VERBS;
  protected readonly durablePermissions = DEFAULT_DURABLE_PERMISSIONS;
  protected readonly quickPermissions = DEFAULT_QUICK_PERMISSIONS;
  protected readonly fallbackModelOptions = FALLBACK_MODEL_OPTIONS;

  /** Fallback when app-server's model/list is unavailable. */
  protected readonly modelFetchConfig = {
    args: ['debug', 'models'],
    parser: parseCodexDebugModels,
  };

  /** app-server `model/list`: the catalog for this login, with effort levels. */
  /** `account/rateLimits/read`: no prompt, and only the limit fields are kept. */
  readPlanQuota(opts: ListModelsOptions = {}): Promise<PlanQuotaReading> {
    return this.runQuotaProbe(opts, probeCodexQuota);
  }

  protected probeLiveModels(ctx: ModelProbeContext) {
    return probeCodexModels(ctx);
  }

  /** app-server's model/list has no context fields; `codex debug models` does, and sends no prompt. */
  async getContextWindowOptions(model: string | undefined, opts?: ListModelsOptions): Promise<ContextWindowOptions> {
    const catalog = testModelProbesDisabled() ? null : await this.cachedContextCatalog(opts, async () => {
      const env = { ...getShellEnvironment(), ...opts?.env };
      const launch = resolveProcessLaunch(this.findBinary(), ['debug', 'models'], env);
      const { stdout } = await execFileAsync(launch.binary, launch.args, {
        timeout: 5000,
        maxBuffer: 32 * 1024 * 1024,
        shell: false,
        windowsVerbatimArguments: launch.windowsVerbatimArguments,
        env,
      });
      return parseCodexContextCatalog(stdout);
    });
    if (!catalog) {
      return { configurable: false, state: 'unavailable', label: 'Context window', reason: 'Couldn\'t read Codex\'s model catalog.' };
    }
    const wanted = model && model !== 'default' ? model : catalog[0]?.slug;
    return codexContextWindowOptions(catalog.find((e) => e.slug === wanted));
  }

  // ── Core interface ──────────────────────────────────────────────────────

  getCapabilities(): ProviderCapabilities {
    return {
      headless: true,
      // `codex exec --json` emits structured events, normalised into stream-json
      // by createEventNormalizer — see codex-headless-events.
      structuredOutput: true,
      hooks: true,
      sessionResume: true,
      supportsPositionalMission: false,
      supportsAutoResumeAfterUpdate: true,
      permissions: true,
      // Probed on 0.163.0 and 0.166.0, and checked by the nightly fake-model smoke:
      // the next turn still offers the old tools (#2603).
      ignoresToolListChanged: true,
    };
  }

  /**
   * Override base checkAvailability to also verify the binary executes
   * (catches broken installs / wrong arch) and to re-source the shell env.
   */
  async checkAvailability(envOverride?: Record<string, string>): Promise<{ available: boolean; error?: string }> {
    // Re-source the shell environment so env vars added after app launch are picked up. The read
    // doesn't block main, and checks running together share it (#5511). The binary lookup below
    // then reads the cache rather than running the login shell itself.
    const shellEnv = await refreshShellEnvironment();
    let binary: string;
    try {
      binary = await this.findBinaryAsync();
    } catch (err: unknown) {
      // telemetry-exempt: Binary availability is returned to the caller with the lookup error.
      return {
        available: false,
        error: err instanceof Error ? err.message : `Could not find ${this.displayName}`,
      };
    }

    // Binary found — verify it actually runs (catches broken installs / wrong arch)
    try {
      const env = { ...shellEnv, ...envOverride };
      const launch = resolveProcessLaunch(binary, ['--version'], env);
      const { stdout } = await execFileAsync(launch.binary, launch.args, {
        timeout: 10000,
        shell: false,
        windowsVerbatimArguments: launch.windowsVerbatimArguments,
        env,
      });
      const version = String(stdout ?? '').trim();
      // Written only once this check knows the version, so a check still running never hides another's
      // answer. Before the read: a newly installed Codex gets no flags until its own list is in.
      this.lastVersion = version || undefined;
      await this.featuresFor(binary, version, env);
    } catch {
      // telemetry-exempt: The execution probe returns an unavailable result and diagnostic to the caller.
      // A Codex that doesn't run now may not be the one an earlier check listed.
      this.lastVersion = undefined;
      return {
        available: false,
        error: `Found Codex at ${binary} but it failed to execute. Reinstall with: npm install -g @openai/codex`,
      };
    }

    // Don't hard-block on OPENAI_API_KEY here — the key may be available in the
    // user's shell profile (.zshrc etc.) which the PTY login shell will source,
    // or it may come from the environment Clubhouse was started in.  Blocking here produces
    // false negatives when getShellEnvironment() can't capture the full env
    // (e.g. Electron launched from Dock, env set by direnv/1Password/mise).
    // The Codex binary will report a clear auth error if the key is truly absent.

    return { available: true };
  }

  /**
   * Computer use and the browser come from plugins the user turns on for Codex
   * (`unified-computer-use`, `browser`, `chrome`), which every session inherits
   * from config.toml. `features.computer_use=false` leaves their `cua_repl`
   * server running; turning plugins off removes it (probed on 0.163 with
   * mcpServerStatus/list on a fresh thread, #3185). Skills in the working
   * folder and MCP servers Clubhouse passes are unaffected.
   */
  desktopControlOffArgs(): string[] {
    return ['--disable', 'plugins'];
  }

  /**
   * The `codex --version` output the latest availability check read;
   * every spawn runs one first. Undefined when that check failed.
   */
  private lastVersion: string | undefined;
  /** `codex features list` per `codex --version` output. Only lists that were read: a failed read is tried again. */
  private readonly featuresByVersion = new Map<string, ReadonlySet<string>>();
  /** Reads under way, so checks running together share one. */
  private readonly featureReads = new Map<string, Promise<ReadonlySet<string> | null>>();

  /** The installed Codex's feature keys (#3781). Token-free and local; null on any failure. */
  private async featuresFor(binary: string, version: string, env: Record<string, string>): Promise<ReadonlySet<string> | null> {
    if (!version) return null;
    const known = this.featuresByVersion.get(version);
    if (known) return known;
    let read = this.featureReads.get(version);
    if (!read) {
      read = this.readFeatures(binary, env, version).finally(() => this.featureReads.delete(version));
      this.featureReads.set(version, read);
    }
    return read;
  }

  private async readFeatures(binary: string, env: Record<string, string>, version: string): Promise<ReadonlySet<string> | null> {
    let features: ReadonlySet<string>;
    try {
      const launch = resolveProcessLaunch(binary, ['features', 'list'], env);
      const { stdout } = await execFileAsync(launch.binary, launch.args, {
        timeout: CODEX_FEATURES_LIST_TIMEOUT_MS,
        shell: false,
        windowsVerbatimArguments: launch.windowsVerbatimArguments,
        env,
      });
      features = parseCodexFeatureList(String(stdout ?? ''));
    } catch {
      // telemetry-exempt: without the list no feature flag is passed, and the start goes on as before.
      // Not kept, so the next start tries again.
      return null;
    }
    this.featuresByVersion.set(version, features);
    return features;
  }

  /**
   * Codex's own sub-agent tools (`multi_agent`, and `multi_agent_v2` that a
   * model's catalogue can turn on) give a helper a "message the parent" that
   * goes nowhere in Clubhouse (#3781). Codex fails to start on a feature key it
   * doesn't know, so each is turned off only when the installed Codex lists
   * it; with no list, nothing is passed.
   */
  nativeSubagentsOffArgs(): string[] {
    const features = this.lastVersion ? this.featuresByVersion.get(this.lastVersion) : undefined;
    return NATIVE_SUBAGENT_FEATURES.filter((key) => features?.has(key)).flatMap((key) => ['--disable', key]);
  }

  async buildSpawnCommand(opts: SpawnOpts): Promise<SpawnCommandResult> {
    const binary = this.findBinary();
    const args: string[] = [];

    // Session resume.  `codex resume` takes an optional SESSION_ID positional
    // (a UUID or a session name); `--last` selects the most recent instead.
    // Older Codex releases used a bare `--continue` flag, since removed.
    if (opts.resume) {
      args.push('resume', opts.sessionId ? opts.sessionId : '--last');
    }

    assertExecutionPolicy(this.id, 'terminal', opts, opts.resume);
    if (hasExecutionPolicy(opts)) {
      // Never use bypass when a sandbox was explicitly requested, even at Full access.
      const { sandbox, approvalPolicy } = codexTerminalSettings(opts);
      if (sandbox) args.push('--sandbox', sandbox);
      if (approvalPolicy) args.push('--ask-for-approval', approvalPolicy);
    } else if (opts.freeAgentMode) {
      args.push(...codexAutonomyArgs(opts.permissionMode));
    }

    if (opts.model && opts.model !== 'default') {
      args.push('--model', opts.model);
    }
    if (opts.contextWindow) args.push('-c', `model_context_window=${opts.contextWindow}`);
    if (opts.effort) args.push('-c', `model_reasoning_effort=${opts.effort}`);
    if (opts.noDesktopControl) args.push(...this.desktopControlOffArgs());
    if (opts.noNativeSubagents) args.push(...this.nativeSubagentsOffArgs());

    // The mission/prompt is a bare positional argument for Codex (unlike
    // Claude Code's -p flag), so it must stay last even after buildMcpArgs()
    // output is injected — otherwise Codex's arg parser misreads the
    // trailing -c flags as extra positionals and exits with a usage error.
    // See trailingArgs on SpawnCommandResult.
    const trailingArgs: string[] = [];
    if (opts.mission || opts.systemPrompt) {
      const parts: string[] = [];
      if (opts.systemPrompt) parts.push(opts.systemPrompt);
      if (opts.mission) parts.push(opts.mission);
      trailingArgs.push(parts.join('\n\n'));
    }

    // Explicitly pass through API keys so they reach the spawned process even
    // when Electron's own process.env doesn't have them (Dock launch, stale cache).
    const shellEnv = getShellEnvironment();
    const env: Record<string, string> = {};
    if (shellEnv.OPENAI_API_KEY) env.OPENAI_API_KEY = shellEnv.OPENAI_API_KEY;
    if (shellEnv.OPENAI_BASE_URL) env.OPENAI_BASE_URL = shellEnv.OPENAI_BASE_URL;

    return { binary, args, env, trailingArgs };
  }

  // ── MCP args ───────────────────────────────────────────────────────────

  /**
   * Codex reads `mcp_servers` from `$CODEX_HOME/config.toml`, and from a
   * project-level `.codex/config.toml` only when its user config trusts that
   * folder (probed on Codex 0.163 with config/read, #2849). So the TOML that
   * materialisation writes into the worktree reaches Codex only in a trusted
   * folder, and `-c` config overrides at launch are the path that always does.
   *
   * `-c key=value` takes dot-notation with TOML-typed values.
   */
  buildMcpArgs(servers: Record<string, McpServerDef>, onNotice?: (message: string) => void): string[] {
    const args: string[] = [];
    const skippedEnv: string[] = [];

    for (const [name, def] of Object.entries(servers)) {
      // A server name lands in a dotted config key, so anything outside this
      // set would produce an unparseable override rather than a clear error.
      if (!/^[A-Za-z0-9_-]+$/.test(name)) {
        appLog('core:orchestrator', 'warn', 'Skipping MCP server with a name Codex cannot key on', {
          meta: { name },
        });
        continue;
      }

      if (def.type) {
        args.push('-c', `mcp_servers.${name}.type=${tomlValue(def.type)}`);
      }
      if (def.command) {
        args.push('-c', `mcp_servers.${name}.command=${tomlValue(def.command)}`);
      }
      if (def.args && def.args.length > 0) {
        const arr = `[${def.args.map(tomlValue).join(', ')}]`;
        args.push('-c', `mcp_servers.${name}.args=${arr}`);
      }
      if (def.url) {
        args.push('-c', `mcp_servers.${name}.url=${tomlValue(def.url)}`);
      }
      if (def.env) {
        const skipped: string[] = [];
        for (const [key, val] of Object.entries(def.env)) {
          if (!isCodexEnvKey(key)) {
            skipped.push(key);
            continue;
          }
          args.push('-c', `mcp_servers.${name}.env.${key}=${tomlValue(val)}`);
        }
        if (skipped.length > 0) {
          appLog('core:orchestrator', 'warn', 'Skipping MCP server env variables Codex cannot take in a launch flag', {
            meta: { server: name, keys: skipped },
          });
          skippedEnv.push(`${name} (${skipped.map((key) => JSON.stringify(key)).join(', ')})`);
        }
      }
      // Codex gives stdio servers a minimal env; these names are forwarded
      // from its own (the Clubhouse bridge's nonce, kept out of argv, #2222).
      if (def.env_vars && def.env_vars.length > 0) {
        args.push('-c', `mcp_servers.${name}.env_vars=[${def.env_vars.map(tomlValue).join(', ')}]`);
      }
      // Under approval policy `never`, Codex fails any MCP call it would ask
      // about (destructive or unannotated tools, #3366). Approve the injected
      // bridge only, never a project server that shares the name. Clubhouse
      // still enforces its own wires, roles and grants on every call.
      if (isInjectedClubhouseBridge(name, def)) {
        args.push('-c', `mcp_servers.${name}.default_tools_approval_mode="approve"`);
      }
    }

    if (skippedEnv.length > 0) {
      onNotice?.(`Left out MCP server environment variables Codex can't take at launch, because a name is empty or has "." or "=": ${skippedEnv.join('; ')}. Rename them in the MCP configuration.`);
    }
    return args;
  }

  // ── HookCapable ─────────────────────────────────────────────────────────

  /**
   * Clubhouse no longer writes `.codex/hooks.json` (see buildHookArgs), so
   * this only checks the URL. agent-system strips entries an older Clubhouse
   * wrote there once before every Codex start, whatever the runtime.
   */
  async writeHooksConfig(_cwd: string, hookUrl: string): Promise<void> {
    validateHookUrl(hookUrl);
  }

  /**
   * Clubhouse's hooks as `-c hooks.<Event>=…` launch flags (#1728).
   *
   * Codex reads a folder's `.codex/hooks.json` only when its user config
   * trusts that exact folder, and agent worktrees and the Dispatcher's folders
   * never are. Hooks from launch flags load in any folder (source
   * `sessionFlags`, probed on Codex 0.163 with hooks/list). Codex still asks
   * the user to approve them once in /hooks. That approval is keyed on the
   * flag's position and the command's hash, neither of which depends on the
   * folder or the hook server's port (#1718), so it holds across launches and
   * agents. Keep the event order stable: reordering changes the keys.
   *
   * On Windows these flags add about 2.5-2.9k characters to a launch line
   * cmd.exe caps at 8191; one `-c hooks={…}` value would barely shorten it,
   * since each event repeats the command.
   */
  buildHookArgs(hookUrl: string): string[] {
    const command = tomlValue(buildHookCurlCommand(validateHookUrl(hookUrl)));
    // Only events Codex actually defines — see EVENT_NAME_MAP.  Registering an
    // unknown event name is at best inert and at worst rejects the whole set.
    const asyncEvents = ['PreToolUse', 'PostToolUse', 'Stop', 'Interrupt', 'PostCompact', 'SessionStart', 'UserPromptSubmit'];
    const args = asyncEvents.flatMap((event) => [
      '-c', `hooks.${event}=[{hooks=[{type="command",command=${command},async=true,timeout=5}]}]`,
    ]);
    // A longer timeout so the hook server can hold the response while a
    // remote approval decision comes back from the Annex iOS client.
    const mandatory = protectedMandatoryHandlers(this.id, 'PermissionRequest', [`{hooks=[{type="command",command=${command},timeout=${PERMISSION_HOOK_TIMEOUT_SEC}}]}`]);
    args.push('-c', `hooks.PermissionRequest=[${mandatory.join(',')}]`);
    return args;
  }

  parseHookEvent(raw: unknown): NormalizedHookEvent | null {
    if (!raw || typeof raw !== 'object') return null;
    const obj = raw as Record<string, unknown>;
    const eventName = (obj.hook_event_name as string) || '';
    const kind = EVENT_NAME_MAP[eventName];
    if (!kind) return null;

    return {
      kind,
      ...(typeof obj.turn_id === 'string' && obj.turn_id ? { turnId: obj.turn_id } : {}),
      ...(eventName === 'Interrupt' ? { outcome: 'interrupted' as const } : {}),
      toolName: obj.tool_name as string | undefined,
      toolInput: obj.tool_input as Record<string, unknown> | undefined,
      message: obj.message as string | undefined,
    };
  }

  // ── SessionCapable ──────────────────────────────────────────────────────

  /**
   * Root of Codex's own state directory.
   *
   * Codex honours `CODEX_HOME` (the equivalent of Claude Code's
   * `CLAUDE_CONFIG_DIR`), read from the launch environment, else ~/.codex.
   */
  private resolveCodexHome(): string {
    return cliStateDir('CODEX_HOME', '.codex');
  }

  /**
   * Collect rollout transcripts under `<CODEX_HOME>/sessions`.
   *
   * Codex partitions them by date — `sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl`
   * — so this walks rather than reading a flat directory.  The walk is depth-
   * limited and count-capped so a long-lived store can't stall the main process,
   * and it tolerates a flat or differently-partitioned layout rather than
   * hardcoding the current three levels.
   */
  private async collectRolloutFiles(sessionsDir: string): Promise<string[]> {
    const found: string[] = [];

    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > CODEX_SESSION_WALK_MAX_DEPTH || found.length >= CODEX_SESSION_SCAN_LIMIT) return;
      let entries;
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException | null | undefined)?.code !== 'ENOENT') {
          tel.exception(Object.assign(new Error('codex_session_directory_read_failed'), { stack: undefined }), { origin: 'main', handled: true });
        }
        return;
      }
      // Newest date partitions sort last by name, so descend in reverse to hit
      // recent sessions before the scan limit bites.
      for (const entry of [...entries].sort((a, b) => b.name.localeCompare(a.name))) {
        if (found.length >= CODEX_SESSION_SCAN_LIMIT) return;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full, depth + 1);
        } else if (ROLLOUT_FILE_PATTERN.test(entry.name)) {
          found.push(full);
        }
      }
    };

    await walk(sessionsDir, 0);
    return found;
  }

  /**
   * Read the `session_meta` record that opens every rollout file.
   *
   * Older Codex releases key the id as `payload.id`, newer ones also emit
   * `payload.session_id`; both carry `payload.cwd`.  The filename is the more
   * reliable source for the id, so this is only consulted for `cwd` and the
   * recorded start time.
   */
  private async readRolloutMeta(filePath: string): Promise<{ cwd?: string; startedAt?: string }> {
    let raw: string;
    try {
      // The meta record is the first line; read a bounded prefix rather than
      // the whole transcript, which can be megabytes.
      const handle = await fsp.open(filePath, 'r');
      try {
        const buf = Buffer.alloc(ROLLOUT_META_READ_BYTES);
        const { bytesRead } = await handle.read(buf, 0, ROLLOUT_META_READ_BYTES, 0);
        raw = buf.subarray(0, bytesRead).toString('utf-8');
      } finally {
        await handle.close();
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null | undefined)?.code !== 'ENOENT') {
        tel.exception(Object.assign(new Error('codex_session_metadata_read_failed'), { stack: undefined }), { origin: 'main', handled: true });
      }
      return {};
    }

    const firstLine = raw.split('\n', 1)[0];
    if (!firstLine) return {};

    try {
      const parsed = JSON.parse(firstLine) as { payload?: Record<string, unknown> };
      const payload = parsed?.payload;
      if (!payload || typeof payload !== 'object') return {};
      return {
        cwd: typeof payload.cwd === 'string' ? payload.cwd : undefined,
        startedAt: typeof payload.timestamp === 'string' ? payload.timestamp : undefined,
      };
    } catch {
      // telemetry-exempt: A prefix-truncated metadata line falls back to extracting its leading fields.
      // A meta line longer than the prefix doesn't parse: its leading fields
      // (id, timestamp, cwd come before the large ones) can still be read.
      return { cwd: rawJsonField(firstLine, 'cwd'), startedAt: rawJsonField(firstLine, 'timestamp') };
    }
  }

  /**
   * The session a terminal run used (#2132). Other Codex sessions can share
   * the cwd (the user's own `codex`, other agents without a worktree), so
   * activity overlap alone isn't enough:
   * - a resumed run appended to `resumedId`'s rollout: that one, if it was
   *   written during the run;
   * - otherwise the run's own new session, which can't predate the run: the
   *   earliest rollout for this cwd that started inside the run window.
   */
  async findRunSession(run: { cwd: string; startedAt: number; endedAt: number; resumedId?: string }): Promise<string | null> {
    const sessions = await this.listSessions(run.cwd);
    const from = run.startedAt - RUN_WINDOW_SLACK_MS;
    const to = run.endedAt + RUN_WINDOW_SLACK_MS;
    if (run.resumedId) {
      const resumed = sessions.find((s) => s.sessionId.toLowerCase() === run.resumedId!.toLowerCase());
      if (resumed && Date.parse(resumed.lastActiveAt) >= from) return resumed.sessionId;
    }
    const started = sessions
      .map((s) => ({ id: s.sessionId, at: Date.parse(s.startedAt) }))
      .filter((s) => s.at >= from && s.at <= to)
      .sort((a, b) => a.at - b.at);
    return started[0]?.id ?? null;
  }

  /**
   * Whether Codex still has a rollout for `sessionId`. Walks the whole store
   * (by name only, no reads), so an old session isn't missed the way the
   * capped listing could miss it. undefined when the store can't be read.
   */
  async hasSession(sessionId: string): Promise<boolean | undefined> {
    return this.hasSessionInStore(sessionId, this.resolveCodexHome());
  }

  /** hasSession, for the store under another CODEX_HOME (#2749). */
  async hasSessionInStore(sessionId: string, codexHome: string): Promise<boolean | undefined> {
    const sessionsDir = path.join(codexHome, 'sessions');
    let unreadable = false;
    const walk = async (dir: string, depth: number): Promise<boolean> => {
      if (depth > CODEX_SESSION_WALK_MAX_DEPTH) return false;
      let entries;
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch (err) {
        // telemetry-exempt: Missing stores return false; unreadable partitions mark the caller result unknown.
        // No store at all means no sessions; anything else means we can't tell.
        if (depth > 0 || (err as NodeJS.ErrnoException).code !== 'ENOENT') unreadable = true;
        return false;
      }
      for (const entry of entries) {
        if (entry.isDirectory()) {
          if (await walk(path.join(dir, entry.name), depth + 1)) return true;
        } else if (ROLLOUT_FILE_PATTERN.exec(entry.name)?.[2]?.toLowerCase() === sessionId.toLowerCase()) {
          return true;
        }
      }
      return false;
    };
    if (await walk(sessionsDir, 0)) return true;
    return unreadable ? undefined : false;
  }

  /**
   * List Codex sessions recorded for `cwd`.
   *
   * Previously this probed `~/.codex/threads` (which does not exist) and the
   * flat `~/.codex/sessions` root, matching entries against a UUID-shaped
   * regex.  The only entry at that level is the year directory, so the filter
   * never matched and the picker was always empty.
   */
  async listSessions(cwd: string): Promise<Array<{ sessionId: string; startedAt: string; lastActiveAt: string }>> {
    const sessionsDir = path.join(this.resolveCodexHome(), 'sessions');
    const targetCwd = cwdKey(cwd);

    let files: string[];
    try {
      files = await this.collectRolloutFiles(sessionsDir);
    } catch (err) {
      tel.exception(Object.assign(new Error('codex_session_scan_failed'), { stack: undefined }), { origin: 'main', handled: true });
      appLog('core:orchestrator', 'warn', 'Failed to scan Codex session store', {
        meta: { sessionsDir, error: err instanceof Error ? err.message : String(err) },
      });
      return [];
    }

    const sessions: Array<{ sessionId: string; startedAt: string; lastActiveAt: string }> = [];
    const seenIds = new Set<string>();

    for (const filePath of files) {
      const match = ROLLOUT_FILE_PATTERN.exec(path.basename(filePath));
      if (!match) continue;

      const [, filenameTimestamp, sessionId] = match;
      if (seenIds.has(sessionId)) continue;

      const meta = await this.readRolloutMeta(filePath);

      // Only surface sessions recorded in this project.  A rollout with no
      // readable cwd is skipped rather than shown against every project.
      // cwdKey: on Windows, drive-letter case and separators may differ.
      if (!meta.cwd || cwdKey(meta.cwd) !== targetCwd) continue;

      let lastActiveAt: string;
      try {
        lastActiveAt = (await fsp.stat(filePath)).mtime.toISOString();
      } catch (err) {
        if ((err as NodeJS.ErrnoException | null | undefined)?.code !== 'ENOENT') {
          tel.exception(Object.assign(new Error('codex_session_stat_failed'), { stack: undefined }), { origin: 'main', handled: true });
        }
        continue;
      }

      seenIds.add(sessionId);
      sessions.push({
        sessionId,
        startedAt: meta.startedAt ?? parseRolloutFilenameTimestamp(filenameTimestamp) ?? lastActiveAt,
        lastActiveAt,
      });
    }

    sessions.sort((a, b) => new Date(b.lastActiveAt).getTime() - new Date(a.lastActiveAt).getTime());
    return sessions;
  }

  /**
   * The rollout file for `sessionId`, found by the id in its filename. Rollouts
   * aren't kept by cwd, so `cwd` isn't needed. null when there is none.
   */
  async transcriptPath(sessionId: string, _cwd: string, opts?: TranscriptReadOptions): Promise<string | null> {
    const sessionsDir = path.join(this.resolveCodexHome(), 'sessions');
    if (opts?.passiveLookup) return new PassiveSessionLookup(opts.stats).find(sessionsDir, (name) => ROLLOUT_FILE_PATTERN.exec(name)?.[2] === sessionId, true);
    let files: string[];
    try {
      files = await this.collectRolloutFiles(sessionsDir);
    } catch {
      tel.exception(Object.assign(new Error('codex_transcript_lookup_failed'), { stack: undefined }), { origin: 'main', handled: true });
      return null;
    }
    return files.find((f) => ROLLOUT_FILE_PATTERN.exec(path.basename(f))?.[2] === sessionId) ?? null;
  }

  /**
   * Read a rollout transcript by session id.  The id is the UUID suffix of the
   * rollout filename, so this locates the file by scanning names rather than
   * guessing a path.
   */
  async readSessionTranscript(
    sessionId: string,
    cwd: string,
    opts?: TranscriptReadOptions,
  ): Promise<StreamJsonEvent[] | null> {
    const filePath = await (opts?.passiveLookup ? this.transcriptPath(sessionId, cwd, opts) : this.transcriptPath(sessionId, cwd));
    if (!filePath) return null;

    const events = await parseJsonlFile(filePath, opts);
    if (!events) {
      appLog('core:orchestrator', 'warn', 'Failed to read session transcript', {
        meta: { filePath },
      });
    }
    return events;
  }

  /**
   * An id Codex printed into its terminal, on escape-stripped text; the last
   * one printed wins. Codex's TUI often prints none, so terminal runs resolve
   * the id from the rollout files (findRunSession) when this finds nothing.
   */
  extractSessionId(ptyBuffer: string): string | null {
    const text = stripTerminalEscapes(ptyBuffer);
    // The exit hint is unambiguous anywhere; the looser labels only near the end,
    // so an id the conversation itself printed earlier can't be taken for the session's.
    const tail = text.slice(-PTY_ID_TAIL);
    for (const [i, pattern] of PTY_SESSION_PATTERNS.entries()) {
      const matches = [...(i === 0 ? text : tail).matchAll(pattern)];
      if (matches.length) return matches[matches.length - 1][1];
    }
    return null;
  }

  // ── HeadlessCapable ─────────────────────────────────────────────────────

  async buildHeadlessCommand(opts: HeadlessOpts): Promise<HeadlessCommandResult | null> {
    if (!opts.mission) return null;

    const binary = this.findBinary();
    const parts: string[] = [];
    if (opts.systemPrompt) parts.push(opts.systemPrompt);
    parts.push(opts.mission);
    const prompt = parts.join('\n\n');

    // Continuing an existing thread uses the `exec resume` subcommand, which
    // takes [SESSION_ID] [PROMPT] positionals.  Note it accepts NEITHER
    // `--sandbox` nor `--ask-for-approval` (unlike plain `exec`), so the only
    // autonomy control available on this path is the bypass flag.
    // Feature flags are global, so they go before `exec` (#3781).
    const args = [...(opts.noNativeSubagents ? this.nativeSubagentsOffArgs() : [])];
    args.push(...opts.resume
      ? ['exec', 'resume', opts.sessionId ? opts.sessionId : '--last', prompt, '--json']
      : ['exec', prompt, '--json']);

    assertExecutionPolicy(this.id, 'headless', opts, opts.resume);
    if (hasExecutionPolicy(opts)) {
      args.push('--sandbox', opts.sandbox ?? (opts.permissionMode === 'skip-all' ? 'danger-full-access' : 'workspace-write'));
    } else if (opts.permissionMode === 'skip-all') {
      args.push('--dangerously-bypass-approvals-and-sandbox');
    } else if (!opts.resume) {
      // `exec` already runs non-interactively and never prompts, so the sandbox
      // mode is the meaningful control on a fresh run.
      args.push('--sandbox', 'workspace-write');
    }

    if (opts.model && opts.model !== 'default') {
      args.push('--model', opts.model);
    }

    const shellEnv = getShellEnvironment();
    const env: Record<string, string> = {};
    if (shellEnv.OPENAI_API_KEY) env.OPENAI_API_KEY = shellEnv.OPENAI_API_KEY;
    if (shellEnv.OPENAI_BASE_URL) env.OPENAI_BASE_URL = shellEnv.OPENAI_BASE_URL;

    return {
      binary,
      args,
      env,
      outputKind: 'stream-json',
      // `codex exec --json` emits Codex's own event vocabulary, not Claude
      // Code's stream-json — see codex-headless-events.
      createEventNormalizer: createCodexHeadlessNormalizer,
    };
  }
}

/** Codex's own sub-agent features, turned off for helpers and the Dispatcher when listed (#3781). */
const NATIVE_SUBAGENT_FEATURES = ['multi_agent', 'multi_agent_v2'] as const;
/** `codex features list` is local and quick; past this, no flag is passed. */
export const CODEX_FEATURES_LIST_TIMEOUT_MS = 5_000;

/**
 * Feature keys from `codex features list`: the first word of each row, a
 * snake_case key. Rows for a removed feature are left out, since turning
 * one off isn't something to rely on.
 */
export function parseCodexFeatureList(output: string): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    const key = /^\s*([a-z][a-z0-9_]*)(?=\s|$)/.exec(line)?.[1];
    if (key && !/\bremoved\b/i.test(line.slice(line.indexOf(key) + key.length))) keys.add(key);
  }
  return keys;
}
