/**
 * Voice settings the Dispatcher can read and change through MCP (#5312): this
 * computer's voice on/off, provider, voice, nonsecret Azure configuration and
 * "Allow calls from paired devices". The tools in clubhouse-mcp/tools/voice-settings-tools only ask for
 * the grant and approval; what is valid, and what is saved, is decided here.
 *
 * Nothing here reads or returns a key or token, starts a call, opens the
 * microphone or answers an approval. Endpoint/tenant readback is status only.
 * Changes go through the same stores and follow-ups as Settings does.
 */
import { AZURE_VOICE_LIVE_PROVIDER_ID, VOICE_DISPATCHER_FLAG, VOICE_REMOTE_CALLS_FLAG, normalizeAzureTenantId, normalizeAzureVoiceEndpoint } from '../../shared/voice';
import { IPC } from '../../shared/ipc-channels';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { settingsChanged } from '../telemetry/feature-events';
import { dispatcherEnablement } from './dispatcher/dispatcher-settings';
import * as experimental from './experimental-settings';
import { isPreviewEligible } from './preview-eligible';
import { withSettingsSurface } from './settings-audit';
import { availableVoiceBackends, saveVoiceSettingsUpdate, selectedVoice, selectedVoiceBackend } from './voice/voice-backends';
import { readVoiceChoices } from './voice/voice-settings';
import { isRemoteVoiceCallsAllowed, isVoiceEnabled } from './voice/voice-credentials';

export const VOICE_CONTROL_SCHEMA_VERSION = 1;

/** A refusal whose message is fit to show the person and the Dispatcher as it is. */
export class VoiceControlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VoiceControlError';
  }
}

export interface VoiceControlProvider {
  id: string;
  label: string;
  selected: boolean;
  voice: string;
  default_voice: string;
  voices: Array<{ id: string; label: string }>;
  can_take_paired_calls: boolean;
  /** Azure Voice Live only: its endpoint isn't set yet (never the endpoint itself). */
  needs_config?: true;
  /** Nonsecret saved configuration only; not authentication or service availability. */
  azure_config?: { configured: boolean; tenant_configured: boolean };
}

export interface VoiceControlReadback {
  schema_version: typeof VOICE_CONTROL_SCHEMA_VERSION;
  /** Voice is on and this build honours it. */
  enabled: boolean;
  /** Voice is a preview feature: a build that isn't eligible reads every flag as off and refuses changes. */
  available_in_this_build: boolean;
  flags: { voice: boolean; azure_voice_live: boolean; paired_calls: boolean };
  dispatcher_enabled: boolean;
  provider: string;
  voice: string;
  providers: VoiceControlProvider[];
  paired_calls: {
    /** "Allow calls from paired devices" is on, and voice with it. */
    allowed: boolean;
    selected_provider_can_take: boolean;
    /** Allowed, and the selected provider can take them. */
    usable: boolean;
  };
}

export function readVoiceControlSettings(): VoiceControlReadback {
  const flags = experimental.getSettings();
  const selected = selectedVoiceBackend().info;
  const choices = readVoiceChoices();
  const canTake = selected.id !== AZURE_VOICE_LIVE_PROVIDER_ID;
  const allowed = isRemoteVoiceCallsAllowed();
  return {
    schema_version: VOICE_CONTROL_SCHEMA_VERSION,
    enabled: isVoiceEnabled(),
    available_in_this_build: isPreviewEligible(),
    flags: { voice: flags[VOICE_DISPATCHER_FLAG] === true, azure_voice_live: flags.voiceAzureLive === true, paired_calls: flags[VOICE_REMOTE_CALLS_FLAG] === true },
    dispatcher_enabled: dispatcherEnablement().enabled,
    provider: selected.id,
    voice: selectedVoice(selected),
    providers: availableVoiceBackends().map(({ info: p }) => ({
      id: p.id,
      label: p.label,
      selected: p.id === selected.id,
      voice: selectedVoice(p),
      default_voice: p.defaultVoice,
      voices: p.voices.map((v) => ({ id: v.id, label: v.label ?? v.id })),
      can_take_paired_calls: p.id !== AZURE_VOICE_LIVE_PROVIDER_ID,
      ...(p.id === AZURE_VOICE_LIVE_PROVIDER_ID ? {
        ...(!choices.azureEndpoint ? { needs_config: true as const } : {}),
        azure_config: { configured: !!choices.azureEndpoint, tenant_configured: !!choices.azureTenantId },
      } : {}),
    })),
    paired_calls: { allowed, selected_provider_can_take: canTake, usable: allowed && canTake },
  };
}

export interface VoiceControlChange {
  enabled?: boolean;
  paired_calls?: boolean;
  provider?: string;
  voice?: string;
  azure_endpoint?: string;
  azure_tenant_id?: string;
}

const CHANGE_KEYS = ['enabled', 'paired_calls', 'provider', 'voice', 'azure_endpoint', 'azure_tenant_id'];
const ID = /^[A-Za-z0-9_:-]{1,64}$/;

function offMessage(what: string, enabled: boolean | undefined): string {
  return enabled === false
    ? `Voice is being turned off, so ${what} can't be changed in the same call.`
    : `Voice is turned off, so ${what} can't be changed. Include enabled: true to turn it on with this change.`;
}

/**
 * Whether this change is valid for this computer as it is now, naming what to
 * fix when not. Run before asking for approval and again just before writing.
 */
export function validateVoiceControlChange(args: Record<string, unknown>): VoiceControlChange {
  const unknown = Object.keys(args).filter((key) => !CHANGE_KEYS.includes(key));
  if (unknown.length > 0) {
    throw new VoiceControlError(`update_voice_settings doesn't take ${unknown.join(', ')}. It takes ${CHANGE_KEYS.join(', ')}, and changes voice on this computer only.`);
  }
  if (!Object.keys(args).some((key) => args[key] !== undefined)) {
    throw new VoiceControlError(`Give at least one of ${CHANGE_KEYS.join(', ')}. Read the current values and choices with get_voice_settings.`);
  }
  const change: VoiceControlChange = {};
  for (const key of ['enabled', 'paired_calls'] as const) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'boolean') throw new VoiceControlError(`${key} must be true or false.`);
    change[key] = value;
  }
  for (const key of ['provider', 'voice'] as const) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !ID.test(value)) throw new VoiceControlError(`${key} must be an id from get_voice_settings.`);
    change[key] = value;
  }
  if (args.azure_endpoint !== undefined) {
    const raw = args.azure_endpoint;
    const endpoint = typeof raw === 'string' && raw.length <= 256
      ? (raw.trim() === '' ? '' : normalizeAzureVoiceEndpoint(raw))
      : null;
    if (endpoint === null) throw new VoiceControlError('azure_endpoint must be an https custom-subdomain Azure Foundry resource endpoint with no project path, credentials, query or fragment, or "" to clear it.');
    change.azure_endpoint = endpoint;
  }
  if (args.azure_tenant_id !== undefined) {
    const raw = args.azure_tenant_id;
    const tenant = typeof raw === 'string' && raw.length <= 64 ? normalizeAzureTenantId(raw) : null;
    if (tenant === null) throw new VoiceControlError('azure_tenant_id must be a tenant GUID, or "" to clear it.');
    change.azure_tenant_id = tenant;
  }

  if (!isPreviewEligible()) {
    throw new VoiceControlError('Voice is a preview feature and isn\'t available in this build, so its settings can\'t be changed.');
  }
  if (experimental.savedSettingsUnreadable()) {
    throw new VoiceControlError('Experimental settings couldn\'t be read, so nothing was changed. Open Settings > Experimental to repair them first.');
  }

  const state = readVoiceControlSettings();
  const enabledAfter = change.enabled ?? state.enabled;
  const providerId = change.provider ?? state.provider;
  const provider = state.providers.find((p) => p.id === providerId);
  if (change.azure_endpoint !== undefined || change.azure_tenant_id !== undefined) {
    if (!enabledAfter) throw new VoiceControlError(offMessage('Azure configuration', change.enabled));
    if (!state.flags.azure_voice_live) throw new VoiceControlError('Azure Voice Live is turned off. Turn it on in Settings > Experimental before changing Azure configuration.');
  }
  if (change.provider !== undefined || change.voice !== undefined) {
    if (!enabledAfter) throw new VoiceControlError(offMessage('the provider or voice', change.enabled));
  }
  if (!provider) {
    throw new VoiceControlError(`That voice provider isn't available. Available: ${state.providers.map((p) => p.id).join(', ')}.`);
  }
  if (change.voice !== undefined && !provider.voices.some((v) => v.id === change.voice)) {
    throw new VoiceControlError(`${provider.label} has no voice "${change.voice}". Its voices: ${provider.voices.map((v) => v.id).join(', ')}.`);
  }
  if (change.paired_calls === true) {
    if (!enabledAfter) throw new VoiceControlError(offMessage('paired-device calls', change.enabled));
    if (!provider.can_take_paired_calls) {
      const other = state.providers.find((p) => p.can_take_paired_calls);
      throw new VoiceControlError(`${provider.label} can't take calls from paired devices.${other ? ` Include provider: "${other.id}" to switch to a provider that can.` : ''}`);
    }
  }
  return change;
}

export interface VoiceControlResult {
  changed: string[];
  settings: VoiceControlReadback;
}

let writes: Promise<unknown> = Promise.resolve();

/** Save a change already approved. Only what differs is written, in a fixed order; one change at a time. */
export function applyVoiceControlChange(agentId: string, change: VoiceControlChange, assertAuthorized: () => void): Promise<VoiceControlResult> {
  const run = (): Promise<VoiceControlResult> => withSettingsSurface('mcp', agentId, async () => {
    assertAuthorized();
    const before = readVoiceControlSettings();
    const changed: string[] = [];
    let flagsChanged = false;
    if (change.enabled !== undefined && change.enabled !== before.flags.voice) {
      await experimental.setStoredFlag(VOICE_DISPATCHER_FLAG, change.enabled);
      changed.push('enabled');
      flagsChanged = true;
    }
    const providerId = change.provider ?? before.provider;
    const voiceChange = change.voice !== undefined && change.voice !== before.providers.find((p) => p.id === providerId)?.voice;
    const choices = readVoiceChoices();
    const endpointChange = change.azure_endpoint !== undefined && change.azure_endpoint !== (choices.azureEndpoint ?? '');
    const tenantChange = change.azure_tenant_id !== undefined && change.azure_tenant_id !== (choices.azureTenantId ?? '');
    const choiceChange = (change.provider !== undefined && change.provider !== before.provider) || voiceChange;
    if (choiceChange || endpointChange || tenantChange) {
      await saveVoiceSettingsUpdate({
        ...(choiceChange ? { provider: providerId, ...(change.voice !== undefined ? { voice: change.voice } : {}) } : {}),
        ...(endpointChange ? { azureEndpoint: change.azure_endpoint } : {}),
        ...(tenantChange ? { azureTenantId: change.azure_tenant_id } : {}),
      });
      if (providerId !== before.provider) changed.push('provider');
      if (voiceChange) changed.push('voice');
      if (endpointChange) changed.push('azure_endpoint');
      if (tenantChange) changed.push('azure_tenant_id');
    }
    if (change.paired_calls !== undefined && change.paired_calls !== before.flags.paired_calls) {
      await experimental.setStoredFlag(VOICE_REMOTE_CALLS_FLAG, change.paired_calls);
      changed.push('paired_calls');
      flagsChanged = true;
    }
    if (flagsChanged) {
      settingsChanged('experimental');
      // Loaded on use: the handler module pulls in the whole IPC layer.
      await (await import('../ipc/app-handlers')).runExperimentalSettingsFollowUps();
    } else if (changed.length > 0) {
      // Open Settings windows read the voice choices again.
      broadcastToAllWindows(IPC.VOICE.FLAG_CHANGED, isVoiceEnabled());
    }
    return { changed, settings: readVoiceControlSettings() };
  });
  const pending = writes.then(run, run);
  writes = pending.catch((): void => undefined);
  return pending;
}
