import { app } from 'electron';
import { APP_UPDATE_FAILURE_MESSAGES, APP_UPDATE_IDLE_WAIT_MS, APP_UPDATE_OWNER_ID, APP_UPDATE_OWNER_PATH, AppUpdateError, type AppUpdateMode, type AppUpdateRequest, type AppUpdateStatus } from '../../shared/app-update';
import type { UpdateStatus } from '../../shared/types';
import type { ChatPendingWorkDiagnostic } from '../../shared/chat';
import { pickFields } from '../../shared/records';
import { GRANT_REQUEST_DETAILS_MAX, type GrantRequestAnswer } from '../../shared/grant-requests';
import * as updater from './auto-update-service';
import { getDispatcherState, getDispatcherPath } from './dispatcher/dispatcher-service';
import { getDurableConfig } from './agent-config';
import { agentRegistry, type AgentRegistration } from './agent-registry';
import { getLiveAgentsForUpdate } from './restart-session-service';
import { applyUpdateRestart, resolveAgentForUpdate } from './update-restart-service';
import { callKey, consumeCallApproval, finishGrantAnswer, onGrantRequestsChanged, peekGrantRequest, recordGrantRequest, takeGrantRequest } from './grant-requests';
import { MobileControlError } from './mobile-control';
import { appLog } from './log-service';
import { recordGrantRequest as recordAnswer } from './grant-telemetry';
import { currentSettingsOrigin } from './settings-audit';
import { listenerSet } from '../util/listener-set';

let request: AppUpdateRequest | null = null;
let reviewedInstallerIdentity: string | null = null;
let reviewed = new Map<string, AgentRegistration | undefined>();
let timer: ReturnType<typeof setTimeout> | null = null;
let offRequests: (() => void) | null = null;
const listeners = listenerSet();
/** In-memory deduplication for once-per-agent-per-wait chat idle diagnostics (#4727). */
const loggedIdleWaitAgents = new Set<string>();
let closing = false;
let creating = false;
let checking = false;

class UpdateRequestRefused extends Error {}

function publicUpdaterError(status: UpdateStatus): string | null {
  return status.error ? APP_UPDATE_FAILURE_MESSAGES[status.errorCategory ?? 'check'] : null;
}

function emit(): void { listeners.emit(); }
function clearTimer(): void { if (timer) clearTimeout(timer); timer = null; }

export function getAppUpdateStatus(): AppUpdateStatus {
  const status = updater.getStatus();
  const reason = updater.getSelfUpdateUnsupportedReason();
  const readyProblem = status.state === 'ready' && updater.getReadyUpdateProblem() ? APP_UPDATE_FAILURE_MESSAGES.missing : null;
  const availableVersion = status.availableVersion && updater.isNewerVersion(status.availableVersion, app.getVersion()) ? status.availableVersion : null;
  return {
    state: reason ? 'unsupported' : status.state === 'ready' && !readyProblem ? 'ready' : status.state === 'downloading' ? 'downloading' : availableVersion ? 'available' : 'none',
    currentVersion: app.getVersion(),
    availableVersion,
    downloadProgress: Math.max(0, Math.min(100, status.downloadProgress)),
    reason: reason ?? readyProblem ?? publicUpdaterError(status) ?? (status.state === 'ready' ? updater.getUpdateInstallNotice() : null),
    request: request ? { ...request } : null,
  };
}

export function onAppUpdateChanged(listener: () => void): () => void {
  const offSelf = listeners.on(listener);
  const offUpdater = updater.onStatusChanged(listener);
  return () => { offSelf(); offUpdater(); };
}

function active(): boolean {
  return !!request && ['pending_approval', 'waiting_for_idle', 'restarting'].includes(request.state);
}

function closeApproval(allow: boolean): void {
  if (!request) return;
  closing = true;
  try {
    const row = takeGrantRequest(request.requestId, allow);
    if (row) {
      consumeCallApproval(callKey(row.agentId, row.toolName!, JSON.parse(row.argumentsText!)));
      finishGrantAnswer(row.requestId);
      recordAnswer({ agentId: row.agentId, kind: row.kind, outcome: allow ? 'allowed' : 'declined', actions: row.actions });
      appLog('update:session-resume', 'info', allow ? 'Update request approved' : 'Update request cancelled', {
        meta: { requestId: row.requestId, surface: currentSettingsOrigin().surface },
      });
    }
  } finally { closing = false; }
}

function logChatIdleWait(phase: 'waiting' | 'timeout', diag: ChatPendingWorkDiagnostic): void {
  try {
    appLog(
      'update:session-resume',
      phase === 'timeout' ? 'warn' : 'info',
      phase === 'timeout' ? 'Restart when idle timed out with chat agent working' : 'Restart when idle waiting on chat agent',
      {
        meta: {
          phase,
          ...pickFields(diag, ['state', 'hasTurnId', 'draining', 'queuedCount', 'pendingTurnsCount', 'driverId']),
        },
      },
    );
  } catch {
    // telemetry-exempt: optional idle-wait diagnostic log must never abort polling or timeout handling.
  }
}

function fail(message: string, error?: unknown): void {
  clearTimer();
  loggedIdleWaitAgents.clear();
  closeApproval(false);
  if (request) request = { ...request, state: 'failed', expiresAt: null, error: message };
  const cause = error instanceof Error && 'cause' in error ? error.cause : undefined;
  appLog('update:session-resume', 'warn', 'Requested update did not restart', {
    meta: {
      reason: message,
      ...(error !== undefined && { error: error instanceof Error ? error.stack ?? error.message : String(error) }),
      ...(cause !== undefined && { cause: cause instanceof Error ? cause.stack ?? cause.message : String(cause) }),
    },
  });
  emit();
}

function failUnexpected(error: unknown): void {
  fail(error instanceof AppUpdateError ? APP_UPDATE_FAILURE_MESSAGES[error.category]
    : error instanceof UpdateRequestRefused ? error.message : APP_UPDATE_FAILURE_MESSAGES.restart, error);
}

function readyReason(version?: string, expectedIdentity?: string | null): string | null {
  const unsupported = updater.getSelfUpdateUnsupportedReason();
  if (unsupported) return unsupported;
  const status = updater.getStatus();
  if (status.state !== 'ready' || !status.availableVersion) return 'The update is not ready to install.';
  if (version && status.availableVersion !== version) return 'The available update changed. Request it again to review the new version.';
  if (expectedIdentity !== undefined && expectedIdentity !== updater.getReadyUpdateIdentity()) return 'The available installer changed. Request the update again to review it.';
  const problem = updater.getReadyUpdateProblem();
  if (problem) return APP_UPDATE_FAILURE_MESSAGES.missing;
  return null;
}

/** Match the desktop's manual check; installation approval remains a separate command. */
export async function checkAppUpdate(): Promise<AppUpdateStatus> {
  const unsupported = updater.getSelfUpdateUnsupportedReason();
  if (unsupported) throw new MobileControlError('update_unsupported', 409, 'rejected', unsupported);
  const status = updater.getStatus();
  if (status.state === 'downloading' || status.state === 'ready') return getAppUpdateStatus();
  if (checking || status.state === 'checking') {
    throw new MobileControlError('update_check_running', 409, 'rejected', 'An update check is already running.');
  }
  checking = true;
  try {
    await updater.checkForUpdates(true);
    return getAppUpdateStatus();
  } finally { checking = false; }
}

/** Asking never downloads, interrupts, stops or installs anything. */
export async function requestAppUpdate(assertAuthorized: () => void = () => {}): Promise<AppUpdateRequest> {
  const unsupported = updater.getSelfUpdateUnsupportedReason();
  if (unsupported) throw new MobileControlError('update_unsupported', 409, 'rejected', unsupported);
  // Human/app requests belong to the app, independently of Dispatcher state.
  // Keep the existing placement for agent-originated update requests.
  const origin = currentSettingsOrigin();
  const dispatcher = origin.surface === 'mcp' || origin.surface === 'dispatcher' ? getDispatcherState() : null;
  const owner = dispatcher?.enabled && dispatcher.agentId ? { agentId: dispatcher.agentId, agentName: dispatcher.config?.name ?? 'Dispatcher', projectPath: getDispatcherPath() }
    : { agentId: APP_UPDATE_OWNER_ID, agentName: 'Clubhouse', projectPath: APP_UPDATE_OWNER_PATH };
  if (creating || active()) throw new MobileControlError('update_request_active', 409, 'rejected', 'An update request is already in progress.');
  const status = updater.getStatus();
  if (status.state !== 'ready' || !status.availableVersion) throw new MobileControlError('update_not_ready', 409, 'rejected', 'Wait until the update is ready to install.');
  const installerIdentity = updater.getReadyUpdateIdentity();
  creating = true;
  try {
    const live = getLiveAgentsForUpdate({ includePendingWork: true }).filter((agent) => agent.isWorking);
    const registrations = new Map(live.map((agent) => [agent.agentId, agentRegistry.get(agent.agentId)]));
    const workingAgents = await Promise.all(live.map(async (agent) => ({
      agentId: agent.agentId, name: (await getDurableConfig(agent.projectPath, agent.agentId))?.name ?? agent.agentId,
    })));
    assertAuthorized();
    const changed = readyReason(status.availableVersion, installerIdentity);
    if (changed) throw new MobileControlError('update_not_ready', 409, 'rejected', changed);
    if (!offRequests) offRequests = onGrantRequestsChanged((change) => {
      if (!closing && change.kind === 'closed' && request?.state === 'pending_approval' && change.requestIds.includes(request.requestId)) {
        fail(change.reason === 'expired' ? 'The update approval expired. Request the update again.' : 'The update request was withdrawn.');
      }
    });
    const args = { version: status.availableVersion };
    const detail = workingAgents.length
      ? `Working agents that Restart now would interrupt: ${workingAgents.map((agent) => `${agent.name} (${agent.agentId})`).join(', ')}.`
      : 'No agents are currently working.';
    if (detail.length > GRANT_REQUEST_DETAILS_MAX) throw new MobileControlError('update_approval_capacity', 409, 'rejected', 'There are too many working agents to review in one approval. Update Clubhouse from the desktop.');
    const recorded = recordGrantRequest(callKey(owner.agentId, 'request_app_update', args), {
      kind: 'call', ...owner,
      actions: ['app.update'], where: 'the app', toolName: 'request_app_update', detail,
      argumentsText: JSON.stringify(args), details: detail, update: { version: status.availableVersion, workingAgents },
    });
    if (!recorded.ok) throw new MobileControlError('update_approval_capacity', 409, 'rejected', 'Too many update approvals are waiting. Answer one first.');
    reviewed = registrations;
    reviewedInstallerIdentity = installerIdentity;
    request = {
      requestId: recorded.request.requestId, state: 'pending_approval', version: status.availableVersion,
      expiresAt: recorded.request.expiresAt, error: null,
    };
    emit();
    return { ...request };
  } finally { creating = false; }
}

export function cancelAppUpdate(requestId: string): AppUpdateRequest {
  if (!request || request.requestId !== requestId) throw new MobileControlError('update_request_not_found', 404, 'rejected', 'That update request is no longer available.');
  if (request.state === 'restarting') throw new MobileControlError('update_restart_started', 409, 'rejected', 'Restart has already started and cannot be cancelled.');
  clearTimer();
  loggedIdleWaitAgents.clear();
  closeApproval(false);
  request = { ...request, state: 'cancelled', expiresAt: null, error: null };
  emit();
  return { ...request };
}

async function restart(mode: AppUpdateMode, id: string): Promise<void> {
  if (!request || request.requestId !== id || !active()) return;
  const reason = readyReason(request.version, reviewedInstallerIdentity);
  if (reason) { fail(reason); return; }
  if (mode === 'when_idle') {
    if (Date.now() >= Date.parse(request.expiresAt!)) {
      try {
        getLiveAgentsForUpdate({
          includePendingWork: true,
          onWorkingChatDiagnostic: (_agentId, diag) => logChatIdleWait('timeout', diag),
        });
      } catch {
        // telemetry-exempt: timeout diagnostic sweep must never mask the canonical 30-minute timeout failure.
      }
      fail('Agents did not become idle within 30 minutes. Nothing was interrupted.');
      return;
    }
    const live = getLiveAgentsForUpdate({
      includePendingWork: true,
      onWorkingChatDiagnostic: (agentId, diag) => {
        if (loggedIdleWaitAgents.has(agentId)) return;
        loggedIdleWaitAgents.add(agentId);
        logChatIdleWait('waiting', diag);
      },
    });
    if (live.some((agent) => agent.isWorking)) {
      timer = setTimeout(() => { void restart(mode, id).catch(failUnexpected); }, 1000);
      timer.unref?.();
      return;
    }
    loggedIdleWaitAgents.clear();
  }
  request = { ...request, state: 'restarting', expiresAt: null };
  emit();
  try {
    await updater.preflightUpdate();
    let interrupted = false;
    const version = request.version;
    const validate = () => {
      const reason = readyReason(version, reviewedInstallerIdentity);
      if (reason) throw new UpdateRequestRefused(reason);
      const working = getLiveAgentsForUpdate({ includePendingWork: true }).filter((agent) => agent.isWorking);
      if ((mode === 'when_idle' || interrupted) && working.length) throw new UpdateRequestRefused('An agent started working before shutdown. Request the update again.');
      if (working.some((agent) => !reviewed.has(agent.agentId) || reviewed.get(agent.agentId) !== agentRegistry.get(agent.agentId))) {
        throw new UpdateRequestRefused('Another agent started working after this request. Request the update again to review it.');
      }
    };
    validate();
    await applyUpdateRestart({ agentNames: {} }, validate, async () => {
      validate();
      if (mode === 'now') {
        const isStillWorking = (agentId: string) => getLiveAgentsForUpdate({ includePendingWork: true })
          .some((live) => live.agentId === agentId && live.isWorking);
        for (const agent of getLiveAgentsForUpdate({ includePendingWork: true }).filter((agent) => agent.isWorking)) {
          if (!isStillWorking(agent.agentId)) continue;
          if (!reviewed.has(agent.agentId) || reviewed.get(agent.agentId) !== agentRegistry.get(agent.agentId)) {
            throw new UpdateRequestRefused('Another agent started working after this request. Request the update again to review it.');
          }
          const interrupted = await resolveAgentForUpdate(agent.agentId, 'interrupt');
          if (interrupted.status !== 'resolved') {
            if (!isStillWorking(agent.agentId)) continue;
            if (reviewed.get(agent.agentId) !== agentRegistry.get(agent.agentId)) throw new UpdateRequestRefused('An agent restarted after approval. Request the update again.');
            const stopped = await resolveAgentForUpdate(agent.agentId, 'kill');
            if (stopped.status !== 'resolved') throw new AppUpdateError('restart', { cause: stopped.message });
          }
        }
      }
      interrupted = true;
      validate();
    });
    // A real successful apply exits. Returning means it failed or was cancelled locally.
    const status = updater.getStatus();
    fail(publicUpdaterError(status) ?? APP_UPDATE_FAILURE_MESSAGES.restart, status.error ?? undefined);
  } catch (err) {
    // telemetry-exempt: fail logs the failure and publishes it to the person.
    failUnexpected(err);
  }
}

/** Called only by the user's existing grant-answer surfaces, never by an agent tool. */
export function answerAppUpdateRequest(requestId: string, allow: boolean, mode?: AppUpdateMode): GrantRequestAnswer {
  const row = peekGrantRequest(requestId);
  if (!row?.update || !request || request.requestId !== requestId || request.state !== 'pending_approval') {
    return { ok: false, error: 'This request has expired or was already answered.', reason: 'request_not_found' };
  }
  if (!allow) { cancelAppUpdate(requestId); return { ok: true }; }
  if (mode !== 'now' && mode !== 'when_idle') return { ok: false, error: 'Choose Restart now or Restart when idle to approve this update.' };
  const reason = readyReason(request.version, reviewedInstallerIdentity);
  if (reason) { fail(reason); return { ok: false, error: reason }; }
  if (mode === 'now' && getLiveAgentsForUpdate({ includePendingWork: true }).some((agent) => agent.isWorking
    && (!reviewed.has(agent.agentId) || reviewed.get(agent.agentId) !== agentRegistry.get(agent.agentId)))) {
    fail('Another agent started working after this request. Request the update again to review it.');
    return { ok: false, error: request.error! };
  }
  closeApproval(true);
  loggedIdleWaitAgents.clear();
  request = { ...request, state: mode === 'now' ? 'restarting' : 'waiting_for_idle',
    expiresAt: mode === 'now' ? null : new Date(Date.now() + APP_UPDATE_IDLE_WAIT_MS).toISOString() };
  emit();
  // Let the answer receipt leave before shutdown starts. The request's restarting event is still best effort.
  timer = setTimeout(() => { void restart(mode, requestId).catch(failUnexpected); }, 250);
  timer.unref?.();
  return { ok: true };
}

export function _resetAppUpdateForTesting(opts: { keepListeners?: boolean } = {}): void {
  clearTimer();
  loggedIdleWaitAgents.clear();
  offRequests?.();
  offRequests = null;
  request = null;
  reviewed.clear();
  reviewedInstallerIdentity = null;
  creating = false;
  checking = false;
  if (!opts.keepListeners) listeners.clear();
}
