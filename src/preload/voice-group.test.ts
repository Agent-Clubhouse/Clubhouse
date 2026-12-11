/** The group voice preload: only media offers and ids cross to main, rebuilt from their own fields. */
import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ listeners: new Map<string, (event: unknown, payload: unknown) => void>(), invoke: vi.fn() }));

vi.mock('electron', () => ({
  ipcRenderer: {
    invoke: h.invoke,
    on: vi.fn((channel: string, l: (event: unknown, payload: unknown) => void) => { h.listeners.set(channel, l); }),
    removeListener: vi.fn((channel: string) => { h.listeners.delete(channel); }),
  },
}));

import { IPC } from '../shared/ipc-channels';
import { voiceGroup } from './voice-group';

describe('voiceGroup preload', () => {
  it('rebuilds each offer from transport and SDP only', () => {
    const extra = { transport: 'webrtc', offerSdp: 'v=0 a', apiKey: 'sk-nope' } as never;
    void voiceGroup.voiceGroup.start('k1', { host: extra });
    expect(h.invoke).toHaveBeenLastCalledWith(IPC.VOICE_GROUP.START, 'k1', { host: { transport: 'webrtc', offerSdp: 'v=0 a' } });
    void voiceGroup.voiceGroup.rejoin('leg', extra);
    expect(h.invoke).toHaveBeenLastCalledWith(IPC.VOICE_GROUP.REJOIN, 'leg', { transport: 'webrtc', offerSdp: 'v=0 a' });
  });

  it('keeps only a data port id beside the offer, and asks for media prep by host', () => {
    void voiceGroup.voiceGroup.start('k1', { host: { transport: 'webrtc', offerSdp: 'v=0 a', dataPortId: 'vdp_1', extra: 1 } as never });
    expect(h.invoke).toHaveBeenLastCalledWith(IPC.VOICE_GROUP.START, 'k1', { host: { transport: 'webrtc', offerSdp: 'v=0 a', dataPortId: 'vdp_1' } });
    void voiceGroup.voiceGroup.prepareMedia('host');
    expect(h.invoke).toHaveBeenLastCalledWith(IPC.VOICE_GROUP.PREPARE_MEDIA, 'host');
  });

  it('sends ids as strings and mute as a strict boolean', () => {
    void voiceGroup.voiceGroup.prepare(['a', 2 as never]);
    expect(h.invoke).toHaveBeenLastCalledWith(IPC.VOICE_GROUP.PREPARE, ['a', '2']);
    void voiceGroup.voiceGroup.mute('leg', 'yes' as never);
    expect(h.invoke).toHaveBeenLastCalledWith(IPC.VOICE_GROUP.MUTE, 'leg', false);
  });

  it('passes snapshots on until off()', () => {
    const heard = vi.fn();
    const off = voiceGroup.voiceGroup.onSnapshot(heard);
    h.listeners.get(IPC.VOICE_GROUP.SNAPSHOT)?.({}, { callId: 'c' });
    off();
    expect(h.listeners.has(IPC.VOICE_GROUP.SNAPSHOT)).toBe(false);
    expect(heard).toHaveBeenCalledWith({ callId: 'c' });
  });
});
