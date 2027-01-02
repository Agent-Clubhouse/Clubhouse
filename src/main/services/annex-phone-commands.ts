/**
 * What each command from a phone does here, once `annex-server.ts` has decided the phone may send it. A command
 * checks that again, through `assertAuthorized`, before it starts to change anything.
 */
import * as path from 'path';
import { parseAgentAddress, routeOf } from '../../shared/agent-address';
import { isDisposedAgent } from '../../shared/agent-helpers';
import { IPC } from '../../shared/ipc-channels';
import { needsMobileSettingsReview, type AnnexAgentUpdate, type MobileCommand } from '../../shared/mobile-control';
import type { DurableAgentConfig, Project } from '../../shared/types';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import * as agentConfig from './agent-config';
import { dismissArtifactPresentation, getArtifactPresentation } from './agent-artifact-presentations';
import { previewAgentProvider, changeAgentProvider, persistGuidedSessionCapture } from './agent-provider-control';
import { getAgentRuntime } from './agent-runtime';
import { isRevertRunning } from './agent-runtime/checkpoint-tracker';
import { killAgent, waitForAgentStopped } from './agent-system';
import { withAgentTransition } from './agent-transition';
import { wasReviewed } from './annex-full-events';
import type { HumanPairingLifetimes } from './annex-human-pairing';
import * as annexIdentity from './annex-identity';
import { checkAppUpdate, requestAppUpdate, cancelAppUpdate } from './app-update-request';
import { applyFinishedQuickAgentChange, isFinishedQuickAgentsReady } from './finished-quick-agents-store';
import { grantRequestPlaces } from './grant-request-places';
import type { MobileAgentStarts } from './mobile-agent-starts';
import { createMobileAgent, updateMobileAgent, updateMobileDispatcher } from './mobile-agents';
import type { MobileAttachmentService } from './mobile-attachments';
import { MobileControlError, executeChatCommand } from './mobile-control';
import {
  DISPATCHER_PROJECT_ID,
  assertDispatcherCommand,
  isDispatcherChatLockedByVoice,
  isDispatcherProjectId,
  setDispatcherEnabledFromPhone,
} from './mobile-dispatcher';
import {
  clearDispatcherChatFromPhone,
  forgetDispatcherFromPhone,
  setDispatcherModelsFromPhone,
  updateDispatcherFromPhone,
} from './mobile-dispatcher-settings';
import { mobileExecutionPolicies } from './mobile-execution-policy';
import { runGrantCommand } from './mobile-grant-requests';
import { runMobileGroupCreate } from './mobile-group-create';
import { runMobileHandoff } from './mobile-handoffs';
import { runHelperCommand } from './mobile-helper-requests';
import { runHelperRoutingUpdate } from './mobile-helper-routing';
import { applyProjectStateChange, getProjectState, isProjectStateReady } from './project-state-store';
import * as projectStore from './project-store';
import type { QuickAgentEntry } from './quick-agent-service';

/** What the commands use from the server: its own lists of agents, and what it tells every client. */
export interface PhoneCommandDeps {
  mobileCommands: { readonly epoch: string };
  mobileStarts: Pick<MobileAgentStarts, 'quick' | 'saved' | 'cancel'>;
  mobileAttachments: Pick<MobileAttachmentService, 'resolveFor'>;
  humanPairings: Pick<HumanPairingLifetimes, 'capture'>;
  trackedQuickAgents: ReadonlyMap<string, QuickAgentEntry>;
  findProjectById(projectId: string): Promise<Project | undefined>;
  findMobileAgent(agentId: string): Promise<{ project: Project; config: DurableAgentConfig } | null>;
  isAgentRunning(agentId: string): boolean;
  /** Throws once the desktop's own quick run the command was for is over. */
  localQuickTargetCheck(agentId: string): () => void;
  projectStateEntry(projectId: string, runningIds: ReadonlySet<string>): object;
  finishedQuickAgentList(projectId: string): unknown[];
  executionPolicyOwner(fingerprint: string, epoch: string): string;
  mobileLiveState(agentId: string): 'running' | 'starting' | undefined;
  stopAgentForAnnex(agentId: string, projectPath: string, orchestrator?: string): Promise<void>;
  broadcastSnapshotRefresh(): void;
  broadcastAgentChange(projectId: string, agentId: string): void;
}

/**
 * A command's agent may be named with its machine (`<agentId>@<machine>`, #3063).
 * This machine's becomes the bare id; another machine's is refused, naming it,
 * so the phone sends the command there.
 */
function localizeCommandAgent<T extends MobileCommand>(command: T): T {
  if (!('agentId' in command) || typeof command.agentId !== 'string') return command;
  const address = parseAgentAddress(command.agentId);
  const route = routeOf(address, annexIdentity.getIdentity()?.fingerprint);
  if ('machine' in route) {
    throw new MobileControlError('wrong_machine', 409, 'rejected', 'That agent is on another machine. Send this to that machine.', { machine: route.machine });
  }
  return address.agentId === command.agentId ? command : { ...command, agentId: address.agentId } as T;
}

/** Starts the Dispatcher's chat afresh. */
async function restartDispatcherFromPhone(command: Extract<MobileCommand, { type: 'dispatcher.restart' }>, assertAuthorized: () => void): Promise<unknown> {
  const { startDispatcherFresh } = await import('./dispatcher/dispatcher-clear-chat');
  assertAuthorized();
  try { return await startDispatcherFresh(command.scope, { assertAuthorized }); }
  catch (error) { throw new MobileControlError('restart_failed', 409, 'failed', error instanceof Error ? error.message : 'Dispatcher restart failed.'); }
}

/** Runs a phone's command, and answers with its result. */
export function createPhoneCommands({
  mobileCommands, mobileStarts, mobileAttachments, humanPairings,
  trackedQuickAgents, findProjectById, findMobileAgent, isAgentRunning,
  localQuickTargetCheck, projectStateEntry, finishedQuickAgentList, executionPolicyOwner,
  mobileLiveState, stopAgentForAnnex, broadcastSnapshotRefresh, broadcastAgentChange,
}: PhoneCommandDeps) {
  /** Restarts a managed agent, now or when its turn ends. */
  async function restartAgentFromPhone(command: Extract<MobileCommand, { type: 'agent.restart' }>, assertAuthorized: () => void): Promise<unknown> {
    const info = await findMobileAgent(command.agentId);
    if (!info || isDisposedAgent(info.config)) throw new MobileControlError('agent_not_found', 404);
    assertAuthorized();
    const { restartManagedAgent } = await import('./managed-agents');
    try { return await restartManagedAgent(info.project.path, command.agentId, {
      fresh: command.fresh, whenTurnEnds: command.whenTurnEnds,
      authorize: async () => { assertAuthorized(); return assertAuthorized; },
    }); } catch (error) { throw new MobileControlError('restart_failed', 409, 'failed', error instanceof Error ? error.message : 'Managed restart failed.'); }
  }

  /** Pins a project or marks it inactive, by the desktop's rules. */
  async function changeProjectStateFromPhone(command: Extract<MobileCommand, { type: 'project.setPinned' | 'project.setInactive' }>, assertAuthorized: () => void): Promise<unknown> {
    const project = await findProjectById(command.projectId);
    if (!project) throw new MobileControlError('project_not_found', 404);
    // Until a desktop window has moved its saved pins into main, a change here would replace them.
    if (!isProjectStateReady()) throw new MobileControlError('project_state_unavailable');
    assertAuthorized();
    // The desktop's rules: a pinned project can't be marked inactive (unpin first); marking active is activity now.
    if (command.type === 'project.setInactive' && command.inactive && getProjectState().pinnedProjectIds.includes(project.id)) {
      throw new MobileControlError('project_pinned');
    }
    const changed = applyProjectStateChange(command.type === 'project.setPinned'
      ? { type: 'setPinned', projectId: project.id, pinned: command.pinned }
      : { type: 'setInactive', projectId: project.id, inactive: command.inactive, at: Date.now() });
    // A change refreshes the snapshot through onProjectStateChange; a no-op still confirms the state.
    if (!changed) broadcastSnapshotRefresh();
    const durables = (await agentConfig.listDurable(project.path)).filter((d) => !isDisposedAgent(d) && !d.controllerHelper);
    const running = durables.some((d) => isAgentRunning(d.id))
      || [...trackedQuickAgents.values()].some((qa) => qa.projectId === project.id && qa.status === 'running');
    return { projectId: project.id, ...projectStateEntry(project.id, running ? new Set([project.id]) : new Set()) };
  }

  /** Takes one finished quick agent, or all of them, off a project's list. */
  async function dismissQuickAgentsFromPhone(command: Extract<MobileCommand, { type: 'quick.dismiss' | 'quick.clear' }>, assertAuthorized: () => void): Promise<unknown> {
    const project = await findProjectById(command.projectId);
    if (!project) throw new MobileControlError('project_not_found', 404);
    // Until a desktop window has moved its saved list into main, a change here would replace it.
    if (!isFinishedQuickAgentsReady()) throw new MobileControlError('finished_quick_agents_unavailable');
    assertAuthorized();
    const changed = applyFinishedQuickAgentChange(command.type === 'quick.dismiss'
      ? { type: 'dismiss', projectId: project.id, agentId: command.agentId }
      : { type: 'clear', projectId: project.id });
    // A change refreshes the snapshot through onFinishedQuickAgentsChange; a no-op still confirms the list.
    if (!changed) broadcastSnapshotRefresh();
    return { projectId: project.id, finishedQuickAgents: finishedQuickAgentList(project.id) };
  }

  /** Dismisses an active agent-issued artifact presentation across all connected phones. */
  async function dismissArtifactPresentationFromPhone(
    command: Extract<MobileCommand, { type: 'agent.artifactPresentation.dismiss' }>,
    assertAuthorized: () => void,
  ): Promise<{ agentId: string; presentationId: string; dismissed: boolean }> {
    const info = await findMobileAgent(command.agentId);
    const isKnownAgent = (!!info && !isDisposedAgent(info.config)) || trackedQuickAgents.has(command.agentId);
    assertAuthorized();
    if (!isKnownAgent && !getArtifactPresentation(command.agentId)) {
      throw new MobileControlError('agent_not_found', 404);
    }
    const dismissed = dismissArtifactPresentation(command.agentId, command.presentationId);
    return { agentId: command.agentId, presentationId: command.presentationId, dismissed };
  }

  /** Moves an agent to another CLI, or says what that would change. */
  async function changeProviderFromPhone(command: Extract<MobileCommand, { type: 'agent.providerPreview' | 'agent.providerChange' }>, principal: string, assertAuthorized: () => void): Promise<unknown> {
    const durable = await findMobileAgent(command.agentId);
    if (!durable || isDisposedAgent(durable.config)) throw new MobileControlError('agent_not_found', 404);
    const actor = { key: command.contractVersion === 2 ? `phone:provider-control-v2:${command.epoch}:${principal}` : `phone:${principal}`, assertAuthorized, assertCommitAuthorized: assertAuthorized };
    const selection = { contractVersion: command.contractVersion, model: command.model, effort: command.effort };
    const result = command.type === 'agent.providerPreview'
      ? await previewAgentProvider(durable.project.path, command.agentId, command.provider, actor, undefined, selection)
      : await changeAgentProvider(durable.project.path, command.agentId, command.provider, command.expectedState, actor, selection);
    if (command.type === 'agent.providerChange') {
      broadcastToAllWindows(IPC.WINDOW.REQUEST_DURABLE_RELOAD, durable.project.id);
      broadcastAgentChange(durable.project.id, command.agentId);
    }
    return result;
  }

  /** Saves the settings a phone changed for an agent or the Dispatcher. */
  async function updateAgentFromPhone(command: Extract<MobileCommand, { type: 'agent.update' }>, principal: string, assertAuthorized: () => void): Promise<unknown> {
    const durable = await findMobileAgent(command.agentId);
    if (!durable || isDisposedAgent(durable.config)) throw new MobileControlError('agent_not_found', 404);
    assertAuthorized();
    // Settings > Dispatcher's rules for the Dispatcher, the Settings card's for every other agent.
    const updateAgent = durable.project.id === DISPATCHER_PROJECT_ID ? updateMobileDispatcher : updateMobileAgent;
    const policy = needsMobileSettingsReview(command) ? mobileExecutionPolicies.take(command.expectedState, durable.project, durable.config, executionPolicyOwner(principal, command.epoch)) : undefined;
    let updated: Awaited<ReturnType<typeof updateMobileAgent>>;
    try {
      updated = await updateAgent({ id: durable.project.id, path: durable.project.path }, durable.config, command,
        { live: mobileLiveState(command.agentId), assertAuthorized, ...(policy && { policy, liveState: () => mobileLiveState(command.agentId) }) });
    } finally { await policy?.release(); }
    if (policy) { assertAuthorized(); policy.assertAuthorized(); }
    // The desktop's agent list reads names and colours once; tell it what the phone changed.
    const { settings } = updated;
    const update: AnnexAgentUpdate = { agentId: updated.agentId, name: settings.name.value, color: settings.color.value, emoji: settings.emoji.value,
      model: settings.model.value === 'default' ? null : settings.model.value, orchestrator: settings.orchestrator.value,
      freeAgentMode: settings.freeAgentMode.value, access: settings.access.value };
    broadcastToAllWindows(IPC.ANNEX.AGENT_UPDATED, update);
    broadcastAgentChange(durable.project.id, updated.agentId);
    return updated;
  }

  async function runMobileCommand(input: MobileCommand, assertAuthorized: () => void, principal: string, features: readonly string[] = [], stillAllowed?: () => void): Promise<unknown> {
    assertAuthorized();
    if (input.type === 'group.create') return runMobileGroupCreate({ name: input.name, scope: input.scope, ...(input.membership && { membership: input.membership }) }, assertAuthorized);
    const command = localizeCommandAgent(input);
    if (command.type === 'dispatcher.restart') return restartDispatcherFromPhone(command, assertAuthorized);
    if (command.type === 'agent.restart') return restartAgentFromPhone(command, assertAuthorized);
    if (command.type === 'app.update.check') return checkAppUpdate();
    if (command.type === 'app.update.request') return requestAppUpdate(assertAuthorized);
    if (command.type === 'app.update.cancel') return cancelAppUpdate(command.requestId);
    if (command.type === 'handoff.offer' || command.type === 'handoff.respond' || command.type === 'handoff.cancel') return runMobileHandoff(command, assertAuthorized, JSON.stringify([mobileCommands.epoch, principal, humanPairings.capture(principal).key]));
    if (command.type === 'helperRouting.update') return runHelperRoutingUpdate(command, assertAuthorized, findProjectById);
    if (command.type === 'dispatcher.setEnabled') {
      // onDispatcherChanged broadcasts dispatcher:changed and refreshes the snapshot.
      return setDispatcherEnabledFromPhone(command.enabled, assertAuthorized);
    }
    // Settings > Dispatcher (#3206). Its state broadcasts refresh the snapshot and the desktop's page.
    if (command.type === 'dispatcher.update') return updateDispatcherFromPhone(command, principal, assertAuthorized);
    if (command.type === 'dispatcher.setModels') return setDispatcherModelsFromPhone(command, principal, assertAuthorized);
    if (command.type === 'dispatcher.clearChat') return clearDispatcherChatFromPhone(command.expectedState, principal, assertAuthorized);
    if (command.type === 'dispatcher.forgetEverything') return forgetDispatcherFromPhone(command.expectedState, principal, assertAuthorized);
    // The Dispatcher is in no project (#2533): nothing is created, pinned or listed under its id.
    if ('projectId' in command && isDispatcherProjectId(command.projectId)) {
      throw new MobileControlError('dispatcher_locked', 409, 'rejected', 'The Dispatcher is in no project.');
    }
    if ('agentId' in command) assertDispatcherCommand(command.type, command.agentId);
    if (command.type === 'agent.artifactPresentation.dismiss') return dismissArtifactPresentationFromPhone(command, assertAuthorized);
    if ('sessionId' in command) {
      const info = await findMobileAgent(command.agentId);
      if ((!info || isDisposedAgent(info.config)) && !trackedQuickAgents.has(command.agentId)) throw new MobileControlError('agent_not_found', 404);
      const runtime = getAgentRuntime(command.agentId);
      const assertLocalTarget = localQuickTargetCheck(command.agentId);
      return executeChatCommand(command, runtime, async () => !await isRevertRunning(command.agentId), () => {
        assertAuthorized();
        assertLocalTarget();
        if (getAgentRuntime(command.agentId) !== runtime) throw new MobileControlError('session_mismatch');
      }, (ids, caps) => mobileAttachments.resolveFor(principal, command.agentId, ids, caps),
      (request, quoted) => wasReviewed(principal, mobileCommands.epoch, request, quoted), stillAllowed,
      () => isDispatcherChatLockedByVoice(command.agentId));
    }
    if (command.type === 'project.setPinned' || command.type === 'project.setInactive') return changeProjectStateFromPhone(command, assertAuthorized);
    if (command.type === 'quick.dismiss' || command.type === 'quick.clear') return dismissQuickAgentsFromPhone(command, assertAuthorized);
    if (command.type === 'agent.spawn') return mobileStarts.quick(command, principal, assertAuthorized);
    if (command.type === 'agent.create') {
      const project = await findProjectById(command.projectId);
      if (!project) throw new MobileControlError('project_not_found', 404);
      assertAuthorized();
      const created = await createMobileAgent({ id: project.id, path: project.path }, command, assertAuthorized);
      broadcastAgentChange(project.id, created.agentId);
      return created;
    }
    if (command.type === 'agent.providerPreview' || command.type === 'agent.providerChange') return changeProviderFromPhone(command, principal, assertAuthorized);
    if (command.type === 'agent.update') return updateAgentFromPhone(command, principal, assertAuthorized);
    if (command.type === 'grant.answer') {
      // The request's events and a fresh snapshot follow from the store.
      return runGrantCommand(command, grantRequestPlaces(await projectStore.list()), { assertAuthorized, viewer: principal, features });
    }
    if (command.type === 'helper.approve' || command.type === 'helper.decline') {
      const result = await runHelperCommand(command, { assertAuthorized, reloadProject: (projectPath) => {
        // The desktop's rail drops the disposed helper, as after its own dispose dialog.
        void Promise.resolve(projectStore.list()).then((projects) => {
          const project = projects.find((p) => path.resolve(p.path) === path.resolve(projectPath));
          if (project) broadcastToAllWindows(IPC.WINDOW.REQUEST_DURABLE_RELOAD, project.id);
        }).catch(() => { /* telemetry-exempt: the rail catches up on its next load */ });
      } });
      broadcastSnapshotRefresh();
      return result;
    }
    const info = await findMobileAgent(command.agentId);
    const quick = trackedQuickAgents.get(command.agentId);
    const assertLocalTarget = localQuickTargetCheck(command.agentId);
    const project = info?.project ?? (quick ? await findProjectById(quick.projectId) : undefined);
    if (!project || (info && isDisposedAgent(info.config))) throw new MobileControlError('agent_not_found', 404);
    assertAuthorized();
    assertLocalTarget();
    if (command.type === 'agent.stop') {
      mobileStarts.cancel(command.agentId);
      if (command.waitForStopped) {
        return withAgentTransition(command.agentId, async () => {
          assertAuthorized();
          assertLocalTarget();
          await stopAgentForAnnex(command.agentId, project.path, info?.config.orchestrator);
          if (!(await waitForAgentStopped(command.agentId))) throw new MobileControlError('agent_stopping');
          await persistGuidedSessionCapture(project.path, command.agentId);
          assertAuthorized();
          if (info) broadcastAgentChange(project.id, command.agentId); else broadcastSnapshotRefresh();
          return { agentId: command.agentId, stopRequested: true, state: 'sleeping', stopped: true };
        });
      }
      await killAgent(command.agentId, project.path, info?.config.orchestrator);
      if (info) broadcastAgentChange(project.id, command.agentId); else broadcastSnapshotRefresh();
      return { agentId: command.agentId, stopRequested: true };
    }
    if (!info) throw new MobileControlError('agent_not_found', 404);
    return mobileStarts.saved(command, info, principal, assertAuthorized);
  }

  return runMobileCommand;
}
