/** Main-only exact app-read continuation. Uses the existing human grant queue. */
import { randomUUID } from 'crypto';
import { formatAgentAddress } from '../../shared/agent-address';
import { type ProjectReadApprovalHandle, type ProjectReadFollowUp } from './annex-project-read-approval';
import type { RemoteGrantInput, RemoteGrantOutcome } from './remote-grant-approval';

type Port = (input: RemoteGrantInput) => Promise<RemoteGrantOutcome>;
export interface ActionsReadApprovalInput {
  machine: string; callerId: string; epoch: { sender: string; receiver: string };
  assertAuthorized(): void;
  /** Initial request only; never retained across the human wait. */
  assertRequestCurrent?(): void;
}
const scopeKey = (input: ActionsReadApprovalInput) => JSON.stringify([input.machine.toLowerCase(), input.callerId, input.epoch.sender, input.epoch.receiver]);
interface PendingRead {
  scope: string; handle: ProjectReadApprovalHandle; current(): void;
  exact: Omit<RemoteGrantInput, 'assertAuthorized' | 'requestId'>; busy: boolean;
}

/** Bounded IDs and original authority only: no catalog, source, history or result cache. */
export class ActionsReadApprovalStore {
  private pending = new Map<string, PendingRead>();
  private preparing = 0;
  private timer?: ReturnType<typeof setTimeout>;
  constructor(private readonly port: Port, private readonly capacity = 128) {}
  private sweep() {
    for (const [id, entry] of this.pending) if (Date.parse(entry.handle.expiresAt) <= Date.now()) this.pending.delete(id);
  }
  private schedule() {
    clearTimeout(this.timer); this.timer = undefined;
    const next = Math.min(...[...this.pending.values()].map(entry => Date.parse(entry.handle.expiresAt)));
    if (Number.isFinite(next)) { this.timer = setTimeout(() => { this.sweep(); this.schedule(); }, Math.max(0, next - Date.now()) + 1); this.timer.unref?.(); }
  }
  async begin(input: ActionsReadApprovalInput): Promise<ProjectReadApprovalHandle | undefined> {
    this.sweep(); if (this.pending.size + this.preparing >= this.capacity) return;
    this.preparing++;
    try {
      const current = () => { input.assertAuthorized(); input.assertRequestCurrent?.(); };
      current();
      const operationId = randomUUID();
      const exact: PendingRead['exact'] = {
        callerAddress: formatAgentAddress({ agentId: input.callerId, machine: input.machine }), machine: input.machine.toLowerCase(),
        recipient: { agentId: '__app__', projectPath: '__app__' }, action: 'action.read', target: { kind: 'app' }, toolName: 'list_actions',
        args: { operationId, epoch: structuredClone(input.epoch) }, details: 'Read the Actions visible to this authenticated caller for this one catalog operation.',
      };
      const answer = await this.port({ ...structuredClone(exact), assertAuthorized: current });
      current();
      if (answer.status !== 'needs_approval') return;
      const handle = { operationId, requestId: answer.requestId, expiresAt: answer.expiresAt };
      this.pending.set(operationId, { scope: scopeKey(input), handle, current: input.assertAuthorized, exact, busy: false });
      this.schedule(); return { ...handle };
    } finally { this.preparing--; }
  }
  async resume(input: ActionsReadApprovalInput, followUp: ProjectReadFollowUp): Promise<{ allowed: boolean; pending?: ProjectReadApprovalHandle; assertCurrent(): void }> {
    this.sweep();
    const entry = this.pending.get(followUp.operationId);
    const refused = () => ({ allowed: false, assertCurrent: input.assertAuthorized });
    if (!entry || entry.busy || entry.scope !== scopeKey(input) || entry.handle.requestId !== followUp.requestId) return refused();
    const current = () => { input.assertAuthorized(); entry.current(); if (Date.parse(entry.handle.expiresAt) <= Date.now()) throw new Error('actions_read_approval_expired'); };
    current(); entry.busy = true;
    try {
      const outcome = await this.port({ ...structuredClone(entry.exact), requestId: followUp.requestId, assertAuthorized: current });
      if (outcome.status !== 'needs_approval') this.pending.delete(followUp.operationId);
      current();
      return { allowed: outcome.status === 'allow', ...(outcome.status === 'needs_approval' && { pending: { ...entry.handle } }), assertCurrent: current };
    } catch (error) { this.pending.delete(followUp.operationId); throw error; }
    finally { entry.busy = false; this.schedule(); }
  }
}
