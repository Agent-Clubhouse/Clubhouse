/** Main-only exact app-read continuation. Uses the existing human grant queue. */
import { randomUUID } from 'crypto';
import { formatAgentAddress } from '../../shared/agent-address';
import { scopeKey, WaitingReads, type ProjectReadApprovalHandle, type ProjectReadFollowUp, type WaitingRead } from './annex-project-read-approval';
import type { RemoteGrantInput, RemoteGrantOutcome } from './remote-grant-approval';

type Port = (input: RemoteGrantInput) => Promise<RemoteGrantOutcome>;
export interface ActionsReadApprovalInput {
  machine: string; callerId: string; epoch: { sender: string; receiver: string };
  assertAuthorized(): void;
  /** Initial request only; never retained across the human wait. */
  assertRequestCurrent?(): void;
}
interface WaitingActionsRead extends WaitingRead { exact: Omit<RemoteGrantInput, 'assertAuthorized' | 'requestId'> }

/** Bounded IDs and original authority only: no catalog, source, history or result cache. */
export class ActionsReadApprovalStore extends WaitingReads<WaitingActionsRead> {
  constructor(private readonly port: Port, capacity = 128) { super('actions_read_approval_expired', capacity); }
  begin(input: ActionsReadApprovalInput): Promise<ProjectReadApprovalHandle | undefined> {
    return this.ask(async () => {
      const current = () => { input.assertAuthorized(); input.assertRequestCurrent?.(); };
      current();
      const operationId = randomUUID();
      const exact: WaitingActionsRead['exact'] = {
        callerAddress: formatAgentAddress({ agentId: input.callerId, machine: input.machine }), machine: input.machine.toLowerCase(),
        recipient: { agentId: '__app__', projectPath: '__app__' }, action: 'action.read', target: { kind: 'app' }, toolName: 'list_actions',
        args: { operationId, epoch: structuredClone(input.epoch) }, details: 'Read the Actions visible to this authenticated caller for this one catalog operation.',
      };
      const answer = await this.port({ ...structuredClone(exact), assertAuthorized: current });
      current();
      if (answer.status !== 'needs_approval') return undefined;
      return { scope: scopeKey(input), current: input.assertAuthorized, exact, busy: false,
        handle: { operationId, requestId: answer.requestId, expiresAt: answer.expiresAt } };
    });
  }
  resume(input: ActionsReadApprovalInput, followUp: ProjectReadFollowUp) {
    return this.follow(followUp, input.assertAuthorized, entry => entry.scope === scopeKey(input),
      (entry, current) => this.port({ ...structuredClone(entry.exact), requestId: followUp.requestId, assertAuthorized: current }));
  }
}
