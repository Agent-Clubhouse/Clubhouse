import { isHostOperationAdmission, isHostOperationReceipt, isRevision, type HostOperationAdmission, type HostOperationReceipt } from './remote-host-operation';

/** Full ordinary existing SKILL.md only; display prefixes can never be edited as complete files. */
export const AGENT_PROVIDER_SKILLS_LIMITS = { textBytes: 32 * 1024, encodedBytes: 256 * 1024 } as const;
export const AGENT_PROVIDER_SKILLS_ERROR_PREFIX = 'agent_provider_skills';
export interface AgentProviderSkillsAgent { projectId: string; agentId: string }
export interface AgentProviderSkillsTarget extends AgentProviderSkillsAgent { name: string }
export interface AgentProviderSkillsSource {
  provider: string;
  /** Provider-owned relative primary path, never a controller path. */
  relative: string;
  scope: 'agent-worktree' | 'shared-project-root';
}
export interface AgentProviderSkillsView extends AgentProviderSkillsSource {
  version: 1;
  target: AgentProviderSkillsTarget;
  revision: string;
  content: string;
  editable: boolean;
  reason?: 'agent_running';
}
export interface AgentProviderSkillsChange { target: AgentProviderSkillsTarget; revision: string; content: string }
/** Controller IPC only. The document proof never belongs in a host HTTP body. */
export interface LocalAgentProviderSkillsView extends AgentProviderSkillsView { readProof: string }
export interface LocalAgentProviderSkillsChange extends AgentProviderSkillsChange { readProof: string }
/** Review the complete proposed text. A submit/status receipt never repeats it. */
export interface AgentProviderSkillsSummary extends AgentProviderSkillsSource { content: string }
export interface AgentProviderSkillsResult { saved: true }
export type AgentProviderSkillsAdmission = HostOperationAdmission<AgentProviderSkillsSummary>;
export type AgentProviderSkillsReceipt = HostOperationReceipt<AgentProviderSkillsTarget, AgentProviderSkillsResult>;

export function isAgentProviderSkillsText(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > AGENT_PROVIDER_SKILLS_LIMITS.textBytes) return false;
  const bytes = new TextEncoder().encode(value);
  return bytes.length <= AGENT_PROVIDER_SKILLS_LIMITS.textBytes && new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes) === value;
}

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const keys = (v: Record<string, unknown>, allowed: string[]) => Object.keys(v).every(k => allowed.includes(k));
const id = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,200}$/.test(v);
export const isAgentProviderSkillsTarget = (v: unknown): v is AgentProviderSkillsTarget => object(v)
  && keys(v, ['projectId', 'agentId', 'name']) && id(v.projectId) && id(v.agentId) && v.projectId !== 'dispatcher' && isProviderSkillName(v.name);
export const sameAgentProviderSkillsTarget = (a: AgentProviderSkillsTarget, b: AgentProviderSkillsTarget): boolean => a.projectId === b.projectId && a.agentId === b.agentId && a.name === b.name;
const source = (v: Record<string, unknown>) => typeof v.provider === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(v.provider)
  && typeof v.relative === 'string' && v.relative.length > 0 && v.relative.length <= 4096
  && ![...v.relative].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127 || char === ':')
  && v.relative.split(/[\\/]/).every(part => !!part && part !== '.' && part !== '..')
  && (v.scope === 'agent-worktree' || v.scope === 'shared-project-root');
export function isAgentProviderSkillsView(v: unknown, target: AgentProviderSkillsTarget): v is AgentProviderSkillsView {
  return object(v) && keys(v, ['version', 'target', 'revision', 'content', 'provider', 'relative', 'scope', 'editable', 'reason'])
    && v.version === 1 && isAgentProviderSkillsTarget(v.target) && sameAgentProviderSkillsTarget(v.target, target)
    && typeof v.relative === 'string' && v.relative.replace(/\\/g, '/').endsWith(`/${target.name}/SKILL.md`)
    && isRevision(v.revision) && isAgentProviderSkillsText(v.content) && source(v) && typeof v.editable === 'boolean'
    && (v.reason === undefined || v.reason === 'agent_running' && v.editable === false);
}
export function isAgentProviderSkillsChange(v: unknown): v is AgentProviderSkillsChange {
  return object(v) && keys(v, ['target', 'revision', 'content']) && isAgentProviderSkillsTarget(v.target)
    && isRevision(v.revision) && isAgentProviderSkillsText(v.content);
}
export function isAgentProviderSkillsAdmission(v: unknown, change: AgentProviderSkillsChange): v is AgentProviderSkillsAdmission {
  return isHostOperationAdmission(v, (s): s is AgentProviderSkillsSummary => object(s) && keys(s, ['provider', 'relative', 'scope', 'content'])
    && source(s) && typeof s.relative === 'string' && s.relative.replace(/\\/g, '/').endsWith(`/${change.target.name}/SKILL.md`) && isAgentProviderSkillsText(s.content) && s.content === change.content);
}
export function isAgentProviderSkillsReceipt(v: unknown, target: AgentProviderSkillsTarget, operation: string): v is AgentProviderSkillsReceipt {
  return isHostOperationReceipt(v, operation, AGENT_PROVIDER_SKILLS_ERROR_PREFIX, isAgentProviderSkillsTarget,
    (r): r is AgentProviderSkillsResult => object(r) && keys(r, ['saved']) && r.saved === true)
    && sameAgentProviderSkillsTarget(v.subject, target) && (v.result === undefined || v.applied === true);
}

/** Names in the selected provider's disk folder; these do not attest loading/use. */
export interface AgentProviderSkillsInventory {
  version: 1; target: AgentProviderSkillsAgent; provider: string; relative: string; scope: 'agent-worktree' | 'shared-project-root';
  rows: Array<{ name: string; managed: boolean }>; total: number; omitted: number;
}
export const isProviderSkillName = (value: unknown): value is string => typeof value === 'string'
  && /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,199}$/.test(value) && !/[. ]$/.test(value) && value !== '.' && value !== '..';
export const isAgentProviderSkillsAgent = (value: unknown): value is AgentProviderSkillsAgent => object(value)
  && keys(value, ['projectId', 'agentId']) && id(value.projectId) && id(value.agentId) && value.projectId !== 'dispatcher';
export function isAgentProviderSkillsInventory(value: unknown, target: AgentProviderSkillsAgent): value is AgentProviderSkillsInventory {
  if (!object(value) || !keys(value, ['version', 'target', 'provider', 'relative', 'scope', 'rows', 'total', 'omitted']) || value.version !== 1
    || !isAgentProviderSkillsAgent(value.target) || value.target.projectId !== target.projectId || value.target.agentId !== target.agentId
    || !source(value) || !Array.isArray(value.rows) || value.rows.length > 200 || !Number.isSafeInteger(value.total) || Number(value.total) < 0 || Number(value.total) > 4096
    || value.rows.length > Number(value.total) || value.omitted !== Number(value.total) - value.rows.length) return false;
  return value.rows.every(row => object(row) && keys(row, ['name', 'managed']) && isProviderSkillName(row.name) && typeof row.managed === 'boolean')
    && new Set(value.rows.map(row => row.name)).size === value.rows.length;
}
