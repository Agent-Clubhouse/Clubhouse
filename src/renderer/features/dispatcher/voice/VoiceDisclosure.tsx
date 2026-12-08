import { useId } from 'react';
import { Button } from '../../../components/Button';
import { Modal } from '../../../components/Modal';
import {
  VOICE_BACKEND,
  VOICE_STANDBY_END_MINUTES,
  buildVoiceDisclosureBullets,
  type VoiceDisclosureBinding,
  type VoiceDisclosurePrompt,
} from '../../../../shared/voice';
import type { RemoteVoicePeer } from '../../../../shared/voice-remote';

/** Whether the person accepted the disclosure, and recording that they did. Main keeps it. */
export interface VoiceDisclosureStore {
  isAccepted(): Promise<boolean>;
  /** Provider-aware disclosure prompt and consent binding challenge. */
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

/** Paired-device (caller) disclosure store: always checks and records GPT-Live v2 consent, whatever provider is selected locally. */
export function browserPairedVoiceDisclosure(): VoiceDisclosureStore {
  return {
    isAccepted: () => window.clubhouse.voice.isDisclosureAccepted('gpt-live'),
    accept: () => window.clubhouse.voice.acceptDisclosure('gpt-live'),
  };
}

const dollars = (n: number) => `$${n.toFixed(2)}`;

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
 * Provider-aware disclosure modal: shown before the first voice call for a
 * provider, and again whenever that provider's notice or intended host changes.
 * The microphone is asked for only after Start voice; Cancel asks for nothing.
 *
 * For a call to another paired computer (`host`), the audio and key lines say
 * whose: that computer brokers the call with its own key, which never leaves it.
 */
export function VoiceDisclosure({
  open,
  prompt,
  host,
  onAccept,
  onCancel,
}: {
  open: boolean;
  prompt?: VoiceDisclosurePrompt | null;
  host?: RemoteVoicePeer;
  onAccept: () => void;
  onCancel: () => void;
}) {
  const bodyId = useId();
  const b = VOICE_BACKEND;
  const quietBeforeStandby = b.standbyAfterS === 60 ? 'a minute' : `${b.standbyAfterS} seconds`;
  const bullets = prompt?.bullets?.length ? prompt.bullets : defaultBullets();
  const title = host
    ? `Before you call ${host.name}`
    : prompt?.providerLabel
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
        {host ? (
          <>
            <li>Your voice goes to {b.audioRecipient}, which hears it and speaks {host.name}&apos;s replies. What you say also shows in {host.name}&apos;s chat on {host.computer}.</li>
            <li>The call uses {host.computer}&apos;s own {b.keySource.name}, so {b.provider} bills that key&apos;s account. The key stays on {host.computer}.</li>
            <li>
              A call costs about {dollars(b.activePerMin ?? 0)} a minute while it is active, dropping to {dollars(b.standbyPerMin ?? 0)} a minute
              after {quietBeforeStandby} of quiet. A call ends after {VOICE_STANDBY_END_MINUTES} quiet minutes.
            </li>
            <li>Voice never answers approvals or permission requests. Those wait for you in Clubhouse.</li>
          </>
        ) : (
          bullets.map((line, i) => <li key={i}>{line}</li>)
        )}
      </ul>
    </Modal>
  );
}
