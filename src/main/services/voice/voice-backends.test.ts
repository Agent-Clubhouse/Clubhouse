/**
 * The voices a backend offers, the saved choice of provider and voice, and
 * the fallbacks when a choice is no longer offered.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const disk = vi.hoisted(() => new Map<string, unknown>());
const flags = vi.hoisted(() => ({ voice: true, azure: false, key: 'found' as 'found' | 'missing', disclosure: true, spokenApprovals: false }));

vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../settings-store', () => ({
  createSettingsStore: <T>(file: string, defaults: T, migrate?: (raw: Record<string, unknown>) => T) => ({
    get: () => (disk.has(file) ? (migrate ? migrate(disk.get(file) as Record<string, unknown>) : disk.get(file)) : defaults) as T,
    save: async (value: T) => { disk.set(file, value); },
  }),
}));
// The saved flags, for Spoken approvals in the disclosure: nothing saved, so off.
// The saved flags, read for Spoken approvals in the disclosure: off unless a test turns it on.
vi.mock('../experimental-settings', () => ({ getSettings: () => ({ voiceSpokenApprovals: flags.spokenApprovals }) }));
vi.mock('./voice-credentials', () => ({
  isVoiceEnabled: () => flags.voice,
  isVoiceAzureEnabled: () => flags.voice && flags.azure,
  getVoiceKeyStatus: () => ({ enabled: flags.voice, key: flags.key, keySource: { source: 'env', name: 'OPENAI_API_KEY' } }),
  wasAzureTurnedOffInPreview: () => false,
}));
vi.mock('./disclosure', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./disclosure')>();
  return {
    ...actual,
    isVoiceDisclosureAccepted: () => flags.disclosure,
  };
});
vi.mock('./gpt-live-backend', async () => {
  const { GPT_LIVE_DESCRIPTOR } = await import('../../../shared/voice');
  return { gptLiveBackend: { info: GPT_LIVE_DESCRIPTOR, create: vi.fn() } };
});

import { GPT_LIVE_DESCRIPTOR, GPT_LIVE_VOICES, SPOKEN_APPROVALS_ON_DISCLOSURE, VOICE_BACKEND, resolveVoice } from '../../../shared/voice';
import { availableVoiceBackends, disclosureContextForBackend, saveVoiceSettingsChoice, selectedVoice, selectedVoiceBackend, voiceSettingsState } from './voice-backends';
import { _resetVoiceSettingsForTesting, readVoiceChoices } from './voice-settings';

/** GPT-Live 1.1's voices, from https://developers.openai.com/api/reference/resources/live/methods/create/ (read 2026-12-07). */
const GPT_LIVE_1_1_VOICE_IDS = [
  'alloy', 'ash', 'ballad', 'beacon', 'bossa', 'brise', 'calandria', 'cedar', 'cinder', 'compas', 'coral', 'delta', 'destello',
  'echo', 'flitz', 'gleam', 'halo', 'harema', 'hornero', 'juni', 'luciernaga', 'marin', 'meridian', 'nira', 'noeul', 'nuri',
  'pearl', 'quartz', 'ripple', 'sage', 'shida', 'shimmer', 'sillage', 'stone', 'tempo', 'verse', 'vesper', 'willow',
];
/** The ten the live-conversations guide's voice table doesn't describe. */
const UNDESCRIBED = ['alloy', 'ash', 'ballad', 'cedar', 'coral', 'echo', 'marin', 'sage', 'shimmer', 'verse'];

beforeEach(() => {
  disk.clear();
  _resetVoiceSettingsForTesting();
  flags.voice = true;
  flags.azure = false;
  flags.key = 'found';
  flags.disclosure = true;
  flags.spokenApprovals = false;
});

describe('GPT-Live voices', () => {
  it('are exactly the 38 voice ids of GPT-Live 1.1, in OpenAI\'s order', () => {
    expect(GPT_LIVE_VOICES.map((v) => v.id)).toEqual(GPT_LIVE_1_1_VOICE_IDS);
    expect(GPT_LIVE_VOICES).toHaveLength(38);
    expect(GPT_LIVE_DESCRIPTOR.voices).toBe(GPT_LIVE_VOICES);
  });

  it('default to marin', () => {
    expect(GPT_LIVE_DESCRIPTOR.defaultVoice).toBe('marin');
    expect(VOICE_BACKEND.defaultVoice).toBe('marin');
  });

  it('carry details only for the 28 voices OpenAI describes', () => {
    const described = GPT_LIVE_VOICES.filter((v) => v.detail).map((v) => v.id);
    expect(described).toHaveLength(28);
    expect(GPT_LIVE_VOICES.filter((v) => !v.detail).map((v) => v.id)).toEqual(UNDESCRIBED);
    expect(GPT_LIVE_VOICES.find((v) => v.id === 'pearl')?.detail).toBe('English · Australian · feminine');
    expect(GPT_LIVE_VOICES.find((v) => v.id === 'nuri')?.detail).toBe('German · feminine');
  });
});

describe('choosing a provider and a voice', () => {
  it('GPT-Live is the only provider this build has, and it is chosen when nothing is saved', () => {
    expect(availableVoiceBackends().map((b) => b.info.id)).toEqual(['gpt-live']);
    expect(selectedVoiceBackend().info.id).toBe('gpt-live');
    expect(selectedVoice(GPT_LIVE_DESCRIPTOR)).toBe('marin');
  });

  it('saves a voice per provider, used by the next session', async () => {
    await saveVoiceSettingsChoice({ provider: 'gpt-live', voice: 'cedar' });
    expect(readVoiceChoices()).toEqual({ provider: 'gpt-live', voices: { 'gpt-live': 'cedar' }, providerChoiceVersion: 1 });
    expect(selectedVoice(GPT_LIVE_DESCRIPTOR)).toBe('cedar');
    // Choosing the provider again keeps its voice.
    await saveVoiceSettingsChoice({ provider: 'gpt-live' });
    expect(selectedVoice(GPT_LIVE_DESCRIPTOR)).toBe('cedar');
  });

  it('falls back to the default for a saved voice that is no longer offered, and to the first provider for a removed one', () => {
    disk.set('voice-settings.json', { provider: 'copilot-voice', voices: { 'gpt-live': 'retired-voice' } });
    expect(selectedVoiceBackend().info.id).toBe('gpt-live');
    expect(selectedVoice(GPT_LIVE_DESCRIPTOR)).toBe('marin');
    expect(resolveVoice(GPT_LIVE_DESCRIPTOR, undefined)).toBe('marin');
    expect(resolveVoice(GPT_LIVE_DESCRIPTOR, 'sage')).toBe('sage');
  });

  it('ignores a malformed saved file', () => {
    disk.set('voice-settings.json', { provider: 'GPT LIVE!', voices: { 'gpt-live': { nested: true }, '../x': 'ash' } });
    expect(readVoiceChoices()).toEqual({ provider: '', voices: {} });
    expect(selectedVoice(GPT_LIVE_DESCRIPTOR)).toBe('marin');
  });

  it('refuses a provider that is not available, or a voice it does not offer, and saves nothing', async () => {
    await expect(saveVoiceSettingsChoice({ provider: 'copilot-voice' })).rejects.toThrow('not available');
    await expect(saveVoiceSettingsChoice({ provider: 'gpt-live', voice: 'nova' })).rejects.toThrow('no voice with that name');
    expect(disk.has('voice-settings.json')).toBe(false);
  });

  it('refuses any choice with Voice off, and saves nothing', async () => {
    flags.voice = false;
    await expect(saveVoiceSettingsChoice({ provider: 'gpt-live', voice: 'willow' })).rejects.toThrow('turned off');
    expect(disk.has('voice-settings.json')).toBe(false);
  });
});

describe('the settings state', () => {
  it('lists the available providers only, with whether the key was found, the voices and the choice', async () => {
    await saveVoiceSettingsChoice({ provider: 'gpt-live', voice: 'willow' });
    expect(voiceSettingsState()).toEqual({
      enabled: true,
      disclosureAccepted: true,
      provider: 'gpt-live',
      providers: [{
        id: 'gpt-live', label: 'GPT-Live', provider: 'OpenAI', pricingMode: 'per-minute', activePerMin: GPT_LIVE_DESCRIPTOR.activePerMin,
        keySource: { source: 'env', name: 'OPENAI_API_KEY' }, key: 'found',
        voices: GPT_LIVE_VOICES, defaultVoice: 'marin', voice: 'willow', supportsPreview: true,
        supportsSample: true, pairedDevicesUnavailable: false,
      }],
    });
  });

  it('refuses saving any choice when voice is turned off and writes nothing', async () => {
    flags.voice = false;
    await expect(saveVoiceSettingsChoice({ provider: 'gpt-live', voice: 'cedar' })).rejects.toThrow('turned off');
    expect(disk.has('voice-settings.json')).toBe(false);
  });

  it('says the key is missing, the flag off and the disclosure not accepted, as main reads them', () => {
    flags.voice = false;
    flags.key = 'missing';
    flags.disclosure = false;
    const state = voiceSettingsState();
    expect([state.enabled, state.disclosureAccepted, state.providers[0].key]).toEqual([false, false, 'missing']);
    expect(JSON.stringify(state)).not.toMatch(/copilot/i);
  });
});

describe('the disclosure a group call checks (group-call-service uses disclosureContextForBackend)', () => {
  it('with Spoken approvals off: the pre-change "never answers" sentence', () => {
    const bullets = disclosureContextForBackend(GPT_LIVE_DESCRIPTOR).bullets;
    expect(bullets).toContain('Voice never answers approvals or permission requests. Those wait for you in Clubhouse.');
    expect(bullets).not.toContain(SPOKEN_APPROVALS_ON_DISCLOSURE);
  });

  it('with Spoken approvals on: says group calls and calls from paired devices never answer approvals', () => {
    flags.spokenApprovals = true;
    const bullets = disclosureContextForBackend(GPT_LIVE_DESCRIPTOR).bullets;
    expect(bullets).toContain(SPOKEN_APPROVALS_ON_DISCLOSURE);
    expect(bullets.join(' ')).toContain('Group calls and calls from paired devices never answer approvals.');
    expect(bullets.join(' ')).toContain('for one-to-one calls with your Dispatcher from this computer');
  });
});
