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
import * as annexEventBus from '../services/annex-event-bus';
import { groupProjectRemoteCreate } from '../services/group-project-remote-create';
import { appLog } from '../services/log-service';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { withValidatedArgs, stringArg, objectArg, numberArg, booleanArg, digestSinceArg } from './validation';
import type { DigestSince, GroupProjectCreateOptions, GroupProjectMembershipOptions, GroupProjectScope } from '../../shared/group-project-types';
import { agentRegistry } from '../services/agent-registry';
import { getAgentRuntime } from '../services/agent-runtime';
import { injectPtyText } from '../services/agent-runtime/pty-input';
import { getProvider } from '../orchestrators';
import type { PasteSubmitTiming } from '../orchestrators';
import { createManagedGroupProject, groupProjectDeletion as deletion, previewGroupProjectDeletion } from '../services/group-project-management';
import { randomBytes } from 'crypto';
import * as annexClient from '../services/annex-client';
import { isHostOperationCommit, isOperationId } from '../../shared/remote-host-operation';
import { isGroupBoardChange, isGroupBoardTarget } from '../../shared/remote-group-board';
import { isGroupScopeApplyChange } from '../../shared/remote-group-scope-apply';
import { isGroupScopeTarget, isGroupScopeValue } from '../../shared/remote-group-scope';

/**
 * #3999: the human main-frame window that read a remote board. Retired when it navigates or closes,
 * so a review or submit can only come from the window that saw the host's view and preview.
 */
const boardWindows = new WeakMap<Electron.WebContents, annexClient.GroupBoardWindowScope>();
function boardWindow(event: Electron.IpcMainInvokeEvent): annexClient.GroupBoardWindowScope {
  const sender = event.sender, frame = event.senderFrame, window = BrowserWindow.fromWebContents(sender);
  const refuse = (): never => { throw new Error('group_board_human_window_required'); };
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
function boardRecord(raw: unknown, keys: string[]): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(k => !keys.includes(k))) throw new Error('group_board_invalid');
  return raw as Record<string, unknown>;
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

  // Membership (#3357): the record, not canvas wires.
  ipcMain.handle(IPC.GROUP_PROJECT.LIST_MEMBERS, withValidatedArgs([stringArg()], (_event, id) => describeMembership(id as string)));
  ipcMain.handle(IPC.GROUP_PROJECT.ADD_MEMBER, withValidatedArgs([stringArg(), stringArg()], (_event, id, agentId) => addMember(id as string, agentId as string)));
  ipcMain.handle(IPC.GROUP_PROJECT.EXCLUDE_MEMBER, withValidatedArgs([stringArg(), stringArg()], (_event, id, agentId) => excludeMember(id as string, agentId as string)));
  // The group project as a principal (#3360): its own grants, and lead and admin as grants.
  ipcMain.handle(IPC.GROUP_PROJECT.GET_ROLES, withValidatedArgs([stringArg()], (event, id) => {
    const window = humanRoleWindow(event);
    return humanGroupRoles.read(`local:${window.nonce}`, id as string, window.current);
  }));
  ipcMain.handle(IPC.GROUP_PROJECT.SET_ROLE, async (event, raw: unknown) => {
    const window = humanRoleWindow(event);
    if (!isHumanGroupRoleChange(raw)) throw new Error('group_roles_invalid');
    return withSettingsSurface('ui', undefined, () => humanGroupRoles.submit(`local:${window.nonce}`, raw, window.current));
  });
  ipcMain.handle(IPC.GROUP_PROJECT.GET_ROLE_OUTCOME, withValidatedArgs([stringArg(), stringArg()], (event, id, operation) => {
    const window = humanRoleWindow(event);
    return humanGroupRoles.outcome(`local:${window.nonce}`, id as string, operation as string, window.current);
  }));
  ipcMain.handle(IPC.GROUP_PROJECT.SET_OWN_GRANT, withValidatedArgs(
    [stringArg(), stringArg(), stringArg()],
    async (_event, id, grant, mode) => {
      if (grant !== 'deliver' && grant !== 'wake' && grant !== 'actions') throw new Error('Grant must be deliver, wake or actions.');
      if (mode !== 'allow' && mode !== 'off') throw new Error('Mode must be allow or off.');
      await setOwnGrant(id as string, grant, mode, { author: { label: 'user' } });
      return describeGroupProjectRoles(id as string);
    },
  ));
  ipcMain.handle(IPC.GROUP_PROJECT.PREVIEW_AUTO_JOIN, withValidatedArgs(
    [objectArg<GroupProjectScope>(), objectArg<GroupProjectMembershipOptions>({ optional: true })],
    (_event, scope, options) => previewAutoJoin(scope, options as GroupProjectMembershipOptions | undefined),
  ));
  ipcMain.handle(IPC.GROUP_PROJECT.GET_ROSTER, withValidatedArgs([stringArg()], (_event, id) => groupProjectRoster.describe(id as string)));
  ipcMain.handle(IPC.GROUP_PROJECT.GET_COVERAGE, withValidatedArgs([stringArg({ optional: true })], (_event, id) => listCoverage(id as string | undefined)));
  ipcMain.handle(IPC.GROUP_PROJECT.SET_AUTOMATIC_MEMBERSHIP, withValidatedArgs(
    [stringArg(), objectArg<GroupProjectMembershipOptions>()],
    (_event, id, options) => setAutomaticMembership(id as string, options as GroupProjectMembershipOptions),
  ));
  ipcMain.handle(IPC.GROUP_PROJECT.CONFIRM_UNLINKED_MEMBERS, withValidatedArgs(
    [stringArg(), objectArg<{ confirmLeaving: string[] }>()],
    (_event, id, options) => {
      const confirmed = (options as { confirmLeaving?: unknown }).confirmLeaving;
      if (!Array.isArray(confirmed) || confirmed.some((address) => typeof address !== 'string')) throw new Error('confirmLeaving must be a list of member addresses.');
      return confirmUnlinkedMembers(id as string, confirmed);
    },
  ));
  ipcMain.handle(IPC.GROUP_PROJECT.ANSWER_AUTO_JOIN_OFFER, withValidatedArgs(
    [stringArg(), booleanArg()], (_event, id, accept) => answerAutoJoinOffer(id as string, accept as boolean),
  ));
  groupProjectHost.onChange((event) => {
    if (event.part === 'deleted') broadcastToAllWindows(IPC.GROUP_PROJECT.DELETED, event.groupProjectId);
  });
  void deletion.recoverPending().catch((err) => {
    appLog('core:group-project', 'error', 'Failed to recover group project deletions', {
      meta: { error: err instanceof Error ? err.message : String(err) },
    });
  });

  ipcMain.handle(IPC.GROUP_PROJECT.LIST, async () => {
    return groupProjectHost.list();
  });

  ipcMain.handle(IPC.GROUP_PROJECT.CREATE, withValidatedArgs(
    [stringArg(), objectArg<GroupProjectCreateOptions>({ optional: true })],
    async (_event, name, options) => {
      const project = await createManagedGroupProject(name as string, options as GroupProjectCreateOptions | undefined);
      appLog('core:group-project', 'info', 'Group project created', { meta: { id: project.id, name: project.name } });
      return project;
    },
  ));

  ipcMain.handle(IPC.GROUP_PROJECT.CREATE_HOSTS, async () => groupProjectRemoteCreate.listHosts());

  // #3547: a create on another computer. `retryOf` sends a saved request again, unchanged.
  ipcMain.handle(IPC.GROUP_PROJECT.CREATE_ON_HOST, withValidatedArgs(
    [stringArg(), stringArg(), objectArg<GroupProjectCreateOptions>({ optional: true }), stringArg({ optional: true })],
    async (_event, host, name, options, retryOf) => {
      const outcome = await groupProjectRemoteCreate.createOn(host as string, name as string, options as GroupProjectCreateOptions | undefined, retryOf as string | undefined, { kind: 'person' });
      appLog('core:group-project', 'info', 'Group project create on another computer', { meta: { host: outcome.host, requestId: outcome.requestId, status: outcome.status } });
      return outcome;
    },
  ));

  ipcMain.handle(IPC.GROUP_PROJECT.GET, withValidatedArgs(
    [stringArg()],
    async (_event, id) => {
      return groupProjectHost.get(id as string);
    },
  ));

  ipcMain.handle(IPC.GROUP_PROJECT.UPDATE, withValidatedArgs(
    [stringArg(), objectArg<{ name?: string; description?: string; instructions?: string; metadata?: Record<string, unknown> }>()],
    async (_event, id, fields) => {
      const updated = await groupProjectHost.update(id as string, fields as { name?: string; description?: string; instructions?: string; metadata?: Record<string, unknown> }, { author: { label: 'user' } });
      if (updated) {
        annexEventBus.emitGroupProjectChanged('updated', updated);
        appLog('core:group-project', 'info', 'Group project updated', { meta: { id } });
      }
      return updated;
    },
  ));

  ipcMain.handle(IPC.GROUP_PROJECT.PREVIEW_DELETE, withValidatedArgs(
    [stringArg()],
    async (event, id) => {
      return previewGroupProjectDeletion(id as string, event.sender.id);
    },
  ));

  ipcMain.handle(IPC.GROUP_PROJECT.DELETE, withValidatedArgs(
    [stringArg(), stringArg()],
    async (event, id, token) => {
      await deletion.confirm(id as string, event.sender.id, token as string);
      appLog('core:group-project', 'info', 'Group project deleted', { meta: { id } });
      return true;
    },
  ));

  // Scope (#3355): a person changes it here, after reviewing who would leave.
  ipcMain.handle(IPC.GROUP_PROJECT.SCOPE_OPTIONS, () => groupProjectHost.scopeOptions());

  // Network group projects (#3363): the person has seen the host's refusals.
  ipcMain.handle(IPC.GROUP_PROJECT.DISMISS_REFUSALS, withValidatedArgs([stringArg()], async (_event, id) => {
    await groupProjectHost.dismissRefusals(id as string);
    return true;
  }));

  // #3550: what became of changes made on a copy: waiting for the host, applied, or refused.
  ipcMain.handle(IPC.GROUP_PROJECT.GET_OPERATIONS, withValidatedArgs([stringArg()], (_event, id) => groupProjectHost.operations(id as string)));
  ipcMain.handle(IPC.GROUP_PROJECT.DISMISS_UNKNOWN, withValidatedArgs([stringArg({ maxLength: 200 }), stringArg({ maxLength: 200 })], async (event, id, operationId) => {
    const frame = event.senderFrame, window = BrowserWindow.fromWebContents(event.sender), controller = new AbortController();
    const current = () => {
      if (!window || window.isDestroyed() || BrowserWindow.fromWebContents(event.sender) !== window
        || controller.signal.aborted || !frame || frame !== event.sender.mainFrame) throw new Error('group_write_status_human_window_required');
    };
    const retire = () => controller.abort();
    current(); event.sender.once('destroyed', retire); event.sender.on('did-start-navigation', retire);
    try { const result = await groupProjectHost.dismissUnknown(id as string, operationId as string, current); current(); return result; }
    finally { event.sender.off('destroyed', retire); event.sender.off('did-start-navigation', retire); }
  }));
  groupProjectHost.onOperationsChanged((id) => broadcastToAllWindows(IPC.GROUP_PROJECT.OPERATIONS_CHANGED, id));

  ipcMain.handle(IPC.GROUP_PROJECT.PREVIEW_SCOPE, withValidatedArgs(
    [stringArg(), objectArg<GroupProjectScope>()],
    async (_event, id, scope) => groupProjectHost.previewScope(id as string, scope),
  ));

  ipcMain.handle(IPC.GROUP_PROJECT.SET_SCOPE, withValidatedArgs(
    [stringArg(), objectArg<GroupProjectScope>(), objectArg<{ confirmLeaving?: string[] }>({ optional: true })],
    async (_event, id, scope, options) => {
      const confirmLeaving = (options as { confirmLeaving?: unknown } | undefined)?.confirmLeaving;
      if (confirmLeaving !== undefined && (!Array.isArray(confirmLeaving) || confirmLeaving.some((a) => typeof a !== 'string'))) {
        throw new Error('confirmLeaving must be a list of member addresses.');
      }
      const result = await groupProjectHost.setScope(id as string, scope, { confirmLeaving: confirmLeaving as string[] | undefined });
      annexEventBus.emitGroupProjectChanged('updated', result.project);
      appLog('core:group-project', 'info', 'Group project scope set', { meta: { id, left: result.left.length } });
      return result;
    },
  ));

  ipcMain.handle(IPC.GROUP_PROJECT.GET_BULLETIN_DIGEST, withValidatedArgs(
    [stringArg(), digestSinceArg()],
    async (_event, id, since) => {
      return groupProjectHost.readDigest(id as string, since as DigestSince | undefined);
    },
  ));

  ipcMain.handle(IPC.GROUP_PROJECT.GET_TOPIC_MESSAGES, withValidatedArgs(
    [stringArg(), stringArg(), stringArg({ optional: true }), numberArg({ optional: true })],
    async (_event, id, topic, since, limit) => {
      return groupProjectHost.readTopic(id as string, topic as string, since as string | undefined, limit as number | undefined);
    },
  ));

  ipcMain.handle(IPC.GROUP_PROJECT.GET_ALL_MESSAGES, withValidatedArgs(
    [stringArg(), stringArg({ optional: true }), numberArg({ optional: true })],
    async (_event, id, since, limit) => {
      return groupProjectHost.readAll(id as string, since as string | undefined, limit as number | undefined);
    },
  ));

  ipcMain.handle(IPC.GROUP_PROJECT.POST_BULLETIN_MESSAGE, withValidatedArgs(
    [stringArg(), stringArg(), stringArg()],
    async (_event, projectId, topic, body) => {
      const message = await groupProjectHost.post(projectId as string, 'user', topic as string, body as string);
      if (!message.pending) annexEventBus.emitBulletinMessage(projectId as string, message);
      return message;
    },
  ));

  ipcMain.handle(IPC.GROUP_PROJECT.DELETE_MESSAGE, withValidatedArgs(
    [stringArg(), stringArg(), stringArg()],
    async (_event, projectId, topic, messageId) => {
      return groupProjectHost.deleteMessage(projectId as string, topic as string, messageId as string, { author: { label: 'user' } });
    },
  ));

  ipcMain.handle(IPC.GROUP_PROJECT.DELETE_TOPIC, withValidatedArgs(
    [stringArg(), stringArg()],
    async (_event, projectId, topic) => {
      return groupProjectHost.deleteTopic(projectId as string, topic as string, { author: { label: 'user' } });
    },
  ));

  ipcMain.handle(IPC.GROUP_PROJECT.SET_TOPIC_PROTECTION, withValidatedArgs(
    [stringArg(), stringArg(), booleanArg()],
    async (_event, projectId, topic, isProtected) => {
      await groupProjectHost.setTopicProtected(projectId as string, topic as string, isProtected as boolean, { author: { label: 'user' } });
      return true;
    },
  ));

  ipcMain.handle(IPC.GROUP_PROJECT.GET_RETENTION_CONFIG, withValidatedArgs(
    [stringArg()],
    async (_event, projectId) => {
      const project = await groupProjectRegistry.get(projectId as string);
      return {
        maxPerTopic: (project?.metadata?.maxPerTopic as number) ?? 500,
        maxTotal: (project?.metadata?.maxTotal as number) ?? 2500,
      };
    },
  ));

  ipcMain.handle(IPC.GROUP_PROJECT.SAVE_RETENTION_CONFIG, withValidatedArgs(
    [stringArg(), numberArg({ integer: true, min: 1 }), numberArg({ integer: true, min: 1 })],
    async (_event, projectId, maxPerTopic, maxTotal) => {
      const trimmed = await groupProjectHost.setRetention(projectId as string, maxPerTopic as number, maxTotal as number);
      broadcastChanged();
      return { saved: true, trimmed };
    },
  ));

  ipcMain.handle(IPC.GROUP_PROJECT.CLEAR_ALL_MESSAGES, withValidatedArgs(
    [stringArg()],
    async (_event, projectId) => {
      const removed = await groupProjectHost.clearAll(projectId as string);
      appLog('core:group-project', 'info', 'Cleared all messages', { meta: { projectId, removed } });
      return { removed };
    },
  ));

  ipcMain.handle(IPC.GROUP_PROJECT.ESTIMATE_TRIM, withValidatedArgs(
    [stringArg(), numberArg({ integer: true, min: 1 }), numberArg({ integer: true, min: 1 })],
    async (_event, projectId, maxPerTopic, maxTotal) => {
      const wouldRemove = await groupProjectHost.estimateTrim(projectId as string, maxPerTopic as number, maxTotal as number);
      return { wouldRemove };
    },
  ));

  ipcMain.handle(IPC.GROUP_PROJECT.REMOTE_BOARD_RETENTION, async (event, host: unknown, action: unknown, raw: unknown) => {
    const window = boardWindow(event);
    stringArg({ minLength: 1, maxLength: 256 })(host, 'host');
    const fingerprint = host as string;
    let result: unknown;
    if (action === 'read' && isGroupBoardTarget(raw)) result = await annexClient.requestGroupBoard(fingerprint, raw, window);
    else if (action === 'review') {
      const { readProof, ...change } = boardRecord(raw, ['target', 'revision', 'action', 'maxPerTopic', 'maxTotal', 'readProof']);
      if (!isGroupBoardChange(change) || typeof readProof !== 'string' || !/^[a-f0-9]{64}$/.test(readProof)) throw new Error('group_board_invalid');
      result = await annexClient.reviewGroupBoard(fingerprint, { ...change, readProof }, window);
    } else {
      const input = boardRecord(raw, ['target', 'operation', 'admission']);
      if (!isGroupBoardTarget(input.target)) throw new Error('group_board_invalid');
      if (action === 'submit' && isHostOperationCommit({ operation: input.operation, admission: input.admission })) {
        const receipt = await annexClient.submitGroupBoard(fingerprint, input.target, { operation: input.operation as string, admission: input.admission as string }, window);
        appLog('core:group-project', 'info', 'Board change submitted to another computer', { meta: { state: receipt.state, applied: receipt.applied, error: receipt.error } });
        result = receipt;
      } else if (action === 'status' && input.admission === undefined && isOperationId(input.operation)) {
        result = await annexClient.requestGroupBoardOutcome(fingerprint, input.target, input.operation, window);
      } else throw new Error('group_board_invalid');
    }
    window.current(); return result;
  });

  // #3999: read-only. Only a human main window, over the original transport; the host changes nothing.
  ipcMain.handle(IPC.GROUP_PROJECT.REMOTE_SCOPE_PREVIEW, async (event, host: unknown, groupProjectId: unknown, scope: unknown) => {
    // The shared window witness refuses with the board's code; a scope preview says its own.
    const human = <T>(step: () => T): T => {
      try { return step(); }
      catch (error) {
        if (error instanceof Error && error.message === 'group_board_human_window_required') throw new Error('group_scope_human_window_required');
        throw error;
      }
    };
    const window = human(() => boardWindow(event));
    stringArg({ minLength: 1, maxLength: 256 })(host, 'host');
    const target = { groupProjectId };
    if (!isGroupScopeTarget(target) || !isGroupScopeValue(scope)) throw new Error('group_scope_invalid');
    const result = await annexClient.requestGroupScopePreview(host as string, target, scope, window).catch((error: unknown) => human(() => { throw error; }));
    human(() => window.current()); return result;
  });

  ipcMain.handle(IPC.GROUP_PROJECT.REMOTE_SCOPE_APPLY, async (event, host: unknown, action: unknown, raw: unknown) => {
    const window = boardWindow(event);
    stringArg({ minLength: 1, maxLength: 256 })(host, 'host');
    const fingerprint = host as string;
    let result: unknown;
    if (action === 'read') {
      const input = boardRecord(raw, ['target', 'scope']);
      if (!isGroupScopeTarget(input.target) || !isGroupScopeValue(input.scope)) throw new Error('group_scope_apply_invalid');
      result = await annexClient.requestGroupScopeApply(fingerprint, input.target, input.scope, window);
    } else if (action === 'review') {
      const { readProof, ...change } = boardRecord(raw, ['target', 'revision', 'scope', 'readProof']);
      if (!isGroupScopeApplyChange(change) || typeof readProof !== 'string' || !/^[a-f0-9]{64}$/.test(readProof)) throw new Error('group_scope_apply_invalid');
      result = await annexClient.reviewGroupScopeApply(fingerprint, { ...change, readProof }, window);
    } else {
      const input = boardRecord(raw, ['target', 'operation', 'admission']);
      if (!isGroupScopeTarget(input.target)) throw new Error('group_scope_apply_invalid');
      if (action === 'submit' && isHostOperationCommit({ operation: input.operation, admission: input.admission })) {
        result = await annexClient.submitGroupScopeApply(fingerprint, input.target, { operation: input.operation as string, admission: input.admission as string }, window);
      } else if (action === 'status' && input.admission === undefined && isOperationId(input.operation)) {
        result = await annexClient.requestGroupScopeApplyOutcome(fingerprint, input.target, input.operation, window);
      } else throw new Error('group_scope_apply_invalid');
    }
    window.current(); return result;
  });

  ipcMain.handle(IPC.GROUP_PROJECT.REMOTE_DELETE, async (event, host: unknown, action: unknown, raw: unknown) => {
    const window = boardWindow(event);
    stringArg({ minLength: 1, maxLength: 256 })(host, 'host');
    const fingerprint = host as string;
    let result: unknown;
    if (action === 'read') {
      const input = boardRecord(raw, ['target']);
      if (!isGroupScopeTarget(input.target)) throw new Error('group_delete_invalid');
      result = await annexClient.requestGroupDelete(fingerprint, input.target, window);
    } else if (action === 'review') {
      const { readProof, ...change } = boardRecord(raw, ['target', 'revision', 'readProof']);
      if (!isGroupDeleteChange(change) || typeof readProof !== 'string' || !/^[a-f0-9]{64}$/.test(readProof)) throw new Error('group_delete_invalid');
      result = await annexClient.reviewGroupDelete(fingerprint, { ...change, readProof }, window);
    } else {
      const input = boardRecord(raw, ['target', 'operation', 'admission']);
      if (!isGroupScopeTarget(input.target)) throw new Error('group_delete_invalid');
      if (action === 'submit' && isHostOperationCommit({ operation: input.operation, admission: input.admission })) {
        result = await annexClient.submitGroupDelete(fingerprint, input.target, { operation: input.operation as string, admission: input.admission as string }, window);
      } else if (action === 'status' && input.admission === undefined && isOperationId(input.operation)) {
        result = await annexClient.requestGroupDeleteOutcome(fingerprint, input.target, input.operation, window);
      } else throw new Error('group_delete_invalid');
    }
    window.current(); return result;
  });

  ipcMain.handle(IPC.GROUP_PROJECT.GET_MESSAGE, withValidatedArgs(
    [stringArg(), stringArg()],
    async (_event, projectId, messageId) => {
      return groupProjectHost.getMessage(projectId as string, messageId as string);
    },
  ));

  ipcMain.handle(IPC.GROUP_PROJECT.INJECT_MESSAGE, withValidatedArgs(
    [stringArg(), stringArg()],
    async (_event, agentId, message) => {
      const reg = agentRegistry.get(agentId as string);
      if (!reg) throw new Error(`Agent ${agentId} is not registered`);

      const runtime = getAgentRuntime(agentId as string);
      if (!runtime) throw new Error(`Agent runtime "${reg.runtime}" does not support input`);
      if (runtime.kind === 'pty') {
        const timing: PasteSubmitTiming = getProvider(reg.orchestrator)?.getPasteSubmitTiming()
          ?? { initialDelayMs: 350, retryDelayMs: 300, finalCheckDelayMs: 250, chunkSize: 512, chunkDelayMs: 30 };
        await injectPtyText(agentId as string, message as string, timing);
      } else {
        await runtime.sendMessage(message as string, { source: 'group_project' });
      }

      return true;
    },
  ));


}
