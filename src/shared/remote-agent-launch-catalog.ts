import type { McpCatalogEntry } from './types';
import { isAgentFileTarget, type AgentFileTarget } from './remote-agent-file';
import { allDifferent, closedRecord, isBoolean, listOf, nullable, oneOf, optional, text, type Checked } from './shapes';
export const LAUNCH_CATALOG_PREFIX = 'agent_launch_catalog';
export const LAUNCH_CATALOG_LIMITS = { encodedBytes: 256 * 1024, sourceBytes: 4 * 1024 * 1024 } as const;
export const isAgentLaunchCatalogTarget = isAgentFileTarget;
export type AgentLaunchCatalogTarget = AgentFileTarget;
const id = text(1024, 1);
const description = text(65536);
export const isLaunchCatalogIds = listOf(id, 1000);
const isEntries = listOf(closedRecord({
  id, name: text(4096), description, args: optional(listOf(closedRecord({ name: id, description: optional(description), required: isBoolean }), 1000)),
}), 1000);
export const isLaunchCatalog = (v: unknown): v is McpCatalogEntry[] => isEntries(v) && allDifferent(v, (e) => e.id);
const isView = closedRecord({
  version: oneOf(1), target: isAgentLaunchCatalogTarget, editable: oneOf(false), wrapperConfigured: isBoolean, catalog: isLaunchCatalog,
  defaultMcpIds: isLaunchCatalogIds, agentMcpIds: nullable(isLaunchCatalogIds), nextStartMcpIds: isLaunchCatalogIds,
});
export type AgentLaunchCatalogView = Checked<typeof isView>;
export function launchCatalogFits(v: unknown): boolean {
  try { return new TextEncoder().encode(JSON.stringify(v)).length <= LAUNCH_CATALOG_LIMITS.encodedBytes; } catch { /* telemetry-exempt: a value that can't be encoded doesn't fit; the guard returns false. */ return false; }
}
export function isAgentLaunchCatalogView(v: unknown, target: AgentLaunchCatalogTarget): v is AgentLaunchCatalogView {
  return isView(v) && v.target.projectId === target.projectId && v.target.agentId === target.agentId
    && JSON.stringify(v.nextStartMcpIds) === JSON.stringify(v.agentMcpIds ?? v.defaultMcpIds) && launchCatalogFits(v);
}
