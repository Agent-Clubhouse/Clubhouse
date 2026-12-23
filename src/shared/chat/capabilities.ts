/**
 * Per-driver capability record. Each chat driver publishes one in its
 * `session_started` event; the UI reads it to downgrade gracefully instead of
 * checking provider ids (e.g. a driver that can't steer gets "Stop and send"
 * in the composer). Values describe what the driver can do live, in an
 * active session, on the installed CLI version. A flag is only added together
 * with the runtime method that uses it (fork and rewind come later; Clubhouse
 * checkpoints cover revert meanwhile).
 */

/**
 * Concrete chat transports. Also the `c.chat.driver` telemetry values. A value at
 * runtime so settings and history can check a saved id against it.
 */
export const CHAT_DRIVER_IDS = [
  'claude_agent_sdk',
  'claude_stream_json',
  'codex_app_server',
  'copilot_sdk',
  // Antigravity over ACP (#3797). Named here so settings, history and telemetry
  // know it; no driver registers it until its gates close.
  'antigravity_acp',
] as const;

export type ChatDriverId = (typeof CHAT_DRIVER_IDS)[number];

/**
 * A saved driver choice as a launch reads it. The stream-json driver is gone
 * (#5498), but its id stays readable: old sessions name it, and so can the
 * settings of a user who chose it. Such a choice counts as no choice.
 */
export function savedChatDriver(driver: ChatDriverId | undefined): ChatDriverId | undefined {
  return driver === 'claude_stream_json' ? undefined : driver;
}

/** Retained legacy setting key; no longer selects a driver. */
export const COPILOT_SDK_FLAG = 'copilotSdk';

/**
 * Clubhouse's five-level permission ladder. Each driver maps these to its
 * native modes (shown to the user under each level).
 */
export type PermissionLevel = 'plan' | 'ask' | 'auto_edit' | 'auto' | 'full_access';

export const PERMISSION_LEVELS: readonly PermissionLevel[] = ['plan', 'ask', 'auto_edit', 'auto', 'full_access'];

/** The user-facing name of each level, shared by the level menu and driver-written labels. */
export const PERMISSION_LEVEL_LABELS: Readonly<Record<PermissionLevel, string>> = {
  plan: 'Plan',
  ask: 'Ask first',
  auto_edit: 'Auto-accept edits',
  auto: 'Auto',
  full_access: 'Full access',
};

export interface ChatCapabilities {
  /** Send a message into the running turn. */
  steer: boolean;
  /** Queue messages for the next turn: natively, client-side by Clubhouse, or not at all. */
  queue: 'native' | 'client' | 'none';
  /** Cancel the running turn without ending the session. */
  interrupt: boolean;
  /** Continue a native session after the process restarts. 'replay' means history is re-streamed on load. */
  resume: 'native' | 'replay' | 'none';
  /** Structured approval of a proposed plan. */
  planApproval: boolean;
  /** The agent can ask the user a structured question mid-turn. */
  questions: boolean;
  subagents: 'full' | 'ids_only' | 'none';
  /** What usage data arrives: dollars, tokens, only context fill, or nothing. */
  usage: 'cost' | 'tokens' | 'context' | 'none';
  /** Plan/rate-limit windows (Claude 5h/7d, Codex rate limits). */
  limits: boolean;
  images: boolean;
  slashCommands: boolean;
  modelSwitch: 'live' | 'per_turn' | 'restart' | 'none';
  /** Reasoning-effort changes: applied live, from the next turn, only on the next start, or not supported. */
  effortSwitch: 'live' | 'per_turn' | 'restart' | 'none';
  /** The effort can go back to the provider's default (`setModel(id, null)`); absent where it can't. */
  effortDefault?: boolean;
  /** Levels the driver can switch to without restarting the session. */
  liveLevels: readonly PermissionLevel[];
  /** How the user logs in when auth is missing. */
  login: 'api' | 'terminal' | 'none';
  /**
   * The driver can pass a system prompt natively (CLI flag or protocol field).
   * When false, the runtime prepends it to the first user message instead.
   */
  systemPrompt: boolean;
  /**
   * Which `PermissionResponseExtras` the driver carries to the CLI with a
   * permission answer: a message with a denial (what to do instead), and an
   * edited tool input with an approval (e.g. a revised plan for Claude's
   * ExitPlanMode). Absent means neither; a driver that doesn't carry an extra
   * ignores it, so the UI only offers what's reported here.
   */
  permissionExtras?: { denyMessage: boolean; updatedInput: boolean };
}

/** Conservative baseline: a driver starts from this and turns on what it supports. */
export const MINIMAL_CHAT_CAPABILITIES: ChatCapabilities = Object.freeze({
  steer: false,
  queue: 'client',
  interrupt: false,
  resume: 'none',
  planApproval: false,
  questions: false,
  subagents: 'none',
  usage: 'none',
  limits: false,
  images: false,
  slashCommands: false,
  modelSwitch: 'none',
  effortSwitch: 'none',
  liveLevels: [],
  login: 'terminal',
  systemPrompt: false,
}) as ChatCapabilities;

const SWITCH_TIMING: Record<string, string> = {
  per_turn: 'from the next message',
  restart: 'the next time the agent starts',
};

/** When model and effort changes take effect; one sentence when they match. */
export function switchNote(modelSwitch: string, effortSwitch: string): string | undefined {
  const model = SWITCH_TIMING[modelSwitch];
  const effort = SWITCH_TIMING[effortSwitch];
  if (modelSwitch === effortSwitch || effortSwitch === 'none') return model ? `Applies ${model}.` : undefined;
  if (modelSwitch === 'none') return effort ? `Effort applies ${effort}.` : undefined;
  const parts = [
    model ? `Model changes apply ${model}` : 'Model changes apply now',
    effort ? `effort changes ${effort}` : 'effort changes now',
  ];
  return model || effort ? `${parts.join('; ')}.` : undefined;
}
