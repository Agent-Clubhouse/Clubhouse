/**
 * Which voice backends this build offers. The one place a backend is chosen:
 * the session service asks here and knows the result only as a VoiceBackend.
 *
 * - GPT-Live is always the primary backend.
 * - Azure Voice Live is registered and selectable whenever `voiceDispatcher`
 *   is on (a saved `voiceAzureLive` is ignored since v1.0). Offered is not
 *   selected: GPT-Live stays the default. With voice off, Azure appears nowhere
 *   and no Azure setting or choice can be written.
 * - Like #5222, while `voiceDispatcher` is off, saving a provider/voice choice
 *   is refused and writes nothing.
 */
import {
  AZURE_VOICE_LIVE_PROVIDER_ID,
  azureVoiceEndpointHost,
  resolveVoice,
  resolveVoicePricingMode,
  spokenApprovalsFor,
  type VoiceAzureAuthStatus,
  type VoiceAzureConfigUpdate,
  type VoiceBackendInfo,
  type VoiceChoiceUpdate,
  type VoiceSettingsState,
} from '../../../shared/voice';
import type { VoiceBackend } from './backend';
import { gptLiveBackend } from './gpt-live-backend';
import {
  _resetAzureObservedAuthStatusForTesting,
  azureVoiceLiveBackend,
  checkAzureEntraSignIn,
  forgetObservedAzureAuthStatus,
  getObservedAzureAuthStatus,
} from './azure-voice-wiring';
import { getSettings as getExperimentalSettings } from '../experimental-settings';
import { readVoiceChoices, savedVoiceFor, saveVoiceChoices, type VoiceChoicesUpdate } from './voice-settings';
import { getVoiceKeyStatus, isVoiceAzureEnabled, isVoiceEnabled, wasAzureTurnedOffInPreview } from './voice-credentials';
import {
  buildVoiceDisclosureContext,
  invalidatePendingVoiceDisclosures,
  isVoiceDisclosureAccepted,
  type VoiceDisclosureContext,
} from './disclosure';

const GPT_ONLY: readonly VoiceBackend[] = Object.freeze([gptLiveBackend]);
const WITH_AZURE: readonly VoiceBackend[] = Object.freeze([gptLiveBackend, azureVoiceLiveBackend]);

/** Cached outcome of an explicit Azure Entra sign-in check ('ready' | 'sign_in_required' | 'cli_missing'). Never holds a token. */
let lastAzureSignInCheck: VoiceAzureAuthStatus | undefined;

/** Optional test-only notice-text override per provider id, to test notice-change invalidation. */
let noticeOverrideForTesting: ((providerId: string) => readonly string[] | undefined) | undefined;

export function _setDisclosureNoticeOverrideForTesting(fn?: (providerId: string) => readonly string[] | undefined): void {
  noticeOverrideForTesting = fn;
  invalidatePendingVoiceDisclosures();
}

export function _resetAzureSignInStatusForTesting(): void {
  lastAzureSignInCheck = undefined;
  _resetAzureObservedAuthStatusForTesting();
}

/** The backends this build can use right now, in the order settings lists them. */
export function availableVoiceBackends(): readonly VoiceBackend[] {
  return isVoiceAzureEnabled() ? WITH_AZURE : GPT_ONLY;
}

/**
 * The chosen backend if it is currently available, otherwise the first available one (GPT-Live).
 * SPEND GUARD: an Azure choice saved in preview on a host that then turned the old
 * Azure switch off doesn't count (GPT-Live is used) until the person picks Azure
 * again, which records providerChoiceVersion. Neither the old flag nor the saved
 * provider is rewritten.
 */
export function selectedVoiceBackend(): VoiceBackend {
  const available = availableVoiceBackends();
  const choices = readVoiceChoices();
  const found = available.find((b) => b.info.id === choices.provider);
  if (found?.info.id === AZURE_VOICE_LIVE_PROVIDER_ID && !choices.providerChoiceVersion && wasAzureTurnedOffInPreview()) return available[0];
  return found ?? available[0];
}

/** The voice a new session with this backend uses: the saved choice if still offered, otherwise its default. */
export function selectedVoice(info: Pick<VoiceBackendInfo, 'id' | 'voices' | 'defaultVoice'>): string {
  return resolveVoice(info, savedVoiceFor(readVoiceChoices(), info.id));
}

/** Intended host for a backend, derived strictly from main's own config/constants (never secrets). */
export function intendedHostForBackend(info: Pick<VoiceBackendInfo, 'id'>): string {
  if (info.id === AZURE_VOICE_LIVE_PROVIDER_ID) {
    return azureVoiceEndpointHost(readVoiceChoices().azureEndpoint ?? '') ?? '';
  }
  return 'api.openai.com';
}

/** Current provider-aware v3 disclosure context for a specific backend. */
export function disclosureContextForBackend(info: VoiceBackendInfo): VoiceDisclosureContext {
  const isAzure = info.id === AZURE_VOICE_LIVE_PROVIDER_ID;
  const intendedHost = intendedHostForBackend(info);
  const override = noticeOverrideForTesting?.(info.id);
  return buildVoiceDisclosureContext({
    provider: info.id,
    label: info.label,
    providerOwner: info.provider,
    audioRecipient: info.audioRecipient,
    intendedHost,
    keySource: info.keySource,
    pricingMode: resolveVoicePricingMode(info),
    activePerMin: info.activePerMin,
    standbyPerMin: info.standbyPerMin,
    standbyAfterS: info.standbyAfterS,
    supportsVoiceApprovals: info.supportsVoiceApprovals,
    spokenApprovals: spokenApprovalsFor(info, getExperimentalSettings()),
    pairedDevicesUnavailable: isAzure,
  }, override);
}

/** Current disclosure context for the currently selected available backend. */
export function currentVoiceDisclosureContext(): VoiceDisclosureContext {
  return disclosureContextForBackend(selectedVoiceBackend().info);
}

/** Explicit Azure Entra sign-in check, triggered only by user action when Azure is enabled. Never stores or returns a token. */
export async function checkAzureVoiceSignInAgain(): Promise<VoiceAzureAuthStatus> {
  if (!isVoiceAzureEnabled()) return 'sign_in_required';
  lastAzureSignInCheck = await checkAzureEntraSignIn();
  return lastAzureSignInCheck;
}

/** Voice in Dispatcher settings: the flag, the disclosure for the selected provider, and each available provider. */
export function voiceSettingsState(): VoiceSettingsState {
  const enabled = isVoiceEnabled();
  const keyStatus = getVoiceKeyStatus();
  const choices = readVoiceChoices();
  const available = availableVoiceBackends();
  const selected = selectedVoiceBackend();
  const azureEndpoint = choices.azureEndpoint ?? '';
  const azureHostValid = azureVoiceEndpointHost(azureEndpoint) !== null;
  return {
    enabled,
    disclosureAccepted: isVoiceDisclosureAccepted(disclosureContextForBackend(selected.info)),
    provider: selected.info.id,
    providers: available.map(({ info }) => {
      const pricingMode = resolveVoicePricingMode(info);
      if (info.id === AZURE_VOICE_LIVE_PROVIDER_ID) {
        const authStatus: VoiceAzureAuthStatus = lastAzureSignInCheck ?? getObservedAzureAuthStatus() ?? 'ready';
        return {
          id: info.id,
          label: info.label,
          provider: info.provider,
          pricingMode,
          activePerMin: info.activePerMin,
          keySource: { ...info.keySource },
          // Entra auth is verified at call start (or on explicit check); endpoint must be valid first.
          key: azureHostValid && authStatus === 'ready' ? 'found' : 'missing',
          voices: info.voices,
          defaultVoice: info.defaultVoice,
          supportsPreview: info.supportsAnnounce,
          voice: selectedVoice(info),
          azureEndpoint,
          ...(choices.azureTenantId ? { azureTenantId: choices.azureTenantId } : {}),
          azureAuthStatus: authStatus,
          needsConfig: !azureHostValid,
          supportsSample: false,
          pairedDevicesUnavailable: true,
        };
      }
      return {
        id: info.id,
        label: info.label,
        provider: info.provider,
        pricingMode,
        activePerMin: info.activePerMin,
        keySource: { ...info.keySource },
        // Only the variable the credentials module reads is known; any other reads as missing.
        key: info.keySource.source === 'env' && keyStatus.keySource.source === 'env' && keyStatus.keySource.name === info.keySource.name
          ? keyStatus.key
          : 'missing',
        voices: info.voices,
        defaultVoice: info.defaultVoice,
        supportsPreview: info.supportsAnnounce || info.supportsOpeningPrompt === true,
        voice: selectedVoice(info),
        supportsSample: info.supportsAnnounce || info.supportsOpeningPrompt === true,
        pairedDevicesUnavailable: false,
      };
    }),
  };
}

/**
 * Save the person's choice. Voice must be enabled, the provider must be
 * available and the voice one it offers; anything else is refused and nothing
 * is saved. Applies from the next session: a session's voice is fixed once it starts.
 */
export async function saveVoiceSettingsChoice(update: VoiceChoiceUpdate): Promise<VoiceSettingsState> {
  await saveVoiceSettingsUpdate(update);
  return voiceSettingsState();
}

/** Save nonsecret choices/configuration atomically, without reading credentials or checking sign-in. */
export async function saveVoiceSettingsUpdate(update: VoiceChoicesUpdate): Promise<void> {
  // With Voice off nothing is written: the choice waits until the person turns it on.
  if (!isVoiceEnabled()) throw new Error('Voice is turned off in Dispatcher settings.');
  const previousProvider = selectedVoiceBackend().info.id;
  const provider = update.provider ?? previousProvider;
  const backend = availableVoiceBackends().find((b) => b.info.id === provider);
  if (!backend) throw new Error('That voice provider is not available.');
  if (update.voice !== undefined && !backend.info.voices.some((v) => v.id === update.voice)) {
    throw new Error(`${backend.info.label} has no voice with that name.`);
  }
  const configChanged = update.azureEndpoint !== undefined || update.azureTenantId !== undefined;
  if (configChanged && !isVoiceAzureEnabled()) throw new Error('Azure Voice Live is turned off on this computer.');
  const previousTenant = readVoiceChoices().azureTenantId;
  const saved = await saveVoiceChoices({
    ...update,
    ...((update.provider !== undefined || update.voice !== undefined) ? { provider } : {}),
  });
  if (saved.azureTenantId !== previousTenant) {
    lastAzureSignInCheck = undefined;
    forgetObservedAzureAuthStatus();
  }
  if (previousProvider !== provider || configChanged) invalidatePendingVoiceDisclosures();
}

/**
 * Save the non-secret Azure Foundry resource endpoint. Refused (writes nothing)
 * unless voiceDispatcher is on.
 */
export async function saveAzureVoiceSettingsConfig(update: VoiceAzureConfigUpdate): Promise<VoiceSettingsState> {
  if (!isVoiceAzureEnabled()) throw new Error('Azure Voice Live is turned off on this computer.');
  await saveVoiceSettingsUpdate({ azureEndpoint: update.endpoint, azureTenantId: update.tenantId });
  return voiceSettingsState();
}
