import { BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { registerAnnexStatusHandlers } from './annex-status-handlers';
import { HOST_SENDER_REFUSED_ERROR } from './validation';
import { installTestHostEntryUrl, TEST_HOST_ENTRY_URL } from './__test-utils__/mock-host-event';
import { getAnnexStatus } from '../services/annex-status';
import { requestAnnexPeerStatus } from '../services/annex-client';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() }, BrowserWindow: { fromWebContents: vi.fn(() => ({})) } }));
vi.mock('../services/annex-status', () => ({ getAnnexStatus: vi.fn(() => ({ public: 'local' })) }));
vi.mock('../services/annex-client', () => ({ requestAnnexPeerStatus: vi.fn(async () => ({ public: 'peer' })) }));
function event() {
  const frame = { url: TEST_HOST_ENTRY_URL };
  return { senderFrame: frame, sender: { mainFrame: frame, isDestroyed: vi.fn(() => false), getType: () => 'window' } } as unknown as IpcMainInvokeEvent;
}
function handler(channel: string) {
  const entry = vi.mocked(ipcMain.handle).mock.calls.find(([name]) => name === channel);
  if (!entry) throw new Error('missing status handler');
  return entry[1];
}
beforeEach(() => {
  vi.clearAllMocks();
  installTestHostEntryUrl();
  vi.mocked(BrowserWindow.fromWebContents).mockReturnValue({ isDestroyed: () => false } as never);
  vi.mocked(getAnnexStatus).mockReturnValue({ public: 'local' } as never);
  vi.mocked(requestAnnexPeerStatus).mockResolvedValue({ public: 'peer' });
  registerAnnexStatusHandlers();
});

it('registers only two read channels and preserves the local M1 projection/debug preference', () => {
  expect(vi.mocked(ipcMain.handle).mock.calls.map(([name]) => name)).toEqual([IPC.ANNEX.READ_DIAGNOSTIC_STATUS, IPC.ANNEX.READ_PEER_DIAGNOSTIC_STATUS]);
  const read = handler(IPC.ANNEX.READ_DIAGNOSTIC_STATUS);
  expect(read(event())).toEqual({ public: 'local' });
  expect(getAnnexStatus).toHaveBeenLastCalledWith({ debug: false });
  read(event(), true);
  expect(getAnnexStatus).toHaveBeenLastCalledWith({ debug: true });
  expect(requestAnnexPeerStatus).not.toHaveBeenCalled();
});
it('uses only the selected peer reader, without local fallback or remote debug escalation', async () => {
  const read = handler(IPC.ANNEX.READ_PEER_DIAGNOSTIC_STATUS);
  expect(await read(event(), 'original-peer')).toEqual({ public: 'peer' });
  expect(requestAnnexPeerStatus).toHaveBeenLastCalledWith('original-peer', false);
  await read(event(), 'original-peer', true);
  expect(requestAnnexPeerStatus).toHaveBeenLastCalledWith('original-peer', true);
  vi.mocked(requestAnnexPeerStatus).mockRejectedValueOnce(new Error('annex_peer_status_refused'));
  await expect(read(event(), 'original-peer', false)).rejects.toThrow('annex_peer_status_refused');
  expect(requestAnnexPeerStatus).toHaveBeenCalledTimes(3);
  expect(getAnnexStatus).not.toHaveBeenCalled();
});
it.each(['subframe', 'unowned', 'destroyed'] as const)('refuses %s entry before either reader', async mode => {
  const ev = event();
  if (mode === 'subframe') Object.assign(ev, { senderFrame: {} });
  if (mode === 'unowned') vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(null);
  if (mode === 'destroyed') vi.mocked(ev.sender.isDestroyed).mockReturnValue(true);
  expect(() => handler(IPC.ANNEX.READ_DIAGNOSTIC_STATUS)(ev)).toThrow(HOST_SENDER_REFUSED_ERROR);
  await expect(async () => handler(IPC.ANNEX.READ_PEER_DIAGNOSTIC_STATUS)(ev, 'peer')).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
  expect(getAnnexStatus).not.toHaveBeenCalled(); expect(requestAnnexPeerStatus).not.toHaveBeenCalled();
});
it.each(['frame', 'destroyed', 'unowned'] as const)('withholds a late peer report after original %s retirement', async mode => {
  let finish!: (value: unknown) => void;
  vi.mocked(requestAnnexPeerStatus).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const ev = event(), pending = handler(IPC.ANNEX.READ_PEER_DIAGNOSTIC_STATUS)(ev, 'peer', true);
  if (mode === 'frame') Object.assign(ev.sender, { mainFrame: {} });
  if (mode === 'destroyed') vi.mocked(ev.sender.isDestroyed).mockReturnValue(true);
  if (mode === 'unowned') vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(null);
  finish({ private: 'retired' });
  await expect(pending).rejects.toThrow('annex_status_human_window_required');
  expect(requestAnnexPeerStatus).toHaveBeenCalledExactlyOnceWith('peer', true);
});
it.each([null, 1, 'true', {}, []])('rejects nonboolean debug %j without reading', async debug => {
  expect(() => handler(IPC.ANNEX.READ_DIAGNOSTIC_STATUS)(event(), debug)).toThrow('invalid_annex_status_debug');
  await expect(handler(IPC.ANNEX.READ_PEER_DIAGNOSTIC_STATUS)(event(), 'peer', debug)).rejects.toThrow('invalid_annex_status_debug');
  expect(getAnnexStatus).not.toHaveBeenCalled(); expect(requestAnnexPeerStatus).not.toHaveBeenCalled();
});
it.each([null, '', 1, {}, 'x'.repeat(257)])('rejects invalid peer input without transport', async peer => {
  await expect(handler(IPC.ANNEX.READ_PEER_DIAGNOSTIC_STATUS)(event(), peer)).rejects.toThrow('invalid_annex_status_peer');
  expect(requestAnnexPeerStatus).not.toHaveBeenCalled();
});
