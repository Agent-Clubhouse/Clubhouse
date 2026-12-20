/**
 * Antigravity CLI (`agy`) as a terminal provider (#3789). Experimental: only
 * registered when its flag is on (registry.ts), never a default.
 *
 * Uses only the documented CLI (https://antigravity.google/docs/cli/reference/,
 * read 2026-11-23). Clubhouse never writes the person's `~/.gemini` files and
 * never sets credentials or API keys for the CLI; the CLI signs in on its own.
 */

import { probeAgyQuota } from './quota-probes';
import type { ListModelsOptions } from './types';
import * as path from 'path';
import { execFile } from 'child_process';
import type {
  HookCapable,
  HeadlessCapable,
  HeadlessOpts,
  HeadlessCommandResult,
  NormalizedHookEvent,
  OrchestratorConventions,
  ProviderCapabilities,
  PasteSubmitTiming,
  SessionCapable,
  SpawnOpts,
  SpawnCommandResult,
} from './types';
import type { StreamJsonEvent } from '../services/jsonl-parser';
import { MODEL_LIST_TTL_MS, BaseProvider } from './base-provider';
import type { ModelProbeContext } from './model-probes';
import { homePath } from './shared';
import { assertExecutionPolicy } from '../../shared/execution-policy';
import { getShellEnvironment, refreshShellEnvironment } from '../util/shell';
import { resolveProcessLaunch } from '../util/process-launch';
import { antigravityEffortError, ANTIGRAVITY_PATHS, ANTIGRAVITY_PROVIDER_ID } from '../../shared/providers/antigravity';
import { probeAgyModels } from './antigravity/models';
import { AntigravityAccessError, antigravityAccessArgs, antigravityStartLevel } from './antigravity/access';
import { antigravityHooksSupported, parseAntigravityHookEvent, writeAntigravityHooks } from './antigravity/hooks';
import { ANTIGRAVITY_DENY_ACTIONS, ANTIGRAVITY_NO_TOOLS, createAntigravityHeadlessNormalizer } from './antigravity/headless';

const PROBE_MAX_BUFFER_BYTES = 1024 * 1024;

/** Bounded output of a short command; help may be written to either stream. */
function runForOutput(binary: string, args: string[], options: { env: Record<string, string>; windowsVerbatimArguments?: boolean }, includeStderr = false): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(binary, args, { ...options, timeout: 10_000, maxBuffer: PROBE_MAX_BUFFER_BYTES, shell: false, windowsHide: true }, (err, stdout, stderr) => {
      if (err) reject(err);
      else if (Buffer.byteLength(stdout) + (includeStderr ? Buffer.byteLength(stderr) : 0) > PROBE_MAX_BUFFER_BYTES) {
        reject(new Error('Antigravity probe output exceeded its size limit.'));
      } else resolve(includeStderr ? `${stdout}\n${stderr}` : String(stdout));
    });
  });
}

/** Tool names the public hooks docs use in examples; others show no verb. */
const TOOL_VERBS: Record<string, string> = {
  run_command: 'Running command',
  view_file: 'Reading file',
};

/** The first `x.y.z` in `agy --version` output, or null. */
export function parseAgyVersion(stdout: string): string | null {
  return /(?:^|[^\d.])(\d+\.\d+\.\d+)(?![\d])/.exec(stdout)?.[1] ?? null;
}

/** Old releases without the verified session override are refused, never retried implicitly. */
export const ANTIGRAVITY_EXPLICIT_MODE_MIN_VERSION = '1.5.25';
/** `agy models` is a fast, token-free command; keep a short cache so plan changes surface without a restart (#4706). */
export const ANTIGRAVITY_MODEL_LIST_TTL_MS = 60_000;

function supportsExplicitDefault(version: string | null): boolean {
  if (!version) return false;
  const [major, minor, patch] = version.split('.').map(Number);
  return major > 1 || (major === 1 && (minor > 5 || (minor === 5 && patch >= 25)));
}

export class AntigravityCliProvider extends BaseProvider implements HookCapable, SessionCapable, HeadlessCapable {
  readonly id = ANTIGRAVITY_PROVIDER_ID;
  readonly displayName = 'Antigravity CLI';
  readonly shortName = 'AGY';
  readonly badge = 'Beta';

  readonly conventions: OrchestratorConventions = {
    configDir: ANTIGRAVITY_PATHS.configDir,
    localInstructionsFile: ANTIGRAVITY_PATHS.instructions,
    legacyInstructionsFile: ANTIGRAVITY_PATHS.instructions,
    mcpConfigFile: ANTIGRAVITY_PATHS.mcpConfig,
    skillsDir: 'skills',
    skillsRoot: ANTIGRAVITY_PATHS.skillsRoot,
    agentTemplatesDir: 'agents',
    localSettingsFile: 'hooks.json',
    hooksFile: 'hooks.json',
    settingsFormat: 'json',
    permissionRules: false,
  };

  // ── BaseProvider configuration ──────────────────────────────────────────

  protected readonly binaryNames = ['agy'];

  /** The documented install locations (https://antigravity.google/docs/getting-started/). */
  protected getExtraBinaryPaths(): string[] {
    if (process.platform === 'win32') {
      const localAppData = process.env.LOCALAPPDATA || homePath('AppData', 'Local');
      return [path.join(localAppData, 'agy', 'bin', 'agy.exe')];
    }
    return [homePath('.local', 'bin', 'agy')];
  }

  protected getInstructionsPath(worktreePath: string): string {
    return path.join(worktreePath, ANTIGRAVITY_PATHS.instructions);
  }

  protected readonly toolVerbs = TOOL_VERBS;
  protected readonly durablePermissions: readonly string[] = [];
  protected readonly quickPermissions: readonly string[] = [];
  /** No shipped slugs: Antigravity retires models on dates, and an unknown `--model` fails the run. */
  protected readonly fallbackModelOptions = [{ id: 'default', label: 'Default' }] as const;
  protected override readonly modelListTtlMs = ANTIGRAVITY_MODEL_LIST_TTL_MS;

  /** `agy models`: the CLI's own list. Sends no prompt. */
  protected probeLiveModels(ctx: ModelProbeContext) {
    return probeAgyModels(ctx).then((models) => models && [{ id: 'default', label: 'Default' }, ...models]);
  }

  readPlanQuota(opts: ListModelsOptions = {}) {
    return this.runQuotaProbe(opts, probeAgyQuota);
  }

  /**
   * Untuned (#3802 V9): starts from Copilot's quiescence profile, the most
   * conservative one Clubhouse has, until measured on a real session.
   */
  override getPasteSubmitTiming(): PasteSubmitTiming {
    return {
      initialDelayMs: 2500,
      retryDelayMs: 800,
      finalCheckDelayMs: 400,
      chunkSize: 256,
      chunkDelayMs: 120,
      postEndMarkerDelayMs: 300,
      quiescenceMs: 200,
      quiescencePollMs: 50,
    };
  }

  // ── Core interface ──────────────────────────────────────────────────────

  getCapabilities(): ProviderCapabilities {
    return {
      headless: true,
      headlessSessionPersistence: 'native-only',
      headlessClubhouseTools: true,
      structuredOutput: false,
      // Hook commands are verified for POSIX shells only (antigravity/hooks.ts).
      hooks: antigravityHooksSupported(),
      // Resume by the conversation id hooks report; no session store is read.
      sessionResume: true,
      supportsPositionalMission: false,
      supportsAutoResumeAfterUpdate: false,
      permissions: true,
      // Unmeasured (#3802 V10): assume the conservative case.
      ignoresToolListChanged: true,
      // Antigravity CLI leaves per-connection wire tools (clubhouse__*,
      // group__*) disabled with parameters:null while global call_wire_tool is
      // enabled (#5887).
      prefersCallWireTool: true,
    };
  }

  /** Finds the binary and checks that `agy --version` runs. */
  async checkAvailability(envOverride?: Record<string, string>): Promise<{ available: boolean; error?: string; version?: string }> {
    // A fresh shell environment, read without blocking main and shared with other checks (#5511).
    const shellEnv = await refreshShellEnvironment();
    let binary: string;
    try {
      binary = await this.findBinaryAsync();
    } catch (err: unknown) {
      // telemetry-exempt: Binary availability is returned to the caller with the lookup error.
      return { available: false, error: err instanceof Error ? err.message : `Could not find ${this.displayName}` };
    }
    try {
      const env = { ...shellEnv, ...envOverride };
      const launch = resolveProcessLaunch(binary, ['--version'], env);
      const stdout = await runForOutput(launch.binary, launch.args, { env, windowsVerbatimArguments: launch.windowsVerbatimArguments });
      const version = parseAgyVersion(stdout);
      return version ? { available: true, version } : { available: true };
    } catch {
      // telemetry-exempt: The version probe returns an unavailable result and diagnostic to the caller.
      return { available: false, error: `Found Antigravity CLI at ${binary} but \`agy --version\` failed.` };
    }
  }

  /** No documented switch turns off the CLI's own browser control, so the Dispatcher can't use it (#3799). */
  async buildSpawnCommand(opts: SpawnOpts): Promise<SpawnCommandResult> {
    if (opts.noDesktopControl) {
      throw new Error('Antigravity CLI has no documented way to start without its own browser control, so it cannot run here.');
    }
    // Clubhouse's sandbox and approval policies have no verified Antigravity mapping; refuse rather than drop them.
    assertExecutionPolicy(this.id, 'terminal', opts, opts.resume);
    if (opts.effort !== undefined) {
      const catalogue = this.peekModels();
      const age = catalogue ? Date.now() - catalogue.fetchedAt : Infinity;
      const entry = catalogue?.source === 'live' && age >= 0 && age <= MODEL_LIST_TTL_MS
        ? catalogue.models.find((model) => opts.model && opts.model !== 'default' ? model.id === opts.model || model.resolvedId === opts.model : model.isDefault || model.id === 'default')
        : undefined;
      const effortError = antigravityEffortError(opts.effort, entry?.efforts);
      if (effortError) throw new Error(effortError);
    }

    const binary = this.findBinary();
    const args: string[] = [];
    const level = antigravityStartLevel(opts);
    if (level === 'ask' || level === 'full_access') {
      // --settings is a documented session-only override. agy has no terminal
      // protocol for acknowledging the effective mode; never omit the override
      // or retry without it when the installed CLI cannot take it.
      const env = getShellEnvironment();
      const probe = (args: string[]) => {
        const launch = resolveProcessLaunch(binary, args, env);
        return runForOutput(launch.binary, launch.args, { env, windowsVerbatimArguments: launch.windowsVerbatimArguments }, args[0] === '--help');
      };
      let version: string | null;
      let help: string;
      try {
        const [versionOutput, helpOutput] = await Promise.all([probe(['--version']), probe(['--help'])]);
        version = parseAgyVersion(versionOutput);
        help = helpOutput;
      } catch {
        throw new AntigravityAccessError('Antigravity could not verify support for an explicit access mode. The agent did not start.');
      }
      if (!supportsExplicitDefault(version) || !/^\s*--settings(?:\s|=|$)/m.test(help)) {
        throw new AntigravityAccessError(`Explicit Antigravity access modes require agy ${ANTIGRAVITY_EXPLICIT_MODE_MIN_VERSION} or newer with --settings support. Update agy before starting this agent.`);
      }
    }

    if (opts.resume) {
      if (opts.sessionId) args.push('--conversation', opts.sessionId);
      else args.push('--continue');
    }

    args.push(...antigravityAccessArgs(level));

    if (opts.model && opts.model !== 'default') args.push('--model', opts.model);
    if (opts.effort) args.push('--effort', opts.effort);

    if (opts.mission || opts.systemPrompt) {
      const parts: string[] = [];
      if (opts.systemPrompt) parts.push(opts.systemPrompt);
      if (opts.mission) parts.push(opts.mission);
      // -i runs the prompt and keeps the session open; this is always a terminal.
      args.push('--prompt-interactive', parts.join('\n\n'));
    }

    return { binary, args };
  }

  // ── HeadlessCapable (#4631) ─────────────────────────────────────────────

  async buildHeadlessCommand(opts: HeadlessOpts): Promise<HeadlessCommandResult | null> {
    if (!opts.mission) return null;
    assertExecutionPolicy(this.id, 'headless', opts, opts.resume);
    if (opts.noSessionPersistence) throw new AntigravityAccessError('Antigravity keeps headless runs in its own session history; disabling persistence is not supported.');
    if (antigravityStartLevel(opts) !== 'full_access') {
      throw new AntigravityAccessError('Antigravity headless runs require an existing Full access grant. Ask first cannot run without a person to answer approvals.');
    }
    if (opts.outputFormat && opts.outputFormat !== 'stream-json') throw new AntigravityAccessError('Antigravity headless runs require stream-json output.');
    if (opts.disallowedTools?.length && (opts.disallowedTools.length !== ANTIGRAVITY_NO_TOOLS.length || !ANTIGRAVITY_NO_TOOLS.every((tool) => opts.disallowedTools!.includes(tool)))) {
      throw new AntigravityAccessError('Antigravity cannot apply this custom tool restriction.');
    }
    const command = await this.buildSpawnCommand({ ...opts, mission: undefined, systemPrompt: undefined });
    const settingsIndex = command.args.indexOf('--settings') + 1;
    if (opts.disallowedTools?.length) {
      command.args[settingsIndex] = JSON.stringify({ agentMode: '', permissions: { deny: ANTIGRAVITY_DENY_ACTIONS } });
    }
    command.args.push('-p', [opts.systemPrompt, opts.mission].filter(Boolean).join('\n\n'), '--output-format', 'stream-json', '--disable-slash-commands');
    return { ...command, outputKind: 'stream-json', processGroup: true, requireSuccessfulResult: true, createEventNormalizer: createAntigravityHeadlessNormalizer };
  }

  // ── HookCapable (#3795) ─────────────────────────────────────────────────

  async writeHooksConfig(cwd: string, hookUrl: string): Promise<void> {
    if (!antigravityHooksSupported()) return;
    // Refusals (collision, unsafe path, concurrent edit) throw
    // AntigravityWorkspaceError, which the launch rethrows (#3793).
    await writeAntigravityHooks(cwd, hookUrl);
  }

  parseHookEvent(raw: unknown): NormalizedHookEvent | null {
    return parseAntigravityHookEvent(raw);
  }

  // ── SessionCapable (#3795) ──────────────────────────────────────────────
  //
  // Antigravity documents no session store layout or transcript format
  // (https://antigravity.google/docs/hooks/ names a transcript path but not
  // its line format), so this native-session interface lists and reads nothing.
  // ACP chat events recorded by Clubhouse are read through the chat runtime,
  // including over Annex; the CLI view relays the existing terminal buffer. The session id
  // comes from hooks (NormalizedHookEvent.sessionId) and resumes with
  // `--conversation <id>`.

  async listSessions(): Promise<Array<{ sessionId: string; startedAt: string; lastActiveAt: string }>> {
    return [];
  }

  /** Always null: there is no documented transcript to read. */
  async readSessionTranscript(): Promise<StreamJsonEvent[] | null> {
    return null;
  }

  /** Antigravity prints no documented session id to the terminal. */
  extractSessionId(): string | null {
    return null;
  }
}
