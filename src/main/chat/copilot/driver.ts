import type { ChatDriverProbeOptions } from '../../../shared/chat/runtime';
import { deferred, pendingCall, withTimeout, type Deferred } from '../../services/timing';
import { tel } from '../../telemetry/facade';
import { LogRedactor } from '../../../shared/log-redaction';
import { randomUUID } from 'node:crypto';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { CopilotClient, CopilotSession, CurrentToolMetadata, ElicitationContext, ElicitationResult, ExitPlanModeRequest, ExitPlanModeResult, MCPServerConfig, MessageOptions, PermissionRequest, PermissionRequestResult, SessionOptionsBase, SessionEvent } from '@microsoft/copilot-sdk';
import { MINIMAL_CHAT_CAPABILITIES, type ChatCapabilities, type PermissionLevel } from '../../../shared/chat/capabilities';
import { COMPACTION_STARTED, type ChatEventDraft, type ChatMcpServerStatus, type ChatQuestionAnswers, type ContentBlock, type MessageDelivery, type TokenUsage } from '../../../shared/chat/events';
import {
  refusedBeforeWrite,
  toPreWriteError,
  type ChatDriver,
  type ChatDriverProbe,
  type ChatDriverSendOptions,
  type ChatDriverSession,
  type ChatDriverStartOptions,
  type ChatModelSwitchResult,
  type McpHttpEndpoint,
  type PermissionResponseExtras,
} from '../../../shared/chat/runtime';
import { AsyncQueue } from '../../orchestrators/adapters/async-queue';
import { imageData, textAndImages, type ImageBlock } from '../message-input';
import { UnreadInputs } from '../unread-inputs';
import { copilotChildEnv } from './child-env';
import { elicitationContent, elicitationQuestions } from './elicitation';
import { CopilotLaunchError, launchCopilotServer, type CopilotServer } from './launch';
import {
  addTokens,
  COPILOT_OPTION_ALLOW,
  COPILOT_OPTION_ALLOW_SESSION,
  COPILOT_OPTION_DENY,
  copilotErrorCode,
  copilotPermissionOptions,
  copilotPermissionView,
  copilotProviderFromEnv,
  copilotProviderInference,
  copilotProviderModel,
  type CopilotEnvProvider,
  copilotTokens,
  copilotToolContent,
  copilotToolKind,
  copilotToolLocations,
  copilotToolTitle,
} from './normalizer';
import { isCopilotProtocolMismatch } from './compatibility';
import { markFailedCopilotWrites, markFailedCopilotWritesFromStart } from './failed-writes';
import { loadCopilotSdk } from './sdk-loader';
import { copilotTierEntry, type CopilotTierEntry } from '../../../shared/context-window';
import { safeMcpErrorLine } from '../../services/mcp-error-text';
import { reportedCopilotSkillNames } from '../../../shared/chat/provider-inventory';
import { DISPATCHER_MENTIONED_TOOLS, isDispatcherCoreTool } from '../../services/dispatcher/dispatcher-internal-tools';

export interface CopilotChatStartOptions extends ChatDriverStartOptions {
  /** Main-process replacement authority, rechecked after the SDK handshake. */
  assertAuthorized?: () => void;
}

type ModelInfo = Awaited<ReturnType<CopilotClient['listModels']>>[number];

type SwitchOptions = NonNullable<Parameters<CopilotSession['switchModel']>[1]>;
type SwitchResult = Awaited<ReturnType<CopilotSession['switchModel']>>;
interface ModelSelection {
  modelId: string;
  effort?: string;
  autoTier?: SwitchOptions['autoTier'];
  warning?: string;
}

interface ModelSwitchAttempt {
  stopped: Deferred<void>;
  compaction?: 'running' | 'failed';
}

type SlashCommandInfo = Awaited<ReturnType<CopilotSession['rpc']['commands']['list']>>['commands'][number];
type UserInputHandler = NonNullable<NonNullable<SessionOptionsBase['interaction']>['onUserInputRequest']>;
type UserInputRequest = Parameters<UserInputHandler>[0];
type SandboxState = Extract<SessionEvent, { type: 'session.sandbox_state_changed' }>['data'];
type UserInputResponse = Awaited<ReturnType<UserInputHandler>>;

type Log = (level: 'debug' | 'info' | 'warn' | 'error', message: string, meta?: Record<string, unknown>) => void;

const PROVIDER = 'copilot-cli';

/** `start()` can hang forever on a CLI that never answers. Cold handshakes took 0.8 to 5.9 s. */
export const COPILOT_PROBE_TIMEOUT_MS = 15_000;
/** Connecting and opening a session also loads the user's MCP servers. */
const START_TIMEOUT_MS = 60_000;
const CLOSE_GRACE_MS = 5_000;
const MODEL_LIST_TIMEOUT_MS = 15_000;
const MODEL_SWITCH_TIMEOUT_MS = 120_000;
/** An unattended card must not keep the runtime waiting for input forever. */
const MODEL_DECISION_TIMEOUT_MS = 5 * 60_000;

/**
 * The most tools a start that loads every tool sends up front (#3615). At or
 * under this total (the CLI's own tools included) the runtime sends them all
 * and offers no tool search. Over it, the runtime defers every MCP tool behind
 * its search, all or nothing, as it does for any session: the omission #3615
 * describes comes back, so the session hides tools to fit (copilotCeilingExclusions,
 * #3641). OpenAI-style APIs take at most 128 tools per request;
 * this leaves room for tool_search_tool and anything added outside the count.
 */
export const COPILOT_EAGER_TOOL_CEILING = 120;

/** The Clubhouse bridge's key among a session's MCP servers (chat-spawn mcpHttpEndpoints). */
const CLUBHOUSE_MCP_SERVER = 'clubhouse';

type CopilotToolEntry = Pick<CurrentToolMetadata, 'name' | 'mcpServerName' | 'mcpToolName'>;

/** A tool's bare MCP name on the Clubhouse bridge. */
const clubhouseBareName = (t: CopilotToolEntry) => t.mcpToolName ?? t.name.replace(/^clubhouse-/, '');

/**
 * Which Clubhouse tools a start that loads every tool hides so the session
 * fits the ceiling (#3641), by the runtime's model-facing name. Over the
 * ceiling the runtime defers every MCP tool, and its search leaves out tools
 * already loaded (#3615), so the Dispatcher loses its own tools. Hiding some
 * of the rest keeps everything else offered up front instead.
 *
 * `tools` is the whole catalog: what the session offers plus what it already
 * hides. Only Clubhouse tools outside the core set (isDispatcherCoreTool) are
 * hidden: first those the Dispatcher's instructions and skills never mention,
 * then the mentioned ones, each the most recently listed first. The user's own
 * MCP servers and the CLI's tools never are. At or under the ceiling nothing
 * is, and nothing is when hiding can't make it fit (`fits` false): hidden
 * tools can't even be searched, so the runtime's search over everything is
 * better then. Every tool keeps its MCP path, so its approval is unchanged.
 */
export function copilotCeilingExclusions(
  tools: readonly CopilotToolEntry[],
  ceiling = COPILOT_EAGER_TOOL_CEILING,
): { total: number; exclude: string[]; fits: boolean } {
  // The list holds tool_search_tool once search is back; the ceiling counts the rest.
  const counted = tools.filter((t) => t.name !== 'tool_search_tool');
  const over = counted.length - ceiling;
  if (over <= 0) return { total: counted.length, exclude: [], fits: true };
  const spare = counted.filter((t) => t.mcpServerName === CLUBHOUSE_MCP_SERVER && !isDispatcherCoreTool(clubhouseBareName(t))).reverse();
  if (spare.length < over) return { total: counted.length, exclude: [], fits: false };
  const ranked = [
    ...spare.filter((t) => !DISPATCHER_MENTIONED_TOOLS.has(clubhouseBareName(t))),
    ...spare.filter((t) => DISPATCHER_MENTIONED_TOOLS.has(clubhouseBareName(t))),
  ];
  return { total: counted.length, exclude: ranked.slice(0, over).map((t) => t.name), fits: true };
}

/** How long a start, or a message, waits for the session's tools to fit before going ahead anyway. */
const TOOL_FIT_TIMEOUT_MS = 10_000;

const LOGIN_MESSAGE = 'Not logged in to Copilot. Run copilot and use /login.';
const LOGIN_HINT = 'Run copilot and use /login';

/**
 * Credits stay out until confirmed on a real login, so usage is tokens only
 * (docs/copilot-sdk-driver.md "Features"). There is no Auto level: Copilot's
 * autopilot keeps going on its own, which isn't what Auto means elsewhere.
 */
export const COPILOT_SDK_CAPABILITIES: ChatCapabilities = Object.freeze({
  ...MINIMAL_CHAT_CAPABILITIES,
  steer: true,
  queue: 'native',
  interrupt: true,
  resume: 'native',
  planApproval: true,
  questions: true,
  subagents: 'full',
  usage: 'tokens',
  images: true,
  slashCommands: true,
  modelSwitch: 'live',
  effortSwitch: 'live',
  liveLevels: ['plan', 'ask', 'auto_edit', 'full_access'],
  // A reject with feedback lets the model continue; updatedInput has no equivalent.
  permissionExtras: { denyMessage: true, updatedInput: false },
}) as ChatCapabilities;

const LEVEL_NAMES: Partial<Record<PermissionLevel, string>> = { plan: 'Plan', ask: 'Agent', auto_edit: 'Agent, allow edits', full_access: 'Agent, allow all' };

const ignore = (): void => undefined;

/** `work`, or an rpc_timeout naming `what` when it takes longer than `ms`. */
function within<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  return withTimeout(work, ms, () => new CopilotLaunchError(`${what} did not finish within ${ms}ms`, 'rpc_timeout'));
}

/** Rejects when the CLI exits, so a request on a dead connection can't wait out its timeout. */
function untilExit(server: CopilotServer): Promise<never> {
  return server.exited.then(() => {
    const tail = server.stderrTail();
    throw new CopilotLaunchError(`Copilot exited${tail ? `: ${tail}` : ''}`, 'process_exited');
  });
}

/** How long a tier catalog read may take, for the server's start and for models.list. */
const TIER_CATALOG_TIMEOUT_MS = 8_000;

async function connect(server: CopilotServer): Promise<CopilotClient> {
  const { CopilotClient, RuntimeConnection } = await loadCopilotSdk();
  const client = new CopilotClient({
    runtime: RuntimeConnection.forTcp(server.host, server.port, { connectionToken: server.connectionToken }),
    mode: 'coding-agent',
    // No observability.logLevel: SDK 2.0.2 refuses runtime startup options on an
    // attached (TCP) runtime. On TCP it only ever gated the SDK's own debug output,
    // which is off when unset, and the CLI we launch takes its log level from its args.
  });
  markFailedCopilotWritesFromStart(client);
  try {
    await client.start();
  } catch (error) {
    // connect() has not returned, so the caller cannot yet clean up this client.
    await client.forceStop().catch(ignore);
    throw error;
  }
  // In case a future SDK connects some other way.
  markFailedCopilotWrites(client);
  return client;
}

function probeErrorCode(err: unknown): NonNullable<ChatDriverProbe['errorCode']> {
  if (err instanceof CopilotLaunchError) return err.code;
  const message = err instanceof Error ? err.message : String(err);
  if (/protocol version/i.test(message)) return 'protocol_error';
  if (/exited/i.test(message)) return 'process_exited';
  return 'unknown';
}

/**
 * The session's MCP servers. The Clubhouse bridge goes over HTTP with its nonce
 * header, resolved from `env` so it stays out of the config; stdio servers go
 * as they are. Copilot takes both here (over ACP it refused stdio, #2240).
 */
export function toSdkMcpServers(
  servers: Record<string, unknown> | undefined,
  env: Record<string, string | undefined> | undefined,
  endpoints: Record<string, McpHttpEndpoint> | undefined,
): { servers: Record<string, MCPServerConfig>; skipped: string[] } {
  const out: Record<string, MCPServerConfig> = {};
  const skipped: string[] = [];
  const stringMap = (v: unknown): Record<string, string> | undefined => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, val]) => [k, String(val)]));
  };
  for (const [name, raw] of Object.entries(servers ?? {})) {
    const s = raw as Record<string, unknown> | null;
    const endpoint = endpoints?.[name];
    const headers: Record<string, string> = {};
    const resolved = endpoint && Object.entries(endpoint.headersFromEnv ?? {}).every(([header, envName]) => {
      const value = env?.[envName];
      if (value) headers[header] = value;
      return !!value;
    });
    if (endpoint && resolved) {
      out[name] = { type: 'http', url: endpoint.url, headers, tools: ['*'] };
    } else if (s && typeof s.command === 'string') {
      const forwarded = Array.isArray(s.env_vars)
        ? Object.fromEntries(s.env_vars.flatMap((n) => (typeof n === 'string' && typeof env?.[n] === 'string' ? [[n, env[n] as string]] : [])))
        : {};
      out[name] = { type: 'stdio', command: s.command, args: Array.isArray(s.args) ? s.args.map(String) : [], env: { ...stringMap(s.env), ...forwarded }, tools: ['*'] };
    } else if (s && typeof s.url === 'string') {
      out[name] = { type: s.type === 'sse' ? 'sse' : 'http', url: s.url, headers: stringMap(s.headers), tools: ['*'] };
    } else {
      skipped.push(name);
    }
  }
  return { servers: out, skipped };
}

/** An open approval: `answer` throws on an option it doesn't have, `cancel` says no without a person. */
interface PendingApproval {
  answer(optionId: string, message: string | undefined): void;
  cancel(): void;
}

const PLAN_OPTION_APPROVE = 'approve';
const PLAN_OPTION_REJECT = 'reject';
/** The one question an `ask_user` call carries. */
const QUESTION_ID = 'answer';
const ELICIT_OPTION_ACCEPT = 'accept';
const ELICIT_OPTION_DECLINE = 'decline';

/**
 * Commands the composer doesn't offer, and that a message doesn't run. They
 * change access from inside the CLI, where the level menu can't see it. The menu
 * is the way to change access here, and Auto has no equivalent (see capabilities).
 */
const HIDDEN_COMMANDS: ReadonlySet<string> = new Set(['allow-all', 'permissions', 'autopilot']);
const COMMAND_LIST_TIMEOUT_MS = 15_000;

/** `/name rest` from a message, when the whole message starts with one. */
export function parseSlashCommand(text: string): { name: string; input?: string } | undefined {
  const m = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  return m ? { name: m[1], ...(m[2]?.trim() && { input: m[2].trim() }) } : undefined;
}

/**
 * What approving a plan continues as. The CLI offers autopilot among the
 * actions: approving a plan never turns it on.
 */
export function copilotPlanAction(request: Pick<ExitPlanModeRequest, 'actions' | 'recommendedAction'>): string | undefined {
  const safe = (action: string | undefined) => (action && !action.startsWith('autopilot') ? action : undefined);
  return request.actions.includes('interactive') ? 'interactive' : safe(request.recommendedAction) ?? request.actions.find((a) => safe(a));
}

function mcpStatus(status: string | undefined): ChatMcpServerStatus {
  switch (status) {
    case 'connected': return 'connected';
    case 'pending': return 'pending';
    case 'needs-auth': return 'needs_auth';
    case 'failed': return 'failed';
    case 'disabled': case 'stopped': case 'not_configured': return 'disabled';
    default: return 'unknown';
  }
}

async function imageAttachment(block: ImageBlock): Promise<NonNullable<MessageOptions['attachments']>[number]> {
  return { type: 'blob', data: await imageData(block, 'Copilot'), mimeType: block.mimeType };
}

/** The model's own status line to the CLI, not a step of the work. */
const HIDDEN_TOOLS: ReadonlySet<string> = new Set(['report_intent']);

/** Kinds that only occur inside a turn: one arriving while idle means the CLI started a turn on its own. */
const TURN_OPENING_EVENTS: ReadonlySet<string> = new Set([
  'assistant.message_delta', 'assistant.message', 'assistant.reasoning_delta', 'assistant.reasoning', 'tool.execution_start',
]);

/** How many subagents' ids are remembered, for events that name only the agent (#4486). */
const MAX_REMEMBERED_AGENTS = 256;

/**
 * One chat session over the SDK, translated to the shared chat contract.
 * Note `assistant.turn_start` and `turn_end` mark model rounds, not user turns:
 * a contract turn ends on `session.idle`.
 */
export class CopilotSdkChatSession implements ChatDriverSession {
  readonly capabilities = COPILOT_SDK_CAPABILITIES;
  resumeFallback: 'not_found' | undefined;
  private readonly queue = new AsyncQueue<ChatEventDraft>();
  private readonly pending = new Map<string, PendingApproval>();
  private readonly pendingQuestions = new Map<string, { answer: (answers: ChatQuestionAnswers) => void; cancel: () => void }>();
  /** Commands by name and alias. */
  private commands = new Map<string, SlashCommandInfo>();
  private commandsLoaded: Promise<void> = Promise.resolve();
  /** The system prompt that came ahead of a first message that was a command. It goes with the next prompt instead. */
  private heldPreamble: string | undefined;
  /** Calls in progress, for the result's arguments and to tie a handler's request to its call. */
  private readonly tools = new Map<string, { name: string; args: unknown; parent?: string; fromSubagent?: boolean }>();
  /** Subagent's `agentId` → the tool call that started it, which is its id in the contract. */
  private readonly agents = new Map<string, string>();
  /** Sends by the message id the SDK gave them, until their user.message shows the agent read them. */
  private readonly unread = new UnreadInputs();
  private sdk: CopilotSession | undefined;
  private level: PermissionLevel;
  /** What approving a plan returns to. */
  private actingLevel: PermissionLevel = 'ask';
  private sandbox?: { incarnation: number; revision: number; seen: string };
  private model: string | undefined;
  /** Invalidates late command results and preflights after interrupt or a newer model report. */
  private switchVersion = 0;
  private switchInFlight?: ModelSwitchAttempt;
  private pendingSwitch?: { requestId: string; selection: ModelSelection };
  private readonly decisionExpiry = pendingCall(() => {
    this.cancelModelQuestion();
    this.push({ type: 'notice', data: { level: 'info', code: 'model_switch_expired', message: 'Kept the current model. Choose the model again to retry.' } });
  });
  private provider: CopilotEnvProvider | undefined;
  private readonly providerModels = new Set<string>();
  private effort: string | undefined;
  private models: ModelInfo[] = [];
  private mcpReported = '';
  private skillsReported = '';
  /** A start that loads every tool has said it went over the ceiling (#3615). */
  private ceilingReported = false;
  /** Clubhouse tools this session hides to fit the ceiling (#3641), as the runtime listed them. */
  private ceilingHidden: CopilotToolEntry[] = [];
  /** The tool list after the last fit: the next fit runs only when it changes. */
  private ceilingSeen: string | undefined;
  /** Fits run one at a time. */
  private ceilingWork: Promise<void> = Promise.resolve();
  /** The runtime refused to change the session's exclusions; the old ceiling behaviour stands. */
  private ceilingCannotHide = false;
  /** The exclusions the session started with, kept under ours. */
  private baseExcludedTools: string[] = [];
  private turn = 0;
  private turnRunning = false;
  private interrupting = false;
  private closing = false;
  private finished = false;
  /** The CLI exited; set before the driver closes its own turn and requests. */
  private exited = false;
  private nextRequest = 0;
  /** In every request id, so a later run of the same session never repeats one. */
  private readonly requestTag = randomUUID();
  private turnTokens: TokenUsage | undefined;
  private sessionTokens: TokenUsage | undefined;
  private context: { used: number; size: number } | undefined;

  private readonly log: Log;

  constructor(
    private readonly client: CopilotClient,
    private readonly server: CopilotServer,
    private readonly opts: CopilotChatStartOptions,
    log: Log,
    private readonly overrides: Partial<SessionOptionsBase> = {},
    private readonly logRedactor = new LogRedactor(),
    private readonly defaults: Partial<SessionOptionsBase> = {},
  ) {
    this.logRedactor.remember(opts);
    this.logRedactor.startRun();
    this.log = (level, message, meta) => meta ? log(level, message, this.logRedactor.meta(meta)) : log(level, message);
    // Auto has no equivalent, so it asks first: never more access than asked for.
    this.level = COPILOT_SDK_CAPABILITIES.liveLevels.includes(opts.level) ? opts.level : 'ask';
    if (this.level !== 'plan') this.actingLevel = this.level;
    void server.exited.then(() => this.onExit());
  }

  get nativeSessionId(): string | undefined {
    return this.sdk?.sessionId ?? this.opts.resumeNativeSessionId;
  }

  get events(): AsyncIterable<ChatEventDraft> {
    return this.queue;
  }

  /** Create or resume the native session, then report what it started with. */
  async open(cliVersion: string | undefined): Promise<void> {
    const env = copilotChildEnv(this.opts.env);
    const { servers, skipped } = toSdkMcpServers(this.opts.mcpServers, env, this.opts.mcpHttpEndpoints);
    if (skipped.length) this.log('warn', 'MCP servers not expressible over the Copilot SDK', { skipped });
    const provider = copilotProviderFromEnv(env);
    const saved = this.opts.model && this.opts.model !== 'default' ? this.opts.model : undefined;
    // Saved model first, as `--model` beats COPILOT_MODEL in the CLI.
    const model = saved ?? env.COPILOT_MODEL ?? provider?.modelId;
    if (provider && !model) throw new Error('A Copilot provider (COPILOT_PROVIDER_BASE_URL) needs a model. Set COPILOT_MODEL, or choose a model for the agent.');
    this.provider = provider;
    if (provider && model) this.providerModels.add(copilotProviderModel(provider, model).id);
    const config: SessionOptionsBase = {
      ...this.defaults,
      clientName: 'Clubhouse',
      events: { streaming: true, onEvent: (event) => this.onEvent(event) },
      workingDirectory: this.opts.cwd,
      // Off by default in the SDK. Without it the session ignores the user's own
      // instructions, skills and MCP config, which Terminal loads.
      enableConfigDiscovery: true,
      // Tool search leaves out tools the session already loaded (#3615), so a
      // start that loads every tool raises the point where it starts, without
      // turning it on: a BYOK model keeps the runtime's own default.
      ...(this.opts.loadAllTools && { tools: { ...this.defaults.tools, search: { ...this.defaults.tools?.search, deferThreshold: COPILOT_EAGER_TOOL_CEILING } } }),
      ...(model && { model }),
      inference: {
        ...this.defaults.inference,
        ...(this.opts.contextWindow && { contextTier: this.opts.contextWindow as NonNullable<SessionOptionsBase['inference']>['contextTier'] }),
        ...(provider && model && copilotProviderInference(provider, model)),
      },
      ...(provider && { github: { ...this.defaults.github, capi: { enabled: false } } }),
      ...(Object.keys(servers).length && { mcp: { ...this.defaults.mcp, servers } }),
      permissions: { onRequest: (request) => this.onPermission(request) },
      interaction: {
        onUserInputRequest: (request) => this.onQuestion(request),
        onExitPlanModeRequest: (request) => this.onPlan(request),
        onElicitationRequest: (context) => this.onElicitation(context),
      },
      ...this.overrides,
    };
    if (this.opts.copilotDisabledMcpServers) {
      // CLI launch flags alone do not carry into every SDK session.
      config.mcp = {
        ...config.mcp,
        disabledServers: [...new Set([...(config.mcp?.disabledServers ?? []), ...this.opts.copilotDisabledMcpServers])],
      };
    }
    const excluded = config.tools?.excludedTools;
    this.baseExcludedTools = !excluded ? [] : 'toArray' in excluded ? excluded.toArray() : [...excluded];
    const resumeId = this.opts.resumeNativeSessionId;
    if (resumeId) {
      try {
        this.sdk = await this.client.resumeSession(resumeId, config);
      } catch (err) {
        if (!/not found/i.test((err as Error).message)) throw err;
        this.log('warn', 'Native session not found; starting a new one', { sessionId: resumeId });
        this.push({ type: 'notice', data: { level: 'info', code: 'resume_unavailable', message: 'The agent no longer has this session, so it continues in a new one without the earlier context.' } });
        this.resumeFallback = 'not_found';
      }
    }
    if (this.sdk == null) {
      this.opts.assertAuthorized?.();
      this.sdk = await this.client.createSession(config);
    }
    // Always sent, even if it looks right: a session opened on another driver or
    // an earlier process can be in any mode, and stale values cost us #2174.
    await this.sdk.rpc.mode.set({ mode: this.level === 'plan' ? 'plan' : 'interactive' }).catch((err: Error) => this.log('warn', 'Could not set the session mode', { error: err.message }));
    // On resume the configured target and the session's active model can differ.
    // Keep the latter while an effort change is awaiting a compaction decision.
    this.model = model;
    if (!model || this.opts.effort) {
      const current = await within(this.sdk.rpc.model.getCurrent(), MODEL_LIST_TIMEOUT_MS, 'Reading the current model').catch((err: Error): undefined => {
        this.log('warn', 'Could not read the current model', { error: err.message });
        return undefined;
      });
      this.model = current?.modelId ?? this.model;
      this.effort = current?.reasoningEffort;
    }
    const target = model ?? this.model;
    if (this.opts.effort && target) {
      // The event pump only starts after open returns. Await the SDK preflight,
      // never the person's answer to the resulting session-scoped question.
      await this.switchModel({ modelId: target, effort: this.opts.effort }).catch((err: Error) => {
        this.log('warn', 'Effort not applied', { error: err.message });
        this.push({ type: 'notice', data: { level: 'warn', code: 'effort_not_applied', message: `Could not apply the saved effort: ${err.message}` } });
      });
    } else if (this.opts.effort) {
      this.push({ type: 'notice', data: { level: 'warn', code: 'effort_not_applied', message: 'Could not apply the saved effort because Copilot did not report an active model.' } });
    }
    this.push({
      type: 'session_info',
      data: {
        contextRequest: { provider: 'copilot-cli', operation: resumeId && !this.resumeFallback ? 'resume' : 'create', model: config.model ?? null, configuredModel: this.opts.model ?? null, tier: config.inference?.contextTier ?? null },
        nativeSessionId: this.sdk.sessionId,
        ...(cliVersion && { cliVersion }),
        ...(this.model && { model: this.model }),
        ...(this.effort && { effort: this.effort }),
        levelNames: LEVEL_NAMES,
      },
    });
    if (this.level !== this.opts.level) {
      this.push({ type: 'mode_changed', data: { level: this.level, nativeMode: 'interactive' } });
      this.push({ type: 'notice', data: { level: 'info', code: 'level_unavailable', message: 'The Copilot SDK driver has no Auto level, so this session asks first.' } });
    }
    this.log('info', 'Copilot SDK session opened', {
      agentId: this.opts.agentId,
      nativeSessionId: this.sdk.sessionId,
      cliVersion,
      level: this.level,
      requestedLevel: this.opts.level,
      model,
      resumed: !!resumeId && !this.resumeFallback,
      resumeFallback: this.resumeFallback,
      mcpServers: Object.keys(servers),
      ownProvider: !!provider,
    });
    this.push({
      type: 'notice',
      data: { level: 'info', code: 'copilot_sdk_active', message: `This chat runs on the Copilot SDK driver${cliVersion ? ` with Copilot CLI ${cliVersion}` : ''}.` },
    });
    void this.loadModels();
    this.commandsLoaded = this.loadCommands();
    // The first message must not reach the model over the ceiling: build the
    // tool list now, and fit it, before the start returns.
    if (this.opts.loadAllTools) {
      const sdk = this.sdk;
      await within(Promise.resolve().then(() => sdk.rpc.tools.initializeAndValidate()), TOOL_FIT_TIMEOUT_MS, 'Initializing tools').catch(() => {
        // telemetry-exempt: the fit below and after each turn retries once tools exist.
      });
      await this.fitSettled(this.fitToolCeiling());
    }
  }

  /** Waits for a fit, bounded: neither a start nor a message waits on a stuck runtime. */
  private async fitSettled(fit: Promise<void>): Promise<void> {
    if (!this.opts.loadAllTools) return;
    await within(fit, TOOL_FIT_TIMEOUT_MS, 'Fitting tools').catch(() => {
      // telemetry-exempt: the start or the message goes ahead; the next turn fits again.
    });
  }

  /** What the composer offers: Copilot's own command list, less the commands that change access. */
  private async loadCommands(): Promise<void> {
    let listed: SlashCommandInfo[];
    try {
      ({ commands: listed } = await within(this.requireSession().rpc.commands.list(), COMMAND_LIST_TIMEOUT_MS, 'Listing commands'));
    } catch (err) {
      tel.exception(Object.assign(new Error('copilot_commands_read_failed'), { stack: undefined }), { origin: 'main', handled: true });
      this.log('warn', 'Could not list Copilot commands', { error: err instanceof Error ? err.message : String(err) });
      return;
    }
    const usable = listed.filter((c) => !HIDDEN_COMMANDS.has(c.name));
    this.commands = new Map(usable.flatMap((c) => [c.name, ...(c.aliases ?? [])].map((n): [string, SlashCommandInfo] => [n, c])));
    this.push({
      type: 'commands_available',
      data: {
        commands: usable.map((c) => ({
          name: c.name,
          description: c.description,
          ...(c.input?.hint && { inputHint: c.input.hint }),
          // Only a message that starts with one runs it (send). Anywhere else it's text for the model.
          startOnly: true,
        })),
      },
    });
  }

  /**
   * Keep a start that loads every tool at or under the ceiling (#3641): when
   * the session's tools go over it, hide Clubhouse tools outside the core set
   * until they fit (copilotCeilingExclusions), and show them again when there
   * is room. Runs after the session opens, after each turn and when the
   * runtime's tools change, as a connected agent waking adds tools. Nothing
   * changes at or under the ceiling. Once per session, says when even that
   * isn't enough, so the runtime's search is back. Counts only: no tool names.
   */
  private fitToolCeiling(): Promise<void> {
    if (!this.opts.loadAllTools) return Promise.resolve();
    this.ceilingWork = this.ceilingWork.then(() => this.fitToolCeilingOnce()).catch(() => {
      // telemetry-exempt: the next turn fits again.
    });
    return this.ceilingWork;
  }

  private async fitToolCeilingOnce(): Promise<void> {
    const sdk = this.sdk;
    if (!sdk || this.isClosed()) return;
    // Null means the runtime hasn't built the session's tools yet: unknown, not empty.
    const read = async (): Promise<CopilotToolEntry[] | undefined> => {
      try {
        return (await sdk.rpc.tools.getCurrentMetadata()).tools ?? undefined;
      } catch {
        // telemetry-exempt: the next turn checks again.
        return undefined;
      }
    };
    const seen = (tools: readonly CopilotToolEntry[]) => tools.map((t) => t.name).filter((n) => n !== 'tool_search_tool').sort().join('\n');
    const visible = await read();
    if (!visible || seen(visible) === this.ceilingSeen) return;
    // The whole catalog: what the session offers, and what it hides now.
    const shown = new Set(visible.map((t) => t.name));
    const catalog = [...visible, ...this.ceilingHidden.filter((t) => !shown.has(t.name))];
    const { total, exclude, fits } = copilotCeilingExclusions(catalog);
    const hidden = new Set(exclude);
    const next = catalog.filter((t) => hidden.has(t.name));
    const same = next.length === this.ceilingHidden.length && next.every((t) => this.ceilingHidden.some((h) => h.name === t.name));
    // A runtime that refused once isn't asked again; the session stays over the ceiling.
    let refused = this.ceilingCannotHide && !same;
    // One update from one state to the next: never everything shown in between.
    if (!same && !this.ceilingCannotHide) {
      if (await this.hideForCeiling(sdk, next)) {
        if (next.length) {
          this.log('info', 'Hid Clubhouse tools outside the Dispatcher\'s core set to stay within the ceiling (#3641)', {
            agentId: this.opts.agentId,
            total,
            hidden: next.length,
            ceiling: COPILOT_EAGER_TOOL_CEILING,
          });
        }
      } else {
        refused = true;
      }
    }
    const after = !same && !refused ? await read() : visible;
    this.ceilingSeen = seen(after ?? catalog.filter((t) => !hidden.has(t.name)));
    if ((fits && !refused) || total <= COPILOT_EAGER_TOOL_CEILING || this.ceilingReported) return;
    this.ceilingReported = true;
    this.log('warn', 'More tools than the ceiling for loading every tool; tool search is back (#3615, #3641)', {
      agentId: this.opts.agentId,
      total,
      ceiling: COPILOT_EAGER_TOOL_CEILING,
      ...(refused && { hidingRefused: true }),
    });
  }

  /**
   * Replace the Clubhouse tools this session hides, keeping the exclusions it
   * started with. False when the runtime refuses: from then on the session
   * hides nothing more, as before #3641 (the caller says so once).
   */
  private async hideForCeiling(sdk: CopilotSession, tools: CopilotToolEntry[]): Promise<boolean> {
    try {
      await sdk.rpc.options.update({ tools: { excludedTools: [...this.baseExcludedTools, ...tools.map((t) => `mcp:${t.name}`)] } });
    } catch {
      // telemetry-exempt: reported once, by count, as the ceiling warning.
      this.ceilingCannotHide = true;
      return false;
    }
    this.ceilingHidden = tools;
    return true;
  }

  /** The model menu. It needs a real login, so it's best-effort and never holds a start up. */
  private async loadModels(): Promise<void> {
    try {
      this.models = await within(this.client.listModels(), MODEL_LIST_TIMEOUT_MS, 'Listing models');
    } catch (err) {
      tel.exception(Object.assign(new Error('copilot_models_read_failed'), { stack: undefined }), { origin: 'main', handled: true });
      this.log('info', 'Could not list Copilot models', { error: err instanceof Error ? err.message : String(err) });
      return;
    }
    this.push({
      type: 'session_info',
      data: {
        models: this.models.map((m) => ({
          id: m.id,
          label: m.name || m.id,
          ...(m.billing?.multiplier !== undefined && { costHint: `${m.billing.multiplier}x` }),
        })),
        efforts: this.effortsOf(this.model),
      },
    });
  }

  private effortsOf(model: string | undefined): string[] {
    return this.models.find((m) => m.id === model)?.supportedReasoningEfforts ?? [];
  }

  async send(content: ContentBlock[], delivery: MessageDelivery, beforeInput?: () => void, options?: ChatDriverSendOptions): Promise<MessageDelivery> {
    const attemptId = options?.attemptId;
    this.logRedactor.remember(content);
    const command = await this.commandIn(content);
    if (command) {
      try { beforeInput?.(); } catch (err) { throw toPreWriteError(err, 'before_input_refused', attemptId); }
      if ('hidden' in command) {
        this.push({ type: 'notice', data: { level: 'info', code: 'command_hidden', message: `/${command.hidden} changes access from inside the CLI. Use the level menu here, or the Terminal view.` } });
        options?.onLocalOnly?.('command_hidden');
        return delivery;
      }
      if (this.turnRunning && !command.info.allowDuringAgentExecution) {
        this.push({ type: 'notice', data: { level: 'warn', code: 'command_busy', message: `/${command.info.name} can't run during a turn. Send it again when the turn ends.` } }, true);
        options?.onLocalOnly?.('command_busy');
        return delivery;
      }
      if (this.isClosed()) {
        throw refusedBeforeWrite('The Copilot session is closed', 'session_not_open', attemptId);
      }
      try { this.requireSession(); } catch (err) { throw toPreWriteError(err, 'session_not_open', attemptId); }
      if (command.preamble) this.heldPreamble = command.preamble;
      const ownsTurn = !this.turnRunning;
      if (ownsTurn) this.beginTurn('prompt');
      options?.onHandoffEntered?.();
      // Not awaited: a command can take as long as a turn (/compact, a skill),
      // and the runtime records the user's message only once send returns.
      void this.runCommand(command.info, command.input, ownsTurn);
      return ownsTurn ? 'prompt' : delivery;
    }
    const { text, images } = await textAndImages(content, imageAttachment, attemptId);
    const prompt = this.heldPreamble ? `${this.heldPreamble}\n${text}` : text;
    const attachments = images.length ? { attachments: images } : {};
    // A turn about to start waits for a fit under way, ahead of the input fence below.
    if (!this.turnRunning) await this.fitSettled(this.ceilingWork);
    try { beforeInput?.(); } catch (err) { throw toPreWriteError(err, 'before_input_refused', attemptId); }
    if (this.isClosed()) {
      throw refusedBeforeWrite('The Copilot session is closed', 'session_not_open', attemptId);
    }
    let session: CopilotSession;
    try { session = this.requireSession(); } catch (err) { throw toPreWriteError(err, 'session_not_open', attemptId); }
    this.heldPreamble = undefined;
    if (this.turnRunning) {
      // 'immediate' reaches the next model request of this run; 'enqueue' waits for it to finish.
      const actual: MessageDelivery = delivery === 'queued' ? 'queued' : 'steer';
      options?.onHandoffEntered?.();
      const messageId = await session.send({ prompt, ...attachments, mode: actual === 'queued' ? 'enqueue' : 'immediate' });
      if (options?.onAcknowledged) this.unread.expect(messageId, options.onAcknowledged);
      return actual;
    }
    // Idle: whatever was asked, the message starts a turn.
    this.beginTurn('prompt');
    options?.onHandoffEntered?.();
    try {
      const messageId = await session.send({ prompt, ...attachments });
      if (options?.onAcknowledged) this.unread.expect(messageId, options.onAcknowledged);
    } catch (err) {
      this.endTurn('error');
      throw err;
    }
    return 'prompt';
  }

  /**
   * The command a message runs, if it is one. The CLI takes a command only
   * through commands.invoke: sent as a message, it reaches the model as text.
   * Anything not listed stays text too, so a message like "/tmp is full" still works.
   */
  private async commandIn(content: ContentBlock[]): Promise<{ info: SlashCommandInfo; input?: string; preamble?: string } | { hidden: string } | undefined> {
    if (!content.length || content.some((b) => b.type !== 'text')) return undefined;
    const texts = content.map((b) => (b.type === 'text' ? b.text : ''));
    const parsed = parseSlashCommand(texts[texts.length - 1]);
    if (!parsed) return undefined;
    if (HIDDEN_COMMANDS.has(parsed.name)) return { hidden: parsed.name };
    await this.commandsLoaded;
    const info = this.commands.get(parsed.name);
    if (!info) return undefined;
    // The runtime puts the system prompt ahead of a first message, as its own block.
    const preamble = texts.length > 1 ? texts.slice(0, -1).join('\n') : undefined;
    return { info, ...(parsed.input && { input: parsed.input }), ...(preamble && { preamble }) };
  }

  private async runCommand(info: SlashCommandInfo, input: string | undefined, ownsTurn: boolean): Promise<void> {
    let continues = false;
    const version = this.switchVersion;
    const turn = this.turn;
    const say = (text: string) => this.push({ type: 'agent_message', data: { messageId: `command-${++this.nextRequest}`, text } }, true);
    try {
      const session = this.requireSession();
      const result = await session.rpc.commands.invoke({ name: info.name, ...(input && { input }) });
      switch (result.kind) {
        case 'text':
          say(result.text);
          break;
        case 'completed':
          if (result.message) say(result.message);
          break;
        case 'agent-prompt': {
          if (result.notice) this.push({ type: 'notice', data: { level: 'info', code: 'command_notice', message: result.notice } }, true);
          if (result.mode) await session.rpc.mode.set({ mode: result.mode });
          const prompt = this.heldPreamble ? `${this.heldPreamble}\n${result.prompt}` : result.prompt;
          this.heldPreamble = undefined;
          this.logRedactor.rememberText(prompt);
          await session.send({ prompt, displayPrompt: result.displayPrompt, ...(ownsTurn ? {} : { mode: 'immediate' as const }) });
          // The turn now runs like any other, and ends on session.idle.
          continues = true;
          break;
        }
        case 'select-subcommand':
          say([`${result.title}:`, ...result.options.map((o) => `- \`/${result.command} ${o.name}\`: ${o.description}`)].join('\n'));
          break;
        case 'add-timeline-entry':
          say(result.entry.text);
          break;
        case 'set-model':
          if (version === this.switchVersion && !this.interrupting) {
            await this.switchModel({ modelId: result.model, effort: result.reasoningEffort, autoTier: result.autoTier, warning: result.warning });
          }
          break;
        case 'set-plan-model':
          say(result.message);
          break;
        default:
          // A picker the CLI would draw in its own UI (show-dialog, and any kind newer than this SDK).
          this.push({ type: 'notice', data: { level: 'info', code: 'command_needs_cli', message: `/${info.name} opens something only the Terminal view can show.${info.name === 'model' ? ' Use the model menu here.' : ''}` } }, true);
      }
    } catch (err) {
      // The CLI's own words: "Nothing to compact." isn't a failed turn.
      const message = err instanceof Error ? err.message.replace(/^Request \S+ failed with message: /, '') : String(err);
      tel.exception(Object.assign(new Error('copilot_command_failed'), { stack: undefined }), { origin: 'main', handled: true });
      this.log('warn', 'Copilot command failed', { command: info.name, error: message });
      this.push({ type: 'notice', data: { level: 'warn', code: 'command_failed', message: `/${info.name}: ${message}` } }, true);
    }
    if (ownsTurn && !continues && turn === this.turn) this.endTurn(this.interrupting ? 'cancelled' : 'end_turn');
  }

  isClosed(): boolean {
    return this.exited || this.finished;
  }

  async interrupt(): Promise<void> {
    if (this.turnRunning) this.interrupting = true;
    this.settlePending();
    await this.requireSession().abort();
  }

  async respondPermission(requestId: string, optionId: string, extras?: PermissionResponseExtras): Promise<void> {
    const pending = this.pending.get(requestId);
    if (!pending) throw new Error(`No pending Copilot permission request ${requestId}`);
    pending.answer(optionId, extras?.message);
    this.pending.delete(requestId);
    const denied = optionId === COPILOT_OPTION_DENY || optionId === PLAN_OPTION_REJECT;
    this.push({ type: 'permission_resolved', data: { requestId, optionId, decision: denied ? 'deny' : 'allow', by: 'user' } }, true);
  }

  async answerQuestion(requestId: string, answers: ChatQuestionAnswers): Promise<void> {
    if (this.pendingSwitch?.requestId === requestId) {
      const decision = answers.decision;
      if (Object.keys(answers).length !== 1 || (decision !== 'compact' && decision !== 'cancel')) {
        throw new Error('Choose whether to compact and switch or keep the current model.');
      }
      const { selection } = this.pendingSwitch;
      this.pendingSwitch = undefined;
      this.decisionExpiry.clear();
      this.push({ type: 'question_resolved', data: { requestId, answers } });
      await this.switchModel(selection, decision);
      return;
    }
    const pending = this.pendingQuestions.get(requestId);
    if (!pending) throw new Error(`No pending Copilot question ${requestId}`);
    // A form refuses an answer its schema doesn't allow, and stays open.
    pending.answer(answers);
    this.pendingQuestions.delete(requestId);
    this.push({ type: 'question_resolved', data: { requestId, answers } }, true);
  }

  async setLevel(level: PermissionLevel): Promise<void> {
    if (!this.capabilities.liveLevels.includes(level)) throw new Error(`The Copilot SDK driver has no ${level} level`);
    const previous = this.level;
    if (level === previous) return;
    // Set first, so the mode_changed event this causes reads as nothing new.
    this.level = level;
    if (level !== 'plan') this.actingLevel = level;
    if (level === 'plan' || previous === 'plan') {
      try {
        await this.requireSession().rpc.mode.set({ mode: level === 'plan' ? 'plan' : 'interactive' });
      } catch (err) {
        this.level = previous;
        throw err;
      }
    }
    this.push({ type: 'mode_changed', data: { level, nativeMode: level === 'plan' ? 'plan' : 'interactive' } });
  }

  async setModel(modelId: string, effort?: string | null): Promise<ChatModelSwitchResult> {
    // Copilot has no "unset", so there's no default to return to (no effortDefault).
    if (effort === null) throw new Error("Copilot can't return effort to its default");
    return this.switchModel({ modelId, effort: effort ?? this.effort });
  }

  /** No SDK call or IPC invocation stays open waiting for a person. */
  private async switchModel(selection: ModelSelection, decision?: SwitchOptions['compactionDecision']): Promise<ChatModelSwitchResult> {
    if (this.closing || this.isClosed()) throw new Error('The Copilot session is closed');
    if (this.switchInFlight || this.pendingSwitch) throw new Error('Finish the current model switch before choosing another model.');
    const { modelId, effort, autoTier, warning } = selection;
    const attempt: ModelSwitchAttempt = { stopped: deferred() };
    this.switchInFlight = attempt;
    const version = ++this.switchVersion;
    try {
      const apply = async () => {
        if (!decision) await this.ensureProviderModel(modelId);
        if (this.switchInFlight !== attempt || this.switchVersion !== version) return;
        const options: SwitchOptions = {
          ...(effort && { reasoningEffort: effort as SwitchOptions['reasoningEffort'] }),
          ...(autoTier !== undefined && { autoTier }),
          ...(decision && { compactionDecision: decision }),
        };
        return this.requireSession().switchModel(modelId, Object.keys(options).length ? options : undefined);
      };
      const result = await within(Promise.race([apply(), attempt.stopped.promise]), MODEL_SWITCH_TIMEOUT_MS, 'Switching Copilot models');
      if (!result || this.switchInFlight !== attempt || decision === 'cancel' || attempt.compaction === 'failed') {
        return { status: 'cancelled' };
      }
      if (result.status === 'cancelled') {
        if (decision) this.push({ type: 'notice', data: { level: 'info', code: 'compaction_cancelled', message: 'Copilot cancelled the model switch.' } });
        return { status: 'cancelled' };
      }
      if (result.status === 'confirmation_required') {
        if (decision) throw new Error('Copilot still requires confirmation');
        if (version !== this.switchVersion) return { status: 'cancelled' };
        return this.askToCompact(selection, result.confirmation);
      }
      if (result.status && result.status !== 'applied' && result.status !== 'unchanged' && !result.deferred) {
        throw new Error(result.message || `Copilot reported ${result.status}`);
      }
      if (warning) this.push({ type: 'notice', data: { level: 'warn', code: 'command_notice', message: warning } }, true);
      if (result.deferred) {
        this.push({ type: 'notice', data: { level: 'info', code: 'model_switch_deferred', message: `Copilot queued the switch to ${modelId}.` } });
        return { status: 'deferred' };
      }
      if (result.status === 'unchanged') return { status: 'unchanged' };
      // session.model_change normally arrives first. A synchronous result can
      // also carry the authoritative state, including for effort-only changes.
      if (version === this.switchVersion) {
        const active = result.modelState?.modelId ?? result.modelId ?? (result.status === 'applied' ? modelId : undefined);
        if (active) this.reportModel(active, result.modelState ? result.modelState.reasoningEffort : effort);
      }
    } catch (err) {
      if (this.switchInFlight !== attempt) return { status: 'cancelled' };
      if (!decision) throw err;
      // The answer was consumed. Never reopen it or automatically compact
      // again, even if the provider failed after rewriting some history.
      const message = err instanceof Error ? err.message : String(err);
      tel.exception(Object.assign(new Error('copilot_model_switch_failed'), { stack: undefined }), { origin: 'main', handled: true });
      this.log('warn', 'Copilot model switch decision failed', { error: message });
      if (decision === 'compact' && attempt.compaction !== 'failed') {
        const code = attempt.compaction === 'running' ? 'compaction_failed' : 'model_switch_failed';
        this.push({ type: 'notice', data: { level: 'warn', code, message: `Could not compact and switch to ${modelId}: ${message}. Choose the model again to retry.` } });
      }
    } finally {
      if (this.switchInFlight === attempt) this.switchInFlight = undefined;
    }
  }

  private askToCompact(selection: ModelSelection, confirmation: SwitchResult['confirmation']): ChatModelSwitchResult {
    const requestId = `model-${this.requestTag}-${++this.nextRequest}`;
    this.pendingSwitch = { requestId, selection };
    this.decisionExpiry.start(MODEL_DECISION_TIMEOUT_MS);
    const target = confirmation?.targetModelDisplayName || selection.modelId;
    const conversion = confirmation?.historyConversionModelDisplayName;
    const reason = conversion
      ? `${conversion} must rewrite earlier history as a text summary. This takes one extra model request.`
      : 'Copilot needs to summarize earlier messages. Some details may be lost.';
    const change = selection.modelId === this.model && selection.effort
      ? `Apply ${selection.effort} effort to ${target}`
      : `Switch to ${target}${selection.effort ? ` with ${selection.effort} effort` : ''}`;
    const prompt = `${change}? ${reason}`;
    // Session-scoped: /model can finish its turn and a running turn can go
    // idle without retiring this question. Only the user may consent.
    this.push({ type: 'question', data: { requestId, userOnly: true, questions: [{
      id: 'decision', prompt, allowFreeText: false, cancelOptionId: 'cancel',
      options: [{ id: 'compact', label: 'Compact and switch' }, { id: 'cancel', label: 'Keep current model' }],
    }] } });
    return { status: 'confirmation_required', requestId };
  }

  private cancelModelQuestion(): void {
    if (!this.pendingSwitch) return;
    this.decisionExpiry.clear();
    this.push({ type: 'question_resolved', data: { requestId: this.pendingSwitch.requestId, answers: {}, cancelled: true } });
    this.pendingSwitch = undefined;
  }

  private stopModelSwitch(): void {
    this.switchVersion++;
    this.cancelModelQuestion();
    const attempt = this.switchInFlight;
    this.switchInFlight = undefined;
    attempt?.stopped.resolve();
    if (attempt?.compaction === 'running') {
      this.push({ type: 'notice', data: { level: 'info', code: 'compaction_cancelled', message: 'Model switch interrupted.' } });
    }
  }

  private reportModel(modelId: string, effort?: string): void {
    if (this.model === modelId && this.effort === effort) return;
    this.switchVersion++;
    this.cancelModelQuestion();
    const efforts = this.effortsOf(this.model).join();
    this.model = modelId;
    this.effort = effort;
    this.push({ type: 'model_changed', data: { modelId, ...(effort && { effort }) } });
    if (this.effortsOf(modelId).join() !== efforts) this.push({ type: 'session_info', data: { efforts: this.effortsOf(modelId) } });
  }

  /** v2 unregistered aliases do not inherit v1's whole-provider model defaults. */
  private async ensureProviderModel(model: string): Promise<void> {
    const provider = this.provider;
    if (!provider || !(provider.modelId || provider.wireModel || provider.maxPromptTokens || provider.maxOutputTokens)) return;
    const definition = copilotProviderModel(provider, model);
    if (this.providerModels.has(definition.id)) return;
    const session = this.requireSession();
    // A resumed session can already contain this model. Replace only its row,
    // keeping all sibling models and discovered providers intact.
    const { list } = await session.rpc.model.list();
    const exists = list.some((entry) => entry && typeof entry === 'object' && !Array.isArray(entry) && entry.id === `${definition.provider}/${definition.id}`);
    if (exists) await session.rpc.provider.updateModel({ model: definition });
    else await session.rpc.provider.add({ models: [definition] });
    this.providerModels.add(definition.id);
  }

  async compact(): Promise<void> {
    // session.compaction_start and _complete report it.
    await this.requireSession().rpc.history.compact();
  }

  hasExited(): boolean { return this.server.exitConfirmed?.() === true; }

  async stopForRestart(): Promise<{ exitConfirmed: boolean }> {
    await this.close();
    return { exitConfirmed: this.server.exitConfirmed?.() === true };
  }

  async close(): Promise<void> {
    try {
      this.closing = true;
      this.settlePending();
      this.quietFailedWrites();
      const grace = (work: Promise<unknown>) => within(work, CLOSE_GRACE_MS, 'Copilot close').catch(() => this.log('warn', 'Copilot did not close cleanly'));
      if (this.sdk) await grace(this.sdk.disconnect());
      await grace(this.client.stop());
      await this.server.kill();
      await grace(this.server.exited);
      this.onExit();
    } finally {
      this.logRedactor.endRun();
    }
  }

  /**
   * vscode-jsonrpc's sendRequest throws a failed write inside an async promise
   * executor, so it becomes an unhandled rejection no caller can catch. The SDK
   * only sets this private flag once the connection has closed, and the detach
   * in close() can fail before that, when the CLI has just died.
   */
  private quietFailedWrites(): void {
    const { messageWriter } = this.client as unknown as { messageWriter?: { suppressWriteErrors: boolean } | null };
    if (messageWriter) messageWriter.suppressWriteErrors = true;
  }

  private requireSession(): CopilotSession {
    if (!this.sdk) throw new Error('The Copilot session has not opened');
    return this.sdk;
  }

  private onPermission(request: PermissionRequest): Promise<PermissionRequestResult> | PermissionRequestResult {
    // A managed policy that wants a person is never skipped by a level.
    if (!request.managedApprovalRequired) {
      if (this.level === 'full_access') return { kind: 'approve-once' };
      if (this.level === 'auto_edit' && request.kind === 'write') return { kind: 'approve-once' };
    }
    if (this.closing || this.finished) return { kind: 'reject' };
    if (!this.turnRunning) this.beginTurn('system');
    const requestId = `perm-${this.requestTag}-${++this.nextRequest}`;
    const view = copilotPermissionView(request);
    const toolCallId = 'toolCallId' in request ? request.toolCallId : undefined;
    if (toolCallId && view.content) {
      this.push({ type: 'tool_call_update', data: { toolCallId, content: view.content } }, true);
    }
    return new Promise((resolve) => {
      this.pending.set(requestId, {
        answer(optionId, message) {
          if (optionId === COPILOT_OPTION_ALLOW) resolve({ kind: 'approve-once' });
          else if (optionId === COPILOT_OPTION_ALLOW_SESSION) resolve({ kind: 'approve-for-session' });
          else if (optionId === COPILOT_OPTION_DENY) resolve({ kind: 'reject', ...(message && { feedback: message }) });
          else throw new Error(`Unknown Copilot permission option ${optionId}`);
        },
        cancel: () => resolve({ kind: 'reject' }),
      });
      this.push({
        type: 'permission_request',
        data: {
          requestId,
          title: view.title,
          description: view.description,
          toolCallId,
          toolName: view.toolName,
          rawInput: request,
          options: copilotPermissionOptions(request),
          ...(toolCallId && this.tools.get(toolCallId)?.parent && { subagentId: this.tools.get(toolCallId)?.parent }),
        },
      }, true);
    });
  }

  /**
   * The run is over, so a call with no completion won't get one: forget it, and
   * a later question can't attach to it (#4486). A background subagent can
   * outlive an ordinary run, so its calls are kept unless the run was aborted.
   */
  private dropUnfinishedCalls(aborted: boolean): void {
    for (const [toolCallId, call] of this.tools) {
      if (aborted || (!call.parent && !call.fromSubagent)) this.tools.delete(toolCallId);
    }
  }

  /** The running call of this tool. A handler's request doesn't name its call, but runs right after it starts. */
  private openCall(name: string): string | undefined {
    return [...this.tools].reverse().find(([, t]) => t.name === name)?.[0];
  }

  private onQuestion(request: UserInputRequest): Promise<UserInputResponse> | UserInputResponse {
    if (this.closing || this.finished) return { answer: '', wasFreeform: true };
    if (!this.turnRunning) this.beginTurn('system');
    const requestId = `question-${this.requestTag}-${++this.nextRequest}`;
    const choices = request.choices ?? [];
    const toolCallId = this.openCall('ask_user');
    return new Promise((resolve) => {
      this.pendingQuestions.set(requestId, {
        answer: (answers) => {
          const raw = answers[QUESTION_ID] ?? '';
          const answer = Array.isArray(raw) ? raw.join(', ') : raw;
          resolve({ answer, wasFreeform: !choices.includes(answer) });
        },
        cancel: () => resolve({ answer: '', wasFreeform: true }),
      });
      this.push({
        type: 'question',
        data: {
          requestId,
          questions: [{
            id: QUESTION_ID,
            prompt: request.question,
            ...(choices.length && { options: choices.map((c) => ({ id: c, label: c })) }),
            allowFreeText: request.allowFreeform ?? true,
          }],
          toolCallId,
          ...(toolCallId && this.tools.get(toolCallId)?.parent && { subagentId: this.tools.get(toolCallId)?.parent }),
        },
      }, true);
    });
  }

  /**
   * An MCP server asks the user for something. The approval card comes first,
   * since it's the only one with a way to say no: declining and cancelling each
   * reach the server as such. A form's fields then go in question cards. No level
   * answers this: it's the server asking the user, not a tool asking to run.
   */
  private onElicitation(context: ElicitationContext): Promise<ElicitationResult> | ElicitationResult {
    if (this.closing || this.finished) return { action: 'cancel' };
    if (!this.turnRunning) this.beginTurn('system');
    const source = context.elicitationSource || 'An MCP server';
    const schema = context.requestedSchema;
    const hasFields = context.mode !== 'url' && !!schema && Object.keys(schema.properties).length > 0;
    const requestId = `elicit-${this.requestTag}-${++this.nextRequest}`;
    return new Promise((resolve) => {
      this.pending.set(requestId, {
        answer: (optionId) => {
          if (optionId === ELICIT_OPTION_DECLINE) resolve({ action: 'decline' });
          else if (optionId !== ELICIT_OPTION_ACCEPT) throw new Error(`Unknown Copilot elicitation option ${optionId}`);
          else if (hasFields) this.askElicitationFields(context.message, schema, resolve);
          else resolve({ action: 'accept', ...(context.mode !== 'url' && { content: {} }) });
        },
        cancel: () => resolve({ action: 'cancel' }),
      });
      this.push({
        type: 'permission_request',
        data: {
          requestId,
          title: `${source} is asking`,
          // The URL is for the user to open: nothing here opens a link a server sent.
          description: context.mode === 'url' ? `${context.message}\n${context.url ?? ''}` : context.message,
          toolName: 'elicitation',
          rawInput: { message: context.message, ...(context.url && { url: context.url }), ...(schema && { requestedSchema: schema }) },
          options: [
            { optionId: ELICIT_OPTION_ACCEPT, kind: 'allow_once', label: context.mode === 'url' ? "I've done this in the browser" : hasFields ? 'Answer' : 'Accept' },
            { optionId: ELICIT_OPTION_DECLINE, kind: 'reject_once', label: 'Decline' },
          ],
        },
      }, true);
    });
  }

  private askElicitationFields(message: string, schema: NonNullable<ElicitationContext['requestedSchema']>, resolve: (r: ElicitationResult) => void): void {
    const requestId = `elicit-${this.requestTag}-${++this.nextRequest}`;
    this.pendingQuestions.set(requestId, {
      answer: (answers) => resolve({ action: 'accept', content: elicitationContent(schema, answers) }),
      cancel: () => resolve({ action: 'cancel' }),
    });
    const [first, ...rest] = elicitationQuestions(schema);
    this.push({ type: 'question', data: { requestId, questions: [{ ...first, prompt: `${message}\n\n${first.prompt}` }, ...rest] } }, true);
  }

  /** Approval rides on a permission request, with the plan shown as a document, as for Claude's ExitPlanMode. */
  private onPlan(request: ExitPlanModeRequest): Promise<ExitPlanModeResult> | ExitPlanModeResult {
    if (this.closing || this.finished) return { approved: false };
    if (!this.turnRunning) this.beginTurn('system');
    const requestId = `plan-${this.requestTag}-${++this.nextRequest}`;
    const toolCallId = this.openCall('exit_plan_mode');
    const markdown = request.planContent || request.summary;
    const action = copilotPlanAction(request);
    this.push({ type: 'plan_document', data: { planId: toolCallId ?? requestId, markdown, status: 'ready', toolCallId } }, true);
    return new Promise((resolve) => {
      this.pending.set(requestId, {
        answer(optionId, message) {
          if (optionId === PLAN_OPTION_APPROVE) resolve({ approved: true, ...(action && { selectedAction: action }) });
          else if (optionId === PLAN_OPTION_REJECT) resolve({ approved: false, ...(message && { feedback: message }) });
          else throw new Error(`Unknown Copilot plan option ${optionId}`);
        },
        cancel: () => resolve({ approved: false }),
      });
      this.push({
        type: 'permission_request',
        data: {
          requestId,
          title: 'Plan ready for review',
          description: request.summary,
          toolCallId,
          toolName: 'exit_plan_mode',
          rawInput: { plan: markdown },
          options: [
            { optionId: PLAN_OPTION_APPROVE, kind: 'allow_once', label: 'Approve' },
            { optionId: PLAN_OPTION_REJECT, kind: 'reject_once', label: 'Keep planning' },
          ],
        },
      }, true);
    });
  }

  /** Answer everything open "no" and tell the UI, so nothing waits on a turn that has gone. */
  private settlePending(): void {
    this.stopModelSwitch();
    for (const [requestId, pending] of this.pending) {
      pending.cancel();
      this.push({ type: 'permission_resolved', data: { requestId, decision: 'cancelled', by: 'agent' } }, true);
    }
    this.pending.clear();
    for (const [requestId, pending] of this.pendingQuestions) {
      pending.cancel();
      this.push({ type: 'question_resolved', data: { requestId, answers: {}, cancelled: true } }, true);
    }
    this.pendingQuestions.clear();
  }

  private get turnId(): string | undefined {
    return this.turn > 0 ? `turn-${this.turn}` : undefined;
  }

  private push(draft: ChatEventDraft, turnScoped = false): void {
    if (this.finished) return;
    this.queue.push(turnScoped && this.turnRunning && this.turnId ? { ...draft, turnId: this.turnId } as ChatEventDraft : draft);
  }

  private beginTurn(trigger: MessageDelivery | 'system'): void {
    this.turn += 1;
    this.turnRunning = true;
    this.interrupting = false;
    this.turnTokens = undefined;
    this.push({ type: 'turn_started', data: { trigger } }, true);
  }

  private endTurn(stopReason: 'end_turn' | 'cancelled' | 'error'): void {
    if (!this.turnRunning) return;
    const usage = this.turnTokens;
    if (usage || this.context) this.push({ type: 'usage', data: { scope: 'turn', ...(usage && { coverage: 'inclusive' as const, tokens: usage }), ...(this.context && { context: this.context }) } }, true);
    if (this.sessionTokens) this.push({ type: 'usage', data: { scope: 'session', coverage: 'inclusive', tokens: this.sessionTokens } }, true);
    this.push({ type: 'turn_ended', data: { stopReason, ...(usage && { usage }) } }, true);
    this.turnRunning = false;
    this.interrupting = false;
  }

  /** The CLI is gone. The SDK fires no session event for this, so the driver ends the session itself. */
  private onExit(): void {
    if (this.finished) return;
    this.exited = true;
    this.log(this.closing ? 'info' : 'warn', 'Copilot CLI exited', {
      agentId: this.opts.agentId,
      nativeSessionId: this.sdk?.sessionId,
      exitCode: this.server.exitCode(),
      closing: this.closing,
      turnRunning: this.turnRunning,
      ...(!this.closing && { stderr: this.server.stderrTailForLog?.() ?? this.server.stderrTail() }),
    });
    // As the Codex driver does: a CLI that died on its own reports how, and
    // the runtime ends the session as a crash with its code (#4357).
    const code = this.server.exitCode();
    if (!this.closing && !this.interrupting && code !== 0) {
      const line = (this.server.stderrTailForLog?.() ?? '').split('\n').find((l) => l.trim())?.trim();
      const how = code !== null ? ` with code ${code}` : '';
      this.push({ type: 'error', data: { code: 'process_exited', message: `Copilot CLI exited${how}${line ? `: ${line}` : ''}`, fatal: true } }, this.turnRunning);
    }
    this.settlePending();
    this.endTurn(this.closing || this.interrupting ? 'cancelled' : 'error');
    this.push({
      type: 'session_ended',
      data: {
        reason: this.closing ? 'stopped' : code === 0 ? 'process_exit' : 'error',
        ...(code !== null && { exitCode: code }),
      },
    });
    this.logRedactor.endRun();
    this.finished = true;
    this.queue.finish();
  }

  /**
   * The sandbox the provider says is in force. It names no permission level, so
   * the level stays: this only says what was reported (#3885).
   */
  private noteSandboxState({ incarnation, revision, config, autoApproveBypass }: SandboxState): void {
    const last = this.sandbox;
    // A late or repeated report changes nothing.
    if (last && (incarnation < last.incarnation || (incarnation === last.incarnation && revision <= last.revision))) return;
    const seen = JSON.stringify([config, autoApproveBypass]);
    this.sandbox = { incarnation, revision, seen };
    const shape = (config && typeof config === 'object' && !Array.isArray(config) ? config : {}) as { enabled?: unknown };
    // Key names only: the policy's values stay out of the log.
    this.log('info', 'Copilot sandbox state changed', { keys: Object.keys(shape).sort(), incarnation, revision });
    if (seen === last?.seen) return;
    const message = shape.enabled === true ? 'Copilot reports its sandbox is on, which can limit what this level allows.'
      : shape.enabled === false ? 'Copilot reports its sandbox is off.'
        : 'Copilot reports its sandbox settings changed.';
    this.push({ type: 'notice', data: { level: 'info', code: 'sandbox_state', message } });
  }

  private onEvent(event: SessionEvent): void {
    // A subagent's own session events (agentId set) don't speak for the session:
    // its idle isn't the turn's, and its model isn't the one the user chose.
    // Older persisted events may carry this legacy field; v4 uses agentId.
    const parentToolCallId = (event.data as { parentToolCallId?: string }).parentToolCallId;
    const fromSubagent = !!(event as { agentId?: string }).agentId;
    const subagentOf = (parentToolCallId: string | undefined) => parentToolCallId ?? this.agents.get((event as { agentId?: string }).agentId ?? '');
    if (TURN_OPENING_EVENTS.has(event.type) && !this.turnRunning) this.beginTurn('system');
    switch (event.type) {
      case 'user.message':
        // Before the turn it may end below, so a queued message is never doubted for that turn's end.
        if (!fromSubagent) this.unread.read(event.data.messageId);
        // A queued message starts here, with no idle in between: the run goes
        // idle once, after everything queued. Steers stay in the running turn.
        if (!fromSubagent && event.data.delivery === 'queued') {
          this.endTurn('end_turn');
          this.beginTurn('queued');
        }
        return;
      case 'assistant.message_delta': {
        const { messageId, deltaContent } = event.data;
        const subagentId = subagentOf(parentToolCallId);
        this.push({ type: 'agent_message_chunk', data: { messageId, text: deltaContent, ...(subagentId && { subagentId }) } }, true);
        return;
      }
      case 'assistant.message': {
        const { messageId, content } = event.data;
        // A round that only calls tools has an empty message.
        const subagentId = subagentOf(parentToolCallId);
        if (content) this.push({ type: 'agent_message', data: { messageId, text: content, ...(subagentId && { subagentId }) } }, true);
        return;
      }
      case 'assistant.reasoning_delta':
        this.push({ type: 'agent_thought_chunk', data: { messageId: event.data.reasoningId, text: event.data.deltaContent } }, true);
        return;
      case 'assistant.reasoning':
        if (event.data.content) this.push({ type: 'agent_thought', data: { messageId: event.data.reasoningId, text: event.data.content } }, true);
        return;
      case 'tool.execution_start': {
        const { toolCallId, toolName, arguments: args, toolTitle } = event.data;
        if (HIDDEN_TOOLS.has(toolName)) return;
        const subagentId = subagentOf(parentToolCallId);
        this.tools.set(toolCallId, { name: toolName, args, ...(subagentId && { parent: subagentId }), ...(fromSubagent && { fromSubagent }) });
        this.push({
          type: 'tool_call',
          data: {
            toolCallId,
            kind: copilotToolKind(toolName),
            title: copilotToolTitle(toolName, args, toolTitle, this.opts.cwd),
            status: 'in_progress',
            toolName,
            rawInput: args,
            locations: copilotToolLocations(args),
            ...(subagentId && { subagentId }),
          },
        }, true);
        return;
      }
      case 'tool.execution_complete': {
        const { toolCallId, success, result, error, shellExecution } = event.data;
        const tool = this.tools.get(toolCallId);
        if (!tool) return;
        this.tools.delete(toolCallId);
        const output = result?.detailedContent ?? result?.content;
        this.push({
          type: 'tool_call_update',
          data: {
            toolCallId,
            status: success ? 'completed' : 'failed',
            content: copilotToolContent(tool.name, tool.args, output, shellExecution?.exitCode ?? undefined, this.opts.cwd),
            rawOutput: result,
            ...(!success && { error: error?.message ?? output ?? 'The tool failed' }),
          },
        }, true);
        return;
      }
      case 'assistant.usage': {
        const tokens = copilotTokens(event.data);
        // Subagent calls count toward the session, not the context in front of the user.
        this.sessionTokens = addTokens(this.sessionTokens, tokens);
        this.turnTokens = addTokens(this.turnTokens, tokens);
        return;
      }
      case 'session.usage_info':
        if (!fromSubagent) this.context = { used: event.data.currentTokens, size: event.data.tokenLimit };
        return;
      case 'session.idle':
        if (fromSubagent) return;
        if (event.data.aborted) this.stopModelSwitch();
        this.dropUnfinishedCalls(!!event.data.aborted || this.interrupting);
        this.endTurn(event.data.aborted || this.interrupting ? 'cancelled' : 'end_turn');
        void this.fitToolCeiling();
        return;
      case 'abort':
        if (!fromSubagent) this.stopModelSwitch();
        this.interrupting = true;
        return;
      case 'session.error': {
        // An error during an interrupt is the interrupt. A subagent's failure arrives as subagent.failed.
        if (this.interrupting || fromSubagent) return;
        const code = copilotErrorCode(event.data);
        if (code === 'empty_response') {
          this.log('info', 'Copilot returned no response', { agentId: this.opts.agentId, errorType: event.data.errorType, errorCode: event.data.errorCode, message: event.data.message });
          this.push({ type: 'notice', data: { level: 'info', code, message: 'No response' } }, true);
          this.endTurn('end_turn');
          return;
        }
        this.log('warn', 'Copilot session error', { agentId: this.opts.agentId, errorType: event.data.errorType, errorCode: event.data.errorCode, statusCode: event.data.statusCode, message: event.data.message });
        this.push({ type: 'error', data: { code, message: event.data.message, fatal: false } }, true);
        this.endTurn('error');
        return;
      }
      case 'session.warning':
        this.push({ type: 'notice', data: { level: 'warn', code: event.data.warningType, message: event.data.message } }, true);
        return;
      case 'session.info':
        this.push({ type: 'notice', data: { level: 'info', code: event.data.infoType, message: event.data.message } }, true);
        return;
      case 'session.title_changed':
        this.push({ type: 'session_info', data: { title: event.data.title } });
        return;
      case 'session.sandbox_state_changed':
        if (!fromSubagent) this.noteSandboxState(event.data);
        return;
      case 'session.shutdown':
        if (!fromSubagent) this.stopModelSwitch();
        return;
      case 'session.model_change': {
        if (!fromSubagent) this.reportModel(event.data.newModel, event.data.reasoningEffort ?? undefined);
        return;
      }
      case 'session.mode_changed': {
        if (fromSubagent) return;
        // Approving a plan returns the CLI to interactive: back to the level the user acted at.
        const level: PermissionLevel = event.data.newMode === 'plan' ? 'plan' : this.level === 'plan' ? this.actingLevel : this.level;
        if (level === this.level) return;
        this.level = level;
        this.push({ type: 'mode_changed', data: { level, nativeMode: event.data.newMode } });
        return;
      }
      case 'subagent.started': {
        const { toolCallId, agentDisplayName, agentName, agentDescription } = event.data;
        const agentId = (event as { agentId?: string }).agentId;
        if (agentId) {
          this.agents.set(agentId, toolCallId);
          if (this.agents.size > MAX_REMEMBERED_AGENTS) this.agents.delete(this.agents.keys().next().value!);
        }
        this.push({ type: 'subagent', data: { subagentId: toolCallId, name: agentDisplayName || agentName, description: agentDescription, status: 'running', parentToolCallId: toolCallId } }, true);
        return;
      }
      case 'subagent.completed':
      case 'subagent.failed': {
        const { toolCallId, agentDisplayName, agentName, totalToolCalls, totalTokens } = event.data;
        const failed = event.type === 'subagent.failed';
        const status = failed ? 'failed' : event.data.cancelled ? 'cancelled' : 'completed';
        this.push({
          type: 'subagent',
          data: {
            subagentId: toolCallId,
            name: agentDisplayName || agentName,
            status,
            parentToolCallId: toolCallId,
            ...(totalToolCalls !== undefined && { toolCount: totalToolCalls }),
            ...(totalTokens !== undefined && { usage: { total: totalTokens } }),
          },
        }, true);
        return;
      }
      case 'commands.changed':
        this.commandsLoaded = this.loadCommands();
        return;
      case 'session.compaction_start':
        if (!fromSubagent && this.switchInFlight) this.switchInFlight.compaction = 'running';
        this.push({ type: 'notice', data: { level: 'info', code: COMPACTION_STARTED, message: 'Compacting context…' } }, true);
        return;
      case 'session.compaction_complete':
        if (!fromSubagent && this.switchInFlight) this.switchInFlight.compaction = event.data.success ? undefined : 'failed';
        this.push(event.data.success
          ? { type: 'notice', data: { level: 'info', code: 'compacted', message: 'Context compacted' } }
          : { type: 'notice', data: { level: 'warn', code: 'compaction_failed', message: event.data.error ? `Context compaction failed: ${event.data.error}` : 'Context compaction failed' } }, true);
        return;
      case 'session.skills_loaded': {
        // The skills this session loaded, with their enabled state (#2855). Names only: paths stay out.
        const nativeSessionId = this.sdk?.sessionId;
        if (fromSubagent || !nativeSessionId) return;
        const inventory = { provider: 'copilot' as const, driver: 'copilot_sdk' as const, source: 'session.skills_loaded' as const,
          nativeSessionId, skills: reportedCopilotSkillNames(event.data.skills) };
        const reported = JSON.stringify(inventory);
        if (reported === this.skillsReported) return;
        this.skillsReported = reported;
        this.push({ type: 'session_info', data: { providerInventory: inventory } });
        return;
      }
      case 'session.tools_updated':
      case 'session.mcp_server_tools_loaded':
        if (!fromSubagent) void this.fitToolCeiling();
        return;
      case 'session.mcp_servers_loaded': {
        if (fromSubagent) return;
        // Repeats before every turn; report changes only.
        const servers = event.data.servers.map((m) => {
          const error = m.error ? safeMcpErrorLine(m.error) : undefined;
          return { name: m.name, status: mcpStatus(m.status), ...(error && { error }) };
        });
        const reported = JSON.stringify(servers);
        if (reported === this.mcpReported) return;
        this.mcpReported = reported;
        this.push({ type: 'session_info', data: { mcpServers: servers } });
        return;
      }
      default:
        // Sessions emit far more than the contract shows, including types the
        // SDK doesn't declare, so an unhandled type isn't drift.
        return;
    }
  }
}

export interface CopilotSdkDriverOptions {
  log?: Log;
  /** Session settings tests override, e.g. a fake model's `provider`. */
  sessionOverrides?: Partial<SessionOptionsBase>;
  /**
   * Session settings tests start from, below the driver's own: a hosted
   * model's tool search, which no BYOK setting turns on (#3615).
   */
  sessionDefaults?: Partial<SessionOptionsBase>;
  probeTimeoutMs?: number;
}

/**
 * Copilot chat over `@microsoft/copilot-sdk`, running the user's own `copilot`.
 * The only Copilot chat driver since legacy ACP was removed (#2868): a failed
 * probe opens the agent in the CLI view.
 */
export class CopilotSdkChatDriver implements ChatDriver {
  readonly id = 'copilot_sdk' as const;
  readonly provider = PROVIDER;
  private readonly log: Log;

  constructor(private readonly options: CopilotSdkDriverOptions = {}) {
    this.log = options.log ?? (() => undefined);
  }

  /** Connect and read status and login: no session, no prompt, no tokens. */
  async probe(binaryPath: string, env?: Record<string, string>, opts?: ChatDriverProbeOptions): Promise<ChatDriverProbe> {
    const timeoutMs = this.options.probeTimeoutMs ?? COPILOT_PROBE_TIMEOUT_MS;
    let server: CopilotServer | undefined;
    let client: CopilotClient | undefined;
    try {
      const startedAt = Date.now();
      server = await launchCopilotServer({
        binary: binaryPath, env, commandPrefix: opts?.commandPrefix, timeoutMs,
        ...(opts?.isolation && { extraArgs: opts.isolation.extraArgs, cwd: opts.isolation.cwd }),
      });
      const running = server;
      const handshake = (async () => {
        client = await connect(running);
        const [status, auth] = await Promise.all([client.getStatus(), client.getAuthStatus()]);
        return { status, auth };
      })();
      const remaining = Math.max(1, timeoutMs - (Date.now() - startedAt));
      const { status, auth } = await within(Promise.race([handshake, untilExit(running)]), remaining, 'Copilot handshake');
      // A provider stands in for a login only because start() hands it to the session.
      const ownProvider = !!copilotProviderFromEnv(copilotChildEnv(env));
      const needsLogin = !auth.isAuthenticated && !ownProvider;
      this.log('info', 'Copilot SDK probe', { binary: binaryPath, cliVersion: status.version, protocolVersion: status.protocolVersion, authenticated: auth.isAuthenticated, authType: auth.authType, ownProvider, needsLogin, elapsedMs: Date.now() - startedAt });
      return {
        handshakeOk: true,
        cliVersion: status.version,
        capabilities: COPILOT_SDK_CAPABILITIES,
        ...(needsLogin && { needsLogin, loginHint: LOGIN_HINT }),
      };
    } catch (err) {
      // telemetry-exempt: the probe returns handshakeOk false and the error to its caller.
      return { handshakeOk: false, capabilities: COPILOT_SDK_CAPABILITIES, error: err instanceof Error ? err.message : String(err), errorCode: probeErrorCode(err) };
    } finally {
      await client?.forceStop().catch(ignore);
      await server?.kill();
    }
  }

  async start(opts: CopilotChatStartOptions): Promise<ChatDriverSession> {
    const logRedactor = new LogRedactor(opts.extraArgs);
    logRedactor.remember(opts);
    const server = await launchCopilotServer({
      binary: opts.binaryPath,
      extraArgs: opts.extraArgs,
      commandPrefix: opts.commandPrefix,
      cwd: opts.cwd,
      env: opts.env,
      timeoutMs: START_TIMEOUT_MS,
      signal: opts.signal,
      logRedactor,
    });
    // Killing the CLI settles whatever request is pending, so the start rejects.
    const onAbort = (): void => { void server.kill(); };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    let client: CopilotClient | undefined;
    try {
      const opening = (async () => {
        client = await connect(server);
        const [status, auth] = await Promise.all([client.getStatus(), client.getAuthStatus()]);
        // The probe's answer can be cached from before a logout. Handshake and
        // createSession succeed logged out, so only the first send would say.
        if (!auth.isAuthenticated && !copilotProviderFromEnv(copilotChildEnv(opts.env))) throw new Error(LOGIN_MESSAGE);
        const session = new CopilotSdkChatSession(client, server, opts, this.log, this.options.sessionOverrides, logRedactor, this.options.sessionDefaults);
        await session.open(status.version);
        return session;
      })();
      const session = await within(Promise.race([opening, untilExit(server)]), START_TIMEOUT_MS, 'Copilot session start');
      if (opts.signal?.aborted) {
        await session.close();
        throw new Error('Chat start cancelled');
      }
      return session;
    } catch (err) {
      try {
        await client?.forceStop().catch(ignore);
        await server.kill();
      } finally {
        logRedactor.endRun();
      }
      if (isCopilotProtocolMismatch(err instanceof Error ? err.message : String(err))) {
        throw Object.assign(err instanceof Error ? err : new Error(String(err)), { code: 'protocol_error' });
      }
      throw err;
    } finally {
      opts.signal?.removeEventListener('abort', onAbort);
    }
  }
}

export interface CopilotModelListOptions {
  /** Where the server runs. Defaults to a new empty folder, removed afterwards. */
  cwd?: string;
  timeoutMs?: number;
  /** Kills the server when aborted. */
  signal?: AbortSignal;
}

/**
 * The SDK's models.list on a local server: the models this login can use. Opens
 * no session and sends no prompt. Throws when it can't read them (no login).
 */
export async function listCopilotSdkModels(binary: string, env: Record<string, string>, opts: CopilotModelListOptions = {}): Promise<ModelInfo[]> {
  const timeoutMs = opts.timeoutMs ?? TIER_CATALOG_TIMEOUT_MS;
  const ownCwd = opts.cwd ? undefined : await fsp.mkdtemp(path.join(os.tmpdir(), 'clubhouse-copilot-models-'));
  let server: CopilotServer | undefined;
  let client: CopilotClient | undefined;
  const onAbort = (): void => { void server?.kill(); };
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    server = await launchCopilotServer({ binary, cwd: opts.cwd ?? ownCwd, env, timeoutMs, signal: opts.signal });
    const running = server;
    const listing = (async () => {
      client = await connect(running);
      return client.listModels();
    })();
    return await within(Promise.race([listing, untilExit(running)]), timeoutMs, 'Listing models');
  } finally {
    opts.signal?.removeEventListener('abort', onAbort);
    await client?.forceStop().catch(ignore);
    await server?.kill();
    if (ownCwd) await fsp.rm(ownCwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(ignore);
  }
}

/**
 * Each model's context tiers, from the SDK's models.list on a local server in
 * an empty folder. Sends no prompt. Throws when it can't read them (no login).
 */
export async function readCopilotTierCatalog(binary: string, env: Record<string, string>): Promise<CopilotTierEntry[]> {
  const models = await listCopilotSdkModels(binary, env);
  return models.map((m) => copilotTierEntry(m as unknown as Record<string, unknown>)).filter((e): e is CopilotTierEntry => e !== null);
}
