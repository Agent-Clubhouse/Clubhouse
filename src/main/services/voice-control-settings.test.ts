import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IPC } from '../../shared/ipc-channels';
import { AZURE_VOICE_LIVE_PROVIDER_ID, VOICE_DISPATCHER_FLAG, VOICE_REMOTE_CALLS_FLAG, type VoiceBackendInfo } from '../../shared/voice';
import { currentSettingsOrigin } from './settings-audit';

const mocks = vi.hoisted(() => ({
  getExperimentalSettings: vi.fn<() => Record<string, unknown>>(),
  savedSettingsUnreadable: vi.fn<() => boolean>(),
  setStoredFlag: vi.fn<(key: string, value: boolean) => Promise<void>>(),
  dispatcherEnablement: vi.fn<() => { enabled: boolean }>(),
  availableVoiceBackends: vi.fn<() => Array<{ info: VoiceBackendInfo }>>(),
  selectedVoiceBackend: vi.fn<() => { info: VoiceBackendInfo }>(),
  selectedVoice: vi.fn<(info: VoiceBackendInfo) => string>(),
  saveVoiceSettingsUpdate: vi.fn<(update: Record<string, unknown>) => Promise<void>>(),
  readVoiceChoices: vi.fn<() => { provider: string; voices: Record<string, string>; azureEndpoint?: string; azureTenantId?: string }>(),
  isVoiceEnabled: vi.fn<() => boolean>(),
  isRemoteVoiceCallsAllowed: vi.fn<() => boolean>(),
  settingsChanged: vi.fn<(area: string) => void>(),
  broadcastToAllWindows: vi.fn<(channel: string, ...args: unknown[]) => void>(),
  runExperimentalSettingsFollowUps: vi.fn<() => Promise<void>>(),
}));

vi.mock('./experimental-settings', () => ({
  getSettings: mocks.getExperimentalSettings,
  savedSettingsUnreadable: mocks.savedSettingsUnreadable,
  setStoredFlag: mocks.setStoredFlag,
}));

vi.mock('./dispatcher/dispatcher-settings', () => ({
  dispatcherEnablement: mocks.dispatcherEnablement,
}));

vi.mock('./voice/voice-backends', () => ({
  availableVoiceBackends: mocks.availableVoiceBackends,
  selectedVoiceBackend: mocks.selectedVoiceBackend,
  selectedVoice: mocks.selectedVoice,
  saveVoiceSettingsUpdate: mocks.saveVoiceSettingsUpdate,
}));

vi.mock('./voice/voice-settings', () => ({
  readVoiceChoices: mocks.readVoiceChoices,
}));

vi.mock('./voice/voice-credentials', () => ({
  isVoiceEnabled: mocks.isVoiceEnabled,
  isRemoteVoiceCallsAllowed: mocks.isRemoteVoiceCallsAllowed,
}));

vi.mock('../telemetry/feature-events', () => ({
  settingsChanged: mocks.settingsChanged,
}));

vi.mock('../util/ipc-broadcast', () => ({
  broadcastToAllWindows: mocks.broadcastToAllWindows,
}));

vi.mock('../ipc/app-handlers', () => ({
  runExperimentalSettingsFollowUps: mocks.runExperimentalSettingsFollowUps,
}));

import {
  VOICE_CONTROL_SCHEMA_VERSION,
  VoiceControlError,
  applyVoiceControlChange,
  readVoiceControlSettings,
  validateVoiceControlChange,
} from './voice-control-settings';

const gptInfo: VoiceBackendInfo = {
  id: 'gpt-live',
  label: 'GPT-Live',
  voices: [{ id: 'marin' }, { id: 'compas', label: 'compás' }, { id: 'alloy' }],
  defaultVoice: 'marin',
  provider: 'OpenAI',
  audioRecipient: 'OpenAI',
  keySource: { source: 'env', name: 'OPENAI_API_KEY' },
  pricingMode: 'per-minute',
  activePerMin: 0.05,
  standbyPerMin: 0.02,
  pricingSource: 'test',
  standbyAfterS: 60,
  delegationInstruction: 'delegate',
};

const azureInfo: VoiceBackendInfo = {
  id: AZURE_VOICE_LIVE_PROVIDER_ID,
  label: 'Azure Voice Live',
  voices: [{ id: 'en-US-Ava:DragonHDLatestNeural', label: 'Ava' }, { id: 'alloy' }],
  defaultVoice: 'en-US-Ava:DragonHDLatestNeural',
  provider: 'Microsoft Azure',
  audioRecipient: 'Microsoft Azure',
  keySource: { source: 'entra', command: 'az login' },
  pricingMode: 'token',
  activePerMin: null,
  standbyPerMin: null,
  pricingSource: 'test',
  standbyAfterS: 0,
  delegationInstruction: 'delegate',
};

interface FakeState {
  flags: Record<string, boolean>;
  unreadable: boolean;
  dispatcherEnabled: boolean;
  provider: string;
  voices: Record<string, string>;
  azureEndpoint?: string;
  azureTenantId?: string;
  backends: VoiceBackendInfo[];
}

let state: FakeState;

function syncMocks(): void {
  mocks.getExperimentalSettings.mockImplementation(() => ({ ...state.flags }));
  mocks.savedSettingsUnreadable.mockImplementation(() => state.unreadable);
  mocks.dispatcherEnablement.mockImplementation(() => ({ enabled: state.dispatcherEnabled }));
  mocks.isVoiceEnabled.mockImplementation(() => !state.unreadable && state.flags[VOICE_DISPATCHER_FLAG] !== false);
  mocks.isRemoteVoiceCallsAllowed.mockImplementation(
    () => !state.unreadable && state.flags[VOICE_DISPATCHER_FLAG] !== false && state.flags[VOICE_REMOTE_CALLS_FLAG] === true,
  );
  mocks.availableVoiceBackends.mockImplementation(() => state.backends.map((info) => ({ info })));
  mocks.selectedVoiceBackend.mockImplementation(() => {
    const found = state.backends.find((b) => b.id === state.provider) ?? state.backends[0];
    return { info: found };
  });
  mocks.selectedVoice.mockImplementation((info) => state.voices[info.id] ?? info.defaultVoice);
  mocks.readVoiceChoices.mockImplementation(() => ({
    provider: state.provider,
    voices: { ...state.voices },
    ...(state.azureEndpoint ? { azureEndpoint: state.azureEndpoint } : {}),
    ...(state.azureTenantId ? { azureTenantId: state.azureTenantId } : {}),
  }));
  mocks.setStoredFlag.mockImplementation(async (key, value) => {
    state.flags[key] = value;
  });
  mocks.saveVoiceSettingsUpdate.mockImplementation(async (update) => {
    if (typeof update.provider === 'string') state.provider = update.provider;
    if (typeof update.voice === 'string') state.voices[state.provider] = update.voice;
    if (typeof update.azureEndpoint === 'string') state.azureEndpoint = update.azureEndpoint || undefined;
    if (typeof update.azureTenantId === 'string') state.azureTenantId = update.azureTenantId || undefined;
  });
  mocks.runExperimentalSettingsFollowUps.mockResolvedValue(undefined);
}

beforeEach(() => {
  state = {
    flags: { [VOICE_DISPATCHER_FLAG]: true, [VOICE_REMOTE_CALLS_FLAG]: false },
    unreadable: false,
    dispatcherEnabled: true,
    provider: 'gpt-live',
    voices: { 'gpt-live': 'marin' },
    backends: [gptInfo, azureInfo],
  };
  syncMocks();
});

describe('readVoiceControlSettings', () => {
  it('returns schema version, flags, providers with voice labels, Azure config status, and paired call usability', () => {
    const readback = readVoiceControlSettings();
    expect(readback.schema_version).toBe(VOICE_CONTROL_SCHEMA_VERSION);
    expect(readback.enabled).toBe(true);
    expect(readback.available_in_this_build).toBe(true);
    expect(readback.flags).toEqual({ voice: true, azure_voice_live: true, paired_calls: false });
    expect(readback.dispatcher_enabled).toBe(true);
    expect(readback.provider).toBe('gpt-live');
    expect(readback.voice).toBe('marin');
    expect(readback.paired_calls).toEqual({ allowed: false, selected_provider_can_take: true, usable: false });

    const [gpt, azure] = readback.providers;
    expect(gpt).toEqual({
      id: 'gpt-live',
      label: 'GPT-Live',
      selected: true,
      voice: 'marin',
      default_voice: 'marin',
      voices: [
        { id: 'marin', label: 'marin' },
        { id: 'compas', label: 'compás' },
        { id: 'alloy', label: 'alloy' },
      ],
      can_take_paired_calls: true,
    });
    expect('needs_config' in gpt).toBe(false);
    expect('azure_config' in gpt).toBe(false);

    expect(azure).toMatchObject({
      id: AZURE_VOICE_LIVE_PROVIDER_ID,
      selected: false,
      can_take_paired_calls: false,
      needs_config: true,
      azure_config: { configured: false, tenant_configured: false },
    });
  });

  it('omits needs_config when Azure endpoint is configured, redacts raw Azure values, and marks paired_calls unusable on Azure', () => {
    state.flags[VOICE_REMOTE_CALLS_FLAG] = true;
    state.provider = AZURE_VOICE_LIVE_PROVIDER_ID;
    state.azureEndpoint = 'https://my-res.services.ai.azure.com';
    state.azureTenantId = '11111111-2222-3333-4444-555555555555';
    state.dispatcherEnabled = false;

    const readback = readVoiceControlSettings();
    expect(readback.dispatcher_enabled).toBe(false);
    expect(readback.flags.paired_calls).toBe(true);
    expect(readback.paired_calls).toEqual({ allowed: true, selected_provider_can_take: false, usable: false });

    const azure = readback.providers.find((p) => p.id === AZURE_VOICE_LIVE_PROVIDER_ID)!;
    expect('needs_config' in azure).toBe(false);
    expect(azure.azure_config).toEqual({ configured: true, tenant_configured: true });
    expect(azure.selected).toBe(true);

    const serialized = JSON.stringify(readback);
    expect(serialized).not.toContain(state.azureEndpoint);
    expect(serialized).not.toContain('my-res.services.ai.azure.com');
    expect(serialized).not.toContain(state.azureTenantId);
  });

  it('marks paired_calls usable when allowed and GPT-Live is selected', () => {
    state.flags[VOICE_REMOTE_CALLS_FLAG] = true;
    const readback = readVoiceControlSettings();
    expect(readback.paired_calls).toEqual({ allowed: true, selected_provider_can_take: true, usable: true });
  });
});

describe('validateVoiceControlChange', () => {
  it('rejects unknown keys and empty changes with VoiceControlError', () => {
    expect(() => validateVoiceControlChange({ foo: 1, bar: 2 })).toThrow(VoiceControlError);
    try {
      validateVoiceControlChange({ foo: 1 });
    } catch (err) {
      expect(err).toBeInstanceOf(VoiceControlError);
      expect((err as Error).name).toBe('VoiceControlError');
      expect((err as Error).message).toContain('foo');
    }

    expect(() => validateVoiceControlChange({})).toThrow(/Give at least one/);
    expect(() => validateVoiceControlChange({ enabled: undefined, voice: undefined })).toThrow(/Give at least one/);
  });

  it('validates types and formats for booleans, ids, azure_endpoint, and azure_tenant_id', () => {
    expect(() => validateVoiceControlChange({ enabled: 'yes' })).toThrow(/enabled must be true or false/);
    expect(() => validateVoiceControlChange({ paired_calls: 1 })).toThrow(/paired_calls must be true or false/);
    expect(() => validateVoiceControlChange({ provider: '' })).toThrow(/provider must be an id/);
    expect(() => validateVoiceControlChange({ voice: 'bad voice!' })).toThrow(/voice must be an id/);
    expect(() => validateVoiceControlChange({ azure_endpoint: 123 })).toThrow(/azure_endpoint must be an https/);
    expect(() => validateVoiceControlChange({ azure_endpoint: 'http://my-res.services.ai.azure.com' })).toThrow(/azure_endpoint must be an https/);
    expect(() => validateVoiceControlChange({ azure_endpoint: ' '.repeat(257) })).toThrow(/azure_endpoint must be an https/);
    expect(() => validateVoiceControlChange({ azure_tenant_id: 'not-a-guid' })).toThrow(/azure_tenant_id must be a tenant GUID/);
    expect(() => validateVoiceControlChange({ azure_tenant_id: ' '.repeat(65) })).toThrow(/azure_tenant_id must be a tenant GUID/);
    expect(() => validateVoiceControlChange({ azure_tenant_id: 42 })).toThrow(/azure_tenant_id must be a tenant GUID/);

    expect(validateVoiceControlChange({
      azure_endpoint: '  https://My-Res.Services.AI.Azure.Com/  ',
      azure_tenant_id: '  A1B2C3D4-E5F6-7890-ABCD-EF0123456789  ',
    })).toEqual({
      azure_endpoint: 'https://my-res.services.ai.azure.com',
      azure_tenant_id: 'a1b2c3d4-e5f6-7890-abcd-ef0123456789',
    });

    // Exact raw length caps (256 for endpoint, 64 for tenantId) accept whitespace clear values.
    expect(validateVoiceControlChange({ azure_endpoint: ' '.repeat(256), azure_tenant_id: ' '.repeat(64) })).toEqual({
      azure_endpoint: '',
      azure_tenant_id: '',
    });
  });

  it('fails closed when saved experimental settings are unreadable', () => {
    state.unreadable = true;
    expect(() => validateVoiceControlChange({ enabled: true })).toThrow(/couldn't be read/);
  });

  it('rejects provider, voice, Azure config, and paired_calls=true when voice is off or being turned off', () => {
    state.flags[VOICE_DISPATCHER_FLAG] = false;
    expect(() => validateVoiceControlChange({ azure_endpoint: '' })).toThrow(/Include enabled: true/);
    expect(() => validateVoiceControlChange({ azure_tenant_id: '' })).toThrow(/Include enabled: true/);
    expect(() => validateVoiceControlChange({ provider: 'gpt-live' })).toThrow(/Include enabled: true/);
    expect(() => validateVoiceControlChange({ voice: 'alloy' })).toThrow(/Include enabled: true/);
    expect(() => validateVoiceControlChange({ paired_calls: true })).toThrow(/Include enabled: true/);

    // Turning paired_calls off while voice is off is permitted.
    expect(validateVoiceControlChange({ paired_calls: false })).toEqual({ paired_calls: false });

    // Enabling voice in the same call unlocks dependent settings.
    expect(validateVoiceControlChange({
      enabled: true,
      provider: 'gpt-live',
      voice: 'alloy',
      paired_calls: true,
    })).toEqual({
      enabled: true,
      provider: 'gpt-live',
      voice: 'alloy',
      paired_calls: true,
    });

    state.flags[VOICE_DISPATCHER_FLAG] = true;
    expect(() => validateVoiceControlChange({ enabled: false, provider: 'gpt-live' })).toThrow(/Voice is being turned off/);
    expect(() => validateVoiceControlChange({ enabled: false, azure_endpoint: '' })).toThrow(/Voice is being turned off/);
    expect(() => validateVoiceControlChange({ enabled: false, paired_calls: true })).toThrow(/Voice is being turned off/);
    expect(validateVoiceControlChange({ enabled: false, paired_calls: false })).toEqual({ enabled: false, paired_calls: false });
  });

  it('validates provider availability, voice membership, and paired_calls provider capability', () => {
    expect(() => validateVoiceControlChange({ provider: 'unknown-provider' })).toThrow(/isn't available.*gpt-live, azure-voice-live/);
    expect(() => validateVoiceControlChange({ voice: 'nonexistent' })).toThrow(/GPT-Live has no voice "nonexistent"/);
    expect(() => validateVoiceControlChange({ provider: AZURE_VOICE_LIVE_PROVIDER_ID, voice: 'marin' })).toThrow(/Azure Voice Live has no voice "marin"/);

    state.provider = AZURE_VOICE_LIVE_PROVIDER_ID;
    expect(() => validateVoiceControlChange({ paired_calls: true })).toThrow(/Azure Voice Live can't take calls from paired devices\. Include provider: "gpt-live"/);

    // Switching to GPT-Live in the same call allows paired_calls: true.
    expect(validateVoiceControlChange({ provider: 'gpt-live', paired_calls: true })).toEqual({
      provider: 'gpt-live',
      paired_calls: true,
    });

    // When no provider supports paired calls, omits the switch suggestion.
    state.backends = [azureInfo];
    try {
      validateVoiceControlChange({ paired_calls: true });
      expect.unreachable('should throw');
    } catch (err) {
      expect((err as Error).message).toBe("Azure Voice Live can't take calls from paired devices.");
    }
  });
});

describe('applyVoiceControlChange', () => {
  it('propagates mcp settings audit origin across authorization, all async writers, and follow-ups in fixed order', async () => {
    state.flags[VOICE_DISPATCHER_FLAG] = false;
    const order: string[] = [];
    const origins: Array<{ step: string; origin: ReturnType<typeof currentSettingsOrigin> }> = [];

    mocks.setStoredFlag.mockImplementation(async (key, value) => {
      origins.push({ step: `flag:${key}:before`, origin: currentSettingsOrigin() });
      await Promise.resolve();
      origins.push({ step: `flag:${key}:after`, origin: currentSettingsOrigin() });
      order.push(`flag:${key}=${String(value)}`);
      state.flags[key] = value;
    });
    mocks.saveVoiceSettingsUpdate.mockImplementation(async (update) => {
      origins.push({ step: 'choices:before', origin: currentSettingsOrigin() });
      await Promise.resolve();
      origins.push({ step: 'choices:after', origin: currentSettingsOrigin() });
      order.push(`choices:${JSON.stringify(update)}`);
      if (typeof update.provider === 'string') state.provider = update.provider;
      if (typeof update.voice === 'string') state.voices[state.provider] = update.voice;
      if (typeof update.azureEndpoint === 'string') state.azureEndpoint = update.azureEndpoint || undefined;
      if (typeof update.azureTenantId === 'string') state.azureTenantId = update.azureTenantId || undefined;
    });
    mocks.runExperimentalSettingsFollowUps.mockImplementation(async () => {
      origins.push({ step: 'followUps', origin: currentSettingsOrigin() });
    });

    const result = await applyVoiceControlChange(
      'dispatcher-1',
      {
        enabled: true,
        provider: 'gpt-live',
        voice: 'alloy',
        azure_endpoint: 'https://my-res.services.ai.azure.com',
        azure_tenant_id: '11111111-2222-3333-4444-555555555555',
        paired_calls: true,
      },
      () => {
        origins.push({ step: 'auth', origin: currentSettingsOrigin() });
        order.push('auth');
      },
    );

    expect(origins).toEqual([
      { step: 'auth', origin: { surface: 'mcp', actorId: 'dispatcher-1' } },
      { step: `flag:${VOICE_DISPATCHER_FLAG}:before`, origin: { surface: 'mcp', actorId: 'dispatcher-1' } },
      { step: `flag:${VOICE_DISPATCHER_FLAG}:after`, origin: { surface: 'mcp', actorId: 'dispatcher-1' } },
      { step: 'choices:before', origin: { surface: 'mcp', actorId: 'dispatcher-1' } },
      { step: 'choices:after', origin: { surface: 'mcp', actorId: 'dispatcher-1' } },
      { step: `flag:${VOICE_REMOTE_CALLS_FLAG}:before`, origin: { surface: 'mcp', actorId: 'dispatcher-1' } },
      { step: `flag:${VOICE_REMOTE_CALLS_FLAG}:after`, origin: { surface: 'mcp', actorId: 'dispatcher-1' } },
      { step: 'followUps', origin: { surface: 'mcp', actorId: 'dispatcher-1' } },
    ]);
    expect(order).toEqual([
      'auth',
      `flag:${VOICE_DISPATCHER_FLAG}=true`,
      'choices:{"provider":"gpt-live","voice":"alloy","azureEndpoint":"https://my-res.services.ai.azure.com","azureTenantId":"11111111-2222-3333-4444-555555555555"}',
      `flag:${VOICE_REMOTE_CALLS_FLAG}=true`,
    ]);
    expect(result.changed).toEqual(['enabled', 'voice', 'azure_endpoint', 'azure_tenant_id', 'paired_calls']);
    const serializedSettings = JSON.stringify(result.settings);
    expect(serializedSettings).not.toContain('my-res.services.ai.azure.com');
    expect(serializedSettings).not.toContain('11111111-2222-3333-4444-555555555555');
    expect(mocks.settingsChanged).toHaveBeenCalledWith('experimental');
    expect(mocks.runExperimentalSettingsFollowUps).toHaveBeenCalledTimes(1);
    expect(mocks.broadcastToAllWindows).not.toHaveBeenCalled();
  });

  it('broadcasts FLAG_CHANGED instead of running experimental follow-ups when only voice choices or Azure config change', async () => {
    state.azureEndpoint = 'https://existing.services.ai.azure.com';
    state.azureTenantId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

    // Voice-only update (provider omitted) still passes current provider + requested voice and returns updated voice.
    const voiceOnly = await applyVoiceControlChange(
      'agent-1',
      { voice: 'alloy' },
      () => undefined,
    );
    expect(mocks.saveVoiceSettingsUpdate.mock.calls.at(-1)?.[0]).toStrictEqual({
      provider: 'gpt-live',
      voice: 'alloy',
    });
    expect(voiceOnly.changed).toEqual(['voice']);
    expect(voiceOnly.settings.voice).toBe('alloy');
    expect(mocks.settingsChanged).not.toHaveBeenCalled();
    expect(mocks.runExperimentalSettingsFollowUps).not.toHaveBeenCalled();
    expect(mocks.broadcastToAllWindows).toHaveBeenLastCalledWith(IPC.VOICE.FLAG_CHANGED, true);

    const providerOnly = await applyVoiceControlChange(
      'agent-1',
      {
        provider: AZURE_VOICE_LIVE_PROVIDER_ID,
        azure_endpoint: state.azureEndpoint,
        azure_tenant_id: state.azureTenantId,
      },
      () => undefined,
    );
    expect(mocks.saveVoiceSettingsUpdate.mock.calls.at(-1)?.[0]).toStrictEqual({
      provider: AZURE_VOICE_LIVE_PROVIDER_ID,
    });
    expect(providerOnly.changed).toEqual(['provider']);
    expect(mocks.settingsChanged).not.toHaveBeenCalled();
    expect(mocks.runExperimentalSettingsFollowUps).not.toHaveBeenCalled();
    expect(mocks.broadcastToAllWindows).toHaveBeenLastCalledWith(IPC.VOICE.FLAG_CHANGED, true);

    const endpointOnly = await applyVoiceControlChange(
      'agent-1',
      { azure_endpoint: 'https://my-res.services.ai.azure.com' },
      () => undefined,
    );
    expect(mocks.saveVoiceSettingsUpdate.mock.calls.at(-1)?.[0]).toStrictEqual({
      azureEndpoint: 'https://my-res.services.ai.azure.com',
    });
    expect(endpointOnly.changed).toEqual(['azure_endpoint']);

    const tenantOnly = await applyVoiceControlChange(
      'agent-1',
      { azure_tenant_id: '11111111-2222-3333-4444-555555555555' },
      () => undefined,
    );
    expect(mocks.saveVoiceSettingsUpdate.mock.calls.at(-1)?.[0]).toStrictEqual({
      azureTenantId: '11111111-2222-3333-4444-555555555555',
    });
    expect(tenantOnly.changed).toEqual(['azure_tenant_id']);
  });

  it('runs experimental follow-ups when only enabled changes', async () => {
    const result = await applyVoiceControlChange('agent-1', { enabled: false }, () => undefined);
    expect(result.changed).toEqual(['enabled']);
    expect(mocks.settingsChanged).toHaveBeenCalledWith('experimental');
    expect(mocks.runExperimentalSettingsFollowUps).toHaveBeenCalledTimes(1);
    expect(mocks.broadcastToAllWindows).not.toHaveBeenCalled();
  });

  it('skips writes and notifications on no-op changes for unset or already-matching Azure fields', async () => {
    const unsetResult = await applyVoiceControlChange(
      'agent-1',
      {
        enabled: true,
        provider: 'gpt-live',
        voice: 'marin',
        azure_endpoint: '',
        azure_tenant_id: '',
        paired_calls: false,
      },
      () => undefined,
    );
    expect(unsetResult.changed).toEqual([]);

    state.azureEndpoint = 'https://my-res.services.ai.azure.com';
    state.azureTenantId = '11111111-2222-3333-4444-555555555555';
    const matchingResult = await applyVoiceControlChange(
      'agent-1',
      {
        azure_endpoint: 'https://my-res.services.ai.azure.com',
        azure_tenant_id: '11111111-2222-3333-4444-555555555555',
      },
      () => undefined,
    );
    expect(matchingResult.changed).toEqual([]);
    expect(mocks.setStoredFlag).not.toHaveBeenCalled();
    expect(mocks.saveVoiceSettingsUpdate).not.toHaveBeenCalled();
    expect(mocks.settingsChanged).not.toHaveBeenCalled();
    expect(mocks.runExperimentalSettingsFollowUps).not.toHaveBeenCalled();
    expect(mocks.broadcastToAllWindows).not.toHaveBeenCalled();
  });

  it('serializes concurrent writes and recovers cleanly after a rejected write', async () => {
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const events: string[] = [];

    mocks.saveVoiceSettingsUpdate.mockImplementationOnce(async () => {
      events.push('first:start');
      await firstBlocked;
      events.push('first:fail');
      throw new Error('disk write failed');
    });

    const first = applyVoiceControlChange('a1', { voice: 'alloy' }, () => { events.push('first:auth'); });
    const second = applyVoiceControlChange('a2', { voice: 'compas' }, () => { events.push('second:auth'); });

    try {
      // Wait a microtask turn so first reaches firstBlocked while second stays queued.
      await Promise.resolve();
      expect(events).toEqual(['first:auth', 'first:start']);

      releaseFirst();
      await expect(first).rejects.toThrow('disk write failed');

      const secondResult = await second;
      expect(secondResult.changed).toEqual(['voice']);
      expect(secondResult.settings.voice).toBe('compas');
      expect(events).toEqual(['first:auth', 'first:start', 'first:fail', 'second:auth']);
    } finally {
      releaseFirst();
      await Promise.allSettled([first, second]);
    }
  });
});
