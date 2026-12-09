/**
 * The person's voice choices, set in Dispatcher settings: which provider the
 * next call uses, and a voice for each provider. Saved as ids only, in a JSON
 * file under userData. A provider or voice this build no longer offers is
 * kept on disk but never used: voice-backends.ts falls back to the first
 * available provider and that provider's default voice.
 */
import { createSettingsStore } from '../settings-store';
import { normalizeAzureVoiceEndpoint } from '../../../shared/voice';
import { isAzureGuid, parseAzureResourceId, type AzureVoiceResourceRef } from '../../../shared/voice-azure-resource';

export interface VoiceChoices {
  /** The chosen provider's id, or '' for none chosen. */
  provider: string;
  /** Provider id → chosen voice id. */
  voices: Record<string, string>;
  /** Non-secret Azure Foundry resource endpoint (`https://<resource>.<host>`), or '' when unset. */
  azureEndpoint?: string;
  /** The chosen Azure resource and its tenant, when `azureEndpoint` came from one. IDs only. */
  azureResource?: AzureVoiceResourceRef;
}

const PROVIDER_TOKEN = /^[a-z0-9_-]{1,64}$/;
const VOICE_TOKEN = /^[A-Za-z0-9_:-]{1,64}$/;
const MAX_PROVIDERS = 16;

function cleanResource(raw: unknown): AzureVoiceResourceRef | null {
  const { resourceId, tenantId } = (raw ?? {}) as { resourceId?: unknown; tenantId?: unknown };
  const parsed = parseAzureResourceId(resourceId);
  return parsed && isAzureGuid(tenantId) ? { resourceId: parsed.resourceId, tenantId: tenantId.toLowerCase() } : null;
}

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
  // A resource is only meaningful with the endpoint derived from it.
  const resource = normalizedEndpoint ? cleanResource(raw.azureResource) : null;
  return {
    provider,
    voices: Object.fromEntries(kept),
    ...(normalizedEndpoint ? { azureEndpoint: normalizedEndpoint } : {}),
    ...(resource ? { azureResource: resource } : {}),
  };
}

/** The saved voice for one provider, if any. */
export function savedVoiceFor(choices: VoiceChoices, providerId: string): string | undefined {
  const found = Object.entries(choices.voices).find(([id]) => id === providerId);
  if (!found) return undefined;
  const [, voice] = found;
  return voice;
}

// A person's choices, so changes go to the settings audit (ids and validated host only; never a key or token).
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
    ...(saved.azureResource ? { azureResource: { ...saved.azureResource } } : {}),
  };
}

/** Save a provider choice, and that provider's voice when given. Ids only; checked by the caller against what's offered. */
export async function saveVoiceChoice(provider: string, voice?: string): Promise<VoiceChoices> {
  const current = readVoiceChoices();
  const others = Object.entries(current.voices).filter(([id]) => id !== provider);
  const next = clean({
    provider,
    voices: voice === undefined ? current.voices : Object.fromEntries([...others, [provider, voice]]),
    ...(current.azureEndpoint ? { azureEndpoint: current.azureEndpoint } : {}),
    ...(current.azureResource ? { azureResource: current.azureResource } : {}),
  });
  await disk().save(next);
  return next;
}

/** Save the validated non-secret Azure Foundry resource endpoint (or clear it with ''). */
export async function saveAzureVoiceEndpoint(endpoint: string): Promise<VoiceChoices> {
  const trimmed = endpoint.trim();
  const normalized = trimmed === '' ? '' : normalizeAzureVoiceEndpoint(trimmed);
  if (trimmed !== '' && !normalized) {
    throw new Error('Enter a valid https Azure Foundry resource endpoint (e.g. https://<your-resource>.cognitiveservices.azure.com).');
  }
  const current = readVoiceChoices();
  const next = clean({
    provider: current.provider,
    voices: current.voices,
    ...(normalized ? { azureEndpoint: normalized } : {}),
    // A different endpoint typed by hand is no longer the chosen resource's.
    ...(current.azureResource && normalized === current.azureEndpoint ? { azureResource: current.azureResource } : {}),
  });
  await disk().save(next);
  return next;
}

/**
 * Save the chosen Azure resource with its derived endpoint, already checked
 * with Azure by the caller. Null stops using a resource and keeps the endpoint.
 */
export async function saveAzureVoiceResource(
  choice: { resource: AzureVoiceResourceRef; endpoint: string } | null,
): Promise<VoiceChoices> {
  const current = readVoiceChoices();
  const endpoint = choice ? choice.endpoint : current.azureEndpoint;
  const next = clean({
    provider: current.provider,
    voices: current.voices,
    ...(endpoint ? { azureEndpoint: endpoint } : {}),
    ...(choice ? { azureResource: choice.resource } : {}),
  });
  await disk().save(next);
  return next;
}

/** For tests: forget the cached store. */
export function _resetVoiceSettingsForTesting(): void {
  store = undefined;
}
