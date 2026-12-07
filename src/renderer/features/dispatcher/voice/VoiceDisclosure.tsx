import { useId } from 'react';
import { Button } from '../../../components/Button';
import { Modal } from '../../../components/Modal';
import {
  VOICE_CAP_DEFAULTS, VOICE_KEY_ENV_NAME, VOICE_RATE_ACTIVE_PER_MIN, VOICE_RATE_STANDBY_PER_MIN,
} from '../../../../shared/voice';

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
 * substance. The microphone is asked for only after Start voice; Cancel asks
 * for nothing.
 */
export function VoiceDisclosure({ open, onAccept, onCancel }: { open: boolean; onAccept: () => void; onCancel: () => void }) {
  const bodyId = useId();
  const l = VOICE_CAP_DEFAULTS;
  return (
    <Modal
      open={open}
      onClose={onCancel}
      title="Before you talk to the Dispatcher"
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
        <li>Your voice goes to OpenAI, which hears it and speaks the Dispatcher&apos;s replies. What you say also shows in the Dispatcher chat.</li>
        <li>Voice uses {VOICE_KEY_ENV_NAME} from your environment, so OpenAI bills that key&apos;s account.</li>
        <li>
          It costs about {dollars(VOICE_RATE_ACTIVE_PER_MIN)} a minute while you talk and {dollars(VOICE_RATE_STANDBY_PER_MIN)} a minute while it waits.
          A call stops after {l.sessionMinutes} minutes or {dollars(l.sessionDollars)}, and voice stops for the day after {l.dayMinutes} minutes or {dollars(l.dayDollars)}.
        </li>
        <li>Voice never answers approvals or permission requests. Those wait for you in Clubhouse.</li>
      </ul>
    </Modal>
  );
}
