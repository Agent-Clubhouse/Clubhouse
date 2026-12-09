/**
 * "Call <Name>" on another paired computer's Dispatcher (experimental voice).
 * Shown only with the voice flag on (RemoteVoiceCallControls) and only for a
 * computer this one is paired with.
 *
 * The call screen's approval slot is everything the person can act on for that
 * computer, oldest first with a count (ComputerCallApprovals): its own pending
 * approvals through the usual remote-approval cards, its other agents' permission
 * prompts and questions, and Clubhouse's requests that name it, from the same
 * source as Needs you. Only a person's tap answers one, on that computer, under
 * its rules and grants. The voice
 * call can only say that one waits; it lives outside the voice folders so no
 * voice file names an answer path (voice-remote-boundary.test.ts).
 */
import type { Agent } from '../../../shared/types';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { Button } from '../../components/Button';
import { ComputerCallApprovals } from './VoiceCallApprovals';
import { remoteDispatcherChat } from './remoteDispatcherTarget';
import { RemoteVoiceCallControls } from './voice-remote/RemoteVoiceCallControls';

/** Who a call to `machine` is with, or null when this computer isn't paired with it. */
export function useRemoteCallPeer(machine: string | null | undefined, agentOverride?: Agent | null): { name: string; computer: string; agent: Agent | null } | null {
  const satellites = useAnnexClientStore((s) => s.satellites);
  if (!machine) return null;
  const sat = satellites.find((s) => s.fingerprint.toLowerCase() === machine.toLowerCase());
  if (!sat || sat.needsPairing) return null;
  const agent = agentOverride ?? remoteDispatcherChat(machine, satellites);
  return { name: agent?.name || 'Dispatcher', computer: sat.alias || 'another computer', agent };
}

export function RemoteDispatcherCall({ machine, agent }: { machine: string | null | undefined; agent?: Agent | null }) {
  const peer = useRemoteCallPeer(machine, agent);
  if (!machine || !peer) return null;
  return (
    <RemoteVoiceCallControls
      key={machine.toLowerCase()}
      machine={machine.toLowerCase()}
      peer={{ name: peer.name, computer: peer.computer }}
      agent={peer.agent}
      approvals={({ attention, showChat }) => <RemoteVoiceCallApprovals machine={machine} computer={peer.computer} attention={attention} onShowChat={showChat} />}
    />
  );
}

/** Everything waiting on the person for that computer, on the call screen. Answered only by a tap on a card. */
export function RemoteVoiceCallApprovals({ machine, computer, attention, onShowChat }: { machine: string; computer: string; attention: boolean; onShowChat: () => void }) {
  return (
    <div className="flex flex-col gap-2" data-testid="remote-voice-call-approvals">
      {attention && (
        <div className="flex items-center justify-between gap-3 text-sm" data-testid="remote-voice-call-attention">
          <span>{computer} is waiting on your answer. Tap it below.</span>
          <Button kind="quiet" onClick={onShowChat}>Show chat</Button>
        </div>
      )}
      <ComputerCallApprovals machine={machine} />
    </div>
  );
}
