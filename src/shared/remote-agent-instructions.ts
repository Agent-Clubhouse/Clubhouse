import { isHostOperationAdmission, isHostOperationReceipt, isRevision, type HostOperationAdmission, type HostOperationReceipt } from './remote-host-operation';

/** Full instruction text only; display prefixes can never be edited as complete files. */
export const AGENT_INSTRUCTIONS_LIMITS = { textBytes: 32 * 1024, encodedBytes: 256 * 1024 } as const;
export const AGENT_INSTRUCTIONS_ERROR_PREFIX = 'agent_instructions';
export interface AgentInstructionsTarget { projectId: string; agentId: string }
export interface AgentInstructionsSource {
  provider: string;
  /** Provider-owned relative primary path, never a controller path. */
  relative: string;
  scope: 'agent-worktree' | 'shared-project-root';
}
export interface AgentInstructionsView extends AgentInstructionsSource {
  version: 1;
  target: AgentInstructionsTarget;
  revision: string;
  content: string;
  editable: boolean;
  reason?: 'agent_running';
}
export interface AgentInstructionsChange { target: AgentInstructionsTarget; revision: string; content: string }
/** Controller IPC only. The document proof never belongs in a host HTTP body. */
export interface LocalAgentInstructionsView extends AgentInstructionsView { readProof: string }
export interface LocalAgentInstructionsChange extends AgentInstructionsChange { readProof: string }
/** Review the complete proposed text. A submit/status receipt never repeats it. */
export interface AgentInstructionsSummary extends AgentInstructionsSource { content: string }
export interface AgentInstructionsResult { saved: true }
export type AgentInstructionsAdmission = HostOperationAdmission<AgentInstructionsSummary>;
export type AgentInstructionsReceipt = HostOperationReceipt<AgentInstructionsTarget, AgentInstructionsResult>;

export function isAgentInstructionsText(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > AGENT_INSTRUCTIONS_LIMITS.textBytes) return false;
  const bytes = new TextEncoder().encode(value);
  return bytes.length <= AGENT_INSTRUCTIONS_LIMITS.textBytes && new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes) === value;
}

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const keys = (v: Record<string, unknown>, allowed: string[]) => Object.keys(v).every(k => allowed.includes(k));
const id = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,200}$/.test(v);
export const isAgentInstructionsTarget = (v: unknown): v is AgentInstructionsTarget => object(v)
  && keys(v, ['projectId', 'agentId']) && id(v.projectId) && id(v.agentId) && v.projectId !== 'dispatcher';
export const sameAgentInstructionsTarget = (a: AgentInstructionsTarget, b: AgentInstructionsTarget): boolean => a.projectId === b.projectId && a.agentId === b.agentId;
const source = (v: Record<string, unknown>) => typeof v.provider === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(v.provider)
  && typeof v.relative === 'string' && v.relative.length > 0 && v.relative.length <= 4096
  && ![...v.relative].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127 || char === ':')
  && v.relative.split(/[\\/]/).every(part => !!part && part !== '.' && part !== '..')
  && (v.scope === 'agent-worktree' || v.scope === 'shared-project-root');
export function isAgentInstructionsView(v: unknown, target: AgentInstructionsTarget): v is AgentInstructionsView {
  return object(v) && keys(v, ['version', 'target', 'revision', 'content', 'provider', 'relative', 'scope', 'editable', 'reason'])
    && v.version === 1 && isAgentInstructionsTarget(v.target) && sameAgentInstructionsTarget(v.target, target)
    && isRevision(v.revision) && isAgentInstructionsText(v.content) && source(v) && typeof v.editable === 'boolean'
    && (v.reason === undefined || v.reason === 'agent_running' && v.editable === false);
}
export function isAgentInstructionsChange(v: unknown): v is AgentInstructionsChange {
  return object(v) && keys(v, ['target', 'revision', 'content']) && isAgentInstructionsTarget(v.target) && isRevision(v.revision) && isAgentInstructionsText(v.content);
}
export function isAgentInstructionsAdmission(v: unknown, change: AgentInstructionsChange): v is AgentInstructionsAdmission {
  return isHostOperationAdmission(v, (s): s is AgentInstructionsSummary => object(s) && keys(s, ['provider', 'relative', 'scope', 'content'])
    && source(s) && isAgentInstructionsText(s.content) && s.content === change.content);
}
export function isAgentInstructionsReceipt(v: unknown, target: AgentInstructionsTarget, operation: string): v is AgentInstructionsReceipt {
  return isHostOperationReceipt(v, operation, AGENT_INSTRUCTIONS_ERROR_PREFIX, isAgentInstructionsTarget,
    (r): r is AgentInstructionsResult => object(r) && keys(r, ['saved']) && r.saved === true)
    && sameAgentInstructionsTarget(v.subject, target) && (v.result === undefined || v.applied === true);
}
