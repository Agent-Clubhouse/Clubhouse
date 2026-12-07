/** Actual IPC registration/native prompt adapter, with inert Electron and service callbacks. */
import { EventEmitter } from 'events';
import { beforeEach, expect, it, vi } from 'vitest';
const fixture = vi.hoisted(() => ({ identity: 'local-original', window: undefined as any, host: { pick: vi.fn(), offer: vi.fn(), cancel: vi.fn(), list: vi.fn(), save: vi.fn(), decline: vi.fn(), cancelSave: vi.fn(), retire: vi.fn(), preview: vi.fn(), previewPublicationCurrent: vi.fn(() => () => {}) } }));
vi.mock('electron', () => ({ BrowserWindow: { fromWebContents: vi.fn(() => fixture.window) }, ipcMain: { handle: vi.fn() }, dialog: { showOpenDialog: vi.fn(), showMessageBox: vi.fn() } }));
vi.mock('../services/handoff-artifact-host', () => ({ artifactHost: () => fixture.host }));
vi.mock('../services/annex-identity', () => ({ getIdentity: () => ({ fingerprint: fixture.identity }) }));
import { BrowserWindow, dialog, ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { HandoffArtifactError } from '../services/handoff-artifact-errors';
import { registerHandoffArtifactHandlers } from './handoff-artifact-handlers';
import { HOST_SENDER_REFUSED_ERROR } from './validation';
import { installTestHostEntryUrl, TEST_HOST_ENTRY_URL } from './__test-utils__/mock-host-event';
const machine = Array(32).fill('aa').join(':'), id = '11111111-1111-4111-8111-111111111111';
let handlers: Map<string, (...args: any[]) => Promise<any>>, sender: EventEmitter & any, event: any;
beforeEach(() => {
  installTestHostEntryUrl();
  fixture.identity = 'local-original'; sender = Object.assign(new EventEmitter(), { mainFrame: { url: TEST_HOST_ENTRY_URL }, isDestroyed: vi.fn(() => false), getType: () => 'window' });
  fixture.window = { isDestroyed: vi.fn(() => false) }; event = { sender, senderFrame: sender.mainFrame }; handlers = new Map();
  vi.mocked(ipcMain.handle).mockImplementation((channel, callback) => { handlers.set(channel, callback); }); registerHandoffArtifactHandlers();
  fixture.host.previewPublicationCurrent.mockImplementation(() => () => {});
  fixture.host.retire.mockResolvedValue(undefined); fixture.host.list.mockResolvedValue([]); fixture.host.cancel.mockResolvedValue(undefined);
});
const invoke = (channel: string, raw?: unknown, source = event) => handlers.get(channel)!(source, raw);
const pick = (raw: unknown = { action: 'pick' }) => invoke(IPC.PROJECT.PICK_HANDOFF_ARTIFACT, raw);
it('registers only the human channels and opens a single-file native picker for the actual window', async () => {
  expect([...handlers.keys()]).toEqual([IPC.PROJECT.PICK_HANDOFF_ARTIFACT, IPC.PROJECT.LIST_HANDOFF_ARTIFACT_OFFERS, IPC.PROJECT.SAVE_HANDOFF_ARTIFACT, IPC.PROJECT.PREVIEW_HANDOFF_ARTIFACT]);
  vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: ['/native/private/source.zip'] });
  fixture.host.pick.mockImplementationOnce(async (document, choose) => { document.current(); expect(await choose()).toBe('/native/private/source.zip'); return { reference: 'b'.repeat(64), expiresAt: 1000, manifest: { file: { name: 'source.zip' } } }; });
  expect(await pick()).toMatchObject({ ok: true, value: { kind: 'selection', selection: { reference: 'b'.repeat(64) } } });
  expect(dialog.showOpenDialog).toHaveBeenCalledWith(fixture.window, { title: 'Choose one file to offer', properties: ['openFile'] });
  expect(fixture.host.offer).not.toHaveBeenCalled(); expect(fixture.host.save).not.toHaveBeenCalled();
});
it.each(['foreign-frame', 'no-window', 'destroyed-window', 'destroyed-sender'])('refuses %s before dialogs and service access', async mode => {
  if (mode === 'foreign-frame') event.senderFrame = {};
  if (mode === 'no-window') fixture.window = null;
  if (mode === 'destroyed-window') fixture.window.isDestroyed.mockReturnValue(true);
  if (mode === 'destroyed-sender') sender.isDestroyed.mockReturnValue(true);
  await expect(async () => pick()).rejects.toThrow(HOST_SENDER_REFUSED_ERROR); expect(dialog.showOpenDialog).not.toHaveBeenCalled(); expect(fixture.host.pick).not.toHaveBeenCalled();
});
it.each([{ action: 'pick', source: '/renderer/path' }, { action: 'offer', reference: 'b'.repeat(64), machine, agentId: 'inherited' }, { action: 'save', id }, { action: 'cancel', id, reference: 'b'.repeat(64) }])('refuses extra or mixed shape %j without dispatch', async raw => {
  expect(await pick(raw)).toMatchObject({ ok: false, error: { code: 'invalid' } }); expect(fixture.host.pick).not.toHaveBeenCalled(); expect(fixture.host.offer).not.toHaveBeenCalled(); expect(fixture.host.cancel).not.toHaveBeenCalled();
});
it('retires the originating document during native picker I/O and refuses its late path', async () => {
  let release!: (value: unknown) => void;
  vi.mocked(dialog.showOpenDialog).mockImplementationOnce(() => new Promise(resolve => { release = resolve as typeof release; }));
  fixture.host.pick.mockImplementationOnce(async (_document, choose) => { await choose(); throw new Error('unreachable'); });
  const pending = pick(); await vi.waitFor(() => expect(release).toBeTypeOf('function')); sender.emit('did-start-navigation'); release({ canceled: false, filePaths: ['/private/late.zip'] });
  expect(await pending).toMatchObject({ ok: false, error: { code: 'cancelled' } }); expect(fixture.host.retire).toHaveBeenCalledOnce(); expect(fixture.host.offer).not.toHaveBeenCalled();
});
it('keeps one explicit offer on the originating document and reports a late applied answer as unknown', async () => {
  let release!: () => void;
  fixture.host.offer.mockImplementationOnce(async (document, reference, selected) => { expect(reference).toBe('b'.repeat(64)); expect(selected).toBe(machine); document.current(); await new Promise<void>(resolve => { release = resolve; }); return { id, state: 'offered' }; });
  const pending = pick({ action: 'offer', reference: 'b'.repeat(64), machine }); await vi.waitFor(() => expect(release).toBeTypeOf('function')); sender.emit('destroyed'); release();
  expect(await pending).toMatchObject({ ok: false, error: { code: 'outcome_unknown', indeterminate: true } }); expect(fixture.host.offer).toHaveBeenCalledOnce();
});
it.each([0, 1])('uses the original window for the human folder and explicit overwrite answer %s', async response => {
  vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: ['/native/destination'] }); vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response, checkboxChecked: false });
  fixture.host.save.mockImplementationOnce(async (document, selected, prompts) => { document.current(); expect(selected).toBe(id); expect(await prompts.chooseFolder()).toBe('/native/destination'); expect(await prompts.confirmOverwrite('sample.zip')).toBe(response === 1); return { offer: { id, state: 'saved' }, cleanupFailed: false }; });
  expect(await invoke(IPC.PROJECT.SAVE_HANDOFF_ARTIFACT, { action: 'save', id })).toMatchObject({ ok: true, value: { kind: 'saved' } });
  expect(dialog.showOpenDialog).toHaveBeenCalledWith(fixture.window, expect.objectContaining({ properties: ['openDirectory', 'createDirectory'] }));
  expect(dialog.showMessageBox).toHaveBeenCalledWith(fixture.window, expect.objectContaining({ buttons: ['Cancel', 'Replace'], defaultId: 0, cancelId: 0 }));
});
it('refuses a retired folder decision before file publication', async () => {
  vi.mocked(dialog.showOpenDialog).mockImplementationOnce(async () => { fixture.identity = 'replaced-local'; return { canceled: false, filePaths: ['/late/destination'] }; });
  const effect = vi.fn(); fixture.host.save.mockImplementationOnce(async (_document, _id, prompts) => { await prompts.chooseFolder(); effect(); });
  expect(await invoke(IPC.PROJECT.SAVE_HANDOFF_ARTIFACT, { action: 'save', id })).toMatchObject({ ok: false, error: { code: 'cancelled' } }); expect(effect).not.toHaveBeenCalled();
});
it('returns only bounded finding classes and no raw secret, path or stack', async () => {
  fixture.host.pick.mockRejectedValueOnce(new HandoffArtifactError('secret_blocked', [{ rule: 'content.private_key' }]));
  expect(await pick()).toEqual({ ok: false, error: { code: 'secret_blocked', findingClasses: ['content.private_key'], cleanupFailed: false, indeterminate: false } });
  fixture.host.pick.mockRejectedValueOnce(new Error('SECRET_VALUE /private/source/path'));
  expect(JSON.stringify(await pick())).not.toMatch(/SECRET_VALUE|private\/source|stack/);
});
it('keeps refresh read-only and cancellation on the original document with no automatic save or offer', async () => {
  expect(await invoke(IPC.PROJECT.LIST_HANDOFF_ARTIFACT_OFFERS, id)).toEqual({ ok: true, value: [] }); expect(fixture.host.list).toHaveBeenCalledWith(expect.any(Object), id);
  expect(await invoke(IPC.PROJECT.SAVE_HANDOFF_ARTIFACT, { action: 'cancel', id })).toEqual({ ok: true, value: { kind: 'cancellation-requested' } });
  expect(fixture.host.cancelSave).toHaveBeenCalledWith(fixture.host.list.mock.calls[0][0], id); expect(fixture.host.save).not.toHaveBeenCalled(); expect(fixture.host.offer).not.toHaveBeenCalled();
  expect(BrowserWindow.fromWebContents).toHaveBeenCalledWith(sender);
});

it('declines strictly on the original human document without a picker or save', async () => {
  fixture.host.decline.mockImplementationOnce(async (document, selected) => { document.current(); expect(selected).toBe(id); return { offer: { id, state: 'declined' }, cleanupFailed: true }; });
  expect(await invoke(IPC.PROJECT.SAVE_HANDOFF_ARTIFACT, { action: 'decline', id })).toMatchObject({ ok: true, value: { kind: 'declined', cleanupFailed: true } });
  expect(dialog.showOpenDialog).not.toHaveBeenCalled(); expect(fixture.host.save).not.toHaveBeenCalled();
});
it.each([{ action: 'decline', id, path: '/untrusted' }, { action: 'decline' }, { action: 'decline', id: 'bad' }])('refuses malformed decline %j', async raw => {
  expect(await invoke(IPC.PROJECT.SAVE_HANDOFF_ARTIFACT, raw)).toMatchObject({ ok: false, error: { code: 'invalid' } });
  expect(fixture.host.decline).not.toHaveBeenCalled();
});
it('refuses a foreign-frame decline before service access', async () => {
  event.senderFrame = {};
  await expect(async () => invoke(IPC.PROJECT.SAVE_HANDOFF_ARTIFACT, { action: 'decline', id })).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
  expect(fixture.host.decline).not.toHaveBeenCalled();
});

it('prepares a preview only through an actual human main frame and rejects caller paths or actors', async () => {
  fixture.host.preview.mockResolvedValue({ kind: 'preview', offer: { id }, preview: { kind: 'text', name: 'sample.txt', size: 5, text: 'Hello' } });
  expect(await invoke(IPC.PROJECT.PREVIEW_HANDOFF_ARTIFACT, { id })).toMatchObject({ ok: true, value: { kind: 'preview' } });
  for (const extra of [{ path: '/private' }, { actor: 'human' }, { maximumBytes: 999999999 }]) {
    expect(await invoke(IPC.PROJECT.PREVIEW_HANDOFF_ARTIFACT, { id, ...extra })).toMatchObject({ ok: false, error: { code: 'invalid' } });
  }
  expect(fixture.host.preview).toHaveBeenCalledTimes(1);
  event.senderFrame = {} as never;
  await expect(async () => invoke(IPC.PROJECT.PREVIEW_HANDOFF_ARTIFACT, { id })).rejects.toThrow(HOST_SENDER_REFUSED_ERROR);
  expect(fixture.host.preview).toHaveBeenCalledTimes(1);
});
