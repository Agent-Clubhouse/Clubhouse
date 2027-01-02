import type { AnnexClientInfo } from './annex-client-info';
export type { AgentArtifactPresentation, AgentArtifactPresentationEvent } from './agent-artifact-types';
import type { ExecutionPolicy } from './execution-policy';
import type { AnnexProblem } from './annex-problems';

/** Whether the clubhouse command is installed (#2598). Only a packaged build can install it. */
export interface CliInstallStatus {
  supported: boolean;
  installed: boolean;
  /** Where the command is. */
  commandPath?: string;
  /** What the user still has to do to run it. */
  note?: string;
}

export interface ArchInfo {
  arch: string;
  platform: string;
  rosetta: boolean;
}

export type OrchestratorId = 'claude-code' | (string & {});

export type AgentExecutionMode = 'pty' | 'headless' | 'chat';

export type SpawnMode = 'headless' | 'interactive';

/** Controls what CLI flag is used when agents need autonomous permissions. */
export type FreeAgentPermissionMode = 'auto' | 'skip-all';

export interface ProviderCapabilities {
  headless: boolean;
  structuredOutput: boolean;
  hooks: boolean;
  sessionResume: boolean;
  supportsPositionalMission?: boolean;
  supportsAutoResumeAfterUpdate?: boolean;
  permissions: boolean;
}

export interface OrchestratorInfo {
  id: string;
  displayName: string;
  shortName: string;
  badge?: string;
  capabilities: ProviderCapabilities;
  /** The CLI takes MCP servers as launch flags, not only from the folder's MCP file. */
  mcpLaunchFlags?: boolean;
  conventions?: {
    configDir: string;
    localInstructionsFile: string;
    legacyInstructionsFile: string;
    mcpConfigFile: string;
    skillsDir: string;
    /** The skills folder relative to the worktree, when it isn't `<configDir>/<skillsDir>`. */
    skillsRoot?: string;
    agentTemplatesDir: string;
    localSettingsFile: string;
    permissionRules?: boolean;
  };
}

export interface AgentFolderInventory {
  /** A partial total counts only the files observed before a measurement limit. */
  /** `changed` is the newest change found, in ms; `changedPartial` when not all of the folder was looked at. */
  /** `link`: a link stands in the folder's place. Only the link would be deleted. */
  rows: Array<{ name: string; bytes: number | null; partial?: true; changed?: number; changedPartial?: true; link?: true }>;
  complete: boolean;
}

export interface Project {
  id: string;
  name: string;
  path: string;
  color?: string;       // AGENT_COLORS id (e.g. 'emerald')
  icon?: string;        // filename in ~/.clubhouse/project-icons/
  emoji?: string;       // single emoji character used as icon (mutually exclusive with icon)
  displayName?: string; // user-set display name (overrides `name` in UI)
  /** The CLI (provider) this project's agents run on by default; saved name kept, see #3919. */
  orchestrator?: OrchestratorId;
  /**
   * Its git remote as a key (`github.com/org/repo`), on a project from another
   * machine's snapshot: for suggesting a link with the same project here (#3066).
   */
  repoKey?: string;
}

export type AgentStatus = 'running' | 'sleeping' | 'waking' | 'creating' | 'spawning' | 'error';
export type AgentKind = 'durable' | 'quick';

/**
 * Why an agent last went to sleep, and when (#2104). `idle`: the chat idle
 * timeout (`idleMinutes`); `user`: Stop; `agent`: another agent's sleep_agent
 * (`by` is its name); `crashed`: the CLI exited with an error on its own;
 * `exited`: it exited cleanly on its own.
 */
export interface AgentSleepInfo {
  reason: 'idle' | 'user' | 'agent' | 'crashed' | 'exited';
  /** ISO time it went to sleep. */
  at: string;
  idleMinutes?: number;
  by?: string;
  exitCode?: number;
  /**
   * Set on 'crashed' when the CLI exited before it ever started (#4619): it
   * never connected to Clubhouse. `trust_prompt` when its last screen was its
   * own folder trust question, which only the person can answer in the CLI.
   */
  startFailure?: 'trust_prompt' | 'exited_before_ready';
}

export interface Agent extends ExecutionPolicy {
  /** Host-confirmed provider recovery status; contains no provider output or account data. */
  providerRecovery?: import('./provider-recovery').ProviderRecovery;
  id: string;
  projectId: string;
  name: string;
  kind: AgentKind;
  status: AgentStatus;
  color: string;
  icon?: string;         // filename in ~/.clubhouse/agent-icons/
  emoji?: string;        // single emoji character used as icon (mutually exclusive with icon)
  worktreePath?: string;
  branch?: string;
  exitCode?: number;
  errorMessage?: string;
  /** Remote (satellite) durable agents: the satellite has a CLI session to resume. */
  hasSession?: boolean;
  /** Why it last went to sleep, for durable agents (#2104). */
  lastSleep?: AgentSleepInfo;
  mission?: string;
  model?: string;
  /**
   * Quick agents: the durable agent that spawned the run. Durable helpers
   * (#2224): their orchestrator, which the sidebar nests them under (#2231).
   */
  parentAgentId?: string;
  /**
   * Durable helpers whose orchestrator is in another project (#2514): that
   * project's path, from the config's `parentProjectPath`. Unset means the
   * parent is in this agent's own project.
   */
  parentProjectPath?: string;
  /** The open project at `parentProjectPath`, when there is one. */
  parentProjectId?: string;
  /** Durable agents: creating the agent failed (#2226); `errorMessage` says why. */
  creationFailed?: boolean;
  /** The CLI (provider) this agent runs on; saved name kept, see #3919. */
  orchestrator?: OrchestratorId;
  headless?: boolean;
  /** Execution mode: 'pty' (terminal) or 'headless' (feed) */
  executionMode?: AgentExecutionMode;
  freeAgentMode?: boolean;
  /** Access (#2761); `freeAgentMode` is the legacy field derived from it. */
  access?: import('./agent-access').AccessLevel;
  /** MCP IDs active for this agent via launch wrapper */
  mcpIds?: string[];
  /** Set when the agent is resuming a previous CLI session (spinner overlay) */
  resuming?: boolean;
  /** Plugin-supplied metadata for correlating agents to domain objects (e.g. boardId, cardId). */
  pluginMetadata?: Record<string, string>;
  /** Quick agents: the directory the run was spawned in. */
  runCwd?: string;
  /** Quick agents: HEAD sha of `runCwd` when the run was spawned (best-effort). */
  runBaseSha?: string;
  /** Quick agents started from a template (D25): its id, so Retry keeps it. */
  managedTemplateId?: string;
  /** What this launch added to or left out of its template (#2928), for Details and Retry. */
  managedQuickChanges?: QuickRunChanges;
}

export interface CompletedQuickAgent {
  id: string;
  projectId: string;
  name: string;
  mission: string;
  summary: string | null;
  filesModified: string[];
  exitCode: number;
  completedAt: number;
  parentAgentId?: string;
  headless?: boolean;
  transcriptPath?: string;
  costUsd?: number;
  durationMs?: number;
  toolsUsed?: string[];
  orchestrator?: string;
  model?: string;
  cancelled?: boolean;
  /** Plugin-supplied metadata carried from the spawning agent. */
  pluginMetadata?: Record<string, string>;
  /** Headless runs: last ~4 KB of stderr (or the spawn error message). */
  stderrTail?: string;
  /** Directory the run was spawned in. */
  cwd?: string;
  /** HEAD sha of `cwd` when the run was spawned, for diffing what the run changed. */
  baseSha?: string;
  /** Epoch ms the run was spawned. */
  startedAt?: number;
  freeAgentMode?: boolean;
  /** The level the run started at (#2761), for Retry. */
  access?: import('./agent-access').AccessLevel;
  /** Headless runs: number of tool calls in the transcript. */
  toolCalls?: number;
  /** Headless runs: input tokens, including cache reads and writes. */
  inputTokens?: number;
  /** Headless runs: output tokens. */
  outputTokens?: number;
  /** The template the run started from (D25), for Retry. */
  managedTemplateId?: string;
  /** What the run added to or left out of its template (#2928), for Retry. */
  managedQuickChanges?: QuickRunChanges;
}

// --- Config inheritance types ---

export interface PermissionsConfig {
  allow?: string[];
  deny?: string[];
}

export interface McpServerDef {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /**
   * Names of variables the CLI forwards from its own environment to this
   * stdio server, as Codex's `env_vars` key. Codex starts stdio servers with
   * a minimal environment, so a value that must stay out of config files
   * (the Clubhouse MCP nonce, #2222) reaches the server only through this.
   * Claude Code and Copilot CLI pass their whole environment to stdio
   * servers and ignore the key.
   */
  env_vars?: string[];
  type?: string;
  url?: string;
  headers?: Record<string, string>;
  http_headers?: Record<string, string>;
  bearer_token_env_var?: string;
  disabled?: boolean;
}

export interface QuickAgentDefaults {
  systemPrompt?: string;
  allowedTools?: string[];
  defaultModel?: string;
  freeAgentMode?: boolean;
  /** Access (#2761); `freeAgentMode` is the legacy field derived from it. */
  access?: import('./agent-access').AccessLevel;
}

export type SourceControlProvider = 'github' | 'azure-devops';

/** The app-level source control provider (D61), in source-control-settings.json. Unset falls back to the old Clubhouse Mode value. */
export interface SourceControlSettings {
  provider?: SourceControlProvider;
}

/** Project-level default settings applied as snapshots when creating new agents. */
export interface ProjectAgentDefaults {
  instructions?: string;
  permissions?: PermissionsConfig;
  mcpJson?: string;
  freeAgentMode?: boolean;
  sourceControlProvider?: SourceControlProvider;
  buildCommand?: string;
  testCommand?: string;
  lintCommand?: string;
  /**
   * @deprecated Provider profiles were removed (#2749): every agent runs on its
   * provider's own login. Old project settings may still hold an id. Nothing
   * applies it; only the one-time removal log reads it.
   */
  profileId?: string;
  /** `off` stops `cli: "auto"` in this project (#2671). A project can't turn it on. */
  helperAuto?: 'off';
  /** Shell command prefix prepended before the CLI binary (e.g. ". ./init.ps1 &&") */
  commandPrefix?: string;
  /** Default mission ID. Only Clubhouse Mode filled @@Mission with it; retired (#2901), and nothing reads it. */
  mission?: string;
  /**
   * @deprecated Personas were retired (#2901). A project default persona id
   * saved before then. Nothing writes or applies it.
   */
  persona?: string;
}

/**
 * Changed fields of a project's agent environment. A key that's missing stays as
 * it is; `null` removes it (#3244).
 */
export type ProjectAgentDefaultsPatch = {
  [K in 'commandPrefix' | 'helperAuto' | 'sourceControlProvider' | 'freeAgentMode']?: ProjectAgentDefaults[K] | null
};

/** A recorded CLI session for a durable agent */
export interface SessionInfo {
  /** CLI session ID (provider-specific format, e.g. UUID for Claude Code) */
  sessionId: string;
  /** When this session was first started */
  startedAt: string;
  /** When this session was last active */
  lastActiveAt: string;
  /** User-assigned friendly name for easy identification */
  friendlyName?: string;
  /** The CLI that made this session; only that CLI can resume it (#2593). Unset on older entries until the agent changes CLI. */
  orchestrator?: OrchestratorId;
}

/** A recorded session as the session picker lists it. */
export interface SessionListEntry extends SessionInfo {
  /** It kept failing every turn (#3240): choosing it starts a new session instead. */
  blocked?: boolean;
}

/** Main-only guided transition evidence, revalidated on every start. Never a
 * grant, a loaded-instructions receipt or permission to overwrite files. */
export interface ManagedProviderTransition {
  version: 2;
  provider: 'codex-cli';
  agentId: string;
  delivery: 'read_only_managed';
  composition: string;
  nativeFingerprint: string;
}

/** Provenance recorded for a Dispatcher-driven provider move (#4765).
 * Operational continuity and move-back metadata only; never a grant or user preference. */
export interface ProviderMoveProvenance {
  previousProvider: OrchestratorId;
  targetProvider: OrchestratorId;
  reason: string;
  movedAt: string;
  resetsAt?: string;
  previousModel?: string;
  previousEffort?: string;
  transcriptSessionId?: string;
  handoffId?: string;
  bootstrapPending?: boolean;
}
export interface DurableAgentConfig extends ExecutionPolicy {
  isolateMcps?: boolean;
  id: string;
  /** Recovery association, not authority: retained after an imported builder finishes. */
  repositoryImportCreation?: {
    importId: string;
    requestId: string;
    key: string;
    state: 'creating' | 'completed' | 'failed';
  };
  name: string;
  color: string;
  icon?: string;        // filename in ~/.clubhouse/agent-icons/
  emoji?: string;       // single emoji character used as icon
  branch?: string;
  worktreePath?: string;
  createdAt: string;
  model?: string;
  /** The context choice for this CLI and model (#2660): a provider's choice value, read at launch and resume. Absent: the CLI decides. */
  contextWindow?: string;
  /** Why a saved context choice was cleared, shown until the next choice. */
  contextWindowNotice?: string;
  /**
   * The reasoning effort (#2671), passed on every launch. start_helper writes
   * it, and so do a managed agent's Settings and templates. A new model or CLI
   * clears it, since a level means something only to the model it was checked
   * against.
   */
  effort?: string;
  /** What start_helper decided and why (#2671). A later change of model or CLI clears it. */
  routing?: import('./helper-routing').HelperRouting;
  quickAgentDefaults?: QuickAgentDefaults;
  /** The CLI (provider) this agent runs on; saved name kept, see #3919. */
  orchestrator?: OrchestratorId;
  providerTransition?: ManagedProviderTransition;
  providerMove?: ProviderMoveProvenance;
  /** Opt-in per-agent Auto provider routing policy (#4766). Absent or enabled=false leaves the pinned provider unchanged. */
  autoRouting?: import('./agent-auto-routing').DurableAgentAutoRouting;
  /** Operational record of the most recent Auto provider switch (#4766). Read-only visibility metadata. */
  lastAutoSwitch?: import('./agent-auto-routing').DurableAgentAutoSwitchRecord;
  freeAgentMode?: boolean;
  /** Access (#2761): the level its CLI starts at. `freeAgentMode` is still written beside it, derived, for older phones and a rollback. */
  access?: import('./agent-access').AccessLevel;
  /** Last CLI session ID, used to resume previous session on wake */
  lastSessionId?: string;
  /**
   * Native sessions that kept failing every turn (#3240), newest last. They
   * are never resumed again, and a session's late end never makes one the
   * resume id again.
   */
  quarantinedSessionIds?: string[];
  /** Why the agent last went to sleep (#2104). */
  lastSleep?: AgentSleepInfo;
  /**
   * Per-agent Chat / CLI override. Only consulted when the experimental
   * Chat flag is on; unset means the provider's runtime setting.
   */
  runtimeMode?: import('./chat').AgentRuntimeMode;
  /**
   * Per-agent auto-sleep (#2143): 'never' or minutes idle before a chat agent
   * sleeps. Unset inherits the app's idle timeout.
   */
  idleSleep?: Exclude<import('./idle-sleep').AgentIdleSleep, 'inherit'>;
  /** History of CLI sessions for this agent */
  sessionHistory?: SessionInfo[];
  /** MCP IDs to inject via launch wrapper (when unset, falls back to project defaultMcps) */
  mcpIds?: string[];
  /** Per-MCP configuration values keyed by MCP ID then flag name */
  mcpConfigs?: Record<string, Record<string, string>>;
  /**
   * @deprecated Personas were retired (#2901). The persona id an agent had
   * before then, kept as a legacy field: settings name it where they offer the
   * switch to managed. Nothing writes or applies it, and an old Dispatcher's `persona: 'dispatcher'` means nothing.
   */
  persona?: string;
  /**
   * @deprecated Clubhouse Mode was retired (#2901). The mission id overriding
   * the project default. Nothing reads it.
   */
  mission?: string;
  /** Per-agent override for @@BuildCommand (falls back to project default when unset). */
  buildCommand?: string;
  /** Per-agent override for @@TestCommand (falls back to project default when unset). */
  testCommand?: string;
  /** Per-agent override for @@LintCommand (falls back to project default when unset). */
  lintCommand?: string;
  /** Per-agent override for @@SourceControlProvider (falls back to project/app resolution when unset). */
  sourceControlProvider?: SourceControlProvider;
  /** CLI agent name to load (e.g. "k8s-assistant" → --agent k8s-assistant) */
  agentFile?: string;
  /** Directory to search for the agent file (e.g. "~/.copilot/agents/" → --source ...) */
  agentSource?: string;
  /**
   * Helpers (#2224): the durable agent that owns this one. A helper is an
   * ordinary durable agent with a parent; unset means a top-level agent.
   */
  parentAgentId?: string;
  /**
   * Cross-project helpers (#2511): the project path the parent lives in, set
   * only when that is another project. Unset means the parent is in this
   * project. A path, not a project id: project ids change on every re-add.
   */
  parentProjectPath?: string;
  /** Helpers (#2224): the parent may dispose this agent when its work is done. */
  disposable?: boolean;
  /** Dispatcher controller helper (#4749): stored under `<baseDir>/dispatcher-helpers/`, isolated from regular agent/project UIs. */
  controllerHelper?: true;
  /** Project-targeted controller helper (#4749): target git repository path whose worktree lives under `<baseDir>/dispatcher-helpers/<helperId>/worktree`. */
  targetProjectPath?: string;
  /** Scribe helper (#4750): observe-only helper owned by the Dispatcher controller. */
  scribe?: boolean;
  /** With `scribe`: what it watches, and until when. */
  scribeRun?: import('./scribe').ScribeRun;
  /**
   * Helpers (#2224): ISO time the agent was disposed. A disposed agent keeps
   * its row and session history but has no worktree and never spawns.
   */
  disposedAt?: string;
  /**
   * Helpers (#2229): the parent's record of how it took this helper's work
   * (hand_off). Information only; it never disposes the helper.
   */
  handoff?: HelperHandoff;
  /**
   * Helpers (#2227): the task start_helper gave this helper, kept from when
   * its worktree is ready until it has been delivered in a spawn. Set while
   * the helper never started (a restart, a failed spawn, its orchestrator
   * gone); the next wake_helper delivers it.
   */
  pendingTask?: string;
  /**
   * Helpers (#2227): the access level start_helper was asked for (unset for
   * "same"). Every later start resolves under it, so a wake
   * never raises the helper above what its start asked for.
   */
  requestedAccess?: import('./orchestration-policy').HelperRequestedAccess;
  /**
   * True when Clubhouse created `branch` for this agent, so deleting the agent
   * may delete the branch (#2226). False for a branch that already existed.
   * Unset on records from before #2226: those count as owned only when the
   * branch is `<folder>/standby`.
   */
  branchOwned?: boolean;
  /** The commit `branch` was created at. An owned branch is deleted only while it still points here. */
  branchStartSha?: string;
  /**
   * The commit SHA the agent's worktree started from at creation (#5883).
   * Used by dispose checks to distinguish older shared history on the starting
   * branch from commits the agent itself made (only when another surviving ref
   * still holds that history).
   */
  createdFromCommit?: string;
  /**
   * Present only while the agent is being created, or after its creation
   * failed (#2226). A ready agent has no `creation` field.
   */
  creation?: DurableAgentCreation;
  /**
   * Orchestration policy (#2228): only the fields set on this agent. Unset
   * fields come from the defaults. Written
   * only through services/orchestration-policy.ts, never updateDurableConfig.
   */
  orchestration?: import('./orchestration-policy').OrchestrationPolicyConfig;
  /**
   * Clubhouse-managed agents (#2819): what the agent is built from. Present
   * means Clubhouse writes its instructions, skills and MCP servers into its
   * folder at each session start. Written only through
   * services/managed-agents, never updateDurableConfig.
   */
  managed?: import('./managed-agents-types').ManagedAgentSetup;
  /**
   * The template this agent's helpers start from when start_helper names
   * none (#2895). Unset, or a template that no longer exists, means the app's
   * default helper template.
   */
  helperTemplateId?: string;
  /**
   * Unmanaged agents only (#2893): false turns off Clubhouse's hooks and MCP
   * bridge for a plain CLI. Unset means on.
   */
  clubhouseFeatures?: false;
  /**
   * When this agent first went from unmanaged to managed. Written in the same
   * save as its first setup, so a switch that was cut short can be told from a
   * saved one. Kept after Switch to plain.
   */
  switchedToManagedAt?: string;
}

/** How an orchestrator took a helper's work (#2229). */
export type HelperHandoffHow = 'pushed' | 'merged' | 'copied';

export const HELPER_HANDOFF_HOWS: readonly HelperHandoffHow[] = ['pushed', 'merged', 'copied'];

/** A helper's handoff record (#2229), set by its parent's hand_off tool. */
export interface HelperHandoff {
  how: HelperHandoffHow;
  /** The parent's note about what it took; may be empty. */
  note: string;
  /** ISO time of the handoff. */
  at: string;
  /** Full HEAD commit SHA of the helper worktree recorded at hand-off (#5883). */
  headSha?: string;
  /** Optional commit SHA where the work landed on the default branch (#5883). Never proof on its own. */
  landingCommit?: string;
}

/**
 * A dispose_helper call the user has to decide (#2229): the orchestrator's
 * control level is "ask-everything". Sent main → renderer, which lists it
 * under Needs you; selecting it opens the dispose confirmation (#2232).
 */
export interface HelperDisposeRequest {
  /** The project the helper's row is in. */
  projectPath: string;
  /** The orchestrator's project, when it is not the helper's (#2515). */
  orchestratorProjectPath?: string;
  orchestratorId: string;
  helperId: string;
  helperName: string;
  checks: HelperDisposeChecks;
  /** The orchestrator asked to force; refused under "ask-everything". */
  forceRequested: boolean;
}

/** What to do with an orchestrator's helpers when it is deleted (#2224). */
export type HelperDeleteChoice = 'dispose' | 'keep';

/** One unpushed commit causing a helper dispose refusal (#5883). */
export interface HelperDisposeCommit {
  /** Abbreviated commit SHA. */
  sha: string;
  /** First line of the commit message. */
  subject: string;
  /** Short branch or ref name where the commit was found (e.g. `helper/standby` or `HEAD`). */
  ref: string;
}

/** Git-proven landed-content summary when unpushed commits are already in the remote default branch (#5883). */
export interface HelperDisposeLandedProof {
  /** Number of unpushed commits whose final content is proven in `commit`. */
  commitCount: number;
  /** Full SHA of the commit on the remote default branch containing the final content. */
  commit: string;
  /** Abbreviated SHA of `commit` for display. */
  shortCommit: string;
  /** Short name of the remote default branch (e.g. `origin/main`). */
  remoteDefaultBranch: string;
}

/** A Git operation that was started and not finished. */
export type GitOperation = 'rebase' | 'merge' | 'cherry-pick' | 'revert' | 'bisect' | 'git am';

/**
 * What disposing a helper would lose (#2224). It blocks on dirty files,
 * unpushed commits, an unfinished Git operation or a check that couldn't run; `unmerged` is information
 * only, since disposing never deletes a remote branch.
 */
export interface HelperDisposeChecks {
  /** Uncommitted or untracked files in the worktree. */
  dirty: number;
  /**
   * Commits that deleting the branch would destroy: those on no remote, or,
   * when the repository has no remote, those on no other local branch,
   * excluding commits proven landed on the remote default branch and older
   * starting-branch history still held by another surviving ref (#5883).
   */
  unpushed: number;
  /** A Git operation left unfinished. Git can hold changes for it that no file or commit shows. */
  unfinished?: GitOperation;
  /** Commits not merged into the base branch; null when no base could be found. */
  unmerged: number | null;
  /** Short name of the base branch `unmerged` was compared against (e.g. `origin/main`, `main`). */
  unmergedBase?: string;
  /** Set when a check couldn't run, or the helper is still being created. Blocks disposal. */
  error?: string;
  /** With `error`: a person can still confirm moving the whole folder to the Trash. */
  canDeleteAll?: true;
  /**
   * Temporary worktrees in the agent's scratch folder that hold work (#5269).
   * Their counts are included in `dirty` and `unpushed`. Disposing never
   * removes them, forced or not.
   */
  scratch?: ScratchWorktreeAtRisk[];
  /**
   * Other Git worktrees of the project inside the agent's folder that hold work, by their path in it. `git status` in
   * the folder misses one in a place Git ignores. Their counts are included in `dirty` and `unpushed`, and they go
   * with the folder.
   */
  nested?: ScratchWorktreeAtRisk[];
  /**
   * Present when unpushed commits on the helper's refs were proven via
   * `git merge-tree --write-tree` to have their final content already in the
   * remote default branch (#5883).
   */
  landedProof?: HelperDisposeLandedProof;
  /**
   * Bounded sample (up to 10) of unpushed commits on the helper's own refs
   * causing `unpushed > 0` (#5883).
   */
  unpushedCommits?: HelperDisposeCommit[];
}

export interface ScratchWorktreeAtRisk {
  path: string;
  dirty: number;
  unpushed: number;
  unfinished?: GitOperation;
}

export interface HelperDisposeBlock {
  agentId: string;
  name: string;
  checks: HelperDisposeChecks;
}

/**
 * The result of disposing a helper from the UI (#2232). `changed` means the
 * checks after stopping it found more at risk than `seen`, the checks the
 * user confirmed; nothing was disposed and `checks` holds the new ones.
 */
export interface HelperDisposeResult {
  ok: boolean;
  message: string;
  checks?: HelperDisposeChecks;
  changed?: boolean;
  /** The helper was running and was stopped, whatever the outcome. */
  stopped?: boolean;
  /** The Trash would not take the folder. A permanent delete can be offered. */
  trashFailed?: true;
  /** What is left for the person to act on, to show after the dialog closes. */
  notice?: string;
}

/** What the user decided about an orchestrator's dispose request (#2232). */
export type HelperDisposeDecision = 'disposed' | 'declined';

/** start_helper's arguments, validated (#2227). */
export interface HelperStartArgs {
  /** Explicit bounded metadata; never inferred from task text. */
  taskProfile?: string;
  name: string;
  task: string;
  /** @deprecated Accepted and ignored (#2901): helpers start from a template. start_helper says so in `personaNote`. */
  persona?: string;
  cli?: string;
  model?: string;
  /** A reasoning effort level the helper's model takes (#2671). */
  effort?: string;
  /** How demanding the task is (#2671): model and effort come from the helper presets for the helper's CLI. */
  difficulty?: string;
  /** `same` or an access level; never more than the orchestrator runs with. */
  access?: string;
  branchFrom?: string;
  folder?: string;
  /**
   * Another registered project to start the helper in (#2515), by name or
   * path. A held request keeps the resolved path; unset for the
   * orchestrator's own project.
   */
  project?: string;
  /**
   * Clubhouse-managed helpers (#2899): the template to build the helper from.
   * Unset means the orchestrator's helper template, else the app's default
   * helper template (#2895).
   */
  template?: string;
  /** Agent part ids to add for this helper only (#2899). Nothing is saved to the template. */
  addParts?: string[];
  /** Agent part ids to leave out for this helper only (#2899). */
  removeParts?: string[];
  /** Makes the helper a Scribe. Only start_scribe sets it; start_helper has no such argument. */
  scribe?: import('./scribe').ScribeStart;
}

/**
 * A start_helper call waiting on the user (#2234): the orchestrator's control
 * level asks before starting. Main keeps it in memory until it is approved,
 * declined, expires or its orchestrator stops orchestrating; it is sent
 * main → renderer for Needs you and the orchestrator's Helpers card.
 */
export interface HelperStartRequest {
  requestId: string;
  projectPath: string;
  orchestratorId: string;
  orchestratorName: string;
  args: HelperStartArgs;
  /** Effective launch setting held with the reviewed managed template. */
  isolateMcps?: boolean;
  /** ISO times. */
  createdAt: string;
  expiresAt: string;
  /** A provider this start names looked unwell when it was asked. Decided again at approval, and it never blocks. */
  warning?: import('./helper-routing').HelperStartWarning;
}

/** The result of approving or declining a helper start request. */
export interface HelperStartDecisionResult {
  ok: boolean;
  message: string;
  /** A provider the start named looked unwell. It started anyway. */
  warning?: import('./helper-routing').HelperStartWarning;
  /** The new helper, when an approved start began creating it. */
  helperId?: string;
  /** A refused start's stable code, where it has one (no_valid_mapping, #2671). */
  code?: string;
}

/**
 * A helper and the project its row is in (#2514), from LIST_HELPERS: an
 * orchestrator's helpers can be in any registered project. `projectId` is the
 * project store's id for `projectPath`, when it has one.
 */
export interface HelperInProject {
  projectId?: string;
  projectPath: string;
  config: DurableAgentConfig;
}

/** Result of resolving an orchestrator's helpers before it is deleted (#2224). */
export interface HelperCascadeResult {
  ok: boolean;
  message: string;
  /** Helpers that would lose work if disposed. Nothing was changed when set. */
  blocked?: HelperDisposeBlock[];
  /** Helpers that were disposed or released. */
  helperIds?: string[];
  /** Only the ones disposed, each with its project: another project can have a live agent with the same id. Not sent over Annex. */
  disposedAgents?: Array<{ projectPath: string; agentId: string }>;
  /** Helpers whose disposal failed part way; the ones in `helperIds` were disposed. */
  failed?: Array<{ agentId: string; name: string; reason: string }>;
  /** Disposed helpers whose folder or Git record was left behind, by name, with what to do about it. */
  folderNotes?: string;
}

/** Persisted creation state of a durable agent (#2226). */
export interface DurableAgentCreation {
  /** This window's temporary row id. Removed with creation when ready; never part of an agent payload. */
  requestId?: string;
  /** 'creating' while the worktree is set up; 'failed' once it gave up (see `reason`). */
  state: 'creating' | 'failed';
  startedAt: string;
  /** The last stage reached. */
  stage?: DurableCreationStage;
  /** Why creation failed, as a sentence for the user. */
  reason?: string;
  /** True once this creation made the agent's folder itself, so cleanup after a quit may delete it. */
  folderOwned?: boolean;
  /** Identity captured when claiming the directory, used by failed-creation cleanup. */
  folderIdentity?: string;
  /** A failed cleanup kept a folder or branch for explicit review. */
  cleanupPending?: true;
  /** The Clubhouse process running the creation, so another instance leaves it alone. */
  owner?: { pid: number; instanceId: string };
  /** Refreshed while the creation runs; a creation whose owner stopped beating is treated as interrupted. */
  heartbeatAt?: string;
  /** Imported-agent creation preserves partial/user-modified state on failure and restart. */
  preserveOnInterruption?: true;
}

/**
 * Progress of an asynchronous durable-agent creation (#2226), in order:
 * config_created, worktree_added, config_injected, then ready. It ends early
 * with failed (plus a reason) or cancelled.
 */
export type DurableCreationStage = 'config_created' | 'worktree_added' | 'config_injected' | 'ready' | 'failed' | 'cancelled';

/** Event sent on IPC.AGENT.DURABLE_CREATION_EVENT for each creation stage (#2226). */
export interface DurableCreationEvent {
  projectPath: string;
  agentId: string;
  stage: DurableCreationStage;
  /** ISO time the stage was reached. */
  at: string;
  /** Milliseconds since the creation started. */
  elapsedMs: number;
  /** Only on 'failed'. */
  reason?: string;
  /** The agent's config at this stage; absent on 'cancelled' (the record is gone). */
  config?: DurableAgentConfig;
}

/** Where a durable agent's worktree goes and which branch it uses (#2226). All optional. */
export interface DurableWorktreeOptions {
  /** Folder under `.clubhouse/agents/`; defaults to the agent name. Validated as an agent folder name. */
  folderName?: string;
  /** Branch to check out in the worktree; defaults to `<folder>/standby`. Validated as a branch name. */
  branchName?: string;
  /** Ref the new branch starts from; defaults to HEAD. Validated as a branch name or commit id. */
  branchFrom?: string;
}

/** Everything the asynchronous create API takes (#2226). */
export interface StartDurableCreationParams extends DurableWorktreeOptions {
  /** Correlates a renderer's temporary row with the record while creation is pending. */
  creationRequestId?: string;
  name: string;
  color: string;
  model?: string;
  /** Only start_helper sets it (#2671); the renderer's creation request doesn't carry it. */
  effort?: string;
  /** Only start_helper sets it (#2671). */
  routing?: import('./helper-routing').HelperRouting;
  useWorktree?: boolean;
  orchestrator?: OrchestratorId;
  freeAgentMode?: boolean;
  /** Access (#2761); `freeAgentMode` is the legacy field derived from it. */
  access?: import('./agent-access').AccessLevel;
  /** Explicit independent sandbox policy saved on the durable record (#4758). */
  sandbox?: import('./execution-policy').AgentSandbox;
  /** Explicit independent approval policy saved on the durable record (#4758). */
  approvalPolicy?: import('./execution-policy').AgentApprovalPolicy;
  mcpIds?: string[];
  mcpConfigs?: Record<string, Record<string, string>>;
  /** Helpers (#2224): make the new agent a helper of this durable agent. */
  parentAgentId?: string;
  /**
   * Cross-project helpers (#2511): the project the parent lives in, when it
   * is not the project the agent is created in. Ignored without parentAgentId.
   */
  parentProjectPath?: string;
  /** Helpers (#2224): the parent may dispose the new agent when its work is done. */
  disposable?: boolean;
  /** Dispatcher controller helper (#4749): store record in `<baseDir>/dispatcher-helpers/` with scratch dir or target-repo worktree. */
  controllerHelper?: true;
  /** Target git repository path for a project-targeted controller helper (#4749). */
  targetProjectPath?: string;
  /** Observe-only Scribe helper (#4750, #4755): enforces `facts.scribe` minimal grant profile. */
  scribe?: true;
  /** With `scribe`: what it watches, and until when. */
  scribeRun?: import('./scribe').ScribeRun;
}

/** Maps an orchestrator ID to its wrapper subcommand */
export interface WrapperOrchestratorMapping {
  subcommand: string;
}

/** Configuration for a CLI launch wrapper. */
export interface LaunchWrapperConfig {
  /** Path or name of the wrapper binary */
  binary: string;
  /** Separator token between wrapper args and original CLI args (e.g. "--") */
  separator: string;
  /** Per-orchestrator subcommand mapping */
  orchestratorMap: Record<string, WrapperOrchestratorMapping>;
  /** Optional environment variables to set when launching through the wrapper */
  env?: Record<string, string>;
  /** Optional plugin command id that core invokes when the user clicks Refresh in the wrapper picker. */
  refreshCommandId?: string;
  /** Optional id of the plugin that contributed this preset. Used for pre-flight validation. */
  contributingPluginId?: string;
}

/** A configurable parameter for an MCP server, discovered via wrapper schema. */
export interface McpCatalogArg {
  /** CLI flag name, e.g. "--organization" */
  name: string;
  /** Human-readable description shown as placeholder/tooltip */
  description?: string;
  /** Whether this arg is required for the MCP to function */
  required: boolean;
}

/** An MCP server available through a launch wrapper */
export interface McpCatalogEntry {
  /** Short identifier used in --mcp flags (e.g. "ado", "kusto") */
  id: string;
  /** Human-readable display name */
  name: string;
  /** Brief description of the MCP's functionality */
  description: string;
  /** Configurable parameters discovered from schema (empty/absent = zero-config MCP) */
  args?: McpCatalogArg[];
}

/** Diff state for a catalog entry, computed at render time against the snapshot. */
export type McpCatalogEntryState = 'stable' | 'new' | 'changed' | 'removed';

/** A catalog entry annotated with its diff state. */
export interface McpCatalogEntryWithState extends McpCatalogEntry {
  state: McpCatalogEntryState;
}

/** Snapshot of the last user-acknowledged catalog. Persisted in project settings. */
export interface WrapperCatalogSnapshot {
  /** The catalog as it was at the time of last acknowledgement. */
  lastSeenCatalog: McpCatalogEntry[];
  /** ISO timestamp of last acknowledgement. */
  lastSeenAt: string;
}

export interface DurableConfigUpdates {
  isolateMcps?: boolean;
  /** Main-only; rejected without the guided beforeCommit callback. Null clears an older marker during a guided transition. */
  providerTransition?: ManagedProviderTransition | null;
  /** Operational provenance for a Dispatcher-driven provider move (#4765); null clears it. */
  providerMove?: ProviderMoveProvenance | null;
  /** Opt-in per-agent Auto provider routing policy (#4766); null clears it. Never overwrites saved provider/model/effort/legacy fields. */
  autoRouting?: import('./agent-auto-routing').DurableAgentAutoRouting | null;
  /** Operational record of the most recent Auto provider switch (#4766); null clears it. */
  lastAutoSwitch?: import('./agent-auto-routing').DurableAgentAutoSwitchRecord | null;
  /** Explicit Codex launch overrides; null returns this axis to its existing level default. */
  sandbox?: import('./execution-policy').AgentSandbox | null;
  approvalPolicy?: import('./execution-policy').AgentApprovalPolicy | null;
  quickAgentDefaults?: QuickAgentDefaults;
  orchestrator?: OrchestratorId;
  model?: string;
  /** A provider's choice for this model; null clears it. Refused when the model doesn't offer it. */
  contextWindow?: string | null;
  freeAgentMode?: boolean;
  /** Access (#2761). Also sets the legacy `freeAgentMode`. A `freeAgentMode` alone maps to the nearest level. */
  access?: import('./agent-access').AccessLevel;
  lastSessionId?: string | null;
  lastSleep?: AgentSleepInfo | null;
  mcpIds?: string[] | null;
  mcpConfigs?: Record<string, Record<string, string>> | null;
  /** Per-agent Chat / CLI override; null clears it (provider default). */
  runtimeMode?: import('./chat').AgentRuntimeMode | null;
  /** Per-agent auto-sleep; 'inherit' or null clears it (app default). */
  idleSleep?: import('./idle-sleep').AgentIdleSleep | null;
  /** Reasoning effort for the model it runs; null clears it (the CLI's default). Applied after a model or CLI change. */
  effort?: string | null;
  /** The template its helpers start from; null clears it (the app's default helper template). */
  helperTemplateId?: string | null;
  mission?: string;
  buildCommand?: string;
  testCommand?: string;
  lintCommand?: string;
  sourceControlProvider?: SourceControlProvider | null;
}

/** Provenance of a config item — who added it */
export type ConfigProvenance =
  | { source: 'user' }
  | { source: 'built-in' }
  | { source: 'plugin'; pluginId: string };

/** A config item with provenance for the management UI */
export interface ProvenancedConfigItem {
  /** Unique key for this item */
  id: string;
  /** Human label */
  label: string;
  /** The raw value */
  value: string;
  /** Who added it */
  provenance: ConfigProvenance;
}

/** Structured breakdown of all project agent default configs with provenance */
export interface ProjectConfigBreakdown {
  /** User-authored instruction text (without plugin blocks) */
  userInstructions: string;
  /** Plugin instruction blocks with attribution */
  pluginInstructionBlocks: ProvenancedConfigItem[];
  /** Permission allow rules with attribution */
  allowRules: ProvenancedConfigItem[];
  /** Permission deny rules with attribution */
  denyRules: ProvenancedConfigItem[];
  /** Skills with attribution */
  skills: ProvenancedConfigItem[];
  /** Agent templates with attribution */
  agentTemplates: ProvenancedConfigItem[];
  /** MCP servers with attribution */
  mcpServers: ProvenancedConfigItem[];
  /** IDs of plugins that have orphaned injections (plugin no longer installed) */
  orphanedPluginIds: string[];
}

/** Optional narrower boundary for a desktop file view; main retains its host/path checks. */
export interface FileAccessOptions {
  withinRoot?: string;
}

export interface FileTreeOptions extends FileAccessOptions {
  includeHidden?: boolean;
  depth?: number;
}

export interface FileNode {
  name: string;
  path: string;
  isDirectory: boolean;
  children?: FileNode[];
  /** In ADO mode, path to the sibling .md index page for this folder */
  indexPath?: string;
}

export type ExplorerTab = string;

// ── Custom protocol (clubhouse://) ─────────────────────────────────────

/**
 * A fully-resolved protocol activation dispatched from the main process to the
 * renderer. `open-file` is resolved to its owning project in main (where the
 * project list and path logic live); `open-file-not-found` reports a file that
 * no open project contains (the desktop previews it read-only); `open-folder`
 * asks the renderer to add a project. File actions may carry a 1-based line
 * (and column) to go to.
 */
export type ResolvedProtocolAction =
  | { kind: 'open-file'; projectId: string; relativePath: string; line?: number; column?: number }
  | { kind: 'open-file-not-found'; filePath: string; line?: number; column?: number }
  | { kind: 'open-folder'; folderPath: string };

/** What a plugin has injected into a specific project. */
export interface ProjectPluginInjections {
  /** Source skill names (without the `plugin-{id}-` prefix) */
  skills: string[];
  /** Source agent template names (without the `plugin-{id}-` prefix) */
  agentTemplates: string[];
  /** Whether the plugin has an instruction block in project agent defaults */
  hasInstructions: boolean;
  /** Number of allow-permission rules from this plugin */
  permissionAllowCount: number;
  /** Number of deny-permission rules from this plugin */
  permissionDenyCount: number;
  /** MCP server names added by this plugin (without `plugin-{id}-` prefix) */
  mcpServerNames: string[];
}

// ── File search types ─────────────────────────────────────────────────

export interface FileSearchOptions {
  caseSensitive?: boolean;
  wholeWord?: boolean;
  regex?: boolean;
  includeGlobs?: string[];
  excludeGlobs?: string[];
  maxResults?: number;
  contextLines?: number;
}

export interface FileSearchMatch {
  line: number;
  column: number;
  length: number;
  lineContent: string;
}

export interface FileSearchFileResult {
  filePath: string;
  matches: FileSearchMatch[];
}

export interface FileSearchResult {
  results: FileSearchFileResult[];
  totalMatches: number;
  truncated: boolean;
}


export interface ClipboardSettings {
  clipboardCompat: boolean;
}

export interface BadgeSettings {
  enabled: boolean;
  pluginBadges: boolean;
  projectRailBadges: boolean;
}

export interface NotificationSettings {
  enabled: boolean;
  permissionNeeded: boolean;
  agentIdle: boolean;
  agentStopped: boolean;
  agentError: boolean;
  /** Notify when an agent deliberately requests your attention via the notify_user tool. */
  agentRequestedAttention: boolean;
  playSound: boolean;
}

// ── Notification sounds ───────────────────────────────────────────────

export const SOUND_EVENT_LABELS = {
  'agent-done': 'Agent Finished',
  'error': 'Error',
  'permission': 'Permission Request',
  'permission-granted': 'Permission Granted',
  'permission-denied': 'Permission Denied',
  'agent-wake': 'Agent Wake',
  'agent-sleep': 'Agent Sleep',
  'agent-focus': 'Agent Focus',
  'notification': 'General Notification',
};

export type SoundEvent = keyof typeof SOUND_EVENT_LABELS;

export const ALL_SOUND_EVENTS = Object.keys(SOUND_EVENT_LABELS) as readonly SoundEvent[];

export interface SoundEventSettings {
  enabled: boolean;
  volume: number; // 0-100
}

/** Per-slot pack assignment: which pack provides the sound for a given event */
export interface SlotAssignment {
  packId: string; // which pack provides the sound for this slot
}

export interface SoundSettings {
  /** @deprecated Use slotAssignments instead. Kept for migration. */
  activePack?: string | null;
  /** Per-slot pack assignments. Missing key = no custom sound (OS default). */
  slotAssignments: Partial<Record<SoundEvent, SlotAssignment>>;
  eventSettings: Record<SoundEvent, SoundEventSettings>;
  projectOverrides?: Record<string, {
    /** @deprecated Use slotAssignments instead. */
    activePack?: string | null;
    slotAssignments?: Partial<Record<SoundEvent, SlotAssignment>>;
  }>;
}

export type SettingsSubPage = 'project' | 'notifications' | 'logging' | 'display' | 'editor' | 'artifact-storage' | 'orchestrators' | 'plugins' | 'plugin-detail' | 'about' | 'updates' | 'whats-new' | 'keyboard-shortcuts' | 'annex' | 'annex-control' | 'repository-imports' | 'experimental' | 'feedback' | 'helpers' | 'smart-selection' | 'usage' | 'dispatcher' | 'actions' | 'group-projects'
  // Clubhouse-managed agents (#2819).
  | 'managed-blocks' | 'managed-skills' | 'managed-mcp' | 'managed-templates' | 'managed-orchestration' | 'managed-switch';

// --- Chat idle settings ---

/** How long a chat agent may sit idle before it's put to sleep (#2104). 0 means never. */
export interface ChatIdleSettings {
  idleTimeoutMinutes: number;
}

// --- MCP settings ---

/** An agent's connection to the Clubhouse MCP: when it finished the handshake and how many tools it was last given. */
export interface AgentMcpConnection {
  connectedAt: number;
  toolCount: number | null;
}

/** A link the Dispatcher made, as the Connections card shows it (#2661). */
export interface DispatcherLink {
  agentId: string;
  targetId: string;
  agentName: string;
  targetName: string;
  /** `active` is bound now. `suspended` is saved but not bound; `reason` says why. */
  status: 'active' | 'suspended';
  reason?: 'dispatcher_off' | 'store_unwritable' | 'not_connected_to_dispatcher';
}

// --- Editor settings ---

export interface EditorSettings {
  /** The command used to open files in the external editor (e.g. 'code', 'cursor', 'zed') */
  editorCommand: string;
  /** Display name for the editor (e.g. 'VS Code', 'Cursor', 'Zed') */
  editorName: string;
}

// --- Experimental settings ---

export interface ExperimentalSettings {
  /** Record of feature flags: key is the feature id, value is enabled/disabled */
  [key: string]: boolean;
}

/**
 * Set in experimental settings by the main-process migration when the removed
 * `structuredMode` flag was on. It drove a one-time notice that has since been
 * removed (#4730); a saved marker is kept.
 */
export const STRUCTURED_MODE_REMOVED_NOTICE_KEY = 'structuredModeRemovedNotice';

/**
 * Set by the same migration when the removed `copilotLegacyAcp` opt-in was on
 * (#2868). Kept the same way.
 */
export const COPILOT_ACP_REMOVED_NOTICE_KEY = 'copilotLegacyAcpRemovedNotice';

/** The Dispatcher debug view's switch (#3188); renderer/features/dispatcher/dispatcherDebug.ts reads it. */
export const DISPATCHER_DEBUG_FLAG = 'dispatcherDebug';

/**
 * Experimental features that count only in preview-eligible builds, where the
 * Experimental settings page is shown. Elsewhere they read as off and stay saved,
 * so a stable build never runs a feature it offers no way to turn off.
 * Graduated flags (`chat`, `richChatContent`, `themeGradients`, and for v1.0 voice and calls
 * from paired devices) aren't here: every build honours them as saved. The old
 * `voiceAzureLive` and `antigravityProvider` switches aren't either: v1.0 ignores them.
 */
export const PREVIEW_ONLY_EXPERIMENTAL_FLAGS: readonly string[] = [
  'goobers', // The removed Goobers view (#4720). Read by nothing; older apps and the phone still list its row.
  DISPATCHER_DEBUG_FLAG,
  'copilotSdk', // Legacy preference retained for downgrade compatibility only.
  'voiceGroupCalls', // Removed group voice calls (#5189). Read by nothing; older apps and the phone still list its row.
];

// --- Security settings ---

export interface SecuritySettings {
  /**
   * Retired (#3869): nothing reads it. Kept so saved values stay on disk.
   * The Browser plugin's "Allow file:// URLs" setting controls file:// in webviews.
   */
  allowLocalFileWebviews: boolean;
}

// --- Annex (LAN monitoring) types ---

export interface AnnexSettings {
  /** Allow endpoint details in explicitly requested peer status reports. Off by default. */
  statusDebug?: boolean;
  /** @deprecated Use enableServer/enableClient instead. Kept for backward compat migration. */
  enabled?: boolean;
  /** Allow remote control of this machine (run annex server + mDNS advertisement) */
  enableServer: boolean;
  /** Connect to and control satellites (run annex client + Bonjour discovery) */
  enableClient: boolean;
  /** Listen only on loopback and disable local discovery. Off when absent. */
  loopbackOnly?: boolean;
  deviceName: string;
  /** Display alias for this instance (defaults to os.hostname()) */
  alias: string;
  /** Icon identifier for this instance (defaults to 'computer') */
  icon: string;
  /** Color identifier from AGENT_COLORS palette (defaults to 'indigo') */
  color: string;
  /** Whether to auto-reconnect to satellites after disconnection */
  autoReconnect: boolean;
  /**
   * A name or address other devices can also reach this machine by, such as its
   * tailnet name (#3058). Added to the pairing link and the phone's routes.
   */
  reachableAs?: string;
  /**
   * Annex Network for this machine (#3061). On (the default when unset), a new
   * pairing with another desktop that has it on joins the network. Off, pairings
   * are one-to-one as before.
   */
  networkEnabled?: boolean;
  /** Accept offers from other Annex Network computers. On when absent. */
  acceptHandoffs?: boolean;
  /**
   * Explicit opt-in per-peer/per-provider shared subscription pools for Annex
   * local quota forecasting (#5935). Maps lowercase Annex machine fingerprint to
   * provider IDs sharing a subscription login. Default off/empty; distinct
   * accounts are never auto-merged.
   */
  sharedQuotaPools?: Record<string, string[]>;
}

export interface AnnexPeerStoreProblem {
  code: 'unreadable' | 'read-failed' | 'write-failed' | 'backup-failed';
  message: string;
  action: string;
}

export interface AnnexStatus {
  /** Local-only recovery notice; no paths, credentials or raw filesystem errors. */
  peerStoreProblem?: AnnexPeerStoreProblem;
  /** SHA-256 of the active TLS leaf certificate DER, for mobile pin verification. */
  tlsCertificateFingerprint?: string;
  advertising: boolean;
  port: number;
  pin: string;
  connectedCount: number;
  /** SHA-256 fingerprint of this instance's public key (colon-separated hex) */
  fingerprint: string;
  /** Display alias for this instance */
  alias: string;
  /** Icon identifier */
  icon: string;
  /** Color identifier */
  color: string;
  /** `clubhousego://pair` link for the settings QR code; set while the TLS server is up. */
  pairingUrl?: string;
  /** The hosts in pairingUrl, best first, for manual pairing. */
  pairingHosts?: string[];
  /** Pairing is paused after too many wrong PINs, until allowed again in Settings. */
  pairingPaused?: boolean;
  /**
   * Ports Annex couldn't listen on at its last start because something else had them,
   * such as a forward, and where it listens instead (#3608). Desktop Settings only.
   */
  listenerPortsMoved?: { main?: { preferred: number; bound: number }; pairing?: { preferred: number; bound: number } };
}

// ── Annex peer types ──────────────────────────────────────────────────

/**
 * Role of a peer relative to this machine. `member`: both are in the same Annex
 * Network (#3061), so each controls the other.
 */
export type AnnexPeerRole = 'controller' | 'satellite' | 'member';

export interface AnnexPeer {
  /** Informational projection/session record only. Persisted separately from pairing trust, never authority. */
  client?: AnnexClientInfo;
  /**
   * SHA-256 of the peer's TLS certificate, pinned during HTTPS PIN pairing.
   * Every connection, either way, must present exactly this certificate. An
   * entry without one is from an older version and needs pairing again.
   */
  tlsCertificateFingerprint?: string;
  /** The satellite's certificate (PEM), stored on our record of a satellite so outbound connections can pin it. */
  tlsCertificatePem?: string;
  /** SHA-256 fingerprint of the peer's public key */
  fingerprint: string;
  /** Base64-encoded Ed25519 public key (DER/SPKI) */
  publicKey: string;
  /** Display alias */
  alias: string;
  /** Icon identifier */
  icon: string;
  /** Color identifier */
  color: string;
  /** ISO timestamp of when the pairing was established */
  pairedAt: string;
  /** ISO timestamp of last successful connection */
  lastSeen: string;
  /**
   * The role of this peer relative to us:
   * - 'controller': This peer controls us (we are their satellite)
   * - 'satellite': This peer is our satellite (we control them)
   * Entries without a role are from an older version and need pairing again.
   */
  role?: AnnexPeerRole;
  /** For a satellite: addresses it was reached at or listed in its pairing link, most recently reached first (#3058). */
  knownHosts?: string[];
  /** TLS ports per known host, keyed by lowercase host. Older records fall back to mainPort. */
  hostPorts?: Record<string, number>;
  /** Legacy default TLS port, kept for hosts without a per-address port and older builds. */
  mainPort?: number;
  /** Endpoints learned from membership announcements, kept separate from this machine's private forwards. */
  announcedReach?: { hosts: string[]; port?: number };
  /** For a satellite: a host name or address the person typed, such as a tailnet name. */
  typedHost?: string;
  /**
   * Certificate SHA-256 the typed host was checked against when it was saved (#3608).
   * Absent for one saved by an older build, before saving checked it.
   */
  typedHostCert?: string;
  /**
   * Lowercase hosts this machine saved for itself (#3608): a typed address, or the
   * address used to pair without a link or with an address override. Never sent to
   * other members, even after the typed address is cleared. Local only.
   */
  privateHosts?: string[];
  /**
   * Endpoints the device itself gave (#3608), lowercase host to the port it gave with it:
   * its pairing link, or its announcement on discovery. Provenance is the host and port
   * together: such an endpoint is shared at that port even if the host is also in
   * `privateHosts`, and a private port on the same host never stands in for it.
   * Loopback hosts are never recorded here. Local only.
   */
  sharedEndpoints?: Record<string, number>;
  /**
   * Routes from before pairing again with a different certificate (#3608), kept but
   * not used: they reached the old certificate, so each needs checking again before
   * it's trusted. Local only, never removed by pairing.
   */
  heldRoutes?: AnnexHeldRoutes;
  /** For a network member: a computer or a phone, as it said when it joined. */
  kind?: 'desktop' | 'phone';
  /** For a network member: the fingerprint of the member that added it (this machine's own when paired here). */
  addedBy?: string;
  /**
   * For a network member: the pairing that put it in the network (#3107), with
   * `pairedAt` as that pairing's join time. Unknown until learned for a desktop
   * this machine paired with, whose own pairing was made elsewhere.
   */
  pairingId?: string;
  /** Introduced desktop: membership channel only until it confirms our current identity and pairing. Local only. */
  networkPending?: boolean;
}

/** Routes held back after pairing again with a different certificate (#3608). */
export interface AnnexHeldRoutes {
  /** The certificate they were saved for. */
  certFingerprint?: string;
  heldAt: string;
  typedHost?: string;
  knownHosts?: string[];
  hostPorts?: Record<string, number>;
}

/** A peer as Settings lists it. */
export interface AnnexPeerListing extends AnnexPeer {
  /** Older pairing (or one we can't verify): refused until it's paired again. */
  needsPairing: boolean;
}

/**
 * Where a paired device stands, as Settings shows it.
 * - `connected`: a live connection either way.
 * - `connecting`: this machine is connecting to it, or looking for it on the network.
 * - `offline`: paired, with no connection now.
 * - `needs-pairing`: refused until it's paired again.
 * - `removing`: removed here, and some members haven't heard yet or still list it (#3061).
 */
export type AnnexDeviceState = 'connected' | 'connecting' | 'offline' | 'needs-pairing' | 'removing';

/**
 * One paired device (#3057): the single list Settings is built from, whichever
 * way the pairing goes. Keyed by identity fingerprint.
 */
export interface AnnexDevice {
  fingerprint: string;
  alias: string;
  icon: string;
  color: string;
  /**
   * How it's paired with this machine: it controls this machine (`controller`),
   * or this machine controls it (`satellite`). Null for a pairing from before
   * roles, which needs pairing again.
   */
  role: AnnexPeerRole | null;
  /** For a network member: a computer or a phone. */
  kind?: 'desktop' | 'phone';
  state: AnnexDeviceState;
  /** ISO time it was paired; empty when unknown. */
  pairedAt: string;
  /** ISO time of its last connection; empty when unknown. */
  lastSeen: string;
  /** Paired for this session only (a phone's session pairing): forgotten when Annex stops. */
  sessionOnly?: boolean;
  /** For a device this machine connects to: the address in use or tried last, as `host:port`. */
  address?: string;
  /** For a device this machine connects to: the host name or address the person typed, if any. */
  typedHost?: string;
  /** Why it isn't connected, and what to do, when that's known. */
  problem: AnnexProblem | null;
  /** For a computer: each direction on its own (#3608). Desktop Settings only; not sent to phones. */
  reach?: AnnexDeviceReach;
  /** A typed address held back after pairing again with a different certificate (#3608). */
  heldTypedHost?: string;
  /**
   * For a network member: where its join, or its removal, is confirmed (#3061).
   * Names of members whose view shows it, of those it hasn't reached yet, and, for a
   * removal, of those that still list the device. Absent once every member has it.
   */
  confirmation?: { kind: 'join' | 'removal'; confirmedBy: string[]; waitingOn: string[]; stillOn?: string[] };
}

/**
 * One direction between this machine and a computer (#3608), from authenticated
 * observations only: a pinned outbound connection, or an inbound socket that
 * authenticated with the pinned certificate. Membership alone says nothing.
 * - `up`: such a connection is open now.
 * - `down`: none, for longer than the settle window, or attempts are failing.
 * - `unknown`: not observed either way yet.
 * - `off`: this machine isn't connecting out, or isn't listening.
 * - `not-used`: this pairing doesn't use this direction (a one-way pairing).
 */
export type AnnexDirectionState = 'up' | 'down' | 'unknown' | 'off' | 'not-used';

export interface AnnexDirection {
  state: AnnexDirectionState;
  /** Desktop Settings observation only, not a phone or network wire field. */
  via?: 'direct' | 'reverse';
  /** ISO time it was last observed up in this session, if it was. */
  lastUp?: string;
}

export interface AnnexDeviceReach {
  /** Local desktop request observation, not phone/control/network wire data or request authority. */
  acceptedControl?: boolean;
  acceptedControlRevision?: number;
  /** This machine reaching it. */
  outbound: AnnexDirection;
  /** It reaching this machine. */
  inbound: AnnexDirection;
  /** Set when exactly one direction works: what that means, and the next safe step. */
  notice?: { message: string; action: string };
}

/** A device this machine has heard from on the Annex Network channel (#3060). */
export interface AnnexNetworkMemberListing {
  fingerprint: string;
  name: string;
  kind: 'desktop' | 'phone';
  /** Its channel to or from this machine is open now. */
  connected: boolean;
  /** How many members it says the network has, itself included. */
  memberCount: number;
  /** ISO time of its last message. */
  lastHeard: string;
}

// ── Annex client (controller) types ───────────────────────────────────

export const ANNEX_PROTOCOL_VERSION = 2;

export type SatelliteConnectionState = 'disconnected' | 'discovering' | 'connecting' | 'connected';

export interface SatelliteConnection {
  id: string;
  alias: string;
  icon: string;
  color: string;
  fingerprint: string;
  state: SatelliteConnectionState;
  host: string;
  mainPort: number;
  pairingPort: number;
  snapshot: SatelliteSnapshot | null;
  /** Main-only positive receipt for a snapshot from the current pinned socket; absent for retained/unattested snapshots. */
  snapshotReceipt?: string;
  /** Existing main-process connection epoch; no role data is retained here. */
  connectionGeneration?: number;
  /** Epoch ms when `snapshot` was last received from the host (#3961); absent when unknown. */
  snapshotAt?: number;
  lastError: string | null;
  /** It tells this computer when its group project boards and rosters change (#5470). Absent: poll it. */
  groupChangeEvents?: boolean;
  /** It tells this computer when its repository imports change (#5470). Absent: poll them. */
  importChangeEvents?: boolean;
  /** The classified reason behind `lastError`, with what to do about it. */
  problem?: AnnexProblem;
  /** This connection's satellite can't build a snapshot yet, and is retrying. */
  snapshotUnavailable?: boolean;
  /** The pairing can't be used (older version, removed on the other side, or expired certificate). Pair again to connect. */
  needsPairing?: boolean;
}

/** Summary of an installed plugin sent in the satellite snapshot. */
export interface SnapshotPluginSummary {
  id: string;
  name: string;
  version: string;
  scope: 'project' | 'app' | 'dual';
  contributes?: unknown;
  annexEnabled: boolean;
}

export interface SatelliteSnapshot {
  /** Existing phone helper requests are also actionable from controller desktops. */
  helperRequests?: import('./mobile-control').MobileHelperRequest[];
  /** This frame samples agent run state synchronously at assembly/send. Not connection or grant authority. */
  agentRunStateVersion?: 1;
  /** Sections omitted to fit the transport frame; copied retained fields are not fresh evidence. */
  snapshotTruncated?: { version?: number; reason?: string; omitted?: string[]; bytes?: number };
  /** The machine this snapshot is from (#3063): its agents' addresses are `<agentId>@<fingerprint>`. */
  machine?: { fingerprint: string; name: string };
  projects: Project[];
  agents: Record<string, Agent[]>;
  quickAgents: Record<string, unknown[]>;
  theme: unknown;
  orchestrators: unknown;
  pendingPermissions: unknown[];
  lastSeq: number;
  plugins?: SnapshotPluginSummary[];
  agentsMeta?: unknown;
  protocolVersion?: number;
  /** Project icon data URLs keyed by project ID. */
  projectIcons?: Record<string, string>;
  /** Agent icon data URLs keyed by agent ID. */
  agentIcons?: Record<string, string>;
  /** Per-project canvas state keyed by satellite project ID. */
  canvasState?: Record<string, { canvases: unknown[]; activeCanvasId: string }>;
  /** App-level (global) canvas state from the satellite. */
  appCanvasState?: { canvases: unknown[]; activeCanvasId: string } | null;
  /** Whether the satellite session is currently paused. */
  sessionPaused?: boolean;
  /** Group projects from the satellite. */
  groupProjects?: unknown[];
  groupProjectActions?: import('./actions/view').RemoteGroupAction[];
  /** Bulletin digests per group project ID. */
  bulletinDigests?: Record<string, unknown[]>;
  /** Group project members per group project ID. */
  groupProjectMembers?: Record<string, Array<{ agentId: string; agentName: string; status: string }>>;
  /** The satellite's OS and PTY backend (#2352). Absent from older satellites. */
  ptyHost?: import('./annex-pty').AnnexPtyHost;
  /** That machine's Dispatcher chat agent while it's on (#3043); a lead's pane follows it (#3352). */
  dispatcher?: { enabled?: boolean; projectId?: string; agent?: Agent | null; voiceCallActive?: boolean } | null;
  /** Read-only Dispatcher presence already carried by the host snapshot. */
  dispatcherPresence?: import('./dispatcher-presence').DispatcherPresenceSnapshot;
  /** Clubhouse permission requests waiting on a person there (#3205); a lead's chat lists a follower's (#3354). */
  grantRequests?: import('./mobile-control').MobileGrantRequest[];
  /** Active agent-issued artifact presentations, at most one per presenting agent. */
  artifactPresentations?: import('./agent-artifact-types').AgentArtifactPresentation[];
  /** Minimal host-only notices, sent only to authenticated desktop network members. Never sent to phones. */
  pendingGrantRequests?: import('./grant-requests').DesktopPendingGrantRequest[];
}

// --- Auto-update types ---

export type UpdateState = 'idle' | 'checking' | 'downloading' | 'ready' | 'error';

export interface UpdateArtifact {
  url: string;
  sha256: string;
  size?: number;
  /**
   * The oldest OS version this artifact runs on, compared part by part with
   * `process.getSystemVersion()`: macOS `13.0`; Windows `10.0.<build>`, since
   * Windows 11 still reports 10.0. A client below it skips the update (#2924).
   * Absent means no limit.
   */
  minSystemVersion?: string;
}

export interface UpdateManifest {
  version: string;
  releaseDate: string;
  releaseNotes?: string;
  releaseMessage?: string;
  mandatory?: boolean;
  artifacts: Record<string, UpdateArtifact>;
}

export interface UpdateStatus {
  /** This launch suppresses automatic checks independently of the saved preference. */
  autoUpdatesDisabledForLaunch?: boolean;
  /** Fixed-message category for remote diagnostics; error retains the local detail. */
  errorCategory?: import('./app-update').AppUpdateFailureCategory;
  state: UpdateState;
  availableVersion: string | null;
  releaseNotes: string | null;
  releaseMessage: string | null;
  downloadProgress: number;  // 0-100
  error: string | null;
  downloadPath: string | null;
  artifactUrl: string | null;
  /** True when a previous apply attempt for this version was detected on startup */
  applyAttempted: boolean;
}

export interface UpdateSettings {
  autoUpdate: boolean;
  previewChannel: boolean;
  lastCheck: string | null;
  /** Why the last finished check failed, or null when it succeeded. */
  lastCheckError: string | null;
  dismissedVersion: string | null;
  lastSeenVersion: string | null;
}

export interface MarketplaceSettings {
  showBetaPlugins: boolean;
}

export interface PendingReleaseNotes {
  version: string;
  releaseNotes: string;
}

export interface VersionHistoryEntry {
  version: string;
  releaseDate: string;
  releaseMessage: string;
  releaseNotes: string;
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'fatal';

export const LOG_LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
  fatal: 4,
};

export type LogRetention = 'low' | 'medium' | 'high' | 'unlimited';

export interface LogRetentionConfig {
  retentionDays: number;
  maxTotalBytes: number;
}

export const LOG_RETENTION_TIERS: Record<LogRetention, LogRetentionConfig> = {
  low:       { retentionDays: 3,  maxTotalBytes: 50  * 1024 * 1024 },
  medium:    { retentionDays: 7,  maxTotalBytes: 200 * 1024 * 1024 },
  high:      { retentionDays: 30, maxTotalBytes: 500 * 1024 * 1024 },
  unlimited: { retentionDays: 0,  maxTotalBytes: 0 },
};

export interface LoggingSettings {
  enabled: boolean;
  namespaces: Record<string, boolean>;
  retention: LogRetention;
  minLogLevel: LogLevel;
  /**
   * Record telemetry signals (spans, events, exceptions, metric aggregates)
   * to local `telemetry-*.jsonl` files while `enabled` is on. Never exported.
   * Missing in files from before #2278; treated as on.
   */
  telemetryRecording?: boolean;
  /**
   * Detail level of local telemetry recording, which is also the most any
   * export destination can send (spec §6.12). Detailed adds per-IPC and agent
   * tool-call spans. Missing means Standard.
   */
  telemetryLevel?: LocalTelemetryLevel;
  /** Set once the one-time level migration from export settings has run (#2289). */
  telemetryLevelMigrated?: boolean;
  /**
   * The user dismissed the one-time note that debug diagnostic lines share
   * the hourly diag budget (#2299). Shown while the minimum level is debug.
   */
  diagBudgetNoteDismissed?: boolean;
}

export type LocalTelemetryLevel = 'standard' | 'detailed';

/** Built-in theme IDs; telemetry reports any other theme as `other`. Plugin themes use arbitrary string IDs prefixed with `plugin:`. */
export const BUILTIN_THEME_IDS = [
  'catppuccin-mocha', 'catppuccin-latte', 'solarized-dark', 'terminal', 'nord', 'dracula', 'tokyo-night', 'gruvbox-dark', 'cyberpunk',
  // Designed around their gradients (#2916), in src/renderer/themes/gradient-themes.ts.
  'aurora', 'canyon', 'nightbloom', 'orchid-dusk', 'mulberry', 'moonrise', 'seaglass', 'daybreak', 'peony', 'sweet-pea', 'mist', 'bluebell',
  // The seven Workshop packs (#2753), in src/renderer/themes/packs.
  'maple', 'harvest', 'pumpkin-spice', 'amber-forest', 'twilight-ember', 'frost',
  'evergreen', 'northern-lights', 'snowfall', 'polar-night', 'cherry-blossom', 'spring-meadow',
  'wisteria', 'daffodil', 'moonlit-garden', 'sunset-beach', 'ocean-breeze', 'tropical',
  'golden-hour', 'midnight-swim', 'coral-reef', 'tide-pool', 'pacific', 'deep-sea',
  'abyssal', 'redmond', 'mountain-view', 'cupertino', 'ai-lab', 'seattle',
  'neon-cyberpunk', 'synthwave', 'neon-tokyo', 'electric', 'vaporwave',
] as const;

export type BuiltinThemeId = (typeof BUILTIN_THEME_IDS)[number];

/** Theme IDs — builtin themes plus any plugin-contributed themes. */
export type ThemeId = BuiltinThemeId | (string & {});

export interface ThemeColors {
  base: string;
  mantle: string;
  crust: string;
  text: string;
  subtext0: string;
  subtext1: string;
  surface0: string;
  surface1: string;
  surface2: string;
  accent: string;
  link: string;
  /** Semantic notification colors — WCAG AA compliant against base */
  warning: string;
  error: string;
  info: string;
  success: string;
  accent2: string;
  overlay: string;
  overlay0: string;
  overlay1: string;
  /** Chat headings, bold text and list markers. Required in built-ins, derived from the palette for older themes. */
  emphasis?: string;
  /** Mascot brand tints (#2019). Unset falls back to the defaults in index.css. */
  brandClaude?: string;
  brandClaudeInk?: string;
  brandCopilot?: string;
  /** Unset means the theme's text color. */
  brandCodex?: string;
}

export interface HljsColors {
  keyword: string;
  string: string;
  number: string;
  comment: string;
  function: string;
  type: string;
  variable: string;
  regexp: string;
  tag: string;
  attribute: string;
  symbol: string;
  meta: string;
  addition: string;
  deletion: string;
  property: string;
  punctuation: string;
}

export interface TerminalColors {
  background: string;
  foreground: string;
  cursor: string;
  cursorAccent: string;
  selectionBackground: string;
  selectionForeground: string;
  black: string;
  red: string;
  green: string;
  yellow: string;
  blue: string;
  magenta: string;
  cyan: string;
  white: string;
  brightBlack: string;
  brightRed: string;
  brightGreen: string;
  brightYellow: string;
  brightBlue: string;
  brightMagenta: string;
  brightCyan: string;
  brightWhite: string;
}

export interface ThemeFonts {
  /** UI font family (applied to body and all UI elements). */
  ui?: string;
  /** Monospace font family (applied to code, pre, kbd, terminal). */
  mono?: string;
}

export interface ThemeGradients {
  /** CSS gradient applied to the page background. */
  background?: string;
  /** CSS gradient for elevated surface elements. */
  surface?: string;
  /** CSS gradient for accent/highlight elements. */
  accent?: string;
}

export interface ThemeDefinition {
  id: ThemeId;
  name: string;
  type: 'dark' | 'light';
  colors: ThemeColors;
  hljs: HljsColors;
  terminal: TerminalColors;
  fontOverride?: string;
  /** Custom font families (experimental). */
  fonts?: ThemeFonts;
  /** CSS gradients (experimental). */
  gradients?: ThemeGradients;
  /** The collection a built-in theme came in, such as `Winter` (#2753). Unset for the original built-ins. */
  collection?: string;
}

/** Built-ins choose their own chat colour. Plugin manifests may predate this role. */
export interface BuiltinTheme extends ThemeDefinition {
  colors: ThemeColors & { emphasis: string };
}

export interface GitStatusFile {
  path: string;
  origPath?: string;  // For renames/copies: the original path
  status: string;
  staged: boolean;
  /** Set when Git is configured to hide local edits to this tracked file. */
  hiddenByGit?: 'skip-worktree' | 'assume-unchanged';
}

export interface GitLogEntry {
  hash: string;
  shortHash: string;
  subject: string;
  author: string;
  date: string;
}

export interface GitInfo {
  branch: string;
  branches: string[];
  status: GitStatusFile[];
  /** The status or current branch could not be read; an empty status is not clean. */
  statusError?: 'timeout' | 'too_large' | 'failed';
  log: GitLogEntry[];
  hasGit: boolean;
  ahead: number;
  behind: number;
  remote: string;
  stashCount: number;
  hasConflicts: boolean;
}

export interface GitOpResult {
  ok: boolean;
  message: string;
}

/** One file from `git diff --numstat` (plus untracked files) against a base. */
export interface GitNumstatEntry {
  /** Path relative to the repository root (the new path for renames). */
  path: string;
  added: number;
  removed: number;
  /** True for binary files, whose line counts are reported as 0. */
  binary: boolean;
}

export interface GitWorktreeEntry {
  /** Absolute path to the worktree directory. */
  path: string;
  /** Short label for display (last path segment). */
  label: string;
  /** Current branch checked out in this worktree (empty string if detached). */
  branch: string;
  /** Whether this is the main/bare worktree. */
  isBare: boolean;
}

export interface GitCommitFileEntry {
  path: string;
  status: string;
  origPath?: string;
}

export interface GitCommitDetail {
  hash: string;
  files: GitCommitFileEntry[];
  /** git couldn't list the commit's files, so `files` is empty because of a failure, not an empty commit. */
  unreadable?: true;
}

export interface McpServerEntry {
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  scope: 'project' | 'global';
}

export interface SkillEntry {
  name: string;
  path: string;
  hasReadme: boolean;
}

export interface AgentTemplateEntry {
  name: string;
  path: string;
  hasReadme: boolean;
}

export type HookEventKind = 'pre_tool' | 'post_tool' | 'tool_error' | 'stop' | 'notification' | 'permission_request' | 'permission_resolved';

export type TurnOutcome = 'completed' | 'failed' | 'interrupted';

export type QuickAgentOwner =
  | { kind: 'user' }
  | { kind: 'agent'; agentId: string }
  | { kind: 'action'; actionId: string };

export interface AgentHookEvent {
  /** Host-observed terminal prompt; no answer path. Older peers ignore it. */
  terminalPrompt?: TerminalPrompt;
  /** Read by the host from the screen of a CLI without hooks; not a hook. Older peers ignore it. */
  terminalState?: 'idle' | 'working';
  kind: HookEventKind;
  outcome?: TurnOutcome;
  toolName?: string;
  toolInput?: Record<string, unknown>;
  message?: string;
  /** Human-readable verb for the tool, resolved by the provider (e.g. "Editing file") */
  toolVerb?: string;
  /** Pairs a pre_tool event with its post_tool event (the tool_use block id). */
  toolUseId?: string;
  /** permission_request only: why the CLI asked, in plain words, when it is a check every mode keeps (#4791). */
  permissionReason?: string;
  timestamp: number;
}

export interface SpawnAgentParams extends ExecutionPolicy {
  agentId: string;
  projectPath: string;
  cwd: string;
  kind: AgentKind;
  /** Quick-run identity, also used by Actions completion events. */
  name?: string;
  parentAgentId?: string;
  model?: string;
  mission?: string;
  systemPrompt?: string;
  allowedTools?: string[];
  orchestrator?: OrchestratorId;
  freeAgentMode?: boolean;
  /** The level to start at (#2761); wins over `freeAgentMode` and `permissionMode`. */
  access?: import('./agent-access').AccessLevel;
  /** When true, attempt to resume the previous CLI session instead of starting fresh */
  resume?: boolean;
  /** Specific session ID to resume (provider-specific format) */
  sessionId?: string;
  /** Permission mode override for resume (preserves pre-restart mode) */
  permissionMode?: FreeAgentPermissionMode;
  /** CLI agent name to load (e.g. --agent k8s-assistant) */
  agentFile?: string;
  /** Source directory for agent file (e.g. --source ~/.copilot/agents/) */
  agentSource?: string;
  /** Clubhouse-managed quick agents (#2893): start from this template, with this launch's part changes (#2928). */
  managedTemplate?: QuickTemplateChoice;
}

/** At most this many parts added, and this many removed, for one quick launch (#2928). */
export const MAX_QUICK_RUN_CHANGES = 50;

/**
 * A quick agent's template (#2893, D25), and what this one launch adds to it or
 * leaves out (#2928, D102). Part ids; the template itself never changes.
 */
export interface QuickTemplateChoice {
  id: string;
  agentName: string;
  addParts?: string[];
  removeParts?: string[];
}

/** What one quick launch changed from its template (#2928): part ids, for Details and Retry. */
export interface QuickRunChanges {
  added: string[];
  removed: string[];
}

export type TerminalPromptKind = 'permission' | 'trust' | 'confirmation' | 'login';

export interface TerminalPrompt {
  state: 'waiting_input';
  kind: TerminalPromptKind;
  /** Fixed safe copy, never text captured from the terminal. */
  label: string;
}

export type AgentDetailedState = 'idle' | 'working' | 'needs_permission' | 'waiting_input' | 'tool_error';

export interface AgentDetailedStatus {
  /** Optional additive field in Annex snapshot shape 2. */
  terminalPrompt?: TerminalPrompt;
  state: AgentDetailedState;
  message: string;
  toolName?: string;
  timestamp: number;
}

export interface WorktreeStatus {
  /** The folder is reviewed independently of the project repository. */
  plainFolder?: boolean;
  isValid: boolean;
  branch: string;
  uncommittedFiles: GitStatusFile[];
  unpushedCommits: GitLogEntry[];
  /** A Git operation left unfinished. Git can hold changes for it that no file or commit shows. */
  unfinished?: GitOperation;
  /** Other Git worktrees of the project inside the folder that hold work, by their path in it. Not in the lists above. */
  nested?: ScratchWorktreeAtRisk[];
  hasRemote: boolean;
  /**
   * Set when a check could not run: the worktree is not known to be clean,
   * and the delete dialog blocks deleting it (#2245).
   */
  checkError?: string;
  /** The delete would be refused as things are, so only leaving the files is offered. */
  blocked?: true;
  /** A plain folder held more than could be listed. */
  unlisted?: true;
  /** The agent's folder has been replaced by a link. Deleting removes only the link. */
  folderIsLink?: true;
  /** Set for a paired computer: deleting there moves the folder to the Trash. An older one erases it. */
  trashOnDelete?: true;
  /**
   * The worktree folder is gone. The agent's branch was checked from the
   * project instead, so `unpushedCommits` are the ones deleting it would lose.
   */
  worktreeMissing?: boolean;
}

/** What removing many disposed helpers for a paired computer did (#4666): rows already gone count as neither. */
export interface RemoveDisposedManyResult {
  removed: number;
  failed: Array<{ agentId: string; message: string }>;
}

export interface DeleteResult {
  branch?: { status: 'removed' | 'kept'; reason?: string };
  ok: boolean;
  message: string;
  /** The agent's folder could not be moved to the Trash. It is still there, and a permanent delete can be offered. */
  trashFailed?: true;
  /** What happened to the folder when it was not simply erased. Already part of `message`. */
  folderNote?: string;
  /** The folder is still on disk, for the leftover folders list. */
  folderKept?: true;
  /**
   * What is left for the person to act on, to show after the dialog closes: a folder or Git record left behind, or a
   * commit that may be lost. Already part of `message`.
   */
  notice?: string;
}

/**
 * How a durable agent is deleted: what happens to its worktree and branch. `trash` and `erase` mean a person saw
 * the unsaved work and confirmed deleting it all; `force` moves a folder with uncommitted files to the Trash
 * instead of erasing them, since no person confirmed that way.
 */
export type AgentDeleteMode = 'commit-push' | 'cleanup-branch' | 'save-patch' | 'force' | 'unregister' | 'trash' | 'erase';

/** The result of deleting a durable agent with its helpers (#3182). */
export interface AgentDeleteResult extends DeleteResult {
  /** The agent was deleted (or removed from the list, for unregister). */
  deleted?: boolean;
  /** It has live helpers and no choice was given. Nothing changed. */
  needsHelperChoice?: { helpers: Array<{ id: string; name: string }> };
  /** What settling the helpers did, when it ran. */
  helpers?: HelperCascadeResult;
  /** The worktree check that refused the delete. Nothing changed. */
  worktree?: WorktreeStatus;
  /** Quick agents that were running in its worktree and were stopped. */
  stoppedQuickAgents?: string[];
  /** The agent couldn't be stopped, so nothing of it was deleted. Helpers may have been settled. */
  stopFailed?: 'stop_failed' | 'agent_still_running';
}

// ── Canvas state sync (main window ↔ pop-out windows) ─────────────────

export type CanvasMutation =
  | { type: 'addView'; viewType: string; position: { x: number; y: number } }
  | { type: 'addPluginView'; pluginId: string; qualifiedType: string; label: string; position: { x: number; y: number }; defaultSize?: { width: number; height: number } }
  | { type: 'removeView'; viewId: string }
  | { type: 'moveView'; viewId: string; position: { x: number; y: number } }
  | { type: 'moveViews'; positions: Record<string, { x: number; y: number }> }
  | { type: 'resizeView'; viewId: string; size: { width: number; height: number } }
  | { type: 'focusView'; viewId: string }
  | { type: 'updateView'; viewId: string; updates: Record<string, unknown> }
  | { type: 'setViewport'; viewport: { panX: number; panY: number; zoom: number } }
  | { type: 'zoomView'; viewId: string | null }
  | { type: 'selectView'; viewId: string | null }
  // Canvas tab management (for pop-out + annex sync)
  | { type: 'addCanvas' }
  | { type: 'removeCanvas'; canvasId: string }
  | { type: 'renameCanvas'; canvasId: string; name: string }
  | { type: 'setActiveCanvas'; canvasId: string }
  // Zone operations
  | { type: 'removeZone'; zoneId: string; removeContents: boolean }
  | { type: 'updateZoneTheme'; zoneId: string; themeId: string };

/** What a pop-out window shows. */
export interface PopoutParams {
  type: 'agent' | 'canvas';
  agentId?: string;
  canvasId?: string;
  projectId?: string;
  title?: string;
}

/** The main window's agents, as pop-out windows read them. */
export interface AgentStateSnapshot {
  agents: Record<string, unknown>;
  agentDetailedStatus: Record<string, unknown>;
  agentIcons: Record<string, string>;
}

export interface CanvasStateSnapshot {
  canvasId: string;
  name: string;
  views: unknown[]; // CanvasView[] — kept as unknown to avoid circular dependency
  viewport: { panX: number; panY: number; zoom: number };
  nextZIndex: number;
  zoomedViewId: string | null;
  selectedViewId?: string | null;
  /** Project context for annex canvas sync (absent in local-only broadcasts). */
  projectId?: string;
  /** Storage scope: 'global' for app mode, 'project' for project mode. */
  scope?: string;
  /** All canvas tab metadata — enables tab sync for annex controllers. */
  allCanvasTabs?: Array<{ id: string; name: string }>;
  /** Active canvas tab ID on the source — enables tab sync for annex controllers. */
  activeCanvasId?: string;
  /** Wire definitions for remote canvas sync — ensures wires are visible on the controller. */
  wireDefinitions?: import('./canvas-index-types').PersistedCanvasWire[];
  /** Zone wire definitions for remote canvas sync — ensures zone wires (and
   *  their single visual wire to the zone) survive the annex round-trip. */
  zoneWireDefinitions?: Array<{
    id: string;
    sourceZoneId: string;
    targetId: string;
    targetType: 'zone' | 'agent' | 'group-project' | 'browser';
  }>;
}

// --- Session Resume on Update types ---

export type ResumeStrategy = 'auto' | 'manual';

export interface RestartSessionEntry extends ExecutionPolicy {
  agentId: string;
  agentName: string;
  projectPath: string;
  orchestrator: OrchestratorId;
  sessionId: string | null;
  /**
   * Whether the agent had started a CLI session when the state was captured:
   * true with a `sessionId`; false when none existed (the agent was still
   * starting), so it is spawned fresh with its mission; absent when it can't
   * be told (lookup failed, a provider without session listing, or state
   * written by an older version), which resumes the most recent session.
   */
  sessionStarted?: boolean;
  resumeStrategy: ResumeStrategy;
  worktreePath?: string;
  kind: AgentKind;
  /**
   * The task the agent was running. Never re-sent to a resumed session (#2074);
   * sent only when the agent never started a session (`sessionStarted: false`)
   * and is spawned fresh instead.
   */
  mission?: string;
  model?: string;
  permissionMode?: FreeAgentPermissionMode;
  /** Whether the agent was running in free-agent (dangerously skip permissions) mode */
  freeAgentMode?: boolean;
  /** Access (#2761); `freeAgentMode` is the legacy field derived from it. */
  access?: import('./agent-access').AccessLevel;
}

export interface RestartSessionState {
  version: number;
  capturedAt: string;
  appVersion: string;
  sessions: RestartSessionEntry[];
}

export interface LiveAgentInfo {
  agentId: string;
  projectPath: string;
  /** Dispatcher role, determined by the main process from its workspace path. */
  dispatcherRole?: 'work' | 'chat';
  orchestrator: OrchestratorId;
  runtime: string;
  isWorking: boolean;
  lastActivity: number | null;
  /**
   * Whether this agent will be resumed automatically across an update restart.
   * Computed by the main process from the same provider capability the capture
   * path uses, so the badge shown before restarting matches what then happens.
   */
  resumeStrategy: ResumeStrategy;
}

export type UpdateAgentAction = 'interrupt' | 'kill';
export const UPDATE_AGENT_ACTION_TIMEOUT_MS = 10_000;

export type UpdateAgentActionResult =
  | { status: 'resolved'; isWorking: boolean }
  | { status: 'timeout' | 'error'; isWorking: boolean; message: string };

/** Said wherever a delete moves a folder to the Trash: Git's index is not part of the folder. */
export const STAGED_NOT_RESTORED = "Changes that were only staged in Git can't be restored from the Trash.";
/** What a delete keeps when the folder has no branch checked out. */
export const LOOSE_COMMIT_KEPT = 'A checked-out commit that is on no branch gets a clubhouse-kept branch, along with its history.';
