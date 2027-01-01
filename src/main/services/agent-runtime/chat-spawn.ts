import { assertRemoteManagementAuthority, captureRemoteManagementAuthority, outsideRemoteManagementCall, RemoteManagementAuthorityError } from '../remote-management-authority';
import { copilotProtocolRecovery } from '../../chat/copilot/compatibility';
import { assertExecutionPolicy, type ExecutionPolicy } from '../../../shared/execution-policy';
import { LogRedactor } from '../../../shared/log-redaction';
/**
 * Starts an agent in the chat runtime when the experimental Chat flag is on,
 * the provider (or the agent) is set to Chat, and a chat driver is registered
 * for the provider. Otherwise returns false and the caller spawns a terminal.
 *
 * Spawn preparation mirrors the PTY path where it matters for parity: a
 * nonce, the Clubhouse MCP bridge (plus project MCP servers) and the agent
 * env. Clubhouse's own status/permission hooks are deliberately NOT injected:
 * chat agents get status and approvals from the protocol instead.
 */

import { beginProviderAttempt, noteProviderRecovery, finishProviderAttempt } from '../provider-recovery';
import { isLoginRequiredError } from './login-error';
import { assertNoCopilotTerminalHooksForChat } from '../../orchestrators/copilot-hooks-config';
import { randomUUID } from 'crypto';
import * as path from 'path';
import type { OrchestratorProvider } from '../../orchestrators';
import { untilStartAborted } from '../../orchestrators/adapters/start-abort';
import type { FreeAgentPermissionMode, DurableAgentConfig } from '../../../shared/types';
import { accessFromLegacy } from '../../../shared/agent-access';
import { providerDescriptor } from '../../../shared/providers/descriptors';
import type { AgentRuntime, ChatEventDataMap, PermissionLevel, RoutedMessagePart, SessionEndReason } from '../../../shared/chat';
import { agentRegistry, getAgentNonce, untrackAgent } from '../agent-registry';
import * as configPipeline from '../config-pipeline';
import { agentEndpointUrl, NONCE_HEADER, waitReady as waitMcpBridgeReady } from '../clubhouse-mcp/bridge-server';
import { injectClubhouseMcp, buildClubhouseMcpDef, CLUBHOUSE_NONCE_ENV, isClubhouseMcpEntry } from '../clubhouse-mcp/injection';
import { assertWorkspaceConfigPath, isCopilotWorkspaceMcpPath, UnsafeWorkspaceConfigError } from '../workspace-config-path';
import { getCurrentAgentConnection } from '../clubhouse-mcp/bridge-server';
import { onAgentMcpConnected } from '../clubhouse-mcp/connection-events';
import { ANTIGRAVITY_BRIDGE_AUTH_DEADLINE_MS, AntigravityMcpConfigError, awaitAuthenticatedBridge, checkClubhouseCollisions, FENCE_REASONS } from '../../orchestrators/antigravity/mcp-config';
import { CHAT_START_FAILED_AFTER_START_NOTICE, CHAT_START_FAILED_NOTICE, chatFailsExplicitly } from '../../../shared/chat/start-failure';
import { resolveAgentMcpServers } from '../agent-mcp-servers';
import { touchSessionEntry } from '../agent-config';
import { broadcastAgentExit } from '../agent-exit-broadcast';
import { appLog } from '../log-service';
import { errorText } from '../../../shared/error-text';
import { logFailure } from '../log-failure';
import { setAgentScratchEnv } from '../agent-scratch';
import { resolveLaunchRuntimePreference } from './launch-runtime-preference';
import { isGraduatedFeatureOn } from '../experimental-settings';
import { RICH_CHAT_CONTENT_FLAG } from '../../../shared/chat';
import type { ChatDriver } from '../../../shared/chat';
import type { ChatDriverProbeOptions, ChatResumeTiming, McpHttpEndpoint } from '../../../shared/chat/runtime';
import { IPC } from '../../../shared/ipc-channels';
import { broadcastToAllWindows } from '../../util/ipc-broadcast';
import { listChatDrivers, resolveChatDriver } from './chat-drivers';
import { driverHealthKey, driverPausedReason, probeDriver, recordDriverFailure, recordDriverSuccess } from './chat-driver-health';
import { cliLabel, evaluateCliVersion, type CliVersionStatus } from './chat-version-policy';
import { SavedChatAttempt, type SavedChatIntent, type SavedChatOutcome, type SavedChatOwner, type SavedChatParts } from './saved-chat-admission';
import { ChatAgentRuntime, ChatStartCancelledError } from './chat-runtime';
import { getAgentRuntime, hasChatRuntime, listChatRuntimes, registerChatRuntime, unregisterChatRuntime } from './index';
import { trackSessionCapture, noteSessionCaptureFailure } from '../session-capture-barrier';
import { listChatSessions } from './chat-transcript';
import { captureBeforePrompt } from './checkpoint-tracker';
import { noteChatStartFailure, noteNextStartNotice, takeNextStartNotices } from './stale-session';
import { chatResumeResult, recordResumeOutcome, recordSessionCapture } from '../../telemetry/session-telemetry';
import { chatSleepInfo, recordSleep, takeKillRequest } from './sleep-reason';
import { sessionOutputDir } from './session-output';
import { hasActiveHelpers, isRunByAnotherAgent } from '../helper-activity';
import { captureHelperContextCleared, captureHelperTurnCutOff } from '../helper-evals-capture';
import { flushHelperEvals } from '../helper-evals-store';
import { chatIdleTimeoutMs, onAgentIdleSleepChange, setAgentIdleSleep } from '../chat-idle-settings';
import { codePart, recordBreadcrumb } from '../breadcrumbs';
import { routeHelperQuestion } from '../clubhouse-mcp/tools/helper-question-tools';
import { cleanSpawnEnv, getShellEnvironment, summarizeSpawnEnv } from '../../util/shell';
import { effectiveIsolateMcps } from '../../../shared/managed-agents-types';
import { buildMcpIsolation, type McpIsolationLaunch } from '../mcp-isolation';
import { missingEnvNotice, missingMcpEnv } from '../../../shared/mcp-start-problems';
import { MobileControlError } from '../mobile-control';

export interface ChatSpawnParams extends ExecutionPolicy {
  agentId: string;
  projectPath: string;
  cwd: string;
  kind: 'durable' | 'quick';
  model?: string;
  contextWindow?: string;
  /** Why the saved context choice wasn't used; shown in the chat as a notice. */
  contextWindowNotice?: ChatRuntimeNotice;
  effort?: string;
  mission?: string;
  /** Who sent the mission, for chat to show. */
  missionRouted?: RoutedMessagePart[];
  systemPrompt?: string;
  freeAgentMode?: boolean;
  permissionMode: FreeAgentPermissionMode;
  /** Access (#2761): the level to start at. Wins over the legacy pair. */
  access?: PermissionLevel;
  resume?: boolean;
  strictResume?: boolean;
  /** Strict v2 managed delivery: require a live Clubhouse MCP bridge rather than skipping on failure. */
  strictManagedMcp?: boolean;
  sessionId?: string;
  extraArgs?: string[];
  quickManaged?: Pick<import('../managed-agents/quick-launch').QuickManagedLaunch, 'servers' | 'isolateMcps'>;
  /** Clubhouse MCP tools the CLI runs without its own check: the Dispatcher chat's own (#3578), else none. */
  preapprovedClubhouseTools?: readonly string[];
  /** Every tool up front instead of behind the CLI's tool search, up to the driver's ceiling: the Dispatcher's two agents (#3615), else none. */
  loadAllTools?: boolean;
  /** A quick agent someone will talk to (started from a phone) gets chat like a durable one. */
  interactive?: boolean;
  /** Main-only: see SpawnAgentParams. */
  unattended?: boolean;
  /** Main-only; a refusal fails this launch, never another driver or CLI fallback. */
  beforeCreate?: (runtime?: AgentRuntime) => void;
  /** Main-only Restart queue and resume installation, before the candidate runtime starts opening. */
  prepareRestartCandidate?: (runtime: AgentRuntime) => Promise<void>;
  /** Main-only authority for the initial mission, distinct from process creation. */
  beforeInput?: () => void;
  /** New runtime only, after start; no reuse, new launch guard or driver authority. */
  observeStarted?: (runtime: AgentRuntime) => void;
  /** Passive exact-candidate observation, including starts that fail before input settles. */
  observeCandidate?: (runtime: AgentRuntime) => void;
}

/** Free Agent Mode maps onto the permission ladder; otherwise ask first. */
export function levelForFreeAgent(freeAgentMode: boolean | undefined, permissionMode: FreeAgentPermissionMode): PermissionLevel {
  return accessFromLegacy(freeAgentMode, permissionMode);
}

/** Find the Clubhouse chat session that last ran this native session, to continue its sequence. */
export async function findChatSessionFor(agentId: string, nativeSessionId: string): Promise<{ sessionId: string; lastSeq: number } | undefined> {
  const session = (await listChatSessions(agentId)).find((s) => s.nativeSessionId === nativeSessionId);
  return session ? { sessionId: session.sessionId, lastSeq: session.lastSeq } : undefined;
}

/** Remember a managed agent's MCP start problems for its Details. Never fails the start. */
async function noteMcpStartProblems(agentId: string, problems: ReturnType<typeof missingMcpEnv>): Promise<void> {
  try {
    (await import('../managed-agents')).recordMcpStartProblems(agentId, problems);
  } catch {
    // telemetry-exempt: Details only; the chat notice already says it
  }
}

/** A chat runtime notice, also shown to the user when an agent falls back. */
export type ChatRuntimeNotice = ChatEventDataMap['notice'];

const DRIVER_LABELS: Record<string, string> = {
  claude_agent_sdk: 'Agent SDK',
  claude_stream_json: 'stream-json',
  codex_app_server: 'app-server',
  copilot_sdk: 'Copilot SDK',
};

function driverLabel(driver: ChatDriver): string {
  return `${cliLabel(driver.provider)} (${DRIVER_LABELS[driver.id] ?? driver.id})`;
}

/** Copilot has one chat driver, so a failed start opens the CLI view (#2868); say what to do next. */
function copilotRecoveryHint(provider: string, driver?: ChatDriver['id'], failures = ''): string {
  if (providerDescriptor(provider)?.fixedChatDriver !== 'copilot_sdk' || driver !== 'copilot_sdk') return '';
  return `. ${copilotProtocolRecovery(failures) ?? 'Copilot chat failed to start. Resolve the reported problem, then sleep and wake the agent to try chat again.'}`;
}

/**
 * Drivers to try for a provider, in fallback order: the preferred one (or the
 * provider default), then the provider's other drivers in registration order.
 * The terminal comes last.
 */
export function chatDriverCandidates(provider: string, preferred?: ChatDriver['id']): ChatDriver[] {
  // Copilot has one chat driver; when it fails the agent opens in the CLI view.
  const fixed = providerDescriptor(provider)?.fixedChatDriver;
  if (fixed) {
    const selected = preferred ?? fixed;
    return listChatDrivers().filter((driver) => driver.provider === provider && driver.id === selected);
  }
  const first = resolveChatDriver(provider, preferred);
  if (!first) return [];
  return [first, ...listChatDrivers().filter((d) => d.provider === provider && d !== first)];
}

export { isLoginRequiredError };

/** A start error's own `code` (e.g. `rpc_timeout` from the Claude init deadline, #2283), when it has a string one. */
function errorCodeOf(err: unknown): string | undefined {
  const code = typeof err === 'object' && err !== null && 'code' in err ? (err as { code: unknown }).code : undefined;
  return typeof code === 'string' ? code : undefined;
}

/** Tell the user (toast) and the log why an agent didn't get the chat it asked for. */
function notifyFallback(agentId: string, notice: ChatRuntimeNotice, context: { mission?: string; systemPrompt?: string }): void {
  const logRedactor = new LogRedactor([], [context.mission ?? '', context.systemPrompt ?? '']);
  appLog('core:chat', 'warn', logRedactor.text(notice.message), { meta: { agentId, code: notice.code } });
  broadcastToAllWindows(IPC.CHAT.RUNTIME_NOTICE, agentId, notice);
}

/**
 * Why a driver was skipped, or why a start ended where it did: a closed set
 * for telemetry (#2304). The free-text reason stays in the log.
 */
export type ChatStartReason =
  | 'no_driver' | 'binary_missing' | 'paused' | 'handshake_failed' | 'login_required' | 'version_below_min'
  | 'version_known_bad' | 'start_failed' | 'failed_after_session_start' | 'killed' | 'superseded' | 'error';

/** The CLI version verdict, or `lookup_failed` when no version could be read this time (#2275). */
export type ChatCliVersionStatus = CliVersionStatus | 'lookup_failed';

/** One driver a chat start checked, and started if its check passed. */
export interface ChatDriverAttempt {
  driver: ChatDriver['id'];
  /** Why it was left; unset when the agent runs on it. */
  reason?: ChatStartReason;
  /** A bounded error code (the probe's `errorCode`, a start error's `code`); never the message. */
  errorCode?: string;
  versionStatus?: ChatCliVersionStatus;
  checkMs: number;
  /** Set when its session start ran. */
  sessionStartMs?: number;
}

/**
 * What a chat start learned on its way, for telemetry: plain data, so
 * chat-spawn imports nothing from telemetry. The caller passes it in and
 * records it once the start returns.
 */
export interface ChatStartFacts {
  /** Every driver checked, in order. */
  attempts: ChatDriverAttempt[];
  /** Why the start went to the terminal, or was cancelled; unset when it runs in chat. */
  reason?: ChatStartReason;
  /** The first candidate driver, set even when none was checked (binary missing). */
  preferredDriver?: ChatDriver['id'];
  /** Set when the session opened with a requested resume. */
  resumeHonored?: boolean;
  resumeTiming?: ChatResumeTiming;
  /** Why a start ended in 'failed' (explicit-failure providers), in the user's words. */
  failure?: string;
  /** Why a start went to the terminal, in the user's words (#4619). */
  terminalReason?: string;
}

interface DriverCheck {
  ok: boolean;
  /** Why the driver was skipped. */
  reason?: string;
  /** The same, as a closed code. */
  why?: ChatStartReason;
  errorCode?: string;
  versionStatus?: ChatCliVersionStatus;
  /** Set when the CLI works but the user isn't logged in; the CLI's own hint, if any. */
  login?: { hint?: string };
  /** Notes for the transcript when it is used (e.g. an untested CLI version). */
  notices: ChatRuntimeNotice[];
}

/** Paused after repeated failures, handshake, then version policy. Never spends tokens. */
async function checkDriver(driver: ChatDriver, key: string, binaryPath: string, env?: Record<string, string>, commandPrefix?: string, isolation?: ChatDriverProbeOptions['isolation']): Promise<DriverCheck> {
  const paused = driverPausedReason(key, Date.now(), binaryPath);
  if (paused) return { ok: false, reason: `${driverLabel(driver)} chat is paused after repeated failures (${paused})`, why: 'paused', notices: [] };
  const probe = await probeDriver(driver, binaryPath, env, commandPrefix, isolation && { isolation });
  if (!probe.handshakeOk) {
    return {
      ok: false,
      reason: `${driverLabel(driver)} handshake failed: ${probe.error ?? 'unknown error'}`,
      why: 'handshake_failed',
      ...(probe.errorCode && { errorCode: probe.errorCode }),
      notices: [],
    };
  }
  if (probe.needsLogin) {
    return { ok: false, reason: `${driverLabel(driver)} needs a login`, why: 'login_required', login: { hint: probe.loginHint }, notices: [] };
  }
  const verdict = evaluateCliVersion(driver.id, driver.provider, probe.cliVersion);
  const versionStatus: ChatCliVersionStatus = verdict.status === 'unknown' && probe.versionTransient ? 'lookup_failed' : verdict.status;
  if (verdict.status === 'known_bad' || verdict.status === 'below_min') {
    return { ok: false, reason: verdict.message, why: verdict.status === 'known_bad' ? 'version_known_bad' : 'version_below_min', versionStatus, notices: [] };
  }
  if (verdict.status !== 'untested' || !verdict.message) return { ok: true, versionStatus, notices: [] };
  // Expected whenever the CLI ships before chat is retested: log it; the view
  // shows it only alongside a real problem.
  appLog('core:chat', 'info', verdict.message, { meta: { driver: driver.id, cliVersion: verdict.version } });
  return { ok: true, versionStatus, notices: [{ level: 'info', code: 'untested_cli_version', message: verdict.message }] };
}

/**
 * How a chat start ended: in chat; not in chat, so the caller opens the
 * terminal; or cancelled (the agent was killed, or a newer start for it took
 * over), so the caller does nothing more.
 */
export type ChatStartResult = 'chat' | 'terminal' | 'cancelled' | 'failed';


/** A start refused before any driver ran it, with the reason to show. */
class ChatStartRefusedError extends Error { readonly telemetryName = 'ChatStartRefusedError'; }

/** Why an explicit-failure start ended in 'failed', for the caller to announce after the agent's exit. */
function chatStartFailed(facts: ChatStartFacts, providerId: string, reason: string): 'failed' {
  facts.failure = `${cliLabel(providerId)} chat didn't start: ${reason}`;
  return 'failed';
}

/**
 * Say why a start ended in 'failed'. Sent after the agent's exit broadcast,
 * so the agent shows as failed with this reason, not as asleep.
 */
export function announceChatStartFailure(agentId: string, facts: ChatStartFacts, context: { mission?: string; systemPrompt?: string }): void {
  // After the session started, the mission may have reached the agent: the
  // renderer then doesn't put it back in the composer as unsent.
  const mayHaveSent = facts.attempts.some((a) => a.reason === 'failed_after_session_start');
  notifyFallback(agentId, { level: 'warn', code: mayHaveSent ? CHAT_START_FAILED_AFTER_START_NOTICE : CHAT_START_FAILED_NOTICE, message: facts.failure ?? "Chat didn't start." }, context);
}

interface InflightStart {
  controller: AbortController;
  /** Set once the start has a runtime registered. */
  runtime?: ChatAgentRuntime;
  /** Whether prepare() ran, so there is MCP config to restore. */
  prepared: boolean;
  /** For the sleep reason when the start is killed before a runtime exists. */
  projectPath: string;
  /** Set before the abort: a kill, or a newer start for the agent. */
  cancelReason?: 'killed' | 'superseded';
  /** Keep a cancelled opening registered until Restart proves its process exited. */
  confirmRestartExit?: boolean;
}

/** One chat start at a time per agent. */
const inflightStarts = new Map<string, InflightStart>();

/**
 * Cancel the agent's chat start in progress, as a kill. A runtime that is
 * already registered is stopped, which ends it the usual way (config restore,
 * untrack, exit broadcast); before that, the same cleanup runs here. The
 * cancelled start then returns 'cancelled' and never falls back. Returns
 * false when no start was in progress.
 */
export async function cancelChatStart(
  agentId: string, opts: { throwOnFailure?: boolean; confirmRestartExit?: boolean; beforeStop?: () => void } = {},
): Promise<boolean> {
  const start = inflightStarts.get(agentId);
  if (!start) return false;
  if (!opts.confirmRestartExit) inflightStarts.delete(agentId);
  appLog('core:chat', 'info', 'Cancelling chat start', { meta: { agentId, reason: 'killed', runtimeRegistered: !!start.runtime } });
  start.cancelReason = 'killed';
  start.confirmRestartExit ||= opts.confirmRestartExit;
  start.controller.abort();
  if (start.runtime) {
    if (opts.confirmRestartExit) {
      const result = await start.runtime.stopForRestart();
      if (!result.exitConfirmed) throw new Error('The starting process has not confirmed exit. Press Restart to try again.');
    } else await start.runtime.stop(opts);
  } else {
    if (start.prepared) configPipeline.restoreForAgent(agentId);
    untrackAgent(agentId);
    // Sent before the exit, so the renderer reads it as a deliberate stop, not a failed launch (#2127).
    const sleep = chatSleepInfo('stopped', 0, takeKillRequest(agentId), undefined);
    if (sleep) trackSessionCapture(agentId, recordSleep(start.projectPath, agentId, sleep));
    broadcastAgentExit(agentId, 0);
  }
  if (inflightStarts.get(agentId) === start) inflightStarts.delete(agentId);
  return true;
}

/**
 * Stop every chat agent for quit or update (#2053): cancel the starts in
 * progress, then stop each running session. Each driver closes its CLI its
 * own way (the Agent SDK query, the Codex app-server, the Copilot server), and
 * each session ends the usual way: its native session id is saved, its MCP
 * config restored and its exit broadcast. Settles when every stop has, even
 * ones that fail.
 */
export async function stopAllChatAgents(): Promise<void> {
  await cancelAllChatStarts();
  await Promise.allSettled(listChatRuntimes().map((runtime) => runtime.stop()));
  await flushHelperEvals();
}

/** Cancel every chat start in progress, as kills. Settles when each cancel has. */
export async function cancelAllChatStarts(): Promise<void> {
  await Promise.allSettled([...inflightStarts.keys()].map((agentId) => cancelChatStart(agentId)));
}

/** Whether a chat start is in progress for an agent (it isn't running until it finishes). */
export function hasChatStartInFlight(agentId: string): boolean {
  return inflightStarts.has(agentId);
}

/**
 * Try to start the agent in chat. Returns 'chat' when it did; 'terminal'
 * means the caller should fall back to the terminal; 'cancelled' means the
 * start was cancelled and the caller must not start anything. `onStarting` is
 * called once a driver and CLI are found and the chat start really begins, so
 * a caller can tell a failed start (called, then 'terminal') from an agent
 * that was never chat.
 *
 * Only one start runs per agent: a new start cancels the one in progress
 * (closing its CLI without an exit broadcast), and cancelChatStart() cancels
 * it as a kill. A cancelled start, even one whose driver later times out,
 * never tries another driver, restores config or opens the terminal.
 *
 * Drivers are tried in fallback order. One is skipped when it is paused after
 * repeated failures, its handshake fails, or its CLI version is below the
 * minimum or known to be bad; a driver that fails to start counts a failure
 * and the next one is tried. Ending up on a lower driver or the terminal is
 * reported to the user with the reason.
 *
 * `facts`, when given, collects each driver tried and why the start ended
 * where it did, for the caller's telemetry.
 */
export function tryStartChatAgent(
  params: ChatSpawnParams,
  provider: OrchestratorProvider,
  commandPrefix: string | undefined,
  durableConfig: DurableAgentConfig | null | undefined,
  onStarting?: () => void,
  facts: ChatStartFacts = { attempts: [] },
): Promise<ChatStartResult> {
  return startChat(params, provider, commandPrefix, durableConfig, onStarting, facts);
}

/** Dormant until the preserved-input owner cuts over. Never exposes a terminal fallback. */
export class SavedChatDelivery {
  private blocked = false;
  private readonly batch: SavedChatParts & { readonly text: string };

  constructor(private agentId: string, batch: SavedChatParts & { text: string }, private owner: SavedChatOwner) {
    if (!batch.text.trim()) throw new Error('Empty saved chat envelope.');
    this.batch = { ...batch, savedIds: [...batch.savedIds] };
  }

  async start(
    kind: SavedChatIntent['kind'], params: Omit<ChatSpawnParams, 'mission' | 'missionRouted'>,
    provider: OrchestratorProvider, commandPrefix: string | undefined, durableConfig: DurableAgentConfig | null | undefined,
    facts: ChatStartFacts = { attempts: [] },
  ): Promise<SavedChatOutcome> {
    // Local-only handling proves non-admission but leaves a running chat. Its
    // registration lasts through stop (including a refused strict close).
    if (this.blocked || params.agentId !== this.agentId || hasChatRuntime(this.agentId) || hasChatStartInFlight(this.agentId)) {
      throw new Error('Saved chat delivery blocked.');
    }
    if (params.kind !== 'durable' || (kind === 'resume' && !params.resume) || (kind === 'fresh' && params.resume)
      || (params.resume && !params.sessionId)) throw new Error('Invalid saved chat start target.');
    this.blocked = true;
    const attempt = new SavedChatAttempt(this.owner, kind, this.batch);
    let start: SavedChatOutcome['start'] = 'failed';
    try {
      const result = await startChat({ ...params, strictResume: true, mission: this.batch.text, missionRouted: undefined },
        provider, commandPrefix, durableConfig, undefined, facts, attempt);
      if (result === 'chat' || result === 'cancelled') start = result;
    } catch {
      // telemetry-exempt: guard failures may include private input. Report the start and delivery separately.
      start = 'failed';
    }
    const outcome = await attempt.finish(start);
    this.blocked = outcome.status !== 'unsent';
    return outcome;
  }
}

async function startChat(
  params: ChatSpawnParams,
  provider: OrchestratorProvider,
  commandPrefix: string | undefined,
  durableConfig: DurableAgentConfig | null | undefined,
  onStarting: (() => void) | undefined,
  facts: ChatStartFacts,
  saved?: SavedChatAttempt,
): Promise<ChatStartResult> {
  const remote = captureRemoteManagementAuthority();
  if (remote) {
    remote();
    // runtime.start runs outside the remote management scope. Retain the exact
    // authority for saved input through the durable write and driver pre-write.
    const input = params.beforeInput;
    if (saved) params = { ...params, beforeInput: () => { input?.(); remote(); } };
    const original = params.beforeCreate;
    params = { ...params, beforeCreate: runtime => { original?.(runtime); remote(); } };
  }
  // Durable agents get chat; quick agents stay fire-and-forget unless someone
  // started them to talk to (from a phone), when they follow the same setting.
  if (params.kind !== 'durable' && !(params.kind === 'quick' && params.interactive)) return 'terminal';
  const recoveryAttempt = params.kind === 'durable' ? beginProviderAttempt(params.agentId, provider.id) : undefined;
  try {
  const resolved = resolveLaunchRuntimePreference(provider.id, durableConfig?.runtimeMode);
  if (resolved.mode !== 'chat') return saved ? 'failed' : 'terminal';
  if (providerDescriptor(provider.id)?.terminalOnlyHooks) await assertNoCopilotTerminalHooksForChat(params.cwd);
  const candidates = chatDriverCandidates(provider.id, resolved.driver);
  const unavailablePreference = resolved.driver && candidates[0]?.id !== resolved.driver
    ? `${DRIVER_LABELS[resolved.driver] ?? resolved.driver} is not registered for ${cliLabel(provider.id)}`
    : undefined;
  // With no driver registered (Antigravity before its registration gates pass),
  // there is no chat to fail: the agent opens in the CLI view as before. The
  // explicit, no-fallback failure below applies once a driver exists and its start fails.
  if (candidates.length === 0) {
    if (saved) return chatStartFailed(facts, provider.id, 'no chat driver is registered');
    if (unavailablePreference) notifyFallback(params.agentId, { level: 'warn', code: 'fallback', message: `Opened in the Terminal view: ${unavailablePreference}${copilotRecoveryHint(provider.id, resolved.driver)}` }, params);
    facts.terminalReason = unavailablePreference ?? `no chat driver is registered for ${cliLabel(provider.id)}`;
    appLog('core:chat', 'info', 'No chat driver registered for provider; using the terminal', {
      meta: { agentId: params.agentId, provider: provider.id },
    });
    facts.reason = 'no_driver';
    return 'terminal';
  }
  facts.preferredDriver = resolved.driver ?? candidates[0].id;
  if (!provider.getBinaryPath) {
    facts.reason = 'binary_missing';
    if (saved) return chatStartFailed(facts, provider.id, 'missing chat binary');
    return 'terminal';
  }
  let binaryPath: string;
  try {
    binaryPath = provider.getBinaryPath();
  } catch (err) {
    // telemetry-exempt: logFailure and the breadcrumb record the missing CLI.
    logFailure('core:chat', saved ? 'CLI binary not found for saved chat' : 'CLI binary not found for chat; using the terminal', err, { agentId: params.agentId, provider: provider.id });
    recordBreadcrumb('error', `chat.binary_missing.${codePart(provider.id)}`);
    facts.reason = 'binary_missing';
    if (saved || chatFailsExplicitly(provider.id)) {
      return chatStartFailed(facts, provider.id, `${cliLabel(provider.id)} wasn't found`);
    }
    facts.terminalReason = `${cliLabel(provider.id)} wasn't found`;
    return 'terminal';
  }

  const previous = inflightStarts.get(params.agentId);
  // Provider preflight can yield. A saved start never supersedes a new owner.
  if (saved && (previous || hasChatRuntime(params.agentId))) return 'failed';
  const start: InflightStart = { controller: new AbortController(), prepared: false, projectPath: params.projectPath };
  inflightStarts.set(params.agentId, start);
  if (previous) {
    appLog('core:chat', 'info', 'Cancelling chat start', { meta: { agentId: params.agentId, reason: 'superseded', runtimeRegistered: !!previous.runtime } });
    previous.cancelReason = 'superseded';
    previous.controller.abort();
    // Close the old CLI without onEnded: this start owns the agent id now.
    if (previous.runtime) {
      await previous.runtime.abandon();
      unregisterChatRuntime(params.agentId, previous.runtime);
    }
    // Undo its MCP injection now: this start snapshots the file again, and
    // the agent's one restore on exit would otherwise leave the old entry.
    if (previous.prepared) configPipeline.restoreForAgent(params.agentId);
  }
  onStarting?.();
  try {
    return await runChatStart(params, provider, commandPrefix, durableConfig, candidates, binaryPath, start, facts, recoveryAttempt, unavailablePreference, saved);
  } catch (err) {
    if (!(err instanceof ChatStartCancelledError)) {
      facts.reason = 'error';
      throw err;
    }
    appLog('core:chat', 'info', 'Chat start cancelled; not opening the terminal', { meta: { agentId: params.agentId } });
    facts.reason = start.cancelReason ?? 'killed';
    return 'cancelled';
  } finally {
    if (!start.confirmRestartExit && inflightStarts.get(params.agentId) === start) inflightStarts.delete(params.agentId);
  }
  } finally { finishProviderAttempt(params.agentId, recoveryAttempt); }
}

/** Wait for `pending` unless `signal` aborts first, which rejects with ChatStartCancelledError. It only stops waiting. */
export function untilCancelled<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    // A start already cancelled stays cancelled, even when `pending` has settled; its failure isn't left unhandled.
    pending.catch((): undefined => undefined);
    return Promise.reject(new ChatStartCancelledError());
  }
  return untilStartAborted(pending, signal, () => {}, () => new ChatStartCancelledError());
}

/** Exactly the environment passed to both a launch probe and session start. */
export function chatLaunchEnvironment(): Record<string, string> {
  return cleanSpawnEnv({ ...getShellEnvironment() });
}

async function runChatStart(
  params: ChatSpawnParams,
  provider: OrchestratorProvider,
  commandPrefix: string | undefined,
  durableConfig: DurableAgentConfig | null | undefined,
  candidates: ChatDriver[],
  binaryPath: string,
  start: InflightStart,
  facts: ChatStartFacts,
  recoveryAttempt: string | undefined,
  unavailablePreference?: string,
  saved?: SavedChatAttempt,
): Promise<ChatStartResult> {
  const { signal } = start.controller;
  /** Called after every await: a cancelled start stops where it is. */
  const checkpoint = () => {
    assertRemoteManagementAuthority();
    if (signal.aborted) throw new ChatStartCancelledError();
  };

  // Electron's inherited PATH may not contain Node for npm CLI shims. Match
  // the terminal launch and use the same effective env for probing, health
  // keys and the actual session.
  const launchEnv = chatLaunchEnvironment();
  const isolateMcps = params.quickManaged?.isolateMcps ?? effectiveIsolateMcps(durableConfig);
  const mcpNotices: ChatRuntimeNotice[] = [];
  const configured = () => resolveAgentMcpServers(params.projectPath, durableConfig ?? undefined, {
    cwd: params.cwd, conventions: provider.conventions, onNotice: (message) => mcpNotices.push({ level: 'warn', code: 'mcp_configuration', message }),
  });
  const preflightServers = params.quickManaged?.servers ?? (isolateMcps ? await configured() : undefined);
  const isolation = await buildMcpIsolation(provider.id, {
    isolateMcps,
    managedServerNames: Object.keys(preflightServers ?? {}),
    env: launchEnv,
    cwd: params.cwd,
  });
  checkpoint();
  const probeIsolation = isolation.extraArgs.length > 0
    ? { cwd: params.cwd, extraArgs: isolation.extraArgs, claudeStrictMcpConfig: isolation.claudeStrictMcpConfig }
    : undefined;
  const probeEnv = { ...launchEnv, ...isolation.env };
  const level = params.access ?? levelForFreeAgent(params.freeAgentMode, params.permissionMode);
  const resumeNativeSessionId = params.resume ? params.sessionId : undefined;
  appLog('core:chat', 'info', 'Chat start requested', {
    meta: {
      agentId: params.agentId,
      provider: provider.id,
      candidates: candidates.map((d) => d.id),
      resumeSessionId: resumeNativeSessionId ?? null,
      binaryPath,
    },
  });
  let prepared: { env: Record<string, string>; mcpServers: Record<string, unknown>; mcpHttpEndpoints: Record<string, McpHttpEndpoint>; mcpNotices: ChatRuntimeNotice[]; isolation: McpIsolationLaunch; nextStartNotices: ChatRuntimeNotice[]; continued?: { sessionId: string; lastSeq: number }; nonce: string } | undefined;

  // Probe lazily, in order, and stop at the first usable driver: the
  // preferred driver working means no other driver is probed or reported.
  const skipped: string[] = unavailablePreference ? [unavailablePreference] : [];
  let login: { hint?: string } | undefined;
  for (const [index, driver] of candidates.entries()) {
    const key = driverHealthKey(driver, binaryPath, probeEnv, commandPrefix, probeIsolation);
    const checkStartedAt = Date.now();
    const check = await checkDriver(driver, key, binaryPath, probeEnv, commandPrefix, probeIsolation);
    checkpoint();
    const attempt: ChatDriverAttempt = {
      driver: driver.id,
      checkMs: Date.now() - checkStartedAt,
      ...(check.versionStatus && { versionStatus: check.versionStatus }),
    };
    facts.attempts.push(attempt);
    appLog('core:chat', check.ok ? 'info' : 'warn', 'Chat driver check', {
      meta: {
        agentId: params.agentId,
        driver: driver.id,
        ok: check.ok,
        durationMs: attempt.checkMs,
        ...(check.reason ? { reason: check.reason } : {}),
        ...(check.login ? { loginRequired: true } : {}),
        ...(check.notices.length ? { notices: check.notices.map((n) => n.code) } : {}),
      },
    });
    if (!check.ok) {
      attempt.reason = check.why ?? 'handshake_failed';
      if (check.errorCode) attempt.errorCode = check.errorCode;
      skipped.push(check.reason ?? `${driverLabel(driver)} is unavailable`);
      // Every driver of a provider shares its login; don't try the next one.
      if (check.login) { login = check.login; break; }
      continue;
    }
    try {
      prepared ??= await prepare();
    } catch (err) {
      if (!(err instanceof ChatStartRefusedError)) throw err;
      attempt.reason = 'start_failed';
      skipped.push(err.message);
      break;
    }
    checkpoint();
    const fallbackNotice: ChatRuntimeNotice | undefined = index > 0 || unavailablePreference !== undefined
      ? { level: 'warn', code: 'fallback', message: `Using ${driverLabel(driver)}: ${skipped.join('; ')}` }
      : undefined;
    const sessionStartedAt = Date.now();
    const outcome = await startChatRuntime(driver, [...(fallbackNotice ? [fallbackNotice] : []), ...check.notices, ...prepared.mcpNotices, ...prepared.nextStartNotices, ...(params.contextWindowNotice ? [params.contextWindowNotice] : [])], prepared);
    attempt.sessionStartMs = Date.now() - sessionStartedAt;
    // Covers a start whose driver timed out after the cancel: it never counts
    // as a driver failure, tries the next driver or falls back.
    checkpoint();
    if (!('error' in outcome)) {
      recordDriverSuccess(key);
      if (recoveryAttempt) noteProviderRecovery(params.agentId, recoveryAttempt, 'chat_ready');
      const resumeOpen = start.runtime?.getResumeOpen();
      if (resumeOpen) {
        facts.resumeHonored = resumeOpen.honored;
        if (resumeOpen.timing) facts.resumeTiming = resumeOpen.timing;
      }
      if (fallbackNotice) notifyFallback(params.agentId, fallbackNotice, params);
      return 'chat';
    }
    if (outcome.errorCode) attempt.errorCode = outcome.errorCode;
    if (outcome.sessionStarted) {
      attempt.reason = 'failed_after_session_start';
      // The CLI may already have the mission: don't hand it to another driver.
      skipped.push(`${driverLabel(driver)} failed after its session started: ${outcome.error}`);
      break;
    }
    if (isLoginRequiredError(outcome.error)) {
      // Not the driver's fault, and every driver of a provider shares the login.
      attempt.reason = 'login_required';
      attempt.errorCode ??= 'auth_required';
      skipped.push(`${driverLabel(driver)} needs a login: ${outcome.error}`);
      login = {};
      break;
    }
    // A stale resume id fails every driver alike, and a model the account isn't
    // offered is the account's, not the driver's: neither says anything about its health.
    if (!resumeNativeSessionId && outcome.errorCode !== 'model_unavailable') recordDriverFailure(key, `session start failed: ${outcome.error}`, Date.now(), binaryPath);
    noteChatStartFailure(params.agentId, outcome.error);
    attempt.reason = 'start_failed';
    skipped.push(`${driverLabel(driver)} failed to start: ${outcome.error}`);
  }

  if (prepared) {
    agentRegistry.setRuntime(params.agentId, 'pty');
    configPipeline.restoreForAgent(params.agentId);
    // No chat session took the notices for this start (#3240): the terminal start says them instead.
    if (!facts.attempts.some((a) => a.reason === 'failed_after_session_start')) {
      for (const notice of prepared.nextStartNotices) noteNextStartNotice(params.agentId, notice);
    }
  }
  facts.reason = facts.attempts[facts.attempts.length - 1]?.reason ?? 'error';
  if (login && recoveryAttempt) noteProviderRecovery(params.agentId, recoveryAttempt, 'login_required');
  if (saved || chatFailsExplicitly(provider.id)) {
    return chatStartFailed(facts, provider.id, skipped.join('; ') || 'the chat session ended before it started');
  }
  facts.terminalReason = login ? `${cliLabel(provider.id)} requires sign-in` : skipped.join('; ') || 'the chat session ended before it started';
  // The terminal is where the CLI's own login flow works.
  notifyFallback(params.agentId, login
    ? {
        level: 'info',
        code: 'login_required',
        message: `${cliLabel(provider.id)} requires sign-in. Chat did not start. A terminal has been requested for the provider's own login flow; its availability is not yet confirmed.`,
      }
    : { level: 'warn', code: 'fallback', message: `Opened in the Terminal view: ${skipped.join('; ')}${copilotRecoveryHint(provider.id, candidates[0]?.id, skipped.join('; '))}` }, params);
  return 'terminal';

  /** Nonce, Clubhouse MCP bridge + project servers and env: once, before the first start attempt. */
  async function prepare(): Promise<NonNullable<typeof prepared>> {
    const nonce = randomUUID();

    // Every agent gets the bridge and its MCP servers: the Clubhouse MCP always runs.
    // Resolve before bridge injection or any write, including on a missing local file.
    const configuredServers = preflightServers ?? await configured();
    if (isolation.limitationNote) mcpNotices.push({ level: 'warn', code: 'mcp_isolation_unavailable', message: isolation.limitationNote });
    checkpoint();
    const explicitMcp = chatFailsExplicitly(provider.id);
    if (explicitMcp) {
      // A configured server named `clubhouse` would run instead of the bridge
      // ("the server that is already running keeps it"): refuse. A bridge
      // entry left by Clubhouse itself isn't one.
      const others = Object.fromEntries(Object.entries(configuredServers).filter(([, def]) => !isClubhouseMcpEntry(def)));
      const collision = await checkClubhouseCollisions({ projectServers: others });
      checkpoint();
      if (collision.ok === false) throw new ChatStartRefusedError(collision.reason);
    }
    agentRegistry.setNonce(params.agentId, nonce);
    agentRegistry.setRuntime(params.agentId, 'chat');
    start.prepared = true;
    const mcpJsonPath = path.join(params.cwd, provider.conventions.mcpConfigFile || '.mcp.json');
    // Antigravity chat gets the bridge only in session/new: the workspace file
    // too would put two `clubhouse` servers in one session.
    const injectFile = provider.conventions.settingsFormat !== 'toml' && !explicitMcp && !isolation.claudeStrictMcpConfig && !isCopilotWorkspaceMcpPath(mcpJsonPath);
    const requireBridge = params.strictManagedMcp || isolateMcps;
    if (injectFile && params.kind === 'quick') assertWorkspaceConfigPath(params.cwd, mcpJsonPath);
    if (injectFile) await configPipeline.snapshotFile(params.agentId, mcpJsonPath, ...(params.kind === 'quick' ? [params.cwd] as const : [] as const));
    let mcpPort = 0;
    try {
      // A cancel ends the wait at once; the shared bridge keeps starting for everyone else.
      mcpPort = await untilCancelled(waitMcpBridgeReady(), signal);
      // A newer start has its own nonce: don't overwrite its MCP config with this one.
      checkpoint();
      if (requireBridge && mcpPort <= 0) throw new MobileControlError('managed_mcp_unavailable');
      if (injectFile) await injectClubhouseMcp(params.cwd, params.agentId, mcpPort, provider.conventions);
    } catch (err) {
      // Antigravity refused its config (#3793): starting would run an unintended MCP setup.
      if (err instanceof ChatStartCancelledError || err instanceof RemoteManagementAuthorityError || err instanceof AntigravityMcpConfigError || err instanceof UnsafeWorkspaceConfigError) throw err;
      if (err instanceof MobileControlError || requireBridge) {
        if (injectFile) configPipeline.restoreForAgent(params.agentId);
        throw err instanceof MobileControlError ? err : new MobileControlError('managed_mcp_unavailable');
      }
      logFailure('core:mcp', 'MCP bridge injection skipped for chat agent', err, { agentId: params.agentId });
    }
    const mcpServers = {
      ...configuredServers,
      // The bridge is last so a configured server of the same name can't shadow it.
      ...(mcpPort > 0 ? { clubhouse: buildClubhouseMcpDef(mcpPort, params.agentId) } : {}),
    };
    // The bridge's own endpoint, for drivers whose agent takes HTTP MCP
    // servers (Copilot, #2240). The
    // nonce header is resolved from `env` by the driver, so it too travels
    // only over the RPC pipe.
    const mcpHttpEndpoints: Record<string, McpHttpEndpoint> = mcpPort > 0
      ? { clubhouse: { url: agentEndpointUrl(mcpPort, params.agentId), headersFromEnv: { [NONCE_HEADER]: CLUBHOUSE_NONCE_ENV } } }
      : {};
    const env: Record<string, string> = {
      ...launchEnv,
      ...isolation.env,
      CLUBHOUSE_AGENT_ID: params.agentId,
      // The only place the nonce goes: the bridge inherits it from the CLI
      // (Codex via env_vars, Copilot via the HTTP endpoint's header), never a file (#2222).
      CLUBHOUSE_HOOK_NONCE: nonce,
      ...(mcpPort > 0 ? { CLUBHOUSE_MCP_PORT: String(mcpPort) } : {}),
    };
    setAgentScratchEnv(env, params.agentId);
    // No bridge here: never point the agent at a port from its base env (#2620).
    if (mcpPort <= 0) delete env.CLUBHOUSE_MCP_PORT;
    // A server whose variables aren't set won't start: say which, by name, in the chat and Details (D95).
    // A command prefix (such as `source .env`) can set them, and Clubhouse can't see what it sets, so then nothing is said.
    const envProblems = commandPrefix ? [] : missingMcpEnv(configuredServers, env);
    for (const problem of envProblems) mcpNotices.push({ level: 'warn', code: 'mcp_server_env_missing', message: missingEnvNotice(problem) });
    if (durableConfig?.managed) await noteMcpStartProblems(params.agentId, envProblems);
    const continued = resumeNativeSessionId ? await findChatSessionFor(params.agentId, resumeNativeSessionId) : undefined;
    // Such as "started fresh" (#3240): said once, in whichever session starts.
    const nextStartNotices = takeNextStartNotices(params.agentId);
    return { env, mcpServers, mcpHttpEndpoints, mcpNotices, isolation, nextStartNotices, continued, nonce };
  }

  /**
   * Start the agent on one driver. `sessionStarted` says whether the driver
   * session was up before the failure (then the mission may have reached it).
   */
  async function startChatRuntime(
    driver: ChatDriver,
    startNotices: ChatRuntimeNotice[],
    { env, mcpServers, mcpHttpEndpoints, isolation, continued, nonce }: NonNullable<typeof prepared>,
  ): Promise<{ ok: true } | { ok: false; error: string; errorCode?: string; sessionStarted: boolean }> {
    let sessionStarted = false;
    let guardPending = true;
    let guardFailed = false;
    /** Recorded once the start succeeds: a start that fails falls back to the terminal, which records its own. */
    let resumeResult: ReturnType<typeof chatResumeResult> | undefined;
    /** `exitCode` marks the session's end, the one write recorded as its capture (#2305). */
    const recordChatSession = (id: string, exitCode?: number) => {
      const captured = (result: 'captured' | 'persist_failed') => {
        if (exitCode === undefined) return;
        recordSessionCapture({ orchestrator: provider.id, agentId: params.agentId, runtime: 'chat', result, source: 'provider_reported', exitCode });
      };
      // Tracked so quit and update wait for it before the final config flush (#2053).
      trackSessionCapture(params.agentId, outsideRemoteManagementCall(() => touchSessionEntry(params.projectPath, params.agentId, id, provider.id)).then(() => captured('captured'), (err) => {
        logFailure('core:chat', 'Failed to persist native session id', err, { agentId: params.agentId });
        noteSessionCaptureFailure(params.agentId);
        captured('persist_failed');
      }));
    };
    let stopIdleWatch = () => {};
    const cleanup = (reason: SessionEndReason, exitCode: number) => outsideRemoteManagementCall(() => {
      stopIdleWatch();
      // The session's last activity is when it ended.
      const nativeId = runtime.getNativeSessionId();
      if (nativeId) recordChatSession(nativeId, exitCode);
      else recordSessionCapture({ orchestrator: provider.id, agentId: params.agentId, runtime: 'chat', result: 'kept_previous', source: 'none', exitCode });
      configPipeline.restoreForAgent(params.agentId);
      unregisterChatRuntime(params.agentId, runtime);
      untrackAgent(params.agentId);
      appLog('core:chat', 'info', 'Chat session ended', { meta: { agentId: params.agentId, reason, exitCode } });
      const sleep = chatSleepInfo(reason, exitCode, takeKillRequest(params.agentId), runtime.idleSleptAfterMs);
      if (sleep) trackSessionCapture(params.agentId, recordSleep(params.projectPath, params.agentId, sleep));
      recordBreadcrumb(exitCode === 0 ? 'event' : 'error', `chat.ended.${codePart(reason)}`, exitCode);
      broadcastAgentExit(params.agentId, exitCode);
    });

    const runtime: ChatAgentRuntime = new ChatAgentRuntime({
      agentId: params.agentId,
      provider: provider.id,
      driverId: driver.id,
      cwd: params.cwd,
      richMedia: () => isGraduatedFeatureOn(RICH_CHAT_CONTENT_FLAG),
      // Read from the env the CLI runs with: COPILOT_HOME moves it.
      sessionOutputDir: (nativeSessionId) => sessionOutputDir(provider.id, nativeSessionId, env),
      level,
      ...(params.model && { model: params.model }),
      // A resumed session already has its instructions; only new sessions need them.
      systemPrompt: resumeNativeSessionId ? undefined : params.systemPrompt,
      resumeNativeSessionId,
      sessionId: continued?.sessionId,
      lastSeq: continued?.lastSeq,
      startNotices,
      ...((saved || params.beforeInput) && { beforeInput: () => {
        try {
          params.beforeInput?.();
          if (saved) checkpoint();
          if (getAgentRuntime(params.agentId) !== runtime) throw new Error('The chat runtime changed before initial input.');
        } catch (error) { guardFailed = true; throw error; }
      } }),
      idleTimeoutMs: () => chatIdleTimeoutMs(params.agentId),
      // An orchestrator waiting on its helpers is idle, but their reports reach
      // only a running parent (#4356). Asked again each period, so it sleeps one
      // period after its last helper stops.
      shouldIdleSleep: () => !hasActiveHelpers(params.agentId),
      ...(durableConfig?.parentAgentId && {
        onTurnCutOff: () => captureHelperTurnCutOff(params.agentId),
        onContextCleared: () => captureHelperContextCleared(params.agentId),
      }),
      startSession: async (resumeId, startSignal, assertAuthorized) => {
        if (guardPending && (params.beforeCreate || params.prepareRestartCandidate)) {
          try {
            params.beforeCreate?.(runtime);
            if (getAgentRuntime(params.agentId) !== runtime) throw new Error('The chat runtime changed before process creation.');
          } catch (error) {
            guardFailed = true;
            throw error;
          }
        }
        guardPending = false;
        assertExecutionPolicy(provider.id, 'chat', params, params.resume);
        // Replacement authority belongs to this clear, never to the initial Ask.
        if (assertAuthorized) {
          assertAuthorized();
          if (startSignal?.aborted) throw new ChatStartCancelledError();
          if (getAgentRuntime(params.agentId) !== runtime) throw new Error('The chat runtime changed before replacement submission.');
        }
        const launchedAt = Date.now();
        const session = await driver.start({
        agentId: params.agentId,
        provider: provider.id,
        cwd: params.cwd,
        binaryPath,
        env,
        commandPrefix,
        model: params.model,
        ...(params.contextWindow ? { contextWindow: params.contextWindow } : {}),
        ...(params.effort ? { effort: params.effort } : {}),
        level,
        ...(params.sandbox && { sandbox: params.sandbox }),
        ...(params.approvalPolicy && { approvalPolicy: params.approvalPolicy }),
        systemPrompt: params.systemPrompt,
        resumeNativeSessionId: resumeId,
        mcpServers,
        mcpHttpEndpoints,
        ...(isolation.claudeStrictMcpConfig && { claudeStrictMcpConfig: true }),
        ...(isolation.codexMcpIsolation && { codexMcpIsolation: isolation.codexMcpIsolation }),
        ...(isolation.copilotDisabledMcpServers && { copilotDisabledMcpServers: isolation.copilotDisabledMcpServers }),
        ...((params.extraArgs?.length || (!isolation.claudeStrictMcpConfig && isolation.extraArgs.length)) && {
          extraArgs: [...(params.extraArgs ?? []), ...(isolation.claudeStrictMcpConfig ? [] : isolation.extraArgs)],
        }),
        ...(params.preapprovedClubhouseTools?.length ? { preapprovedClubhouseTools: params.preapprovedClubhouseTools } : {}),
        ...(params.loadAllTools ? { loadAllTools: true } : {}),
        ...(startSignal ? { signal: startSignal } : {}),
        ...(['codex_app_server', 'antigravity_acp', 'copilot_sdk'].includes(driver.id) && assertAuthorized ? { assertAuthorized } : {}),
        });
        if (params.strictResume && resumeId && (session.nativeSessionId !== resumeId || session.resumeFallback)) {
          await session.close();
          throw new Error('resume_not_honored');
        }
        if (chatFailsExplicitly(provider.id)) {
          // The agent has the Clubhouse MCP only once the bridge authenticated
          // with this launch's nonce (#3793); otherwise the start is refused,
          // before any message is sent. The deadline is the terminal path's,
          // unmeasured until V3 shows when agy starts stdio MCP servers.
          const fence = await awaitAuthenticatedBridge(
            { agentId: params.agentId, expectedNonce: nonce, launchedAt, deadlineMs: ANTIGRAVITY_BRIDGE_AUTH_DEADLINE_MS, ...(startSignal && { signal: startSignal }) },
            { getAgentNonce, getCurrentAgentConnection, onAgentMcpConnected, onAuthChange: (listener) => agentRegistry.onAuthChange(listener) },
          );
          if (fence.ok === false) {
            await session.close();
            throw new Error(FENCE_REASONS[fence.reason]);
          }
        }
        sessionStarted = true;
        if (resumeId) resumeResult = chatResumeResult(resumeId, session.nativeSessionId, session.resumeFallback);
        return session;
      },
      beforePrompt: () => captureBeforePrompt(params.agentId),
      // A hands-off orchestrator's helper asks its orchestrator, not the user (#2366).
      routeQuestion: (question) => routeHelperQuestion(params.agentId, question),
      // Its orchestrator can't answer a permission prompt, and nobody else is watching for one.
      // Not for a run a person started: they expect its prompts.
      ...(params.kind === 'durable' && params.unattended === true && { unattended: () => isRunByAnotherAgent(params.agentId, durableConfig?.parentAgentId) }),
      // Into the agent's session history (the Sessions picker), not just
      // lastSessionId, as a terminal run's exit does.
      onNativeSessionId: (id) => recordChatSession(id),
      onEnded: cleanup,
    });

    appLog('core:chat', 'info', 'Starting chat agent', {
      meta: {
        agentId: params.agentId,
        provider: provider.id,
        driver: driver.id,
        level,
        resumed: !!resumeNativeSessionId,
        resumeSessionId: resumeNativeSessionId ?? null,
        continuedChatSession: continued?.sessionId ?? null,
        mcpServers: Object.keys(mcpServers),
        // What the driver's child gets: the login shell env plus overrides.
        env: summarizeSpawnEnv(env),
      },
    });

    registerChatRuntime(runtime);
    start.runtime = runtime;
    params.observeCandidate?.(runtime);
    // The agent's own auto-sleep (#2143): read from its config now, and
    // applied live when the details card or settings change it.
    setAgentIdleSleep(params.agentId, durableConfig?.idleSleep);
    stopIdleWatch = onAgentIdleSleepChange(params.agentId, () => runtime.idleTimeoutChanged());
    try {
      await outsideRemoteManagementCall(async () => {
        // Before runtime.start(): the runtime takes held input and resume facts only while nothing is opening.
        // beforeCreate still checks authority right before the process is created.
        if (params.prepareRestartCandidate) {
          const stopped = () => signal.aborted || runtime.wasStopped;
          try { await params.prepareRestartCandidate(runtime); }
          catch (error) { guardFailed = !stopped(); throw error; }
          if (stopped()) throw new ChatStartCancelledError();
        }
        await (saved
          ? runtime.start(params.mission, params.missionRouted, saved)
          : runtime.start(params.mission, params.missionRouted));
      });
      if (saved && (signal.aborted || runtime.wasStopped)) throw new ChatStartCancelledError();
      try { params.observeStarted?.(runtime); }
      catch { /* telemetry-exempt: read-only display observations never affect runtime lifecycle. */ }
      if (resumeResult) recordResumeOutcome(provider.id, params.agentId, resumeResult, 'chat');
      return { ok: true };
    } catch (err) {
      const cancelled = signal.aborted || runtime.wasStopped;
      if (saved && cancelled) {
        // Delivery can settle before close. A kill owns stop and onEnded, or
        // leaves this runtime registered for another strict stop. A superseding
        // start owns abandon/unregister instead, so no onEnded removes the watch.
        if (start.cancelReason === 'superseded') stopIdleWatch();
        throw new ChatStartCancelledError();
      }
      stopIdleWatch();
      // stop() already ended a killed one the usual way. A replaced or failed one is
      // closed here without firing onEnded: another start or a fallback reuses this
      // agent id, and a late untrack/exit broadcast would hit it.
      if (!cancelled || !start.confirmRestartExit) {
        await runtime.abandon();
        unregisterChatRuntime(params.agentId, runtime);
      }
      if (guardFailed) {
        start.prepared = false;
        agentRegistry.setRuntime(params.agentId, 'pty');
        await configPipeline.restoreForAgent(params.agentId);
        if (!sessionStarted) {
          for (const notice of prepared.nextStartNotices) noteNextStartNotice(params.agentId, notice);
        }
        throw err;
      }
      if (cancelled) {
        if ((err as { code?: unknown })?.code === 'chat_input_outcome_unknown') throw err;
        throw new ChatStartCancelledError();
      }
      const message = errorText(err);
      appLog('core:chat', 'warn', 'Chat start failed', { meta: { agentId: params.agentId, driver: driver.id, error: new LogRedactor([], [params.mission ?? '', params.systemPrompt ?? '']).text(message), sessionStarted } });
      recordBreadcrumb('error', `chat.start_failed.${codePart(driver.id)}`);
      const code = errorCodeOf(err);
      return { ok: false, error: message, ...(code && { errorCode: code }), sessionStarted };
    }
  }
}

