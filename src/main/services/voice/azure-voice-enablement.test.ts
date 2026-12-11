/**
 * MBP Azure Voice Live enablement contract tests (offline, mocked only — zero live Azure calls or `az` invocations):
 * 1. Own experimental toggle (`voiceAzureLive`) gated behind BOTH `voiceDispatcher` and `voiceAzureLive`; off means no surface and no writes.
 * 2. Foundry endpoint validation (custom-subdomain https only) and Entra-only auth via `az account get-access-token --scope https://ai.azure.com/.default --output json` with no shell and no API keys.
 * 3. Voices restricted strictly to default AvaNeural and MAI Harper (MAI-Voice-2-Flash).
 * 4. Explicit pricing mode (`per-minute | token | unknown`); `unknown` and `token` never display as $0 or free and show "price unknown".
 * 5. Provider-aware disclosure (GPT-Live stays at v2; Azure versions separately at v1) with consent binding `{ provider, version, noticeHash, intendedHost, session }`:
 *    - switch provider; switch back; notice-change invalidation; host-change invalidation; selection change while start is in flight.
 * 6. Approval boundary: Azure never creates a ConsentArbiter; relay frames and transcripts never confer approval or consent.
 * 7. Phone v1 start wire (`{ transport, offerSdp }` without dataPortId) fails closed with `not_supported`.
 * 8. Negative token leak test with a fake Entra token string across IPC, files, consent records, settings, and logs.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  disk: new Map<string, unknown>(),
  flags: { voiceDispatcher: false, voiceAzureLive: false } as Record<string, boolean>,
  dispatcherAvailable: true,
  consentArbiterCreated: 0,
  appLogCalls: [] as unknown[][],
  resolveProcessLaunch: vi.fn((
    binary: string,
    args: string[],
    _env?: NodeJS.ProcessEnv,
    _cwd?: string,
    _options?: { allowBatch?: boolean },
  ): { binary: string; args: string[]; windowsVerbatimArguments?: boolean } => ({ binary, args })),
}));

vi.mock('../../util/process-launch', () => ({
  resolveProcessLaunch: (
    binary: string,
    args: string[],
    env?: NodeJS.ProcessEnv,
    cwd?: string,
    options?: { allowBatch?: boolean },
  ) => h.resolveProcessLaunch(binary, args, env, cwd, options),
}));

vi.mock('../log-service', () => ({
  appLog: vi.fn((...args: unknown[]) => { h.appLogCalls.push(args); }),
}));
vi.mock('../settings-store', () => ({
  createSettingsStore: <T>(file: string, defaults: T, migrate?: (raw: Record<string, unknown>) => T) => ({
    get: () => (h.disk.has(file) ? (migrate ? migrate(h.disk.get(file) as Record<string, unknown>) : h.disk.get(file)) : defaults) as T,
    save: async (value: T) => { h.disk.set(file, value); },
  }),
}));
vi.mock('../experimental-settings', () => ({
  getSettings: () => ({ ...h.flags }),
  // Graduated for v1.0, as the real module reads it: on unless saved false.
  isGraduatedFeatureOn: (key: string) => h.flags[key] !== false,
}));
vi.mock('../../util/shell', () => ({
  getShellEnvironment: () => ({ OPENAI_API_KEY: 'sk-test-openai-mock' }),
  readLoginShellEnvironmentUncached: async () => ({ OPENAI_API_KEY: 'sk-test-openai-mock' }),
}));
vi.mock('./dispatcher-port', () => ({
  createDispatcherPort: () => ({
    available: () => h.dispatcherAvailable,
    displayName: () => 'Navi',
    personality: () => ({ preset: 'friendly', text: '' }),
    waitingOnPerson: () => null,
    onDispatcherEvent: () => () => undefined,
    sendVoiceMessage: vi.fn(async () => ({ kind: 'sent', messageId: 'm1' })),
    sendCallContextRequest: vi.fn(() => ({ sent: Promise.resolve({ kind: 'unavailable' as const }), cancel: vi.fn() })),
    addVoiceNote: vi.fn(async () => undefined),
    turnCarries: () => false,
    turnIsNews: () => false,
  }),
}));
vi.mock('./consent-arbiter', () => ({
  ConsentArbiter: class {
    constructor() { h.consentArbiterCreated++; }
    stop(): void { /* noop */ }
    onLine(): () => void { return () => undefined; }
    takeLine(): null { return null; }
    needsYouLine(fallback: string): string { return fallback; }
    takeAnsweredDelegation(): boolean { return false; }
    pendingCount(): number { return 0; }
  },
}));
vi.mock('./voice-call-log', () => ({
  followCall: () => ({ startedAt: Date.now(), onEvent: () => undefined, onEnded: () => undefined, setUnspokenUpdates: () => undefined }),
  redactTranscriptText: (text: string) => text,
}));
vi.mock('./gpt-live-backend', async () => {
  const { GPT_LIVE_DESCRIPTOR } = await import('../../../shared/voice');
  const { FakeVoiceSession } = await import('./__tests__/fake-voice-backend');
  return {
    gptLiveBackend: {
      info: GPT_LIVE_DESCRIPTOR,
      create: vi.fn(async () => new FakeVoiceSession('gpt_1')),
    },
  };
});

import {
  AZURE_VOICE_DISCLOSURE_VERSION,
  AZURE_VOICE_LIVE_PROVIDER_ID,
  AZURE_VOICE_LIVE_TOKEN_SCOPE,
  SPOKEN_APPROVALS_ON_DISCLOSURE,
  VOICE_AZURE_FLAG,
  VOICE_DISCLOSURE_VERSION,
  VOICE_DISPATCHER_FLAG,
  formatVoiceProviderPricing,
  formatVoiceUsage,
  isVoiceAzureConfigUpdate,
  isVoiceUsageToday,
  normalizeAzureTenantId,
  normalizeAzureVoiceEndpoint,
} from '../../../shared/voice';
import {
  AZURE_CLI_TOKEN_ARGS,
  _setAzureCliEnvForTesting,
  _setAzureCliExecForTesting,
  _setAzureCliResolverForTesting,
  azureCliExtraPaths,
  azureCliTokenArgs,
  fetchAzureCliAccessToken,
} from '../../util/azure-cli-token';
import { _resetVoiceSettingsForTesting, readVoiceChoices } from './voice-settings';
import { spokenApprovalsFor } from './spoken-approvals';
import {
  _resetVoiceDisclosureForTesting,
  acceptVoiceDisclosure,
  invalidatePendingVoiceDisclosures,
  isVoiceDisclosureAccepted,
  issueVoiceDisclosurePrompt,
} from './disclosure';
import {
  _resetAzureSignInStatusForTesting,
  _setDisclosureNoticeOverrideForTesting,
  availableVoiceBackends,
  checkAzureVoiceSignInAgain,
  currentVoiceDisclosureContext,
  disclosureContextForBackend,
  saveAzureVoiceSettingsConfig,
  saveVoiceSettingsChoice,
  selectedVoiceBackend,
  voiceSettingsState,
} from './voice-backends';
import {
  ENABLED_AZURE_VOICES,
  _setAzureCredentialProviderForTesting,
  azureVoiceLiveBackend,
  readAzureVoiceConfig,
  resolveAzureEntraCredential,
} from './azure-voice-wiring';
import { _resetVoiceDataPortsForTesting, claimVoiceDataPort, createVoiceDataPort } from './voice-data-port';
import { VoiceUsageMeter, readVoiceUsageToday } from './usage';
import {
  VoiceServiceError,
  _setVoiceBackendForTesting,
  _setVoiceUsageDepsForTesting,
  onVoiceSessionEnded,
  onVoiceSettingsChanged,
  startVoiceSession,
  stopVoiceSession,
} from './voice-session-service';
import { FakeVoiceSession } from './__tests__/fake-voice-backend';
import { AzureVoiceLiveError, azureVoiceLiveCallsUrl } from './azure-voice-live-backend';

const ENDPOINT_1 = 'https://sample-foundry-a.services.ai.azure.com';
const ENDPOINT_2 = 'https://sample-foundry-b.cognitiveservices.azure.com';
const OFFER_NO_PORT = { transport: 'webrtc' as const, offerSdp: 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n' };
const FAKE_TOKEN = 'eyJ0eXAiOiJKV1Qi.AZURETESTLEAKSENTINEL-88888888.c2ln';

beforeEach(async () => {
  await stopVoiceSession('stopped');
  h.disk.clear();
  h.flags = { [VOICE_DISPATCHER_FLAG]: false, [VOICE_AZURE_FLAG]: false };
  h.dispatcherAvailable = true;
  h.consentArbiterCreated = 0;
  h.appLogCalls = [];
  h.resolveProcessLaunch.mockReset();
  h.resolveProcessLaunch.mockImplementation((binary: string, args: string[]) => ({ binary, args }));
  _resetVoiceSettingsForTesting();
  _resetVoiceDisclosureForTesting();
  _resetAzureSignInStatusForTesting();
  _setDisclosureNoticeOverrideForTesting(undefined);
  _setAzureCliExecForTesting(undefined);
  _setAzureCliResolverForTesting(undefined);
  _setAzureCliEnvForTesting(undefined);
  _setAzureCredentialProviderForTesting(undefined);
  _setVoiceBackendForTesting(undefined);
  _setVoiceUsageDepsForTesting({});
  _resetVoiceDataPortsForTesting();
});

describe('1. Gating: Azure follows Voice only (off means no surface and no writes)', () => {
  it.each([
    ['both off', false, false],
    ['voiceDispatcher off, old voiceAzureLive on', false, true],
  ])('hides Azure everywhere and refuses writes when %s', async (_label, voiceOn, azureOn) => {
    h.flags = { [VOICE_DISPATCHER_FLAG]: voiceOn, [VOICE_AZURE_FLAG]: azureOn };
    expect(availableVoiceBackends().map((b) => b.info.id)).toEqual(['gpt-live']);
    expect(selectedVoiceBackend().info.id).toBe('gpt-live');
    const state = voiceSettingsState();
    expect(state.providers.map((p) => p.id)).toEqual(['gpt-live']);
    expect(JSON.stringify(state)).not.toContain(AZURE_VOICE_LIVE_PROVIDER_ID);

    await expect(saveVoiceSettingsChoice({ provider: AZURE_VOICE_LIVE_PROVIDER_ID })).rejects.toThrow();
    await expect(saveAzureVoiceSettingsConfig({ endpoint: ENDPOINT_1 })).rejects.toThrow();
    expect(h.disk.size).toBe(0);
  });

  it('SPEND GUARD (v1.0 graduation): with nothing saved, Azure is offered but GPT-Live stays the default provider, and nothing Azure runs or is saved', async () => {
    h.flags = {};
    const resolveSpy = vi.fn(() => '/opt/homebrew/bin/az');
    const execSpy = vi.fn(async () => JSON.stringify({ accessToken: FAKE_TOKEN }));
    const credentialSpy = vi.fn(async () => null);
    _setAzureCliResolverForTesting(resolveSpy);
    _setAzureCliExecForTesting(execSpy);
    _setAzureCredentialProviderForTesting(credentialSpy);

    expect(availableVoiceBackends().map((b) => b.info.id)).toEqual(['gpt-live', AZURE_VOICE_LIVE_PROVIDER_ID]);
    expect(selectedVoiceBackend().info.id).toBe('gpt-live');
    const state = voiceSettingsState();
    expect(state.provider).toBe('gpt-live');
    expect(currentVoiceDisclosureContext().provider).toBe('gpt-live');
    // Choosing a GPT-Live voice keeps GPT-Live; Azure is only ever chosen by the person.
    await saveVoiceSettingsChoice({ provider: 'gpt-live', voice: 'cedar' });
    expect(readVoiceChoices().provider).toBe('gpt-live');
    expect(selectedVoiceBackend().info.id).toBe('gpt-live');

    expect(resolveSpy).not.toHaveBeenCalled();
    expect(execSpy).not.toHaveBeenCalled();
    expect(credentialSpy).not.toHaveBeenCalled();
    expect(h.resolveProcessLaunch).not.toHaveBeenCalled();
    expect(JSON.stringify([...h.disk.values()])).not.toContain(AZURE_VOICE_LIVE_PROVIDER_ID);
  });

  it('SPEND GUARD (review of #5660): an Azure pick saved in preview on a host that turned the Azure switch off uses GPT-Live until Azure is picked again', async () => {
    h.flags = { [VOICE_DISPATCHER_FLAG]: true, [VOICE_AZURE_FLAG]: false };
    h.disk.set('voice-settings.json', { provider: AZURE_VOICE_LIVE_PROVIDER_ID, voices: { [AZURE_VOICE_LIVE_PROVIDER_ID]: 'en-US-AvaNeural' }, azureEndpoint: ENDPOINT_1 });
    const resolveSpy = vi.fn(() => '/opt/homebrew/bin/az');
    const execSpy = vi.fn(async () => JSON.stringify({ accessToken: FAKE_TOKEN }));
    const credentialSpy = vi.fn(async () => null);
    _setAzureCliResolverForTesting(resolveSpy);
    _setAzureCliExecForTesting(execSpy);
    _setAzureCredentialProviderForTesting(credentialSpy);

    // Azure is offered, but the old pick doesn't count: GPT-Live everywhere.
    expect(availableVoiceBackends().map((b) => b.info.id)).toEqual(['gpt-live', AZURE_VOICE_LIVE_PROVIDER_ID]);
    expect(selectedVoiceBackend().info.id).toBe('gpt-live');
    expect(voiceSettingsState().provider).toBe('gpt-live');
    expect(currentVoiceDisclosureContext().provider).toBe('gpt-live');
    expect(resolveSpy).not.toHaveBeenCalled();
    expect(execSpy).not.toHaveBeenCalled();
    expect(credentialSpy).not.toHaveBeenCalled();
    expect(h.resolveProcessLaunch).not.toHaveBeenCalled();
    // Nothing is rewritten: not the saved provider, and not the old flag.
    expect(readVoiceChoices().provider).toBe(AZURE_VOICE_LIVE_PROVIDER_ID);
    expect(readVoiceChoices().providerChoiceVersion).toBeUndefined();
    expect(h.flags[VOICE_AZURE_FLAG]).toBe(false);

    // A fresh pick of Azure records the marker and counts.
    await saveVoiceSettingsChoice({ provider: AZURE_VOICE_LIVE_PROVIDER_ID });
    expect(readVoiceChoices()).toMatchObject({ provider: AZURE_VOICE_LIVE_PROVIDER_ID, providerChoiceVersion: 1 });
    expect(selectedVoiceBackend().info.id).toBe(AZURE_VOICE_LIVE_PROVIDER_ID);
    expect(voiceSettingsState().provider).toBe(AZURE_VOICE_LIVE_PROVIDER_ID);
    expect(h.flags[VOICE_AZURE_FLAG]).toBe(false);
    expect(execSpy).not.toHaveBeenCalled();
  });

  it('an Azure pick saved in preview still counts where the old Azure switch was never turned off', () => {
    h.flags = { [VOICE_DISPATCHER_FLAG]: true, [VOICE_AZURE_FLAG]: true };
    h.disk.set('voice-settings.json', { provider: AZURE_VOICE_LIVE_PROVIDER_ID, voices: {} });
    expect(selectedVoiceBackend().info.id).toBe(AZURE_VOICE_LIVE_PROVIDER_ID);
  });

  it('ignores a leftover voiceAzureLive false: Azure is still offered, never selected', () => {
    h.flags = { [VOICE_AZURE_FLAG]: false };
    expect(availableVoiceBackends().map((b) => b.info.id)).toEqual(['gpt-live', AZURE_VOICE_LIVE_PROVIDER_ID]);
    expect(voiceSettingsState().providers.map((p) => p.id)).toEqual(['gpt-live', AZURE_VOICE_LIVE_PROVIDER_ID]);
    expect(selectedVoiceBackend().info.id).toBe('gpt-live');
    expect(voiceSettingsState().provider).toBe('gpt-live');
  });

  it('Spoken approvals never applies to Azure Voice Live, even when turned on', async () => {
    h.flags = { [VOICE_DISPATCHER_FLAG]: true, voiceSpokenApprovals: true };
    expect(spokenApprovalsFor(azureVoiceLiveBackend.info)).toBe(false);
    await saveVoiceSettingsChoice({ provider: AZURE_VOICE_LIVE_PROVIDER_ID });
    const bullets = currentVoiceDisclosureContext().bullets;
    expect(bullets).toContain('Voice never answers approvals or permission requests. Spoken approvals are off for this provider; approvals wait for a tap in Clubhouse.');
    expect(bullets).not.toContain(SPOKEN_APPROVALS_ON_DISCLOSURE);
  });

  it('exposes Azure whenever voiceDispatcher is on', () => {
    h.flags = { [VOICE_DISPATCHER_FLAG]: true };
    expect(availableVoiceBackends().map((b) => b.info.id)).toEqual(['gpt-live', AZURE_VOICE_LIVE_PROVIDER_ID]);
    const state = voiceSettingsState();
    expect(state.providers.map((p) => p.id)).toEqual(['gpt-live', AZURE_VOICE_LIVE_PROVIDER_ID]);
  });
});

describe('2. Config validation and Entra-only auth (no API keys, no shell)', () => {
  it('validates custom-subdomain https endpoints only', () => {
    expect(normalizeAzureVoiceEndpoint('https://My-Resource.Services.AI.Azure.com/')).toBe('https://my-resource.services.ai.azure.com');
    expect(normalizeAzureVoiceEndpoint('https://my-res.cognitiveservices.azure.com')).toBe('https://my-res.cognitiveservices.azure.com');
    for (const bad of [
      '',
      'http://my-res.cognitiveservices.azure.com',
      'https://example.com',
      'https://my-res.cognitiveservices.azure.com/extra/path',
      'https://my-res.cognitiveservices.azure.com:8443',
      'https://user:pass@my-res.cognitiveservices.azure.com',
      'https://my-res.cognitiveservices.azure.com/?api-key=secret',
      'https://cognitiveservices.azure.com',
    ]) {
      expect(normalizeAzureVoiceEndpoint(bad), bad).toBeNull();
    }
  });

  it('fetches Entra tokens via az CLI v2 --scope https://ai.azure.com/.default with resolved binary, login-shell env, no shell, no dual-audience retry, and never logs token text', async () => {
    h.flags = { [VOICE_DISPATCHER_FLAG]: true, [VOICE_AZURE_FLAG]: true };
    await saveAzureVoiceSettingsConfig({ endpoint: ENDPOINT_1 });
    const cfg = readAzureVoiceConfig();
    expect(cfg).toEqual({ endpoint: ENDPOINT_1, model: 'gpt-realtime' });
    expect(azureVoiceLiveCallsUrl(cfg!)).toBe(
      'wss://sample-foundry-a.services.ai.azure.com/voice-live/realtime/calls?api-version=2026-07-15&model=gpt-realtime',
    );

    // Pinned exact CLI v2 argument array.
    expect(AZURE_VOICE_LIVE_TOKEN_SCOPE).toBe('https://ai.azure.com/.default');
    expect(AZURE_CLI_TOKEN_ARGS).toEqual([
      'account',
      'get-access-token',
      '--scope',
      'https://ai.azure.com/.default',
      '--output',
      'json',
    ]);

    // Well-known install paths include Homebrew on POSIX and Azure CLI2 az.cmd on Windows.
    expect(azureCliExtraPaths('darwin')).toContain('/opt/homebrew/bin/az');
    expect(azureCliExtraPaths('win32', { ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)' })).toEqual([
      'C:\\Program Files\\Microsoft SDKs\\Azure\\CLI2\\wbin\\az.cmd',
      'C:\\Program Files (x86)\\Microsoft SDKs\\Azure\\CLI2\\wbin\\az.cmd',
    ]);

    // Resolved binary (e.g. Homebrew on Finder-launched macOS) + login-shell env are passed to execFile with shell: false.
    const resolveSpy = vi.fn(() => '/opt/homebrew/bin/az');
    const execSpy = vi.fn(async () => JSON.stringify({ accessToken: FAKE_TOKEN }));
    _setAzureCliResolverForTesting(resolveSpy);
    _setAzureCliEnvForTesting(() => ({ PATH: '/opt/homebrew/bin:/usr/bin', HOME: '/Users/example' }));
    _setAzureCliExecForTesting(execSpy);

    const tokenRes = await fetchAzureCliAccessToken();
    expect(tokenRes).toEqual({ ok: true, token: FAKE_TOKEN });
    expect(resolveSpy).toHaveBeenCalledTimes(1);
    expect(execSpy).toHaveBeenCalledTimes(1);
    expect(execSpy).toHaveBeenCalledWith(
      '/opt/homebrew/bin/az',
      ['account', 'get-access-token', '--scope', 'https://ai.azure.com/.default', '--output', 'json'],
      expect.objectContaining({
        shell: false,
        windowsHide: true,
        env: expect.objectContaining({ PATH: '/opt/homebrew/bin:/usr/bin' }),
      }),
    );
    expect(h.resolveProcessLaunch).toHaveBeenCalledWith(
      '/opt/homebrew/bin/az',
      ['account', 'get-access-token', '--scope', 'https://ai.azure.com/.default', '--output', 'json'],
      expect.objectContaining({ PATH: '/opt/homebrew/bin:/usr/bin' }),
      expect.any(String),
      { allowBatch: true },
    );

    // Windows az.cmd batch launch via resolveProcessLaunch (allowBatch: true, fixed args, windowsVerbatimArguments).
    const winCmd = 'C:\\Program Files\\Microsoft SDKs\\Azure\\CLI2\\wbin\\az.cmd';
    const winLaunchArgs = ['/d', '/v:off', '/s', '/c', '""C:\\Program Files\\Microsoft SDKs\\Azure\\CLI2\\wbin\\az.cmd" account get-access-token --scope https://ai.azure.com/.default --output json"'];
    _setAzureCliResolverForTesting(() => winCmd);
    h.resolveProcessLaunch.mockReturnValueOnce({
      binary: 'C:\\Windows\\System32\\cmd.exe',
      args: winLaunchArgs,
      windowsVerbatimArguments: true,
    });
    execSpy.mockClear();
    expect(await fetchAzureCliAccessToken()).toEqual({ ok: true, token: FAKE_TOKEN });
    expect(execSpy).toHaveBeenCalledWith(
      'C:\\Windows\\System32\\cmd.exe',
      winLaunchArgs,
      expect.objectContaining({ shell: false, windowsHide: true, windowsVerbatimArguments: true }),
    );
    _setAzureCliResolverForTesting(resolveSpy);

    const cred = await resolveAzureEntraCredential();
    expect(cred?.kind).toBe('entra');
    expect(String(cred)).toBe('[redacted]');
    expect(JSON.stringify(cred)).toBe('"[redacted]"');
    expect(JSON.stringify(h.appLogCalls)).not.toContain('AZURETESTLEAKSENTINEL');

    // Distinct cli_missing state when az is not found vs sign_in_required when az fails (not signed in).
    _setAzureCliResolverForTesting(() => { throw new Error('Could not find any of [az] on PATH.'); });
    expect(await checkAzureVoiceSignInAgain()).toBe('cli_missing');
    expect(voiceSettingsState().providers.find((p) => p.id === AZURE_VOICE_LIVE_PROVIDER_ID)?.azureAuthStatus).toBe('cli_missing');

    const failSpy = vi.fn(async () => { throw new Error(`az stderr leaked ${FAKE_TOKEN}`); });
    _setAzureCliResolverForTesting(() => '/opt/homebrew/bin/az');
    _setAzureCliExecForTesting(failSpy);
    expect(await checkAzureVoiceSignInAgain()).toBe('sign_in_required');
    expect(failSpy).toHaveBeenCalledTimes(1); // No dual-audience retry!
    expect(voiceSettingsState().providers.find((p) => p.id === AZURE_VOICE_LIVE_PROVIDER_ID)?.azureAuthStatus).toBe('sign_in_required');
    expect(JSON.stringify(h.appLogCalls)).not.toContain('AZURETESTLEAKSENTINEL');
  });
});

describe('3. Restricted Azure voice catalog', () => {
  it('offers ONLY default AvaNeural and MAI Harper (MAI-Voice-2-Flash)', async () => {
    h.flags = { [VOICE_DISPATCHER_FLAG]: true, [VOICE_AZURE_FLAG]: true };
    expect(ENABLED_AZURE_VOICES.map((v) => v.id)).toEqual([
      'en-US-AvaNeural',
      'en-US-Harper:MAI-Voice-2-Flash',
    ]);
    expect(azureVoiceLiveBackend.info.defaultVoice).toBe('en-US-AvaNeural');
    expect(azureVoiceLiveBackend.info.voices).toEqual(ENABLED_AZURE_VOICES);

    await saveVoiceSettingsChoice({ provider: AZURE_VOICE_LIVE_PROVIDER_ID, voice: 'en-US-Harper:MAI-Voice-2-Flash' });
    expect(readVoiceChoices().voices[AZURE_VOICE_LIVE_PROVIDER_ID]).toBe('en-US-Harper:MAI-Voice-2-Flash');

    await expect(saveVoiceSettingsChoice({ provider: AZURE_VOICE_LIVE_PROVIDER_ID, voice: 'en-US-AvaMultilingualNeural' })).rejects.toThrow();
    await expect(saveVoiceSettingsChoice({ provider: AZURE_VOICE_LIVE_PROVIDER_ID, voice: 'en-US-Ava:DragonHDLatestNeural' })).rejects.toThrow();
  });
});

describe('4. Explicit pricing mode (unknown and token never display as $0 or free)', () => {
  it('formats unknown and token pricing without $0 or free and shows "price unknown"', () => {
    const unknownProvider = formatVoiceProviderPricing({ pricingMode: 'unknown', activePerMin: null });
    const unknownWithZero = formatVoiceProviderPricing({ pricingMode: 'unknown', activePerMin: 0 });
    const tokenProvider = formatVoiceProviderPricing({ pricingMode: 'token', activePerMin: null });
    const perMinuteProvider = formatVoiceProviderPricing({ pricingMode: 'per-minute', activePerMin: 0.05 });

    for (const line of [unknownProvider, unknownWithZero, tokenProvider]) {
      expect(line.toLowerCase()).toContain('price unknown');
      expect(line).not.toMatch(/\$0|free/i);
    }
    expect(perMinuteProvider).toBe('About $0.05/min while active.');

    const unknownUsage = formatVoiceUsage({ minutes: 4, dollars: null, pricingMode: 'unknown' });
    const tokenUsage = formatVoiceUsage({ minutes: 4, dollars: null, pricingMode: 'token' });
    expect(unknownUsage).toBe('4 min, price unknown');
    expect(tokenUsage).toBe('4 min, billed per token (price unknown)');
    expect(unknownUsage).not.toMatch(/\$0|free/i);
    expect(tokenUsage).not.toMatch(/\$0|free/i);

    expect(isVoiceUsageToday({ minutes: 2, dollars: null, pricingMode: 'unknown' })).toBe(true);
    expect(isVoiceUsageToday({ minutes: 2, dollars: null, pricingMode: 'token' })).toBe(true);
    expect(isVoiceUsageToday({ minutes: 2, dollars: 0, pricingMode: 'unknown' })).toBe(false);

    // Usage meter for unknown/token never computes $0.
    const store = { data: { day: '2026-12-08', activeSeconds: 120, standbySeconds: 0 }, get() { return this.data; }, save(d: typeof this.data) { this.data = d; } };
    const unknownRead = readVoiceUsageToday({ store, now: () => new Date(2026, 11, 8, 12).getTime(), pricingMode: 'unknown', activePerMin: null, standbyPerMin: null });
    expect(unknownRead).toEqual({ minutes: 2, dollars: null, pricingMode: 'unknown' });
    expect(formatVoiceUsage(unknownRead)).toBe('2 min, price unknown');

    const meter = new VoiceUsageMeter(() => undefined, {
      store,
      now: () => new Date(2026, 11, 8, 12).getTime(),
      elapsed: () => 0,
      setTimer: () => null,
      clearTimer: () => undefined,
      pricingMode: 'token',
      activePerMin: null,
      standbyPerMin: null,
    });
    meter.start();
    expect(meter.today()).toEqual({ minutes: 2, dollars: null, pricingMode: 'token' });
    meter.stop();
  });
});

describe('5. Provider-aware disclosure and consent binding', () => {
  beforeEach(async () => {
    h.flags = { [VOICE_DISPATCHER_FLAG]: true, [VOICE_AZURE_FLAG]: true };
    await saveAzureVoiceSettingsConfig({ endpoint: ENDPOINT_1 });
  });

  it('keeps VOICE_DISCLOSURE_VERSION=2 for GPT-Live compatibility, versions Azure separately, switches cleanly, and preserves A when switching back', async () => {
    expect(VOICE_DISCLOSURE_VERSION).toBe(2);
    expect(AZURE_VOICE_DISCLOSURE_VERSION).toBe(1);

    // Existing saved v2 GPT-Live acceptance stays valid for GPT-Live, NEVER valid for Azure!
    h.disk.set('voice-disclosure.json', { version: 2, accepted: true });
    expect(isVoiceDisclosureAccepted(currentVoiceDisclosureContext())).toBe(true);

    // Switch to Azure: GPT-Live v2 consent does NOT carry over; Azure notice names Microsoft Azure & intended host.
    await saveVoiceSettingsChoice({ provider: AZURE_VOICE_LIVE_PROVIDER_ID });
    const azureCtx = currentVoiceDisclosureContext();
    expect(azureCtx.provider).toBe(AZURE_VOICE_LIVE_PROVIDER_ID);
    expect(azureCtx.version).toBe(AZURE_VOICE_DISCLOSURE_VERSION);
    expect(azureCtx.intendedHost).toBe('sample-foundry-a.services.ai.azure.com');
    expect(azureCtx.bullets.join(' ')).toContain('Microsoft Azure');
    expect(azureCtx.bullets.join(' ')).toContain('sample-foundry-a.services.ai.azure.com');
    expect(azureCtx.bullets.join(' ')).toContain('price unknown');
    expect(isVoiceDisclosureAccepted(azureCtx)).toBe(false);

    // Unbound acceptance for Azure is REFUSED and writes nothing (MEDIUM 3).
    expect(await acceptVoiceDisclosure(azureCtx)).toBe(false);
    expect(isVoiceDisclosureAccepted(azureCtx)).toBe(false);

    // Azure cannot start until bound Azure disclosure is accepted.
    await expect(startVoiceSession(OFFER_NO_PORT)).rejects.toMatchObject({ code: 'disclosure' });

    // Switch back to GPT-Live: still accepted without asking again while GPT-Live notice is unchanged.
    await saveVoiceSettingsChoice({ provider: 'gpt-live' });
    expect(isVoiceDisclosureAccepted(currentVoiceDisclosureContext())).toBe(true);

    // Azure selected with no endpoint sets needsConfig=true before showing any disclosure dialog (LOW 5).
    await saveAzureVoiceSettingsConfig({ endpoint: '' });
    await saveVoiceSettingsChoice({ provider: AZURE_VOICE_LIVE_PROVIDER_ID });
    const unconfiguredPrompt = issueVoiceDisclosurePrompt(currentVoiceDisclosureContext());
    expect(unconfiguredPrompt.needsConfig).toBe(true);
    expect(unconfiguredPrompt.intendedHost).toBe('');
    expect(unconfiguredPrompt.accepted).toBe(false);
  });

  it('invalidates saved and pending acceptance when notice text or intended host changes (only for the changed provider)', async () => {
    // Accept both GPT-Live and Azure.
    const gptPrompt = issueVoiceDisclosurePrompt(currentVoiceDisclosureContext());
    await acceptVoiceDisclosure(currentVoiceDisclosureContext(), {
      provider: gptPrompt.provider, version: gptPrompt.version, noticeHash: gptPrompt.noticeHash,
      intendedHost: gptPrompt.intendedHost, session: gptPrompt.session,
    });
    await saveVoiceSettingsChoice({ provider: AZURE_VOICE_LIVE_PROVIDER_ID });
    const azPrompt = issueVoiceDisclosurePrompt(currentVoiceDisclosureContext());
    await acceptVoiceDisclosure(currentVoiceDisclosureContext(), {
      provider: azPrompt.provider, version: azPrompt.version, noticeHash: azPrompt.noticeHash,
      intendedHost: azPrompt.intendedHost, session: azPrompt.session,
    });
    expect(isVoiceDisclosureAccepted(currentVoiceDisclosureContext())).toBe(true);

    // Issue a pending challenge, then mutate Azure's notice text.
    const pendingBefore = issueVoiceDisclosurePrompt(currentVoiceDisclosureContext());
    _setDisclosureNoticeOverrideForTesting((id) => (
      id === AZURE_VOICE_LIVE_PROVIDER_ID ? ['Updated Microsoft Azure notice v3.1'] : undefined
    ));

    // Azure's saved acceptance is now invalid, and the old pending binding is refused.
    expect(isVoiceDisclosureAccepted(currentVoiceDisclosureContext())).toBe(false);
    expect(await acceptVoiceDisclosure(currentVoiceDisclosureContext(), {
      provider: pendingBefore.provider, version: pendingBefore.version, noticeHash: pendingBefore.noticeHash,
      intendedHost: pendingBefore.intendedHost, session: pendingBefore.session,
    })).toBe(false);

    // GPT-Live's saved acceptance is unaffected!
    await saveVoiceSettingsChoice({ provider: 'gpt-live' });
    expect(isVoiceDisclosureAccepted(currentVoiceDisclosureContext())).toBe(true);

    // Re-accept Azure on ENDPOINT_1, then change Azure's intended host to ENDPOINT_2 -> Azure invalidated!
    _setDisclosureNoticeOverrideForTesting(undefined);
    await saveVoiceSettingsChoice({ provider: AZURE_VOICE_LIVE_PROVIDER_ID });
    const azPrompt2 = issueVoiceDisclosurePrompt(currentVoiceDisclosureContext());
    expect(await acceptVoiceDisclosure(currentVoiceDisclosureContext(), {
      provider: azPrompt2.provider, version: azPrompt2.version, noticeHash: azPrompt2.noticeHash,
      intendedHost: azPrompt2.intendedHost, session: azPrompt2.session,
    })).toBe(true);
    expect(isVoiceDisclosureAccepted(currentVoiceDisclosureContext())).toBe(true);

    await saveAzureVoiceSettingsConfig({ endpoint: ENDPOINT_2 });
    expect(isVoiceDisclosureAccepted(currentVoiceDisclosureContext())).toBe(false);
    expect(JSON.stringify(h.disk.get('voice-disclosure.json'))).not.toContain('AZURETESTLEAKSENTINEL');
  });

  it('refuses a pending acceptance if provider switches while the modal is open', async () => {
    const gptPrompt = issueVoiceDisclosurePrompt(currentVoiceDisclosureContext());
    await saveVoiceSettingsChoice({ provider: AZURE_VOICE_LIVE_PROVIDER_ID });
    // Attempting to submit GPT-Live's pending binding after switching to Azure fails and writes nothing.
    expect(await acceptVoiceDisclosure(currentVoiceDisclosureContext(), {
      provider: gptPrompt.provider, version: gptPrompt.version, noticeHash: gptPrompt.noticeHash,
      intendedHost: gptPrompt.intendedHost, session: gptPrompt.session,
    })).toBe(false);
    expect(isVoiceDisclosureAccepted(currentVoiceDisclosureContext())).toBe(false);
    invalidatePendingVoiceDisclosures();
  });

  it('freezes and revalidates consent across an async start: changing selection in flight aborts and never starts the new provider on old consent', async () => {
    // Accept GPT-Live only (Azure is NOT accepted).
    const gptPrompt = issueVoiceDisclosurePrompt(currentVoiceDisclosureContext());
    await acceptVoiceDisclosure(currentVoiceDisclosureContext(), {
      provider: gptPrompt.provider, version: gptPrompt.version, noticeHash: gptPrompt.noticeHash,
      intendedHost: gptPrompt.intendedHost, session: gptPrompt.session,
    });

    // Make GPT-Live's create() pause in flight so we can switch selection to Azure mid-start.
    const { gptLiveBackend } = await import('./gpt-live-backend');
    let releaseCreate!: (s: FakeVoiceSession) => void;
    const pendingSession = new FakeVoiceSession('gpt_inflight');
    vi.mocked(gptLiveBackend.create).mockImplementationOnce(() => new Promise((resolve) => { releaseCreate = resolve; }));

    const starting = startVoiceSession(OFFER_NO_PORT);
    // Wait until create() is in flight.
    await vi.waitFor(() => expect(releaseCreate).toBeDefined());

    // User switches provider to Azure while start is in flight!
    await saveVoiceSettingsChoice({ provider: AZURE_VOICE_LIVE_PROVIDER_ID });
    releaseCreate(pendingSession);

    const err = await starting.catch((e) => e);
    expect(err).toBeInstanceOf(VoiceServiceError);
    expect((err as VoiceServiceError).code).toBe('disclosure');
    // The in-flight session was closed, and Azure was NOT started on GPT-Live's consent.
    expect(pendingSession.closeCalls).toBe(1);
    expect(isVoiceDisclosureAccepted(disclosureContextForBackend(azureVoiceLiveBackend.info))).toBe(false);
  });
});

describe('6 & 7. Approval boundary and phone v1 fail-closed', () => {
  it('disables ConsentArbiter for Azure so relay frames and transcripts can never confer approval', async () => {
    h.flags = { [VOICE_DISPATCHER_FLAG]: true, [VOICE_AZURE_FLAG]: true };
    await saveAzureVoiceSettingsConfig({ endpoint: ENDPOINT_1 });
    await saveVoiceSettingsChoice({ provider: AZURE_VOICE_LIVE_PROVIDER_ID });
    const prompt = issueVoiceDisclosurePrompt(currentVoiceDisclosureContext());
    await acceptVoiceDisclosure(currentVoiceDisclosureContext(), {
      provider: prompt.provider, version: prompt.version, noticeHash: prompt.noticeHash,
      intendedHost: prompt.intendedHost, session: prompt.session,
    });

    const fakeSession = new FakeVoiceSession('azvl_no_approval');
    _setVoiceBackendForTesting({
      info: azureVoiceLiveBackend.info,
      create: async () => fakeSession,
    });

    expect(azureVoiceLiveBackend.info.supportsVoiceApprovals).toBe(false);
    await startVoiceSession(OFFER_NO_PORT);
    expect(h.consentArbiterCreated).toBe(0);

    // Speaking "yes, approve it" on Azure never touches ConsentArbiter.
    fakeSession.hear('yes, approve it');
    expect(h.consentArbiterCreated).toBe(0);
    await stopVoiceSession('stopped');
  });

  it('fails closed with not_supported for a phone v1 offer (no dataPortId) without requesting an Azure credential', async () => {
    h.flags = { [VOICE_DISPATCHER_FLAG]: true, [VOICE_AZURE_FLAG]: true };
    await saveAzureVoiceSettingsConfig({ endpoint: ENDPOINT_1 });
    const execSpy = vi.fn();
    _setAzureCliExecForTesting(execSpy as never);
    const err = await azureVoiceLiveBackend.create(OFFER_NO_PORT, { instructions: 'test', idleTimeoutS: 0 }).catch((e) => e);
    expect(err).toBeInstanceOf(AzureVoiceLiveError);
    expect((err as AzureVoiceLiveError).code).toBe('not_supported');
    expect(execSpy).not.toHaveBeenCalled();
  });

  it('no-arg isVoiceDisclosureAccepted (used by voice-remote-handlers.ts) checks GPT-Live v2 only and never leaks Azure consent', async () => {
    h.flags = { [VOICE_DISPATCHER_FLAG]: true, [VOICE_AZURE_FLAG]: true };
    await saveAzureVoiceSettingsConfig({ endpoint: ENDPOINT_1 });
    await saveVoiceSettingsChoice({ provider: AZURE_VOICE_LIVE_PROVIDER_ID });
    const azPrompt = issueVoiceDisclosurePrompt(currentVoiceDisclosureContext());
    expect(await acceptVoiceDisclosure(currentVoiceDisclosureContext(), {
      provider: azPrompt.provider, version: azPrompt.version, noticeHash: azPrompt.noticeHash,
      intendedHost: azPrompt.intendedHost, session: azPrompt.session,
    })).toBe(true);
    // Only Azure is accepted -> no-arg check for GPT-Live remote calls MUST stay false.
    expect(isVoiceDisclosureAccepted()).toBe(false);
    // Once GPT-Live v2 is accepted -> no-arg check returns true.
    h.disk.set('voice-disclosure.json', { version: 2, accepted: true });
    expect(isVoiceDisclosureAccepted()).toBe(true);
  });

  it('ends quiet Azure calls via Clubhouse-side idle end (VOICE_STANDBY_END_MINUTES) and resets on activity', async () => {
    h.flags = { [VOICE_DISPATCHER_FLAG]: true, [VOICE_AZURE_FLAG]: true };
    await saveAzureVoiceSettingsConfig({ endpoint: ENDPOINT_1 });
    await saveVoiceSettingsChoice({ provider: AZURE_VOICE_LIVE_PROVIDER_ID });
    const prompt = issueVoiceDisclosurePrompt(currentVoiceDisclosureContext());
    expect(prompt.bullets.join(' ')).toContain('Dispatcher call context');
    expect(prompt.bullets.join(' ')).toContain('5 minutes');
    await acceptVoiceDisclosure(currentVoiceDisclosureContext(), {
      provider: prompt.provider, version: prompt.version, noticeHash: prompt.noticeHash,
      intendedHost: prompt.intendedHost, session: prompt.session,
    });

    let mono = 1_000;
    const timers: Array<{ at: number; fn: () => void; live: boolean }> = [];
    const store = {
      data: { day: '2026-12-08', activeSeconds: 0, standbySeconds: 0 },
      get() { return this.data; },
      save(next: typeof this.data) { this.data = next; },
    };
    _setVoiceUsageDepsForTesting({
      store,
      now: () => new Date(2026, 11, 8, 12).getTime(),
      elapsed: () => mono,
      setTimer: (fn, ms) => { const t = { at: mono + ms, fn, live: true }; timers.push(t); return t; },
      clearTimer: (handle) => { if (handle) (handle as { live: boolean }).live = false; },
    });
    const advance = async (ms: number) => {
      const until = mono + ms;
      for (;;) {
        const next = timers.filter((t) => t.live && t.at <= until).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        mono = next.at;
        next.live = false;
        next.fn();
        await Promise.resolve();
      }
      mono = until;
      await Promise.resolve();
    };

    const fakeSession = new FakeVoiceSession('azvl_idle_guard');
    _setVoiceBackendForTesting({
      info: azureVoiceLiveBackend.info,
      create: async () => fakeSession,
    });
    const endedEvents: Array<{ sessionId: string; reason: string }> = [];
    const off = onVoiceSessionEnded((e) => endedEvents.push(e));
    try {
      await startVoiceSession(OFFER_NO_PORT);

      // Activity after 4 minutes resets the 5-minute Clubhouse-side inactivity guard.
      await advance(4 * 60_000);
      expect(endedEvents).toHaveLength(0);
      fakeSession.hear('still talking');

      // Another 4 minutes later: still live (only 4 min since last activity).
      await advance(4 * 60_000);
      expect(endedEvents).toHaveLength(0);

      // One more quiet minute (total 5 min since last activity): ends with reason 'idle'.
      await advance(60_000);
      await vi.waitFor(() => expect(endedEvents).toEqual([{ sessionId: 'azvl_idle_guard', reason: 'idle' }]));
      await vi.waitFor(() => expect(fakeSession.closeCalls).toBe(1));
    } finally {
      off();
    }
  });

  it('cancels an in-flight Azure start when Voice turns off (startingProviderId); a leftover voiceAzureLive false cancels nothing', async () => {
    h.flags = { [VOICE_DISPATCHER_FLAG]: true, [VOICE_AZURE_FLAG]: true };
    await saveAzureVoiceSettingsConfig({ endpoint: ENDPOINT_1 });
    await saveVoiceSettingsChoice({ provider: AZURE_VOICE_LIVE_PROVIDER_ID });
    const azPrompt = issueVoiceDisclosurePrompt(currentVoiceDisclosureContext());
    await acceptVoiceDisclosure(currentVoiceDisclosureContext(), {
      provider: azPrompt.provider, version: azPrompt.version, noticeHash: azPrompt.noticeHash,
      intendedHost: azPrompt.intendedHost, session: azPrompt.session,
    });

    let releaseAzureCreate!: (s: FakeVoiceSession) => void;
    const pendingAzure = new FakeVoiceSession('azvl_inflight_flag_off');
    _setVoiceBackendForTesting({
      info: azureVoiceLiveBackend.info,
      create: () => new Promise((resolve) => { releaseAzureCreate = resolve; }),
    });

    const azureStarting = startVoiceSession(OFFER_NO_PORT);
    await vi.waitFor(() => expect(releaseAzureCreate).toBeDefined());

    // A saved voiceAzureLive false is ignored since v1.0, so it doesn't cancel the start.
    h.flags = { [VOICE_DISPATCHER_FLAG]: true, [VOICE_AZURE_FLAG]: false };
    await onVoiceSettingsChanged();
    // Turning Voice off does, then notify settings changed.
    h.flags = { [VOICE_DISPATCHER_FLAG]: false };
    await onVoiceSettingsChanged();
    releaseAzureCreate(pendingAzure);

    const err = await azureStarting.catch((e) => e);
    expect(err).toBeInstanceOf(VoiceServiceError);
    expect((err as VoiceServiceError).code).toBe('cancelled');
    expect(pendingAzure.closeCalls).toBe(1);

    // A leftover voiceAzureLive false while a GPT-Live start is in flight does NOT cancel GPT-Live either.
    _setVoiceBackendForTesting(undefined);
    h.flags = { [VOICE_DISPATCHER_FLAG]: true, [VOICE_AZURE_FLAG]: true };
    await saveVoiceSettingsChoice({ provider: 'gpt-live' });
    const gptPrompt = issueVoiceDisclosurePrompt(currentVoiceDisclosureContext());
    await acceptVoiceDisclosure(currentVoiceDisclosureContext(), {
      provider: gptPrompt.provider, version: gptPrompt.version, noticeHash: gptPrompt.noticeHash,
      intendedHost: gptPrompt.intendedHost, session: gptPrompt.session,
    });

    const { gptLiveBackend } = await import('./gpt-live-backend');
    let releaseGptCreate!: (s: FakeVoiceSession) => void;
    const pendingGpt = new FakeVoiceSession('gpt_inflight_azure_off');
    vi.mocked(gptLiveBackend.create).mockImplementationOnce(() => new Promise((resolve) => { releaseGptCreate = resolve; }));

    const gptStarting = startVoiceSession(OFFER_NO_PORT);
    await vi.waitFor(() => expect(releaseGptCreate).toBeDefined());

    h.flags = { [VOICE_DISPATCHER_FLAG]: true, [VOICE_AZURE_FLAG]: false };
    await onVoiceSettingsChanged();
    releaseGptCreate(pendingGpt);

    const started = await gptStarting;
    expect(started.sessionId).toBe('gpt_inflight_azure_off');
    await stopVoiceSession('stopped');
  });
});

describe('9. Optional tenant ID (#5306)', () => {
  const TENANT = 'aaaaaaaa-0000-4000-8000-000000000001';
  const savedTenant = () => voiceSettingsState().providers.find((p) => p.id === AZURE_VOICE_LIVE_PROVIDER_ID)?.azureTenantId;

  beforeEach(() => {
    h.flags = { [VOICE_DISPATCHER_FLAG]: true, [VOICE_AZURE_FLAG]: true };
  });

  it('accepts only a GUID or nothing', () => {
    expect(normalizeAzureTenantId(` ${TENANT.toUpperCase()} `)).toBe(TENANT);
    expect(normalizeAzureTenantId('  ')).toBe('');
    for (const bad of ['contoso.onmicrosoft.com', `${TENANT} --debug`, '$(whoami)', TENANT.slice(1), undefined]) {
      expect(normalizeAzureTenantId(bad), String(bad)).toBeNull();
    }
    expect(isVoiceAzureConfigUpdate({ endpoint: ENDPOINT_1, tenantId: TENANT })).toBe(true);
    expect(isVoiceAzureConfigUpdate({ endpoint: ENDPOINT_1, tenantId: 5 })).toBe(false);
    expect(isVoiceAzureConfigUpdate({ endpoint: ENDPOINT_1, subscription: TENANT })).toBe(false);
  });

  it('adds --tenant only when one is set, and never puts anything else in argv', async () => {
    expect(azureCliTokenArgs()).toEqual([...AZURE_CLI_TOKEN_ARGS]);
    expect(azureCliTokenArgs('')).toEqual([...AZURE_CLI_TOKEN_ARGS]);
    expect(azureCliTokenArgs(TENANT)).toEqual([...AZURE_CLI_TOKEN_ARGS, '--tenant', TENANT]);
    const execSpy = vi.fn(async () => JSON.stringify({ accessToken: FAKE_TOKEN }));
    _setAzureCliExecForTesting(execSpy);
    expect(await fetchAzureCliAccessToken(`${TENANT} --debug`)).toEqual({ ok: false, code: 'exec_failed' });
    expect(execSpy).not.toHaveBeenCalled();
  });

  it('round-trips the tenant and requests the token for it, never running account set', async () => {
    const calls: string[][] = [];
    _setAzureCliExecForTesting(async (_file, args) => {
      calls.push([...args]);
      return JSON.stringify({ accessToken: FAKE_TOKEN });
    });
    await saveAzureVoiceSettingsConfig({ endpoint: ENDPOINT_1, tenantId: TENANT.toUpperCase() });
    await saveVoiceSettingsChoice({ provider: AZURE_VOICE_LIVE_PROVIDER_ID });
    // A save that doesn't mention the tenant leaves it alone.
    await saveAzureVoiceSettingsConfig({ endpoint: ENDPOINT_2 });
    _resetVoiceSettingsForTesting();
    expect(readVoiceChoices()).toMatchObject({ azureEndpoint: ENDPOINT_2, azureTenantId: TENANT });
    expect(savedTenant()).toBe(TENANT);
    await resolveAzureEntraCredential();

    await saveAzureVoiceSettingsConfig({ endpoint: ENDPOINT_2, tenantId: '' });
    expect(readVoiceChoices().azureTenantId).toBeUndefined();
    expect(savedTenant()).toBeUndefined();
    await resolveAzureEntraCredential();

    expect(calls).toEqual([[...AZURE_CLI_TOKEN_ARGS, '--tenant', TENANT], [...AZURE_CLI_TOKEN_ARGS]]);
    expect(calls.some((args) => args.includes('set'))).toBe(false);
    expect(JSON.stringify([...h.disk.values(), h.appLogCalls])).not.toContain('AZURETESTLEAKSENTINEL');
  });

  it('saves neither value when the tenant is not a GUID', async () => {
    await expect(saveAzureVoiceSettingsConfig({ endpoint: ENDPOINT_1, tenantId: 'contoso' })).rejects.toThrow(/GUID/);
    expect(h.disk.size).toBe(0);
  });

  it('says to az login --tenant when that tenant has no session, and forgets that result for a new tenant', async () => {
    _setAzureCliExecForTesting(async () => { throw new Error(`AADSTS ${FAKE_TOKEN}`); });
    await saveAzureVoiceSettingsConfig({ endpoint: ENDPOINT_1, tenantId: TENANT });
    const { portId } = createVoiceDataPort({ senderId: 1, windowId: 1, isDestroyed: () => false, sendFrame: vi.fn(), sendClose: vi.fn() });
    expect(claimVoiceDataPort(portId, { senderId: 1, windowId: 1 }, OFFER_NO_PORT.offerSdp)).toBe(true);
    const refused = await azureVoiceLiveBackend
      .create({ ...OFFER_NO_PORT, dataPortId: portId }, { instructions: 'x', voice: 'en-US-AvaNeural', idleTimeoutS: 60 })
      .then(() => null, (err: unknown) => err as AzureVoiceLiveError);
    expect(refused).toBeInstanceOf(AzureVoiceLiveError);
    expect(refused?.code).toBe('no_key');
    expect(refused?.message).toContain(`Run az login --tenant ${TENANT}`);
    expect(refused?.message).not.toContain('AZURETESTLEAKSENTINEL');
    expect(JSON.stringify(h.appLogCalls)).not.toContain('AZURETESTLEAKSENTINEL');

    expect(await checkAzureVoiceSignInAgain()).toBe('sign_in_required');
    await saveAzureVoiceSettingsConfig({ endpoint: ENDPOINT_1, tenantId: '' });
    expect(voiceSettingsState().providers.find((p) => p.id === AZURE_VOICE_LIVE_PROVIDER_ID)?.azureAuthStatus).toBe('ready');
  });
});
