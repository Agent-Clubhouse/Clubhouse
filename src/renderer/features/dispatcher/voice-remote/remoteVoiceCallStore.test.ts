/**
 * Unit tests for `remoteVoiceCallStore`: app-level remote voice host attachment,
 * GPT-Live disclosure gating, call lifecycle & reconnect timestamps, attention
 * reopen behavior, unpaired/turnedOff teardown, view-slot reference counting,
 * cross-call exclusion with local `voiceCallStore`, and pill/screen selectors.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent } from '../../../../shared/types';
import type { VoiceMediaOffer, VoicePrepareResult } from '../../../../shared/voice';
import type {
  RemoteVoiceEvent,
  RemoteVoiceEventNotice,
  RemoteVoicePeer,
  RemoteVoiceStartResult,
} from '../../../../shared/voice-remote';
import {
  attachVoiceCall,
  resetVoiceCallStoreForTests,
  useVoiceCallStore,
  voiceCall,
} from '../voice/voiceCallStore';
import { FAKE_ANSWER, FakePeer, FakeStream, fakeDisclosurePrompt, fakeMain } from '../voice/__tests__/voice-fakes';
import { IDLE_REMOTE_CALL, type RemoteVoiceCallDeps } from './remote-voice-call';
import {
  attachRemoteVoiceHost,
  remoteCallScreenShowing,
  remotePillShowing,
  remoteVoiceCall,
  resetRemoteVoiceCallStoreForTests,
  useRemoteVoiceCallStore,
  type RemoteCallTarget,
} from './remoteVoiceCallStore';

const PEER: RemoteVoicePeer = { name: 'Tael', computer: 'Mac Mini' };
const AGENT: Agent = {
  id: 'disp',
  projectId: 'dispatcher',
  name: 'Tael',
  kind: 'durable',
  status: 'running',
  color: 'emerald',
};
const TARGET: RemoteCallTarget = { machine: 'MACMINI', peer: PEER, agent: AGENT };

async function flushMicrotasks(ticks = 16): Promise<void> {
  for (let i = 0; i < ticks; i++) await Promise.resolve();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeRemoteHost(startResults: RemoteVoiceStartResult[] = []) {
  const peers: FakePeer[] = [];
  const streams: FakeStream[] = [];
  const listeners = new Set<(n: RemoteVoiceEventNotice) => void>();
  let seq = 0;

  const prepare = vi.fn(async (): Promise<VoicePrepareResult> => ({ ok: true }));
  const start = vi.fn(async (_machine: string, _media: VoiceMediaOffer, _resumeOf?: string): Promise<RemoteVoiceStartResult> => (
    startResults.shift() ?? {
      ok: true,
      sessionId: `vs_${++seq}`,
      answerSdp: FAKE_ANSWER,
      expiresAt: '2099-01-01T00:00:00.000Z',
    }
  ));
  const stop = vi.fn(async (_sessionId: string) => undefined);

  const depsFactory = (): RemoteVoiceCallDeps => ({
    prepare,
    micStatus: vi.fn(async () => ({ clubhouse: 'granted' as const, system: 'granted' as const, platform: 'darwin' as const })),
    getUserMedia: vi.fn(async () => {
      const s = new FakeStream();
      streams.push(s);
      return s as unknown as MediaStream;
    }),
    createPeer: () => {
      const p = new FakePeer();
      peers.push(p);
      return p as unknown as RTCPeerConnection;
    },
    playRemote: vi.fn(),
    start,
    stop,
    onEvent: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  });

  const emit = (event: RemoteVoiceEvent, machine = 'macmini') => {
    for (const listener of [...listeners]) listener({ machine, event });
  };
  const liveTracks = () => streams.flatMap((s) => s.tracks).filter((t) => t.readyState === 'live');

  return { depsFactory, prepare, start, stop, peers, streams, emit, liveTracks };
}

let isDisclosureAccepted: ReturnType<typeof vi.fn<(provider?: 'gpt-live') => Promise<boolean>>>;
let acceptDisclosure: ReturnType<typeof vi.fn<(provider?: 'gpt-live') => Promise<void>>>;

beforeEach(() => {
  resetRemoteVoiceCallStoreForTests();
  resetVoiceCallStoreForTests();
  isDisclosureAccepted = vi.fn(async () => true);
  acceptDisclosure = vi.fn(async () => undefined);
  Object.assign(window.clubhouse.voice, { isDisclosureAccepted, acceptDisclosure });
});

afterEach(() => {
  resetRemoteVoiceCallStoreForTests();
  resetVoiceCallStoreForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('remoteVoiceCallStore initial state & selectors', () => {
  it('starts clean and idle', () => {
    const s = useRemoteVoiceCallStore.getState();
    expect(s).toEqual({
      call: IDLE_REMOTE_CALL,
      machine: null,
      peer: null,
      agent: null,
      screen: 'closed',
      connectedAt: null,
      endedAt: null,
      asking: null,
      disclosureError: null,
      flag: null,
      hosted: false,
      views: {},
      focusPill: false,
    });
    expect(remoteCallScreenShowing(s)).toBe(false);
    expect(remotePillShowing(s)).toBe(false);
  });

  it('computes remoteCallScreenShowing and remotePillShowing accurately across states', () => {
    const base = useRemoteVoiceCallStore.getState();

    // No machine -> screen never showing
    expect(remoteCallScreenShowing({ ...base, machine: null, screen: 'shown', views: { macmini: 1 } })).toBe(false);

    // Live + shown + view mounted -> full screen shows, pill hides
    const liveShown = {
      ...base,
      machine: 'macmini',
      screen: 'shown' as const,
      views: { macmini: 1 },
      call: { ...IDLE_REMOTE_CALL, phase: 'live' as const },
    };
    expect(remoteCallScreenShowing(liveShown)).toBe(true);
    expect(remotePillShowing(liveShown)).toBe(false);

    // Live + hidden + view mounted -> screen hides, pill shows
    const liveHidden = { ...liveShown, screen: 'hidden' as const };
    expect(remoteCallScreenShowing(liveHidden)).toBe(false);
    expect(remotePillShowing(liveHidden)).toBe(true);

    // Live + shown + view unmounted (navigated away) -> screen hides, pill shows
    const liveNavAway = { ...liveShown, views: {} };
    expect(remoteCallScreenShowing(liveNavAway)).toBe(false);
    expect(remotePillShowing(liveNavAway)).toBe(true);

    // Ended + view mounted -> screen shows, pill hides
    const endedMounted = { ...base, machine: 'macmini', screen: 'ended' as const, views: { macmini: 1 } };
    expect(remoteCallScreenShowing(endedMounted)).toBe(true);
    expect(remotePillShowing(endedMounted)).toBe(false);

    // Ended + no view mounted -> ended pill shows
    const endedUnmounted = { ...endedMounted, views: {} };
    expect(remoteCallScreenShowing(endedUnmounted)).toBe(false);
    expect(remotePillShowing(endedUnmounted)).toBe(true);

    // Idle + closed -> neither shows
    const idleClosed = { ...base, machine: 'macmini', screen: 'closed' as const, views: { macmini: 1 } };
    expect(remoteCallScreenShowing(idleClosed)).toBe(false);
    expect(remotePillShowing(idleClosed)).toBe(false);
  });
});

describe('attachRemoteVoiceHost', () => {
  it('marks hosted, preserves flag and views on detach, ends active calls, and ignores stale detach', async () => {
    const host1 = makeRemoteHost();
    const host2 = makeRemoteHost();

    remoteVoiceCall.setFlag(true);
    const unview = remoteVoiceCall.attachView('MACMINI');

    const detach1 = attachRemoteVoiceHost(host1.depsFactory);
    expect(useRemoteVoiceCallStore.getState().hosted).toBe(true);

    remoteVoiceCall.begin(TARGET);
    await flushMicrotasks();
    expect(useRemoteVoiceCallStore.getState().call.phase).toBe('live');

    // Re-attaching disposes host1's active call
    const detach2 = attachRemoteVoiceHost(host2.depsFactory);
    expect(host1.stop).toHaveBeenCalledWith('vs_1');
    expect(host1.liveTracks()).toHaveLength(0);

    // Stale detach1 is a no-op
    detach1();
    expect(useRemoteVoiceCallStore.getState().hosted).toBe(true);

    // detach2 resets state while preserving flag & views
    detach2();
    expect(useRemoteVoiceCallStore.getState()).toMatchObject({
      hosted: false,
      flag: true,
      views: { macmini: 1 },
      screen: 'closed',
      machine: null,
    });

    unview();
    expect(useRemoteVoiceCallStore.getState().views).toEqual({});
  });
});

describe('begin, disclosure flow, and cross-call guards', () => {
  it('normalizes machine to lowercase, checks gpt-live disclosure, and starts immediately when accepted', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const host = makeRemoteHost();
    attachRemoteVoiceHost(host.depsFactory);

    remoteVoiceCall.begin(TARGET);
    await flushMicrotasks();

    expect(isDisclosureAccepted).toHaveBeenCalledWith('gpt-live');
    expect(host.start).toHaveBeenCalledTimes(1);
    expect(host.start.mock.calls[0][0]).toBe('macmini');
    expect(useRemoteVoiceCallStore.getState()).toMatchObject({
      machine: 'macmini',
      peer: PEER,
      agent: AGENT,
      screen: 'shown',
      connectedAt: 100_000,
      endedAt: null,
      disclosureError: null,
    });
    expect(useRemoteVoiceCallStore.getState().call.phase).toBe('live');
  });

  it('opens disclosure when unaccepted or when isDisclosureAccepted rejects, and handles cancel & accept', async () => {
    const host = makeRemoteHost();
    attachRemoteVoiceHost(host.depsFactory);

    // Rejection falls back to false -> opens disclosure
    isDisclosureAccepted.mockRejectedValueOnce(new Error('ipc error'));
    remoteVoiceCall.begin(TARGET);
    await flushMicrotasks();
    expect(useRemoteVoiceCallStore.getState().asking).toEqual({
      machine: 'macmini',
      peer: PEER,
      agent: AGENT,
    });
    expect(host.start).not.toHaveBeenCalled();

    // Cancel clears asking and pendingBegin
    remoteVoiceCall.cancelDisclosure();
    expect(useRemoteVoiceCallStore.getState().asking).toBeNull();
    remoteVoiceCall.accept();
    await flushMicrotasks();
    expect(acceptDisclosure).not.toHaveBeenCalled();

    // Unaccepted -> opens asking -> accept records gpt-live and starts
    isDisclosureAccepted.mockResolvedValueOnce(false);
    remoteVoiceCall.begin(TARGET);
    await flushMicrotasks();
    expect(useRemoteVoiceCallStore.getState().asking?.machine).toBe('macmini');

    remoteVoiceCall.accept();
    expect(useRemoteVoiceCallStore.getState().asking).toBeNull();
    await flushMicrotasks();
    expect(acceptDisclosure).toHaveBeenCalledWith('gpt-live');
    expect(host.start).toHaveBeenCalledTimes(1);
    expect(useRemoteVoiceCallStore.getState().call.phase).toBe('live');
  });

  it('sets disclosureError and target metadata when acceptDisclosure rejects', async () => {
    const host = makeRemoteHost();
    attachRemoteVoiceHost(host.depsFactory);

    isDisclosureAccepted.mockResolvedValueOnce(false);
    acceptDisclosure.mockRejectedValueOnce(new Error('write error'));

    remoteVoiceCall.begin(TARGET);
    await flushMicrotasks();
    remoteVoiceCall.accept();
    await flushMicrotasks();

    expect(useRemoteVoiceCallStore.getState()).toMatchObject({
      machine: 'macmini',
      peer: PEER,
      agent: AGENT,
      disclosureError: "Voice couldn't save your answer. Try again.",
    });
    expect(host.start).not.toHaveBeenCalled();
  });

  it('ignores stale begin or accept settlements after cancel, supersede, or detach', async () => {
    const host = makeRemoteHost();
    const detach = attachRemoteVoiceHost(host.depsFactory);

    // 1. Cancelled while isDisclosureAccepted is in flight
    const d1 = deferred<boolean>();
    isDisclosureAccepted.mockReturnValueOnce(d1.promise);
    remoteVoiceCall.begin(TARGET);
    remoteVoiceCall.cancelDisclosure();
    d1.resolve(true);
    await flushMicrotasks();
    expect(host.start).not.toHaveBeenCalled();

    // 2. Superseded by a newer begin while first is in flight
    const dFirst = deferred<boolean>();
    const dSecond = deferred<boolean>();
    isDisclosureAccepted.mockReturnValueOnce(dFirst.promise).mockReturnValueOnce(dSecond.promise);
    remoteVoiceCall.begin(TARGET);
    remoteVoiceCall.begin({ machine: 'LAPTOP', peer: { name: 'Iris', computer: 'Laptop' }, agent: null });
    dFirst.resolve(true);
    await flushMicrotasks();
    expect(host.start).not.toHaveBeenCalled();
    dSecond.resolve(true);
    await flushMicrotasks();
    expect(host.start).toHaveBeenCalledTimes(1);
    expect(host.start.mock.calls[0][0]).toBe('laptop');

    // Clean up and test detach while acceptDisclosure is in flight
    remoteVoiceCall.hangUp();
    isDisclosureAccepted.mockResolvedValueOnce(false);
    const dAccept = deferred<void>();
    acceptDisclosure.mockReturnValueOnce(dAccept.promise);
    remoteVoiceCall.begin(TARGET);
    await flushMicrotasks();
    remoteVoiceCall.accept();
    detach();
    dAccept.resolve();
    await flushMicrotasks();
    expect(host.start).toHaveBeenCalledTimes(1);
  });

  it('reopens asking on disclosure / disclosure_required errors from host and allows accept from asking', async () => {
    // 1. prepare returns code: 'disclosure'
    const host = makeRemoteHost();
    host.prepare.mockResolvedValueOnce({ ok: false, code: 'disclosure', message: 'Read and accept.' });
    attachRemoteVoiceHost(host.depsFactory);

    remoteVoiceCall.begin(TARGET);
    await flushMicrotasks();
    expect(useRemoteVoiceCallStore.getState().call.code).toBe('disclosure');
    expect(useRemoteVoiceCallStore.getState().asking).toEqual({
      machine: 'macmini',
      peer: PEER,
      agent: AGENT,
    });

    // Accepting now uses `asking` (since pendingBegin was already cleared) and starts a call
    remoteVoiceCall.accept();
    await flushMicrotasks();
    expect(acceptDisclosure).toHaveBeenCalledWith('gpt-live');
    expect(useRemoteVoiceCallStore.getState().call.phase).toBe('live');
    remoteVoiceCall.hangUp();

    // 2. host start returns code: 'disclosure_required'
    host.start.mockResolvedValueOnce({ ok: false, code: 'disclosure_required' });
    remoteVoiceCall.begin(TARGET);
    await flushMicrotasks();
    expect(useRemoteVoiceCallStore.getState().call.code).toBe('disclosure_required');
    expect(useRemoteVoiceCallStore.getState().asking?.machine).toBe('macmini');
  });

  it('enforces single active call in both directions with local voiceCallStore', async () => {
    const remoteHost = makeRemoteHost();
    const localMain = fakeMain();
    attachRemoteVoiceHost(remoteHost.depsFactory);
    attachVoiceCall(localMain.deps, {
      getPrompt: async () => fakeDisclosurePrompt(true),
      accept: async () => undefined,
    });

    // When a local call is active, remoteVoiceCall.begin is a no-op
    useVoiceCallStore.setState((s) => ({ call: { ...s.call, phase: 'live' } }));
    remoteVoiceCall.begin(TARGET);
    await flushMicrotasks();
    expect(isDisclosureAccepted).not.toHaveBeenCalled();
    expect(remoteHost.start).not.toHaveBeenCalled();

    // Also guarded if a local call starts while isDisclosureAccepted is in flight
    useVoiceCallStore.setState((s) => ({ call: { ...s.call, phase: 'idle' } }));
    const d = deferred<boolean>();
    isDisclosureAccepted.mockReturnValueOnce(d.promise);
    remoteVoiceCall.begin(TARGET);
    useVoiceCallStore.setState((s) => ({ call: { ...s.call, phase: 'starting' } }));
    d.resolve(true);
    await flushMicrotasks();
    expect(remoteHost.start).not.toHaveBeenCalled();

    // Reverse direction: when a remote call is active, local voiceCall.begin is blocked
    useVoiceCallStore.setState((s) => ({ call: { ...s.call, phase: 'idle' } }));
    remoteVoiceCall.begin(TARGET);
    await flushMicrotasks();
    expect(useRemoteVoiceCallStore.getState().call.phase).toBe('live');

    voiceCall.begin();
    await flushMicrotasks();
    expect(localMain.startSession).not.toHaveBeenCalled();
    expect(useVoiceCallStore.getState().call.phase).toBe('idle');

    // Second remoteVoiceCall.begin while already live is also ignored
    remoteVoiceCall.begin(TARGET);
    await flushMicrotasks();
    expect(remoteHost.start).toHaveBeenCalledTimes(1);
  });

  it('is a no-op when unhosted', async () => {
    remoteVoiceCall.begin(TARGET);
    await flushMicrotasks();
    expect(isDisclosureAccepted).not.toHaveBeenCalled();
    expect(() => {
      remoteVoiceCall.accept();
      remoteVoiceCall.hangUp();
      remoteVoiceCall.setMuted(true);
      remoteVoiceCall.unpaired('macmini');
    }).not.toThrow();
  });
});

describe('call events, attention reopen, reconnect, teardown, and view slots', () => {
  it('reopens a hidden screen only on a new attention notice and not on subsequent transcript/mode events', async () => {
    const host = makeRemoteHost();
    attachRemoteVoiceHost(host.depsFactory);

    remoteVoiceCall.begin(TARGET);
    await flushMicrotasks();
    expect(useRemoteVoiceCallStore.getState().screen).toBe('shown');

    remoteVoiceCall.hide();
    expect(useRemoteVoiceCallStore.getState()).toMatchObject({ screen: 'hidden', focusPill: true });
    remoteVoiceCall.pillFocused();
    expect(useRemoteVoiceCallStore.getState().focusPill).toBe(false);

    // Attention reopens hidden screen
    host.emit({ type: 'voice.attention', sessionId: 'vs_1', kind: 'approval', agentId: 'a1' });
    expect(useRemoteVoiceCallStore.getState().screen).toBe('shown');

    // Hide again: transcript & mode changes must NOT reopen
    remoteVoiceCall.hide();
    host.emit({ type: 'voice.transcript', sessionId: 'vs_1', speaker: 'voice', delta: 'Working on it.' });
    host.emit({ type: 'voice.mode', sessionId: 'vs_1', mode: 'standby' });
    expect(useRemoteVoiceCallStore.getState().screen).toBe('hidden');

    // New attention reopens again
    host.emit({ type: 'voice.attention', sessionId: 'vs_1', kind: 'approval', agentId: 'a2' });
    expect(useRemoteVoiceCallStore.getState().screen).toBe('shown');
  });

  it('updates connectedAt on reconnect and sets endedAt + screen=ended when host ends the call', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(200_000);
    const host = makeRemoteHost();
    attachRemoteVoiceHost(host.depsFactory);

    remoteVoiceCall.begin(TARGET);
    await flushMicrotasks();
    expect(useRemoteVoiceCallStore.getState().connectedAt).toBe(200_000);

    // Peer drop triggers resume -> reconnecting -> live at a later timestamp
    vi.setSystemTime(215_000);
    host.peers[0].fail();
    await flushMicrotasks();
    expect(useRemoteVoiceCallStore.getState().call.phase).toBe('live');
    expect(useRemoteVoiceCallStore.getState().connectedAt).toBe(215_000);

    // Host ends call -> endedAt recorded and screen becomes 'ended'
    vi.setSystemTime(230_000);
    host.emit({ type: 'voice.ended', sessionId: 'vs_2', reason: 'hangup' });
    expect(useRemoteVoiceCallStore.getState()).toMatchObject({
      endedAt: 230_000,
      screen: 'ended',
    });
    expect(useRemoteVoiceCallStore.getState().call.phase).toBe('idle');

    // close() dismisses ended screen
    remoteVoiceCall.close();
    expect(useRemoteVoiceCallStore.getState().screen).toBe('closed');
  });

  it('supports setMuted, hangUp, turnedOff, and case-insensitive machine matching in unpaired()', async () => {
    const host = makeRemoteHost();
    attachRemoteVoiceHost(host.depsFactory);

    // 1. setMuted + hangUp -> screen goes straight to 'closed'
    remoteVoiceCall.begin(TARGET);
    await flushMicrotasks();
    remoteVoiceCall.setMuted(true);
    expect(useRemoteVoiceCallStore.getState().call.muted).toBe(true);
    expect(host.liveTracks()[0].enabled).toBe(false);
    remoteVoiceCall.setMuted(false);
    expect(host.liveTracks()[0].enabled).toBe(true);

    remoteVoiceCall.hangUp();
    expect(host.stop).toHaveBeenCalledWith('vs_1');
    expect(useRemoteVoiceCallStore.getState().screen).toBe('closed');

    // 2. unpaired with a different machine does NOT hang up; matching machine (any case) DOES
    remoteVoiceCall.begin(TARGET);
    await flushMicrotasks();
    remoteVoiceCall.unpaired('other-machine');
    expect(useRemoteVoiceCallStore.getState().call.phase).toBe('live');

    remoteVoiceCall.unpaired('MACMINI');
    expect(host.stop).toHaveBeenCalledWith('vs_2');
    expect(useRemoteVoiceCallStore.getState().call.phase).toBe('idle');

    // 3. unpaired with no machine argument hangs up any active call
    remoteVoiceCall.begin(TARGET);
    await flushMicrotasks();
    remoteVoiceCall.unpaired();
    expect(host.stop).toHaveBeenCalledWith('vs_3');
    expect(useRemoteVoiceCallStore.getState().call.phase).toBe('idle');

    // 4. turnedOff cancels pending disclosure and hangs up active call
    isDisclosureAccepted.mockResolvedValueOnce(false);
    remoteVoiceCall.begin(TARGET);
    await flushMicrotasks();
    expect(useRemoteVoiceCallStore.getState().asking).not.toBeNull();
    remoteVoiceCall.turnedOff();
    expect(useRemoteVoiceCallStore.getState().asking).toBeNull();
    remoteVoiceCall.accept();
    await flushMicrotasks();
    expect(acceptDisclosure).not.toHaveBeenCalled();

    remoteVoiceCall.begin(TARGET);
    await flushMicrotasks();
    remoteVoiceCall.turnedOff();
    expect(host.stop).toHaveBeenCalledWith('vs_4');
    expect(useRemoteVoiceCallStore.getState().call.phase).toBe('idle');
  });

  it('tracks view slots per lowercase machine id and cleans up keys when count reaches 0', () => {
    const u1 = remoteVoiceCall.attachView('MACMINI');
    const u2 = remoteVoiceCall.attachView('macmini');
    const uOther = remoteVoiceCall.attachView('Laptop');
    expect(useRemoteVoiceCallStore.getState().views).toEqual({ macmini: 2, laptop: 1 });

    u1();
    expect(useRemoteVoiceCallStore.getState().views).toEqual({ macmini: 1, laptop: 1 });

    u2();
    expect(useRemoteVoiceCallStore.getState().views).toEqual({ laptop: 1 });

    // Double unmount is safe and does not add a negative entry
    u2();
    expect(useRemoteVoiceCallStore.getState().views).toEqual({ laptop: 1 });

    uOther();
    expect(useRemoteVoiceCallStore.getState().views).toEqual({});
  });

  it('guards hide, show, and close when not in the expected screen/phase', async () => {
    const host = makeRemoteHost();
    attachRemoteVoiceHost(host.depsFactory);

    // Idle: hide, show, close are all no-ops
    remoteVoiceCall.hide();
    remoteVoiceCall.show();
    remoteVoiceCall.close();
    expect(useRemoteVoiceCallStore.getState()).toMatchObject({ screen: 'closed', focusPill: false });

    remoteVoiceCall.begin(TARGET);
    await flushMicrotasks();

    // close is a no-op while shown
    remoteVoiceCall.close();
    expect(useRemoteVoiceCallStore.getState().screen).toBe('shown');

    // hide sets hidden + focusPill; second hide does not re-set focusPill
    remoteVoiceCall.hide();
    remoteVoiceCall.pillFocused();
    remoteVoiceCall.hide();
    expect(useRemoteVoiceCallStore.getState()).toMatchObject({ screen: 'hidden', focusPill: false });

    // show restores shown and clears focusPill
    useRemoteVoiceCallStore.setState({ focusPill: true });
    remoteVoiceCall.show();
    expect(useRemoteVoiceCallStore.getState()).toMatchObject({ screen: 'shown', focusPill: false });
  });
});
