/**
 * MBP-owned enablement wiring for the Azure Voice Live backend (#5194).
 *
 * Keeps the Mini's azure-voice-live-backend.ts untouched while enforcing:
 * - Gating: config returns null unless both voiceDispatcher and voiceAzureLive are on.
 * - Voices: exposes ONLY the default AvaNeural and MAI Harper (MAI-Voice-2-Flash),
 *   verbatim from AZURE_VOICE_LIVE_VOICES.
 * - Auth: injected Entra credential only via Azure CLI v2
 *   (`az account get-access-token --scope https://ai.azure.com/.default --output json`,
 *   plus `--tenant` for a chosen resource's tenant) with binary resolution through Clubhouse's existing PATH/shell helpers.
 *   NO API keys anywhere; tokens stay strictly in main memory, wrapped in
 *   AzureVoiceCredential.entraToken, never logged, stored, or sent over IPC.
 * - Pricing: explicit pricingMode `'token'` with null per-minute rates (never $0 or free).
 * - Approvals: `supportsVoiceApprovals: false` (spoken approvals disabled).
 * - Data channel: per-call port from voice-data-port.ts bound to sender, window, session
 *   and media offer; fails closed (`not_supported`) without a desktop port (including
 *   phone v1 offers) BEFORE any credential is requested.
 */
import {
  AZURE_VOICE_LIVE_DEFAULT_MODEL,
  normalizeAzureVoiceEndpoint,
  resolveVoice,
  type VoiceAzureAuthStatus,
  type VoiceBackendInfo,
  type VoiceMediaOffer,
  type VoiceOption,
} from '../../../shared/voice';
import { azureLoginCommand } from '../../../shared/voice-azure-resource';
import { appLog } from '../log-service';
import { fetchAzureCliAccessToken } from '../../util/azure-cli-token';
import type { VoiceBackend, VoiceBackendSession, VoiceSessionSettings } from './backend';
import {
  AZURE_VOICE_LIVE_BILLING,
  AZURE_VOICE_LIVE_FACTS,
  AZURE_VOICE_LIVE_VOICES,
  AzureVoiceCredential,
  AzureVoiceLiveError,
  createAzureVoiceLiveBackend,
  type AzureVoiceLiveConfig,
  type AzureVoiceLiveDataChannel,
  type AzureVoiceLiveOwnerFields,
} from './azure-voice-live-backend';
import { isVoiceAzureEnabled } from './voice-credentials';
import { readVoiceChoices } from './voice-settings';
import { attachVoiceDataPort } from './voice-data-port';

const NS = 'voice:azure';

/** Only the default AvaNeural and MAI Harper (MAI-Voice-2-Flash), as defined by the backend. */
const ALLOWED_AZURE_VOICE_IDS: ReadonlySet<string> = new Set([
  'en-US-AvaNeural',
  'en-US-Harper:MAI-Voice-2-Flash',
]);

export const ENABLED_AZURE_VOICES: readonly VoiceOption[] = Object.freeze(
  AZURE_VOICE_LIVE_VOICES.filter((v) => ALLOWED_AZURE_VOICE_IDS.has(v.id)),
);

const AZURE_OWNER_FIELDS: AzureVoiceLiveOwnerFields = Object.freeze({
  keySource: Object.freeze({ source: 'entra' as const, command: 'az login' }),
  pricingMode: 'token' as const,
  activePerMin: null,
  standbyPerMin: null,
  pricingSource: AZURE_VOICE_LIVE_BILLING.source,
  standbyAfterS: 0,
  supportsVoiceApprovals: false,
  requiresDataChannel: true,
});

/** Current validated Azure config from non-secret settings, or null when disabled or unset. */
export function readAzureVoiceConfig(): AzureVoiceLiveConfig | null {
  if (!isVoiceAzureEnabled()) return null;
  const endpoint = normalizeAzureVoiceEndpoint(readVoiceChoices().azureEndpoint ?? '');
  if (!endpoint) return null;
  return { endpoint, model: AZURE_VOICE_LIVE_DEFAULT_MODEL };
}

/** Injectable credential provider for tests; production uses Azure CLI. */
type CredentialProvider = () => Promise<AzureVoiceCredential | null>;
let credentialOverride: CredentialProvider | undefined;

/** Last observed non-secret Azure CLI / Entra auth state. Never holds a token. */
let observedAuthStatus: VoiceAzureAuthStatus | undefined;

export function _setAzureCredentialProviderForTesting(provider?: CredentialProvider): void {
  credentialOverride = provider;
}

/** Drop what was last observed, e.g. when the chosen tenant changes. */
export function forgetObservedAzureAuthStatus(): void {
  observedAuthStatus = undefined;
}

export function getObservedAzureAuthStatus(): VoiceAzureAuthStatus | undefined {
  return observedAuthStatus;
}

/**
 * Resolve an Entra credential from the person's existing Azure CLI sign-in.
 * Never reads or returns API keys; never logs or persists token text.
 */
export async function resolveAzureEntraCredential(): Promise<AzureVoiceCredential | null> {
  if (!isVoiceAzureEnabled()) return null;
  if (credentialOverride) {
    const cred = await credentialOverride();
    observedAuthStatus = cred ? 'ready' : 'sign_in_required';
    return cred;
  }
  const tenantId = readVoiceChoices().azureResource?.tenantId;
  const result = await fetchAzureCliAccessToken(tenantId ? { tenantId } : {});
  if (result.ok === false) {
    observedAuthStatus = result.code === 'not_found' ? 'cli_missing' : 'sign_in_required';
    appLog(NS, 'warn', 'Azure Entra token unavailable', { meta: { code: result.code } });
    return null;
  }
  try {
    const cred = AzureVoiceCredential.entraToken(result.token);
    observedAuthStatus = 'ready';
    return cred;
  } catch {
    // telemetry-exempt: fixed message only; token text is never logged.
    observedAuthStatus = 'sign_in_required';
    appLog(NS, 'warn', 'Azure Entra token rejected as unusable');
    return null;
  }
}

/** Explicit sign-in check (triggered only on user action): discards the token immediately. */
export async function checkAzureEntraSignIn(): Promise<VoiceAzureAuthStatus> {
  if (!isVoiceAzureEnabled()) return 'sign_in_required';
  const cred = await resolveAzureEntraCredential();
  if (cred) return 'ready';
  return observedAuthStatus ?? 'sign_in_required';
}

function resolveDataChannel(media: VoiceMediaOffer): AzureVoiceLiveDataChannel | null {
  if (!media.dataPortId) return null;
  return attachVoiceDataPort(media.dataPortId, media.offerSdp);
}

const innerBackend = createAzureVoiceLiveBackend({
  ownerFields: AZURE_OWNER_FIELDS,
  config: readAzureVoiceConfig,
  credential: resolveAzureEntraCredential,
  dataChannel: resolveDataChannel,
  log: (level, message, meta) => {
    appLog(NS, level, message, meta ? { meta } : undefined);
  },
});

const FILTERED_AZURE_INFO: VoiceBackendInfo = Object.freeze({
  ...AZURE_OWNER_FIELDS,
  ...AZURE_VOICE_LIVE_FACTS,
  voices: ENABLED_AZURE_VOICES,
  defaultVoice: 'en-US-AvaNeural',
  supportsVoiceApprovals: false,
  requiresDataChannel: true,
});

/** What to do about a missing sign-in, for the tenant the token is requested for. */
function azureSignInMessage(): string {
  if (observedAuthStatus === 'cli_missing') return 'Azure CLI (az) was not found on this computer. Install it, then try again.';
  const tenantId = readVoiceChoices().azureResource?.tenantId;
  return tenantId
    ? `Azure CLI has no usable session for this resource’s tenant. Run ${azureLoginCommand(tenantId)}, then try again.`
    : 'Azure CLI isn’t signed in. Run az login, then try again.';
}

/** MBP-owned Azure Voice Live VoiceBackend wrapper with restricted voice set and Entra-only auth. */
export const azureVoiceLiveBackend: VoiceBackend = Object.freeze({
  info: FILTERED_AZURE_INFO,
  async create(media: VoiceMediaOffer, settings: VoiceSessionSettings): Promise<VoiceBackendSession> {
    const voice = resolveVoice(FILTERED_AZURE_INFO, settings.voice);
    try {
      return await innerBackend.create(media, { ...settings, voice });
    } catch (err) {
      if (err instanceof AzureVoiceLiveError && err.code === 'no_key') throw new AzureVoiceLiveError('no_key', azureSignInMessage());
      throw err;
    }
  },
});
