/**
 * The person's voice choices, set in Dispatcher settings: which provider the
 * next call uses, a voice for each provider, and nonsecret Azure configuration.
 * Saved in a JSON file under userData. A provider or voice this build no longer offers is
 * kept on disk but never used: voice-backends.ts falls back to the first
 * available provider and that provider's default voice.
 */
import { createSettingsStore } from '../settings-store';
import { normalizeAzureTenantId, normalizeAzureVoiceEndpoint } from '../../../shared/voice';

export interface VoiceChoices {
  /** The chosen provider's id, or '' for none chosen. */
  provider: string;
  /** Provider id → chosen voice id. */
  voices: Record<string, string>;
  /** Non-secret Azure Foundry resource endpoint (`https://<resource>.<host>`), or '' when unset. */
  azureEndpoint?: string;
  /** Optional tenant ID (GUID) the Azure token is requested for. */
  azureTenantId?: string;
  /**
   * Set to PROVIDER_CHOICE_VERSION when the person picks a provider in v1.0 or
   * later. Without it, an Azure choice made in preview doesn't count on a host
   * that turned the old Azure switch off (voice-backends.ts).
   */
  providerChoiceVersion?: number;
}

/** Marks a provider choice made since Azure Voice Live left Experimental (v1.0). */
export const PROVIDER_CHOICE_VERSION = 1;

export interface VoiceChoicesUpdate {
  provider?: string;
  voice?: string;
  /** Omitted preserves the saved value; '' clears it. */
  azureEndpoint?: string;
  /** Omitted preserves the saved value; '' clears it. */
  azureTenantId?: string;
}

const PROVIDER_TOKEN = /^[a-z0-9_-]{1,64}$/;
const VOICE_TOKEN = /^[A-Za-z0-9_:-]{1,64}$/;
const MAX_PROVIDERS = 16;

function clean(raw: Record<string, unknown>): VoiceChoices {
  const provider = typeof raw.provider === 'string' && PROVIDER_TOKEN.test(raw.provider) ? raw.provider : '';
  // Built from entries, never by computed key: voice code reads and writes members by name only.
  const kept: Array<[string, string]> = [];
  if (raw.voices && typeof raw.voices === 'object' && !Array.isArray(raw.voices)) {
    for (const [id, voice] of Object.entries(raw.voices as Record<string, unknown>).slice(0, MAX_PROVIDERS)) {
      if (PROVIDER_TOKEN.test(id) && typeof voice === 'string' && VOICE_TOKEN.test(voice)) kept.push([id, voice]);
    }
  }
  const normalizedEndpoint = typeof raw.azureEndpoint === 'string' ? normalizeAzureVoiceEndpoint(raw.azureEndpoint) : null;
  const tenantId = normalizeAzureTenantId(raw.azureTenantId);
  const choiceVersion = typeof raw.providerChoiceVersion === 'number' && Number.isInteger(raw.providerChoiceVersion) && raw.providerChoiceVersion > 0
    ? raw.providerChoiceVersion : 0;
  return {
    provider,
    voices: Object.fromEntries(kept),
    ...(normalizedEndpoint ? { azureEndpoint: normalizedEndpoint } : {}),
    ...(tenantId ? { azureTenantId: tenantId } : {}),
    ...(choiceVersion ? { providerChoiceVersion: choiceVersion } : {}),
  };
}

/** The saved voice for one provider, if any. */
export function savedVoiceFor(choices: VoiceChoices, providerId: string): string | undefined {
  const found = Object.entries(choices.voices).find(([id]) => id === providerId);
  if (!found) return undefined;
  const [, voice] = found;
  return voice;
}

// Audit records field changes, never endpoint/tenant values or credentials.
const makeStore = () => createSettingsStore<VoiceChoices>('voice-settings.json', { provider: '', voices: {} }, clean, { audit: { key: 'voice' } });
let store: ReturnType<typeof makeStore> | undefined;
function disk() {
  return store ??= makeStore();
}

export function readVoiceChoices(): VoiceChoices {
  const saved = disk().get();
  return {
    provider: saved.provider,
    voices: { ...saved.voices },
    ...(saved.azureEndpoint ? { azureEndpoint: saved.azureEndpoint } : {}),
    ...(saved.azureTenantId ? { azureTenantId: saved.azureTenantId } : {}),
    ...(saved.providerChoiceVersion ? { providerChoiceVersion: saved.providerChoiceVersion } : {}),
  };
}

/** Save a provider choice, and that provider's voice when given. Ids only; checked by the caller against what's offered. */
export async function saveVoiceChoice(provider: string, voice?: string): Promise<VoiceChoices> {
  return saveVoiceChoices({ provider, voice });
}

/**
 * Save the validated non-secret Azure Foundry resource endpoint (or clear it
 * with ''), and the tenant ID when given ('' clears it). Nothing is saved if
 * either is invalid.
 */
export async function saveAzureVoiceEndpoint(endpoint: string, tenantId?: string): Promise<VoiceChoices> {
  return saveVoiceChoices({ azureEndpoint: endpoint, azureTenantId: tenantId });
}

/** Validate configuration before saving the choices and configuration together in one store write. */
export async function saveVoiceChoices(update: VoiceChoicesUpdate): Promise<VoiceChoices> {
  const current = readVoiceChoices();
  const trimmed = (update.azureEndpoint ?? current.azureEndpoint ?? '').trim();
  const normalized = trimmed === '' ? '' : normalizeAzureVoiceEndpoint(trimmed);
  if (trimmed !== '' && !normalized) {
    throw new Error('Enter a valid https Azure Foundry resource endpoint (e.g. https://<your-resource>.cognitiveservices.azure.com).');
  }
  const tenant = update.azureTenantId === undefined ? current.azureTenantId ?? '' : normalizeAzureTenantId(update.azureTenantId);
  if (tenant === null) {
    throw new Error('Enter the tenant ID as a GUID (00000000-0000-0000-0000-000000000000), or leave it empty.');
  }
  const provider = update.provider ?? current.provider;
  const others = Object.entries(current.voices).filter(([id]) => id !== provider);
  // A provider given now is a fresh pick; otherwise the saved marker (if any) is kept as is.
  const choiceVersion = update.provider !== undefined ? PROVIDER_CHOICE_VERSION : current.providerChoiceVersion;
  const next = clean({
    provider,
    voices: update.voice === undefined ? current.voices : Object.fromEntries([...others, [provider, update.voice]]),
    ...(normalized ? { azureEndpoint: normalized } : {}),
    ...(tenant ? { azureTenantId: tenant } : {}),
    ...(choiceVersion ? { providerChoiceVersion: choiceVersion } : {}),
  });
  await disk().save(next);
  return next;
}

/** For tests: forget the cached store. */
export function _resetVoiceSettingsForTesting(): void {
  store = undefined;
}
