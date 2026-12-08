/**
 * The person's voice choices, set in Dispatcher settings: which provider the
 * next call uses, and a voice for each provider. Saved as ids only, in a JSON
 * file under userData. A provider or voice this build no longer offers is
 * kept on disk but never used: voice-backends.ts falls back to the first
 * available provider and that provider's default voice.
 */
import { createSettingsStore } from '../settings-store';

export interface VoiceChoices {
  /** The chosen provider's id, or '' for none chosen. */
  provider: string;
  /** Provider id → chosen voice id. */
  voices: Record<string, string>;
}

const TOKEN = /^[a-z0-9_-]{1,64}$/;
const MAX_PROVIDERS = 16;

function clean(raw: Record<string, unknown>): VoiceChoices {
  const provider = typeof raw.provider === 'string' && TOKEN.test(raw.provider) ? raw.provider : '';
  const voices: Record<string, string> = {};
  if (raw.voices && typeof raw.voices === 'object' && !Array.isArray(raw.voices)) {
    for (const [id, voice] of Object.entries(raw.voices as Record<string, unknown>).slice(0, MAX_PROVIDERS)) {
      if (TOKEN.test(id) && typeof voice === 'string' && TOKEN.test(voice)) voices[id] = voice;
    }
  }
  return { provider, voices };
}

// A person's choices, so changes go to the settings audit (ids only; never a key).
const makeStore = () => createSettingsStore<VoiceChoices>('voice-settings.json', { provider: '', voices: {} }, clean, { audit: { key: 'voice' } });
let store: ReturnType<typeof makeStore> | undefined;
function disk() {
  return store ??= makeStore();
}

export function readVoiceChoices(): VoiceChoices {
  const saved = disk().get();
  return { provider: saved.provider, voices: { ...saved.voices } };
}

/** Save a provider choice, and that provider's voice when given. Ids only; checked by the caller against what's offered. */
export async function saveVoiceChoice(provider: string, voice?: string): Promise<VoiceChoices> {
  const current = readVoiceChoices();
  const next = clean({ provider, voices: voice === undefined ? current.voices : { ...current.voices, [provider]: voice } });
  await disk().save(next);
  return next;
}

/** For tests: forget the cached store. */
export function _resetVoiceSettingsForTesting(): void {
  store = undefined;
}
