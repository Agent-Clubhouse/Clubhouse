/** Recipient-side writes use the same grants and Ask-first queue as local calls. */
import { authorizeRemoteGrant, remoteGrantCallerContext } from './remote-grant-approval';
import type { RemoteWriteGate } from './group-project-host';

export const remoteGroupProjectGrantGate: RemoteWriteGate = async ({ project, machine, write, address, isMember, action, approvalRequestId, assertAuthorized }) => {
  if (!isMember) return 'Only a member of this group project can do that.';
  if (!assertAuthorized) return 'The host could not verify the caller’s current authorization.';
  const toolName = `group_project.${write.write.op}`;
  const args = { write };
  const outcome = await authorizeRemoteGrant({
    callerAddress: address, machine, recipient: { agentId: '__app__', projectPath: '__app__' },
    action, target: { kind: 'group_project', groupRole: 'member', groupProjectId: project.id },
    toolName, args, details: `Change ${project.name}: ${write.write.op}.`,
    callerContext: remoteGrantCallerContext(address, toolName, args),
    assertAuthorized, requestId: approvalRequestId,
  });
  return outcome.status === 'allow' ? undefined : outcome.status === 'needs_approval' ? outcome : outcome.reason;
};
