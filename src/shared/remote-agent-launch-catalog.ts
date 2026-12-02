import type { McpCatalogEntry } from './types';
export const LAUNCH_CATALOG_PREFIX = 'agent_launch_catalog';
export const LAUNCH_CATALOG_LIMITS = { encodedBytes: 256 * 1024, sourceBytes: 4 * 1024 * 1024 } as const;
export interface AgentLaunchCatalogTarget { projectId: string; agentId: string }
export interface AgentLaunchCatalogView {
  version: 1; target: AgentLaunchCatalogTarget; editable: false;
  wrapperConfigured: boolean; catalog: McpCatalogEntry[];
  defaultMcpIds: string[]; agentMcpIds: string[] | null; nextStartMcpIds: string[];
}
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const keys = (v: Record<string, unknown>, allowed: string[]) => Object.keys(v).every(k => allowed.includes(k));
const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max;
export const isLaunchCatalogIds = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 1000 && v.every(s => text(s, 1024) && !!s);
export function isLaunchCatalog(v: unknown): v is McpCatalogEntry[] {
  return Array.isArray(v) && v.length <= 1000 && v.every(e => object(e) && keys(e, ['id', 'name', 'description', 'args'])
    && text(e.id, 1024) && !!e.id && text(e.name, 4096) && text(e.description, 65536)
    && (e.args === undefined || Array.isArray(e.args) && e.args.length <= 1000 && e.args.every(a => object(a) && keys(a, ['name', 'description', 'required'])
      && text(a.name, 1024) && !!a.name && typeof a.required === 'boolean' && (a.description === undefined || text(a.description, 65536)))))
    && new Set(v.map(e => e.id)).size === v.length;
}
export function isAgentLaunchCatalogTarget(v: unknown): v is AgentLaunchCatalogTarget {
  return object(v) && keys(v, ['projectId', 'agentId']) && [v.projectId, v.agentId].every(s => typeof s === 'string' && /^[a-zA-Z0-9_-]{1,200}$/.test(s)) && v.projectId !== 'dispatcher';
}
export function launchCatalogFits(v: unknown): boolean {
  try { return new TextEncoder().encode(JSON.stringify(v)).length <= LAUNCH_CATALOG_LIMITS.encodedBytes; } catch { return false; }
}
export function isAgentLaunchCatalogView(v: unknown, target: AgentLaunchCatalogTarget): v is AgentLaunchCatalogView {
  if (!object(v) || !keys(v, ['version', 'target', 'editable', 'wrapperConfigured', 'catalog', 'defaultMcpIds', 'agentMcpIds', 'nextStartMcpIds'])
    || v.version !== 1 || v.editable !== false || typeof v.wrapperConfigured !== 'boolean' || !isAgentLaunchCatalogTarget(v.target)
    || v.target.projectId !== target.projectId || v.target.agentId !== target.agentId || !isLaunchCatalog(v.catalog)
    || !isLaunchCatalogIds(v.defaultMcpIds) || !(v.agentMcpIds === null || isLaunchCatalogIds(v.agentMcpIds)) || !isLaunchCatalogIds(v.nextStartMcpIds)) return false;
  return JSON.stringify(v.nextStartMcpIds) === JSON.stringify(v.agentMcpIds ?? v.defaultMcpIds) && launchCatalogFits(v);
}
