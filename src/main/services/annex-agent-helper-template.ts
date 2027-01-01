import { AGENT_HELPER_TEMPLATE_LIMITS as LIMIT, isAgentHelperTemplateTarget, type AgentHelperTemplateAdmission,
  type AgentHelperTemplateChange, type AgentHelperTemplateReceipt, type AgentHelperTemplateTarget, type AgentHelperTemplateView } from '../../shared/remote-agent-helper-template';
import type { HostOperationReceipt } from '../../shared/remote-host-operation';
import { isRecord } from '../../shared/records';
import { AnnexHostOperations, HostOperationError } from './annex-host-operations';
type Persistence = AgentHelperTemplateReceipt['persistence'];
const fail = (code: string): never => { throw new HostOperationError(code); };
const value = (v: unknown): v is string | null => v === null || typeof v === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(v);
export function parseAgentHelperTemplateChange(raw: unknown): AgentHelperTemplateChange {
  if (!isRecord(raw) || Object.keys(raw).some(k => !['target', 'revision', 'expected', 'value'].includes(k))
    || !isAgentHelperTemplateTarget(raw.target) || typeof raw.revision !== 'string' || !/^[a-f0-9]{64}$/.test(raw.revision)
    || !value(raw.expected) || !value(raw.value)) return fail('agent_helper_template_invalid');
  return structuredClone(raw) as unknown as AgentHelperTemplateChange;
}
export interface PreparedAgentHelperTemplate {
  view: AgentHelperTemplateView;
  apply(value: string | null, current: () => void): Promise<Pick<AgentHelperTemplateReceipt, 'applied' | 'persistence' | 'error'>>;
  close(): Promise<void>;
}
export interface AgentHelperTemplateHost { prepare(target: AgentHelperTemplateTarget, current: () => void): Promise<PreparedAgentHelperTemplate> }
/** The shared reviewed operations, with a receipt that also says whether the change was seen on disk. */
export class AnnexAgentHelperTemplates {
  private readonly operations: AnnexHostOperations<AgentHelperTemplateChange, AgentHelperTemplateTarget, null, Persistence>;
  constructor(private readonly host: AgentHelperTemplateHost, wall?: () => number, clock?: () => number) {
    this.operations = new AnnexHostOperations('agent_helper_template', {
      parse: parseAgentHelperTemplateChange,
      prepare: async (change, current) => {
        const prepared = await host.prepare(change.target, current);
        try {
          if (prepared.view.revision !== change.revision || prepared.view.value !== change.expected) return fail('agent_helper_template_stale');
          if (change.value !== null && !prepared.view.templates.some(t => t.id === change.value)) return fail('agent_helper_template_missing');
        } catch (error) { await release(prepared); throw error; }
        return { subject: change.target, summary: null, close: () => prepared.close(), apply: async fence => {
          const { persistence, ...outcome } = await prepared.apply(change.value, fence);
          return { ...outcome, result: persistence };
        } };
      },
    }, { limits: { records: LIMIT.records, perOwner: LIMIT.records }, wall, clock });
  }
  close() { this.operations.close(); }
  async read(target: AgentHelperTemplateTarget, current: () => void): Promise<AgentHelperTemplateView> {
    current(); if (!isAgentHelperTemplateTarget(target)) return fail('agent_helper_template_invalid');
    const prepared = await this.host.prepare(target, current);
    try { current(); return structuredClone(prepared.view); } finally { await release(prepared); }
  }
  async admit(owner: string, raw: unknown, current: () => void): Promise<AgentHelperTemplateAdmission> {
    const { operation, admission } = await this.operations.admit(owner, raw, current);
    return { operation, admission };
  }
  async submit(owner: string, raw: unknown, current: () => void, track?: (work: Promise<void>) => void): Promise<AgentHelperTemplateReceipt> {
    return receiptOf(await this.operations.submit(owner, raw, current, track));
  }
  status(owner: string, operation: string, current: () => void): AgentHelperTemplateReceipt {
    return receiptOf(this.operations.status(owner, operation, current));
  }
}
function receiptOf({ subject: target, result, ...receipt }: HostOperationReceipt<AgentHelperTemplateTarget, Persistence>): AgentHelperTemplateReceipt {
  return { ...receipt, target, persistence: result ?? (receipt.state === 'pending' ? 'not_observed' : 'unknown') };
}
async function release(prepared: PreparedAgentHelperTemplate) {
  try { await prepared.close(); } catch { /* telemetry-exempt: lease cleanup cannot reinterpret an accepted native effect. */ }
}
