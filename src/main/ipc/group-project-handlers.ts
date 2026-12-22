import { deliverToAgent } from '../services/deliver-to-agent';
import { AgentStoppingError } from '../services/agent-runtime/agent-stopping';
import { humanRoleWindow } from '../services/human-role-window';
import { humanGroupRoles } from '../services/human-group-roles';
import { isHumanGroupRoleChange } from '../../shared/human-group-roles';
import { withSettingsSurface } from '../services/settings-audit';
import { isGroupDeleteChange } from '../../shared/remote-group-delete';
/**
 * IPC handlers for group project management.
 */

import { ipcMain, BrowserWindow } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { groupProjectRegistry } from '../services/group-project-registry';
import { groupProjectHost } from '../services/group-project-host';
import { initGroupProjectLifecycle } from '../services/group-project-lifecycle';
import { describeGroupProjectRoles, setOwnGrant } from '../services/group-project-roles';
import { addMember, answerAutoJoinOffer, describeMembership, excludeMember, onMembershipChanged, previewAutoJoin, setAutomaticMembership, confirmUnlinkedMembers } from '../services/group-project-membership';
import { listCoverage } from '../services/group-project-coverage';
import { groupProjectRoster } from '../services/group-project-roster';
import { onBoardChanged, onHostRosterChanged, onRosterChanged } from '../services/group-change-signal';
import * as annexEventBus from '../services/annex-event-bus';
import { groupProjectRemoteCreate } from '../services/group-project-remote-create';
import { appLog } from '../services/log-service';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { stringArg, objectArg, numberArg, booleanArg, digestSinceArg, withHostSender, withHostValidatedArgs } from './validation';
import { handle } from './handle';
import type { DigestSince, GroupProjectCreateOptions, GroupProjectMembershipOptions, GroupProjectScope } from '../../shared/group-project-types';
import { agentRegistry } from '../services/agent-registry';
import { getAgentRuntime } from '../services/agent-runtime';
import { injectPtyText } from '../services/agent-runtime/pty-input';
import { getProvider } from '../orchestrators';
import type { PasteSubmitTiming } from '../orchestrators';
import { createManagedGroupProject, groupProjectDeletion as deletion, previewGroupProjectDeletion } from '../services/group-project-management';
import { randomBytes } from 'crypto';
import * as annexClient from '../services/annex-client';
import { reviewedOperationHandler, withReadProof } from './reviewed-operation-handler';
import { isGroupBoardChange, isGroupBoardTarget } from '../../shared/remote-group-board';
import { isGroupScopeApplyChange } from '../../shared/remote-group-scope-apply';
import { isGroupScopeTarget, isGroupScopeValue } from '../../shared/remote-group-scope';

/**
 * #3999: the human main-frame window that read a remote board. Retired when it navigates or closes,
 * so a review or submit can only come from the window that saw the host's view and preview.
 */
class GroupBoardHumanWindowError extends Error {
  constructor() {
    super('group_board_human_window_required');
    this.name = 'GroupBoardHumanWindowError';
  }
}
const boardWindows = new WeakMap<Electron.WebContents, annexClient.GroupBoardWindowScope>();
function boardWindow(event: Electron.IpcMainInvokeEvent): annexClient.GroupBoardWindowScope {
  const sender = event.sender, frame = event.senderFrame, window = BrowserWindow.fromWebContents(sender);
  const refuse = (): never => { throw new GroupBoardHumanWindowError(); };
  if (!window || window.isDestroyed() || sender.isDestroyed() || !frame || frame !== sender.mainFrame) return refuse();
  const existing = boardWindows.get(sender);
  if (existing) { existing.current(); return existing; }
  const controller = new AbortController();
  const scope: annexClient.GroupBoardWindowScope = { nonce: randomBytes(16).toString('hex'), signal: controller.signal,
    current() {
      if (controller.signal.aborted || sender.isDestroyed() || window.isDestroyed() || frame !== sender.mainFrame
        || BrowserWindow.fromWebContents(sender) !== window) refuse();
    } };
  const retire = () => {
    controller.abort();
    if (boardWindows.get(sender) === scope) boardWindows.delete(sender);
    sender.off('destroyed', retire); sender.off('did-start-navigation', retire);
  };
  sender.once('destroyed', retire); sender.on('did-start-navigation', retire);
  boardWindows.set(sender, scope); return scope;
}
function broadcastChanged(): void {
  groupProjectHost.list().then((projects) => {
    broadcastToAllWindows(IPC.GROUP_PROJECT.CHANGED, projects);
  }).catch((err) => {
    appLog('core:group-project', 'warn', 'Failed to broadcast group project changes', {
      meta: { error: err instanceof Error ? err.message : String(err) },
    });
  });
}

let handlersRegistered = false;

/** For testing only: reset the registration guard so handlers can be re-registered. */
export function _resetHandlersForTesting(): void {
  handlersRegistered = false;
}

export function registerGroupProjectHandlers(): void {
  if (handlersRegistered) return;

  // NOTE: Group-project creation and its bulletin board are local features,
  // registered on their own. The MCP tools are registered in
  // registerMcpBindingHandlers(), and the Clubhouse MCP always runs.
  // initGroupProjectLifecycle() is idempotent and its bindingManager
  // subscription stays dormant until an agent actually binds to a project.
  handlersRegistered = true;

  // Tool registration is handled centrally in registerMcpBindingHandlers().
  initGroupProjectLifecycle();

  appLog('core:group-project', 'info', 'Group project handlers registered');

  // Subscribe to registry changes for renderer broadcast
  groupProjectRegistry.onChange(() => {
    broadcastChanged();
  });
  // Every delete, whichever path began it (IPC, the #3364 cascade, Annex), tells Annex once, when it begins.
  groupProjectHost.onChange((change) => {
    if (change.part === 'deleted' && change.project) annexEventBus.emitGroupProjectChanged('deleted', change.project);
  });
  onMembershipChanged((projectId) => broadcastToAllWindows(IPC.GROUP_PROJECT.MEMBERSHIP_CHANGED, projectId));
  // An open board or roster reads again on these rather than on a timer (#5470).
  onBoardChanged((ids) => broadcastToAllWindows(IPC.GROUP_PROJECT.BULLETIN_CHANGED, ids));
  onRosterChanged((ids) => broadcastToAllWindows(IPC.GROUP_PROJECT.ROSTER_CHANGED, ids));
  onHostRosterChanged((machine, ids) => {
    // Before the windows ask: the saved copy no longer counts as fresh.
    groupProjectRoster.hostChanged(machine, ids);
    broadcastToAllWindows(IPC.GROUP_PROJECT.ROSTER_CHANGED, ids);
  });

  // Membership (#3357): the record, not canvas wires.
  handle(IPC.GROUP_PROJECT.LIST_MEMBERS, [stringArg()], describeMembership);
  handle(IPC.GROUP_PROJECT.ADD_MEMBER, [stringArg(), stringArg()], addMember);
  handle(IPC.GROUP_PROJECT.EXCLUDE_MEMBER, [stringArg(), stringArg()], excludeMember);
  // The group project as a principal (#3360): its own grants, and lead and admin as grants.
  ipcMain.handle(IPC.GROUP_PROJECT.GET_ROLES, withHostValidatedArgs([stringArg()], (event, id) => {
    const window = humanRoleWindow(event);
    return humanGroupRoles.read(`local:${window.nonce}`, id, window.current);
  }, IPC.GROUP_PROJECT.GET_ROLES));
  ipcMain.handle(IPC.GROUP_PROJECT.SET_ROLE, withHostSender(async (event, raw: unknown) => {
    const window = humanRoleWindow(event);
    if (!isHumanGroupRoleChange(raw)) throw new Error('group_roles_invalid');
    return withSettingsSurface('ui', undefined, () => humanGroupRoles.submit(`local:${window.nonce}`, raw, window.current));
  }, IPC.GROUP_PROJECT.SET_ROLE));
  ipcMain.handle(IPC.GROUP_PROJECT.GET_ROLE_OUTCOME, withHostValidatedArgs([stringArg(), stringArg()], (event, id, operation) => {
    const window = humanRoleWindow(event);
    return humanGroupRoles.outcome(`local:${window.nonce}`, id, operation as string, window.current);
  }, IPC.GROUP_PROJECT.GET_ROLE_OUTCOME));
  handle(IPC.GROUP_PROJECT.SET_OWN_GRANT, [stringArg(), stringArg(), stringArg()], async (id, grant, mode) => {
    if (grant !== 'deliver' && grant !== 'wake' && grant !== 'actions') throw new Error('Grant must be deliver, wake or actions.');
    if (mode !== 'allow' && mode !== 'off') throw new Error('Mode must be allow or off.');
    await setOwnGrant(id, grant, mode, { author: { label: 'user' } });
    return describeGroupProjectRoles(id);
  });
  handle(IPC.GROUP_PROJECT.PREVIEW_AUTO_JOIN, [objectArg<GroupProjectScope>(), objectArg<GroupProjectMembershipOptions>({ optional: true })],
    (scope, options) => previewAutoJoin(scope, options));
  handle(IPC.GROUP_PROJECT.GET_ROSTER, [stringArg()], (id) => groupProjectRoster.describe(id));
  handle(IPC.GROUP_PROJECT.GET_COVERAGE, [stringArg({ optional: true })], (id) => listCoverage(id));
  handle(IPC.GROUP_PROJECT.SET_AUTOMATIC_MEMBERSHIP, [stringArg(), objectArg<GroupProjectMembershipOptions>()], (id, options) => setAutomaticMembership(id, options));
  handle(IPC.GROUP_PROJECT.CONFIRM_UNLINKED_MEMBERS, [stringArg(), objectArg<{ confirmLeaving: string[] }>()], (id, options) => {
    const confirmed = (options as { confirmLeaving?: unknown }).confirmLeaving;
    if (!Array.isArray(confirmed) || confirmed.some((address) => typeof address !== 'string')) throw new Error('confirmLeaving must be a list of member addresses.');
    return confirmUnlinkedMembers(id, confirmed);
  });
  handle(IPC.GROUP_PROJECT.ANSWER_AUTO_JOIN_OFFER, [stringArg(), booleanArg()], answerAutoJoinOffer);
  groupProjectHost.onChange((event) => {
    if (event.part === 'deleted') broadcastToAllWindows(IPC.GROUP_PROJECT.DELETED, event.groupProjectId);
  });
  void deletion.recoverPending().catch((err) => {
    appLog('core:group-project', 'error', 'Failed to recover group project deletions', {
      meta: { error: err instanceof Error ? err.message : String(err) },
    });
  });

  ipcMain.handle(IPC.GROUP_PROJECT.LIST, withHostSender(async () => {
    return groupProjectHost.list();
  }, IPC.GROUP_PROJECT.LIST));

  handle(IPC.GROUP_PROJECT.CREATE, [stringArg(), objectArg<GroupProjectCreateOptions>({ optional: true })], async (name, options) => {
    const project = await createManagedGroupProject(name, options as GroupProjectCreateOptions | undefined);
    appLog('core:group-project', 'info', 'Group project created', { meta: { id: project.id, name: project.name } });
    return project;
  });

  ipcMain.handle(IPC.GROUP_PROJECT.CREATE_HOSTS, withHostSender(async () => groupProjectRemoteCreate.listHosts(), IPC.GROUP_PROJECT.CREATE_HOSTS));

  // #3547: a create on another computer. `retryOf` sends a saved request again, unchanged.
  handle(IPC.GROUP_PROJECT.CREATE_ON_HOST,
    [stringArg(), stringArg(), objectArg<GroupProjectCreateOptions>({ optional: true }), stringArg({ optional: true })],
    async (host, name, options, retryOf) => {
      const outcome = await groupProjectRemoteCreate.createOn(host, name, options as GroupProjectCreateOptions | undefined, retryOf, { kind: 'person' });
      appLog('core:group-project', 'info', 'Group project create on another computer', { meta: { host: outcome.host, requestId: outcome.requestId, status: outcome.status } });
      return outcome;
    });

  handle(IPC.GROUP_PROJECT.GET, [stringArg()], async (id) => groupProjectHost.get(id));

  handle(IPC.GROUP_PROJECT.UPDATE,
    [stringArg(), objectArg<{ name?: string; description?: string; instructions?: string; metadata?: Record<string, unknown>; defaultToolsOn?: string[] }>()],
    async (id, fields) => {
      const updated = await groupProjectHost.update(id, fields as { name?: string; description?: string; instructions?: string; metadata?: Record<string, unknown>; defaultToolsOn?: string[] }, { author: { label: 'user' } });
      if (updated) {
        annexEventBus.emitGroupProjectChanged('updated', updated);
        appLog('core:group-project', 'info', 'Group project updated', { meta: { id } });
      }
      return updated;
    });

  ipcMain.handle(IPC.GROUP_PROJECT.PREVIEW_DELETE, withHostValidatedArgs(
    [stringArg()],
    async (event, id) => {
      return previewGroupProjectDeletion(id, event.sender.id);
    }, IPC.GROUP_PROJECT.PREVIEW_DELETE,
  ));

  ipcMain.handle(IPC.GROUP_PROJECT.DELETE, withHostValidatedArgs(
    [stringArg(), stringArg()],
    async (event, id, token) => {
      await deletion.confirm(id, event.sender.id, token as string);
      appLog('core:group-project', 'info', 'Group project deleted', { meta: { id } });
      return true;
    }, IPC.GROUP_PROJECT.DELETE,
  ));

  // Scope (#3355): a person changes it here, after reviewing who would leave.
  ipcMain.handle(IPC.GROUP_PROJECT.SCOPE_OPTIONS, withHostSender(() => groupProjectHost.scopeOptions(), IPC.GROUP_PROJECT.SCOPE_OPTIONS));

  // Network group projects (#3363): the person has seen the host's refusals.
  handle(IPC.GROUP_PROJECT.DISMISS_REFUSALS, [stringArg()], async (id) => {
    await groupProjectHost.dismissRefusals(id);
    return true;
  });

  // #3550: what became of changes made on a copy: waiting for the host, applied, or refused.
  handle(IPC.GROUP_PROJECT.GET_OPERATIONS, [stringArg()], (id) => groupProjectHost.operations(id));
  ipcMain.handle(IPC.GROUP_PROJECT.DISMISS_UNKNOWN, withHostValidatedArgs([stringArg({ maxLength: 200 }), stringArg({ maxLength: 200 })], async (event, id, operationId) => {
    const frame = event.senderFrame, window = BrowserWindow.fromWebContents(event.sender), controller = new AbortController();
    const current = () => {
      if (!window || window.isDestroyed() || BrowserWindow.fromWebContents(event.sender) !== window
        || controller.signal.aborted || !frame || frame !== event.sender.mainFrame) throw new Error('group_write_status_human_window_required');
    };
    const retire = () => controller.abort();
    current(); event.sender.once('destroyed', retire); event.sender.on('did-start-navigation', retire);
    try { const result = await groupProjectHost.dismissUnknown(id, operationId as string, current); current(); return result; }
    finally { event.sender.off('destroyed', retire); event.sender.off('did-start-navigation', retire); }
  }, IPC.GROUP_PROJECT.DISMISS_UNKNOWN));
  groupProjectHost.onOperationsChanged((id) => broadcastToAllWindows(IPC.GROUP_PROJECT.OPERATIONS_CHANGED, id));

  handle(IPC.GROUP_PROJECT.PREVIEW_SCOPE, [stringArg(), objectArg<GroupProjectScope>()], async (id, scope) => groupProjectHost.previewScope(id, scope));

  handle(IPC.GROUP_PROJECT.SET_SCOPE,
    [stringArg(), objectArg<GroupProjectScope>(), objectArg<{ confirmLeaving?: string[] }>({ optional: true })],
    async (id, scope, options) => {
      const confirmLeaving = (options as { confirmLeaving?: unknown } | undefined)?.confirmLeaving;
      if (confirmLeaving !== undefined && (!Array.isArray(confirmLeaving) || confirmLeaving.some((a) => typeof a !== 'string'))) {
        throw new Error('confirmLeaving must be a list of member addresses.');
      }
      const result = await groupProjectHost.setScope(id, scope, { confirmLeaving: confirmLeaving as string[] | undefined });
      annexEventBus.emitGroupProjectChanged('updated', result.project);
      appLog('core:group-project', 'info', 'Group project scope set', { meta: { id, left: result.left.length } });
      return result;
    });

  handle(IPC.GROUP_PROJECT.GET_BULLETIN_DIGEST,
    [stringArg(), digestSinceArg()],
    async (id, since) => groupProjectHost.readDigest(id, since as DigestSince | undefined));

  handle(IPC.GROUP_PROJECT.GET_TOPIC_MESSAGES,
    [stringArg(), stringArg(), stringArg({ optional: true }), numberArg({ optional: true })],
    async (id, topic, since, limit) => groupProjectHost.readTopic(id, topic, since, limit));

  handle(IPC.GROUP_PROJECT.GET_ALL_MESSAGES,
    [stringArg(), stringArg({ optional: true }), numberArg({ optional: true })],
    async (id, since, limit) => groupProjectHost.readAll(id, since, limit));

  handle(IPC.GROUP_PROJECT.POST_BULLETIN_MESSAGE, [stringArg(), stringArg(), stringArg()], async (projectId, topic, body) => {
    const message = await groupProjectHost.post(projectId, 'user', topic, body);
    if (!message.pending) annexEventBus.emitBulletinMessage(projectId, message);
    return message;
  });

  handle(IPC.GROUP_PROJECT.DELETE_MESSAGE,
    [stringArg(), stringArg(), stringArg()],
    async (projectId, topic, messageId) => groupProjectHost.deleteMessage(projectId, topic, messageId, { author: { label: 'user' } }));

  handle(IPC.GROUP_PROJECT.DELETE_TOPIC,
    [stringArg(), stringArg()],
    async (projectId, topic) => groupProjectHost.deleteTopic(projectId, topic, { author: { label: 'user' } }));

  handle(IPC.GROUP_PROJECT.SET_TOPIC_PROTECTION, [stringArg(), stringArg(), booleanArg()], async (projectId, topic, isProtected) => {
    await groupProjectHost.setTopicProtected(projectId, topic, isProtected, { author: { label: 'user' } });
    return true;
  });

  handle(IPC.GROUP_PROJECT.GET_RETENTION_CONFIG, [stringArg()], async (projectId) => {
    const project = await groupProjectRegistry.get(projectId);
    return {
      maxPerTopic: (project?.metadata?.maxPerTopic as number) ?? 500,
      maxTotal: (project?.metadata?.maxTotal as number) ?? 2500,
    };
  });

  handle(IPC.GROUP_PROJECT.SAVE_RETENTION_CONFIG,
    [stringArg(), numberArg({ integer: true, min: 1 }), numberArg({ integer: true, min: 1 })],
    async (projectId, maxPerTopic, maxTotal) => {
      const trimmed = await groupProjectHost.setRetention(projectId, maxPerTopic, maxTotal);
      broadcastChanged();
      return { saved: true, trimmed };
    });

  handle(IPC.GROUP_PROJECT.CLEAR_ALL_MESSAGES, [stringArg()], async (projectId) => {
    const removed = await groupProjectHost.clearAll(projectId);
    appLog('core:group-project', 'info', 'Cleared all messages', { meta: { projectId, removed } });
    return { removed };
  });

  handle(IPC.GROUP_PROJECT.ESTIMATE_TRIM,
    [stringArg(), numberArg({ integer: true, min: 1 }), numberArg({ integer: true, min: 1 })],
    async (projectId, maxPerTopic, maxTotal) => {
      const wouldRemove = await groupProjectHost.estimateTrim(projectId, maxPerTopic, maxTotal);
      return { wouldRemove };
    });

  const openWindow = (event: Electron.IpcMainInvokeEvent): [annexClient.GroupBoardWindowScope] => [boardWindow(event)];
  ipcMain.handle(IPC.GROUP_PROJECT.REMOTE_BOARD_RETENTION, reviewedOperationHandler(IPC.GROUP_PROJECT.REMOTE_BOARD_RETENTION, openWindow, {
    prefix: 'group_board', malformed: 'group_board_invalid', isTarget: isGroupBoardTarget,
    changeKeys: ['target', 'revision', 'action', 'maxPerTopic', 'maxTotal', 'readProof'], isChange: withReadProof(isGroupBoardChange),
    read: annexClient.requestGroupBoard, review: annexClient.reviewGroupBoard, outcome: annexClient.requestGroupBoardOutcome,
    async submit(host, target, commit, window) {
      const receipt = await annexClient.submitGroupBoard(host, target, commit, window);
      appLog('core:group-project', 'info', 'Board change submitted to another computer', { meta: { state: receipt.state, applied: receipt.applied, error: receipt.error } });
      return receipt;
    },
  }));

  // #3999: read-only. Only a human main window, over the original transport; the host changes nothing.
  ipcMain.handle(IPC.GROUP_PROJECT.REMOTE_SCOPE_PREVIEW, withHostSender(async (event, host: unknown, groupProjectId: unknown, scope: unknown) => {
    // The shared window witness refuses with the board's code; a scope preview says its own.
    const human = <T>(step: () => T): T => {
      try { return step(); }
      catch (error) {
        if (error instanceof GroupBoardHumanWindowError) throw new Error('group_scope_human_window_required');
        throw error;
      }
    };
    const window = human(() => boardWindow(event));
    stringArg({ minLength: 1, maxLength: 256 })(host, 'host');
    const target = { groupProjectId };
    if (!isGroupScopeTarget(target) || !isGroupScopeValue(scope)) throw new Error('group_scope_invalid');
    const result = await annexClient.requestGroupScopePreview(host as string, target, scope, window).catch((error: unknown) => human(() => { throw error; }));
    human(() => window.current()); return result;
  }, IPC.GROUP_PROJECT.REMOTE_SCOPE_PREVIEW));

  ipcMain.handle(IPC.GROUP_PROJECT.REMOTE_SCOPE_APPLY, reviewedOperationHandler(IPC.GROUP_PROJECT.REMOTE_SCOPE_APPLY, openWindow, {
    prefix: 'group_scope_apply', malformed: 'group_scope_apply_invalid', isTarget: isGroupScopeTarget, changeKeys: ['target', 'revision', 'scope', 'readProof'], isChange: withReadProof(isGroupScopeApplyChange),
    otherRead(action, raw, host, window) {
      if (action !== 'read') return undefined;
      const { target, scope, ...rest } = Object(raw) as Record<string, unknown>;
      if (!isGroupScopeTarget(target) || !isGroupScopeValue(scope) || Object.keys(rest).length) throw new Error('group_scope_apply_invalid');
      return annexClient.requestGroupScopeApply(host, target, scope, window);
    },
    review: annexClient.reviewGroupScopeApply, submit: annexClient.submitGroupScopeApply, outcome: annexClient.requestGroupScopeApplyOutcome,
  }));

  ipcMain.handle(IPC.GROUP_PROJECT.REMOTE_DELETE, reviewedOperationHandler(IPC.GROUP_PROJECT.REMOTE_DELETE, openWindow, {
    prefix: 'group_delete', malformed: 'group_delete_invalid', isTarget: isGroupScopeTarget, changeKeys: ['target', 'revision', 'readProof'], isChange: withReadProof(isGroupDeleteChange),
    otherRead(action, raw, host, window) {
      if (action !== 'read') return undefined;
      const { target, ...rest } = Object(raw) as Record<string, unknown>;
      if (!isGroupScopeTarget(target) || Object.keys(rest).length) throw new Error('group_delete_invalid');
      return annexClient.requestGroupDelete(host, target, window);
    },
    review: annexClient.reviewGroupDelete, submit: annexClient.submitGroupDelete, outcome: annexClient.requestGroupDeleteOutcome,
  }));

  handle(IPC.GROUP_PROJECT.INJECT_MESSAGE, [stringArg(), stringArg()], async (agentId, message) => {
    const reg = agentRegistry.get(agentId);
    if (!reg) throw new Error(`Agent ${agentId} is not registered`);

    const runtime = getAgentRuntime(agentId);
    if (!runtime) throw new Error(`Agent runtime "${reg.runtime}" does not support input`);
    if (runtime.kind === 'pty') {
      const timing: PasteSubmitTiming = getProvider(reg.orchestrator)?.getPasteSubmitTiming()
        ?? { initialDelayMs: 350, retryDelayMs: 300, finalCheckDelayMs: 250, chunkSize: 512, chunkDelayMs: 30 };
      await injectPtyText(agentId, message, timing);
    } else {
      const outcome = await deliverToAgent(runtime, message, { asleep: 'refuse', busy: 'send', options: { source: 'group_project' } });
      if (outcome.outcome === 'stopping') throw new AgentStoppingError(agentId);
      if (outcome.outcome !== 'sent') throw new Error(`Agent ${agentId} is not running`);
    }

    return true;
  });


}
