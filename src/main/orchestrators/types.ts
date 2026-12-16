import type { ExecutionPolicy } from '../../shared/execution-policy';
import type { PermissionLevel } from '../../shared/chat/capabilities';
import type { StreamJsonEvent } from '../services/jsonl-parser';
import type { McpServerDef, TurnOutcome } from '../../shared/types';
import type { ContextWindowOptions } from '../../shared/context-window';

export type OrchestratorId = 'claude-code' | (string & {});

export type AgentExecutionMode = 'pty' | 'headless';

export interface SpawnOpts extends ExecutionPolicy {
  cwd: string;
  model?: string;
  /** Reasoning effort, checked before it gets here (isEffortValue). */
  effort?: string;
  mission?: string;
  systemPrompt?: string;
  allowedTools?: string[];
  resume?: boolean;
  /** Specific session ID to resume; when resume is true but sessionId is absent, resume the most recent session */
  sessionId?: string;
  agentId?: string;
  freeAgentMode?: boolean;
  /** Permission mode for autonomous execution: 'auto' uses Claude's auto-approve classifier, 'skip-all' bypasses all permissions */
  permissionMode?: 'auto' | 'skip-all';
  /**
   * Access (#2761): the level to start at. The legacy pair above is derived
   * from it. Only a CLI with a start flag for Plan or Auto-accept edits reads
   * it; the others start from the legacy pair, as before.
   */
  access?: PermissionLevel;
  /** CLI agent name to load (passed as --agent to Copilot CLI) */
  agentFile?: string;
  /** Source directory for agent file (passed as --source to Copilot CLI) */
  agentSource?: string;
  /**
   * Keep the session open after the mission (durable agents). Providers whose
   * prompt flag is one-shot (Copilot's -p) use their interactive form instead,
   * so a wake with a first message can still resume.
   */
  interactive?: boolean;
  /** The agent's context choice (#2660), already checked against this model. */
  contextWindow?: string;
  /** Start without the CLI's own desktop and browser control (desktopControlOffArgs). The Dispatcher (#3185). */
  noDesktopControl?: boolean;
  /** Start without the CLI's own sub-agent tools (nativeSubagentsOffArgs). Helpers and the Dispatcher (#3781). */
  noNativeSubagents?: boolean;
}

export interface HeadlessOpts extends SpawnOpts {
  outputFormat?: string;
  noSessionPersistence?: boolean;
  disallowedTools?: string[];
  /** Main-owned dependency declaration, not inferred from prompt text. */
  requiresClubhouseTools?: boolean;
}

export type HeadlessOutputKind = 'stream-json' | 'text';

export interface SpawnCommandResult {
  binary: string;
  args: string[];
  env?: Record<string, string>;
  /**
   * Args that must stay after any dynamically-injected flags (e.g. the
   * `-c` MCP overrides from `buildMcpArgs`) because they include a trailing
   * positional (like Codex's bare prompt argument) that a clap-style parser
   * will otherwise swallow flags after, producing a CLI usage error instead
   * of starting the session. Callers must insert `buildMcpArgs()` output
   * between `args` and `trailingArgs`, never append after `trailingArgs`.
   */
  trailingArgs?: string[];
  /**
   * The id the provider assigned to a fresh session (Copilot's
   * `--session-id`), so the run's session is known without searching for it.
   */
  sessionId?: string;
}

export interface HeadlessCommandResult {
  binary: string;
  args: string[];
  env?: Record<string, string>;
  outputKind?: HeadlessOutputKind;  // defaults to 'stream-json'
  /** Own the tree: a POSIX process group, or a recorded Windows root lifetime. */
  processGroup?: boolean;
  /** Require a successful terminal result, including for zero process exit codes. */
  requireSuccessfulResult?: boolean;
  /**
   * Translate one line of the CLI's JSONL into the stream-json shape the shared
   * headless pipeline consumes, returning zero or more events.
   *
   * Only Claude Code emits that shape natively; the other CLIs have their own
   * event vocabularies, and the pipeline matches on `assistant` / `user` /
   * `result` / `content_block_*`.  A provider that omits this is assumed to
   * emit stream-json already.
   *
   * Called once per session, so the returned function may keep per-session
   * state (Codex reports the final assistant text well before its terminal
   * event, for instance).
   */
  createEventNormalizer?: () => (raw: StreamJsonEvent) => StreamJsonEvent[];
}

export interface NormalizedHookEvent {
  kind: 'pre_tool' | 'post_tool' | 'tool_error' | 'stop' | 'notification' | 'permission_request';
  outcome?: TurnOutcome;
  /** Claude's prompt_id or Codex's turn_id, when supplied by the CLI. */
  turnId?: string;
  toolName?: string;
  toolInput?: Record<string, unknown>;
  message?: string;
  /**
   * The agent's permission level as the CLI reports it with the hook, when
   * it does (Claude's `permission_mode`). Keeps the helper ceiling (#2228)
   * on a terminal agent in step with in-CLI mode changes (Shift+Tab).
   */
  permissionLevel?: PermissionLevel;
  /**
   * The CLI's own session id, when its hook payload carries one and it prints
   * none to the terminal (Antigravity's `conversationId`, #3795). Recorded for
   * the run's session capture; never parsed from a transcript.
   */
  sessionId?: string;
}

/**
 * Hook timeout (seconds) the orchestrator's permissionRequest hook is configured
 * with — the maximum time the orchestrator will wait for our hook server to
 * respond before killing the curl child and falling through to its own UI.
 *
 * Our permission queue MUST resolve before this elapses (see
 * PERMISSION_QUEUE_TIMEOUT_MS in annex-permission-queue.ts), otherwise the
 * orchestrator records "Hook execution failed: timed out" and the agent stalls
 * waiting for a TUI prompt that no human is watching.
 */
export const PERMISSION_HOOK_TIMEOUT_SEC = 120;

export interface OrchestratorConventions {
  /** Directory name under the project root for agent config (e.g. '.claude') */
  configDir: string;
  /** Filename for local instructions (e.g. 'CLAUDE.local.md') */
  localInstructionsFile: string;
  /** Legacy instructions filename (e.g. 'CLAUDE.md') */
  legacyInstructionsFile: string;
  /** MCP config filename (e.g. '.mcp.json') */
  mcpConfigFile: string;
  /** Subdirectory name for skills (e.g. 'skills') */
  skillsDir: string;
  /**
   * The skills folder relative to the worktree, when it isn't
   * `<configDir>/<skillsDir>` (Codex: `.agents/skills`). Read it through
   * `skillsFolderOf` (shared/skills-folder).
   */
  skillsRoot?: string;
  /**
   * Skills folders this provider used before, relative to the worktree. The
   * next managed delivery removes the skills Clubhouse wrote there (listed in
   * that folder's managed-skills manifest), and the switch to managed still
   * reads skills from them.
   */
  previousSkillsRoots?: string[];
  /** Subdirectory name for agent templates (e.g. 'agents') */
  agentTemplatesDir: string;
  /** Settings filename within configDir (e.g. 'settings.local.json') */
  localSettingsFile: string;
  /** Whether the local settings file supports Clubhouse allow/deny permission rules. */
  permissionRules?: boolean;
  /**
   * Filename within configDir that hooks are written to, when it differs from
   * `localSettingsFile`.  Codex keeps hooks in `.codex/hooks.json` while its
   * settings live in `.codex/config.toml`; Claude Code and Copilot write both
   * to the same file, so they leave this unset.
   *
   * Snapshot, restore and strip all key off this path, so it must match what
   * `writeHooksConfig` actually writes — otherwise Clubhouse-managed hooks are
   * never cleaned out of the user's worktree.  Codex now takes its hooks as
   * launch flags, and this path is where older Clubhouse entries get stripped.
   */
  hooksFile?: string;
  /** Format of the settings and MCP config files. Defaults to 'json'. */
  settingsFormat?: 'json' | 'toml';
}

export interface ProviderCapabilities {
  headless: boolean;
  /** Absent preserves existing callers; native-only explicitly opts into the CLI's history. */
  headlessSessionPersistence?: 'native-only';
  /** Explicit false refuses headless starts that depend on Clubhouse tools. */
  headlessClubhouseTools?: boolean;
  structuredOutput: boolean;
  hooks: boolean;
  sessionResume: boolean;
  /** Whether the provider accepts a mission as a positional CLI argument in interactive PTY mode. */
  supportsPositionalMission?: boolean;
  /** Whether the provider can be restored automatically after an app update. */
  supportsAutoResumeAfterUpdate?: boolean;
  permissions: boolean;
  /**
   * The CLI reads its MCP tool list once per session and ignores
   * notifications/tools/list_changed, so a tool must be listed from the start
   * to ever be callable (#2603).
   */
  ignoresToolListChanged?: boolean;
  /**
   * The CLI does not enable per-connection wire tools (`clubhouse__*`,
   * `group__*`), so reply and notice instructions should direct the agent
   * straight to `call_wire_tool` instead of naming a per-connection tool first
   * (#5887).
   */
  prefersCallWireTool?: boolean;
}

/**
 * Timing configuration for the multi-line paste submit sequence.
 *
 * When sending a message to a PTY agent, bracketed paste is used for
 * multi-line content, followed by Enter keystrokes to accept and submit.
 * Different CLIs process paste events at different speeds, so the delays
 * between steps are configurable per provider.
 */
export interface PasteSubmitTiming {
  /** Delay (ms) before the first Enter keystroke after pasting content */
  initialDelayMs: number;
  /** Delay (ms) before checking the buffer / sending a retry Enter */
  retryDelayMs: number;
  /** Delay (ms) for the final buffer check after the last Enter */
  finalCheckDelayMs: number;
  /**
   * Max bytes per write when chunking multi-line bracketed paste content.
   * If set, the paste body is split into chunks of this size with
   * `chunkDelayMs` between each write.  Helps slow CLIs process large pastes.
   * Default (undefined) sends the entire body in a single write.
   */
  chunkSize?: number;
  /** Delay (ms) between chunks when chunking is enabled (default 30). */
  chunkDelayMs?: number;
  /**
   * Delay (ms) after writing the bracketed paste end marker (`\x1b[201~`).
   * Gives the CLI time to exit paste mode before any subsequent writes
   * (e.g. the Enter keystroke).  Without this, the `\r` can be folded into
   * the paste content on slower CLIs.  Default 150.
   */
  postEndMarkerDelayMs?: number;
  /**
   * When set, replaces the fixed `initialDelayMs` / `retryDelayMs` sleeps
   * before each Enter keystroke with a buffer-quiescence wait (poll until
   * the PTY buffer length is unchanged for this many ms).  The fixed
   * delays become caps on how long to wait for quiescence.
   *
   * Use for CLIs whose paste-preview render time is variable (e.g. GitHub
   * Copilot CLI) — a fixed delay races against network jitter and can
   * cause `\r` to be swallowed inside the bracketed-paste payload.
   */
  quiescenceMs?: number;
  /** Poll interval (ms) for the quiescence wait.  Default 50. */
  quiescencePollMs?: number;
  /**
   * For CLIs whose hooks report each submitted prompt (GitHub Copilot CLI's
   * userPromptSubmitted): once this agent has reported prompts and is not
   * mid-turn, success needs that report rather than PTY buffer growth, which a
   * paste-preview repaint also causes. Wait `firstWaitMs` after the first Enter,
   * press Enter once more, then wait `finalWaitMs` before reporting the input
   * as unconfirmed.
   */
  confirmSubmit?: { firstWaitMs: number; finalWaitMs: number };
}

// ── Capability Sub-interfaces ───────────────────────────────────────────────
// Providers only implement interfaces for features they support.
// Use the type guard functions (isHookCapable, etc.) to narrow at call sites.

/** Providers that support hook configuration and event parsing */
export interface HookCapable {
  writeHooksConfig(cwd: string, hookUrl: string): Promise<void>;
  /**
   * Launch flags that carry the hooks, for a CLI that takes them that way
   * (Codex, #1728). Clubhouse appends them before trailingArgs. A provider
   * with this writes no hook file it needs snapshotted.
   */
  buildHookArgs?(hookUrl: string): string[];
  parseHookEvent(raw: unknown): NormalizedHookEvent | null;
}

/** Providers that support headless (non-interactive) execution */
export interface HeadlessCapable {
  buildHeadlessCommand(opts: HeadlessOpts): Promise<HeadlessCommandResult | null>;
}

/** How a transcript is read: in full, or capped for a summary. */
export interface TranscriptReadOptions {
  /** Details-only bounded native lookup; ordinary session/launch behavior is unchanged. */
  passiveLookup?: true;
  /** Read at most this many bytes; a larger file is read as its head and tail. */
  maxBytes?: number;
  /** Filled in by the provider for local timing logs. Counts and sizes only, never content or paths. */
  stats?: TranscriptReadStats;
}

export interface TranscriptReadStats {
  /** Passive lookup hit an admission bound or unreadable directory; not verified absent. */
  lookupIncomplete?: boolean;
  lookupEntries?: number;
  lookupDirectories?: number;
  /** Admitted filesystem probes, including fixed candidate reservations. */
  lookupProbes?: number;
  /** Time spent finding the transcript file. */
  lookupMs?: number;
  /** Time spent reading and parsing it. */
  readMs?: number;
  /** Paths checked (stat/readdir) while finding it. */
  probes?: number;
  found?: boolean;
  fileBytes?: number;
  bytesRead?: number;
  truncated?: boolean;
}

/**
 * Providers that support session listing, transcript reading, and ID extraction.
 * Each reads the CLI's own store where the launch environment puts it
 * (CLAUDE_CONFIG_DIR, CODEX_HOME, COPILOT_HOME), else the default location.
 */
export interface SessionCapable {
  /** List available CLI sessions for the given project directory. `fresh` bypasses listing caches for resume capture. */
  listSessions(cwd: string, options?: { fresh?: boolean }): Promise<Array<{ sessionId: string; startedAt: string; lastActiveAt: string }>>;

  /** Read a historical session transcript from the CLI's own storage.
   *  Returns raw StreamJsonEvent[] or null if session not found. */
  readSessionTranscript(
    sessionId: string,
    cwd: string,
    opts?: TranscriptReadOptions,
  ): Promise<StreamJsonEvent[] | null>;

  /**
   * The file `readSessionTranscript` reads for `sessionId`, or null when there
   * is none. Lets a search link a hit to the file and line it came from (#3039).
   */
  transcriptPath?(sessionId: string, cwd: string, opts?: TranscriptReadOptions): Promise<string | null>;

  /** Extract session ID from PTY buffer output, if recognizable */
  extractSessionId(ptyBuffer: string): string | null;

  /**
   * The session a terminal run used, from the CLI's own store, for CLIs that
   * don't print their id (Codex). `startedAt`/`endedAt` bound the run (epoch ms);
   * `resumedId` is the session the run resumed, if any.
   */
  findRunSession?(run: { cwd: string; startedAt: number; endedAt: number; resumedId?: string }): Promise<string | null>;

  /** Whether the CLI still has `sessionId`; undefined when it can't tell. */
  hasSession?(sessionId: string): Promise<boolean | undefined>;

  /**
   * Whether `sessionId` is a session the CLI recorded for `cwd`; undefined
   * when it can't tell. Used to vet ids scraped from terminal output, which
   * can name any session the conversation mentions.
   */
  hasSessionForCwd?(sessionId: string, cwd: string): Promise<boolean | undefined>;

  /**
   * Whether `sessionId` is in the CLI's store under `stateDir` (a
   * CLAUDE_CONFIG_DIR, CODEX_HOME or COPILOT_HOME) rather than the launch
   * environment's. Read-only. Only used for sessions a removed provider profile
   * may have saved (#2749), so they are never pruned or cleared as missing.
   */
  hasSessionInStore?(sessionId: string, stateDir: string): Promise<boolean | undefined>;
}

/**
 * Providers that consume the `agentFile` / `agentSource` SpawnOpts to load a
 * named CLI agent definition from a source directory.  Currently only Copilot
 * CLI implements this; other providers silently ignore those fields.
 *
 * The single helper produces the args used by both the PTY path (via
 * `buildSpawnCommand`), so the flag-construction logic lives in exactly one
 * place per provider.
 */
export interface AgentFileCapable {
  buildAgentFileArgs(opts: { agentFile?: string; agentSource?: string }): string[];
}

// ── Type Guards ─────────────────────────────────────────────────────────────

/** Check if a provider supports hooks (writeHooksConfig, parseHookEvent) */
export function isHookCapable(provider: OrchestratorProvider): provider is OrchestratorProvider & HookCapable {
  return provider.getCapabilities().hooks
    && typeof (provider as unknown as HookCapable).writeHooksConfig === 'function';
}

/** Check if a provider supports headless execution */
export function isHeadlessCapable(provider: OrchestratorProvider): provider is OrchestratorProvider & HeadlessCapable {
  return provider.getCapabilities().headless
    && typeof (provider as unknown as HeadlessCapable).buildHeadlessCommand === 'function';
}

/** Check if a provider supports session management */
export function isSessionCapable(provider: OrchestratorProvider): provider is OrchestratorProvider & SessionCapable {
  return provider.getCapabilities().sessionResume
    && typeof (provider as unknown as SessionCapable).listSessions === 'function';
}

/** Check if a provider consumes agentFile / agentSource (e.g. Copilot CLI's --agent / --source) */
export function isAgentFileCapable(provider: OrchestratorProvider): provider is OrchestratorProvider & AgentFileCapable {
  return typeof (provider as unknown as AgentFileCapable).buildAgentFileArgs === 'function';
}

type CapabilityCarrier = {
  getCapabilities?: () => Partial<ProviderCapabilities>;
  capabilities?: Partial<ProviderCapabilities>;
};

export function supportsPositionalMission(provider: OrchestratorProvider | CapabilityCarrier): boolean {
  const anyProvider = provider as Partial<CapabilityCarrier> & Partial<OrchestratorProvider>;
  const caps = typeof anyProvider.getCapabilities === 'function'
    ? anyProvider.getCapabilities()
    : anyProvider.capabilities;
  if (caps?.supportsPositionalMission !== undefined) return !!caps.supportsPositionalMission;
  return typeof anyProvider.id === 'string' && anyProvider.id === 'claude-code';
}

export function supportsAutoResumeAfterUpdate(provider: OrchestratorProvider | CapabilityCarrier): boolean {
  const anyProvider = provider as Partial<CapabilityCarrier> & Partial<OrchestratorProvider>;
  const caps = typeof anyProvider.getCapabilities === 'function'
    ? anyProvider.getCapabilities()
    : anyProvider.capabilities;
  if (caps?.supportsAutoResumeAfterUpdate !== undefined) return !!caps.supportsAutoResumeAfterUpdate;
  if (caps?.sessionResume !== undefined) return !!caps.sessionResume;
  return isSessionCapable(provider as OrchestratorProvider);
}

// ── Model catalog (#2569) ──────────────────────────────────────────────────

/** One model a CLI accepts for `--model`, as listed by the CLI itself where it can. */
export interface ModelInfo {
  /** What to pass as the model (start_helper's `model`, the CLI's `--model`). */
  id: string;
  label: string;
  description?: string;
  /** The CLI's own default model. */
  isDefault?: boolean;
  /** Reasoning effort levels the model takes, when the CLI reports them per model. */
  efforts?: string[];
  /** Hidden from the CLI's own picker, but still accepted. */
  hidden?: boolean;
  /** Relative cost the CLI reports (e.g. Copilot's "0.33x"). */
  costHint?: string;
  /** Other names the CLI resolves this entry to (e.g. Claude's `opus` → `claude-opus-5-5`). */
  resolvedId?: string;
}

/**
 * Where a model list came from. `live`: the CLI's own handshake (no prompt is
 * sent). `fallback`: the older `command` probe (`codex debug models`,
 * `copilot --help`) or the `static` list shipped with Clubhouse, either of
 * which can be stale.
 */
export type ModelListSource = 'live' | 'fallback';

export interface ModelList {
  models: ModelInfo[];
  source: ModelListSource;
  via: 'handshake' | 'command' | 'static';
  /** Why the live handshake wasn't used, when it failed. */
  liveError?: string;
  fetchedAt: number;
}

export interface ListModelsOptions {
  /** Env to layer over the login shell's for the probe (CLAUDE_CONFIG_DIR, CODEX_HOME…); callers normally pass none. */
  env?: Record<string, string>;
  /** Skip the cache and probe again. */
  refresh?: boolean;
}

// ── Core Interface ──────────────────────────────────────────────────────────

/** Main-only authority/target fence; never part of provider wire settings. */
export interface InstructionCreationPrecondition {
  prepare(): Promise<void>;
  check(stage: 'directory' | 'create'): void;
}

export interface InstructionReplacementPrecondition {
  prepare(): Promise<void>;
  check(stage: 'temporary-write' | 'replace'): void;
}

export interface OrchestratorProvider {
  readonly id: OrchestratorId;
  readonly displayName: string;
  readonly shortName: string;
  readonly badge?: string;

  // Capabilities
  getCapabilities(): ProviderCapabilities;

  // Lifecycle
  checkAvailability(envOverride?: Record<string, string>): Promise<{ available: boolean; error?: string }>;
  buildSpawnCommand(opts: SpawnOpts): Promise<SpawnCommandResult>;
  getExitCommand(): string;
  /** Absolute path of the user's installed CLI (throws when it can't be found). */
  getBinaryPath?(): string;

  // Instructions
  readInstructions(worktreePath: string): Promise<string>;
  /** Bounded primary-file inspection; unlike the editor read, errors must not look empty. */
  inspectInstructions?(worktreePath: string): Promise<string>;
  /** Absolute path of the primary instructions file for a worktree; computed only, nothing is read. */
  instructionsPathOf?(worktreePath: string): string;
  writeInstructions(worktreePath: string, content: string, precondition?: InstructionCreationPrecondition): Promise<void>;
  /** Replaces the primary file only if it is still the regular file whose text was `expected`; false when it isn't. Temp file plus rename. */
  replaceInstructionsIfUnchanged?(worktreePath: string, expected: string, content: string, precondition?: InstructionReplacementPrecondition): Promise<boolean>;

  // Conventions
  readonly conventions: OrchestratorConventions;

  // UI helpers
  getModelOptions(opts?: ListModelsOptions): Promise<Array<{ id: string; label: string }>>;
  /**
   * The models the CLI accepts, from its own handshake where it has one, else
   * the older probe, else the static list; `source` says which. Probes run
   * in an empty temp dir, so the list reflects the CLI's user-level settings,
   * never a project's. Cached per `env` for about ten minutes.
   */
  listModels?(opts?: ListModelsOptions): Promise<ModelList>;
  /** Detached cached evidence only, for synchronous process-creation fences. Never probes. */
  peekModels?(opts?: ListModelsOptions): ModelList | null;
  /** Drop cached model lists so the next read queries the CLI again (e.g. after a plan change). */
  invalidateModelCache?(): void;
  /** What the CLI says about its plan limits (#2671). Token-free. Only providers that can report have it. */
  readPlanQuota?(opts?: ListModelsOptions): Promise<import('../../shared/helper-routing').PlanQuotaReading>;
  /**
   * The context choices for `model` (#2660). A CLI whose catalog needs a process
   * caches it per `env` and shares one read, so opening settings can't
   * spawn repeatedly. Never throws: an unreadable catalog is `unavailable`.
   */
  getContextWindowOptions?(model: string | undefined, opts?: ListModelsOptions): Promise<ContextWindowOptions>;
  /** Whether the CLI accepts `model`, given a list from listModels (aliases included). */
  acceptsModel?(model: string, list: ModelList): boolean;
  getDefaultPermissions(kind: 'durable' | 'quick'): string[];
  toolVerb(toolName: string): string | undefined;

  /** Timing for the paste-then-submit sequence used by agent-to-agent messaging */
  getPasteSubmitTiming(): PasteSubmitTiming;

  /**
   * Optional: return CLI args to inject MCP server config at spawn time.
   *
   * Required by orchestrators that don't read MCP from a project-level config
   * file — which is both Codex and Copilot.  Codex reads `mcp_servers` only
   * from `$CODEX_HOME/config.toml`, and Copilot only from
   * `~/.copilot/mcp-config.json`, so the project files Clubhouse materialises
   * (`.codex/config.toml`, `.github/mcp.json`) are never read by either CLI.
   * CLI injection is the only path that reaches them.
   *
   * Receives the full set of servers keyed by name — the Clubhouse bridge plus
   * whatever the project configured — to avoid transitive electron imports.
   * `onNotice` gets a message for the person when part of a server can't be
   * passed this way and was left out.
   */
  buildMcpArgs?(servers: Record<string, McpServerDef>, onNotice?: (message: string) => void): string[];

  /**
   * Optional: CLI args that start a session without the CLI's own computer use
   * and browser control, for an agent that must act through the Clubhouse MCP
   * and never by driving the app's windows: the Dispatcher (#3185). Only a CLI
   * that ships such control and can switch it off per session has it.
   */
  desktopControlOffArgs?(): string[];

  /**
   * Optional: CLI args that start a session without the CLI's own sub-agent
   * and collaboration tools, for an agent that reports and delegates through
   * Clubhouse instead: helpers and the Dispatcher (#3781). Empty when the
   * installed CLI isn't known to accept them, since an unknown flag can stop
   * the start.
   */
  nativeSubagentsOffArgs?(): string[];
}
