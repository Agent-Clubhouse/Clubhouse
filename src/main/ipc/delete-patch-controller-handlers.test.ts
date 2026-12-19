/** Actual IPC→registry→held-client→native Save composition. Host transport/picker/write effects are inert. */
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent } from 'electron';
import * as fs from 'node:fs/promises';
import { IPC } from '../../shared/ipc-channels';
import { DELETE_PATCH_CAPABILITY, DELETE_PATCH_OUTCOME_PATH, DELETE_PATCH_REVIEW_PATH } from '../../shared/delete-patch-wire';
import { DeletePatchUpdateSelectedHostError, RemoteDeletePatchClient } from '../services/remote-delete-patch-client';
import { deletePatchExecutorEnabled } from '../services/delete-patch-receipt';
import { peerAgreedFeature } from '../services/annex-control';
import { registerDeletePatchControllerHandlers } from './delete-patch-controller-handlers';
import { HOST_SENDER_REFUSED_ERROR } from './validation';
import { installTestHostEntryUrl, TEST_HOST_ENTRY_URL } from './__test-utils__/mock-host-event';
import { DeletePatchControllerRegistry } from './delete-patch-controller-registry';
import { deletePatchPreviewFixture, deletePatchOutcomeFixture } from '../../shared/__test-utils__/delete-patch-fixture';
const f = vi.hoisted(() => ({ capture: vi.fn(), window: { isDestroyed: vi.fn(() => false) } }));
vi.mock('electron', () => ({ BrowserWindow: { fromWebContents: vi.fn(), getFocusedWindow: vi.fn() }, dialog: { showSaveDialog: vi.fn() }, ipcMain: { handle: vi.fn() } }));
vi.mock('../services/delete-patch-receipt', () => ({ deletePatchExecutorEnabled: vi.fn(() => true) }));
vi.mock('../services/annex-control', () => ({ peerAgreedFeature: vi.fn(() => true) }));
vi.mock('../services/annex-client', () => ({ captureDeletePatchControllerClient: f.capture }));
vi.mock('../services/delete-patch-artifact-host', () => ({ deletePatchArtifactRoot: () => '/private/retention' }));
vi.mock('node:fs/promises', () => ({ realpath: vi.fn(async p => p), writeFile: vi.fn(async () => {}) }));
const events: IpcMainInvokeEvent[] = [];
function event() { const sender = Object.assign(new EventEmitter(), { mainFrame: { url: TEST_HOST_ENTRY_URL }, isDestroyed: vi.fn(() => false), getType: () => 'window' }), event = { sender, senderFrame: sender.mainFrame } as unknown as IpcMainInvokeEvent; events.push(event); return event; }
function handle(channel: string) { return vi.mocked(ipcMain.handle).mock.calls.find(([name]) => name === channel)![1]; }
const reply = (body: unknown, status = 200) => ({ status, body: Buffer.from(JSON.stringify(body)) });
function host(reviewWallSkew = 0) {
  let pairing: object = {}, generation = 1, reviewMono = 0; const reviews = new Map<string, ReturnType<typeof deletePatchPreviewFixture>>(), bytes = { plain: Buffer.from('ab'), exact: Buffer.from('abc') };
  const request = vi.fn(async (method: string, path: string, raw?: unknown) => {
    if (path === '/api/v1/mobile/capabilities') return reply({ epoch: 'host-epoch', controlAvailable: true, commands: ['agent.deleteWithPatch'], deleteSavePatch: DELETE_PATCH_CAPABILITY });
    if (path === DELETE_PATCH_REVIEW_PATH) {
      const input = raw as { commandId: string; selection: ReturnType<typeof deletePatchPreviewFixture>['selection'] }, preview = deletePatchPreviewFixture(input.commandId, Date.now() + reviewWallSkew + 300_000);
      preview.selection = input.selection; Object.assign(preview.deleteReview.items[0], { helpers: input.selection.helpers, force: input.selection.force });
      for (const field of ['plain', 'exact'] as const) preview.outputs[0][field].sha256 = createHash('sha256').update(bytes[field]).digest('hex');
      reviews.set(preview.commandId, preview); return reply(preview);
    }
    if (path.startsWith(DELETE_PATCH_OUTCOME_PATH)) return reply(deletePatchOutcomeFixture(reviews.get(decodeURIComponent(path.split('/').at(-1)!))!));
    if (path.startsWith('/api/v1/delete-patch-artifacts/')) {
      const url = new URL(path, 'https://inert'), id = url.pathname.split('/').at(-1), outcome = deletePatchOutcomeFixture([...reviews.values()].at(-1)!);
      const output = outcome.artifacts.find(item => item.artifact.id === id)!, offset = Number(url.searchParams.get('offset')), length = Number(url.searchParams.get('length'));
      const data = bytes[output.format === 'plain-patch' ? 'plain' : 'exact'].subarray(offset, offset + length);
      return reply({ version: 1, state: 'available', artifact: output.artifact, data: data.toString('base64'), offset, eof: offset + data.length === output.artifact.bytes });
    }
    const input = raw as { commandId: string }; expect(method).toBe('POST'); return reply({ version: 1, epoch: 'host-epoch', commandId: input.commandId, status: 'completed', result: deletePatchOutcomeFixture(reviews.get(input.commandId)!) });
  });
  f.capture.mockImplementation((host, human) => {
    expect(host).toBe('selected-host'); human(); const original = pairing, epoch = generation;
    return { host, pairing: original, client: new RemoteDeletePatchClient({ request, monotonicNow: () => reviewMono, current: () => { try { human(); return original === pairing && epoch === generation; } catch { return false; } } }) };
  });
  return { reviews, bytes, request, advanceReview: (ms: number) => { reviewMono += ms; }, replace: () => { pairing = {}; }, reconnect: () => { generation++; } };
}
beforeEach(() => {
  vi.clearAllMocks(); installTestHostEntryUrl(); vi.mocked(deletePatchExecutorEnabled).mockReturnValue(true); vi.mocked(peerAgreedFeature).mockReturnValue(true); f.window.isDestroyed.mockReturnValue(false); vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(f.window as never); vi.mocked(BrowserWindow.getFocusedWindow).mockReturnValue(f.window as never);
  vi.mocked(fs.realpath).mockImplementation(async p => p as string); vi.mocked(fs.writeFile).mockResolvedValue(); vi.mocked(dialog.showSaveDialog).mockResolvedValue({ canceled: false, filePath: '/person/selected.patch' }); registerDeletePatchControllerHandlers();
});
afterEach(() => { for (const e of events.splice(0)) e.sender.emit('destroyed'); });
const channels = IPC.ANNEX_CLIENT;
async function prepared(h: ReturnType<typeof host>, e: IpcMainInvokeEvent) { const preview = await handle(channels.DELETE_PATCH_PREPARE)(e, 'selected-host', deletePatchPreviewFixture().selection, 'intent-1'); return { preview, submit: () => handle(channels.DELETE_PATCH_SUBMIT)(e, 'selected-host', preview.commandId), h }; }
it('registers the six narrow main-frame entries and keeps negotiation read-only', async () => {
  const h = host(), e = event(); expect(vi.mocked(ipcMain.handle).mock.calls.map(([name]) => name)).toEqual([channels.DELETE_PATCH_SUPPORT, channels.DELETE_PATCH_PREPARE, channels.DELETE_PATCH_SUBMIT, channels.DELETE_PATCH_STATUS, channels.DELETE_PATCH_READ, channels.DELETE_PATCH_SAVE]);
  expect(await handle(channels.DELETE_PATCH_SUPPORT)(e, 'selected-host')).toEqual({ supported: true }); expect(h.request.mock.calls.map(([method, path]) => [method, path])).toEqual([['GET', '/api/v1/mobile/capabilities']]); expect(e.sender.eventNames()).toEqual([]);
});
it.each(['subframe', 'unowned', 'destroyed'] as const)('refuses %s before any host request or native UI', async kind => {
  const h = host(), e = event(); if (kind === 'subframe') Object.assign(e, { senderFrame: {} }); if (kind === 'unowned') vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(null); if (kind === 'destroyed') vi.mocked(e.sender.isDestroyed).mockReturnValue(true);
  await expect(async () => handle(channels.DELETE_PATCH_SUPPORT)(e, 'selected-host')).rejects.toThrow(HOST_SENDER_REFUSED_ERROR); await expect(async () => handle(channels.DELETE_PATCH_PREPARE)(e, 'selected-host', deletePatchPreviewFixture().selection, 'intent-1')).rejects.toThrow(HOST_SENDER_REFUSED_ERROR); expect(h.request).not.toHaveBeenCalled(); expect(dialog.showSaveDialog).not.toHaveBeenCalled();
});
it('uses the held digest exactly once; a different window cannot redeem the intent or its artifacts', async () => {
  const h = host(), e = event(), p = await prepared(h, e), outcome = await p.submit(); await expect(p.submit()).rejects.toThrow('controller_unavailable');
  expect(h.request.mock.calls.filter(([method, path]) => method === 'POST' && path.includes('/commands'))).toHaveLength(1); const artifact = outcome.artifacts[1].artifact;
  expect((await handle(channels.DELETE_PATCH_SAVE)(event(), 'selected-host', p.preview.commandId, artifact)).state).toBe('failed'); expect(dialog.showSaveDialog).not.toHaveBeenCalled();
  let written: Buffer | undefined; vi.mocked(fs.writeFile).mockImplementationOnce(async (_path, bytes) => { written = Buffer.from(bytes as Uint8Array); });
  expect(await handle(channels.DELETE_PATCH_SAVE)(e, 'selected-host', p.preview.commandId, artifact)).toEqual({ state: 'saved' }); expect(written).toEqual(h.bytes.plain);
  expect(dialog.showSaveDialog).toHaveBeenCalledExactlyOnceWith(f.window, expect.objectContaining({ defaultPath: `${artifact.id}.patch` })); expect(fs.writeFile).toHaveBeenCalledExactlyOnceWith('/person/selected.patch', expect.any(Buffer));
});
it('reconciles the original ID with GET only after a lost submission and reconnect, then saves its exact original ref', async () => {
  const h = host(), e = event(), p = await prepared(h, e), transport = h.request.getMockImplementation()!;
  h.request.mockImplementationOnce((...args) => transport(...args)).mockRejectedValueOnce(new Error('lost after send'));
  expect((await p.submit()).state).toBe('unknown'); h.reconnect(); const outcome = await handle(channels.DELETE_PATCH_STATUS)(e, 'selected-host', p.preview.commandId); expect(outcome.state).toBe('completed');
  expect(h.request.mock.calls.at(-1)!.slice(0, 2)).toEqual(['GET', `${DELETE_PATCH_OUTCOME_PATH}/host-epoch/intent-1`]); await expect(p.submit()).rejects.toThrow();
  vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: true, filePath: '' }); expect(await handle(channels.DELETE_PATCH_SAVE)(e, 'selected-host', p.preview.commandId, outcome.artifacts[1].artifact)).toEqual({ state: 'cancelled' }); expect(fs.writeFile).not.toHaveBeenCalled();
  expect(h.request.mock.calls.filter(([method, path]) => method === 'POST' && path.includes('/commands'))).toHaveLength(1);
});
it('withholds all old references after equal-scalar pairing retirement, without auto-submission or native Save', async () => {
  const h = host(), e = event(), p = await prepared(h, e), outcome = await p.submit(); h.replace();
  expect(await handle(channels.DELETE_PATCH_STATUS)(e, 'selected-host', p.preview.commandId)).toEqual({ state: 'unknown', artifacts: [], reason: 'delete_patch_original_pairing_retired' });
  expect((await handle(channels.DELETE_PATCH_SAVE)(e, 'selected-host', p.preview.commandId, outcome.artifacts[1].artifact)).state).toBe('failed'); expect(dialog.showSaveDialog).not.toHaveBeenCalled(); expect(fs.writeFile).not.toHaveBeenCalled();
});
it('status of an absent lease is explicitly unknown without re-prepare or any network mutation', async () => {
  const h = host(), e = event(); expect((await handle(channels.DELETE_PATCH_STATUS)(e, 'selected-host', 'missing')).state).toBe('unknown'); expect(h.request).not.toHaveBeenCalled(); expect(e.sender.eventNames()).toEqual([]);
});
it.each(['prepare', 'submit', 'status', 'read'] as const)('rechecks exact original authority at final %s IPC publication after every registry/client await', async kind => {
  const h = host(), e = event(); let p: Awaited<ReturnType<typeof prepared>> | undefined, outcome: ReturnType<typeof deletePatchOutcomeFixture> | undefined;
  if (kind !== 'prepare') p = await prepared(h, e); if (kind === 'status' || kind === 'read') outcome = await p!.submit();
  const check = DeletePatchControllerRegistry.prototype.assertPublication;
  const injected = vi.spyOn(DeletePatchControllerRegistry.prototype, 'assertPublication').mockImplementation(function (event, value) { h.replace(); return check.call(this, event, value); });
  try {
    const pending = kind === 'prepare' ? handle(channels.DELETE_PATCH_PREPARE)(e, 'selected-host', deletePatchPreviewFixture().selection, 'intent-1')
      : kind === 'submit' ? p!.submit() : kind === 'status' ? handle(channels.DELETE_PATCH_STATUS)(e, 'selected-host', 'intent-1')
      : handle(channels.DELETE_PATCH_READ)(e, 'selected-host', 'intent-1', outcome!.artifacts[1].artifact, 0, 2);
    await expect(pending).rejects.toThrow('controller_unavailable');
    expect(dialog.showSaveDialog).not.toHaveBeenCalled(); expect(fs.writeFile).not.toHaveBeenCalled();
    expect(h.request.mock.calls.filter(([method, path]) => method === 'POST' && path.includes('/commands'))).toHaveLength(kind === 'prepare' ? 0 : 1);
  } finally { injected.mockRestore(); }
});

it.each(['release', 'agreement'] as const)('does not request host capabilities while %s is absent on dialog open', async gate => {
  const h = host(), e = event();
  if (gate === 'release') vi.mocked(deletePatchExecutorEnabled).mockReturnValue(false);
  else vi.mocked(peerAgreedFeature).mockReturnValue(false);
  expect(await handle(channels.DELETE_PATCH_SUPPORT)(e, 'selected-host')).toEqual({ supported: false, reason: 'update_selected_host' });
  expect(f.capture).toHaveBeenCalledTimes(gate === 'release' ? 0 : 1); expect(h.request).not.toHaveBeenCalled(); expect(e.sender.eventNames()).toEqual([]);
});

it('maps DeletePatchUpdateSelectedHostError to update_selected_host and plain Error with same message to unavailable', async () => {
  const h = host(), e = event();
  h.request.mockResolvedValueOnce(reply({ epoch: 'host-epoch', controlAvailable: true, commands: [] }));
  expect(await handle(channels.DELETE_PATCH_SUPPORT)(e, 'selected-host')).toEqual({ supported: false, reason: 'update_selected_host' });
  f.capture.mockImplementationOnce((_host, human) => {
    human();
    return { host: 'selected-host', pairing: {}, client: { support: async () => { throw new DeletePatchUpdateSelectedHostError(); }, assertCurrent: () => {} } };
  });
  expect(await handle(channels.DELETE_PATCH_SUPPORT)(e, 'selected-host')).toEqual({ supported: false, reason: 'update_selected_host' });
  f.capture.mockImplementationOnce((_host, human) => {
    human();
    return { host: 'selected-host', pairing: {}, client: { support: async () => { throw new Error('delete_patch_update_selected_host'); }, assertCurrent: () => {} } };
  });
  expect(await handle(channels.DELETE_PATCH_SUPPORT)(e, 'selected-host')).toEqual({ supported: false, reason: 'unavailable' });
});

it.each([-86400000, 86400000])('projects actual held review budget at final IPC publication despite host skew %i, with no renewal/status loss', async skew => {
  const h = host(skew), e = event(), registry = new DeletePatchControllerRegistry();
  try {
    const visible = await registry.prepare(e, 'selected-host', deletePatchPreviewFixture().selection, 'clock-original'); expect(visible!.remainingMs).toBe(300_000);
    const hostExpiry = visible!.expiresAt; h.advanceReview(60_000); registry.assertPublication(e, visible!);
    expect(visible!.remainingMs).toBe(240_000); expect(visible!.expiresAt).toBe(hostExpiry);
    visible!.remainingMs = 300_000; registry.assertPublication(e, visible!); expect(visible!.remainingMs).toBe(240_000);
    h.advanceReview(240_000); expect(() => registry.assertPublication(e, visible!)).toThrow('changed_or_expired');
    expect(h.request.mock.calls.filter(([, path]) => path.includes('/commands'))).toHaveLength(0);
    h.request.mockResolvedValueOnce(reply({ state: 'unknown', artifacts: [], reason: 'delete_patch_review_unknown_or_expired' }));
    expect((await registry.status(e, 'selected-host', 'clock-original')).state).toBe('unknown'); expect(h.request.mock.calls.at(-1)![0]).toBe('GET');
  } finally { registry.dispose(); }
});
