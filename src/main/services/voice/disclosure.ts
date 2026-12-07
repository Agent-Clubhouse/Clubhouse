/**
 * Whether the person has read and accepted the voice disclosure: where their
 * audio goes, where the key comes from, what it costs and that voice never
 * answers an approval. Stored as one boolean for the current disclosure
 * version, and checked in main before any session starts.
 */
import { createSettingsStore } from '../settings-store';
import { VOICE_DISCLOSURE_VERSION } from '../../../shared/voice';

interface DisclosureFile {
  /** The disclosure version that was accepted; 0 when none was. */
  version: number;
  accepted: boolean;
}

let store: ReturnType<typeof createSettingsStore<DisclosureFile>> | undefined;
function disk() {
  return store ??= createSettingsStore<DisclosureFile>('voice-disclosure.json', { version: 0, accepted: false }, (raw) => ({
    version: typeof raw.version === 'number' && Number.isInteger(raw.version) ? raw.version : 0,
    accepted: raw.accepted === true,
  }));
}

/** Accepted for the disclosure text in this build. */
export function isVoiceDisclosureAccepted(): boolean {
  const saved = disk().get();
  return saved.accepted && saved.version === VOICE_DISCLOSURE_VERSION;
}

/** The person accepted the disclosure in the window. */
export async function acceptVoiceDisclosure(): Promise<void> {
  await disk().save({ version: VOICE_DISCLOSURE_VERSION, accepted: true });
}

/** For tests: forget the cached store. */
export function _resetVoiceDisclosureForTesting(): void {
  store = undefined;
}
