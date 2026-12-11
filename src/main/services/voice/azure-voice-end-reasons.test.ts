/**
 * End-to-end tests through the real voice-handlers, voice-session-service,
 * voice-data-port, and disclosure modules for:
 * 1. Paired-call (caller) consent with Azure selected locally:
 *    - Azure notice NOT accepted, GPT-Live v2 accepted -> paired call proceeds.
 *    - Azure notice accepted, GPT-Live v2 never accepted -> paired disclosure
 *      prompted, accepting GPT-Live v2 succeeds (preserving Azure consent),
 *      unbound Azure accept still refused, paired call proceeds.
 * 2. Azure call end ordering and reasons in all six paths:
 *    - person hang-up (STOP_SESSION)
 *    - page-leave (window navigated/destroyed)
 *    - idle (Clubhouse-side idle end)
 *    - flag-off (turned_off)
 *    - voice hang-up (stopped)
 *    - expired (backend closes data channel before firing onClosed('expired'))
 *    Each records the right end reason in the call log, flushes final words,
 *    and never surfaces a bogus "Voice lost its connection." to the renderer.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';

const h = vi.hoisted(() => ({
  disk: new Map<string, unknown>(),
  flags: { voiceDispatcher: true, voiceAzureLive: true } as Record<string, boolean>,
  callLogEnds: [] as Array<{ sessionId: string; reason: string; flushedWords: string[] }>,
  flushedFinalWords: [] as string[],
  transcriptListeners: new Map<string, Set<(turns: Array<{ speaker: 'person' | 'voice'; text: string }>) => void>>(),
}));

vi.mock('electron', async (importActual) => ({
  ...(await importActual<typeof import('electron')>()),
  ipcMain: { handle: vi.fn() },
  BrowserWindow: {
    fromWebContents: vi.fn((wc: { id: number }) => ({ id: 100 + wc.id, isDestroyed: () => false })),
  },
  systemPreferences: { getMediaAccessStatus: vi.fn(() => 'granted') },
}));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../preview-eligible', () => ({ isPreviewEligible: () => true }));
vi.mock('../experimental-settings', () => ({
  getSettings: () => h.flags,
  isExperimentalFlagEnabled: (key: string) => h.flags[key] === true,
  isGraduatedFeatureOn: (key: string) => h.flags[key] !== false,
}));
vi.mock('../settings-store', () => ({
  createSettingsStore: <T>(file: string, defaults: T, migrate?: (raw: Record<string, unknown>) => T) => ({
    get: () => (h.disk.has(file) ? (migrate ? migrate(h.disk.get(file) as Record<string, unknown>) : h.disk.get(file)) : defaults) as T,
    save: async (value: T) => { h.disk.set(file, value); },
  }),
}));
vi.mock('../app-permissions', () => ({
  grantMicToken: vi.fn(),
  revokeMicToken: vi.fn(),
  lastMicDecision: vi.fn(() => 'granted'),
}));
vi.mock('../annex-voice-lifecycle', () => ({
  recheckAnnexVoice: vi.fn(async () => undefined),
}));
vi.mock('./dispatcher-port', () => ({
  createDispatcherPort: () => ({
    available: () => true,
    displayName: () => 'Navi',
    personality: () => ({ preset: 'friendly', text: '' }),
    waitingOnPerson: () => null,
    onDispatcherEvent: () => () => undefined,
    sendVoiceMessage: vi.fn(async () => ({ kind: 'sent', messageId: 'm1' })),
    sendCallContextRequest: vi.fn(() => ({ sent: Promise.resolve({ kind: 'unavailable' as const }), cancel: vi.fn() })),
    addVoiceNote: vi.fn(async (_speaker: string, text: string) => { h.flushedFinalWords.push(text); }),
    turnCarries: () => false,
    turnIsNews: () => false,
  }),
}));
vi.mock('./voice-call-log', () => ({
  followCall: (sessionId: string) => {
    const words: string[] = [];
    return {
      startedAt: Date.now(),
      onEvent: (ev: { type: string; speaker?: 'person' | 'voice'; delta?: string }) => {
        if (ev.type === 'transcript' && ev.delta) words.push(ev.delta);
      },
      setUnspokenUpdates: () => undefined,
      onEnded: (reason: string) => {
        // Emit final flushed turns to any live transcript watchers before recording end.
        const listeners = h.transcriptListeners.get(sessionId);
        if (listeners && words.length > 0) {
          for (const l of listeners) l([{ speaker: 'person', text: words.join('') }]);
        }
        h.callLogEnds.push({ sessionId, reason, flushedWords: [...words] });
      },
    };
  },
  watchLiveTranscript: (sessionId: string, listener: (turns: Array<{ speaker: 'person' | 'voice'; text: string }>) => void) => {
    let set = h.transcriptListeners.get(sessionId);
    if (!set) { set = new Set(); h.transcriptListeners.set(sessionId, set); }
    set.add(listener);
    return () => { set?.delete(listener); };
  },
  redactTranscriptText: (text: string) => text,
}));

import { ipcMain } from 'electron';
import { IPC } from '../../../shared/ipc-channels';
import {
  AZURE_VOICE_LIVE_PROVIDER_ID,
  VOICE_AZURE_FLAG,
  VOICE_DISPATCHER_FLAG,
  type VoiceBackendEnd,
  type VoiceMediaOffer,
  type VoiceSessionEnded,
} from '../../../shared/voice';
import { createMockHostEvent, installTestHostEntryUrl } from '../../ipc/__test-utils__/mock-host-event';
import { _resetVoiceOwnerForTesting, registerVoiceHandlers } from '../../ipc/voice-handlers';
import type { VoiceBackendClosed, VoiceBackendSession, VoiceEvent } from './backend';
import { _resetVoiceDisclosureForTesting, acceptVoiceDisclosure, isVoiceDisclosureAccepted, issueVoiceDisclosurePrompt } from './disclosure';
import { _resetVoiceSettingsForTesting } from './voice-settings';
import { _resetAzureSignInStatusForTesting, currentVoiceDisclosureContext, saveAzureVoiceSettingsConfig, saveVoiceSettingsChoice } from './voice-backends';
import { azureVoiceLiveBackend } from './azure-voice-wiring';
import { _resetVoiceDataPortsForTesting, attachVoiceDataPort } from './voice-data-port';
import {
  _setVoiceBackendForTesting,
  _setVoiceUsageDepsForTesting,
  onVoiceSettingsChanged,
  stopVoiceSession,
} from './voice-session-service';
import { ENDED_MESSAGES, VoiceCall } from '../../../renderer/features/dispatcher/voice/voice-call';
import { FakePeer, FakeStream } from '../../../renderer/features/dispatcher/voice/__tests__/voice-fakes';

type Handler = (event: unknown, ...args: unknown[]) => unknown;
const handlers = new Map<string, Handler>();
const ENDPOINT = 'https://sample-foundry-end.services.ai.azure.com';

interface SentIpc {
  channel: string;
  payload: unknown;
}

function makeHostSender(id = 7) {
  const base = createMockHostEvent({ id }) as unknown as { sender: Record<string, unknown>; senderFrame: unknown };
  const emitter = new EventEmitter();
  const sent: SentIpc[] = [];
  let destroyed = false;
  const sender = Object.assign(emitter, base.sender, {
    id,
    isDestroyed: () => destroyed,
    send: vi.fn((channel: string, payload: unknown) => { sent.push({ channel, payload }); }),
  });
  const event = { ...base, sender } as unknown;
  return {
    sender,
    event,
    sent,
    navigateAway: () => { emitter.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false }); },
    destroy: () => { destroyed = true; emitter.emit('destroyed'); },
  };
}

/**
 * Simulated Azure session wired to the REAL voice-data-port:
 * - Closing the port while live causes connection_lost (just like real azure-voice-live-backend.ts!).
 * - close() closes the port and finishes with reason 'requested'.
 * - expire() mirrors azure-voice-live-backend.ts:1191-1202 (calls channel.close() BEFORE firing onClosed('expired')).
 */
class PortBackedAzureSession implements VoiceBackendSession {
  readonly answerSdp = 'v=0\r\nazure-answer';
  private closed = false;
  private readonly eventListeners = new Set<(e: VoiceEvent) => void>();
  private readonly closedListeners = new Set<(c: VoiceBackendClosed) => void>();

  constructor(readonly id: string, private readonly channel: NonNullable<ReturnType<typeof attachVoiceDataPort>>) {
    channel.onClosed(() => {
      if (!this.closed) this.finish('connection_lost');
    });
  }

  get isClosed(): boolean { return this.closed; }
  async attach(): Promise<void> { return undefined; }

  onEvent(listener: (event: VoiceEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => { this.eventListeners.delete(listener); };
  }

  onClosed(listener: (closed: VoiceBackendClosed) => void): () => void {
    this.closedListeners.add(listener);
    return () => { this.closedListeners.delete(listener); };
  }

  answer(): void { /* noop */ }

  hear(delta: string): void {
    for (const l of [...this.eventListeners]) l({ type: 'transcript', speaker: 'person', delta });
  }

  /** Mirrors azure-voice-live-backend.ts finish('expired'): closes channel FIRST, then fires closedListeners! */
  expire(): void {
    if (this.closed) return;
    this.closed = true;
    this.channel.close();
    for (const l of [...this.closedListeners]) l({ reason: 'expired' });
  }

  async close(): Promise<VoiceBackendClosed> {
    if (!this.closed) {
      this.closed = true;
      this.channel.close();
      for (const l of [...this.closedListeners]) l({ reason: 'requested' });
    }
    return { reason: 'requested' };
  }

  private finish(reason: VoiceBackendEnd): void {
    if (this.closed) return;
    this.closed = true;
    for (const l of [...this.closedListeners]) l({ reason });
  }
}

async function flushImmediate(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
}

beforeEach(async () => {
  await stopVoiceSession('stopped');
  h.disk.clear();
  h.flags = { [VOICE_DISPATCHER_FLAG]: true, [VOICE_AZURE_FLAG]: true };
  h.callLogEnds.length = 0;
  h.flushedFinalWords.length = 0;
  h.transcriptListeners.clear();
  _setVoiceBackendForTesting(undefined);
  _setVoiceUsageDepsForTesting({
    store: { get: () => ({ day: '2026-12-08', activeSeconds: 0, standbySeconds: 0 }), save: () => undefined },
    setTimer: () => null,
    clearTimer: () => undefined,
  });
  _resetVoiceSettingsForTesting();
  _resetVoiceDisclosureForTesting();
  _resetAzureSignInStatusForTesting();
  _resetVoiceDataPortsForTesting();
  _resetVoiceOwnerForTesting();
  installTestHostEntryUrl();
  handlers.clear();
  vi.mocked(ipcMain.handle).mockImplementation(((channel: string, handler: Handler) => { handlers.set(channel, handler); }) as never);
  registerVoiceHandlers();
  await saveAzureVoiceSettingsConfig({ endpoint: ENDPOINT });
  await saveVoiceSettingsChoice({ provider: AZURE_VOICE_LIVE_PROVIDER_ID });
});

describe('HIGH: paired-call (caller) consent with Azure selected locally', () => {
  it('State 1: Azure notice NOT accepted, GPT-Live v2 accepted -> paired call check succeeds while local Azure stays unaccepted', async () => {
    // Only legacy/v2 GPT-Live consent is on disk; Azure notice has never been accepted.
    h.disk.set('voice-disclosure.json', { version: 2, accepted: true });
    const ev = createMockHostEvent() as unknown;

    expect(await handlers.get(IPC.VOICE.GET_DISCLOSURE)!(ev)).toBe(false);
    expect(await handlers.get(IPC.VOICE.GET_DISCLOSURE)!(ev, 'gpt-live')).toBe(true);
    // annex-voice-remote gates on no-arg isVoiceDisclosureAccepted() -> matches!
    expect(isVoiceDisclosureAccepted()).toBe(true);
  });

  it('State 2: Azure notice accepted, GPT-Live v2 NEVER accepted -> paired accept records GPT-Live v2, preserves Azure, and unbound local accept still fails', async () => {
    const azPrompt = issueVoiceDisclosurePrompt(currentVoiceDisclosureContext());
    expect(await acceptVoiceDisclosure(currentVoiceDisclosureContext(), {
      provider: azPrompt.provider,
      version: azPrompt.version,
      noticeHash: azPrompt.noticeHash,
      intendedHost: azPrompt.intendedHost,
      session: azPrompt.session,
    })).toBe(true);
    const ev = createMockHostEvent() as unknown;

    // Local Azure is accepted, but GPT-Live paired consent is NOT yet accepted.
    expect(await handlers.get(IPC.VOICE.GET_DISCLOSURE)!(ev)).toBe(true);
    expect(await handlers.get(IPC.VOICE.GET_DISCLOSURE)!(ev, 'gpt-live')).toBe(false);
    expect(isVoiceDisclosureAccepted()).toBe(false);

    // Unbound local ACCEPT_DISCLOSURE is STILL refused for Azure (MEDIUM 3 preserved).
    await expect(handlers.get(IPC.VOICE.ACCEPT_DISCLOSURE)!(ev)).rejects.toThrow(/binding is required/i);

    // Accepting the paired-call GPT-Live notice succeeds and enables annex-voice-remote!
    await handlers.get(IPC.VOICE.ACCEPT_DISCLOSURE)!(ev, 'gpt-live');
    expect(await handlers.get(IPC.VOICE.GET_DISCLOSURE)!(ev, 'gpt-live')).toBe(true);
    expect(isVoiceDisclosureAccepted()).toBe(true);
    // Local Azure consent is still preserved too.
    expect(await handlers.get(IPC.VOICE.GET_DISCLOSURE)!(ev)).toBe(true);
  });
});

describe('MEDIUM: Azure call end reasons and final word flushing across all 6 end paths', () => {
  async function startWiredAzureCall(sessionId: string) {
    const prompt = issueVoiceDisclosurePrompt(currentVoiceDisclosureContext());
    await acceptVoiceDisclosure(currentVoiceDisclosureContext(), {
      provider: prompt.provider,
      version: prompt.version,
      noticeHash: prompt.noticeHash,
      intendedHost: prompt.intendedHost,
      session: prompt.session,
    });

    let liveSession!: PortBackedAzureSession;
    _setVoiceBackendForTesting({
      info: azureVoiceLiveBackend.info,
      create: async (media: VoiceMediaOffer) => {
        const ch = attachVoiceDataPort(media.dataPortId!, media.offerSdp);
        if (!ch) throw new Error('expected claimed data port');
        liveSession = new PortBackedAzureSession(sessionId, ch);
        return liveSession;
      },
    });

    const host = makeHostSender(11);
    const endedListeners = new Set<(e: VoiceSessionEnded) => void>();
    const wordsListeners = new Set<(w: { sessionId: string; turns: Array<{ speaker: 'person' | 'voice'; text: string }> }) => void>();
    const closeListeners = new Set<(p: { portId: string }) => void>();
    const sendListeners = new Set<(p: { portId: string; seq: number; frame: string }) => void>();

    host.sender.send.mockImplementation((channel: string, payload: unknown) => {
      host.sent.push({ channel, payload });
      if (channel === IPC.VOICE.SESSION_ENDED) {
        for (const l of [...endedListeners]) l(payload as VoiceSessionEnded);
      } else if (channel === IPC.VOICE.TRANSCRIPT_CHANGED) {
        for (const l of [...wordsListeners]) l(payload as { sessionId: string; turns: Array<{ speaker: 'person' | 'voice'; text: string }> });
      } else if (channel === IPC.VOICE.DATA_PORT_CLOSE) {
        for (const l of [...closeListeners]) l(payload as { portId: string });
      } else if (channel === IPC.VOICE.DATA_PORT_SEND) {
        for (const l of [...sendListeners]) l(payload as { portId: string; seq: number; frame: string });
      }
    });

    let peer!: FakePeer;
    const call = new VoiceCall({
      prepare: () => handlers.get(IPC.VOICE.PREPARE)!(host.event) as Promise<never>,
      micStatus: async () => ({ clubhouse: 'granted', system: 'granted', platform: 'darwin' }),
      getUserMedia: async () => new FakeStream() as unknown as MediaStream,
      createPeer: () => { peer = new FakePeer(); return peer as unknown as RTCPeerConnection; },
      playRemote: () => undefined,
      startSession: (media) => handlers.get(IPC.VOICE.START_SESSION)!(host.event, media) as Promise<never>,
      stopSession: (id) => handlers.get(IPC.VOICE.STOP_SESSION)!(host.event, id) as Promise<void>,
      onSessionEnded: (l) => { endedListeners.add(l); return () => { endedListeners.delete(l); }; },
      onTranscriptChanged: (l) => { wordsListeners.add(l); return () => { wordsListeners.delete(l); }; },
      dataPort: {
        open: (portId) => Promise.resolve(handlers.get(IPC.VOICE.DATA_PORT_OPEN)!(host.event, { portId }) as boolean),
        sendFrame: (portId, seq, frame) => Promise.resolve(handlers.get(IPC.VOICE.DATA_PORT_FRAME)!(host.event, { portId, seq, frame }) as boolean),
        ack: (portId, seq) => Promise.resolve(handlers.get(IPC.VOICE.DATA_PORT_ACK)!(host.event, { portId, seq }) as boolean),
        close: (portId) => Promise.resolve(handlers.get(IPC.VOICE.DATA_PORT_CLOSE)!(host.event, { portId }) as boolean),
        onSend: (l) => { sendListeners.add(l); return () => { sendListeners.delete(l); }; },
        onClose: (l) => { closeListeners.add(l); return () => { closeListeners.delete(l); }; },
      },
    });

    await call.start();
    expect(call.getState().phase).toBe('live');
    return { host, call, liveSession, peer };
  }

  it('1. person hang-up records "stopped", flushes final words, and never shows connection_lost', async () => {
    const { call, liveSession } = await startWiredAzureCall('azvl_hangup');
    liveSession.hear('thanks bye');
    call.stop();
    await flushImmediate();

    expect(h.callLogEnds).toEqual([{ sessionId: 'azvl_hangup', reason: 'stopped', flushedWords: ['thanks bye'] }]);
    expect(h.flushedFinalWords).toContain('thanks bye');
    expect(call.getState().phase).toBe('idle');
    expect(call.getState().error).toBeNull();
    expect(call.getState().heard).toEqual([{ speaker: 'person', text: 'thanks bye' }]);
  });

  it('2. page-leave records "window_closed" (not connection_lost) and flushes final words', async () => {
    const { host, liveSession } = await startWiredAzureCall('azvl_leave');
    liveSession.hear('closing tab');
    host.navigateAway();
    await flushImmediate();

    expect(h.callLogEnds).toEqual([{ sessionId: 'azvl_leave', reason: 'window_closed', flushedWords: ['closing tab'] }]);
    expect(h.flushedFinalWords).toContain('closing tab');
  });

  it('3. idle end records "idle", flushes final words, and shows the idle message (not connection_lost)', async () => {
    const { call, liveSession, host } = await startWiredAzureCall('azvl_idle');
    liveSession.hear('hello earlier');
    await stopVoiceSession('idle', 'azvl_idle');
    await flushImmediate();

    expect(h.callLogEnds).toEqual([{ sessionId: 'azvl_idle', reason: 'idle', flushedWords: ['hello earlier'] }]);
    expect(h.flushedFinalWords).toContain('hello earlier');
    expect(call.getState().phase).toBe('idle');
    expect(call.getState().error).toBe(ENDED_MESSAGES.idle);
    expect(host.sent.some((m) => m.channel === IPC.VOICE.DATA_PORT_CLOSE)).toBe(false);
  });

  it('4. flag-off records "turned_off", flushes final words, and shows the turned_off message', async () => {
    const { call, liveSession, host } = await startWiredAzureCall('azvl_flagoff');
    liveSession.hear('before flag off');
    h.flags = { [VOICE_DISPATCHER_FLAG]: true, [VOICE_AZURE_FLAG]: false };
    await onVoiceSettingsChanged();
    await flushImmediate();

    expect(h.callLogEnds).toEqual([{ sessionId: 'azvl_flagoff', reason: 'turned_off', flushedWords: ['before flag off'] }]);
    expect(h.flushedFinalWords).toContain('before flag off');
    expect(call.getState().phase).toBe('idle');
    expect(call.getState().error).toBe(ENDED_MESSAGES.turned_off);
    expect(host.sent.some((m) => m.channel === IPC.VOICE.DATA_PORT_CLOSE)).toBe(false);
  });

  it('5. voice hang-up records "stopped", flushes final words, and shows no error banner', async () => {
    const { call, liveSession, host } = await startWiredAzureCall('azvl_voice_hangup');
    liveSession.hear('hang up now');
    await stopVoiceSession('stopped', 'azvl_voice_hangup');
    await flushImmediate();

    expect(h.callLogEnds).toEqual([{ sessionId: 'azvl_voice_hangup', reason: 'stopped', flushedWords: ['hang up now'] }]);
    expect(h.flushedFinalWords).toContain('hang up now');
    expect(call.getState().phase).toBe('idle');
    expect(call.getState().error).toBeNull();
    expect(host.sent.some((m) => m.channel === IPC.VOICE.DATA_PORT_CLOSE)).toBe(false);
  });

  it('6. expired backend end records "expired", flushes final words, and shows the expired message even though channel.close() runs first', async () => {
    const { call, liveSession, host } = await startWiredAzureCall('azvl_expired');
    liveSession.hear('almost done');
    liveSession.expire();
    await flushImmediate();

    expect(h.callLogEnds).toEqual([{ sessionId: 'azvl_expired', reason: 'expired', flushedWords: ['almost done'] }]);
    expect(call.getState().phase).toBe('idle');
    expect(call.getState().error).toBe(ENDED_MESSAGES.expired);
    expect(host.sent.some((m) => m.channel === IPC.VOICE.DATA_PORT_CLOSE)).toBe(false);
  });

  it('7. window-detected connection loss (peer failed & data channel closed) closes port first so Azure logs "connection_lost", not "stopped" (#5274)', async () => {
    const first = await startWiredAzureCall('azvl_peer_loss');
    first.liveSession.hear('mid sentence');
    first.peer.fail();
    await flushImmediate();
    expect(h.callLogEnds).toEqual([{ sessionId: 'azvl_peer_loss', reason: 'connection_lost', flushedWords: ['mid sentence'] }]);
    expect(first.call.getState().phase).toBe('idle');
    expect(first.call.getState().error).toBe('Voice lost its connection.');

    h.callLogEnds.length = 0;
    const second = await startWiredAzureCall('azvl_dc_loss');
    second.peer.dataChannels[0].fireOpen();
    second.liveSession.hear('channel dropped');
    second.peer.dataChannels[0].fireClose();
    await flushImmediate();
    expect(h.callLogEnds).toEqual([{ sessionId: 'azvl_dc_loss', reason: 'connection_lost', flushedWords: ['channel dropped'] }]);
    expect(second.call.getState().phase).toBe('idle');
    expect(second.call.getState().error).toBe('Voice lost its connection.');
  });
});
