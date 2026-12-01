/** Inert until the catalog follow-up transport supplies an admitted original operation. */
import { formatAgentAddress } from '../../shared/agent-address';
import type { RemoteGrantInput, RemoteGrantOutcome } from './remote-grant-approval';

type ApprovalPort = (input: RemoteGrantInput) => Promise<RemoteGrantOutcome>;
export interface ProjectReadApprovalInput {
  machine: string;
  callerId: string;
  operationId: string;
  epoch: { sender: string; receiver: string };
  /** Host-resolved strict-primary row; never a caller-supplied path or target. */
  project: { id: string; path: string; name: string };
  /** Original operation authority, independent of any individual response/socket lifetime. */
  assertAuthorized(): void;
}

/** One registered row and exact original read. It never probes metadata or retries itself. */
export function createProjectReadApproval(input: ProjectReadApprovalInput, authorize: ApprovalPort) {
  input.assertAuthorized();
  const { machine, callerId, operationId, epoch, project } = structuredClone({
    machine: input.machine.toLowerCase(), callerId: input.callerId, operationId: input.operationId,
    epoch: input.epoch, project: input.project,
  });
  const assertAuthorized = input.assertAuthorized;
  const exact: Omit<RemoteGrantInput, 'assertAuthorized' | 'requestId'> = {
    callerAddress: formatAgentAddress({ agentId: callerId, machine }), machine,
    recipient: { agentId: '__app__', projectPath: '__app__' },
    action: 'project.read', target: { kind: 'project', projectPath: project.path }, toolName: 'list_projects',
    args: { operationId, epoch, projectId: project.id },
    details: `Read the registered project ${project.name} on this computer for this catalog operation.`,
  };
  let pendingId: string | undefined;
  let consumed = false;
  const refused = (code: 'approval_changed' | 'approval_expired', reason: string): RemoteGrantOutcome => ({ status: 'refused', code, reason });
  return {
    async check(requestId?: string): Promise<RemoteGrantOutcome> {
      assertAuthorized();
      if (consumed) return refused('approval_expired', 'This read approval was already used.');
      if (requestId !== pendingId) return refused('approval_changed', 'Use the original request ID for this exact read.');
      const outcome = await authorize({ ...structuredClone(exact), assertAuthorized, ...(requestId && { requestId }) });
      assertAuthorized();
      if (outcome.status === 'needs_approval') pendingId = outcome.requestId;
      if (outcome.status === 'allow') consumed = true;
      return outcome;
    },
  };
}
