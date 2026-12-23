import { isOperationId, isRevision } from './remote-host-operation';
import { allDifferent, closedRecord, isBoolean, isString, listOf, matching, nullable, oneOf, oneOfText, openRecord, optional, text, type Checked } from './shapes';

export const AGENT_HELPER_TEMPLATE_LIMITS = { bodyBytes: 4096, responseBytes: 256 * 1024, templates: 1000, records: 128, admissionMs: 300_000, receiptMs: 900_000 } as const;
const agentId = matching(/^[a-zA-Z0-9_-]{1,200}$/);
/** One agent's future-helper choice; this never applies the template to that agent. */
export const isAgentHelperTemplateTarget = closedRecord({ projectId: agentId, agentId });
export type AgentHelperTemplateTarget = Checked<typeof isAgentHelperTemplateTarget>;
const id = matching(/^[a-zA-Z0-9_-]{1,128}$/);
const isView = openRecord({
  version: oneOf(1), target: isAgentHelperTemplateTarget, revision: isRevision, value: nullable(id), primaryValue: nullable(id),
  appDefault: openRecord({ id, name: text(200) }), templates: listOf(openRecord({ id, name: text(200, 1) }), AGENT_HELPER_TEMPLATE_LIMITS.templates),
});
export type AgentHelperTemplateView = Checked<typeof isView>;
export interface AgentHelperTemplateChange { target: AgentHelperTemplateTarget; revision: string; expected: string | null; value: string | null }
export const isAgentHelperTemplateAdmission = openRecord({ operation: isOperationId, admission: isRevision });
export type AgentHelperTemplateAdmission = Checked<typeof isAgentHelperTemplateAdmission>;
const isReceipt = openRecord({
  operation: isString, target: isAgentHelperTemplateTarget, state: oneOfText('pending', 'settled'),
  /** True proves acceptance into the host's native cache, not an operation-owned disk commit. */
  applied: nullable(isBoolean),
  persistence: oneOfText('not_observed', 'observed', 'conflict', 'unknown'),
  error: optional(matching(/^agent_helper_template_[a-z_]{1,80}$/)),
});
export type AgentHelperTemplateReceipt = Checked<typeof isReceipt>;

export const sameAgentHelperTemplateTarget = (a: AgentHelperTemplateTarget, b: AgentHelperTemplateTarget) => a.projectId === b.projectId && a.agentId === b.agentId;
export function isAgentHelperTemplateView(v: unknown, target: AgentHelperTemplateTarget): v is AgentHelperTemplateView {
  return isView(v) && sameAgentHelperTemplateTarget(v.target, target)
    && allDifferent(v.templates, (t) => t.id) && v.templates.some((t) => t.id === v.appDefault.id);
}
export function isAgentHelperTemplateReceipt(v: unknown, target: AgentHelperTemplateTarget, operation: string): v is AgentHelperTemplateReceipt {
  return isReceipt(v) && v.operation === operation && sameAgentHelperTemplateTarget(v.target, target)
    && (v.state !== 'pending' || v.applied === null && v.persistence === 'not_observed')
    && (!['observed', 'conflict'].includes(String(v.persistence)) || v.applied === true);
}
