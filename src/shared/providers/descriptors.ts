/**
 * Static provider descriptors (#3787): the app-facing policy and display
 * metadata for each built-in provider, so main and renderer read one table
 * instead of keeping their own lists of provider ids.
 *
 * A descriptor is static policy only. What a running session can do is the
 * driver's negotiated `ChatCapabilities`. Provider-specific behaviour (Codex TOML,
 * Copilot hooks, SDK options) stays with the provider and its driver.
 *
 * Every value here reproduces what the former per-file lists said, exactly;
 * descriptors.test.ts rebuilds each former list and compares. Some values are
 * persisted or sent to peers (helper presets, Auto budget reserves, handoff
 * capacity keys, telemetry enums), so changing one is a schema change, not a
 * table edit.
 */

import type { UsageCacheSemantics } from '../usage-ledger';
import type { PermissionLevel } from '../chat/capabilities';
import { ANTIGRAVITY_PROVIDER_ID } from './antigravity';

/**
 * The built-in providers, in the order surfaces list them. Antigravity is last
 * and experimental: its descriptor exists whether or not the provider is
 * enabled, so saved agents keep their names and glyphs (#3785).
 */
export const BUILTIN_PROVIDER_IDS = ['claude-code', 'codex-cli', 'copilot-cli', ANTIGRAVITY_PROVIDER_ID] as const;
export type BuiltinProviderId = (typeof BUILTIN_PROVIDER_IDS)[number];

/**
 * The closed `clubhouse.orchestrator` telemetry values, other than `other`.
 * A new provider gets a reviewed addition here; until then it reports `other`.
 */
export const PROVIDER_TELEMETRY_CODES = ['claude-code', 'codex-cli', 'copilot-cli', ANTIGRAVITY_PROVIDER_ID] as const;
export type ProviderTelemetryCode = (typeof PROVIDER_TELEMETRY_CODES)[number];

export type ProviderRuntime = 'chat' | 'terminal';

/**
 * Whether Clubhouse can read the provider's plan quota without spending tokens.
 * `unknown` providers rank behind every provider with a reading, including low
 * and temporarily unmeasured ones (`last_resort`, #3279). Temporarily unreadable
 * quota on a `reader` provider stays its own case (`unmeasured`).
 */
export type ProviderQuotaKind = 'reader' | 'unknown';

/** The session-file format terminal usage is read from (main/services/terminal-usage.ts). */
export type TerminalUsageFormat = 'claude' | 'codex';
export type UsageHistoryFormat = 'claude_jsonl' | 'codex_rollout' | 'copilot_events' | 'antigravity_usage';

/** Mascot art keys; the renderer owns the drawings. A provider without one gets the generic robot. */
export type ProviderMascot = 'claude' | 'codex' | 'copilot';

export interface ProviderPresetCell {
  model: string;
  /** Null passes no level, so the CLI picks. */
  effort: string | null;
}

export interface ProviderDescriptor {
  id: string;
  /** Badges, glyph tooltips and agent labels when the provider isn't registered. */
  displayName: string;
  /** Helper settings section names. */
  shortName: string;
  /** Chat version notices ("Copilot CLI 1.0 isn't supported"). */
  cliLabel: string;
  /** The command a person runs, shown in a sleeping agent's resume hint. */
  command: string;
  glyph: string;
  mascot?: ProviderMascot;
  /** `other` until a reviewed addition to `PROVIDER_TELEMETRY_CODES`. */
  telemetryCode: ProviderTelemetryCode | 'other';
  install: { docsUrl: string };
  /**
   * The Access levels each runtime can start at. Chat follows each driver's
   * mapping; a terminal agent gets only the levels its CLI has a start flag for.
   */
  access: Readonly<Record<ProviderRuntime, readonly PermissionLevel[]>>;
  helperRouting: {
    /** Built-in Auto presets per difficulty; absent means the provider has no preset mapping, so Auto never picks it. */
    presets?: Readonly<Record<'easy' | 'medium' | 'hard', ProviderPresetCell>>;
    quota: ProviderQuotaKind;
    /** A persisted app setting that allows this provider for Auto, read as on unless saved off. */
    allowSetting?: 'copilotAuto';
    /** Has an Auto budget reserve in the persisted budget policy. */
    budgetReserve: boolean;
    /** Plan quota comes in grouped buckets (pools), each with its own windows. */
    quotaPools?: true;
    /** Auto skips this provider unless its weekly quota reading is known. */
    requireKnownWeeklyQuota?: true;
    /** A saved budget policy may omit this reserve; it then reads as the shipped default. */
    optionalBudgetReserve?: true;
    /** `default` is a real preset model: a routing sentinel, never sent as a
     * model id at launch, and resolved from the catalog to group its quota. */
    allowsDefaultModelPreset?: true;
    /** The CLI's own model id that leaves the choice to the CLI, so a preset can't name it (#3085). */
    cliAutoModelAlias?: 'auto';
  };
  /** Absent when Clubhouse does not read a terminal run's usage for this provider. */
  terminalUsageFormat?: TerminalUsageFormat;
  /** The variable that moves the CLI's state folder, and the folder's default under home. */
  stateDir?: { env: string; fallback: string };
  /** Provider convention for stored token figures and the format of local usage evidence. */
  usageLedger?: { cacheSemantics: UsageCacheSemantics; historyFormat: UsageHistoryFormat };
  /** What Usage says this provider doesn't report, shown on its tab. */
  usageNote?: string;
  /** Fixed ordinary provider-local MCP file supported by the reviewed editor.
   * Absent means unsupported; this grants no file, managed or global authority. */
  providerLocalMcpFile?: { relative: string; format: 'json' | 'toml' };
  /** The CLI reads its instructions file from inside its config folder, not the
   * root of the agent's folder. */
  instructionsInConfigDir?: true;
  /** The hook server toggle leaves this provider's chat agents alone: only its
   * terminal agents use the hook file, and chat approvals come over the chat protocol. */
  terminalOnlyHooks?: true;
  /** The provider's one chat driver: a driver saved by an older build is never read. */
  fixedChatDriver?: 'copilot_sdk';
  /** A headless run starts only on an existing Full access grant. */
  headlessRequiresFullAccess?: true;
  /** A terminal start refuses an Access level the CLI lacks, even for a record that isn't clamped. */
  refusesUnsupportedTerminalAccess?: true;
  /** Directed to `call_wire_tool` when the provider's capabilities don't say (#5887). */
  prefersCallWireTool?: true;
  /** The longest Clubhouse tool name the CLI accepts. It drops longer ones, so they aren't listed to it. */
  mcpToolNameLimit?: number;
  /** MCP tool schemas are rewritten for Gemini before they are listed. */
  sanitizeGeminiToolSchema?: true;
  /** Takes independent sandbox and approval policies (`shared/execution-policy`). */
  independentExecutionPolicy?: true;
  /** The hook server is on for this provider unless a saved setting says otherwise. */
  hookServerDefaultEnabled?: true;
  /** What the person does once after turning the hook server on, shown under that toggle. */
  hookEnableHint?: string;
  /** A failed chat start never opens the terminal by itself (`shared/chat/start-failure`). */
  explicitChatFailure?: true;
  /** Set when the hook server toggle tells the person about a hook file it
   * couldn't set up or clean up; the value is the runtime notice code. Absent
   * means a failure is only logged. */
  hookRepairNoticeCode?: 'copilot_hooks_repair';
  /** Takes a model family alias (`opus`, `sonnet`…) its catalog doesn't list. */
  acceptsModelFamilyAliases?: true;
  /** What `acceptsModel` allows beyond exact ids has a reviewed mapping back to
   * catalog entries, so a selection can borrow that entry's effort levels. */
  provenModelAliasMapping?: true;
  /** Asks at Full access too, for checks it keeps in every mode (#4791). On an unattended agent those are denied, not left waiting. */
  asksAtFullAccess?: true;
  /** `--effort` is checked against the CLI's documented values, even without per-model metadata. */
  validatesStaticEffortValues?: true;
  /** Dispatcher-owned actions never start this provider. Antigravity waits on its desktop-control gate (#3799). */
  dispatcherUnsupported?: true;
  /** How legacy free-agent launch settings rank as a helper access level (`providerAccessLevel`):
   * `standard` reads them as Access does, `free_agent_bypass` ranks any free-agent start as bypass.
   * Absent, like an unknown provider, takes the most permissive mapping. */
  legacyAccessMapping?: 'standard' | 'free_agent_bypass';
  /** A quick agent's saved tool list is used as is, whatever its Access level. */
  quickToolsIgnoreAccess?: true;
  /** An agent-owned Action step asks for the Clubhouse tools, which need the bridge to authenticate. */
  requiresBridgeAuthForTools?: true;
  /** Idle and Working are read from the terminal screen, and the screen is left alone where its hooks run. */
  terminalActivityFromScreen?: true;
  /** The CLI draws no box around its input line in the terminal. */
  terminalInputWithoutBox?: true;
  /** A session's output files sit in the CLI's session-state folder. */
  sessionOutputInStateDir?: true;
  /** The Context control shows whether the saved tier was requested and confirmed. */
  supportsContextTierRequest?: true;
  /** Its chat sessions report the skills they loaded. */
  reportsSystemInitSkills?: true;
  /** Managed instructions must fit a byte budget, so a setup is projected and checked before it is saved or delivered. */
  hasManagedInstructionsByteBudget?: true;
  /** Managed MCP servers are merged into a file that also holds the person's own,
   * rather than written over it. Absent means Clubhouse writes the file or passes launch flags. */
  managedMcpMergeModel?: 'shared_user_file';
  /** The launch-time method the provider offers for installed and account MCPs. */
  mcpIsolation?: 'strict_config' | 'feature_flags' | 'server_denylist' | 'unsupported';
  /** Managed delivery writes `claudeMdExcludes` to keep parent CLAUDE.md files unread. */
  usesClaudeGitExcludes?: true;
  /** The CLI reads AGENTS.md, so a start never strips an earlier managed block from it. */
  usesAgentsMdInstructions?: true;
  /** The read-only managed terminal lane can pass this CLI its MCP servers as launch arguments. */
  supportsReadOnlyManagedMcpArgs?: true;
  /** A quick agent's default tools stay as they are, whatever its Access level: its one-shot run can't ask. */
  omitsQuickDefaultAllowedTools?: true;
  /** The Dispatcher's own Clubhouse tools are added to its allowed tools, so the CLI doesn't ask about them. */
  supportsPreapprovedClubhouseTools?: true;
  /** Whose permission-request shapes a voice read-back knows. Absent reads the request back as a plain tool call. */
  voiceApprovalProtocol?: 'claude' | 'codex';
  /** Usage limits are never scoped by quota pool: a named weekly window belongs to a model, not a pool. */
  suppressesScopedUsagePools?: true;
  /** The wire contract its skill and tool reports are validated against: Claude's `system/init`. */
  reportedSkillsContract?: 'claude_system_init';
  /** Whether Clubhouse reads the provider's own session transcripts, as a remote client sees it. */
  sessionHistory: 'supported' | 'unsupported';
  /**
   * Opt-in only: never enabled by first-run detection, so it is only ever
   * chosen explicitly. Antigravity is always listed since v1.0; this still
   * keeps Clubhouse from turning it on.
   */
  experimental?: true;
}

const ALL_LEVELS: readonly PermissionLevel[] = ['plan', 'ask', 'auto_edit', 'auto', 'full_access'];

const CLAUDE_CODE = {
  id: 'claude-code',
  usageLedger: { cacheSemantics: 'anthropic_additive', historyFormat: 'claude_jsonl' },
  mcpIsolation: 'strict_config',
  displayName: 'Claude Code',
  shortName: 'Claude Code',
  cliLabel: 'Claude Code',
  command: 'claude',
  glyph: 'C',
  mascot: 'claude',
  telemetryCode: 'claude-code',
  install: { docsUrl: 'https://docs.claude.com/en/docs/claude-code/setup' },
  access: { chat: ALL_LEVELS, terminal: ALL_LEVELS },
  helperRouting: {
    presets: {
      easy: { model: 'haiku', effort: 'low' },
      medium: { model: 'sonnet', effort: 'medium' },
      hard: { model: 'opus', effort: 'high' },
    },
    quota: 'reader',
    budgetReserve: true,
  },
  terminalUsageFormat: 'claude',
  stateDir: { env: 'CLAUDE_CONFIG_DIR', fallback: '.claude' },
  providerLocalMcpFile: { relative: '.mcp.json', format: 'json' },
  hookServerDefaultEnabled: true,
  acceptsModelFamilyAliases: true,
  provenModelAliasMapping: true,
  legacyAccessMapping: 'standard',
  asksAtFullAccess: true,
  reportsSystemInitSkills: true,
  usesClaudeGitExcludes: true,
  supportsPreapprovedClubhouseTools: true,
  voiceApprovalProtocol: 'claude',
  suppressesScopedUsagePools: true,
  reportedSkillsContract: 'claude_system_init',
  sessionHistory: 'supported',
} as const satisfies ProviderDescriptor;

const CODEX_CLI = {
  id: 'codex-cli',
  usageLedger: { cacheSemantics: 'openai_inclusive', historyFormat: 'codex_rollout' },
  mcpIsolation: 'feature_flags',
  displayName: 'Codex',
  shortName: 'Codex',
  cliLabel: 'Codex',
  command: 'codex',
  glyph: 'X',
  mascot: 'codex',
  telemetryCode: 'codex-cli',
  install: { docsUrl: 'https://github.com/openai/codex' },
  // Codex has no plan or accept-edits start mode in the terminal.
  access: { chat: ALL_LEVELS, terminal: ['ask', 'auto', 'full_access'] },
  helperRouting: {
    presets: {
      easy: { model: 'gpt-6-luna', effort: 'low' },
      medium: { model: 'gpt-6.1-terra', effort: 'medium' },
      hard: { model: 'gpt-6.1-sol', effort: 'high' },
    },
    quota: 'reader',
    budgetReserve: true,
  },
  terminalUsageFormat: 'codex',
  stateDir: { env: 'CODEX_HOME', fallback: '.codex' },
  providerLocalMcpFile: { relative: '.codex/config.toml', format: 'toml' },
  independentExecutionPolicy: true,
  usesAgentsMdInstructions: true,
  supportsReadOnlyManagedMcpArgs: true,
  voiceApprovalProtocol: 'codex',
  terminalInputWithoutBox: true,
  legacyAccessMapping: 'standard',
  hookEnableHint: 'Approve once with /hooks in a Codex agent.',
  sessionHistory: 'supported',
} as const satisfies ProviderDescriptor;

const COPILOT_CLI = {
  id: 'copilot-cli',
  usageLedger: { cacheSemantics: 'unknown', historyFormat: 'copilot_events' },
  mcpIsolation: 'server_denylist',
  displayName: 'GitHub Copilot',
  shortName: 'Copilot',
  cliLabel: 'Copilot CLI',
  command: 'copilot',
  glyph: 'G',
  mascot: 'copilot',
  telemetryCode: 'copilot-cli',
  install: { docsUrl: 'https://github.com/github/copilot-cli' },
  // No Auto level: Copilot's free-agent flags (--yolo --autopilot) allow
  // everything, and its autopilot keeps going on its own.
  access: { chat: ['plan', 'ask', 'auto_edit', 'full_access'], terminal: ['ask', 'full_access'] },
  helperRouting: {
    // Copilot's own ids for the Claude family, at the same levels as Claude Code's.
    // Its live list (the SDK's models.list) reports these levels for them; its
    // fallback list reports none, so there a cell shows as unverified.
    presets: {
      easy: { model: 'claude-haiku-5.5', effort: 'low' },
      medium: { model: 'claude-sonnet-5.5', effort: 'medium' },
      hard: { model: 'claude-opus-5.5', effort: 'high' },
    },
    // No plan-quota reader, so it ranks last (#3279).
    quota: 'unknown',
    allowSetting: 'copilotAuto',
    budgetReserve: false,
    cliAutoModelAlias: 'auto',
  },
  stateDir: { env: 'COPILOT_HOME', fallback: '.copilot' },
  providerLocalMcpFile: { relative: '.github/mcp.json', format: 'json' },
  instructionsInConfigDir: true,
  terminalOnlyHooks: true,
  fixedChatDriver: 'copilot_sdk',
  hookRepairNoticeCode: 'copilot_hooks_repair',
  quickToolsIgnoreAccess: true,
  omitsQuickDefaultAllowedTools: true,
  sessionOutputInStateDir: true,
  supportsContextTierRequest: true,
  usageNote: 'Terminal runs and plan limits are not reported by the CLI.',
  sessionHistory: 'supported',
} as const satisfies ProviderDescriptor;

const ANTIGRAVITY_DOCS = 'https://antigravity.google/docs';

/**
 * Antigravity CLI (#3785): always listed (its old preview flag is ignored), and
 * off until its provider toggle is turned on. Values are deliberately conservative:
 * - Access has no Auto level. `--mode auto` needs the terminal sandbox, a
 *   minimum version per platform and a non-business account, none of which
 *   Clubhouse has evidence for yet (#3791).
 * - Telemetry value `antigravity-cli`, reviewed with #3800.
 * - Its handoff capacity is sent only to peers whose control link agreed to
 *   `capacity-providers`; others get the frozen legacy keys (#3799). With no
 *   quota reader its value is `unknown`.
 * - No state folder: Antigravity documents no config-dir override.
 */
const ANTIGRAVITY_CLI = {
  id: ANTIGRAVITY_PROVIDER_ID,
  usageLedger: { cacheSemantics: 'unknown', historyFormat: 'antigravity_usage' },
  mcpIsolation: 'unsupported',
  displayName: 'Antigravity CLI',
  shortName: 'Antigravity',
  cliLabel: 'Antigravity CLI',
  command: 'agy',
  glyph: 'A',
  telemetryCode: ANTIGRAVITY_PROVIDER_ID,
  install: { docsUrl: `${ANTIGRAVITY_DOCS}/getting-started/` },
  access: {
    chat: ['plan', 'ask', 'auto_edit', 'full_access'],
    terminal: ['plan', 'ask', 'auto_edit', 'full_access'],
  },
  helperRouting: {
    presets: {
      easy: { model: 'default', effort: null as string | null },
      medium: { model: 'default', effort: null as string | null },
      hard: { model: 'default', effort: null as string | null },
    },
    quota: 'reader',
    budgetReserve: true,
    quotaPools: true,
    requireKnownWeeklyQuota: true,
    optionalBudgetReserve: true,
    allowsDefaultModelPreset: true,
  },
  experimental: true,
  usageNote: 'ACP reports context fill rather than per-turn token counts; terminal runs are not metered.',
  providerLocalMcpFile: { relative: '.agents/mcp_config.json', format: 'json' },
  explicitChatFailure: true,
  headlessRequiresFullAccess: true,
  refusesUnsupportedTerminalAccess: true,
  prefersCallWireTool: true,
  // 64, less the `mcp_clubhouse_` it puts in front. Connection tools are longer, which is why it never enables them (#5887).
  mcpToolNameLimit: 50,
  sanitizeGeminiToolSchema: true,
  validatesStaticEffortValues: true,
  dispatcherUnsupported: true,
  legacyAccessMapping: 'free_agent_bypass',
  requiresBridgeAuthForTools: true,
  terminalActivityFromScreen: true,
  hasManagedInstructionsByteBudget: true,
  managedMcpMergeModel: 'shared_user_file',
  usesAgentsMdInstructions: true,
  // Antigravity does not document its transcript format, so Clubhouse does not read it.
  sessionHistory: 'unsupported',
} as const satisfies ProviderDescriptor;

export const PROVIDER_DESCRIPTORS = {
  'claude-code': CLAUDE_CODE,
  'codex-cli': CODEX_CLI,
  'copilot-cli': COPILOT_CLI,
  [ANTIGRAVITY_PROVIDER_ID]: ANTIGRAVITY_CLI,
} as const satisfies Readonly<Record<BuiltinProviderId, ProviderDescriptor>>;

type Descriptors = typeof PROVIDER_DESCRIPTORS;
type IdsWhere<P> = { [K in BuiltinProviderId]: Descriptors[K] extends P ? K : never }[BuiltinProviderId];

/** Providers with a built-in Auto preset mapping. */
export type PresetProviderId = IdsWhere<{ helperRouting: { presets: object } }>;
/** Providers with an Auto budget reserve. */
export type BudgetReserveProviderId = IdsWhere<{ helperRouting: { budgetReserve: true } }>;

/**
 * The providers this machine samples and reports in handoff capacity, to peers
 * that agreed to them. The key set is a peer wire contract. The first three are
 * the order sent before descriptors existed, kept so a legacy response is
 * byte-for-byte the same; later providers follow.
 */
export const CAPACITY_WIRE_ORDER = ['claude-code', 'copilot-cli', 'codex-cli', ANTIGRAVITY_PROVIDER_ID] as const satisfies readonly BuiltinProviderId[];
export type CapacityProviderId = (typeof CAPACITY_WIRE_ORDER)[number];

export function isBuiltinProviderId(id: unknown): id is BuiltinProviderId {
  return typeof id === 'string' && Object.prototype.hasOwnProperty.call(PROVIDER_DESCRIPTORS, id);
}

/** The descriptor for a built-in provider, or undefined for any other id. */
export function providerDescriptor(id: string | null | undefined): ProviderDescriptor | undefined {
  return isBuiltinProviderId(id) ? PROVIDER_DESCRIPTORS[id] : undefined;
}

/** A provider's `sessionHistory`, or undefined when the provider is unknown. */
export function providerSessionHistory(id: string | null | undefined): ProviderDescriptor['sessionHistory'] | undefined {
  return providerDescriptor(id)?.sessionHistory;
}

/** Built-in ids whose descriptor matches, in `BUILTIN_PROVIDER_IDS` order. */
export function providerIdsWhere<T extends BuiltinProviderId = BuiltinProviderId>(test: (d: ProviderDescriptor) => boolean): readonly T[] {
  return BUILTIN_PROVIDER_IDS.filter((id) => test(PROVIDER_DESCRIPTORS[id])) as T[];
}

/** Whether a provider is opt-in only (see `ProviderDescriptor.experimental`). */
export function isExperimentalProvider(id: string | null | undefined): boolean {
  return providerDescriptor(id)?.experimental === true;
}

/** The closed telemetry value for a provider id; anything not reviewed into the enum is `other`. */
export function providerTelemetryCode(id: string | null | undefined): ProviderTelemetryCode | 'other' {
  return providerDescriptor(id)?.telemetryCode ?? 'other';
}
