import { isHostOperationAdmission, isHostOperationReceipt, isRevision, type HostOperationAdmission, type HostOperationReceipt } from './remote-host-operation';

/** The bound is on complete serialized messages, not a separate raw-text limit. */
export const AGENT_PROVIDER_MCP_LIMITS = { encodedBytes: 256 * 1024 } as const;
export const AGENT_PROVIDER_MCP_ERROR_PREFIX = 'agent_provider_mcp';
export const MISSING_PROVIDER_MCP_JSON = '{\n  "mcpServers": {}\n}';
export interface AgentProviderMcpTarget { projectId: string; agentId: string }
export interface AgentProviderMcpSource {
  provider: string; relative: string; scope: 'agent-worktree' | 'shared-project-root'; missing: boolean; warning?: string;
}
export interface AgentProviderMcpView extends AgentProviderMcpSource {
  version: 1; target: AgentProviderMcpTarget; revision: string; content: string; editable: boolean; reason?: 'agent_running';
}
export interface AgentProviderMcpChange { target: AgentProviderMcpTarget; revision: string; content: string }
export interface LocalAgentProviderMcpView extends AgentProviderMcpView { readProof: string }
export interface LocalAgentProviderMcpChange extends AgentProviderMcpChange { readProof: string }
export interface AgentProviderMcpSummary extends AgentProviderMcpSource { content: string }
export type AgentProviderMcpResult = { saved: true; created: boolean; cleanupFailed: boolean }
  | { saved: false; directoriesCreated: boolean | null; fileWritten: false | null; cleanupFailed: boolean };
export type AgentProviderMcpAdmission = HostOperationAdmission<AgentProviderMcpSummary>;
export type AgentProviderMcpReceipt = HostOperationReceipt<AgentProviderMcpTarget, AgentProviderMcpResult>;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const keys = (v: Record<string, unknown>, allowed: string[]) => Object.keys(v).every(k => allowed.includes(k));
const id = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,200}$/.test(v);
export const isAgentProviderMcpTarget = (v: unknown): v is AgentProviderMcpTarget => object(v) && keys(v, ['projectId', 'agentId']) && id(v.projectId) && id(v.agentId) && v.projectId !== 'dispatcher';
export const sameAgentProviderMcpTarget = (a: AgentProviderMcpTarget, b: AgentProviderMcpTarget) => a.projectId === b.projectId && a.agentId === b.agentId;
export function providerMcpMessageFits(value: unknown): boolean {
  try { return new TextEncoder().encode(JSON.stringify(value)).length <= AGENT_PROVIDER_MCP_LIMITS.encodedBytes; } catch { return false; }
}
export function isAgentProviderMcpText(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  // JSON encoding cannot shrink UTF8 bytes. This fast bound avoids oversized allocations.
  if (value.length > AGENT_PROVIDER_MCP_LIMITS.encodedBytes) return false;
  const encoded = new TextEncoder().encode(value);
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(encoded) === value && providerMcpMessageFits({ content: value });
}
const source = (v: Record<string, unknown>) => typeof v.provider === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(v.provider)
  && typeof v.relative === 'string' && v.relative.length <= 4096 && v.relative.split(/[\\/]/).every(part => !!part && part !== '.' && part !== '..' && !part.includes(':'))
  && ![...v.relative].some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
  && ['agent-worktree', 'shared-project-root'].includes(String(v.scope)) && typeof v.missing === 'boolean'
  && (v.warning === undefined || typeof v.warning === 'string' && v.warning.length <= 1024);
export function isAgentProviderMcpView(v: unknown, target: AgentProviderMcpTarget): v is AgentProviderMcpView {
  return object(v) && keys(v, ['version', 'target', 'revision', 'content', 'provider', 'relative', 'scope', 'missing', 'warning', 'editable', 'reason'])
    && v.version === 1 && isAgentProviderMcpTarget(v.target) && sameAgentProviderMcpTarget(v.target, target) && isRevision(v.revision)
    && isAgentProviderMcpText(v.content) && source(v) && typeof v.editable === 'boolean' && providerMcpMessageFits(v)
    && (v.reason === undefined || v.reason === 'agent_running' && v.editable === false);
}
/** Shape only, so controller boundaries can distinguish a size refusal from malformed input. */
export function isAgentProviderMcpChangeShape(v: unknown): v is AgentProviderMcpChange {
  return object(v) && keys(v, ['target', 'revision', 'content']) && isAgentProviderMcpTarget(v.target) && isRevision(v.revision) && typeof v.content === 'string';
}
export function isAgentProviderMcpChange(v: unknown): v is AgentProviderMcpChange {
  return isAgentProviderMcpChangeShape(v) && isAgentProviderMcpText(v.content);
}
export function isAgentProviderMcpAdmission(v: unknown, change: AgentProviderMcpChange): v is AgentProviderMcpAdmission {
  return isHostOperationAdmission(v, (s): s is AgentProviderMcpSummary => object(s) && keys(s, ['provider', 'relative', 'scope', 'missing', 'warning', 'content'])
    && source(s) && s.content === change.content && isAgentProviderMcpText(s.content)) && providerMcpMessageFits(v);
}
export function isAgentProviderMcpReceipt(v: unknown, target: AgentProviderMcpTarget, operation: string): v is AgentProviderMcpReceipt {
  return isHostOperationReceipt(v, operation, AGENT_PROVIDER_MCP_ERROR_PREFIX, isAgentProviderMcpTarget,
    (r): r is AgentProviderMcpResult => object(r) && typeof r.cleanupFailed === 'boolean' && (r.saved === true ? keys(r, ['saved', 'created', 'cleanupFailed']) && typeof r.created === 'boolean'
      : r.saved === false && keys(r, ['saved', 'directoriesCreated', 'fileWritten', 'cleanupFailed']) && (r.directoriesCreated === null || typeof r.directoriesCreated === 'boolean') && (r.fileWritten === null || r.fileWritten === false)))
    && sameAgentProviderMcpTarget(v.subject, target) && (v.result === undefined || (v.result.saved === true ? v.applied === true
      : v.applied === null || v.applied === false && v.result.directoriesCreated === false && v.result.fileWritten === false));
}
