import { useId } from 'react';
import { Button } from '../../../components/Button';
import { Modal } from '../../../components/Modal';
import {
  VOICE_BACKEND,
  buildVoiceDisclosureBullets,
  type VoiceDisclosureBinding,
  type VoiceDisclosurePrompt,
} from '../../../../shared/voice';

/** Whether the person accepted the disclosure, and recording that they did. Main keeps it. */
export interface VoiceDisclosureStore {
  isAccepted(): Promise<boolean>;
  /** Provider-aware v3 disclosure prompt and consent binding challenge. */
  getPrompt?(): Promise<VoiceDisclosurePrompt>;
  accept(binding?: VoiceDisclosureBinding): Promise<void>;
}

export function browserVoiceDisclosure(): VoiceDisclosureStore {
  return {
    isAccepted: () => window.clubhouse.voice.isDisclosureAccepted(),
    ...(typeof window.clubhouse.voice.getDisclosurePrompt === 'function'
      ? { getPrompt: () => window.clubhouse.voice.getDisclosurePrompt() }
      : {}),
    accept: (binding?: VoiceDisclosureBinding) => window.clubhouse.voice.acceptDisclosure(binding),
  };
}

function defaultBullets(): readonly string[] {
  const b = VOICE_BACKEND;
  return buildVoiceDisclosureBullets({
    provider: b.id,
    label: b.label,
    providerOwner: b.provider,
    audioRecipient: b.audioRecipient,
    intendedHost: 'api.openai.com',
    keySource: b.keySource,
    pricingMode: b.pricingMode,
    activePerMin: b.activePerMin,
    standbyPerMin: b.standbyPerMin,
    standbyAfterS: b.standbyAfterS,
    supportsVoiceApprovals: b.supportsVoiceApprovals,
  });
}

/**
 * Provider-aware v3 disclosure modal: shown before the first voice call for a
 * provider, and again whenever that provider's notice or intended host changes.
 * The microphone is asked for only after Start voice; Cancel asks for nothing.
 */
export function VoiceDisclosure({
  open,
  prompt,
  onAccept,
  onCancel,
}: {
  open: boolean;
  prompt?: VoiceDisclosurePrompt | null;
  onAccept: () => void;
  onCancel: () => void;
}) {
  const bodyId = useId();
  const bullets = prompt?.bullets?.length ? prompt.bullets : defaultBullets();
  const title = prompt?.providerLabel
    ? `Before you talk to the Dispatcher (${prompt.providerLabel})`
    : 'Before you talk to the Dispatcher';
  return (
    <Modal
      open={open}
      onClose={onCancel}
      title={title}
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
        {bullets.map((line, i) => (
          <li key={i}>{line}</li>
        ))}
      </ul>
    </Modal>
  );
}
