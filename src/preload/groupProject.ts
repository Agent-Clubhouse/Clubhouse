
import { finishHumanGroupRoleChange, type HumanGroupRolesView, type HumanGroupRoleChange } from '../shared/human-group-roles';
import type { LocalGroupDeleteView, LocalGroupDeleteChange, GroupDeleteAdmission, GroupDeleteReceipt } from '../shared/remote-group-delete';
import type { GroupScopeApplyAdmission, GroupScopeApplyReceipt, LocalGroupScopeApplyView, LocalGroupScopeApplyChange } from '../shared/remote-group-scope-apply';
import type { GroupScopeTarget } from '../shared/remote-group-scope';
import { ipcRenderer } from 'electron';
import { IPC } from '../shared/ipc-channels';
import { request } from './request';
import { subscription } from './subscription';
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
  list: request<[], unknown[]>(IPC.GROUP_PROJECT.LIST, 0),
  create: request<[name: string, options?: GroupProjectCreateOptions], unknown>(IPC.GROUP_PROJECT.CREATE, 2),
  createHosts: request<[], GroupProjectCreateHost[]>(IPC.GROUP_PROJECT.CREATE_HOSTS, 0),
  createOnHost: request<[host: string, name: string, options?: GroupProjectCreateOptions, retryOf?: string], RemoteCreateOutcome>(
    IPC.GROUP_PROJECT.CREATE_ON_HOST, 4),
  get: request<[id: string], unknown>(IPC.GROUP_PROJECT.GET, 1),
  update: request<
    [id: string, fields: { name?: string; description?: string; instructions?: string; metadata?: Record<string, unknown>; defaultToolsOn?: string[] }],
    unknown
  >(IPC.GROUP_PROJECT.UPDATE, 2),
  previewDelete: request<[id: string], GroupProjectDeleteImpact>(IPC.GROUP_PROJECT.PREVIEW_DELETE, 1),
  delete: request<[id: string, token: string], boolean>(IPC.GROUP_PROJECT.DELETE, 2),
  dismissRefusals: request<[id: string], boolean>(IPC.GROUP_PROJECT.DISMISS_REFUSALS, 1),
  /** Human main-window only: archive status; never send or retry a change. */
  dismissUnknown: request<[id: string, operationId: string], boolean>(IPC.GROUP_PROJECT.DISMISS_UNKNOWN, 2),
  /** #3550: this group project's pending changes and bounded outcome history. */
  getOperations: request<[id: string], GroupProjectOperations>(IPC.GROUP_PROJECT.GET_OPERATIONS, 1),
  onOperationsChanged: subscription<[id: string]>(IPC.GROUP_PROJECT.OPERATIONS_CHANGED),
  scopeOptions: request<[], GroupProjectScopeOptions>(IPC.GROUP_PROJECT.SCOPE_OPTIONS, 0),
  previewScope: request<
    [id: string, scope: GroupProjectScope],
    { scope: GroupProjectScope; leaving: GroupProjectMemberView[]; returning: GroupProjectMemberView[] }
  >(IPC.GROUP_PROJECT.PREVIEW_SCOPE, 2),
  setScope: request<
    [id: string, scope: GroupProjectScope, options?: { confirmLeaving?: string[] }],
    { project: GroupProject; left: GroupProjectMemberView[] }
  >(IPC.GROUP_PROJECT.SET_SCOPE, 3),
  // `since` is either one ISO timestamp for all topics, or a per-topic
  // `topic -> ISO timestamp` map (used for per-channel unread counts).
  getBulletinDigest: request<[id: string, since?: string | Record<string, string>], unknown[]>(IPC.GROUP_PROJECT.GET_BULLETIN_DIGEST, 2),
  getTopicMessages: request<[id: string, topic: string, since?: string, limit?: number], unknown[]>(IPC.GROUP_PROJECT.GET_TOPIC_MESSAGES, 4),
  getAllMessages: request<[id: string, since?: string, limit?: number], unknown[]>(IPC.GROUP_PROJECT.GET_ALL_MESSAGES, 3),
  postBulletinMessage: request<[projectId: string, topic: string, body: string], unknown>(IPC.GROUP_PROJECT.POST_BULLETIN_MESSAGE, 3),
  deleteMessage: request<[projectId: string, topic: string, messageId: string], boolean>(IPC.GROUP_PROJECT.DELETE_MESSAGE, 3),
  deleteTopic: request<[projectId: string, topic: string], boolean>(IPC.GROUP_PROJECT.DELETE_TOPIC, 2),
  setTopicProtection: request<[projectId: string, topic: string, isProtected: boolean], boolean>(IPC.GROUP_PROJECT.SET_TOPIC_PROTECTION, 3),
  getRetentionConfig: request<[projectId: string], { maxPerTopic: number; maxTotal: number }>(IPC.GROUP_PROJECT.GET_RETENTION_CONFIG, 1),
  saveRetentionConfig: request<[projectId: string, maxPerTopic: number, maxTotal: number], { saved: boolean; trimmed: number }>(
    IPC.GROUP_PROJECT.SAVE_RETENTION_CONFIG, 3),
  clearAllMessages: request<[projectId: string], { removed: number }>(IPC.GROUP_PROJECT.CLEAR_ALL_MESSAGES, 1),
  estimateTrim: request<[projectId: string, maxPerTopic: number, maxTotal: number], { wouldRemove: number }>(IPC.GROUP_PROJECT.ESTIMATE_TRIM, 3),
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
  remoteScopePreview: request<[host: string, groupProjectId: string, scope: GroupProjectScope], GroupScopePreview>(
    IPC.GROUP_PROJECT.REMOTE_SCOPE_PREVIEW, 3),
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
  listMembers: request<[projectId: string], GroupProjectMembershipView>(IPC.GROUP_PROJECT.LIST_MEMBERS, 1),
  addMember: request<[projectId: string, agentId: string], GroupProjectMembershipView>(IPC.GROUP_PROJECT.ADD_MEMBER, 2),
  excludeMember: request<[projectId: string, agentId: string], GroupProjectMembershipView>(IPC.GROUP_PROJECT.EXCLUDE_MEMBER, 2),
  answerAutoJoinOffer: request<[projectId: string, accept: boolean], GroupProjectMembershipView>(IPC.GROUP_PROJECT.ANSWER_AUTO_JOIN_OFFER, 2),
  getRoles: request<[projectId: string], HumanGroupRolesView>(IPC.GROUP_PROJECT.GET_ROLES, 1),
  setRole: (projectId: string, agentId: string, role: 'lead' | 'admin', mode: 'allow' | 'ask' | 'off', revision: string): Promise<HumanGroupRolesView> => {
    const change: HumanGroupRoleChange = { version: 1, operation: crypto.randomUUID(), groupProjectId: projectId, agentId, role, mode, revision };
    return finishHumanGroupRoleChange(change, () => ipcRenderer.invoke(IPC.GROUP_PROJECT.SET_ROLE, change),
      () => ipcRenderer.invoke(IPC.GROUP_PROJECT.GET_ROLE_OUTCOME, projectId, change.operation),
      () => ipcRenderer.invoke(IPC.GROUP_PROJECT.GET_ROLES, projectId));
  },
  setOwnGrant: request<[projectId: string, grant: 'deliver' | 'wake' | 'actions', mode: 'allow' | 'off'], GroupProjectRolesView>(
    IPC.GROUP_PROJECT.SET_OWN_GRANT, 3),
  setAutomaticMembership: request<[projectId: string, options: GroupProjectMembershipOptions], GroupProjectMembershipView>(
    IPC.GROUP_PROJECT.SET_AUTOMATIC_MEMBERSHIP, 2),
  confirmUnlinkedMembers: (projectId: string, confirmLeaving: string[]): Promise<GroupProjectMembershipView> =>
    ipcRenderer.invoke(IPC.GROUP_PROJECT.CONFIRM_UNLINKED_MEMBERS, projectId, { confirmLeaving }),
  previewAutoJoin: request<[scope: GroupProjectScope, options?: GroupProjectMembershipOptions], AutoJoinPreview>(
    IPC.GROUP_PROJECT.PREVIEW_AUTO_JOIN, 2),
  /** #3548: the host's roster, or why only this computer's members can be shown. */
  getRoster: request<[projectId: string], GroupProjectRosterView>(IPC.GROUP_PROJECT.GET_ROSTER, 1),
  getCoverage: request<[projectId?: string], GroupProjectCoverage[]>(IPC.GROUP_PROJECT.GET_COVERAGE, 1),
  onMembershipChanged: subscription<[projectId: string]>(IPC.GROUP_PROJECT.MEMBERSHIP_CHANGED),
  /** #5470: boards here changed; read them again. Null names any of them. */
  onBulletinChanged: subscription<[ids: ChangedGroupIds]>(IPC.GROUP_PROJECT.BULLETIN_CHANGED),
  /** #5470: rosters changed, here or on their host; read them again. Null names any of them. */
  onRosterChanged: subscription<[ids: ChangedGroupIds]>(IPC.GROUP_PROJECT.ROSTER_CHANGED),
  onChanged: subscription<[projects: unknown[]]>(IPC.GROUP_PROJECT.CHANGED),
  onDeleted: subscription<[id: string]>(IPC.GROUP_PROJECT.DELETED),
  },
};
