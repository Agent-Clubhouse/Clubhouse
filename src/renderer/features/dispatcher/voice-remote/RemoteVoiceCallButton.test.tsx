/**
 * Tests for #5255: remote Dispatcher call button in the chat composer.
 *
 * Covers:
 * - Shown ONLY when local voice is ON and receiver probe passes (ok + enabled + disclosureVersion).
 * - Hidden (never disabled) for every failing condition, with closed-enum hide reasons logged via rendererLog.
 * - 30 s per-machine cache, plus immediate refresh on pairing change and local voice-settings change.
 * - Clicking triggers the same app-level remoteVoiceCall flow as RemoteVoiceCallControls.
 * - Local Dispatcher's own VoiceCallButton behavior is unchanged.
 */
import { webcrypto } from 'node:crypto';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent } from '../../../../shared/types';
import { VOICE_DISCLOSURE_VERSION, VOICE_DISPATCHER_FLAG, type VoiceMediaOffer } from '../../../../shared/voice';
import type { RemoteVoiceAvailabilityResult, RemoteVoiceEventNotice, RemoteVoiceStartResult } from '../../../../shared/voice-remote';
import { rendererLog } from '../../../plugins/renderer-logger';
import { useAnnexClientStore } from '../../../stores/annexClientStore';
import { namespacedAgentId, namespacedProjectId } from '../../../stores/remoteProjectStore';
import { useDispatcherStore } from '../dispatcherStore';
import { VoiceCallButton } from '../voice/VoiceCallButton';
import { resetVoiceCallStoreForTests, useVoiceCallStore } from '../voice/voiceCallStore';
import { FAKE_ANSWER, FakePeer, FakeStream } from '../voice/__tests__/voice-fakes';
import {
  REMOTE_VOICE_AVAILABILITY_TTL_MS,
  _resetRemoteVoiceAvailabilityCacheForTests,
  probeRemoteVoiceAvailability,
} from './remote-voice-availability';
import { RemoteVoiceCallButton } from './RemoteVoiceCallButton';
import { RemoteVoiceCallHost } from './RemoteVoiceCallHost';
import { resetRemoteVoiceCallStoreForTests, useRemoteVoiceCallStore } from './remoteVoiceCallStore';

vi.mock('../../../plugins/renderer-logger', () => ({ rendererLog: vi.fn() }));

const MACHINE = 'MACMINI';
const SAT_ID = 'sat-mini';
const REMOTE_AGENT: Agent = {
  id: namespacedAgentId(SAT_ID, 'disp'),
  projectId: namespacedProjectId(SAT_ID, 'dispatcher'),
  name: 'Tael',
  kind: 'durable',
  status: 'running',
  color: 'emerald',
};

const AVAILABLE: RemoteVoiceAvailabilityResult = {
  ok: true,
  availability: {
    dispatcherId: 'disp',
    voice: {
      enabled: true,
      provider: 'GPT-Live',
      providerAvailable: true,
      allowPairedCalls: true,
      disclosureVersion: VOICE_DISCLOSURE_VERSION,
      reasons: [],
    },
  },
};

function satellite({ needsPairing = false, state = 'connected' } = {}) {
  return {
    id: SAT_ID,
    alias: 'Mac Mini',
    icon: 'computer',
    color: 'indigo',
    fingerprint: MACHINE,
    state,
    host: 'h',
    mainPort: 1,
    pairingPort: 2,
    lastError: null,
    needsPairing,
    snapshot: { grantRequests: [], dispatcher: { agent: { id: 'disp', name: 'Tael', color: 'emerald', projectId: 'dispatcher', kind: 'durable', status: 'running' } } },
  };
}

let flag = true;
const flagListeners = new Set<(on: boolean) => void>();
const eventListeners = new Set<(n: RemoteVoiceEventNotice) => void>();
const availability = vi.fn(async (_machine: string): Promise<RemoteVoiceAvailabilityResult> => AVAILABLE);
const remoteStart = vi.fn(async (_m: string, _o: VoiceMediaOffer, _r?: string): Promise<RemoteVoiceStartResult> => ({
  ok: true, sessionId: 'vs_btn_1', answerSdp: FAKE_ANSWER, expiresAt: '2099-01-01T00:00:00.000Z',
}));
const remoteStop = vi.fn(async () => undefined);

beforeEach(() => {
  _resetRemoteVoiceAvailabilityCacheForTests();
  resetVoiceCallStoreForTests();
  resetRemoteVoiceCallStoreForTests();
  vi.mocked(rendererLog).mockClear();
  flag = true;
  flagListeners.clear();
  eventListeners.clear();
  availability.mockReset();
  availability.mockImplementation(async () => AVAILABLE);
  remoteStart.mockClear();
  remoteStop.mockClear();

  vi.stubGlobal('crypto', webcrypto);
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: vi.fn(async () => new FakeStream()) },
  });
  vi.stubGlobal('RTCPeerConnection', FakePeer);
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async () => undefined);

  const w = window as unknown as { clubhouse: Record<string, Record<string, unknown>> };
  w.clubhouse.app = { ...w.clubhouse.app, getExperimentalSettings: vi.fn(async () => ({ [VOICE_DISPATCHER_FLAG]: flag })) };
  w.clubhouse.voice = {
    ...w.clubhouse.voice,
    prepare: vi.fn(async () => ({ ok: true })),
    micStatus: vi.fn(async () => 'granted'),
    isDisclosureAccepted: vi.fn(async () => true),
    acceptDisclosure: vi.fn(async () => undefined),
    onFlagChanged: (l: (on: boolean) => void) => { flagListeners.add(l); return () => { flagListeners.delete(l); }; },
  };
  w.clubhouse.voiceRemote = {
    start: remoteStart,
    stop: remoteStop,
    availability,
    restart: vi.fn(async () => ({ ok: false, code: 'renegotiate_unsupported' })),
    onEvent: (l: (n: RemoteVoiceEventNotice) => void) => { eventListeners.add(l); return () => { eventListeners.delete(l); }; },
  };
  useAnnexClientStore.setState({ satellites: [satellite()] } as never);
});

afterEach(() => {
  act(() => {
    resetVoiceCallStoreForTests();
    resetRemoteVoiceCallStoreForTests();
  });
});

describe('RemoteVoiceCallButton (#5255)', () => {
  it('shows when local voice is ON and receiver probe passes, and clicking starts the remote call flow', async () => {
    render(
      <>
        <RemoteVoiceCallHost />
        <RemoteVoiceCallButton agent={REMOTE_AGENT} />
      </>,
    );

    const btn = await screen.findByTestId('voice-call-button');
    expect(btn).toHaveAttribute('aria-label', 'Start voice call');
    expect(btn).toHaveAttribute('data-remote-machine', 'macmini');
    expect(btn).toBeEnabled();

    fireEvent.click(btn);
    await waitFor(() => expect(remoteStart).toHaveBeenCalledTimes(1));
    expect(remoteStart).toHaveBeenCalledWith('macmini', expect.objectContaining({ transport: 'webrtc' }), undefined);
    await waitFor(() => expect(useRemoteVoiceCallStore.getState().call.phase).toBe('live'));
    expect(btn).toHaveAttribute('aria-label', 'Show voice call');
  });

  it('is hidden (not disabled) when local voice is OFF and logs closed-enum reason', async () => {
    flag = false;
    render(<RemoteVoiceCallButton agent={REMOTE_AGENT} />);
    await act(async () => {});
    expect(screen.queryByTestId('voice-call-button')).toBeNull();
    expect(availability).not.toHaveBeenCalled();
    expect(rendererLog).toHaveBeenCalledWith(
      'voice:remote',
      'debug',
      'Remote voice call button hidden',
      { meta: { machine: 'macmini', reasons: ['local_voice_off'] } },
    );
  });

  it('is hidden when host is not paired and logs not_paired', async () => {
    useAnnexClientStore.setState({ satellites: [satellite({ needsPairing: true })] } as never);
    render(<RemoteVoiceCallButton agent={REMOTE_AGENT} />);
    await act(async () => {});
    expect(screen.queryByTestId('voice-call-button')).toBeNull();
    expect(availability).not.toHaveBeenCalled();
    expect(rendererLog).toHaveBeenCalledWith(
      'voice:remote',
      'debug',
      'Remote voice call button hidden',
      { meta: { machine: 'sat-mini', reasons: ['not_paired'] } },
    );
  });

  it.each<[string, RemoteVoiceAvailabilityResult, string[]]>([
    ['unreachable host', { ok: false, code: 'unreachable' }, ['unreachable']],
    ['404 / older build (bad_answer)', { ok: false, code: 'bad_answer' }, ['unsupported_version']],
    ['host not_paired refusal', { ok: false, code: 'not_paired' }, ['not_paired']],
    ['host not_allowed refusal', { ok: false, code: 'not_allowed' }, ['not_allowed']],
    [
      'host voice disabled with reasons',
      {
        ok: true,
        availability: {
          dispatcherId: 'disp',
          voice: { enabled: false, provider: 'GPT-Live', providerAvailable: false, allowPairedCalls: false, disclosureVersion: VOICE_DISCLOSURE_VERSION, reasons: ['calls_from_devices_off', 'key_missing'] },
        },
      },
      ['calls_from_devices_off', 'key_missing'],
    ],
    [
      'disclosure version mismatch',
      {
        ok: true,
        availability: {
          dispatcherId: 'disp',
          voice: { enabled: true, provider: 'GPT-Live', providerAvailable: true, allowPairedCalls: true, disclosureVersion: VOICE_DISCLOSURE_VERSION + 1, reasons: [] },
        },
      },
      ['disclosure_mismatch'],
    ],
  ])('is hidden for %s and logs closed-enum reason', async (_label, response, expectedReasons) => {
    availability.mockResolvedValue(response);
    render(<RemoteVoiceCallButton agent={REMOTE_AGENT} />);
    await waitFor(() => expect(availability).toHaveBeenCalledWith('macmini'));
    await act(async () => {});
    expect(screen.queryByTestId('voice-call-button')).toBeNull();
    expect(rendererLog).toHaveBeenCalledWith(
      'voice:remote',
      'debug',
      'Remote voice call button hidden',
      { meta: { machine: 'macmini', reasons: expectedReasons } },
    );
  });

  it('caches probe per machine for 30 s and refreshes after TTL expires', async () => {
    let now = 10_000;
    const read = vi.fn(async () => AVAILABLE);

    const r1 = await probeRemoteVoiceAvailability(MACHINE, read, { now: () => now });
    expect(r1.ok).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);

    // Within 30 s: cached.
    now += REMOTE_VOICE_AVAILABILITY_TTL_MS - 1;
    const r2 = await probeRemoteVoiceAvailability(MACHINE, read, { now: () => now });
    expect(r2.ok).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);

    // At/after 30 s: refreshes.
    now += 1;
    const r3 = await probeRemoteVoiceAvailability(MACHINE, read, { now: () => now });
    expect(r3.ok).toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('refreshes immediately on pairing change and on local voice-settings change', async () => {
    availability.mockResolvedValue({ ok: false, code: 'unreachable' });
    render(<RemoteVoiceCallButton agent={REMOTE_AGENT} />);
    await waitFor(() => expect(availability).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('voice-call-button')).toBeNull();

    // Pairing / connection state changes on annex client store -> cache invalidated and re-probed.
    availability.mockResolvedValue(AVAILABLE);
    act(() => { useAnnexClientStore.setState({ satellites: [satellite({ state: 'reconnecting' })] } as never); });
    await waitFor(() => expect(availability).toHaveBeenCalledTimes(2));
    expect(await screen.findByTestId('voice-call-button')).toBeInTheDocument();

    // Local voice flag toggled off then back on -> cache invalidated and re-probed.
    act(() => { for (const l of [...flagListeners]) l(false); });
    expect(screen.queryByTestId('voice-call-button')).toBeNull();
    act(() => { for (const l of [...flagListeners]) l(true); });
    await waitFor(() => expect(availability).toHaveBeenCalledTimes(3));
    expect(await screen.findByTestId('voice-call-button')).toBeInTheDocument();
  });

  it('leaves the local Dispatcher VoiceCallButton unchanged', () => {
    useDispatcherStore.setState({ project: { id: 'dispatcher', name: 'Dispatcher', path: '/tmp/d' } as never, state: { chatAgentId: 'disp_local' } as never });
    useVoiceCallStore.setState({ hosted: true, flag: true });
    render(<VoiceCallButton agentId="disp_local" />);
    const btn = screen.getByTestId('voice-call-button');
    expect(btn).toHaveAttribute('aria-label', 'Start voice call');
    expect(btn).not.toHaveAttribute('data-remote-machine');
  });
});
