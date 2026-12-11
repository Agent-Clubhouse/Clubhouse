/** The voice preload's mode notice: only a well-formed active or standby reaches the window, rebuilt from its two fields. */
import { describe, expect, it, vi } from 'vitest';

const listeners = vi.hoisted(() => new Map<string, (event: unknown, payload: unknown) => void>());

vi.mock('electron', () => ({
  ipcRenderer: {
    invoke: vi.fn(),
    on: vi.fn((channel: string, l: (event: unknown, payload: unknown) => void) => { listeners.set(channel, l); }),
    removeListener: vi.fn((channel: string) => { listeners.delete(channel); }),
  },
}));

import { IPC } from '../shared/ipc-channels';
import { voice } from './voice';

describe('voice.onModeChanged', () => {
  it('passes on active and standby for a session, drops anything else, and stops on off()', () => {
    const heard = vi.fn();
    const off = voice.voice.onModeChanged(heard);
    const emit = (payload: unknown) => listeners.get(IPC.VOICE.MODE_CHANGED)?.({}, payload);
    emit({ sessionId: 'live_1', mode: 'standby' });
    emit({ sessionId: 'live_1', mode: 'active' });
    emit({ sessionId: 'live_1', mode: 'approve' });
    emit({ sessionId: 'live_1', mode: 'active', answer: 'allow' });
    emit({ mode: 'active' });
    emit('standby');
    emit(null);
    expect(heard.mock.calls).toEqual([[{ sessionId: 'live_1', mode: 'standby' }], [{ sessionId: 'live_1', mode: 'active' }]]);
    off();
    expect(listeners.has(IPC.VOICE.MODE_CHANGED)).toBe(false);
  });
});

describe('voice.onTranscriptChanged', () => {
  it("passes on a call's words, drops anything malformed, and stops on off()", () => {
    const heard = vi.fn();
    const off = voice.voice.onTranscriptChanged(heard);
    const emit = (payload: unknown) => listeners.get(IPC.VOICE.TRANSCRIPT_CHANGED)?.({}, payload);
    const turn = { seq: 0, speaker: 'person', at: 1, text: 'hi' };
    emit({ sessionId: 'live_1', turns: [turn] });
    emit({ sessionId: 'live_1', turns: [{ ...turn, speaker: 'dispatcher' }] });
    emit({ sessionId: 'live_1', turns: [{ ...turn, text: 1 }] });
    emit({ sessionId: 'live_1', turns: turn });
    emit({ sessionId: 'live_1', turns: [turn], answer: 'allow' });
    emit({ turns: [turn] });
    emit(null);
    expect(heard.mock.calls).toEqual([[{ sessionId: 'live_1', turns: [turn] }]]);
    off();
    expect(listeners.has(IPC.VOICE.TRANSCRIPT_CHANGED)).toBe(false);
  });
});

describe('voice.onSessionEnding', () => {
  it('passes on a sessionId, drops anything malformed, and stops on off()', () => {
    const heard = vi.fn();
    const off = voice.voice.onSessionEnding(heard);
    const emit = (payload: unknown) => listeners.get(IPC.VOICE.SESSION_ENDING)?.({}, payload);
    emit({ sessionId: 'live_1' });
    emit({ sessionId: '' });
    emit({ sessionId: 'live_1', extra: true });
    emit('live_1');
    emit(null);
    expect(heard.mock.calls).toEqual([[{ sessionId: 'live_1' }]]);
    off();
    expect(listeners.has(IPC.VOICE.SESSION_ENDING)).toBe(false);
  });
});
