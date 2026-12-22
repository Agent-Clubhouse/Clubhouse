import { isAgentInstructionsText, isAgentInstructionsView, type AgentInstructionsAdmission, type AgentInstructionsReceipt, type AgentInstructionsTarget, type LocalAgentInstructionsView } from '../../../shared/remote-agent-instructions';
import { RemoteFileField, useRemoteAgentScope, type RemoteAgentEditorProps, type RemoteDraftProps, type RemoteDraftSource, type RemoteFileFieldProps, type RemoteFileKind, type RemoteFilePort } from './RemoteFileEditor';
import { RemoteTextDraft } from './RemoteTextDraft';

export type RemoteInstructionsSource = RemoteDraftSource;
export function RemoteAgentInstructionsDraft(props: RemoteDraftProps<RemoteInstructionsSource>) {
  return <RemoteTextDraft {...props} id="remote-agent-instructions" label="Instructions" noun="instructions" text="Instructions" isText={isAgentInstructionsText} />;
}

export type AgentInstructionsPort = RemoteFilePort<AgentInstructionsTarget, LocalAgentInstructionsView, AgentInstructionsAdmission, AgentInstructionsReceipt>;
const instructions: RemoteFileKind<AgentInstructionsTarget, LocalAgentInstructionsView, AgentInstructionsAdmission, AgentInstructionsReceipt> = {
  port: {
    read: (host, target) => window.clubhouse.annexClient.agentInstructionsRead(host, target),
    review: (host, change) => window.clubhouse.annexClient.agentInstructionsReview(host, change),
    submit: (host, target, admission) => window.clubhouse.annexClient.agentInstructionsSubmit(host, target, admission),
    status: (host, target, operation) => window.clubhouse.annexClient.agentInstructionsOutcome(host, target, operation),
  },
  noun: 'instructions', title: 'Instructions on the host', differ: 'differ',
  reading: 'Reading complete instructions from the host…',
  unavailable: 'Complete instructions are unavailable for this host or agent. Only existing files owned by ordinary agents can be edited here.',
  isView: isAgentInstructionsView, Draft: RemoteAgentInstructionsDraft,
  readFailure: (_code, again) => again ? 'Instructions could not be read again. Your draft is still here.' : undefined,
};
export const AgentInstructionsField = (props: RemoteFileFieldProps<AgentInstructionsTarget, AgentInstructionsPort>) => <RemoteFileField {...props} kind={instructions} />;

export function RemoteAgentInstructions({ agent, ...page }: RemoteAgentEditorProps) {
  const scope = useRemoteAgentScope(agent);
  return scope ? <AgentInstructionsField {...scope} {...page} /> : null;
}
