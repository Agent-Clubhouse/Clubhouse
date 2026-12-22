import { isRecord } from '../../shared/records';
import { parseHandoffPolicyChange, parseHandoffPolicyIntent, parseHandoffPolicyView, policyProjectId,
  type HandoffPolicyChange, type HandoffPolicyIntent, type HandoffPolicyOutcome } from '../../shared/remote-handoff-policy';

export interface HandoffPolicyTransport {
  current(): boolean;
  request(method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; body: Uint8Array }>;
}
export class HandoffPolicyClient {
  constructor(private readonly transport: HandoffPolicyTransport) {}
  private current() { if (!this.transport.current()) throw new Error('handoff_policy_host_changed'); }
  private async request(method: 'GET' | 'POST', path: string, body?: unknown) {
    this.current(); const response = await this.transport.request(method, path, body); this.current();
    if (response.status !== 200 && response.status !== 202) throw new Error(response.status === 404 ? 'handoff_policy_unavailable' : 'handoff_policy_request_unconfirmed');
    if (response.body.byteLength > 128 * 1024) throw new Error('handoff_policy_response_unconfirmed');
    return JSON.parse(Buffer.from(response.body).toString('utf8')) as unknown;
  }
  async read(projectId: string) {
    const id = policyProjectId(projectId), value = parseHandoffPolicyView(await this.request('GET', `/api/v1/projects/${encodeURIComponent(id)}/handoff-policy`));
    if (value.projectId !== id) throw new Error('handoff_policy_target_changed');
    return value;
  }
  private outcome(raw: unknown): HandoffPolicyOutcome {
    if (!isRecord(raw) || !['pending', 'completed', 'unknown', 'refused'].includes(raw.state as string)
      || raw.state === 'refused' && (typeof raw.code !== 'string' || raw.notDispatched !== true)) throw new Error('handoff_policy_response_unconfirmed');
    return raw as unknown as HandoffPolicyOutcome;
  }
  async submit(raw: HandoffPolicyIntent, change: HandoffPolicyChange) {
    const intent = parseHandoffPolicyIntent(raw);
    return this.outcome(await this.request('POST', '/api/v1/project-handoff-policy/operations', { intent, change: parseHandoffPolicyChange(change) }));
  }
  async status(raw: HandoffPolicyIntent) {
    const intent = parseHandoffPolicyIntent(raw);
    return this.outcome(await this.request('GET', `/api/v1/project-handoff-policy/operations/${intent.epoch}/${intent.id}`));
  }
}
