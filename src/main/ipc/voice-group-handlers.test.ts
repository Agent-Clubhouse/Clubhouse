/**
 * Group voice IPC (#5189): a call belongs to the window that started it; only
 * it controls the call and hears snapshots, and its page leaving ends the
 * call. Runs the real coordinator on scripted fake backends: nothing is billed.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { fromWebContents: vi.fn(() => ({ isDestroyed: () => false })) },
}));
vi.mock('../services/log-service', () => ({ appLog: vi.fn() }));
vi.mock('../services/voice/mic-token', () => ({ grantMicToken: vi.fn() }));
const remote = vi.hoisted(() => ({ answerGroupDelegation: vi.fn(async () => undefined) }));
vi.mock('./voice-remote-handlers', () => ({
  GROUP_REMOTE_OWNER: -1,
  sharedRemoteVoiceCaller: async () => ({ answerGroupDelegation: remote.answerGroupDelegation }),
}));
vi.mock('../services/annex-client', () => ({ getSatellites: () => [], remoteVoicePeerState: () => 'offline' }));

const h = vi.hoisted(() => ({ coordinator: null as unknown }));
vi.mock('../services/voice/group/group-call-service', () => ({
  groupCallCoordinator: () => h.coordinator,
  groupCallHosts: async () => ({ eligible: [], unavailable: [] }),
  setGroupRemoteTransport: vi.fn(),
}));

import { ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { FakeVoiceBackend, fakeInfo, fakeOffer } from '../../../test/fake-voice-backend';
import { GroupCallCoordinator } from '../services/voice/group/group-call-coordinator';
import { localLegSource } from '../services/voice/group/group-leg';
import { _resetVoiceGroupHandlersForTesting, registerVoiceGroupHandlers, setOneToOneOwnerLookup } from './voice-group-handlers';
import { grantMicToken } from '../services/voice/mic-token';
import { installGroupRemoteTransport, installedGroupRemoteTransport } from '../services/voice/group/group-remote-transport';
import { _resetVoiceDataPortsForTesting, hasActiveVoiceDataPort } from '../services/voice/voice-data-port';
import { AZURE_VOICE_LIVE_DATA_CHANNEL_LABEL } from '../../shared/voice';
import type { FakeVoiceSession } from '../../../test/fake-voice-backend';
import { createMockHostEvent, installTestHostEntryUrl } from './__test-utils__/mock-host-event';

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
const handlers = new Map<string, Handler>();
installTestHostEntryUrl();

let enabled: boolean;
let backend: FakeVoiceBackend;
let coordinator: GroupCallCoordinator;

beforeEach(() => {
  handlers.clear();
  vi.mocked(ipcMain.handle).mockImplementation(((channel: string, handler: Handler) => { handlers.set(channel, handler); }) as never);
  _resetVoiceGroupHandlersForTesting();
  _resetVoiceDataPortsForTesting();
  vi.mocked(grantMicToken).mockClear();
  enabled = true;
  backend = new FakeVoiceBackend(fakeInfo('gpt-live', 'GPT-Live'));
  coordinator = new GroupCallCoordinator({
    isEnabled: () => enabled,
    sources: () => [localLegSource(backend, { hostId: 'this-computer', label: 'Atlas', instructions: () => 'rules', voice: () => 'gpt-live-voice-a' })],
    bridge: () => ({ stop: async () => undefined }),
    setTimer: () => 0,
    clearTimer: () => undefined,
  });
  h.coordinator = coordinator;
  registerVoiceGroupHandlers();
});

const call = (channel: string, event: unknown, ...args: unknown[]) => handlers.get(channel)!(event, ...args);

async function startCall(id = 41) {
  const event = createMockHostEvent({ id });
  const sent: unknown[] = [];
  (event.sender as unknown as { send: (c: string, p: unknown) => void }).send = (c, p) => { if (c === IPC.VOICE_GROUP.SNAPSHOT) sent.push(p); };
  const prepared = await call(IPC.VOICE_GROUP.PREPARE, event, ['this-computer']) as { ok: true; value: { id: string } };
  expect(prepared.ok).toBe(true);
  const started = await call(IPC.VOICE_GROUP.START, event, prepared.value.id, { 'this-computer': fakeOffer('x') });
  return { event, sent, started: started as { ok: boolean; value?: { legs: Array<{ id: string; answerSdp?: string }> } } };
}

describe('group voice IPC', () => {
  it('registers a handler for every request channel', () => {
    const requests = Object.entries(IPC.VOICE_GROUP).filter(([k]) => k !== 'SNAPSHOT').map(([, v]) => v);
    expect(requests.every((c) => handlers.has(c))).toBe(true);
    expect(handlers.has(IPC.VOICE_GROUP.SNAPSHOT)).toBe(false);
  });

  it('off: no candidates and a fixed refusal, with no session made', async () => {
    enabled = false;
    const event = createMockHostEvent({ id: 41 });
    expect(await call(IPC.VOICE_GROUP.CANDIDATES, event)).toEqual([]);
    expect(await call(IPC.VOICE_GROUP.PREPARE, event, ['this-computer'])).toMatchObject({ ok: false, code: 'off' });
    expect(backend.sessions).toHaveLength(0);
  });

  it('starts only with the confirmation, answers each leg\'s media answer, and sends snapshots to the owner', async () => {
    const event = createMockHostEvent({ id: 41 });
    expect(await call(IPC.VOICE_GROUP.START, event, 'nope', { 'this-computer': fakeOffer('x') })).toMatchObject({ ok: false, code: 'no_consent' });
    const { started, sent } = await startCall();
    expect(started.ok).toBe(true);
    expect(started.value!.legs[0].answerSdp).toBe(backend.last.answerSdp);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.at(-1)).toMatchObject({ state: 'active' });
  });

  it('refuses a malformed offer map before main sees it', async () => {
    const event = createMockHostEvent({ id: 41 });
    const attempt = (offers: unknown) => Promise.resolve().then(() => call(IPC.VOICE_GROUP.START, event, 'id', offers));
    await expect(attempt({ 'this-computer': { transport: 'webrtc', offerSdp: 'nope' } })).rejects.toThrow(/media offers/);
    await expect(attempt({})).rejects.toThrow(/one offer per Dispatcher/);
    await expect(attempt({ a: fakeOffer('a'), b: fakeOffer('b'), c: fakeOffer('c') })).rejects.toThrow(/one offer per Dispatcher/);
    expect(backend.sessions).toHaveLength(0);
  });

  it('only the owning window can control the call or read it', async () => {
    const { started } = await startCall();
    const legId = started.value!.legs[0].id;
    const other = createMockHostEvent({ id: 99 });
    expect(await call(IPC.VOICE_GROUP.END_ALL, other)).toMatchObject({ ok: false, code: 'not_owner' });
    expect(await call(IPC.VOICE_GROUP.MUTE, other, legId, true)).toMatchObject({ ok: false, code: 'not_owner' });
    expect(await call(IPC.VOICE_GROUP.GET_SNAPSHOT, other)).toBeNull();
    expect(await call(IPC.VOICE_GROUP.PREPARE, other, ['this-computer'])).toMatchObject({ ok: false, code: 'not_owner' });
    expect(backend.last.isClosed).toBe(false);
  });

  it('the owner controls the call: mute, end all', async () => {
    const { event, started } = await startCall();
    const legId = started.value!.legs[0].id;
    expect(await call(IPC.VOICE_GROUP.MUTE, event, legId, true)).toEqual({ ok: true, value: null });
    expect(coordinator.snapshot()!.participants[0].status).toBe('muted');
    expect(await call(IPC.VOICE_GROUP.END_ALL, event)).toEqual({ ok: true, value: null });
    expect(backend.last.isClosed).toBe(true);
  });

  it('#5640 Q7: pick with keep keeps that participant; a plain pick or auto ends it; others can\'t', async () => {
    const { event, started } = await startCall();
    const legId = started.value!.legs[0].id;
    const other = createMockHostEvent({ id: 99 });
    expect(await call(IPC.VOICE_GROUP.PICK, event, legId, true)).toEqual({ ok: true, value: null });
    expect(coordinator.snapshot()!.pinnedId).toBe(legId);
    expect(await call(IPC.VOICE_GROUP.AUTO, other)).toMatchObject({ ok: false, code: 'not_owner' });
    expect(coordinator.snapshot()!.pinnedId).toBe(legId);
    expect(await call(IPC.VOICE_GROUP.AUTO, event)).toEqual({ ok: true, value: null });
    expect(coordinator.snapshot()!.pinnedId).toBeUndefined();
    await call(IPC.VOICE_GROUP.PICK, event, legId, true);
    expect(await call(IPC.VOICE_GROUP.PICK, event, legId)).toEqual({ ok: true, value: null });
    expect(coordinator.snapshot()!.pinnedId).toBeUndefined();
    await expect(Promise.resolve().then(() => call(IPC.VOICE_GROUP.PICK, event, legId, 'yes'))).rejects.toThrow();
  });

  it('the owner\'s page leaving ends the call', async () => {
    const { event } = await startCall();
    (event.sender as unknown as NodeJS.EventEmitter).emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    await vi.waitFor(() => expect(backend.last.isClosed).toBe(true));
    expect(coordinator.snapshot()).toMatchObject({ state: 'ended' });
  });

  it('a same-document navigation keeps the call', async () => {
    const { event } = await startCall();
    (event.sender as unknown as NodeJS.EventEmitter).emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
    await Promise.resolve();
    expect(backend.last.isClosed).toBe(false);
  });

  it('a confirmation listed for one window cannot be started from another', async () => {
    const mine = createMockHostEvent({ id: 41 });
    const other = createMockHostEvent({ id: 99 });
    const prepared = await call(IPC.VOICE_GROUP.PREPARE, mine, ['this-computer']) as { value: { id: string } };
    expect(await call(IPC.VOICE_GROUP.START, other, prepared.value.id, { 'this-computer': fakeOffer('x') })).toMatchObject({ ok: false, code: 'no_consent' });
    expect(backend.sessions).toHaveLength(0);
    // The other window's attempt left this window's confirmation in place; it is used once.
    expect(await call(IPC.VOICE_GROUP.START, mine, prepared.value.id, { 'this-computer': fakeOffer('x') })).toMatchObject({ ok: true });
    await call(IPC.VOICE_GROUP.END_ALL, mine);
    expect(await call(IPC.VOICE_GROUP.START, mine, prepared.value.id, { 'this-computer': fakeOffer('x') })).toMatchObject({ ok: false, code: 'no_consent' });
  });

  it('a second start while a call is on is refused as busy', async () => {
    await startCall();
    const other = createMockHostEvent({ id: 99 });
    expect(await call(IPC.VOICE_GROUP.START, other, 'x', { 'this-computer': fakeOffer('y') })).toMatchObject({ ok: false, code: 'busy' });
    expect(backend.sessions).toHaveLength(1);
  });
});

describe('group voice IPC: data ports for a backend that needs one (Azure Voice Live)', () => {
  type Prep = { ok: true; value: { dataChannel?: { portId: string; label: string } } };
  const H = 'this-computer';

  beforeEach(() => {
    backend = new FakeVoiceBackend(fakeInfo('azure-voice-live', 'Azure Voice Live', { requiresDataChannel: true }));
  });

  async function prepared(event = createMockHostEvent({ id: 41 })) {
    const consent = await call(IPC.VOICE_GROUP.PREPARE, event, [H]) as { value: { id: string } };
    return { event, consentId: consent.value.id };
  }

  it('prepare-media grants the mic and allocates a port bound to this window, for a confirmed host only', async () => {
    const { event } = await prepared();
    const prep = await call(IPC.VOICE_GROUP.PREPARE_MEDIA, event, H) as Prep;
    expect(prep.value.dataChannel).toMatchObject({ label: AZURE_VOICE_LIVE_DATA_CHANNEL_LABEL });
    expect(hasActiveVoiceDataPort(prep.value.dataChannel!.portId)).toBe(true);
    expect(grantMicToken).toHaveBeenCalledWith(41);
    expect(await call(IPC.VOICE_GROUP.PREPARE_MEDIA, event, 'elsewhere')).toMatchObject({ ok: false, code: 'unknown_host' });
    expect(await call(IPC.VOICE_GROUP.PREPARE_MEDIA, createMockHostEvent({ id: 99 }), H)).toMatchObject({ ok: false, code: 'no_consent' });
  });

  it('a backend without a data channel gets the mic and no port', async () => {
    backend = new FakeVoiceBackend(fakeInfo('gpt-live', 'GPT-Live'));
    const { event } = await prepared();
    expect(await call(IPC.VOICE_GROUP.PREPARE_MEDIA, event, H)).toEqual({ ok: true, value: {} });
    expect(grantMicToken).toHaveBeenCalledWith(41);
  });

  it('start claims the port with the offer and passes it to the backend; the port closes when the leg pauses', async () => {
    const { event, consentId } = await prepared();
    const portId = ((await call(IPC.VOICE_GROUP.PREPARE_MEDIA, event, H)) as Prep).value.dataChannel!.portId;
    const started = await call(IPC.VOICE_GROUP.START, event, consentId, { [H]: { ...fakeOffer('x'), dataPortId: portId } });
    expect(started).toMatchObject({ ok: true });
    expect(backend.last.media.dataPortId).toBe(portId);
    expect(hasActiveVoiceDataPort(portId)).toBe(true);
    (backend.last as FakeVoiceSession).end({ reason: 'connection_lost' });
    await vi.waitFor(() => expect(hasActiveVoiceDataPort(portId)).toBe(false));
    expect(coordinator.snapshot()!.participants[0].status).toBe('paused');
  });

  it('rejoin claims a fresh port; ending the call closes it', async () => {
    const { event, consentId } = await prepared();
    const first = ((await call(IPC.VOICE_GROUP.PREPARE_MEDIA, event, H)) as Prep).value.dataChannel!.portId;
    const started = await call(IPC.VOICE_GROUP.START, event, consentId, { [H]: { ...fakeOffer('x'), dataPortId: first } }) as { value: { legs: Array<{ id: string }> } };
    const legId = started.value.legs[0].id;
    (backend.last as FakeVoiceSession).end({ reason: 'connection_lost' });
    await vi.waitFor(() => expect(coordinator.snapshot()!.participants[0].status).toBe('paused'));
    const second = ((await call(IPC.VOICE_GROUP.PREPARE_MEDIA, event, H)) as Prep).value.dataChannel!.portId;
    expect(second).not.toBe(first);
    expect(await call(IPC.VOICE_GROUP.REJOIN, event, legId, { ...fakeOffer('y'), dataPortId: second })).toMatchObject({ ok: true });
    expect(backend.last.media.dataPortId).toBe(second);
    expect(hasActiveVoiceDataPort(second)).toBe(true);
    await call(IPC.VOICE_GROUP.END_ALL, event);
    expect(hasActiveVoiceDataPort(second)).toBe(false);
  });

  it('refuses an offer naming a port this window did not prepare for that host, and makes no session', async () => {
    const { event, consentId } = await prepared();
    const portId = ((await call(IPC.VOICE_GROUP.PREPARE_MEDIA, event, H)) as Prep).value.dataChannel!.portId;
    const forged = `vdp_${'0'.repeat(32)}`;
    expect(await call(IPC.VOICE_GROUP.START, event, consentId, { [H]: { ...fakeOffer('x'), dataPortId: forged } })).toMatchObject({ ok: false, code: 'bad_media' });
    expect(backend.sessions).toHaveLength(0);
    expect(hasActiveVoiceDataPort(portId)).toBe(false);
  });

  it('never closes a port another window holds, even when an offer names it', async () => {
    const other = createMockHostEvent({ id: 77 });
    const theirs = await prepared(other);
    const theirPort = ((await call(IPC.VOICE_GROUP.PREPARE_MEDIA, other, H)) as Prep).value.dataChannel!.portId;
    // This window prepares its own confirmation (replacing theirs) and names their port.
    const { event, consentId } = await prepared();
    expect(await call(IPC.VOICE_GROUP.START, event, consentId, { [H]: { ...fakeOffer('x'), dataPortId: theirPort } })).toMatchObject({ ok: false, code: 'bad_media' });
    expect(theirs.consentId).not.toBe(consentId);
    expect(backend.sessions).toHaveLength(0);
    expect(hasActiveVoiceDataPort(theirPort)).toBe(true);
  });

  it('an offer without the port fails closed on the backend side, and that leg shows as failed', async () => {
    backend.failCreate = true;
    const { event, consentId } = await prepared();
    const portId = ((await call(IPC.VOICE_GROUP.PREPARE_MEDIA, event, H)) as Prep).value.dataChannel!.portId;
    const started = await call(IPC.VOICE_GROUP.START, event, consentId, { [H]: fakeOffer('x') }) as { ok: boolean; value: { legs: Array<{ failed?: true }> } };
    expect(started.value.legs[0].failed).toBe(true);
    // The prepared port no offer used is closed.
    expect(hasActiveVoiceDataPort(portId)).toBe(false);
  });

  it('the owner\'s page leaving closes its ports', async () => {
    const { event, consentId } = await prepared();
    const portId = ((await call(IPC.VOICE_GROUP.PREPARE_MEDIA, event, H)) as Prep).value.dataChannel!.portId;
    await call(IPC.VOICE_GROUP.START, event, consentId, { [H]: { ...fakeOffer('x'), dataPortId: portId } });
    (event.sender as unknown as NodeJS.EventEmitter).emit('destroyed');
    expect(hasActiveVoiceDataPort(portId)).toBe(false);
  });

  it('cancelling the confirmation closes the prepared port', async () => {
    const { event } = await prepared();
    const portId = ((await call(IPC.VOICE_GROUP.PREPARE_MEDIA, event, H)) as Prep).value.dataChannel!.portId;
    await call(IPC.VOICE_GROUP.CANCEL_PREPARED, event);
    expect(hasActiveVoiceDataPort(portId)).toBe(false);
  });

  it('#5376: a port prepared for a rejoin and never claimed closes when the call ends', async () => {
    const { event, consentId } = await prepared();
    const first = ((await call(IPC.VOICE_GROUP.PREPARE_MEDIA, event, H)) as Prep).value.dataChannel!.portId;
    await call(IPC.VOICE_GROUP.START, event, consentId, { [H]: { ...fakeOffer('x'), dataPortId: first } });
    (backend.last as FakeVoiceSession).end({ reason: 'connection_lost' });
    await vi.waitFor(() => expect(coordinator.snapshot()!.participants[0].status).toBe('paused'));
    // The window gets ready to rejoin, then the call ends before it does.
    const rejoinPort = ((await call(IPC.VOICE_GROUP.PREPARE_MEDIA, event, H)) as Prep).value.dataChannel!.portId;
    expect(hasActiveVoiceDataPort(rejoinPort)).toBe(true);
    await call(IPC.VOICE_GROUP.END_ALL, event);
    // At once, not after the unclaimed timeout.
    expect(hasActiveVoiceDataPort(rejoinPort)).toBe(false);
  });

  it('#5376: a port prepared before a call starts isn\'t a rejoin port: the start claims it', async () => {
    const { event, consentId } = await prepared();
    const portId = ((await call(IPC.VOICE_GROUP.PREPARE_MEDIA, event, H)) as Prep).value.dataChannel!.portId;
    expect(await call(IPC.VOICE_GROUP.START, event, consentId, { [H]: { ...fakeOffer('x'), dataPortId: portId } })).toMatchObject({ ok: true });
    expect(hasActiveVoiceDataPort(portId)).toBe(true);
  });

  describe('#5376: the gap while an ended call tears down', () => {
    let release!: () => void;
    beforeEach(() => {
      // The leg's teardown is held open until the test releases it (the bound never fires: setTimer is inert).
      const stopped = new Promise<void>((resolve) => { release = resolve; });
      coordinator = new GroupCallCoordinator({
        isEnabled: () => enabled,
        sources: () => [localLegSource(backend, { hostId: H, label: 'Atlas', instructions: () => 'rules', voice: () => 'azure-voice-a' })],
        bridge: () => ({ stop: () => stopped }),
        setTimer: () => 0,
        clearTimer: () => undefined,
      });
      h.coordinator = coordinator;
    });

    async function endingCall() {
      const { event, consentId } = await prepared();
      const old = ((await call(IPC.VOICE_GROUP.PREPARE_MEDIA, event, H)) as Prep).value.dataChannel!.portId;
      expect(await call(IPC.VOICE_GROUP.START, event, consentId, { [H]: { ...fakeOffer('x'), dataPortId: old } })).toMatchObject({ ok: true });
      // Ended, not yet torn down: not awaited.
      const ending = call(IPC.VOICE_GROUP.END_ALL, event);
      await vi.waitFor(() => expect(coordinator.active).toBe(false));
      return { event, old, ending };
    }

    it('a port prepared for the next call in that gap survives the ended call\'s last snapshot', async () => {
      const { event, ending } = await endingCall();
      const next = await call(IPC.VOICE_GROUP.PREPARE, event, [H]) as { ok: boolean };
      expect(next.ok).toBe(true);
      const port = ((await call(IPC.VOICE_GROUP.PREPARE_MEDIA, event, H)) as Prep).value.dataChannel!.portId;
      release();
      await ending;
      // Prepared while no call was active: not a rejoin port, so the ended call doesn't take it.
      expect(hasActiveVoiceDataPort(port)).toBe(true);
    });

    it('a fast restart in that gap isn\'t refused as a second data port, and the ended call\'s port doesn\'t linger', async () => {
      const { event, old, ending } = await endingCall();
      await call(IPC.VOICE_GROUP.PREPARE, event, [H]);
      const prep = await call(IPC.VOICE_GROUP.PREPARE_MEDIA, event, H) as Prep;
      expect(prep).toMatchObject({ ok: true });
      const port = prep.value.dataChannel!.portId;
      expect(hasActiveVoiceDataPort(port)).toBe(true);
      release();
      await ending;
      // (i): skipped as "in use" in the gap, the ended call's port is still closed by the end.
      expect(hasActiveVoiceDataPort(old)).toBe(false);
      expect(hasActiveVoiceDataPort(port)).toBe(true);
    });
  });

  it('#5376: while a call is active, no prepare-media replaces its live port: not another window\'s, not the owner\'s for a live host', async () => {
    const { event, consentId } = await prepared();
    const live = ((await call(IPC.VOICE_GROUP.PREPARE_MEDIA, event, H)) as Prep).value.dataChannel!.portId;
    await call(IPC.VOICE_GROUP.START, event, consentId, { [H]: { ...fakeOffer('x'), dataPortId: live } });
    expect(coordinator.active).toBe(true);
    expect(await call(IPC.VOICE_GROUP.PREPARE_MEDIA, createMockHostEvent({ id: 99 }), H)).toMatchObject({ ok: false, code: 'not_owner' });
    // The leg is live, not paused: there is nothing to rejoin.
    expect(await call(IPC.VOICE_GROUP.PREPARE_MEDIA, event, H)).toMatchObject({ ok: false, code: 'unknown_host' });
    expect(hasActiveVoiceDataPort(live)).toBe(true);
  });

  describe('#5376: one data port per window', () => {
    const H2 = 'second-azure';
    beforeEach(() => {
      // Two Dispatchers on this computer whose backend needs a data channel: not reachable from the app today.
      coordinator = new GroupCallCoordinator({
        isEnabled: () => enabled,
        sources: () => [
          localLegSource(backend, { hostId: H, label: 'Atlas', instructions: () => 'rules', voice: () => 'azure-voice-a' }),
          localLegSource(backend, { hostId: H2, label: 'Nova', instructions: () => 'rules', voice: () => 'azure-voice-b' }),
        ],
        bridge: () => ({ stop: async () => undefined }),
        setTimer: () => 0,
        clearTimer: () => undefined,
      });
      h.coordinator = coordinator;
    });

    it('prepare-media refuses a second host rather than close the port prepared for the first', async () => {
      const event = createMockHostEvent({ id: 41 });
      await call(IPC.VOICE_GROUP.PREPARE, event, [H, H2]);
      const first = ((await call(IPC.VOICE_GROUP.PREPARE_MEDIA, event, H)) as Prep).value.dataChannel!.portId;
      expect(await call(IPC.VOICE_GROUP.PREPARE_MEDIA, event, H2)).toMatchObject({ ok: false, code: 'bad_media' });
      expect(hasActiveVoiceDataPort(first)).toBe(true);
      // Preparing the same host again still replaces its own port.
      const again = ((await call(IPC.VOICE_GROUP.PREPARE_MEDIA, event, H)) as Prep).value.dataChannel!.portId;
      expect(again).not.toBe(first);
      expect(hasActiveVoiceDataPort(first)).toBe(false);
      expect(hasActiveVoiceDataPort(again)).toBe(true);
    });

    it('a rejoin\'s prepare-media never replaces another leg\'s live port', async () => {
      const event = createMockHostEvent({ id: 41 });
      const consent = await call(IPC.VOICE_GROUP.PREPARE, event, [H, H2]) as { value: { id: string } };
      const live = ((await call(IPC.VOICE_GROUP.PREPARE_MEDIA, event, H)) as Prep).value.dataChannel!.portId;
      // Only Atlas's offer has the port (the fake backend doesn't check Nova's), so Atlas's leg holds it live.
      const started = await call(IPC.VOICE_GROUP.START, event, consent.value.id, { [H]: { ...fakeOffer('x'), dataPortId: live }, [H2]: fakeOffer('y') }) as { ok: boolean };
      expect(started.ok).toBe(true);
      expect(hasActiveVoiceDataPort(live)).toBe(true);
      // Nova's leg pauses; getting ready to rejoin it would need a second port in this window.
      backend.sessions.find((x) => x.media.dataPortId === undefined)!.end({ reason: 'connection_lost' });
      await vi.waitFor(() => expect(coordinator.snapshot()!.participants.some((p) => p.status === 'paused')).toBe(true));
      expect(await call(IPC.VOICE_GROUP.PREPARE_MEDIA, event, H2)).toMatchObject({ ok: false, code: 'bad_media' });
      expect(hasActiveVoiceDataPort(live)).toBe(true);
    });
  });
});

describe('review of #5345: ownership moves only on admission', () => {
  it('a start refused while the previous call tears down neither takes ownership nor reads that call', async () => {
    let drain!: () => void;
    const stopped = new Promise<void>((resolve) => { drain = resolve; });
    let reserved = false;
    coordinator = new GroupCallCoordinator({
      isEnabled: () => enabled,
      sources: () => [localLegSource(backend, { hostId: 'this-computer', label: 'Atlas', instructions: () => 'rules', voice: () => 'gpt-live-voice-a' })],
      bridge: () => ({ stop: () => stopped }),
      reserve: () => { if (reserved) return null; reserved = true; return () => { reserved = false; }; },
      setTimer: () => 0,
      clearTimer: () => undefined,
    });
    h.coordinator = coordinator;
    const { event } = await startCall();
    backend.last.emit({ type: 'speech_started' });
    backend.last.emit({ type: 'transcript', speaker: 'person', delta: 'owner-only words' });
    const ending = call(IPC.VOICE_GROUP.END_ALL, event);
    await vi.waitFor(() => expect(coordinator.active).toBe(false));
    const other = createMockHostEvent({ id: 99 });
    const sentToOther: unknown[] = [];
    (other.sender as unknown as { send: (c: string, p: unknown) => void }).send = (_c, p) => { sentToOther.push(p); };
    const prepared = await call(IPC.VOICE_GROUP.PREPARE, other, ['this-computer']) as { ok: boolean; value: { id: string } };
    expect(prepared.ok).toBe(true);
    const result = await call(IPC.VOICE_GROUP.START, other, prepared.value.id, { 'this-computer': fakeOffer('other') });
    expect(result).toMatchObject({ ok: false, code: 'busy' });
    expect(await call(IPC.VOICE_GROUP.GET_SNAPSHOT, other)).toBeNull();
    expect(await call(IPC.VOICE_GROUP.END_ALL, other)).toMatchObject({ ok: false, code: 'not_owner' });
    drain();
    await ending;
    expect(JSON.stringify(sentToOther)).not.toContain('owner-only words');
    // The previous owner still owns its (ended) call, whose words are gone.
    expect(JSON.stringify(await call(IPC.VOICE_GROUP.GET_SNAPSHOT, event))).not.toContain('owner-only words');
  });
});

describe('Add over IPC (#5189): a live 1:1 call becomes a group call', () => {
  async function upgradeSetup(answer: { ok: true; sessionId: string; answerSdp: string; expiresAt: string } | { ok: false; code: 'group_calls_off' }, ownerId = 41) {
    const { remoteLegSource, remoteCandidate } = await import('../services/voice/group/group-remote-leg');
    const oneToOne = await backend.create(fakeOffer('one'), { instructions: '1:1', idleTimeoutS: 60, voice: 'gpt-live-voice-a' });
    await oneToOne.attach();
    // Window 41 owns the 1:1 call, as voice-handlers registers it.
    setOneToOneOwnerLookup((id) => (id === oneToOne.id ? ownerId : null));
    const port = {
      start: vi.fn(async () => answer),
      stop: vi.fn(async () => undefined),
      onEvent: () => () => undefined,
      answerDelegation: vi.fn(async () => undefined),
    };
    const peer = remoteLegSource('laptop-fp', remoteCandidate('laptop-fp', 'Laptop', {
      version: 1, enabled: true, reasons: [], label: 'Nova', providerId: 'gpt-live', providerLabel: 'GPT-Live', audioRecipient: 'OpenAI',
      voice: 'v', voiceLabel: 'V', activePerMin: null, requiresDataChannel: false,
    }), port);
    const adopt = vi.fn(async () => ({ session: oneToOne, turns: [], release: vi.fn() }));
    coordinator = new GroupCallCoordinator({
      isEnabled: () => enabled,
      sources: () => [localLegSource(backend, { hostId: 'this-computer', label: 'Atlas', instructions: () => 'rules', voice: () => 'gpt-live-voice-a' }), peer],
      bridge: () => ({ stop: async () => undefined }),
      upgradable: () => ({ sessionId: oneToOne.id, turns: () => [] }),
      adopt,
      setTimer: () => 0,
      clearTimer: () => undefined,
    });
    h.coordinator = coordinator;
    const event = createMockHostEvent({ id: 41 });
    const sent: unknown[] = [];
    (event.sender as unknown as { send: (c: string, p: unknown) => void }).send = (c, p) => { if (c === IPC.VOICE_GROUP.SNAPSHOT) sent.push(p); };
    return { event, sent, adopt, oneToOne, port };
  }

  it('prepareAdd then add: the 1:1 leg is adopted, the window owns the call, and snapshots start after the answer', async () => {
    const t = await upgradeSetup({ ok: true, sessionId: 'vb_1', answerSdp: 'v=0 remote', expiresAt: '2030-01-01T00:00:00Z' });
    const consent = await call(IPC.VOICE_GROUP.PREPARE_ADD, t.event, 'peer:laptop-fp') as { ok: true; value: { id: string; upgradeOf: string } };
    expect(consent).toMatchObject({ ok: true, value: { upgradeOf: t.oneToOne.id } });
    expect(t.sent).toEqual([]);
    const added = await call(IPC.VOICE_GROUP.ADD, t.event, consent.value.id, fakeOffer('peer')) as { ok: true; value: { callId: string; legs: unknown[] } };
    expect(added).toMatchObject({ ok: true, value: { callId: t.oneToOne.id } });
    expect(added.value.legs).toEqual([
      { id: `${t.oneToOne.id}-1`, hostId: 'this-computer', adopted: true },
      { id: `${t.oneToOne.id}-2`, hostId: 'peer:laptop-fp', answerSdp: 'v=0 remote' },
    ]);
    expect(t.sent.at(-1)).toMatchObject({ state: 'active', callId: t.oneToOne.id });
    // Another window can't control it.
    expect(await call(IPC.VOICE_GROUP.END_ALL, createMockHostEvent({ id: 99 }))).toMatchObject({ ok: false, code: 'not_owner' });
    expect(await call(IPC.VOICE_GROUP.LEG_MEDIA_LOST, t.event, `${t.oneToOne.id}-2`)).toEqual({ ok: true, value: null });
    expect(coordinator.snapshot()!.participants[1].status).toBe('paused');
  });

  it('a refused add answers its code, changes nothing and sends no snapshot', async () => {
    const t = await upgradeSetup({ ok: false, code: 'group_calls_off' });
    const consent = await call(IPC.VOICE_GROUP.PREPARE_ADD, t.event, 'peer:laptop-fp') as { ok: true; value: { id: string } };
    expect(await call(IPC.VOICE_GROUP.ADD, t.event, consent.value.id, fakeOffer('peer'))).toMatchObject({ ok: false, code: 'group_calls_off' });
    expect(t.adopt).not.toHaveBeenCalled();
    expect(t.oneToOne.isClosed).toBe(false);
    expect(t.sent).toEqual([]);
    expect(coordinator.active).toBe(false);
  });

  it('review of #5405 item 4: only the window that owns the 1:1 call can turn it into a group call', async () => {
    const t = await upgradeSetup({ ok: true, sessionId: 'vb_1', answerSdp: 'v=0 remote', expiresAt: '2030-01-01T00:00:00Z' });
    const other = createMockHostEvent({ id: 99 });
    expect(await call(IPC.VOICE_GROUP.PREPARE_ADD, other, 'peer:laptop-fp')).toMatchObject({ ok: false, code: 'not_owner' });
    // The owner's own confirmation still works, and the refused one left nothing behind.
    const consent = await call(IPC.VOICE_GROUP.PREPARE_ADD, t.event, 'peer:laptop-fp') as { ok: true; value: { id: string } };
    // The 1:1 call moved to another window between confirm and add: refused, nothing opened.
    setOneToOneOwnerLookup(() => 99);
    expect(await call(IPC.VOICE_GROUP.ADD, t.event, consent.value.id, fakeOffer('peer'))).toMatchObject({ ok: false, code: 'not_owner' });
    expect(t.port.start).not.toHaveBeenCalled();
    expect(t.adopt).not.toHaveBeenCalled();
    expect(coordinator.active).toBe(false);
  });

  it('review of #5405 item 3: an ended call\'s window hears nothing of a later call made by Add', async () => {
    const t = await upgradeSetup({ ok: true, sessionId: 'vb_1', answerSdp: 'v=0 remote', expiresAt: '2030-01-01T00:00:00Z' }, 42);
    const first = await startCall(41);
    expect(first.started.ok).toBe(true);
    await call(IPC.VOICE_GROUP.END_ALL, first.event);
    expect(first.sent.at(-1)).toMatchObject({ state: 'ended' });
    const before = first.sent.length;
    const adder = createMockHostEvent({ id: 42 });
    const sentToAdder: unknown[] = [];
    (adder.sender as unknown as { send: (c: string, p: unknown) => void }).send = (c, p) => { if (c === IPC.VOICE_GROUP.SNAPSHOT) sentToAdder.push(p); };
    const consent = await call(IPC.VOICE_GROUP.PREPARE_ADD, adder, 'peer:laptop-fp') as { ok: true; value: { id: string } };
    expect(await call(IPC.VOICE_GROUP.ADD, adder, consent.value.id, fakeOffer('peer'))).toMatchObject({ ok: true });
    coordinator.setMuted(`${t.oneToOne.id}-2`, true);
    expect(first.sent).toHaveLength(before);
    expect(sentToAdder.at(-1)).toMatchObject({ callId: t.oneToOne.id, state: 'active' });
  });

  it('add refuses another window\'s confirmation', async () => {
    const t = await upgradeSetup({ ok: true, sessionId: 'vb_1', answerSdp: 'v=0 remote', expiresAt: '2030-01-01T00:00:00Z' });
    const consent = await call(IPC.VOICE_GROUP.PREPARE_ADD, t.event, 'peer:laptop-fp') as { ok: true; value: { id: string } };
    expect(await call(IPC.VOICE_GROUP.ADD, createMockHostEvent({ id: 99 }), consent.value.id, fakeOffer('peer'))).toMatchObject({ ok: false, code: 'no_consent' });
    expect(t.port.start).not.toHaveBeenCalled();
  });
});

describe('Add over IPC: the adopted 1:1 call\'s data port', () => {
  it('goes to the adopted leg and closes when the group call ends', async () => {
    const { noteHandedOverDataPort } = await import('./voice-group-handlers');
    const { createVoiceDataPort } = await import('../services/voice/voice-data-port');
    const event = createMockHostEvent({ id: 41 });
    const { portId } = createVoiceDataPort({ senderId: 41, windowId: 0, isDestroyed: () => false, sendFrame: () => undefined, sendClose: () => undefined });
    const oneToOne = await backend.create(fakeOffer('one'), { instructions: '1:1', idleTimeoutS: 60, voice: 'gpt-live-voice-a' });
    await oneToOne.attach();
    setOneToOneOwnerLookup((id) => (id === oneToOne.id ? 41 : null));
    const { remoteLegSource, remoteCandidate } = await import('../services/voice/group/group-remote-leg');
    const peer = remoteLegSource('laptop-fp', remoteCandidate('laptop-fp', 'Laptop', {
      version: 1, enabled: true, reasons: [], label: 'Nova', providerId: 'gpt-live', providerLabel: 'GPT-Live', audioRecipient: 'OpenAI',
      voice: 'v', voiceLabel: 'V', activePerMin: null, requiresDataChannel: false,
    }), { start: async () => ({ ok: true as const, sessionId: 'vb_1', answerSdp: 'v=0 r', expiresAt: '2030-01-01T00:00:00Z' }), stop: async () => undefined, onEvent: () => () => undefined, answerDelegation: async () => undefined });
    coordinator = new GroupCallCoordinator({
      isEnabled: () => true,
      sources: () => [localLegSource(backend, { hostId: 'this-computer', label: 'Atlas', instructions: () => 'r', voice: () => 'gpt-live-voice-a' }), peer],
      bridge: () => ({ stop: async () => undefined }),
      upgradable: () => ({ sessionId: oneToOne.id, turns: () => [] }),
      // As voice-handlers does on the hand-over: the 1:1 window passes its port on.
      adopt: async (id) => { noteHandedOverDataPort(id, portId); return { session: oneToOne, turns: [], release: () => undefined }; },
      setTimer: () => 0,
      clearTimer: () => undefined,
    });
    h.coordinator = coordinator;
    const consent = await call(IPC.VOICE_GROUP.PREPARE_ADD, event, 'peer:laptop-fp') as { ok: true; value: { id: string } };
    expect(await call(IPC.VOICE_GROUP.ADD, event, consent.value.id, fakeOffer('peer'))).toMatchObject({ ok: true });
    expect(hasActiveVoiceDataPort(portId)).toBe(true);
    expect(await call(IPC.VOICE_GROUP.END_ALL, event)).toEqual({ ok: true, value: null });
    expect(hasActiveVoiceDataPort(portId)).toBe(false);
  });
});

describe('review of #5415: the paired-call transport main gives the group call (real wiring)', () => {
  it('a remote leg\'s verdict goes to the shared caller\'s answerGroupDelegation, as it is', async () => {
    registerVoiceGroupHandlers();
    const provider = installedGroupRemoteTransport();
    expect(provider).toBeTypeOf('function');
    const transport = await provider!();
    await transport.answerDelegation(-1, 'vb_1', 'd1', true);
    await transport.answerDelegation(-1, 'vb_1', 'd2', false);
    expect(remote.answerGroupDelegation.mock.calls).toEqual([[-1, 'vb_1', 'd1', true], [-1, 'vb_1', 'd2', false]]);
  });

  it('review of #5420, B1: it is installed when the handlers register (startup), before any group IPC, so the phone\'s routes have it', () => {
    installGroupRemoteTransport(null);
    handlers.clear();
    registerVoiceGroupHandlers();
    // No voiceGroup IPC has run: the phone path (annex-voice-host → group-call-service) reads it from here.
    expect(installedGroupRemoteTransport()).toBeTypeOf('function');
  });
});
