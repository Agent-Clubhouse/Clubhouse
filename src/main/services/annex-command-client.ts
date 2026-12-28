/**
 * Commands to another computer. Each names the run of that computer it is meant for (its
 * epoch), and is answered by a receipt. What a person answers or reviews keeps its own call,
 * apart from the commands a window may send freely. The reads whose answer counts only on the
 * connection it was asked on are here too.
 */
import { randomUUID } from 'crypto';
import { isAgentRuntimeInfo, isRuntimeSwitchResult, type AgentRuntimeInfo, type AgentRuntimeSwitchResult, type RuntimeMode } from '../../shared/agent-runtime-switch';
import { isAgentSessionResumeResult, type AgentSessionResumeResult } from '../../shared/agent-session-resume';
import { UPDATE_RECOVERY_PATH, isUpdateRecovery, isUpdateRecoveryAction, type UpdateRecovery, type UpdateRecoveryAction } from '../../shared/annex-update-recovery';
import type { AppUpdateMode } from '../../shared/app-update';
import { DESKTOP_REMOTE_COMMANDS } from '../../shared/desktop-mobile-commands';
import type { MobileReceipt } from '../../shared/mobile-control';
import type { AgentCallHosts } from './annex-agent-call-client';
import type { AnnexSend } from './annex-parity-call';

/** One captured connection to a computer, and whether it is still that one. */
interface CommandConnection { machine: string; current(): boolean }
export interface CommandHosts {
  send(machine: string, input: Parameters<AnnexSend>[1] & { updateRecovery?: boolean }): ReturnType<AnnexSend>;
  sendJson: AgentCallHosts['sendJson'];
  captureConnection(machine: string): CommandConnection | null;
  /** Its helper routing was read: these are the providers it has. */
  helperRoutingRead(machine: string, providers: Record<string, unknown>): void;
}

/** A host's own refusal of an update command, in the host's fixed wording. */
export class RemoteAppUpdateRefusal extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = 'RemoteAppUpdateRefusal'; }
}

const REMOTE_UPDATE_ACCESS_REFUSALS = new Set(['unauthorized', 'client_certificate_required', 'authorization_revoked', 'forbidden']);
/** The host's fixed update refusals (app-update-request.ts) whose wording may cross back as-is. */
const REMOTE_UPDATE_REFUSALS = new Set(['update_unsupported', 'update_check_running', 'update_request_active', 'update_not_ready', 'update_approval_capacity']);

/** The Dispatcher settings route's answer while it is off: only Forget everything's confirmation, once it exists. */
function isDispatcherOffRead(body: unknown): body is { error: 'dispatcher_off'; forgetEverything?: { expectedState: string | null } } {
  const b = body as { error?: unknown; forgetEverything?: { expectedState?: unknown } } | null;
  if (!b || b.error !== 'dispatcher_off') return false;
  if (b.forgetEverything === undefined) return true;
  return !!b.forgetEverything && typeof b.forgetEverything === 'object' && (b.forgetEverything.expectedState === null || typeof b.forgetEverything.expectedState === 'string');
}

/** A receipt GET after an accepted policy command: this many reads, this far apart (about 4 seconds in all). */
const SETTINGS_RECEIPT_POLLS = 5;
const SETTINGS_RECEIPT_POLL_MS = 1000;
/** The host's invalid_command refusal: it answers 400 with no command id because it never read one. */
function isPlainParseRefusal(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;
  const b = body as { commandId?: unknown; status?: unknown; error?: { code?: unknown } };
  return b.commandId === undefined && b.status === 'rejected' && !!b.error && typeof b.error === 'object' && b.error.code === 'invalid_command';
}

/** The host epoch a person's form was filled in under. Never one read later. */
function reviewedEpoch(command: Record<string, unknown>, missing: string): string {
  const { epoch } = command;
  if (typeof epoch !== 'string' || !epoch || epoch.length > 128 || /\s/.test(epoch)
    || Array.from(epoch).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) throw new Error(missing);
  return epoch;
}

export function commandCalls({ send, sendJson, captureConnection, helperRoutingRead }: CommandHosts) {
  /** Each connected satellite's command epoch, read from its chat pages or capabilities. */
  const satelliteEpochs = new Map<string, string>();

  function rememberEpoch(fingerprint: string, body: unknown): void {
    const epoch = (body as { epoch?: unknown } | null)?.epoch;
    if (typeof epoch === 'string' && epoch) satelliteEpochs.set(fingerprint, epoch);
  }

  function forgetEpoch(fingerprint: string): void {
    satelliteEpochs.delete(fingerprint);
  }

  async function currentEpoch(fingerprint: string, fresh = false): Promise<string> {
    const known = satelliteEpochs.get(fingerprint);
    if (known && !fresh) return known;
    const res = await sendJson(fingerprint, 'GET', '/api/v1/mobile/capabilities');
    rememberEpoch(fingerprint, res.body);
    const epoch = satelliteEpochs.get(fingerprint);
    if (!epoch) throw new Error('No command epoch from that computer');
    return epoch;
  }

  /**
   * Sends a chat command for a satellite's agent, and answers its receipt (a
   * rejection is a receipt too, not a throw). For a fresh command (no caller
   * commandId), a stale epoch is read again once and sent with a new id. When
   * a caller supplies a commandId, an epoch mismatch clears the cached epoch
   * and returns the refusal without resubmitting into a new host epoch.
   */
  async function sendChatCommand(fingerprint: string, command: Record<string, unknown>, commandId?: string): Promise<unknown> {
    if (!(DESKTOP_REMOTE_COMMANDS as readonly unknown[]).includes(command.type)) throw new Error('Unsupported remote command');
    if (command.type === 'agent.restart' || command.type === 'dispatcher.restart') return postRestartCommand(fingerprint, command);
    return postMobileCommand(fingerprint, command, commandId);
  }

  /** Fixed recovery surface. A pending approval is answered only by the dedicated human IPC. */
  async function requestUpdateRecovery(fingerprint: string, action?: UpdateRecoveryAction, signal?: AbortSignal): Promise<UpdateRecovery> {
    if (action !== undefined && !isUpdateRecoveryAction(action)) throw new Error('Invalid update recovery action');
    const read = async (): Promise<UpdateRecovery> => {
      const response = await send(fingerprint, { method: 'GET', path: UPDATE_RECOVERY_PATH, timeoutMs: 15_000, maxResponseBytes: 128 * 1024, updateRecovery: true, signal });
      if (response.status !== 200) throw new Error('This host does not offer update recovery, or refused access. Update it locally if needed.');
      const state: unknown = JSON.parse(response.body.toString('utf8'));
      if (!isUpdateRecovery(state) || state.machine.fingerprint.toLowerCase() !== fingerprint.toLowerCase()) throw new Error('Invalid host update recovery response');
      return state;
    };
    const state = await read();
    if (!action) return state;
    let command: Record<string, unknown>;
    if (action.kind === 'answer') {
      const approval = state.approval;
      if (!approval || approval.requestId !== action.requestId || !approval.answers.includes(action.choice)) throw new Error('This update approval expired or changed. Refresh and review it again.');
      command = { type: 'grant.answer', requestId: action.requestId, answer: action.choice, ...(action.updateMode && { updateMode: action.updateMode }) };
    } else command = { type: action.kind === 'check' ? 'app.update.check' : 'app.update.request' };
    const response = await send(fingerprint, { method: 'POST', path: '/api/v1/mobile/commands', timeoutMs: 30_000, maxResponseBytes: 128 * 1024, updateRecovery: true, signal,
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...command, version: 1, epoch: state.epoch, commandId: randomUUID() }) });
    if (response.status === 401 || response.status === 403) throw new Error('The host refused update access. Reconnect or pair again before retrying.');
    let receipt: MobileReceipt;
    try { receipt = JSON.parse(response.body.toString('utf8')); }
    catch { throw new Error('The host returned an unreadable update response. The outcome is unconfirmed; refresh before retrying.'); }
    if (response.status < 200 || response.status >= 300) throw new Error(receipt?.error?.message || `The host refused the update action (HTTP ${response.status}). Refresh before retrying.`);
    if (receipt?.status !== 'completed') throw new Error(receipt?.error?.message || 'The host did not confirm the update action. Refresh before retrying.');
    try { return await read(); }
    catch (error) {
      // The human answer was confirmed before the host went away for its restart.
      if (action.kind !== 'answer' || action.choice !== 'allow_once' || action.updateMode !== 'now') throw error;
      return { ...state, approval: null, update: { ...state.update, reason: 'Update approved; host is restarting.', request: {
        requestId: action.requestId, version: state.approval!.version, state: 'restarting', expiresAt: null, error: null,
      } } };
    }
  }

  /**
   * Only the host's fixed check and request commands. Approval answers stay with a person's click.
   * Anything but a completed receipt or an allowlisted refusal (failed, pending, outcome unknown)
   * is unconfirmed and says to check the host's update status before retrying.
   */
  async function remoteAppUpdateCommand(fingerprint: string, type: 'app.update.check' | 'app.update.request', unconfirmed: string): Promise<unknown> {
    const receipt = await postMobileCommand(fingerprint.toLowerCase(), { type }) as MobileReceipt | null;
    if (receipt?.status === 'completed') return receipt.result;
    const error = receipt && typeof receipt === 'object' ? (receipt as { error?: unknown }).error : undefined;
    const code = error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code.slice(0, 128) : null;
    if (code && REMOTE_UPDATE_ACCESS_REFUSALS.has(code)) throw new RemoteAppUpdateRefusal(code, 'The host refused update access. Reconnect or pair again before retrying.');
    const message = typeof (error as { message?: unknown } | undefined)?.message === 'string' ? (error as { message: string }).message : null;
    if (receipt?.status === 'rejected' && code && REMOTE_UPDATE_REFUSALS.has(code) && message && message !== code) {
      throw new RemoteAppUpdateRefusal(code, message.slice(0, 500));
    }
    throw new RemoteAppUpdateRefusal(code ?? (receipt?.status === 'pending' ? 'command_pending' : 'command_unconfirmed'), unconfirmed);
  }

  /** Request only: the target host creates its app-wide human approval. */
  function requestRemoteAppUpdate(fingerprint: string): Promise<unknown> {
    return remoteAppUpdateCommand(fingerprint, 'app.update.request', 'The target computer did not confirm an update approval request. Check its update status before retrying.');
  }

  /** The host's own manual update check; it never requests or installs an update. */
  function checkRemoteAppUpdate(fingerprint: string): Promise<unknown> {
    return remoteAppUpdateCommand(fingerprint, 'app.update.check', 'The target computer did not confirm an update check. Check its update status before retrying.');
  }

  /**
   * A person's answer, from this computer's UI, to a Clubhouse permission request
   * waiting on another computer (#3354). That computer checks it again: still
   * pending, still offered. Main only; the IPC behind it is a person's click.
   */
  function answerRemoteGrantRequest(fingerprint: string, requestId: string, answer: string, reviewedDigest?: string, updateMode?: AppUpdateMode): Promise<unknown> {
    return postMobileCommand(fingerprint, { type: 'grant.answer', requestId, answer, ...(reviewedDigest && { reviewedDigest }), ...(updateMode && { updateMode }) });
  }

  /** Called by human chat permission/question controls; never by the generic command channel. */
  async function answerRemoteChatInteraction(fingerprint: string, command: Record<string, unknown>): Promise<unknown> {
    if (command.type !== 'chat.permission' && command.type !== 'chat.question') throw new Error('Unsupported chat answer');
    return postMobileCommand(fingerprint, command);
  }

  /** Called only by the helper request UI's explicit human Approve/Decline actions. */
  function answerRemoteHelperRequest(fingerprint: string, requestId: string, answer: 'approve' | 'decline', force = false): Promise<unknown> {
    if (answer !== 'approve' && answer !== 'decline') throw new Error('Unsupported helper answer');
    return postMobileCommand(fingerprint, { type: answer === 'approve' ? 'helper.approve' : 'helper.decline', requestId, ...(answer === 'approve' && force && { force: true }) });
  }

  /** Existing phone lifecycle commands, with host-confirmed completion. */
  async function sendLifecycleCommand(fingerprint: string, command: Record<string, unknown>): Promise<unknown> {
    if (!['agent.start', 'agent.stop', 'agent.spawn'].includes(String(command.type))) throw new Error('Unsupported lifecycle command');
    const receipt = await postMobileCommand(fingerprint, command) as MobileReceipt;
    if (receipt?.status !== 'completed') throw new Error(receipt?.error?.message || receipt?.error?.code || 'The host did not confirm this action. Check the agent before retrying.');
    return receipt.result;
  }

  /** Long turn-end restarts retain one command identity while waiting for the host's receipt. */
  async function postRestartCommand(fingerprint: string, command: Record<string, unknown>): Promise<unknown> {
    let epoch = await currentEpoch(fingerprint, false);
    let commandId = randomUUID();
    const deadline = Date.now() + 31 * 60_000;
    let retriedEpoch = false;
    while (Date.now() < deadline) {
      const response = await sendJson(fingerprint, 'POST', '/api/v1/mobile/commands?receiptVersion=1', { ...command, version: 1, epoch, commandId });
      const receipt = response.body as MobileReceipt;
      if (receipt?.error?.code === 'epoch_mismatch' && !retriedEpoch) {
        retriedEpoch = true;
        epoch = await currentEpoch(fingerprint, true);
        commandId = randomUUID();
        continue;
      }
      if (receipt?.status !== 'pending') return response.body;
      // Once accepted, an epoch change leaves the outcome unknown; never restart it again.
      retriedEpoch = true;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    throw new Error('Restart outcome is unknown. Check the host before retrying.');
  }

  async function postMobileCommand(fingerprint: string, command: Record<string, unknown>, commandId?: string): Promise<unknown> {
    // A caller that retries across connections keeps one id, so the satellite takes it once.
    if (command.type === 'agent.spawn' && command.contractVersion === 2) {
      const epoch = reviewedEpoch(command, 'A reviewed host epoch is required for quick-start choices. Reload the form.');
      const originalCommandId = commandId ?? randomUUID();
      // Explicit choices belong to this reviewed host incarnation. Never refresh
      // its epoch or turn a refusal into a new/downgraded spawn attempt.
      const response = await sendJson(fingerprint, 'POST', '/api/v1/mobile/commands', { ...command, version: 1, epoch, commandId: originalCommandId });
      return response.body;
    }
    if (command.type === 'agent.update' && (command.sandbox !== undefined || command.approvalPolicy !== undefined)) {
      const epoch = reviewedEpoch(command, 'Reload the original host settings before saving.');
      const connection = captureConnection(fingerprint);
      if (!connection) throw new Error('The original host connection is unavailable. Reload settings.');
      const originalCommandId = commandId ?? randomUUID();
      const valid = (body: unknown): body is MobileReceipt => !!body && typeof body === 'object' && (body as { version?: unknown }).version === 1
        && (body as { epoch?: unknown }).epoch === epoch && (body as { commandId?: unknown }).commandId === originalCommandId
        && ['pending', 'completed', 'rejected', 'failed'].includes(String((body as { status?: unknown }).status));
      let response: Awaited<ReturnType<typeof sendJson>> | undefined;
      try { response = await sendJson(fingerprint, 'POST', '/api/v1/mobile/commands?receiptVersion=1', { ...command, version: 1, epoch, commandId: originalCommandId }); }
      catch { /* telemetry-exempt: an ambiguous policy reply permits only original-ID status reconciliation. */ }
      if (!connection.current()) throw new Error('The connection changed. Settings outcome is unconfirmed; reload before editing.');
      if (response && valid(response.body) && (response.status === 200 && response.body.status === 'completed'
        || response.status >= 400 && (response.body.status === 'rejected' || response.body.status === 'failed'))) return response.body;
      // A plain parse refusal (no command id: the host refused before it read the command) never started anything, so it is a refusal.
      if (response && response.status === 400 && isPlainParseRefusal(response.body)) {
        const error = (response.body as { error: { code: string; message?: unknown } }).error;
        return { version: 1, epoch, commandId: originalCommandId, status: 'rejected', error: { code: error.code, message: typeof error.message === 'string' ? error.message : error.code } };
      }
      // No new POST, host epoch, command id or transport authority after dispatch. A pending receipt is read again, GET only, for a few seconds.
      const receiptPath = `/api/v1/mobile/command-receipt?epoch=${encodeURIComponent(epoch)}&commandId=${encodeURIComponent(originalCommandId)}`;
      for (let attempt = 0; attempt < SETTINGS_RECEIPT_POLLS; attempt++) {
        if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, SETTINGS_RECEIPT_POLL_MS));
        const status = await sendJson(fingerprint, 'GET', receiptPath);
        if (!connection.current()) throw new Error('The connection changed. Settings outcome is unconfirmed; reload before editing.');
        if (status.status === 200 && valid(status.body)) {
          if (status.body.status === 'completed' || status.body.status === 'rejected' || status.body.status === 'failed') return status.body;
          continue; // pending
        }
        break;
      }
      throw new Error('The host has not confirmed this settings command. Read settings before another explicit edit.');
    }
    const hasExplicitCommandId = commandId !== undefined;
    const attempt = async (fresh: boolean) => {
      const epoch = await currentEpoch(fingerprint, fresh);
      return sendJson(fingerprint, 'POST', '/api/v1/mobile/commands', { ...command, version: 1, epoch, commandId: commandId ?? randomUUID() });
    };
    const errorCode = (body: unknown) => (body as { error?: { code?: unknown } } | null)?.error?.code;
    let res = await attempt(false);
    if (errorCode(res.body) === 'epoch_mismatch') {
      if (hasExplicitCommandId) {
        // Explicit commandId is a retry whose earlier attempt may have succeeded in the prior epoch.
        // Never silently resubmit into a new host epoch; clear the stale cache so the caller reconciles first.
        forgetEpoch(fingerprint);
      } else {
        res = await attempt(true);
        if (errorCode(res.body) === 'epoch_mismatch') forgetEpoch(fingerprint);
      }
    }
    return res.body;
  }

  /** An answer that counts only on the connection it was asked on; `changed` is the error when that has gone. */
  async function onOneConnection(machine: string, method: 'GET' | 'POST', path: string, texts: { offline?: string; changed: string }, body?: Record<string, unknown>, options?: { maxResponseBytes: number }) {
    const connection = captureConnection(machine);
    if (!connection) throw new Error(texts.offline ?? 'The host is offline.');
    const response = await sendJson(connection.machine, method, path, body, options);
    if (!connection.current()) throw new Error(texts.changed);
    return response;
  }

  /** The message a host gave with a refusal. */
  const refusalText = (body: unknown, otherwise: string): string => {
    const message = (body as { error?: { message?: unknown } } | null)?.error?.message;
    return typeof message === 'string' ? message : otherwise;
  };

  /** Per-agent host capability/readback. A 404 from an older host is not a local default. */
  async function requestRuntimeInfo(fingerprint: string, agentId: string): Promise<AgentRuntimeInfo> {
    const response = await onOneConnection(fingerprint, 'GET', `/api/v1/agents/${encodeURIComponent(agentId)}/runtime`, { changed: 'The host connection changed.' });
    if (response.status !== 200 || !isAgentRuntimeInfo(response.body, agentId)) throw new Error('The host does not provide runtime controls.');
    return response.body;
  }

  async function requestRuntimeSwitch(fingerprint: string, agentId: string, mode: RuntimeMode, expectedRuntime?: RuntimeMode): Promise<AgentRuntimeSwitchResult> {
    const response = await onOneConnection(fingerprint, 'POST', `/api/v1/agents/${encodeURIComponent(agentId)}/runtime`,
      { changed: 'The connection changed before the switch was confirmed. Check the host before retrying.' }, { mode, ...(expectedRuntime && { expectedRuntime }) });
    if (response.status !== 200 || !isRuntimeSwitchResult(response.body, agentId) || response.body.runtime !== mode) {
      throw new Error(refusalText(response.body, 'The host did not confirm the runtime switch. Check its state before retrying.'));
    }
    return response.body;
  }

  /** Resume one host-owned session; a connection change is an unconfirmed action, never a retry. */
  async function requestSessionResume(fingerprint: string, agentId: string, sessionId: string, message?: string): Promise<AgentSessionResumeResult> {
    const response = await onOneConnection(fingerprint, 'POST', `/api/v1/agents/${encodeURIComponent(agentId)}/sessions/${encodeURIComponent(sessionId)}/resume`,
      { changed: 'The connection changed before the session resume was confirmed. Check the host before retrying.' }, { ...(message !== undefined && { message }) });
    if (response.status !== 200 || !isAgentSessionResumeResult(response.body, agentId, sessionId)) {
      throw new Error(refusalText(response.body, 'The host did not confirm the selected session. Check its state before retrying.'));
    }
    return response.body;
  }

  async function requestSessionList(
    fingerprint: string,
    agentId: string,
    projectId: string,
    orchestrator?: string,
  ): Promise<unknown> {
    const query = new URLSearchParams({ projectId, ...(orchestrator && { orchestrator }) });
    const response = await onOneConnection(fingerprint, 'GET', `/api/v1/agents/${encodeURIComponent(agentId)}/sessions?${query}`, { changed: 'The host connection changed.' });
    if (response.status !== 200 || !Array.isArray(response.body)) throw new Error('The host could not list this agent’s sessions.');
    return response.body;
  }

  /** Fixed existing phone reads needed for controller editing, never an arbitrary URL proxy. */
  async function requestMobileRead(fingerprint: string, resource: string, id?: string, options?: { refresh?: boolean }): Promise<unknown> {
    let url: string;
    switch (resource) {
      case 'agent-settings': if (!id) throw new Error('Agent required'); url = `/api/v1/mobile/agents/${encodeURIComponent(id)}/settings`; break;
      case 'create-options': if (!id) throw new Error('Project required'); url = `/api/v1/mobile/projects/${encodeURIComponent(id)}/create-options`; break;
      case 'dispatcher-settings': url = '/api/v1/mobile/dispatcher/settings'; break;
      case 'helper-routing': url = options?.refresh === true ? '/api/v1/mobile/helper-routing?refresh=true' : '/api/v1/mobile/helper-routing'; break;
      default: throw new Error('Unsupported remote read');
    }
    const response = await onOneConnection(fingerprint, 'GET', url,
      { offline: 'The computer is offline. Reconnect and try again.', changed: 'The connection changed. Reload before editing.' }, undefined, { maxResponseBytes: 1024 * 1024 });
    // While its Dispatcher is off the host still shares Forget everything's confirmation, as its Settings offers it then (#4663).
    if (resource === 'dispatcher-settings' && response.status === 404 && isDispatcherOffRead(response.body)) return response.body;
    if (response.status !== 200) {
      const error = response.body as { message?: unknown; error?: unknown } | null;
      throw new Error(typeof error?.message === 'string' ? error.message : typeof error?.error === 'string' ? error.error : `The host refused this read (${response.status}).`);
    }
    rememberEpoch(fingerprint, response.body);
    if (resource === 'helper-routing' && response.body && typeof response.body === 'object' && !Array.isArray(response.body)) {
      const providers = (response.body as { providers?: unknown }).providers;
      if (providers && typeof providers === 'object' && !Array.isArray(providers)) {
        helperRoutingRead(fingerprint, providers as Record<string, unknown>);
      }
    }
    return response.body;
  }

  return {
    rememberEpoch,
    forgetEpoch,
    sendChatCommand, requestUpdateRecovery, requestRemoteAppUpdate, checkRemoteAppUpdate, answerRemoteGrantRequest, answerRemoteChatInteraction,
    answerRemoteHelperRequest, sendLifecycleCommand, requestRuntimeInfo, requestRuntimeSwitch, requestSessionResume, requestSessionList,
    requestMobileRead,
  };
}
