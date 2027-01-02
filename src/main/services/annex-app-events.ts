/** Passing on what happens in the app to connected computers and phones. */
import { APP_UPDATE_CHANGED_EVENT } from '../../shared/app-update';
import { AGENT_ARTIFACT_PRESENTED_EVENT } from '../../shared/agent-artifact-types';
import type { ChatEvent, ChatSessionState } from '../../shared/chat';
import { BULLETIN_CHANGED_EVENT } from '../../shared/group-change-events';
import { IPC } from '../../shared/ipc-channels';
import type { CanvasMutation } from '../../shared/types';
import { chatEventTraceparent } from '../telemetry/chat-trace-context';
import { onWindowBroadcast } from '../util/ipc-broadcast';
import { onAgentArtifactChange } from './agent-artifact/change-signal';
import {
  closeArtifactPresentationsForArtifact,
  closeArtifactPresentationsForDispatcher,
  onArtifactPresentationChange,
} from './agent-artifact-presentations';
import {
  handleAgentAuthChangeForPresentations,
  revalidateDispatcherArtifactPresentations,
} from './agent-artifact-presentation-resolver';
import { agentRegistry } from './agent-registry';
import { getAgentRuntime, onChatEvent } from './agent-runtime';
import { findProjectById } from './annex-agent-lookup';
import { observationDurablePath, observationProjectPaths, observationRevisions, ptyObservationListeners } from './annex-agent-observation';
import { agentLastActivity, detailedStatusCache, getDetailedStatus, hookEventToDetailedStatus, noteAgentActivity } from './annex-agent-status';
import { changeSavedCanvas } from './annex-canvas-mutations';
import { forgetAppendedNotes } from './annex-chat-bounds';
import { remoteChatEvent } from './annex-chat-echo';
import * as annexEventBus from './annex-event-bus';
import * as eventReplay from './annex-event-replay';
import { broadcastAndBuffer, broadcastWs, hasObservationAudience, type LiveAudience, pairedAudience, sendGroupChange, sendImportsChanged, sendRosterChange } from './annex-live-frames';
import { setSessionPaused, setSessionPauseOwner } from './annex-parked-sockets';
import * as permissionQueue from './annex-permission-queue';
import { cancelQuickAgentCleanup, quickAgentCleanupTimers, trackedQuickAgents, untrackQuickAgent } from './annex-quick-agents';
import {
  appUpdateStateKey, broadcastSnapshotRefresh, noteProjectChange, noteSnapshotChange, observePtyAgent, pushAgentObservation, refreshHasReader,
  scheduleSnapshotRefresh,
} from './annex-snapshot';
import { dispatcherAgentView, getTerminalColors, getThemeColors, snapshotProjectLinks, thisMachine } from './annex-snapshot-fields';
import { shells } from './annex-terminals';
import { onAppEvent } from './app-event-bus';
import { getAppUpdateStatus, onAppUpdateChanged } from './app-update-request';
import { getDispatcherPresence, onDispatcherPresenceChanged } from './dispatcher-presence';
import { getDispatcherState, onDispatcherChanged } from './dispatcher/dispatcher-service';
import { grantRequestPlaces } from './grant-request-places';
import { onGrantRequestsChanged } from './grant-requests';
import { onBoardChanged, onRosterChanged } from './group-change-signal';
import { groupProjectRegistry } from './group-project-registry';
import { onDisposeRequestsChanged } from './helper-dispose-requests';
import { onHelperRoutingChanged } from './helper-routing';
import { onStartRequestsChanged } from './helper-start-requests';
import { logFailure } from './log-failure';
import { DISPATCHER_CHANGED_EVENT, DISPATCHER_PRESENCE_EVENT, dispatcherChange, dispatcherOffFields, phoneChatEvent } from './mobile-dispatcher';
import { GRANT_REQUEST_OPENED_EVENT, GRANT_REQUEST_RESOLVED_EVENT, grantOpenedPayload, toMobileGrantRequest } from './mobile-grant-requests';
import { HELPER_ROUTING_CHANGED_EVENT } from './mobile-helper-routing';
import { MOBILE_PROJECT_LINKS_EVENT } from './mobile-project-links';
import { onImportsChanged } from './project-import/change-signal';
import { projectLinksStore } from './project-links-store';
import * as projectStore from './project-store';
import { quickAgentExitOutcome } from './quick-agent-events';
import { terminalPromptState } from './terminal-prompt-state';
import { pendingCall } from './timing';

/** Ends each subscription this run made, so none pile up when Annex is switched off and on. */
const eventSubscriptions: Array<(() => void) | undefined> = [];

export function unsubscribeEventBus(): void {
  for (const off of eventSubscriptions.splice(0)) off?.();
  for (const off of ptyObservationListeners.values()) off();
  ptyObservationListeners.clear(); observationRevisions.clear(); observationProjectPaths.clear();
}

/** Last status pushed per chat agent, as a key, so repeated states aren't re-sent. */
export const lastChatStatusPush = new Map<string, string>();

/** The chat session state a chat event moves to, or null when it isn't a state transition. */
function chatStateTransition(event: ChatEvent): ChatSessionState | null {
  switch (event.type) {
    case 'session_state': return event.data.state;
    case 'turn_started': return 'running';
    case 'turn_ended': return 'idle';
    default: return null;
  }
}

/**
 * Satellites and the iOS app get a chat agent's status from snapshots, and
 * between snapshots only from hook events, which a chat agent makes only for
 * tools, permissions and turn ends. So a turn that thinks before its first
 * tool showed Done (#2211). On each chat state transition this pushes the
 * status the snapshot would report, as `agent:status` with `detailedStatus`.
 * Streamed chunks and other events push nothing.
 */
export function pushChatStatus(event: ChatEvent, audience?: LiveAudience): void {
  const agentId = event.agentId;
  if (event.type === 'session_ended') {
    lastChatStatusPush.delete(agentId);
    return;
  }
  // Pending-card changes must publish even when the detailed status key is identical.
  if (!trackedQuickAgents.has(agentId) && ['session_state', 'turn_started', 'turn_ended', 'permission_request', 'permission_resolved', 'question', 'question_resolved'].includes(event.type)) {
    pushAgentObservation(agentId, audience, chatStateTransition(event) ?? undefined);
  }
  const chatState = chatStateTransition(event);
  if (!chatState) return;
  const runtime = getAgentRuntime(agentId);
  if (runtime?.kind !== 'chat' || !runtime.isRunning()) return;
  if (chatState !== 'running' && chatState !== 'waiting_permission' && chatState !== 'waiting_input' && chatState !== 'idle') return;

  // Done with no hook status left (it went stale): say Idle, as a stop event does.
  const detailedStatus = getDetailedStatus(agentId, chatState)
    ?? (chatState === 'idle' ? { state: 'idle' as const, message: 'Idle', timestamp: event.ts } : null);
  if (!detailedStatus) return;

  const key = `${detailedStatus.state}|${detailedStatus.message}|${detailedStatus.toolName ?? ''}`;
  // Only a full broadcast can deduplicate another full broadcast. After a scoped
  // push, even a return to the previous state must reach the original viewers.
  if (audience) lastChatStatusPush.delete(agentId);
  else {
    if (lastChatStatusPush.get(agentId) === key) return;
    lastChatStatusPush.set(agentId, key);
  }

  // agent:status is in the protocol already: the iOS app decodes it and only
  // updates a quick agent's run status from it, which stays 'running' here.
  const quick = trackedQuickAgents.get(agentId);
  broadcastAndBuffer('agent:status', {
    id: agentId,
    agentId,
    kind: quick ? 'quick' : 'durable',
    status: 'running',
    ...(quick ? { projectId: quick.projectId, parentAgentId: quick.parentAgentId } : {}),
    detailedStatus,
    lastActivityAt: noteAgentActivity(agentId, event.ts),
  }, undefined, audience);
}

/** Writes to the project list come in bursts, as saving an image takes more than one. */
export const PROJECTS_CHANGED_DEBOUNCE_MS = 150;

function publishAnnexChat(event: ChatEvent, audience?: LiveAudience): void {
  noteAgentActivity(event.agentId, event.ts);
  if (event.type === 'session_ended') forgetAppendedNotes(event.agentId, event.sessionId);
  // The Dispatcher's chat goes as its group chat shows it (#3043): fewer events, the same shape.
  const shown = phoneChatEvent(event);
  // Remote clients never get desktop paths or inline image bytes (#2453).
  if (shown) broadcastAndBuffer('chat:event', { agentId: event.agentId, event: remoteChatEvent(shown) }, chatEventTraceparent(event), audience);
  pushChatStatus(event, audience);
}

/** Passes on what happens in the app to the clients, until the server stops. */
export function forwardAppEvents(): void {
  // Subscribe to event bus (clean up any stale listeners first)
  unsubscribeEventBus();
  annexEventBus.setActive(true);
  eventSubscriptions.push(onAgentArtifactChange(payload => {
    if (payload.action === 'deleted' || payload.action === 'cleared') {
      closeArtifactPresentationsForArtifact(payload.artifactId);
    }
    broadcastWs({ type: 'agent-artifact:changed', payload }, pairedAudience());
  }));
  eventSubscriptions.push(onArtifactPresentationChange(event => {
    broadcastAndBuffer(AGENT_ARTIFACT_PRESENTED_EVENT, event, undefined, pairedAudience());
  }));
  // The same notices reach every connected peer, including phones. No approval
  // is answered here; this is presentation only.
  eventSubscriptions.push(onWindowBroadcast((channel, args) => {
    if (channel === IPC.AGENT.CONFIGS_CHANGED) {
      revalidateDispatcherArtifactPresentations();
      return;
    }
    if (channel === IPC.APP.NOTICE) {
      const notice = args[0] as import('../../shared/one-time-notices').AppNotice;
      if (notice.action?.type === 'action') {
        broadcastAndBuffer('host:notice', { channel: 'actions:notice', args: [notice.action.payload], ...thisMachine(), nextAction: 'Open Actions to review the run.' });
      }
      return;
    }
    if (![IPC.APP.AGENT_ATTENTION, IPC.AGENT.AGENT_WAKE_FAILED,
      IPC.AGENT.AGENT_SLEEP_REASON, IPC.CHAT.RUNTIME_NOTICE].some((allowed) => allowed === channel)) return;
    broadcastAndBuffer('host:notice', { channel, args, ...thisMachine(), nextAction: 'Open the agent to review and respond.' });
  }));

  eventSubscriptions.push(annexEventBus.onPtyData((agentId, data, outputSeq) => {
    // A controller's shell is private: only it reads the output, and replay keeps none (#2476).
    if (shells.publish(agentId, { data, outputSeq })) return;
    // `outputSeq` lets a controller stitch this onto a /buffer snapshot (#2324).
    broadcastAndBuffer('pty:data', { agentId, data, ...(outputSeq !== undefined && { outputSeq }) });
  }));

  eventSubscriptions.push(onChatEvent(publishAnnexChat));
  eventSubscriptions.push(onAppEvent(event => {
    if ('agentId' in event && typeof event.agentId === 'string') {
      observePtyAgent(event.agentId);
      // A chat agent's observation is pushed with its chat events above.
      if (getAgentRuntime(event.agentId)?.kind !== 'chat') pushAgentObservation(event.agentId);
    }
  }));
  eventSubscriptions.push(agentRegistry.onAuthChange(agentId => {
    handleAgentAuthChangeForPresentations(agentId);
    if (hasObservationAudience() && observationDurablePath(agentId)) { observePtyAgent(agentId); pushAgentObservation(agentId); broadcastSnapshotRefresh(); }
  }));

  eventSubscriptions.push(annexEventBus.onHookEvent((agentId, event) => {
    const prompt = terminalPromptState.get(agentId);
    const detailedStatus = prompt ? { ...prompt, state: 'needs_permission' as const } : hookEventToDetailedStatus(event);
    detailedStatusCache.set(agentId, detailedStatus);
    noteAgentActivity(agentId);
    broadcastAndBuffer('hook:event', { agentId, event, detailedStatus });
    observePtyAgent(agentId);
    // A screen reading has no other event to move a controller's agent row.
    if (detailedStatus.terminalPrompt || event.terminalState) {
      broadcastAndBuffer('agent:status', { agentId, id: agentId, status: 'running', detailedStatus });
    }
  }));

  eventSubscriptions.push(annexEventBus.onPtyExit((agentId, exitCode) => {
    if (shells.exited(agentId, exitCode)) return;
    detailedStatusCache.delete(agentId);
    permissionQueue.clearForAgent(agentId);
    eventReplay.clearForAgent(agentId);
    const lastActivityAt = noteAgentActivity(agentId);

    broadcastAndBuffer('pty:exit', { agentId, exitCode });

    const tracked = trackedQuickAgents.get(agentId);
    if (tracked) {
      tracked.status = quickAgentExitOutcome(agentId, exitCode);
      broadcastAndBuffer('agent:completed', {
        id: agentId,
        kind: 'quick',
        status: tracked.status,
        exitCode,
        projectId: tracked.projectId,
        parentAgentId: tracked.parentAgentId,
      });
      cancelQuickAgentCleanup(agentId);
      quickAgentCleanupTimers.set(agentId, setTimeout(() => {
        untrackQuickAgent(agentId);
        agentLastActivity.delete(agentId);
      }, 60_000));
    } else {
      // A durable agent asleep: stopped, idle-slept or exited, terminal or chat. The iOS app takes pty:* frames
      // only into its terminal, and the chat events that said so were just dropped from replay, so without this
      // a phone kept showing it awake until the next catalog read.
      ptyObservationListeners.get(agentId)?.();
      ptyObservationListeners.delete(agentId);
      pushAgentObservation(agentId);
      lastChatStatusPush.delete(agentId);
      broadcastAndBuffer('agent:status', {
        id: agentId,
        agentId,
        kind: 'durable',
        status: 'sleeping',
        detailedStatus: null,
        lastActivityAt,
      });
    }
  }));

  eventSubscriptions.push(permissionQueue.onPermissionRequest((permission) => {
    broadcastAndBuffer('permission:request', {
      requestId: permission.requestId,
      ...(permission.chatRequestId && { chatRequestId: permission.chatRequestId }),
      agentId: permission.agentId,
      toolName: permission.toolName,
      toolInput: permission.toolInput,
      message: permission.message,
      timeout: permission.timeoutMs,
      deadline: permission.createdAt + permission.timeoutMs,
      remainingMs: Math.max(0, permission.createdAt + permission.timeoutMs - Date.now()),
    });
  }));
  eventSubscriptions.push(permissionQueue.onChange(() => broadcastSnapshotRefresh()));

  eventSubscriptions.push(annexEventBus.onGroupProjectChanged((action, project) => {
    broadcastWs({ type: 'group-project:changed', payload: { action, project } });
  }));

  eventSubscriptions.push(annexEventBus.onBulletinMessage((projectId, message) => {
    broadcastWs({ type: 'bulletin:message', payload: { projectId, message } });
  }));

  // Beside `bulletin:message`, which phones and older desktops still get: every kind of board change, and rosters (#5470).
  eventSubscriptions.push(onBoardChanged((ids) => sendGroupChange(BULLETIN_CHANGED_EVENT, ids)));
  eventSubscriptions.push(onRosterChanged((ids) => { void sendRosterChange(ids); }));
  eventSubscriptions.push(onImportsChanged(sendImportsChanged));

  // Helper starts and disposes waiting on the user (#159) are in the snapshot.
  eventSubscriptions.push(projectLinksStore().onChange((change) => {
    if (!change.recordsChanged) return;
    broadcastAndBuffer(MOBILE_PROJECT_LINKS_EVENT, snapshotProjectLinks());
    broadcastSnapshotRefresh();
  }));
  eventSubscriptions.push(onStartRequestsChanged(() => broadcastSnapshotRefresh()));
  // Clubhouse permission requests (#3205) too, each opened or resolved also as an event, in the order they happened.
  let grantEvents: Promise<void> = Promise.resolve();
  eventSubscriptions.push(onGrantRequestsChanged((change) => {
    grantEvents = grantEvents.then(async () => {
      if (change.kind === 'added') {
        const request = toMobileGrantRequest(change.request, grantRequestPlaces(await projectStore.list()));
        if (request) broadcastAndBuffer(GRANT_REQUEST_OPENED_EVENT, grantOpenedPayload(request));
      } else {
        broadcastAndBuffer(GRANT_REQUEST_RESOLVED_EVENT, { requestIds: change.requestIds, outcome: change.reason });
      }
    }).catch((err: unknown) => {
      // telemetry-exempt: logged; the snapshot below still carries the change
      logFailure('core:annex', 'Grant request event failed', err);
    });
    broadcastSnapshotRefresh();
  }));
  eventSubscriptions.push(onDisposeRequestsChanged(() => broadcastSnapshotRefresh()));
  // A project's name, color or image, wherever it changed, or one added or removed. A burst is one snapshot.
  const projectsChanged = pendingCall(() => { if (refreshHasReader()) scheduleSnapshotRefresh(); });
  eventSubscriptions.push(projectStore.onProjectsChanged(() => {
    noteProjectChange(true);
    projectsChanged.start(PROJECTS_CHANGED_DEBOUNCE_MS);
  }));
  eventSubscriptions.push(projectsChanged.clear);

  // Presets or a cell's state changed (#2671): a phone refetches. Never for a quota sample, and no snapshot is built.
  eventSubscriptions.push(onHelperRoutingChanged((revision) => broadcastAndBuffer(HELPER_ROUTING_CHANGED_EVENT, { revision })));

  // The Dispatcher turned on or off, or its config changed (#2533): phones add, drop or update it live.
  const dispatcherChangedPayload = (state: ReturnType<typeof getDispatcherState>) => ({ ...dispatcherChange(state), ...dispatcherOffFields(state, dispatcherAgentView) });
  let lastDispatcherChange = JSON.stringify(dispatcherChangedPayload(getDispatcherState()));
  // Progress replaces appUpdate through the replayable event; rebuilding the entire
  // snapshot for each percent makes phones queue unrelated agent/icon data (#3504).
  const initialUpdate = getAppUpdateStatus();
  let lastUpdateState = appUpdateStateKey(initialUpdate);
  let lastUpdateProgress = Math.floor(initialUpdate.downloadProgress);
  eventSubscriptions.push(onAppUpdateChanged(() => {
    const next = getAppUpdateStatus();
    const state = appUpdateStateKey(next);
    const progress = Math.floor(next.downloadProgress);
    if (state === lastUpdateState && progress === lastUpdateProgress) return;
    const stateChanged = state !== lastUpdateState;
    lastUpdateState = state;
    lastUpdateProgress = progress;
    broadcastAndBuffer(APP_UPDATE_CHANGED_EVENT, next);
    if (stateChanged) broadcastSnapshotRefresh();
  }));
  eventSubscriptions.push(onDispatcherChanged((state) => {
    if (!state.enabled) {
      closeArtifactPresentationsForDispatcher(state.chatAgentId);
    } else {
      revalidateDispatcherArtifactPresentations();
    }
    const change = dispatcherChangedPayload(state);
    const key = JSON.stringify(change);
    if (key !== lastDispatcherChange) {
      lastDispatcherChange = key;
      broadcastAndBuffer(DISPATCHER_CHANGED_EVENT, change);
    }
    broadcastSnapshotRefresh();
  }));

  // Other computers' Dispatchers (#3349): phones show them read-only.
  eventSubscriptions.push(onDispatcherPresenceChanged(() => broadcastAndBuffer(DISPATCHER_PRESENCE_EVENT, getDispatcherPresence())));

  // Listen for group project registry changes and broadcast them
  eventSubscriptions.push(groupProjectRegistry.onChange(() => {
    // Registry changed — broadcast updated list to all clients
    void groupProjectRegistry.list().then((projects) => {
      broadcastWs({ type: 'group-project:list', payload: { projects } });
    });
  }));
  eventSubscriptions.push(onAppEvent((event) => {
    if (event.type === 'actions.changed') noteSnapshotChange();
  }));
}

/** Broadcast theme change to all connected WS clients. */
export function broadcastThemeChanged(): void {
  // theme:changed is live only. A phone that missed it while disconnected
  // needs the current palette in a snapshot before it can resume.
  noteSnapshotChange();
  broadcastWs({ type: 'theme:changed', payload: { ...getThemeColors(), terminalColors: getTerminalColors() } });
}

/** Makes a controller's change to a project's saved canvas, and tells every controller. */
export async function applyCanvasMutationServerSide(projectId: string, canvasId: string, mutation: CanvasMutation, beforeCommit?: () => void): Promise<'committed' | 'not_written'> {
  const project = await findProjectById(projectId);
  const written = project && await changeSavedCanvas(project.path, canvasId, mutation, beforeCommit);
  if (!written) return 'not_written';
  if (written.change) broadcastCanvasStateToClients(projectId, written.change);
  return 'committed';
}

/** Broadcast canvas state update to all connected controller clients. */
export function broadcastCanvasStateToClients(projectId: string, state: unknown): void {
  broadcastWs({ type: 'canvas:state', payload: { projectId, state } });
}

/** Broadcast app-level (global scope) canvas state to all connected controller clients. */
export function broadcastAppCanvasStateToClients(state: unknown): void {
  broadcastWs({ type: 'canvas:state', payload: { projectId: null, state, scope: 'global' } });
}

/** Broadcast session pause/resume to all connected WS clients. */
export function notifySessionPause(paused: boolean): void {
  setSessionPaused(paused);
  if (!paused) setSessionPauseOwner(null);
  broadcastWs({ type: paused ? 'session:paused' : 'session:resumed', payload: { paused } });
}
