/**
 * Voice settings the Dispatcher can read and change through MCP (#5312): this
 * computer's voice on/off, provider, voice and "Allow calls from paired
 * devices". The tools in clubhouse-mcp/tools/voice-settings-tools only ask for
 * the grant and approval; what is valid, and what is saved, is decided here.
 *
 * Nothing here reads or returns a key, token, endpoint or tenant, starts a
 * call, opens the microphone or answers an approval. Changes go through the
 * same stores and follow-ups as Settings does.
 */
import { AZURE_VOICE_LIVE_PROVIDER_ID, VOICE_DISPATCHER_FLAG, VOICE_REMOTE_CALLS_FLAG } from '../../shared/voice';
import { IPC } from '../../shared/ipc-channels';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { settingsChanged } from '../telemetry/feature-events';
import { dispatcherEnablement } from './dispatcher/dispatcher-settings';
import * as experimental from './experimental-settings';
import { isPreviewEligible } from './preview-eligible';
import { withSettingsSurface } from './settings-audit';
import { saveVoiceSettingsChoice, voiceSettingsState } from './voice/voice-backends';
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
  const state = voiceSettingsState();
  const selected = state.providers.find((p) => p.id === state.provider) ?? state.providers[0];
  const canTake = selected ? selected.pairedDevicesUnavailable !== true : false;
  const allowed = isRemoteVoiceCallsAllowed();
  return {
    schema_version: VOICE_CONTROL_SCHEMA_VERSION,
    enabled: isVoiceEnabled(),
    available_in_this_build: isPreviewEligible(),
    flags: { voice: flags[VOICE_DISPATCHER_FLAG] === true, azure_voice_live: flags.voiceAzureLive === true, paired_calls: flags[VOICE_REMOTE_CALLS_FLAG] === true },
    dispatcher_enabled: dispatcherEnablement().enabled,
    provider: state.provider,
    voice: selected?.voice ?? '',
    providers: state.providers.map((p) => ({
      id: p.id,
      label: p.label,
      selected: p.id === state.provider,
      voice: p.voice,
      default_voice: p.defaultVoice,
      voices: p.voices.map((v) => ({ id: v.id, label: v.label ?? v.id })),
      can_take_paired_calls: p.pairedDevicesUnavailable !== true,
      ...(p.id === AZURE_VOICE_LIVE_PROVIDER_ID && p.needsConfig ? { needs_config: true as const } : {}),
    })),
    paired_calls: { allowed, selected_provider_can_take: canTake, usable: allowed && canTake },
  };
}

export interface VoiceControlChange {
  enabled?: boolean;
  paired_calls?: boolean;
  provider?: string;
  voice?: string;
}

const CHANGE_KEYS = ['enabled', 'paired_calls', 'provider', 'voice'];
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
  for (const key of ['enabled', 'paired_calls'] as const) {
    if (args[key] !== undefined && typeof args[key] !== 'boolean') throw new VoiceControlError(`${key} must be true or false.`);
  }
  for (const key of ['provider', 'voice'] as const) {
    if (args[key] !== undefined && (typeof args[key] !== 'string' || !ID.test(args[key] as string))) {
      throw new VoiceControlError(`${key} must be an id from get_voice_settings.`);
    }
  }
  const change = args as VoiceControlChange;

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
    if ((change.provider !== undefined && change.provider !== before.provider) || voiceChange) {
      await saveVoiceSettingsChoice({ provider: providerId, ...(change.voice !== undefined ? { voice: change.voice } : {}) });
      if (providerId !== before.provider) changed.push('provider');
      if (voiceChange) changed.push('voice');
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
