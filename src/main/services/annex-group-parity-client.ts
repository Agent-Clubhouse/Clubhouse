/** Another computer's group projects (#4677). */
import type { GroupProjectCreateOptions, GroupProjectMembershipOptions, GroupProjectScope } from '../../shared/group-project-types';
import * as groups from '../../shared/remote-group-parity';
import { answer, hostCalls, matching, need, needPage, type HostSend } from './annex-host-call';

const needGroup = (groupProjectId: string) => need(groups.isValidGroupParityId(groupProjectId), 'groupProjectId');
function needMember(groupProjectId: string, agentId: string): void {
  needGroup(groupProjectId);
  need(groups.isValidGroupMemberAddress(agentId), 'agentId');
}
const needRetention = (...limits: number[]) => need(limits.every(limit => Number.isSafeInteger(limit) && limit >= 1), 'retention limits');
const membersAfter = (change: string) => answer(`group-project ${change}`, matching(groups.isRemoteGroupMembersResponse));

export function groupParityCalls(send: HostSend) {
  const host = hostCalls(send);
  /** A read about one group project. */
  const ofGroup = <T>(path: (groupProjectId: string) => string) => async (machine: string, groupProjectId: string): Promise<T> => {
    needGroup(groupProjectId);
    return host.get(machine, path(groupProjectId));
  };
  return {
    async requestGroupParityList(machine: string, options?: { offset?: number; limit?: number }): Promise<groups.RemoteGroupListResponse> {
      needPage(options, groups.GROUP_PARITY_MAX_LIST_LIMIT);
      return host.get(machine, groups.groupParityListPath(options));
    },
    async requestGroupParityScopeOptions(machine: string): Promise<groups.RemoteGroupScopeOptionsResponse> {
      return host.get(machine, groups.GROUP_PARITY_SCOPE_OPTIONS_PATH);
    },
    async requestGroupParityCoverage(machine: string, options?: { groupProjectId?: string; offset?: number; limit?: number }): Promise<groups.RemoteGroupCoverageResponse> {
      if (options?.groupProjectId !== undefined) needGroup(options.groupProjectId);
      needPage(options, groups.GROUP_PARITY_MAX_LIST_LIMIT);
      return host.get(machine, groups.groupParityCoveragePath(options));
    },
    requestGroupParityHostView: ofGroup<groups.RemoteGroupHostViewResponse>(groups.groupParityHostViewPath),
    requestGroupParityOperations: ofGroup<groups.RemoteGroupOperationsResponse>(groups.groupParityOperationsPath),
    requestGroupParityRetentionConfig: ofGroup<groups.RemoteGroupRetentionConfigResponse>(groups.groupParityRetentionPath),
    requestGroupParityMembers: ofGroup<groups.RemoteGroupMembersResponse>(groups.groupParityMembersPath),
    requestGroupParityRoster: ofGroup<groups.RemoteGroupRosterResponse>(groups.groupParityRosterPath),
    async requestGroupParityEstimateTrim(machine: string, groupProjectId: string, maxPerTopic: number, maxTotal: number): Promise<groups.RemoteGroupEstimateTrimResponse> {
      needGroup(groupProjectId);
      needRetention(maxPerTopic, maxTotal);
      return host.get(machine, groups.groupParityEstimateTrimPath(groupProjectId, maxPerTopic, maxTotal));
    },
    async requestGroupParityPreviewAutoJoin(machine: string, scope: GroupProjectScope, options?: GroupProjectMembershipOptions): Promise<groups.RemoteGroupPreviewAutoJoinResponse> {
      need(groups.isValidGroupScopeInput(scope), 'scope');
      need(options === undefined || groups.isValidGroupMembershipOptionsInput(options), 'options');
      return host.post(machine, groups.GROUP_PARITY_PREVIEW_AUTO_JOIN_PATH, { scope, ...(options !== undefined && { options }) });
    },

    async requestGroupParityDismissRefusals(machine: string, groupProjectId: string): Promise<groups.RemoteGroupDismissRefusalsResponse> {
      needGroup(groupProjectId);
      return host.post(machine, groups.groupParityDismissRefusalsPath(groupProjectId), {});
    },
    async requestGroupParitySaveRetentionConfig(machine: string, groupProjectId: string, maxPerTopic: number, maxTotal: number): Promise<groups.RemoteGroupSaveRetentionResponse> {
      needGroup(groupProjectId);
      needRetention(maxPerTopic, maxTotal);
      return host.post(machine, groups.groupParityRetentionPath(groupProjectId), { maxPerTopic, maxTotal });
    },
    async requestGroupParityInjectMessage(machine: string, agentId: string, message: string): Promise<groups.RemoteGroupInjectMessageResponse> {
      need(groups.isValidGroupParityId(agentId), 'agentId');
      need(typeof message === 'string' && message.length > 0 && Buffer.byteLength(message, 'utf8') <= groups.GROUP_PARITY_MAX_MESSAGE_BYTES, 'message');
      return host.post(machine, groups.GROUP_PARITY_INJECT_MESSAGE_PATH, { agentId, message });
    },
    async requestGroupParityAnswerAutoJoinOffer(machine: string, groupProjectId: string, accept: boolean): Promise<groups.RemoteGroupAnswerAutoJoinOfferResponse> {
      needGroup(groupProjectId);
      need(typeof accept === 'boolean', 'accept');
      return host.post(machine, groups.groupParityAutoJoinOfferPath(groupProjectId), { accept });
    },
    async requestGroupParitySetOwnGrant(machine: string, groupProjectId: string, grant: groups.GroupParityOwnGrant, mode: groups.GroupParityOwnGrantMode): Promise<groups.RemoteGroupSetOwnGrantResponse> {
      needGroup(groupProjectId);
      need(groups.isGroupParityOwnGrant(grant), 'grant');
      need(groups.isGroupParityOwnGrantMode(mode), 'mode');
      return host.post(machine, groups.groupParityOwnGrantsPath(groupProjectId), { grant, mode });
    },

    async requestGroupParityAddMember(machine: string, groupProjectId: string, agentId: string): Promise<groups.RemoteGroupMembersResponse> {
      needMember(groupProjectId, agentId);
      return host.post(machine, groups.groupParityAddMemberPath(groupProjectId), { agentId }, membersAfter('add-member'));
    },
    async requestGroupParityExcludeMember(machine: string, groupProjectId: string, agentId: string): Promise<groups.RemoteGroupMembersResponse> {
      needMember(groupProjectId, agentId);
      return host.post(machine, groups.groupParityExcludeMemberPath(groupProjectId), { agentId }, membersAfter('exclude-member'));
    },
    async requestGroupParityConfirmUnlinkedMembers(machine: string, groupProjectId: string, confirmLeaving: string[]): Promise<groups.RemoteGroupMembersResponse> {
      needGroup(groupProjectId);
      need(groups.isValidGroupConfirmLeavingInput(confirmLeaving), 'confirmLeaving');
      return host.post(machine, groups.groupParityConfirmUnlinkedMembersPath(groupProjectId), { confirmLeaving }, membersAfter('confirm-unlinked-members'));
    },
    async requestGroupParitySetAutomaticMembership(machine: string, groupProjectId: string, options: { autoJoin: boolean; includeLinkedComputers: boolean }): Promise<groups.RemoteGroupMembersResponse> {
      needGroup(groupProjectId);
      need(groups.isValidGroupAutomaticMembershipInput(options), 'automatic membership options');
      const { autoJoin, includeLinkedComputers } = options;
      return host.post(machine, groups.groupParityAutomaticMembershipPath(groupProjectId), { autoJoin, includeLinkedComputers }, membersAfter('automatic-membership'));
    },

    async requestGroupParityCreateHosts(machine: string): Promise<groups.RemoteGroupCreateHostsResponse> {
      return host.get(machine, groups.GROUP_PARITY_CREATE_HOSTS_PATH, answer('group-project create-hosts', matching(groups.isRemoteGroupCreateHostsResponse)));
    },
    /** `retryOf` names an earlier request: its scope was given then. */
    async requestGroupParityCreateOnHost(machine: string, target: string, name: string, options?: GroupProjectCreateOptions, retryOf?: string): Promise<groups.RemoteGroupCreateOnHostResponse> {
      need(groups.isValidGroupCreateHostTarget(target), 'host');
      need(groups.isValidGroupCreateName(name), 'group project name');
      need(options === undefined || groups.isValidGroupCreateOptionsInput(options), 'create options');
      need(retryOf === undefined || groups.isValidGroupCreateRequestId(retryOf), 'retryOf');
      need(retryOf !== undefined || options?.scope?.reach === 'network', 'network scope');
      const body = { host: target, name, ...(options !== undefined && { options }), ...(retryOf !== undefined && { retryOf }) };
      return host.post(machine, groups.GROUP_PARITY_CREATE_ON_HOST_PATH, body, answer('group-project create-on-host', matching(groups.isRemoteGroupCreateOnHostResponse)));
    },
  };
}
