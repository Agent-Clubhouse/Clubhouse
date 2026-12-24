/** Actual original main-frame/window capture and IPC plumbing; picker/native Save are inert. */
import { EventEmitter } from 'node:events';
import { beforeEach, expect, it, vi } from 'vitest';
import { IPC } from '../../shared/ipc-channels';
import { HOST_SENDER_REFUSED_ERROR } from './host-sender';
import { TEST_HOST_ENTRY_URL } from './__test-utils__/mock-host-event';
const m = vi.hoisted(() => ({ handles: new Map<string, (...args: any[]) => any>(), window: undefined as any, focus: undefined as any,
  picker: vi.fn(), capture: vi.fn(), retire: vi.fn(), withSource: vi.fn(), native: vi.fn(), liveSource: true }));
vi.mock('electron', () => ({ ipcMain: { handle: (key: string, fn: (...args: any[]) => any) => m.handles.set(key, fn) },
  BrowserWindow: { fromWebContents: () => m.window, getFocusedWindow: () => m.focus }, dialog: { showSaveDialog: m.picker } }));
vi.mock('../services/agent-config', () => ({ captureSavePatchPreview: m.capture, withSavePatchPreview: m.withSource }));
let service: typeof import('./legacy-patch-preview-handlers'), event: any;
beforeEach(async () => {
  vi.resetModules(); m.handles.clear(); vi.clearAllMocks(); m.liveSource = true;
  const sender = Object.assign(new EventEmitter(), { mainFrame: { url: TEST_HOST_ENTRY_URL }, isDestroyed: () => false, getType: () => 'window' }); event = { sender, senderFrame: sender.mainFrame };
  m.window = { isDestroyed: () => false }; m.focus = m.window;
  m.capture.mockImplementation(async (_project, _agent, current) => ({ check: () => { current(); if (!m.liveSource) throw new Error('source_changed'); }, retire: m.retire,
    ignored: { summary: { files: 1, folders: 1, namedFiles: ['.env'], moreNamedFiles: 0, folderNames: ['deps/'], moreFolders: 0, otherFiles: 0 } } }));
  m.withSource.mockImplementation(async (_source, current, operation, admit) => { current(); admit(); return operation(); });
  m.picker.mockResolvedValue({ canceled: false, filePath: '/chosen/plain.patch' }); m.native.mockResolvedValue({ ok: true });
  const { setHostEntryUrl } = await import('./host-sender');
  setHostEntryUrl(TEST_HOST_ENTRY_URL);
  service = await import('./legacy-patch-preview-handlers'); service.registerLegacyPatchPreviewHandlers();
});
const preview = () => m.handles.get(IPC.AGENT.PREVIEW_DELETE_PATCH_EXPORT)!(event, '/registered/project', 'original-agent');
it('accepts the original main frame, returns only a detached opaque reference and summary, and uses its original dialog window', async () => {
  const result = await preview(); expect(Object.keys(result).sort()).toEqual(['ignored', 'reference']); expect(m.picker).not.toHaveBeenCalled(); expect(m.native).not.toHaveBeenCalled();
  await service.saveLegacyPatchFromPreview(event, '/registered/project', 'original-agent', result.reference, m.native);
  expect(m.picker).toHaveBeenCalledWith(m.window, expect.objectContaining({ title: 'Save patch file', defaultPath: expect.stringMatching(/^agent-original-agent-\d{4}-\d\d-\d\d-\d\d-\d\d-\d\d\.patch$/) })); expect(m.native).toHaveBeenCalledWith('/chosen/plain.patch'); expect(m.withSource).toHaveBeenCalledOnce();
  expect(m.retire).toHaveBeenCalledOnce();
});
it('rejects a child frame before source reads, dialog or Save', async () => {
  event.senderFrame = {}; await expect(async () => preview()).rejects.toThrow(HOST_SENDER_REFUSED_ERROR); expect(m.capture).not.toHaveBeenCalled(); expect(m.picker).not.toHaveBeenCalled(); expect(m.native).not.toHaveBeenCalled();
});
it.each(['navigation', 'window-replacement', 'source-change'])('refuses %s while the dialog is pending with zero native Save/effects', async mode => {
  const result = await preview(); let resolve!: (value: unknown) => void; m.picker.mockReturnValue(new Promise(r => { resolve = r; }));
  const pending = service.saveLegacyPatchFromPreview(event, '/registered/project', 'original-agent', result.reference, m.native);
  if (mode === 'navigation') event.sender.emit('did-start-navigation', {}, '', false, true);
  if (mode === 'window-replacement') m.window = { isDestroyed: () => false };
  if (mode === 'source-change') m.liveSource = false;
  resolve({ canceled: false, filePath: '/chosen/plain.patch' }); await expect(pending).rejects.toThrow(); expect(m.native).not.toHaveBeenCalled();
});
it('cancellation keeps originals and a fresh preview is required for a separate Save', async () => {
  const first = await preview(); m.picker.mockResolvedValueOnce({ canceled: true });
  expect(await service.saveLegacyPatchFromPreview(event, '/registered/project', 'original-agent', first.reference, m.native)).toBeUndefined(); expect(m.native).not.toHaveBeenCalled();
  await expect(service.saveLegacyPatchFromPreview(event, '/registered/project', 'original-agent', first.reference, m.native)).rejects.toThrow();
  const next = await preview(); expect(next.reference).not.toBe(first.reference); await service.saveLegacyPatchFromPreview(event, '/registered/project', 'original-agent', next.reference, m.native); expect(m.native).toHaveBeenCalledOnce();
});
