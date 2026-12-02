/** Actual held-controller and window/Save binding; host transport and native picker/write are inert. */
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';
import { BrowserWindow, dialog, type IpcMainInvokeEvent } from 'electron';
import * as fs from 'node:fs/promises';
import { prepareDeletePatchWindowController } from './delete-patch-window-controller';
import { deletePatchPreviewFixture, deletePatchOutcomeFixture } from '../../shared/__test-utils__/delete-patch-fixture';
const f = vi.hoisted(() => ({ capture: vi.fn(), window: { isDestroyed: vi.fn(() => false) } }));
vi.mock('electron', () => ({ BrowserWindow: { fromWebContents: vi.fn(), getFocusedWindow: vi.fn() }, dialog: { showSaveDialog: vi.fn() } }));
vi.mock('../services/annex-client', () => ({ captureDeletePatchControllerClient: f.capture }));
vi.mock('../services/delete-patch-artifact-host', () => ({ deletePatchArtifactRoot: () => '/private/retention' }));
vi.mock('node:fs/promises', () => ({ realpath: vi.fn(async p => p), writeFile: vi.fn(async () => {}) }));
function event() { const sender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: vi.fn(() => false) }); return { sender, senderFrame: sender.mainFrame } as unknown as IpcMainInvokeEvent; }
function deferred<T>() { let resolve!: (v: T) => void; return { promise: new Promise<T>(done => { resolve = done; }), resolve: (v: T) => resolve(v) }; }
function host() {
  const preview = deletePatchPreviewFixture(), bytes = Buffer.from('ab'); preview.outputs[0].plain = { ...preview.outputs[0].plain, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  const outcome = deletePatchOutcomeFixture(preview), pairing = {}, state = { pairing, generation: 0 };
  const submit = vi.fn(async () => structuredClone(outcome)), status = vi.fn(async () => structuredClone(outcome)), prepare = vi.fn(async () => structuredClone(preview));
  const readArtifact = vi.fn(async (ref, offset: number, length: number) => ({ artifact: ref, offset, data: bytes.subarray(offset, offset + length).toString('base64'), eof: offset + length === bytes.length }));
  f.capture.mockImplementation((host: string, human: () => void) => {
    expect(host).toBe('selected-host'); human(); const generation = state.generation, capturedPairing = state.pairing;
    return { host, pairing: capturedPairing, client: { prepare, submit, status, readArtifact, projectReview: (value: typeof preview) => structuredClone(value), assertReviewCurrent: (value: typeof preview) => { if (!value.remainingMs) throw new Error('review expired'); }, assertCurrent() { human(); if (state.generation !== generation || state.pairing !== capturedPairing) throw new Error('retired'); } } };
  });
  return { preview, bytes, outcome, state, prepare, submit, status, readArtifact };
}
beforeEach(() => {
  vi.clearAllMocks(); f.window.isDestroyed.mockReturnValue(false); vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(f.window as never); vi.mocked(BrowserWindow.getFocusedWindow).mockReturnValue(f.window as never);
  vi.mocked(dialog.showSaveDialog).mockResolvedValue({ canceled: false, filePath: '/chosen/recovery.patch' }); vi.mocked(fs.realpath).mockImplementation(async p => p as string); vi.mocked(fs.writeFile).mockResolvedValue();
});
it('holds the actual host preview, submits once and only resolves refs observed in the original receipt', async () => {
  const h = host(), e = event(), controller = await prepareDeletePatchWindowController(e, 'selected-host', h.preview.selection, h.preview.commandId);
  controller.preview.selection.agentId = 'renderer-replacement'; expect((await controller.submit()).state).toBe('completed');
  expect(h.submit).toHaveBeenCalledExactlyOnceWith(h.preview); await expect(controller.submit()).rejects.toThrow('status_only');
  const output = h.outcome.artifacts[1]; expect((await controller.read(output, 0, 2)).data).toBe(h.bytes.toString('base64'));
  await expect(controller.read({ ...output, artifact: { ...output.artifact, id: h.outcome.artifacts[0].artifact.id } }, 0, 1)).rejects.toThrow('original_ref_changed');
  expect(h.readArtifact).toHaveBeenCalledOnce(); controller.dispose(); expect(e.sender.eventNames()).toEqual([]);
});
it.each(['transport', 'pairing'] as const)('never resubmits after original %s retirement; uses only a separate fresh status GET', async kind => {
  const h = host(), e = event(), controller = await prepareDeletePatchWindowController(e, 'selected-host', h.preview.selection, h.preview.commandId);
  if (kind === 'transport') h.state.generation++; else h.state.pairing = {};
  await expect(controller.submit()).rejects.toThrow('retired'); expect(h.submit).not.toHaveBeenCalled();
  const result = await controller.status(); expect(h.status).toHaveBeenCalledExactlyOnceWith(h.preview);
  expect(result.state).toBe(kind === 'pairing' ? 'unknown' : 'completed'); expect(h.submit).not.toHaveBeenCalled();
  if (kind === 'pairing') { expect(result.artifacts).toEqual([]); await expect(controller.save(h.outcome.artifacts[1])).rejects.toThrow(); }
  controller.dispose();
});
it('keeps lost submission status-only and lets a fresh same-owner transport recover without any second mutation', async () => {
  const h = host(), e = event(); h.submit.mockRejectedValueOnce(new Error('lost'));
  const controller = await prepareDeletePatchWindowController(e, 'selected-host', h.preview.selection, h.preview.commandId);
  await expect(controller.submit()).rejects.toThrow('lost'); h.state.generation++;
  expect((await controller.status()).state).toBe('completed'); await expect(controller.submit()).rejects.toThrow('status_only'); expect(h.submit).toHaveBeenCalledOnce();
  expect(await controller.save(h.outcome.artifacts[1])).toEqual({ state: 'saved' }); expect(fs.writeFile).toHaveBeenCalledExactlyOnceWith('/chosen/recovery.patch', expect.any(Buffer)); controller.dispose();
});
it.each(['navigation', 'pairing', 'expiry', 'path-lookup', 'destination'] as const)('refuses %s before a native write and retains the host refs', async kind => {
  const h = host(), e = event(), controller = await prepareDeletePatchWindowController(e, 'selected-host', h.preview.selection, h.preview.commandId); await controller.submit();
  const picked = deferred<{ canceled: boolean; filePath: string }>(); vi.mocked(dialog.showSaveDialog).mockReturnValueOnce(picked.promise);
  const pending = controller.save(h.outcome.artifacts[1]); await vi.waitFor(() => expect(dialog.showSaveDialog).toHaveBeenCalledOnce());
  if (kind === 'navigation') e.sender.emit('did-start-navigation', {}, 'app:new', false, true);
  if (kind === 'pairing') h.state.pairing = {};
  if (kind === 'expiry') h.readArtifact.mockRejectedValueOnce(new Error('expired'));
  if (kind === 'path-lookup') vi.mocked(fs.realpath).mockImplementationOnce(async p => { h.state.generation++; return p as string; });
  if (kind === 'destination') vi.mocked(fs.realpath).mockResolvedValueOnce('/private/retention/file');
  picked.resolve({ canceled: false, filePath: '/chosen/recovery.patch' }); expect((await pending).state).toBe('failed'); expect(fs.writeFile).not.toHaveBeenCalled(); expect(h.submit).toHaveBeenCalledOnce(); controller.dispose();
});
it('cancels without materializing bytes; a failed dispatched write is unknown with no implicit replay', async () => {
  const h = host(), e = event(), controller = await prepareDeletePatchWindowController(e, 'selected-host', h.preview.selection, h.preview.commandId); await controller.submit();
  vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: true, filePath: '' }); expect(await controller.save(h.outcome.artifacts[1])).toEqual({ state: 'cancelled' }); expect(h.readArtifact).toHaveBeenCalledOnce(); expect(fs.writeFile).not.toHaveBeenCalled();
  vi.mocked(fs.writeFile).mockRejectedValueOnce(new Error('/private/native')); expect((await controller.save(h.outcome.artifacts[1])).state).toBe('unknown'); expect(fs.writeFile).toHaveBeenCalledOnce(); expect(h.submit).toHaveBeenCalledOnce(); controller.dispose();
});
it('releases original listeners if host preparation retires the window or fails', async () => {
  const h = host(), e = event(); h.prepare.mockImplementationOnce(async () => { e.sender.emit('render-process-gone'); return h.preview; });
  await expect(prepareDeletePatchWindowController(e, 'selected-host', h.preview.selection, h.preview.commandId)).rejects.toThrow('controller_unavailable'); expect(e.sender.eventNames()).toEqual([]); expect(h.submit).not.toHaveBeenCalled();
});
it('does not let a late read or status response update a retired window', async () => {
  const h = host(), e = event(), controller = await prepareDeletePatchWindowController(e, 'selected-host', h.preview.selection, h.preview.commandId); await controller.submit();
  const result = deferred<typeof h.outcome>(); h.status.mockReturnValueOnce(result.promise); const pending = controller.status(); controller.dispose(); result.resolve(h.outcome); await expect(pending).rejects.toThrow('retired'); expect(e.sender.eventNames()).toEqual([]);
});
it('withholds a read returned after original pairing retirement and reports an already dispatched Save as unknown', async () => {
  const h = host(), e = event(), controller = await prepareDeletePatchWindowController(e, 'selected-host', h.preview.selection, h.preview.commandId); await controller.submit();
  h.readArtifact.mockImplementationOnce(async (ref, offset, length) => { h.state.pairing = {}; return { artifact: ref, offset, data: h.bytes.subarray(offset, offset + length).toString('base64'), eof: true }; });
  await expect(controller.read(h.outcome.artifacts[1], 0, 2)).rejects.toThrow('retired'); expect(fs.writeFile).not.toHaveBeenCalled(); controller.dispose();
  const h2 = host(), e2 = event(), second = await prepareDeletePatchWindowController(e2, 'selected-host', h2.preview.selection, h2.preview.commandId); await second.submit();
  vi.mocked(fs.writeFile).mockImplementationOnce(async () => { e2.sender.emit('render-process-gone'); });
  expect(await second.save(h2.outcome.artifacts[1])).toEqual({ state: 'unknown', reason: 'delete_patch_save_outcome_unknown' }); expect(fs.writeFile).toHaveBeenCalledOnce(); expect(h2.submit).toHaveBeenCalledOnce(); second.dispose();
});
