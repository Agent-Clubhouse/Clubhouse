/**
 * Tests for #5255: remote Dispatcher call button in the chat composer.
 *
 * Covers:
 * - ChatView-level wiring with a real `remoteDispatcherChat()` agent (`remote||<sat>||__dispatcher__`).
 * - Hidden when no RemoteVoiceCallHost is mounted (e.g. popout windows).
 * - Shown ONLY when hosted, local voice is ON, and receiver probe passes (ok + enabled + disclosureVersion).
 * - Hidden (never disabled) for every failing condition, with closed-enum hide reasons logged via rendererLog.
 * - 30 s per-machine cache reused across 3 chat opens (1 read), plus refresh on pairing and true<->false voice changes.
 * - Clicking starts the app-level remoteVoiceCall flow; clicking "Show voice call" while live opens the remote Dispatcher view.
 * - Disabled with "Another call is in progress" when another call is live.
 * - Local Dispatcher's own VoiceCallButton behavior is unchanged.
 */
import { webcrypto } from 'node:crypto';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DISPATCHER_PROJECT_ID } from '../../../../shared/dispatcher-types';
import { VOICE_DISCLOSURE_VERSION, VOICE_DISPATCHER_FLAG, type VoiceMediaOffer } from '../../../../shared/voice';
import type { RemoteVoiceAvailabilityResult, RemoteVoiceEventNotice, RemoteVoiceStartResult } from '../../../../shared/voice-remote';
import { rendererLog } from '../../../plugins/renderer-logger';
import { useAnnexClientStore } from '../../../stores/annexClientStore';
import { createChatViewState } from '../../../stores/chatStore';
import { ChatViewBody } from '../../agents/chat/ChatView';
import type { ChatActions } from '../../agents/chat/useChatSession';
import { RemoteChatContext } from '../../agents/chat/remote-chat';
import { openDispatcher } from '../dispatcherNav';
import { useDispatcherStore } from '../dispatcherStore';
import { RemoteDispatcherCall } from '../RemoteDispatcherCall';
import { remoteDispatcherChat } from '../remoteDispatcherTarget';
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
vi.mock('../dispatcherNav', () => ({
  openDispatcher: vi.fn(),
  openDispatcherSettings: vi.fn(),
  openDispatcherSetup: vi.fn(),
}));

const MACHINE = 'MACMINI';
const SAT_ID = 'sat-mini';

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
    snapshot: {
      grantRequests: [],
      dispatcher: {
        agent: {
          id: 'disp',
          name: 'Tael',
          color: 'emerald',
          projectId: DISPATCHER_PROJECT_ID,
          kind: 'durable' as const,
          status: 'running' as const,
        },
      },
    },
  };
}

const REMOTE_AGENT = remoteDispatcherChat(MACHINE, [satellite() as never])!;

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
  vi.mocked(openDispatcher).mockClear();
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
    playbackDrained: vi.fn(async () => undefined),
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
  it('appears in ChatView for a real remoteDispatcherChat() agent (remote||<sat>||__dispatcher__) and starts/returns to the call', async () => {
    expect(REMOTE_AGENT.projectId).toBe(`remote||${SAT_ID}||${DISPATCHER_PROJECT_ID}`);
    const actions = {
      send: vi.fn(async () => ({ messageId: 'm1', delivery: 'sent' as const })),
      interrupt: vi.fn(async () => true),
      setLevel: vi.fn(async () => true),
      respondPermission: vi.fn(async () => undefined),
      answerQuestion: vi.fn(async () => undefined),
      removeQueued: vi.fn(async () => undefined),
      retryQueued: vi.fn(async () => undefined),
    };
    render(
      <>
        <RemoteVoiceCallHost />
        <RemoteChatContext.Provider value={{ machineName: 'Mac Mini' }}>
          <ChatViewBody
            agent={REMOTE_AGENT}
            state={createChatViewState(REMOTE_AGENT.id)}
            actions={actions as unknown as ChatActions}
            context="canvas"
          />
        </RemoteChatContext.Provider>
      </>,
    );

    const btn = await screen.findByTestId('voice-call-button');
    expect(btn).toHaveAttribute('aria-label', 'Start voice call');
    expect(btn).toHaveAttribute('data-remote-machine', 'macmini');

    // Click to start the remote call.
    fireEvent.click(btn);
    await waitFor(() => expect(remoteStart).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(useRemoteVoiceCallStore.getState().call.phase).toBe('live'));
    expect(btn).toHaveAttribute('aria-label', 'Show voice call');

    // Clicking "Show voice call" while live opens the remote Dispatcher view (like the pill's Return).
    fireEvent.click(btn);
    expect(openDispatcher).toHaveBeenCalledWith({ remoteMachine: 'macmini' });
  });

  it('is hidden when no RemoteVoiceCallHost is mounted (e.g. popout window)', async () => {
    render(<RemoteVoiceCallButton agent={REMOTE_AGENT} />);
    await act(async () => {});
    expect(screen.queryByTestId('voice-call-button')).toBeNull();
    expect(availability).not.toHaveBeenCalled();
  });

  it('is hidden (not disabled) when local voice is OFF and logs closed-enum reason', async () => {
    flag = false;
    useRemoteVoiceCallStore.setState({ hosted: true });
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
    useRemoteVoiceCallStore.setState({ hosted: true });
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
    useRemoteVoiceCallStore.setState({ hosted: true });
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

  it('reuses the 30 s cache across 3 chat opens (1 read) and refreshes after TTL expires', async () => {
    useRemoteVoiceCallStore.setState({ hosted: true });

    // Open and close the chat 3 times within 30 s -> only 1 availability read!
    for (let i = 0; i < 3; i++) {
      const { unmount } = render(<RemoteVoiceCallButton agent={REMOTE_AGENT} />);
      expect(await screen.findByTestId('voice-call-button')).toBeInTheDocument();
      unmount();
    }
    expect(availability).toHaveBeenCalledTimes(1);

    // Direct TTL expiry check.
    let now = 10_000;
    const read = vi.fn(async () => AVAILABLE);
    _resetRemoteVoiceAvailabilityCacheForTests();
    await probeRemoteVoiceAvailability(MACHINE, read, { now: () => now });
    now += REMOTE_VOICE_AVAILABILITY_TTL_MS - 1;
    await probeRemoteVoiceAvailability(MACHINE, read, { now: () => now });
    expect(read).toHaveBeenCalledTimes(1);
    now += 1;
    await probeRemoteVoiceAvailability(MACHINE, read, { now: () => now });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('refreshes immediately on pairing change and on true <-> false local voice-settings change', async () => {
    useRemoteVoiceCallStore.setState({ hosted: true });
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

  it('disables with "Another call is in progress" when a local call is live', async () => {
    useRemoteVoiceCallStore.setState({ hosted: true });
    useVoiceCallStore.setState({ call: { ...useVoiceCallStore.getState().call, phase: 'live' } });
    render(<RemoteVoiceCallButton agent={REMOTE_AGENT} />);
    const btn = await screen.findByTestId('voice-call-button');
    expect(btn).toBeDisabled();
    expect(btn).toHaveAttribute('title', 'Another call is in progress');
  });

  it('leaves the local Dispatcher VoiceCallButton unchanged', () => {
    useDispatcherStore.setState({ project: { id: 'dispatcher', name: 'Dispatcher', path: '/tmp/d' } as never, state: { chatAgentId: 'disp_local' } as never });
    useVoiceCallStore.setState({ hosted: true, flag: true });
    render(<VoiceCallButton agentId="disp_local" />);
    const btn = screen.getByTestId('voice-call-button');
    expect(btn).toHaveAttribute('aria-label', 'Start voice call');
    expect(btn).not.toHaveAttribute('data-remote-machine');
  });

  it('with Azure selected locally, both the bar button and the composer button check and record GPT-Live consent', async () => {
    const isDisclosureAccepted = vi.fn(async (provider?: string) => provider === 'azure-voice-live');
    const acceptDisclosure = vi.fn(async () => undefined);
    const getSettings = vi.fn(async () => ({ provider: 'azure-voice-live', voice: 'marin' }));
    Object.assign(window.clubhouse.voice, { isDisclosureAccepted, acceptDisclosure, getSettings });

    // 1. Composer button -> checks & records 'gpt-live' consent through RemoteVoiceCallHost.
    const first = render(
      <>
        <RemoteVoiceCallHost />
        <RemoteVoiceCallButton agent={REMOTE_AGENT} />
      </>,
    );
    fireEvent.click(await screen.findByTestId('voice-call-button'));
    expect(await screen.findByTestId('voice-disclosure')).toBeInTheDocument();
    expect(isDisclosureAccepted).toHaveBeenCalledWith('gpt-live');
    expect(remoteStart).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('voice-disclosure-accept'));
    await waitFor(() => expect(remoteStart).toHaveBeenCalledTimes(1));
    expect(acceptDisclosure).toHaveBeenCalledWith('gpt-live');
    first.unmount();

    // 2. Bar button (RemoteDispatcherCall) -> also checks & records 'gpt-live' consent.
    isDisclosureAccepted.mockClear();
    acceptDisclosure.mockClear();
    remoteStart.mockClear();
    resetRemoteVoiceCallStoreForTests();

    render(
      <>
        <RemoteVoiceCallHost />
        <RemoteDispatcherCall machine={MACHINE} />
      </>,
    );
    fireEvent.click(await screen.findByTestId('remote-voice-call'));
    expect(await screen.findByTestId('voice-disclosure')).toBeInTheDocument();
    expect(isDisclosureAccepted).toHaveBeenCalledWith('gpt-live');
    expect(remoteStart).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('voice-disclosure-accept'));
    await waitFor(() => expect(remoteStart).toHaveBeenCalledTimes(1));
    expect(acceptDisclosure).toHaveBeenCalledWith('gpt-live');
  });
});
