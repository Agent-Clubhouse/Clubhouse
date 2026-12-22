/** Another computer's library of managed parts, and what a managed setup would do there: reads only (#4662). */
import type { ManagedPartKind } from '../../shared/managed-agents-types';
import { isValidParityId } from '../../shared/remote-agent-parity';
import * as managed from '../../shared/remote-managed-reads';
import { hostCalls, need, needPage, type HostSend } from './annex-host-call';

const needProject = (projectId: string) => need(isValidParityId(projectId), 'projectId');
const needPart = (partId: string) => need(managed.isValidManagedPartId(partId), 'managed partId');

export function managedReadCalls(send: HostSend) {
  const host = hostCalls(send);
  /** A read about one agent. */
  const ofAgent = <T>(path: (projectId: string, agentId: string) => string) => async (machine: string, projectId: string, agentId: string): Promise<T> => {
    needProject(projectId);
    need(isValidParityId(agentId), 'agentId');
    return host.get(machine, path(projectId, agentId));
  };
  return {
    async requestManagedLibraryParts(machine: string, kind: ManagedPartKind, options?: { offset?: number; limit?: number }): Promise<managed.RemoteManagedPartsListResponse> {
      need(managed.isManagedPartKind(kind), 'managed part kind');
      needPage(options, managed.MANAGED_PARTS_MAX_LIMIT);
      return host.get(machine, managed.managedPartsListPath(kind, options));
    },
    async requestManagedLibraryPart(machine: string, partId: string): Promise<managed.RemoteManagedPartResponse> {
      needPart(partId);
      return host.get(machine, managed.managedPartPath(partId));
    },
    async requestManagedLibraryPartConsumers(machine: string, partId: string): Promise<managed.RemoteManagedConsumersResponse> {
      needPart(partId);
      return host.get(machine, managed.managedPartConsumersPath(partId));
    },
    async requestManagedModelEfforts(machine: string, cli: string): Promise<managed.RemoteManagedModelEffortsResponse> {
      need(managed.isValidManagedCliId(cli), 'cli');
      return host.get(machine, managed.managedModelEffortsPath(cli));
    },
    async requestManagedProjectTemplates(machine: string): Promise<managed.RemoteManagedProjectTemplatesResponse> {
      return host.get(machine, managed.MANAGED_PROJECT_TEMPLATES_PATH);
    },
    async requestManagedProjectGitExcludes(machine: string, projectId: string): Promise<managed.RemoteManagedProjectGitExcludesResponse> {
      needProject(projectId);
      return host.get(machine, managed.managedProjectGitExcludesPath(projectId));
    },
    async requestManagedProjectParts(machine: string, projectId: string): Promise<managed.RemoteManagedProjectPartsResponse> {
      needProject(projectId);
      return host.get(machine, managed.managedProjectPartsPath(projectId));
    },
    async requestManagedPreviewDraft(machine: string, projectId: string, input: managed.RemoteManagedDraftPreviewInput): Promise<managed.RemoteManagedPreviewResponse> {
      needProject(projectId);
      return host.post(machine, managed.managedPreviewDraftPath(projectId), input);
    },
    async requestManagedPreview(machine: string, projectId: string, agentId: string, setup?: managed.RemoteManagedSetupInput): Promise<managed.RemoteManagedPreviewResponse> {
      needProject(projectId);
      need(isValidParityId(agentId), 'agentId');
      return host.post(machine, managed.managedPreviewPath(projectId, agentId), setup !== undefined ? { setup } : {});
    },
    requestManagedPreviewUnmanage: ofAgent<managed.RemoteManagedPlainPreviewResponse>(managed.managedPreviewUnmanagePath),
    requestManagedPreviewConvert: ofAgent<managed.RemoteManagedConvertPreviewResponse>(managed.managedPreviewConvertPath),
    requestManagedPersonaCopies: ofAgent<managed.RemoteManagedPersonaCopiesResponse>(managed.managedPersonaCopiesPath),
  };
}
