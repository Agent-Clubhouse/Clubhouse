import { useId } from 'react';
import { Button } from '../../../components/Button';
import { Modal } from '../../../components/Modal';
import { VOICE_BACKEND, VOICE_STANDBY_END_MINUTES } from '../../../../shared/voice';
import type { RemoteVoicePeer } from '../../../../shared/voice-remote';

/** Whether the person accepted the disclosure, and recording that they did. Main keeps it. */
export interface VoiceDisclosureStore {
  isAccepted(): Promise<boolean>;
  accept(): Promise<void>;
}

export function browserVoiceDisclosure(): VoiceDisclosureStore {
  return {
    isAccepted: () => window.clubhouse.voice.isDisclosureAccepted(),
    accept: () => window.clubhouse.voice.acceptDisclosure(),
  };
}

const dollars = (n: number) => `$${n.toFixed(2)}`;

/**
 * Shown before the first voice call, and again only when its text changes in
 * substance (VOICE_DISCLOSURE_VERSION). The microphone is asked for only
 * after Start voice; Cancel asks for nothing.
 *
 * For a call to another paired computer (`host`), the audio and key lines say
 * whose: that computer brokers the call with its own key, which never leaves it.
 */
export function VoiceDisclosure({ open, onAccept, onCancel, host }: { open: boolean; onAccept: () => void; onCancel: () => void; host?: RemoteVoicePeer }) {
  const bodyId = useId();
  // Everything about the backend (who gets the audio, the key, the prices) comes from VOICE_BACKEND.
  const b = VOICE_BACKEND;
  const quietBeforeStandby = b.standbyAfterS === 60 ? 'a minute' : `${b.standbyAfterS} seconds`;
  return (
    <Modal
      open={open}
      onClose={onCancel}
      title={host ? `Before you call ${host.name}` : 'Before you talk to the Dispatcher'}
      aria-describedby={bodyId}
      width="w-[420px]"
      testId="voice-disclosure"
      footer={
        <>
          <Button kind="quiet" onClick={onCancel} data-testid="voice-disclosure-cancel">Cancel</Button>
          <Button kind="primary" onClick={onAccept} data-testid="voice-disclosure-accept">Start voice</Button>
        </>
      }
    >
      <ul id={bodyId} className="list-disc pl-4 space-y-2 text-xs text-ctp-subtext1">
        {host ? (
          <>
            <li>Your voice goes to {b.audioRecipient}, which hears it and speaks {host.name}&apos;s replies. What you say also shows in {host.name}&apos;s chat on {host.computer}.</li>
            <li>The call uses {host.computer}&apos;s own {b.keySource.name}, so {b.provider} bills that key&apos;s account. The key stays on {host.computer}.</li>
          </>
        ) : (
          <>
            <li>Your voice goes to {b.audioRecipient}, which hears it and speaks the Dispatcher&apos;s replies. What you say also shows in the Dispatcher chat.</li>
            <li>Voice uses {b.keySource.name} from your environment, so {b.provider} bills that key&apos;s account.</li>
          </>
        )}
        <li>
          A call costs about {dollars(b.activePerMin)} a minute while it is active, dropping to {dollars(b.standbyPerMin)} a minute
          after {quietBeforeStandby} of quiet. A call ends after {VOICE_STANDBY_END_MINUTES} quiet minutes.
        </li>
        <li>Voice never answers approvals or permission requests. Those wait for you in Clubhouse.</li>
      </ul>
    </Modal>
  );
}
