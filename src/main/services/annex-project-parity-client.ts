/** Another computer's projects: what this computer's window asks of them (#4675). */
import type { ImportRetirementReview, ImportStatus, ImportUserResult } from '../../shared/project-import';
import { isValidParityId } from '../../shared/remote-agent-parity';
import { isLaunchCatalog, isLaunchCatalogIds } from '../../shared/remote-agent-launch-catalog';
import type { RemoteLaunchWrapperWriteResult } from '../../shared/remote-project-management';
import type { LaunchWrapperConfig, McpCatalogEntry } from '../../shared/types';
import {
  absent, answer, anyRecord, bool, checked, count, hostCalls, listOf, need, oneOf, record, text, type HostSend, type Read,
} from './annex-host-call';

function projectPath(projectId: string, rest: string): string {
  need(isValidParityId(projectId), 'projectId');
  return `/api/v1/projects/${encodeURIComponent(projectId)}/${rest}`;
}

const isShortText = (value: unknown, max: number) => typeof value === 'string' && value.length > 0 && value.length <= max;

/** The names of a wrapper's environment come back, never their values. */
const launchWrapper: Read<RemoteLaunchWrapperWriteResult> = value => {
  const { configured } = record({ ok: oneOf(true), configured: bool, env: absent })(value);
  return configured
    ? { configured: true, ...record({ binary: text, separator: text, envNames: listOf(text), hasEnv: bool })(value) }
    : { configured: false };
};

const importResult = <T>(read: Read<T>): Read<ImportUserResult<T>> => value => (
  record({ ok: bool })(value).ok
    ? { ok: true, value: record({ value: read })(value).value }
    : { ok: false, ...record({ reason: text, message: text })(value) }
);

export function projectParityCalls(send: HostSend) {
  const host = hostCalls(send);
  return {
    async requestProjectClubhouseFiles(machine: string, projectId: string): Promise<string[]> {
      return (await host.get(machine, projectPath(projectId, 'clubhouse-files'), answer('project clubhouse-files', record({ files: listOf(text) })))).files;
    },
    async requestProjectWriteLaunchWrapper(machine: string, projectId: string, wrapper: LaunchWrapperConfig | null): Promise<RemoteLaunchWrapperWriteResult> {
      return host.post(machine, projectPath(projectId, 'launch-wrapper'), { wrapper }, answer('project write-launch-wrapper', launchWrapper));
    },
    async requestProjectWriteMcpCatalog(machine: string, projectId: string, catalog: McpCatalogEntry[]): Promise<{ count: number }> {
      const path = projectPath(projectId, 'mcp-catalog');
      need(isLaunchCatalog(catalog), 'MCP catalog');
      const saved = await host.post(machine, path, { catalog }, answer('project write-mcp-catalog', record({ ok: oneOf(true), count })));
      return { count: saved.count };
    },
    async requestProjectWriteDefaultMcps(machine: string, projectId: string, mcpIds: string[]): Promise<string[]> {
      const path = projectPath(projectId, 'default-mcps');
      need(isLaunchCatalogIds(mcpIds), 'default MCP IDs');
      return (await host.post(machine, path, { mcpIds }, answer('project write-default-mcps', record({ ok: oneOf(true), mcpIds: listOf(text) })))).mcpIds;
    },
    async requestProjectReset(machine: string, projectId: string, confirmName: string): Promise<boolean> {
      const path = projectPath(projectId, 'reset');
      need(isShortText(confirmName, 256) && !confirmName.includes('\0'), 'project reset confirmation');
      return (await host.post(machine, path, { confirmName }, answer('project reset', record({ ok: bool })))).ok;
    },
    async requestProjectImportRetireReview(machine: string, agentId: string, importId: string, destination: string): Promise<ImportUserResult<ImportRetirementReview>> {
      need(isShortText(agentId, 200) && isShortText(importId, 200) && isShortText(destination, 4096), 'import retirement review request');
      const review = checked<ImportRetirementReview>({ id: text, importId: text, agentId: text, destination: text, outcome: checked({ phase: text }) });
      return host.post(machine, '/api/v1/projects/imports/retire-review', { agentId, importId, destination }, answer('project import-retire-review', importResult(review)));
    },
    async requestProjectImportRetire(machine: string, reviewId: string): Promise<ImportUserResult<ImportStatus>> {
      need(isShortText(reviewId, 200), 'import retirement confirmation');
      const status = checked<ImportStatus>({ id: text, plan: anyRecord, phase: text, recovery: text });
      return host.post(machine, '/api/v1/projects/imports/retire', { reviewId }, answer('project import-retire', importResult(status)));
    },
  };
}
