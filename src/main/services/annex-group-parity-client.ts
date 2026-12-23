/** Another computer's group projects (#4677). */
import type { GroupProjectCreateOptions } from '../../shared/group-project-types';
import * as groups from '../../shared/remote-group-parity';
import { answer, hostCalls, matching, need, type HostSend } from './annex-host-call';

const needGroup = (groupProjectId: string) => need(groups.isValidGroupParityId(groupProjectId), 'groupProjectId');
function needMember(groupProjectId: string, agentId: string): void {
  needGroup(groupProjectId);
  need(groups.isValidGroupMemberAddress(agentId), 'agentId');
}
const membersAfter = (change: string) => answer(`group-project ${change}`, matching(groups.isRemoteGroupMembersResponse));

export function groupParityCalls(send: HostSend) {
  const host = hostCalls(send);
  return {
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
