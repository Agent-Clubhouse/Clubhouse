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
