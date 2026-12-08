/**
 * Which voice backend this build uses. The one place a backend is chosen:
 * the session service asks here and knows the result only as a VoiceBackend.
 * GPT-Live is the only one today; another family, or one that runs offline,
 * is added to AVAILABLE here and nowhere else in the service or the bridge.
 * A provider that isn't built isn't listed.
 *
 * The person's choice of provider and voice (voice-settings.ts) picks among
 * the available ones. A choice this build no longer offers falls back to the
 * first available provider, and a voice it no longer offers to that
 * provider's default.
 */
import { resolveVoice, type VoiceBackendInfo, type VoiceChoiceUpdate, type VoiceSettingsState } from '../../../shared/voice';
import type { VoiceBackend } from './backend';
import { gptLiveBackend } from './gpt-live-backend';
import { readVoiceChoices, savedVoiceFor, saveVoiceChoice } from './voice-settings';
import { getVoiceKeyStatus, isVoiceEnabled } from './voice-credentials';
import { isVoiceDisclosureAccepted } from './disclosure';

const AVAILABLE: readonly VoiceBackend[] = Object.freeze([gptLiveBackend]);

/** The backends this build can use, in the order settings lists them. */
export function availableVoiceBackends(): readonly VoiceBackend[] {
  return AVAILABLE;
}

/** The chosen backend if it is available, otherwise the first available one. */
export function selectedVoiceBackend(): VoiceBackend {
  const chosen = readVoiceChoices().provider;
  return AVAILABLE.find((b) => b.info.id === chosen) ?? AVAILABLE[0];
}

/** The voice a new session with this backend uses: the saved choice if still offered, otherwise its default. */
export function selectedVoice(info: Pick<VoiceBackendInfo, 'id' | 'voices' | 'defaultVoice'>): string {
  return resolveVoice(info, savedVoiceFor(readVoiceChoices(), info.id));
}

/** Voice in Dispatcher settings: the flag, the disclosure, and each available provider with its key and voices. */
export function voiceSettingsState(): VoiceSettingsState {
  const keyStatus = getVoiceKeyStatus();
  return {
    enabled: isVoiceEnabled(),
    disclosureAccepted: isVoiceDisclosureAccepted(),
    provider: selectedVoiceBackend().info.id,
    providers: AVAILABLE.map(({ info }) => ({
      id: info.id,
      label: info.label,
      provider: info.provider,
      activePerMin: info.activePerMin,
      keySource: { ...info.keySource },
      // Only the variable the credentials module reads is known; any other reads as missing.
      key: keyStatus.keySource.name === info.keySource.name ? keyStatus.key : 'missing',
      voices: info.voices,
      defaultVoice: info.defaultVoice,
      supportsPreview: Boolean(info.supportsAnnounce || info.supportsOpeningPrompt),
      voice: selectedVoice(info),
    })),
  };
}

/**
 * Save the person's choice. The provider must be available and the voice one
 * it offers; anything else is refused and nothing is saved. Applies from the
 * next session: a session's voice is fixed once it starts.
 */
export async function saveVoiceSettingsChoice(update: VoiceChoiceUpdate): Promise<VoiceSettingsState> {
  // With Voice off nothing is written: the choice waits until the person turns it on.
  if (!isVoiceEnabled()) throw new Error('Voice is turned off in Experimental settings.');
  const backend = AVAILABLE.find((b) => b.info.id === update.provider);
  if (!backend) throw new Error('That voice provider is not available.');
  if (update.voice !== undefined && !backend.info.voices.some((v) => v.id === update.voice)) {
    throw new Error(`${backend.info.label} has no voice with that name.`);
  }
  await saveVoiceChoice(update.provider, update.voice);
  return voiceSettingsState();
}
