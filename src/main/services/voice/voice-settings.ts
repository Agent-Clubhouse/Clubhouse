/**
 * The person's voice choices, set in Dispatcher settings: which provider the
 * next call uses, a voice for each provider, and nonsecret Azure configuration.
 * Saved in a JSON file under userData. A provider or voice this build no longer offers is
 * kept on disk but never used: voice-backends.ts falls back to the first
 * available provider and that provider's default voice.
 */
import { createSettingsStore } from '../settings-store';
import { cleanPerProvider, isProviderId, withProvider } from './per-provider';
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

const VOICE_TOKEN = /^[A-Za-z0-9_:-]{1,64}$/;

function clean(raw: Record<string, unknown>): VoiceChoices {
  const normalizedEndpoint = typeof raw.azureEndpoint === 'string' ? normalizeAzureVoiceEndpoint(raw.azureEndpoint) : null;
  const tenantId = normalizeAzureTenantId(raw.azureTenantId);
  const choiceVersion = typeof raw.providerChoiceVersion === 'number' && Number.isInteger(raw.providerChoiceVersion) && raw.providerChoiceVersion > 0
    ? raw.providerChoiceVersion : 0;
  return {
    provider: isProviderId(raw.provider) ? raw.provider : '',
    voices: cleanPerProvider(raw.voices, (voice) => (typeof voice === 'string' && VOICE_TOKEN.test(voice) ? voice : null)),
    ...(normalizedEndpoint ? { azureEndpoint: normalizedEndpoint } : {}),
    ...(tenantId ? { azureTenantId: tenantId } : {}),
    ...(choiceVersion ? { providerChoiceVersion: choiceVersion } : {}),
  };
}

// Audit records field changes, never endpoint/tenant values or credentials.
const makeStore = () => createSettingsStore<VoiceChoices>('voice-settings.json', { provider: '', voices: {} }, clean, { audit: { key: 'voice' } });
let store: ReturnType<typeof makeStore> | undefined;
function disk() {
  return store ??= makeStore();
}

export function readVoiceChoices(): VoiceChoices {
  const saved = disk().get();
  return { ...saved, voices: { ...saved.voices } };
}

/** Validate configuration before saving the choices and configuration together in one store write: nothing is saved if either is invalid. */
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
  const next = clean({
    provider,
    voices: update.voice === undefined ? current.voices : withProvider(current.voices, provider, update.voice),
    azureEndpoint: normalized,
    azureTenantId: tenant,
    // A provider given now is a fresh pick; otherwise the saved marker (if any) is kept as is.
    providerChoiceVersion: update.provider !== undefined ? PROVIDER_CHOICE_VERSION : current.providerChoiceVersion,
  });
  await disk().save(next);
  return next;
}

/** For tests: forget the cached store. */
export function _resetVoiceSettingsForTesting(): void {
  store = undefined;
}
