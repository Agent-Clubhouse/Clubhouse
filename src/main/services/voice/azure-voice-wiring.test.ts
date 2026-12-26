import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AZURE_VOICE_LIVE_DEFAULT_MODEL } from '../../../shared/voice';
import { fetchAzureCliAccessToken } from '../../util/azure-cli-token';
import { appLog } from '../log-service';
import { AZURE_VOICE_LIVE_BILLING, AzureVoiceCredential } from './azure-voice-live-backend';
import {
  _setAzureCredentialProviderForTesting, azureVoiceLiveBackend, checkAzureEntraSignIn,
  ENABLED_AZURE_VOICES, forgetObservedAzureAuthStatus, getObservedAzureAuthStatus,
  readAzureVoiceConfig, resolveAzureEntraCredential,
} from './azure-voice-wiring';
import { isVoiceAzureEnabled } from './voice-credentials';
import { _resetVoiceDataPortsForTesting, claimVoiceDataPort, createVoiceDataPort } from './voice-data-port';
import { readVoiceChoices } from './voice-settings';

vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../../util/azure-cli-token', () => ({ fetchAzureCliAccessToken: vi.fn() }));
vi.mock('./voice-credentials', () => ({ isVoiceAzureEnabled: vi.fn() }));
vi.mock('./voice-settings', () => ({ readVoiceChoices: vi.fn() }));

// Exercise the real adapter up to the socket boundary, including bearer headers and the SDP offer.
const wire = vi.hoisted(() => ({ open: vi.fn(), send: vi.fn() }));
vi.mock('ws', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    WebSocket: class extends EventEmitter {
      constructor(url: string, options: { headers: Record<string, string> }) {
        super();
        wire.open(url, options.headers);
        queueMicrotask(() => this.emit('open'));
      }
      send(data: string) {
        wire.send(JSON.parse(data));
        this.emit('message', Buffer.from(JSON.stringify({ type: 'rtc.call.sdp.created', sdp_answer: 'v=0\r\n' })));
      }
      close() { this.emit('close', 1000); }
    },
  };
});

const endpoint = 'https://sample.services.ai.azure.com';
const tenant = 'abcdef12-3456-7890-abcd-ef1234567890';
const choices = { provider: 'azure-voice-live', voices: {}, azureEndpoint: endpoint, azureTenantId: tenant };
const token = 'test-secret-never-log';
const ava = 'en-US-AvaNeural';
const harper = 'en-US-Harper:MAI-Voice-2-Flash';
const offer = { transport: 'webrtc' as const, offerSdp: 'v=0\r\na=audio\r\n' };
const settings = { instructions: 'Speak softly', idleTimeoutS: 40 };

function desktopOffer() {
  const sender = { senderId: 12, windowId: 4, isDestroyed: () => false, sendFrame: vi.fn(), sendClose: vi.fn() };
  const { portId } = createVoiceDataPort(sender);
  expect(claimVoiceDataPort(portId, sender, offer.offerSdp)).toBe(true);
  return { ...offer, dataPortId: portId };
}

beforeEach(() => {
  vi.mocked(isVoiceAzureEnabled).mockReturnValue(true);
  vi.mocked(readVoiceChoices).mockReturnValue(choices);
  vi.mocked(fetchAzureCliAccessToken).mockResolvedValue({ ok: true, token });
});

afterEach(() => {
  _resetVoiceDataPortsForTesting();
  _setAzureCredentialProviderForTesting();
  forgetObservedAzureAuthStatus();
  vi.restoreAllMocks();
});

describe('Azure Voice Live configuration', () => {
  it('does not read settings or request credentials with voice disabled', async () => {
    vi.mocked(isVoiceAzureEnabled).mockReturnValue(false);
    expect(readAzureVoiceConfig()).toBeNull();
    expect(await resolveAzureEntraCredential()).toBeNull();
    expect(await checkAzureEntraSignIn()).toBe('sign_in_required');
    expect(readVoiceChoices).not.toHaveBeenCalled();
    expect(fetchAzureCliAccessToken).not.toHaveBeenCalled();
    expect(getObservedAzureAuthStatus()).toBeUndefined();
  });

  it('normalizes the configured resource and rejects an untrusted endpoint', () => {
    vi.mocked(readVoiceChoices).mockReturnValueOnce({ ...choices, azureEndpoint: ' https://Sample.services.ai.azure.com/ ' });
    expect(readAzureVoiceConfig()).toEqual({ endpoint, model: AZURE_VOICE_LIVE_DEFAULT_MODEL });
    vi.mocked(readVoiceChoices).mockReturnValue({ ...choices, azureEndpoint: endpoint + '.example.org' });
    expect(readAzureVoiceConfig()).toBeNull();
  });

  it('refuses to start without a saved endpoint, even with a claimed desktop port', async () => {
    vi.mocked(readVoiceChoices).mockReturnValue({ provider: choices.provider, voices: {} });
    await expect(azureVoiceLiveBackend.create(desktopOffer(), settings)).rejects.toMatchObject({ code: 'off' });
    expect(fetchAzureCliAccessToken).not.toHaveBeenCalled();
    expect(wire.open).not.toHaveBeenCalled();
  });

  it('advertises only Ava and Harper with Entra, token billing and no spoken approvals', () => {
    expect(Object.isFrozen(ENABLED_AZURE_VOICES)).toBe(true);
    expect(Object.isFrozen(azureVoiceLiveBackend.info)).toBe(true);
    expect(ENABLED_AZURE_VOICES.map(v => v.id)).toEqual([ava, harper]);
    expect(azureVoiceLiveBackend.info).toMatchObject({
      voices: ENABLED_AZURE_VOICES, defaultVoice: ava,
      keySource: { source: 'entra', command: 'az login' },
      pricingMode: 'token', activePerMin: null, standbyPerMin: null, standbyAfterS: 0,
      pricingSource: AZURE_VOICE_LIVE_BILLING.source, supportsVoiceApprovals: false, requiresDataChannel: true,
    });
  });
});

describe('Entra sign-in', () => {
  it('reports provider changes without falling through to the CLI', async () => {
    const credential = AzureVoiceCredential.entraToken(token);
    _setAzureCredentialProviderForTesting(vi.fn().mockResolvedValueOnce(credential).mockResolvedValue(null));
    expect(await checkAzureEntraSignIn()).toBe('ready');
    expect(getObservedAzureAuthStatus()).toBe('ready');
    expect(await resolveAzureEntraCredential()).toBeNull();
    expect(getObservedAzureAuthStatus()).toBe('sign_in_required');
    expect(fetchAzureCliAccessToken).not.toHaveBeenCalled();
  });

  it('does not reuse the previous missing-CLI result after voice is disabled', async () => {
    vi.mocked(fetchAzureCliAccessToken).mockResolvedValue({ ok: false, code: 'not_found' });
    expect(await checkAzureEntraSignIn()).toBe('cli_missing');
    vi.mocked(isVoiceAzureEnabled).mockReturnValue(false);
    expect(await checkAzureEntraSignIn()).toBe('sign_in_required');
    expect(fetchAzureCliAccessToken).toHaveBeenCalledTimes(1);
  });

  it('discards an unusable header value without logging the token', async () => {
    vi.mocked(fetchAzureCliAccessToken).mockResolvedValue({ ok: true, token: token + '\r\ninvalid' });
    expect(await resolveAzureEntraCredential()).toBeNull();
    expect(getObservedAzureAuthStatus()).toBe('sign_in_required');
    expect(appLog).toHaveBeenCalledWith('voice:azure', 'warn', expect.any(String));
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain(token);
  });

  it('forwards the tenant and wraps the token without exposing it', async () => {
    const credential = await resolveAzureEntraCredential();
    expect(fetchAzureCliAccessToken).toHaveBeenCalledWith(tenant);
    expect(credential).toBeInstanceOf(AzureVoiceCredential);
    expect(credential?.kind).toBe('entra');
    expect(JSON.stringify(credential)).not.toContain(token);
    expect(getObservedAzureAuthStatus()).toBe('ready');
    forgetObservedAzureAuthStatus();
    expect(getObservedAzureAuthStatus()).toBeUndefined();
  });

  it.each([
    ['not_found', 'cli_missing'],
    ['exec_failed', 'sign_in_required'],
  ] as const)('classifies %s without exposing CLI output', async (code, expected) => {
    vi.mocked(fetchAzureCliAccessToken).mockResolvedValue({ ok: false, code });
    expect(await checkAzureEntraSignIn()).toBe(expected);
    expect(getObservedAzureAuthStatus()).toBe(expected);
    expect(appLog).toHaveBeenCalledWith('voice:azure', 'warn', expect.any(String), { meta: { code } });
  });
});

describe('call creation', () => {
  it('refuses phone offers and mismatched desktop offers before sign-in', async () => {
    await expect(azureVoiceLiveBackend.create(offer, settings)).rejects.toMatchObject({ code: 'not_supported' });
    const swapped = { ...desktopOffer(), offerSdp: 'v=0\r\na=other\r\n' };
    await expect(azureVoiceLiveBackend.create(swapped, settings)).rejects.toMatchObject({ code: 'not_supported' });
    expect(fetchAzureCliAccessToken).not.toHaveBeenCalled();
    expect(wire.open).not.toHaveBeenCalled();
  });

  it.each([[harper, harper], ['en-US-AvaMultilingualNeural', ava]])('resolves %s before sending the offer', async (voice, expected) => {
    const request = Object.freeze({ ...settings, voice });
    const session = await azureVoiceLiveBackend.create(desktopOffer(), request);
    await session.close();
    expect(wire.open).toHaveBeenCalledWith(expect.stringContaining('wss://sample.services.ai.azure.com/'), {
      Authorization: `Bearer ${token}`,
    });
    expect(wire.send).toHaveBeenCalledWith(expect.objectContaining({
      sdp_offer: offer.offerSdp,
      session: expect.objectContaining({ voice: expect.objectContaining({ name: expected }), instructions: settings.instructions }),
    }));
    expect(appLog).toHaveBeenCalledWith('voice:azure', 'info', expect.any(String), {
      meta: { durationMs: expect.any(Number) },
    });
    expect(JSON.stringify([wire.open.mock.calls[0][0], wire.send.mock.calls, vi.mocked(appLog).mock.calls])).not.toContain(token);
  });

  it('offers a tenant-specific login command when the CLI has no session', async () => {
    vi.mocked(fetchAzureCliAccessToken).mockResolvedValue({ ok: false, code: 'exec_failed' });
    await expect(azureVoiceLiveBackend.create(desktopOffer(), settings)).rejects.toMatchObject({
      code: 'no_key', message: expect.stringContaining(`az login --tenant ${tenant}`),
    });
    // A previous sign-in failure must not mask a later port error.
    await expect(azureVoiceLiveBackend.create(offer, settings)).rejects.toMatchObject({ code: 'not_supported' });
  });

  it.each([['not_found', tenant], ['exec_failed', '']] as const)(
    'keeps the generic error for %s with tenant "%s"', async (code, azureTenantId) => {
      vi.mocked(readVoiceChoices).mockReturnValue({ ...choices, azureTenantId });
      vi.mocked(fetchAzureCliAccessToken).mockResolvedValue({ ok: false, code });
      await expect(azureVoiceLiveBackend.create(desktopOffer(), settings)).rejects.toMatchObject({
        code: 'no_key', message: expect.not.stringContaining('az login --tenant'),
      });
    },
  );

  it('keeps a token from a thrown provider error out of the call failure and logs', async () => {
    _setAzureCredentialProviderForTesting(async () => { throw new Error(token); });
    await expect(azureVoiceLiveBackend.create(desktopOffer(), settings)).rejects.toMatchObject({
      code: 'no_key', message: expect.not.stringContaining(token),
    });
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain(token);
    expect(wire.open).not.toHaveBeenCalled();
  });
});
