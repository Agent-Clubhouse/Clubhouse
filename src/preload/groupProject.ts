
import { finishHumanGroupRoleChange, type HumanGroupRolesView, type HumanGroupRoleChange } from '../shared/human-group-roles';
import type { LocalGroupDeleteView, LocalGroupDeleteChange, GroupDeleteAdmission, GroupDeleteReceipt } from '../shared/remote-group-delete';
import type { GroupScopeApplyAdmission, GroupScopeApplyReceipt, LocalGroupScopeApplyView, LocalGroupScopeApplyChange } from '../shared/remote-group-scope-apply';
import type { GroupScopeTarget } from '../shared/remote-group-scope';
import { ipcRenderer } from 'electron';
import { IPC } from '../shared/ipc-channels';
import type {
  AutoJoinPreview, GroupProject, GroupProjectOperations, GroupProjectCoverage, GroupProjectCreateHost, GroupProjectCreateOptions, RemoteCreateOutcome, GroupProjectDeleteImpact, GroupProjectMemberView, GroupProjectMembershipView,
  GroupProjectRolesView, GroupProjectMembershipOptions, GroupProjectScope, GroupProjectScopeOptions,
} from '../shared/group-project-types';
import type { GroupProjectRosterView } from '../shared/group-project-roster';
import type { GroupBoardAdmission, GroupBoardReceipt, GroupBoardTarget, LocalGroupBoardChange, LocalGroupBoardView } from '../shared/remote-group-board';
import type { GroupScopePreview } from '../shared/remote-group-scope';
import type { ChangedGroupIds } from '../shared/group-change-events';

export const groupProject = {
  groupProject: {
  list: (): Promise<unknown[]> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.LIST),
  create: (name: string, options?: GroupProjectCreateOptions): Promise<unknown> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.CREATE, name, options),
  createHosts: (): Promise<GroupProjectCreateHost[]> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.CREATE_HOSTS),
  createOnHost: (host: string, name: string, options?: GroupProjectCreateOptions, retryOf?: string): Promise<RemoteCreateOutcome> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.CREATE_ON_HOST, host, name, options, retryOf),
  get: (id: string): Promise<unknown> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.GET, id),
  update: (id: string, fields: { name?: string; description?: string; instructions?: string; metadata?: Record<string, unknown>; defaultToolsOn?: string[] }): Promise<unknown> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.UPDATE, id, fields),
  previewDelete: (id: string): Promise<GroupProjectDeleteImpact> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.PREVIEW_DELETE, id),
  delete: (id: string, token: string): Promise<boolean> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.DELETE, id, token),
  dismissRefusals: (id: string): Promise<boolean> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.DISMISS_REFUSALS, id),
  /** Human main-window only: archive status; never send or retry a change. */
  dismissUnknown: (id: string, operationId: string): Promise<boolean> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.DISMISS_UNKNOWN, id, operationId),
  /** #3550: this group project's pending changes and bounded outcome history. */
  getOperations: (id: string): Promise<GroupProjectOperations> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.GET_OPERATIONS, id),
  onOperationsChanged: (callback: (id: string) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, id: string) => callback(id);
    ipcRenderer.on(IPC.GROUP_PROJECT.OPERATIONS_CHANGED, listener);
    return () => { ipcRenderer.removeListener(IPC.GROUP_PROJECT.OPERATIONS_CHANGED, listener); };
  },
  scopeOptions: (): Promise<GroupProjectScopeOptions> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.SCOPE_OPTIONS),
  previewScope: (id: string, scope: GroupProjectScope): Promise<{ scope: GroupProjectScope; leaving: GroupProjectMemberView[]; returning: GroupProjectMemberView[] }> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.PREVIEW_SCOPE, id, scope),
  setScope: (id: string, scope: GroupProjectScope, options?: { confirmLeaving?: string[] }): Promise<{ project: GroupProject; left: GroupProjectMemberView[] }> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.SET_SCOPE, id, scope, options),
  // `since` is either one ISO timestamp for all topics, or a per-topic
  // `topic -> ISO timestamp` map (used for per-channel unread counts).
  getBulletinDigest: (id: string, since?: string | Record<string, string>): Promise<unknown[]> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.GET_BULLETIN_DIGEST, id, since),
  getTopicMessages: (id: string, topic: string, since?: string, limit?: number): Promise<unknown[]> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.GET_TOPIC_MESSAGES, id, topic, since, limit),
  getAllMessages: (id: string, since?: string, limit?: number): Promise<unknown[]> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.GET_ALL_MESSAGES, id, since, limit),
  postBulletinMessage: (projectId: string, topic: string, body: string): Promise<unknown> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.POST_BULLETIN_MESSAGE, projectId, topic, body),
  deleteMessage: (projectId: string, topic: string, messageId: string): Promise<boolean> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.DELETE_MESSAGE, projectId, topic, messageId),
  deleteTopic: (projectId: string, topic: string): Promise<boolean> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.DELETE_TOPIC, projectId, topic),
  setTopicProtection: (projectId: string, topic: string, isProtected: boolean): Promise<boolean> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.SET_TOPIC_PROTECTION, projectId, topic, isProtected),
  getRetentionConfig: (projectId: string): Promise<{ maxPerTopic: number; maxTotal: number }> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.GET_RETENTION_CONFIG, projectId),
  saveRetentionConfig: (projectId: string, maxPerTopic: number, maxTotal: number): Promise<{ saved: boolean; trimmed: number }> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.SAVE_RETENTION_CONFIG, projectId, maxPerTopic, maxTotal),
  clearAllMessages: (projectId: string): Promise<{ removed: number }> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.CLEAR_ALL_MESSAGES, projectId),
  estimateTrim: (projectId: string, maxPerTopic: number, maxTotal: number): Promise<{ wouldRemove: number }> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.ESTIMATE_TRIM, projectId, maxPerTopic, maxTotal),
  /** #3999: a board on the paired computer `host`. Review returns the host's exact preview; submit applies it once; outcome is GET-only. */
  remoteBoardRetentionRead: (host: string, target: GroupBoardTarget): Promise<LocalGroupBoardView> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.REMOTE_BOARD_RETENTION, host, 'read', target),
  remoteBoardRetentionReview: (host: string, change: LocalGroupBoardChange): Promise<GroupBoardAdmission> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.REMOTE_BOARD_RETENTION, host, 'review', change),
  remoteBoardRetentionSubmit: (host: string, target: GroupBoardTarget, admission: { operation: string; admission: string }): Promise<GroupBoardReceipt> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.REMOTE_BOARD_RETENTION, host, 'submit', { target, operation: admission.operation, admission: admission.admission }),
  remoteBoardRetentionOutcome: (host: string, target: GroupBoardTarget, operation: string): Promise<GroupBoardReceipt> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.REMOTE_BOARD_RETENTION, host, 'status', { target, operation }),
  /** #3999: read-only preview of a scope change of a group project on the paired computer `host`. Nothing changes there. */
  remoteScopePreview: (host: string, groupProjectId: string, scope: GroupProjectScope): Promise<GroupScopePreview> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.REMOTE_SCOPE_PREVIEW, host, groupProjectId, scope),
  remoteScopeApplyRead: (host: string, target: GroupScopeTarget, scope: GroupProjectScope): Promise<LocalGroupScopeApplyView> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.REMOTE_SCOPE_APPLY, host, 'read', { target, scope }),
  remoteScopeApplyReview: (host: string, change: LocalGroupScopeApplyChange): Promise<GroupScopeApplyAdmission> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.REMOTE_SCOPE_APPLY, host, 'review', change),
  remoteScopeApplySubmit: (host: string, target: GroupScopeTarget, admission: GroupScopeApplyAdmission): Promise<GroupScopeApplyReceipt> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.REMOTE_SCOPE_APPLY, host, 'submit', { target, operation: admission.operation, admission: admission.admission }),
  remoteScopeApplyOutcome: (host: string, target: GroupScopeTarget, operation: string): Promise<GroupScopeApplyReceipt> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.REMOTE_SCOPE_APPLY, host, 'status', { target, operation }),
  remoteDeleteRead: (host: string, target: GroupScopeTarget): Promise<LocalGroupDeleteView> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.REMOTE_DELETE, host, 'read', { target }),
  remoteDeleteReview: (host: string, change: LocalGroupDeleteChange): Promise<GroupDeleteAdmission> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.REMOTE_DELETE, host, 'review', change),
  remoteDeleteSubmit: (host: string, target: GroupScopeTarget, admission: GroupDeleteAdmission): Promise<GroupDeleteReceipt> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.REMOTE_DELETE, host, 'submit', { target, operation: admission.operation, admission: admission.admission }),
  remoteDeleteOutcome: (host: string, target: GroupScopeTarget, operation: string): Promise<GroupDeleteReceipt> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.REMOTE_DELETE, host, 'status', { target, operation }),
  injectMessage: (agentId: string, message: string): Promise<boolean> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.INJECT_MESSAGE, agentId, message),
  listMembers: (projectId: string): Promise<GroupProjectMembershipView> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.LIST_MEMBERS, projectId),
  addMember: (projectId: string, agentId: string): Promise<GroupProjectMembershipView> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.ADD_MEMBER, projectId, agentId),
  excludeMember: (projectId: string, agentId: string): Promise<GroupProjectMembershipView> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.EXCLUDE_MEMBER, projectId, agentId),
  answerAutoJoinOffer: (projectId: string, accept: boolean): Promise<GroupProjectMembershipView> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.ANSWER_AUTO_JOIN_OFFER, projectId, accept),
  getRoles: (projectId: string): Promise<HumanGroupRolesView> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.GET_ROLES, projectId),
  setRole: (projectId: string, agentId: string, role: 'lead' | 'admin', mode: 'allow' | 'ask' | 'off', revision: string): Promise<HumanGroupRolesView> => {
    const change: HumanGroupRoleChange = { version: 1, operation: crypto.randomUUID(), groupProjectId: projectId, agentId, role, mode, revision };
    return finishHumanGroupRoleChange(change, () => ipcRenderer.invoke(IPC.GROUP_PROJECT.SET_ROLE, change),
      () => ipcRenderer.invoke(IPC.GROUP_PROJECT.GET_ROLE_OUTCOME, projectId, change.operation),
      () => ipcRenderer.invoke(IPC.GROUP_PROJECT.GET_ROLES, projectId));
  },
  setOwnGrant: (projectId: string, grant: 'deliver' | 'wake' | 'actions', mode: 'allow' | 'off'): Promise<GroupProjectRolesView> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.SET_OWN_GRANT, projectId, grant, mode),
  setAutomaticMembership: (projectId: string, options: GroupProjectMembershipOptions): Promise<GroupProjectMembershipView> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.SET_AUTOMATIC_MEMBERSHIP, projectId, options),
  confirmUnlinkedMembers: (projectId: string, confirmLeaving: string[]): Promise<GroupProjectMembershipView> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.CONFIRM_UNLINKED_MEMBERS, projectId, { confirmLeaving }),
  previewAutoJoin: (scope: GroupProjectScope, options?: GroupProjectMembershipOptions): Promise<AutoJoinPreview> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.PREVIEW_AUTO_JOIN, scope, options),
  /** #3548: the host's roster, or why only this computer's members can be shown. */
  getRoster: (projectId: string): Promise<GroupProjectRosterView> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.GET_ROSTER, projectId),
  getCoverage: (projectId?: string): Promise<GroupProjectCoverage[]> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.GET_COVERAGE, projectId),
  onMembershipChanged: (callback: (projectId: string) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, projectId: string) => callback(projectId);
    ipcRenderer.on(IPC.GROUP_PROJECT.MEMBERSHIP_CHANGED, listener);
    return () => { ipcRenderer.removeListener(IPC.GROUP_PROJECT.MEMBERSHIP_CHANGED, listener); };
  },
  /** #5470: boards here changed; read them again. Null names any of them. */
  onBulletinChanged: (callback: (ids: ChangedGroupIds) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, ids: ChangedGroupIds) => callback(ids);
    ipcRenderer.on(IPC.GROUP_PROJECT.BULLETIN_CHANGED, listener);
    return () => { ipcRenderer.removeListener(IPC.GROUP_PROJECT.BULLETIN_CHANGED, listener); };
  },
  /** #5470: rosters changed, here or on their host; read them again. Null names any of them. */
  onRosterChanged: (callback: (ids: ChangedGroupIds) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, ids: ChangedGroupIds) => callback(ids);
    ipcRenderer.on(IPC.GROUP_PROJECT.ROSTER_CHANGED, listener);
    return () => { ipcRenderer.removeListener(IPC.GROUP_PROJECT.ROSTER_CHANGED, listener); };
  },
  onChanged: (callback: (projects: unknown[]) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, projects: unknown[]) => callback(projects);
    ipcRenderer.on(IPC.GROUP_PROJECT.CHANGED, listener);
    return () => { ipcRenderer.removeListener(IPC.GROUP_PROJECT.CHANGED, listener); };
  },
  onDeleted: (callback: (id: string) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, id: string) => callback(id);
    ipcRenderer.on(IPC.GROUP_PROJECT.DELETED, listener);
    return () => { ipcRenderer.removeListener(IPC.GROUP_PROJECT.DELETED, listener); };
  },
  },
};
