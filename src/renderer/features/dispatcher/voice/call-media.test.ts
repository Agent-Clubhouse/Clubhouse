import { afterEach, describe, expect, it, vi } from 'vitest';
import type { VoiceMicStatus, VoicePrepareResult } from '../../../../shared/voice';
import {
  browserCallMedia,
  CallBase,
  errorName,
  isMicRefusal,
  micRefusedMessage,
  stopTracks,
  VOICE_MIC_CONSTRAINTS,
  type CallMediaDeps,
} from './call-media';
import type { PlaybackDrainWatch } from './useAudioLevel';
import { FakePeer, FakeStream, FakeTrack } from './__tests__/voice-fakes';

interface TestCallState {
  micLive: boolean;
  label: string;
}

class TestCall extends CallBase<TestCallState, CallMediaDeps> {
  setStream(stream: MediaStream | null): void {
    this.stream = stream;
    if (stream) {
      for (const track of stream.getTracks()) track.addEventListener('ended', this.refreshMic);
    }
  }

  setPeer(peer: RTCPeerConnection | null): void {
    this.peer = peer;
  }

  setDrain(watch: PlaybackDrainWatch | null): void {
    this.drainWatch = watch;
  }

  getStream(): MediaStream | null {
    return this.stream;
  }

  getPeer(): RTCPeerConnection | null {
    return this.peer;
  }

  getDrain(): PlaybackDrainWatch | null {
    return this.drainWatch;
  }

  runReleaseMedia(): void {
    this.releaseMedia();
  }

  runClosePeer(): void {
    this.closePeer();
  }

  runStopDrain(): void {
    this.stopDrain();
  }

  runRefreshMic(): void {
    this.refreshMic();
  }

  patch(update: Partial<TestCallState>): void {
    this.set(update);
  }
}

function makeDeps(overrides: Partial<CallMediaDeps> = {}): CallMediaDeps {
  return {
    prepare: vi.fn(async (): Promise<VoicePrepareResult> => ({ ok: true })),
    micStatus: vi.fn(async (): Promise<VoiceMicStatus> => ({
      clubhouse: 'granted',
      system: 'granted',
      platform: 'darwin',
    })),
    getUserMedia: vi.fn(async () => new FakeStream() as unknown as MediaStream),
    createPeer: vi.fn(() => new FakePeer() as unknown as RTCPeerConnection),
    playRemote: vi.fn(),
    ...overrides,
  };
}

const origMediaDevicesDescriptor = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
const origRTCPeerConnection = globalThis.RTCPeerConnection;

function setMediaDevices(value: MediaDevices | undefined): void {
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value,
  });
}

afterEach(() => {
  if (origMediaDevicesDescriptor) {
    Object.defineProperty(navigator, 'mediaDevices', origMediaDevicesDescriptor);
  } else {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: undefined,
    });
  }
  if (origRTCPeerConnection === undefined) {
    Reflect.deleteProperty(globalThis, 'RTCPeerConnection');
  } else {
    Object.defineProperty(globalThis, 'RTCPeerConnection', {
      configurable: true,
      writable: true,
      value: origRTCPeerConnection,
    });
  }
  vi.restoreAllMocks();
});

describe('VOICE_MIC_CONSTRAINTS', () => {
  it('requests audio-only capture with echo cancellation, noise suppression, and AGC', () => {
    expect(VOICE_MIC_CONSTRAINTS).toEqual({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    });
  });
});

describe('browserCallMedia', () => {
  it('delegates prepare and micStatus to window.clubhouse.voice', async () => {
    const prepareResult: VoicePrepareResult = { ok: true, dataChannel: { portId: 'vdp_0123456789abcdef', label: 'events' } };
    const statusResult: VoiceMicStatus = { clubhouse: 'refused', system: 'denied', platform: 'darwin' };
    const prepareSpy = vi.spyOn(window.clubhouse.voice, 'prepare').mockResolvedValue(prepareResult);
    const micStatusSpy = vi.spyOn(window.clubhouse.voice, 'micStatus').mockResolvedValue(statusResult);

    const media = browserCallMedia(() => null);
    await expect(media.prepare()).resolves.toEqual(prepareResult);
    await expect(media.micStatus()).resolves.toEqual(statusResult);
    expect(prepareSpy).toHaveBeenCalledTimes(1);
    expect(micStatusSpy).toHaveBeenCalledTimes(1);
  });

  it('delegates getUserMedia to navigator.mediaDevices and surfaces missing mediaDevices or permission errors', async () => {
    const stream = new FakeStream() as unknown as MediaStream;
    const getUserMedia = vi.fn(async () => stream);
    setMediaDevices({ getUserMedia } as unknown as MediaDevices);

    const media = browserCallMedia(() => null);
    await expect(media.getUserMedia(VOICE_MIC_CONSTRAINTS)).resolves.toBe(stream);
    expect(getUserMedia).toHaveBeenCalledWith(VOICE_MIC_CONSTRAINTS);

    const denied = Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
    getUserMedia.mockRejectedValueOnce(denied);
    await expect(media.getUserMedia(VOICE_MIC_CONSTRAINTS)).rejects.toBe(denied);

    setMediaDevices(undefined);
    expect(() => media.getUserMedia(VOICE_MIC_CONSTRAINTS)).toThrow(TypeError);
  });

  it('creates an RTCPeerConnection via createPeer', () => {
    const createdPeer = new FakePeer();
    const PeerCtor = vi.fn(function FakePeerCtor() {
      return createdPeer;
    });
    Object.defineProperty(globalThis, 'RTCPeerConnection', {
      configurable: true,
      writable: true,
      value: PeerCtor,
    });

    const media = browserCallMedia(() => null);
    expect(media.createPeer()).toBe(createdPeer);
    expect(PeerCtor).toHaveBeenCalledTimes(1);
  });

  it('playRemote binds a stream and calls play, swallowing rejected autoplay promises', async () => {
    const order: string[] = [];
    const play = vi.fn(() => {
      order.push('play');
      return Promise.reject(new DOMException('Autoplay blocked', 'NotAllowedError'));
    });
    const pause = vi.fn(() => { order.push('pause'); });
    const el = { srcObject: null as MediaStream | null, play, pause } as unknown as HTMLAudioElement;
    const remoteStream = new FakeStream() as unknown as MediaStream;

    const media = browserCallMedia(() => el);
    media.playRemote(remoteStream);
    expect(el.srcObject).toBe(remoteStream);
    expect(play).toHaveBeenCalledTimes(1);
    expect(pause).not.toHaveBeenCalled();
    expect(order).toEqual(['play']);
    // Flush microtasks to verify the rejected play promise is caught cleanly.
    await Promise.resolve();
  });

  it('playRemote pauses before clearing srcObject when given null, and is a no-op without an audio element', () => {
    const events: string[] = [];
    let currentSrc: MediaStream | null = new FakeStream() as unknown as MediaStream;
    const pause = vi.fn(() => {
      events.push(`pause:hasSrc=${currentSrc !== null}`);
    });
    const play = vi.fn();
    const el = {
      pause,
      play,
      get srcObject() { return currentSrc; },
      set srcObject(val: MediaStream | null) {
        currentSrc = val;
        events.push(`srcObject=${val === null ? 'null' : 'stream'}`);
      },
    } as unknown as HTMLAudioElement;

    const media = browserCallMedia(() => el);
    media.playRemote(null);
    expect(events).toEqual(['pause:hasSrc=true', 'srcObject=null']);
    expect(play).not.toHaveBeenCalled();

    const nullMedia = browserCallMedia(() => null);
    expect(() => nullMedia.playRemote(new FakeStream() as unknown as MediaStream)).not.toThrow();
    expect(() => nullMedia.playRemote(null)).not.toThrow();
  });
});

describe('stopTracks', () => {
  it('stops every track in the stream and handles empty streams', () => {
    const t1 = new FakeTrack();
    const t2 = new FakeTrack();
    stopTracks(new FakeStream([t1, t2]) as unknown as MediaStream);
    expect(t1.stop).toHaveBeenCalledTimes(1);
    expect(t2.stop).toHaveBeenCalledTimes(1);
    expect(t1.readyState).toBe('ended');
    expect(t2.readyState).toBe('ended');

    expect(() => stopTracks(new FakeStream([]) as unknown as MediaStream)).not.toThrow();
  });
});

describe('errorName and isMicRefusal', () => {
  it('extracts string error names and returns empty string for non-string or nullish values', () => {
    expect(errorName(new DOMException('denied', 'NotAllowedError'))).toBe('NotAllowedError');
    expect(errorName(new TypeError('bad'))).toBe('TypeError');
    expect(errorName({ name: 'CustomError' })).toBe('CustomError');
    expect(errorName({ name: 42 })).toBe('');
    expect(errorName({})).toBe('');
    expect(errorName(null)).toBe('');
    expect(errorName(undefined)).toBe('');
    expect(errorName('NotAllowedError')).toBe('');
  });

  it('classifies NotAllowedError, SecurityError, and NotReadableError as mic refusals', () => {
    expect(isMicRefusal({ name: 'NotAllowedError' })).toBe(true);
    expect(isMicRefusal({ name: 'SecurityError' })).toBe(true);
    expect(isMicRefusal({ name: 'NotReadableError' })).toBe(true);

    expect(isMicRefusal({ name: 'NotFoundError' })).toBe(false);
    expect(isMicRefusal({ name: 'OverconstrainedError' })).toBe(false);
    expect(isMicRefusal({ name: 'AbortError' })).toBe(false);
    expect(isMicRefusal(new Error('generic'))).toBe(false);
    expect(isMicRefusal(null)).toBe(false);
    expect(isMicRefusal(undefined)).toBe(false);
  });
});

describe('micRefusedMessage', () => {
  it.each(['denied', 'restricted'] as const)('reports macOS privacy settings when darwin system is %s', (system) => {
    const msg = micRefusedMessage('NotReadableError', { clubhouse: 'refused', system, platform: 'darwin' });
    expect(msg).toContain('macOS is blocking Clubhouse from the microphone');
    expect(msg).toContain('System Settings > Privacy & Security > Microphone');
  });

  it.each(['denied', 'restricted'] as const)('reports Windows privacy settings when win32 system is %s', (system) => {
    const msg = micRefusedMessage('NotAllowedError', { clubhouse: 'refused', system, platform: 'win32' });
    expect(msg).toContain('Windows is blocking the microphone');
    expect(msg).toContain('Settings > Privacy & security > Microphone');
  });

  it('reports Clubhouse refusal when system is not blocking', () => {
    const msg = micRefusedMessage('NotReadableError', { clubhouse: 'refused', system: 'granted', platform: 'darwin' });
    expect(msg).toContain("Clubhouse didn't allow the microphone for this call");
  });

  it('reports hardware busy on NotReadableError when neither OS nor Clubhouse refused', () => {
    const msg = micRefusedMessage('NotReadableError', { clubhouse: 'granted', system: 'granted', platform: 'linux' });
    expect(msg).toBe("The microphone couldn't start. Another app may be using it.");
  });

  it('reports Linux-specific fallback even if system reports denied (Linux has no OS gate)', () => {
    const msg = micRefusedMessage('NotAllowedError', { clubhouse: 'none', system: 'denied', platform: 'linux' });
    expect(msg).toBe('The microphone was refused. Check that your system has a working input and that nothing blocks it.');
  });

  it('falls back to generic system settings guidance when status is null or inconclusive', () => {
    const generic = "The microphone was refused. Check your system's microphone settings, then start again.";
    expect(micRefusedMessage('NotAllowedError', null)).toBe(generic);
    expect(micRefusedMessage('SecurityError', { clubhouse: 'none', system: 'not-determined', platform: 'darwin' })).toBe(generic);
    expect(micRefusedMessage('NotAllowedError', { clubhouse: 'granted', system: 'unknown', platform: 'other' })).toBe(generic);
  });
});

describe('CallBase', () => {
  it('merges state patches and notifies active subscribers only', () => {
    const call = new TestCall({ micLive: false, label: 'idle' }, makeDeps());
    const listenerA = vi.fn();
    const listenerB = vi.fn();
    const unsubA = call.subscribe(listenerA);
    call.subscribe(listenerB);

    call.patch({ label: 'starting' });
    expect(call.getState()).toEqual({ micLive: false, label: 'starting' });
    expect(listenerA).toHaveBeenCalledTimes(1);
    expect(listenerB).toHaveBeenCalledTimes(1);

    unsubA();
    call.patch({ micLive: true });
    expect(call.getState()).toEqual({ micLive: true, label: 'starting' });
    expect(listenerA).toHaveBeenCalledTimes(1);
    expect(listenerB).toHaveBeenCalledTimes(2);
  });

  it('tracks micLive across track lifecycle without redundant notifications', () => {
    const call = new TestCall({ micLive: false, label: 'live' }, makeDeps());
    const listener = vi.fn();
    call.subscribe(listener);

    const track1 = new FakeTrack();
    const track2 = new FakeTrack();
    const stream = new FakeStream([track1, track2]);
    call.setStream(stream as unknown as MediaStream);

    call.runRefreshMic();
    expect(call.getState().micLive).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);

    // Repeating refresh while state is unchanged should not emit again.
    call.runRefreshMic();
    expect(listener).toHaveBeenCalledTimes(1);

    // Losing one track while another remains live keeps micLive true.
    track1.lose();
    expect(call.getState().micLive).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);

    // Losing the last live track flips micLive to false.
    track2.lose();
    expect(call.getState().micLive).toBe(false);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('closePeer detaches handlers, closes peer, and swallows close errors', () => {
    const call = new TestCall({ micLive: true, label: 'live' }, makeDeps());
    // No-op when peer is null.
    expect(() => call.runClosePeer()).not.toThrow();

    const peer = new FakePeer();
    peer.ontrack = vi.fn();
    peer.onconnectionstatechange = vi.fn();
    peer.close.mockImplementationOnce(() => { throw new Error('already closed'); });
    call.setPeer(peer as unknown as RTCPeerConnection);

    expect(() => call.runClosePeer()).not.toThrow();
    expect(peer.ontrack).toBeNull();
    expect(peer.onconnectionstatechange).toBeNull();
    expect(peer.close).toHaveBeenCalledTimes(1);
    expect(call.getPeer()).toBeNull();
  });

  it('releaseMedia unsubscribes track ended listeners, stops tracks, closes peer, and stops remote playback', () => {
    const deps = makeDeps();
    const call = new TestCall({ micLive: true, label: 'live' }, deps);
    const track = new FakeTrack();
    const stream = new FakeStream([track]);
    const peer = new FakePeer();
    const listener = vi.fn();
    call.subscribe(listener);
    call.setStream(stream as unknown as MediaStream);
    call.setPeer(peer as unknown as RTCPeerConnection);

    call.runReleaseMedia();

    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(track.readyState).toBe('ended');
    expect(call.getStream()).toBeNull();
    expect(peer.close).toHaveBeenCalledTimes(1);
    expect(call.getPeer()).toBeNull();
    expect(deps.playRemote).toHaveBeenCalledWith(null);

    // Listener was removed before stop, so firing ended later does not trigger refreshMic.
    track.dispatchEvent(new Event('ended'));
    expect(listener).not.toHaveBeenCalled();

    // Calling releaseMedia again with null stream/peer is safe and still clears playback.
    call.runReleaseMedia();
    expect(deps.playRemote).toHaveBeenCalledTimes(2);
  });

  it('stopDrain stops and clears the active playback drain watcher safely', () => {
    const call = new TestCall({ micLive: false, label: 'ending' }, makeDeps());
    expect(() => call.runStopDrain()).not.toThrow();

    const watch: PlaybackDrainWatch = { stop: vi.fn(), noteOutputActivity: vi.fn() };
    call.setDrain(watch);
    call.runStopDrain();
    expect(watch.stop).toHaveBeenCalledTimes(1);
    expect(call.getDrain()).toBeNull();
  });
});
