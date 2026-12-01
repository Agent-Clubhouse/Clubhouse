/** One agent's future-helper choice; this never applies the template to that agent. */
export interface AgentHelperTemplateTarget { projectId: string; agentId: string }
export interface AgentHelperTemplateView {
  version: 1; target: AgentHelperTemplateTarget; revision: string; value: string | null; primaryValue: string | null;
  appDefault: { id: string; name: string }; templates: Array<{ id: string; name: string }>;
}
export interface AgentHelperTemplateChange { target: AgentHelperTemplateTarget; revision: string; expected: string | null; value: string | null }
export interface AgentHelperTemplateAdmission { operation: string; admission: string }
export interface AgentHelperTemplateReceipt {
  operation: string; target: AgentHelperTemplateTarget; state: 'pending' | 'settled';
  /** True proves acceptance into the host's native cache, not an operation-owned disk commit. */
  applied: boolean | null;
  persistence: 'not_observed' | 'observed' | 'conflict' | 'unknown';
  error?: string;
}
export const AGENT_HELPER_TEMPLATE_LIMITS = { bodyBytes: 4096, responseBytes: 256 * 1024, templates: 1000, records: 128, admissionMs: 300_000, receiptMs: 900_000 } as const;
export const isAgentHelperTemplateTarget = (v: unknown): v is AgentHelperTemplateTarget => !!v && typeof v === 'object' && !Array.isArray(v)
  && Object.keys(v).every(k => ['projectId', 'agentId'].includes(k))
  && ['projectId', 'agentId'].every(k => typeof (v as Record<string, unknown>)[k] === 'string' && /^[a-zA-Z0-9_-]{1,200}$/.test((v as Record<string, string>)[k]));

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
export const sameAgentHelperTemplateTarget = (a: AgentHelperTemplateTarget, b: AgentHelperTemplateTarget) => a.projectId === b.projectId && a.agentId === b.agentId;
const id = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(v);
export function isAgentHelperTemplateView(v: unknown, target: AgentHelperTemplateTarget): v is AgentHelperTemplateView {
  return object(v) && v.version === 1 && isAgentHelperTemplateTarget(v.target) && sameAgentHelperTemplateTarget(v.target, target)
    && (v.primaryValue === null || id(v.primaryValue))
    && typeof v.revision === 'string' && /^[a-f0-9]{64}$/.test(v.revision) && (v.value === null || id(v.value))
    && object(v.appDefault) && id(v.appDefault.id) && typeof v.appDefault.name === 'string' && v.appDefault.name.length <= 200
    && Array.isArray(v.templates) && v.templates.length <= AGENT_HELPER_TEMPLATE_LIMITS.templates
    && v.templates.every(t => object(t) && id(t.id) && typeof t.name === 'string' && !!t.name && t.name.length <= 200)
    && new Set(v.templates.map(t => t.id)).size === v.templates.length && v.templates.some(t => t.id === (v.appDefault as Record<string, unknown>).id);
}
export function isAgentHelperTemplateAdmission(v: unknown): v is AgentHelperTemplateAdmission {
  return object(v) && typeof v.operation === 'string' && /^[a-f0-9-]{36}$/.test(v.operation) && typeof v.admission === 'string' && /^[a-f0-9]{64}$/.test(v.admission);
}
export function isAgentHelperTemplateReceipt(v: unknown, target: AgentHelperTemplateTarget, operation: string): v is AgentHelperTemplateReceipt {
  return object(v) && v.operation === operation && isAgentHelperTemplateTarget(v.target) && sameAgentHelperTemplateTarget(v.target, target)
    && ['pending', 'settled'].includes(String(v.state)) && (v.applied === null || typeof v.applied === 'boolean')
    && ['not_observed', 'observed', 'conflict', 'unknown'].includes(String(v.persistence))
    && (v.error === undefined || typeof v.error === 'string' && /^agent_helper_template_[a-z_]{1,80}$/.test(v.error))
    && (v.state !== 'pending' || v.applied === null && v.persistence === 'not_observed')
    && (!['observed', 'conflict'].includes(String(v.persistence)) || v.applied === true);
}
