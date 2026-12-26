import { describe, it, expect } from 'vitest';
import {
  AZURE_VOICE_DISCLOSURE_VERSION,
  AZURE_VOICE_LIVE_DATA_CHANNEL_LABEL,
  AZURE_VOICE_LIVE_DEFAULT_MODEL,
  AZURE_VOICE_LIVE_PROVIDER_ID,
  AZURE_VOICE_LIVE_TOKEN_SCOPE,
  GPT_LIVE_DESCRIPTOR,
  GPT_LIVE_VOICES,
  SPOKEN_APPROVALS_ON_DISCLOSURE,
  VOICE_AZURE_FLAG,
  VOICE_BACKEND,
  VOICE_BACKEND_ENDS,
  VOICE_DATA_PORT_MAX_FRAME_BYTES,
  VOICE_DISCLOSURE_VERSION,
  VOICE_DISPATCHER_FLAG,
  VOICE_END_REASONS,
  VOICE_KEY_ENV_NAME,
  VOICE_MODES,
  VOICE_OFFER_MAX_CHARS,
  VOICE_PRICING_MODES,
  VOICE_REMOTE_CALLS_FLAG,
  VOICE_SAMPLE_ERROR_CODES,
  VOICE_SAMPLE_MAX_MS,
  VOICE_SPOKEN_APPROVALS_FLAG,
  VOICE_STANDBY_END_MINUTES,
  VOICE_START_ERROR_CODES,
  VOICE_TRANSCRIPT_MAX_TURN_CHARS,
  VOICE_TRANSCRIPT_MAX_TURNS,
  azureVoiceEndpointHost,
  buildVoiceDisclosureBullets,
  formatVoiceProviderPricing,
  formatVoiceUsage,
  isVoiceAzureConfigUpdate,
  isVoiceChoiceUpdate,
  isVoiceDataPortClosePayload,
  isVoiceDataPortId,
  isVoiceDataPortSendPayload,
  isVoiceDisclosureBinding,
  isVoiceMediaOffer,
  isVoiceModeChanged,
  isVoiceSampleResult,
  isVoiceSessionEnding,
  isVoiceTranscriptChanged,
  isVoiceUsageToday,
  normalizeAzureTenantId,
  normalizeAzureVoiceEndpoint,
  resolveVoice,
  resolveVoicePricingMode,
  spokenApprovalsFor,
  voiceNoticeInput,
  type VoiceBackendInfo,
  type VoiceDisclosureNoticeInput,
  type VoicePricingMode,
} from './voice';

describe('shared/voice constants and descriptors', () => {
  it('exports stable flag, provider, and limit constants', () => {
    expect(VOICE_DISPATCHER_FLAG).toBe('voiceDispatcher');
    expect(VOICE_AZURE_FLAG).toBe('voiceAzureLive');
    expect(AZURE_VOICE_LIVE_PROVIDER_ID).toBe('azure-voice-live');
    expect(AZURE_VOICE_LIVE_DATA_CHANNEL_LABEL).toBe('voice-live-events');
    expect(AZURE_VOICE_LIVE_DEFAULT_MODEL).toBe('gpt-realtime');
    expect(AZURE_VOICE_LIVE_TOKEN_SCOPE).toBe('https://ai.azure.com/.default');
    expect(VOICE_REMOTE_CALLS_FLAG).toBe('voiceRemoteCalls');
    expect(VOICE_SPOKEN_APPROVALS_FLAG).toBe('voiceSpokenApprovals');
    expect(VOICE_KEY_ENV_NAME).toBe('OPENAI_API_KEY');
    expect(VOICE_PRICING_MODES).toEqual(['per-minute', 'token', 'unknown']);
    expect(VOICE_STANDBY_END_MINUTES).toBe(5);
    expect(VOICE_DISCLOSURE_VERSION).toBe(2);
    expect(AZURE_VOICE_DISCLOSURE_VERSION).toBe(1);
    expect(VOICE_DATA_PORT_MAX_FRAME_BYTES).toBe(1024 * 1024);
    expect(VOICE_OFFER_MAX_CHARS).toBe(64 * 1024);
    expect(VOICE_TRANSCRIPT_MAX_TURNS).toBe(40);
    expect(VOICE_TRANSCRIPT_MAX_TURN_CHARS).toBe(4_000);
    expect(VOICE_SAMPLE_MAX_MS).toBe(5_000);
    expect(VOICE_MODES).toEqual(['active', 'standby']);
    expect(VOICE_END_REASONS).toEqual(['stopped', 'window_closed', 'turned_off', 'idle', ...VOICE_BACKEND_ENDS]);
    expect(VOICE_START_ERROR_CODES).toContain('disclosure');
    expect(VOICE_SAMPLE_ERROR_CODES).toContain('call_active');
  });

  it('freezes GPT_LIVE_VOICES and GPT_LIVE_DESCRIPTOR with valid default voice', () => {
    expect(Object.isFrozen(GPT_LIVE_VOICES)).toBe(true);
    expect(GPT_LIVE_VOICES.length).toBe(38);
    expect(GPT_LIVE_VOICES.every((v) => Object.isFrozen(v))).toBe(true);

    const compas = GPT_LIVE_VOICES.find((v) => v.id === 'compas');
    expect(compas).toEqual({ id: 'compas', label: 'compás', detail: 'Spanish · Argentine · masculine' });
    const marin = GPT_LIVE_VOICES.find((v) => v.id === 'marin');
    expect(marin).toEqual({ id: 'marin' });
    expect('label' in marin!).toBe(false);
    expect('detail' in marin!).toBe(false);

    expect(Object.isFrozen(GPT_LIVE_DESCRIPTOR)).toBe(true);
    expect(Object.isFrozen(GPT_LIVE_DESCRIPTOR.keySource)).toBe(true);
    expect(VOICE_BACKEND).toBe(GPT_LIVE_DESCRIPTOR);
    expect(GPT_LIVE_DESCRIPTOR.id).toBe('gpt-live');
    expect(GPT_LIVE_DESCRIPTOR.defaultVoice).toBe('marin');
    expect(GPT_LIVE_DESCRIPTOR.voices.some((v) => v.id === GPT_LIVE_DESCRIPTOR.defaultVoice)).toBe(true);
    expect(GPT_LIVE_DESCRIPTOR.keySource).toEqual({ source: 'env', name: 'OPENAI_API_KEY' });
    expect(GPT_LIVE_DESCRIPTOR.pricingMode).toBe('per-minute');
    expect(GPT_LIVE_DESCRIPTOR.activePerMin).toBe(0.05);
    expect(GPT_LIVE_DESCRIPTOR.standbyPerMin).toBe(0.02);
    expect(GPT_LIVE_DESCRIPTOR.standbyAfterS).toBe(60);
    expect(GPT_LIVE_DESCRIPTOR.supportsOpeningPrompt).toBe(true);
    expect(GPT_LIVE_DESCRIPTOR.supportsVoiceApprovals).toBe(true);
    expect(GPT_LIVE_DESCRIPTOR.requiresDataChannel).toBe(false);
  });
});

describe('spokenApprovalsFor', () => {
  it('returns true only when both backend support and saved flag are strictly true', () => {
    expect(spokenApprovalsFor({ supportsVoiceApprovals: true }, { voiceSpokenApprovals: true })).toBe(true);
    expect(spokenApprovalsFor({ supportsVoiceApprovals: false }, { voiceSpokenApprovals: true })).toBe(false);
    expect(spokenApprovalsFor({}, { voiceSpokenApprovals: true })).toBe(false);
    expect(spokenApprovalsFor({ supportsVoiceApprovals: true }, { voiceSpokenApprovals: false })).toBe(false);
    expect(spokenApprovalsFor({ supportsVoiceApprovals: true }, {})).toBe(false);

    // Malformed truthy non-booleans on either side must never opt in.
    for (const malformed of ['false', 'true', 1, {}] as unknown[]) {
      expect(
        spokenApprovalsFor({ supportsVoiceApprovals: true }, { voiceSpokenApprovals: malformed as boolean }),
      ).toBe(false);
      expect(
        spokenApprovalsFor({ supportsVoiceApprovals: malformed as boolean }, { voiceSpokenApprovals: true }),
      ).toBe(false);
    }
  });
});

describe('pricing resolution and formatting', () => {
  it('resolves pricing mode without turning unknown or invalid rates into $0', () => {
    expect(resolveVoicePricingMode({ pricingMode: 'per-minute', activePerMin: 0.05 })).toBe('per-minute');
    expect(resolveVoicePricingMode({ pricingMode: 'per-minute', activePerMin: 0 })).toBe('per-minute');
    expect(resolveVoicePricingMode({ pricingMode: 'per-minute', activePerMin: -0.01 })).toBe('unknown');
    expect(resolveVoicePricingMode({ pricingMode: 'per-minute', activePerMin: null })).toBe('unknown');
    expect(resolveVoicePricingMode({ pricingMode: 'per-minute', activePerMin: Number.NaN })).toBe('unknown');
    expect(resolveVoicePricingMode({ pricingMode: 'per-minute', activePerMin: Number.POSITIVE_INFINITY })).toBe('unknown');
    expect(resolveVoicePricingMode({ pricingMode: 'token', activePerMin: null })).toBe('token');
    expect(resolveVoicePricingMode({ pricingMode: 'unknown', activePerMin: 0.05 })).toBe('unknown');

    expect(resolveVoicePricingMode({ activePerMin: 0.05 })).toBe('per-minute');
    expect(resolveVoicePricingMode({ activePerMin: 0 })).toBe('per-minute');
    expect(resolveVoicePricingMode({ activePerMin: null })).toBe('unknown');
    expect(resolveVoicePricingMode({ activePerMin: -1 })).toBe('unknown');
    expect(resolveVoicePricingMode({ activePerMin: Number.NaN })).toBe('unknown');
    expect(resolveVoicePricingMode({ pricingMode: 'bogus' as VoicePricingMode, activePerMin: 0.1 })).toBe('per-minute');
    expect(resolveVoicePricingMode({ pricingMode: 'bogus' as VoicePricingMode, activePerMin: null })).toBe('unknown');
  });

  it('formats provider pricing lines for each resolved mode', () => {
    expect(formatVoiceProviderPricing({ pricingMode: 'per-minute', activePerMin: 0.05 })).toBe('About $0.05/min while active.');
    expect(formatVoiceProviderPricing({ pricingMode: 'token', activePerMin: null })).toBe('Billed per token (price unknown).');
    expect(formatVoiceProviderPricing({ pricingMode: 'unknown', activePerMin: 0.05 })).toBe('Price unknown.');
    expect(formatVoiceProviderPricing({ pricingMode: 'per-minute', activePerMin: null })).toBe('Price unknown.');
  });

  it('formats daily voice usage across minute boundaries and pricing modes', () => {
    expect(formatVoiceUsage({ minutes: 0, dollars: 0 })).toBe('0 min, about $0.00');
    expect(formatVoiceUsage({ minutes: 0.25, dollars: 0.01 })).toBe('<1 min, about $0.01');
    expect(formatVoiceUsage({ minutes: 0.5, dollars: 0.03 })).toBe('1 min, about $0.03');
    expect(formatVoiceUsage({ minutes: 12.4, dollars: 0.84 })).toBe('12 min, about $0.84');
    expect(formatVoiceUsage({ minutes: 3, dollars: null, pricingMode: 'token' })).toBe('3 min, billed per token (price unknown)');
    expect(formatVoiceUsage({ minutes: 3, dollars: null, pricingMode: 'unknown' })).toBe('3 min, price unknown');
    expect(formatVoiceUsage({ minutes: 3, dollars: 1.5, pricingMode: 'unknown' })).toBe('3 min, price unknown');
    expect(formatVoiceUsage({ minutes: 3, dollars: null })).toBe('3 min, price unknown');
    expect(formatVoiceUsage({ minutes: 3, dollars: null, pricingMode: 'per-minute' })).toBe('3 min, price unknown');
    expect(formatVoiceUsage({ minutes: 3, dollars: Number.NaN, pricingMode: 'per-minute' })).toBe('3 min, price unknown');
  });

  it('validates VoiceUsageToday shapes strictly', () => {
    expect(isVoiceUsageToday({ minutes: 0, dollars: 0 })).toBe(true);
    expect(isVoiceUsageToday({ minutes: 0, dollars: 0, pricingMode: 'per-minute' })).toBe(true);
    expect(isVoiceUsageToday({ minutes: 5.5, dollars: 0.25, pricingMode: 'per-minute' })).toBe(true);
    expect(isVoiceUsageToday({ minutes: 2, dollars: null, pricingMode: 'token' })).toBe(true);
    expect(isVoiceUsageToday({ minutes: 2, dollars: null, pricingMode: 'unknown' })).toBe(true);

    expect(isVoiceUsageToday(null)).toBe(false);
    expect(isVoiceUsageToday([])).toBe(false);
    expect(isVoiceUsageToday(Object.assign([], { minutes: 1, dollars: 0 }))).toBe(false);
    expect(isVoiceUsageToday('usage')).toBe(false);
    expect(isVoiceUsageToday({ minutes: -1, dollars: 0 })).toBe(false);
    expect(isVoiceUsageToday({ minutes: Number.NaN, dollars: 0 })).toBe(false);
    expect(isVoiceUsageToday({ minutes: 1, dollars: null })).toBe(false);
    expect(isVoiceUsageToday({ minutes: 1, dollars: -0.01 })).toBe(false);
    expect(isVoiceUsageToday({ minutes: 1, dollars: Number.POSITIVE_INFINITY })).toBe(false);
    expect(isVoiceUsageToday({ minutes: 1, dollars: 0, pricingMode: 'token' })).toBe(false);
    expect(isVoiceUsageToday({ minutes: 1, dollars: 0, pricingMode: 'unknown' })).toBe(false);
    expect(isVoiceUsageToday({ minutes: 1, dollars: null, pricingMode: 'per-minute' })).toBe(false);
    expect(isVoiceUsageToday({ minutes: 1, dollars: -0.01, pricingMode: 'per-minute' })).toBe(false);
    expect(isVoiceUsageToday({ minutes: 1, dollars: Number.NaN, pricingMode: 'per-minute' })).toBe(false);
    expect(isVoiceUsageToday({ minutes: 1, dollars: 0, pricingMode: 'free' })).toBe(false);
    expect(isVoiceUsageToday({ minutes: 1, dollars: null, pricingMode: 'free' })).toBe(false);
    expect(isVoiceUsageToday({ minutes: 1 })).toBe(false);
    expect(isVoiceUsageToday({ minutes: 1, dollars: 0, extra: true })).toBe(false);
    expect(isVoiceUsageToday({ minutes: 1, dollars: 0, pricingMode: 'per-minute', extra: true })).toBe(false);
  });
});

describe('Azure endpoint and tenant normalization', () => {
  it('extracts and normalizes valid Azure Foundry / Cognitive Services https endpoints', () => {
    expect(azureVoiceEndpointHost('https://My-Resource.Services.AI.Azure.Com/')).toBe('my-resource.services.ai.azure.com');
    expect(azureVoiceEndpointHost('  https://a.cognitiveservices.azure.com  ')).toBe('a.cognitiveservices.azure.com');
    expect(azureVoiceEndpointHost(`${' '.repeat(260)}https://a.services.ai.azure.com`)).toBe('a.services.ai.azure.com');
    expect(normalizeAzureVoiceEndpoint('https://My-Resource.cognitiveservices.azure.com/')).toBe('https://my-resource.cognitiveservices.azure.com');

    // Enforces exact 256-character cap on trimmed input even when URL parser strips internal tabs.
    const prefix = 'https://';
    const suffix = 'a.services.ai.azure.com';
    const exact256 = `${prefix}${'\t'.repeat(256 - prefix.length - suffix.length)}${suffix}`;
    const over256 = `${prefix}${'\t'.repeat(257 - prefix.length - suffix.length)}${suffix}`;
    expect(exact256.length).toBe(256);
    expect(over256.length).toBe(257);
    expect(azureVoiceEndpointHost(exact256)).toBe('a.services.ai.azure.com');
    expect(azureVoiceEndpointHost(over256)).toBeNull();
  });

  it('rejects malformed, non-https, path, credential, port, query, fragment, and non-Azure endpoints', () => {
    expect(azureVoiceEndpointHost(null as unknown as string)).toBeNull();
    expect(azureVoiceEndpointHost('')).toBeNull();
    expect(azureVoiceEndpointHost('   ')).toBeNull();
    expect(azureVoiceEndpointHost(`https://${'a'.repeat(250)}.services.ai.azure.com`)).toBeNull();
    expect(azureVoiceEndpointHost('not-a-url')).toBeNull();
    expect(azureVoiceEndpointHost('http://my-resource.services.ai.azure.com')).toBeNull();
    expect(azureVoiceEndpointHost('https://user@my-resource.services.ai.azure.com')).toBeNull();
    expect(azureVoiceEndpointHost('https://:pass@my-resource.services.ai.azure.com')).toBeNull();
    expect(azureVoiceEndpointHost('https://my-resource.services.ai.azure.com:8443')).toBeNull();
    expect(azureVoiceEndpointHost('https://my-resource.services.ai.azure.com?a=1')).toBeNull();
    expect(azureVoiceEndpointHost('https://my-resource.services.ai.azure.com#top')).toBeNull();
    expect(azureVoiceEndpointHost('https://my-resource.services.ai.azure.com/api/projects/foo')).toBeNull();
    expect(azureVoiceEndpointHost('https://-bad.services.ai.azure.com')).toBeNull();
    expect(azureVoiceEndpointHost('https://bad-.services.ai.azure.com')).toBeNull();
    expect(azureVoiceEndpointHost('https://sub.host.services.ai.azure.com')).toBeNull();
    expect(azureVoiceEndpointHost('https://my-resource.openai.azure.com')).toBeNull();
    expect(normalizeAzureVoiceEndpoint('http://my-resource.services.ai.azure.com')).toBeNull();
  });

  it('normalizes Azure tenant GUIDs and rejects invalid values', () => {
    expect(normalizeAzureTenantId('')).toBe('');
    expect(normalizeAzureTenantId('   ')).toBe('');
    expect(normalizeAzureTenantId('  A1B2C3D4-E5F6-7890-ABCD-EF0123456789  ')).toBe('a1b2c3d4-e5f6-7890-abcd-ef0123456789');
    expect(normalizeAzureTenantId(null)).toBeNull();
    expect(normalizeAzureTenantId(123)).toBeNull();
    expect(normalizeAzureTenantId('not-a-guid')).toBeNull();
    expect(normalizeAzureTenantId('g1b2c3d4-e5f6-7890-abcd-ef0123456789')).toBeNull();
  });
});

describe('disclosure notice inputs, bullets, and binding guard', () => {
  const baseInput: VoiceDisclosureNoticeInput = {
    provider: 'gpt-live',
    label: 'GPT-Live',
    providerOwner: 'OpenAI',
    audioRecipient: 'OpenAI',
    intendedHost: 'api.openai.com',
    keySource: { source: 'env', name: 'OPENAI_API_KEY' },
    pricingMode: 'per-minute',
    activePerMin: 0.05,
    standbyPerMin: 0.02,
    standbyAfterS: 60,
    supportsVoiceApprovals: true,
    spokenApprovals: false,
  };

  it('maps VoiceBackendInfo to VoiceDisclosureNoticeInput', () => {
    const mapped = voiceNoticeInput(GPT_LIVE_DESCRIPTOR, 'api.openai.com');
    expect(mapped).toEqual({
      provider: 'gpt-live',
      label: 'GPT-Live',
      providerOwner: 'OpenAI',
      audioRecipient: 'OpenAI',
      intendedHost: 'api.openai.com',
      keySource: GPT_LIVE_DESCRIPTOR.keySource,
      pricingMode: 'per-minute',
      activePerMin: 0.05,
      standbyPerMin: 0.02,
      standbyAfterS: 60,
      supportsVoiceApprovals: true,
    });
  });

  it('builds deterministic frozen bullets for env/per-minute, entra/token, unknown pricing, approvals, and paired devices', () => {
    const defaultBullets = buildVoiceDisclosureBullets(baseInput);
    expect(Object.isFrozen(defaultBullets)).toBe(true);
    expect(defaultBullets).toHaveLength(4);
    expect(defaultBullets[0]).toContain('OpenAI (api.openai.com)');
    expect(defaultBullets[1]).toContain('OPENAI_API_KEY');
    expect(defaultBullets[2]).toContain('$0.05');
    expect(defaultBullets[2]).toContain('$0.02');
    expect(defaultBullets[2]).toContain('after a minute of quiet');
    expect(defaultBullets[2]).toContain('5 quiet minutes');
    expect(defaultBullets[3]).toBe('Voice never answers approvals or permission requests. Those wait for you in Clubhouse.');

    const non60 = buildVoiceDisclosureBullets({ ...baseInput, standbyAfterS: 45, spokenApprovals: true });
    expect(non60[2]).toContain('after 45 seconds of quiet');
    expect(non60[3]).toBe(SPOKEN_APPROVALS_ON_DISCLOSURE);

    const azureBullets = buildVoiceDisclosureBullets({
      ...baseInput,
      provider: AZURE_VOICE_LIVE_PROVIDER_ID,
      providerOwner: 'Microsoft',
      audioRecipient: 'Microsoft Azure',
      intendedHost: 'my-foundry.services.ai.azure.com',
      keySource: { source: 'entra', command: 'az login' },
      pricingMode: 'token',
      activePerMin: null,
      standbyPerMin: null,
      supportsVoiceApprovals: false,
      spokenApprovals: true,
      pairedDevicesUnavailable: true,
    });
    expect(azureBullets).toHaveLength(5);
    expect(azureBullets[1]).toContain('az login');
    expect(azureBullets[1]).toContain('Microsoft');
    expect(azureBullets[2]).toContain('billed per token by Microsoft');
    expect(azureBullets[2]).toContain('price unknown');
    expect(azureBullets[3]).toContain('Spoken approvals are off for this provider');
    expect(azureBullets[4]).toContain('Paired-device (phone) calls are not available');

    const unknownBullets = buildVoiceDisclosureBullets({ ...baseInput, pricingMode: 'per-minute', standbyPerMin: null });
    expect(unknownBullets[2]).toBe('Pricing for this voice provider is price unknown.');
  });

  it('validates VoiceDisclosureBinding with exact keys and token formats', () => {
    const valid = {
      provider: 'azure-voice-live',
      version: 1,
      noticeHash: 'a'.repeat(64),
      intendedHost: 'my-res.services.ai.azure.com',
      session: 'sess_1234ABCD',
    };
    expect(isVoiceDisclosureBinding(valid)).toBe(true);
    expect(isVoiceDisclosureBinding({ ...valid, version: 0 })).toBe(false);
    expect(isVoiceDisclosureBinding({ ...valid, provider: 'BadProvider' })).toBe(false);
    expect(isVoiceDisclosureBinding({ ...valid, noticeHash: 'a'.repeat(15) })).toBe(false);
    expect(isVoiceDisclosureBinding({ ...valid, intendedHost: 'https://host' })).toBe(false);
    expect(isVoiceDisclosureBinding({ ...valid, session: 'short77' })).toBe(false);
    expect(isVoiceDisclosureBinding({ ...valid, extra: 1 })).toBe(false);
  });
});

describe('data port, offer, session, transcript, choice, and sample guards', () => {
  const validPortId = `vdp_${'0123456789abcdef'}`;

  it('validates data port ids, send payloads, and close payloads', () => {
    expect(isVoiceDataPortId(validPortId)).toBe(true);
    expect(isVoiceDataPortId(`vdp_${'a'.repeat(64)}`)).toBe(true);
    expect(isVoiceDataPortId(`vdp_${'a'.repeat(15)}`)).toBe(false);
    expect(isVoiceDataPortId(`vdp_${'a'.repeat(65)}`)).toBe(false);
    expect(isVoiceDataPortId(`vdp_${'A'.repeat(16)}`)).toBe(false);
    expect(isVoiceDataPortId(`bad_${'a'.repeat(16)}`)).toBe(false);

    expect(isVoiceDataPortSendPayload({ portId: validPortId, seq: 0, frame: '{}' })).toBe(true);
    expect(isVoiceDataPortSendPayload({ portId: validPortId, seq: -1, frame: '{}' })).toBe(false);
    expect(isVoiceDataPortSendPayload({ portId: validPortId, seq: 1.5, frame: '{}' })).toBe(false);
    expect(isVoiceDataPortSendPayload({ portId: validPortId, seq: 0, frame: 'x'.repeat(VOICE_DATA_PORT_MAX_FRAME_BYTES + 1) })).toBe(false);
    expect(isVoiceDataPortSendPayload({ portId: validPortId, seq: 0, frame: '{}', extra: true })).toBe(false);

    expect(isVoiceDataPortClosePayload({ portId: validPortId })).toBe(true);
    expect(isVoiceDataPortClosePayload({ portId: 'bad' })).toBe(false);
    expect(isVoiceDataPortClosePayload({ portId: validPortId, extra: 1 })).toBe(false);
  });

  it('validates VoiceMediaOffer with and without dataPortId', () => {
    expect(isVoiceMediaOffer({ transport: 'webrtc', offerSdp: 'v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\n' })).toBe(true);
    expect(isVoiceMediaOffer({ transport: 'webrtc', offerSdp: 'v=0', dataPortId: validPortId })).toBe(true);
    expect(isVoiceMediaOffer({ transport: 'webrtc', offerSdp: `v=0${'x'.repeat(VOICE_OFFER_MAX_CHARS - 3)}` })).toBe(true);
    expect(isVoiceMediaOffer({ transport: 'webrtc', offerSdp: `v=0${'x'.repeat(VOICE_OFFER_MAX_CHARS - 2)}` })).toBe(false);

    expect(isVoiceMediaOffer(null)).toBe(false);
    expect(isVoiceMediaOffer([])).toBe(false);
    expect(isVoiceMediaOffer(Object.assign([], { transport: 'webrtc', offerSdp: 'v=0' }))).toBe(false);
    expect(isVoiceMediaOffer({ transport: 'ws', offerSdp: 'v=0' })).toBe(false);
    expect(isVoiceMediaOffer({ transport: 'webrtc', offerSdp: 'v=1' })).toBe(false);
    expect(isVoiceMediaOffer({ transport: 'webrtc', offerSdp: 'v=0', dataPortId: 'invalid' })).toBe(false);
    expect(isVoiceMediaOffer({ transport: 'webrtc', offerSdp: 'v=0', extra: true })).toBe(false);
    expect(isVoiceMediaOffer({ transport: 'webrtc', offerSdp: 'v=0', dataPortId: validPortId, extra: true })).toBe(false);
  });

  it('validates session ending, mode changes, and transcript updates', () => {
    expect(isVoiceSessionEnding({ sessionId: 's1' })).toBe(true);
    expect(isVoiceSessionEnding({ sessionId: '' })).toBe(false);
    expect(isVoiceSessionEnding({ sessionId: 's1', extra: true })).toBe(false);

    expect(isVoiceModeChanged({ sessionId: 's1', mode: 'active' })).toBe(true);
    expect(isVoiceModeChanged({ sessionId: 's1', mode: 'standby' })).toBe(true);
    expect(isVoiceModeChanged(null)).toBe(false);
    expect(isVoiceModeChanged({ sessionId: 's1', mode: 'idle' })).toBe(false);
    expect(isVoiceModeChanged({ sessionId: 1, mode: 'active' })).toBe(false);
    expect(isVoiceModeChanged({ sessionId: 's1', mode: 'active', extra: true })).toBe(false);

    expect(isVoiceTranscriptChanged({
      sessionId: 's1',
      turns: [
        { seq: 0, speaker: 'person', at: 1000, text: 'hello' },
        { seq: 1, speaker: 'voice', at: 2000, text: 'hi there' },
      ],
    })).toBe(true);
    expect(isVoiceTranscriptChanged({ sessionId: 's1', turns: [] })).toBe(true);
    expect(isVoiceTranscriptChanged(null)).toBe(false);
    expect(isVoiceTranscriptChanged({ sessionId: 's1', turns: 'not-array' })).toBe(false);
    expect(isVoiceTranscriptChanged({ sessionId: 's1', turns: [null] })).toBe(false);
    expect(isVoiceTranscriptChanged({ sessionId: 's1', turns: [{ seq: 1.5, speaker: 'person', at: 1, text: 'a' }] })).toBe(false);
    expect(isVoiceTranscriptChanged({ sessionId: 's1', turns: [{ seq: 1, speaker: 'system', at: 1, text: 'a' }] })).toBe(false);
    expect(isVoiceTranscriptChanged({ sessionId: 's1', turns: [{ seq: 1, speaker: 'person', at: Number.NaN, text: 'a' }] })).toBe(false);
    expect(isVoiceTranscriptChanged({ sessionId: 's1', turns: [{ seq: 1, speaker: 'person', at: 1, text: 42 }] })).toBe(false);
    expect(isVoiceTranscriptChanged({ sessionId: 's1', turns: [], extra: true })).toBe(false);
  });

  it('resolves voices against backend voice lists with default fallback', () => {
    const info: Pick<VoiceBackendInfo, 'voices' | 'defaultVoice'> = {
      voices: [{ id: 'marin' }, { id: 'alloy' }],
      defaultVoice: 'marin',
    };
    expect(resolveVoice(info, 'alloy')).toBe('alloy');
    expect(resolveVoice(info, 'unknown')).toBe('marin');
    expect(resolveVoice(info, '')).toBe('marin');
    expect(resolveVoice(info, null)).toBe('marin');
    expect(resolveVoice(info, undefined)).toBe('marin');
  });

  it('validates VoiceChoiceUpdate, VoiceAzureConfigUpdate, and VoiceSampleResult', () => {
    expect(isVoiceChoiceUpdate({ provider: 'gpt-live' })).toBe(true);
    expect(isVoiceChoiceUpdate({ provider: 'gpt-live', voice: 'en-US:Aria_1' })).toBe(true);
    expect(isVoiceChoiceUpdate({ provider: 'gpt-live', voice: '' })).toBe(false);
    expect(isVoiceChoiceUpdate({ provider: 'gpt-live', voice: null })).toBe(false);
    expect(isVoiceChoiceUpdate({ provider: 'gpt-live', extra: true })).toBe(false);

    expect(isVoiceAzureConfigUpdate({ endpoint: 'https://a.services.ai.azure.com' })).toBe(true);
    expect(isVoiceAzureConfigUpdate({ endpoint: '', tenantId: '' })).toBe(true);
    expect(isVoiceAzureConfigUpdate({ endpoint: 'x'.repeat(257) })).toBe(false);
    expect(isVoiceAzureConfigUpdate({ endpoint: '', tenantId: 'x'.repeat(65) })).toBe(false);
    expect(isVoiceAzureConfigUpdate({ endpoint: '', extra: 1 })).toBe(false);

    expect(isVoiceSampleResult({ ok: true, sampleId: 'smp1', answerSdp: 'v=0', maxMs: 5000 })).toBe(true);
    expect(isVoiceSampleResult({ ok: true, sampleId: 'smp1', answerSdp: 'v=0', maxMs: 0 })).toBe(false);
    expect(isVoiceSampleResult({ ok: true, sampleId: 'smp1', answerSdp: 'v=0', maxMs: 5001 })).toBe(false);
    expect(isVoiceSampleResult({ ok: true, sampleId: 'smp1', answerSdp: 'v=0', maxMs: 1000, extra: 1 })).toBe(false);

    expect(isVoiceSampleResult({ ok: false, code: 'call_active', message: 'busy' })).toBe(true);
    expect(isVoiceSampleResult({ ok: false, code: 'bogus', message: 'nope' })).toBe(false);
    expect(isVoiceSampleResult({ ok: false, code: 'off', message: 'off', extra: 1 })).toBe(false);
    expect(isVoiceSampleResult(null)).toBe(false);
  });
});
