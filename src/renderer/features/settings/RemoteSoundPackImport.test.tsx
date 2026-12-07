import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { StrictMode } from 'react';
import { SOUND_PACK_IMPORT_LIMITS, type SoundPackImportAdmission } from '../../../shared/remote-sound-pack-import';
import { clearSoundPackImportSessionsForTesting, readRecognizedSoundFiles, SoundPackImportPanel, type SoundPackImportPort } from './RemoteSoundPackImport';
let api: SoundPackImportPort, next: number;
const props = () => ({ host: 'original', label: 'Studio', generation: 'one', connected: true, api });
const file = (name = 'notification.wav', text = 'inert bytes'): File => ({ name, size: text.length, arrayBuffer: async () => new TextEncoder().encode(text).buffer } as File);
const ready = async () => { await screen.findByLabelText('Imported pack name'); };
const choose = async () => {
  fireEvent.change(screen.getByLabelText('Imported pack name'), { target: { value: 'Human pack' } });
  fireEvent.change(screen.getByLabelText('Event sound files'), { target: { files: [file()] } });
  await screen.findByText('Chosen: notification.wav');
};
beforeEach(() => {
  clearSoundPackImportSessionsForTesting(); next = 0;
  api = { capabilities: vi.fn(async () => ({ version: 1, supported: true, limits: SOUND_PACK_IMPORT_LIMITS })),
    catalog: vi.fn(async () => ({ packs: [] })),
    review: vi.fn(async (_host, input) => ({ operation: `operation-${++next}`, admission: 'original-admission', expiresAt: 10000, summary: { ...input, files: [], bytes: 10, digest: 'fixture' } })),
    submit: vi.fn(async (_host, input) => ({ operation: input.operation, packId: 'Human pack', state: 'completed' })),
    status: vi.fn(async (_host, operation) => ({ operation, packId: 'Human pack', state: 'completed' })) };
});
it('recognizes only existing event names/extensions and bounded bytes, without playback or host paths', async () => {
  expect(await readRecognizedSoundFiles([file()])).toEqual([{ event: 'notification', extension: '.wav', data: btoa('inert bytes') }]);
  await expect(readRecognizedSoundFiles([file('../notification.wav')])).rejects.toThrow('one file per event');
  await expect(readRecognizedSoundFiles([file(), file('notification.ogg')])).rejects.toThrow('one file per event');
  await expect(readRecognizedSoundFiles([{ ...file(), size: SOUND_PACK_IMPORT_LIMITS.fileBytes + 1 } as File])).rejects.toThrow('2 MiB');
});
it('sends the chosen bytes and exact reviewed existing incarnation only after explicit Replace', async () => {
  vi.mocked(api.catalog).mockResolvedValue({ packs: [{ packId: 'Human pack', revision: 'a'.repeat(64), replaceable: true }] });
  render(<SoundPackImportPanel {...props()} />); await ready(); await choose();
  expect(screen.getByRole('button', { name: 'Import to Studio' })).toBeDisabled();
  fireEvent.click(screen.getByLabelText('Replace existing host pack'));
  fireEvent.click(screen.getByRole('button', { name: 'Import to Studio' }));
  await screen.findByText('Host confirmed the import.');
  expect(api.review).toHaveBeenCalledWith('original', expect.objectContaining({ mode: 'replace', expectedRevision: 'a'.repeat(64), packId: 'Human pack' }));
  expect(api.submit).toHaveBeenCalledExactlyOnceWith('original', { operation: 'operation-1', admission: 'original-admission' });
});
it('keeps read-only unsupported state without an import fallback', async () => {
  vi.mocked(api.capabilities).mockResolvedValue({ version: 1, supported: false, limits: SOUND_PACK_IMPORT_LIMITS });
  render(<SoundPackImportPanel {...props()} />);
  await screen.findByText(/cannot currently publish/);
  expect(api.catalog).not.toHaveBeenCalled(); expect(api.review).not.toHaveBeenCalled(); expect(api.submit).not.toHaveBeenCalled();
});
it('retires deferred admission on connection-generation change and retains chosen draft for fresh review', async () => {
  let finish!: (a: SoundPackImportAdmission) => void;
  vi.mocked(api.review).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const ui = render(<SoundPackImportPanel {...props()} />); await ready(); await choose();
  fireEvent.click(screen.getByRole('button', { name: 'Import to Studio' }));
  await waitFor(() => expect(api.review).toHaveBeenCalledOnce());
  ui.rerender(<SoundPackImportPanel {...props()} generation="two" />); await ready();
  await act(async () => finish({ operation: 'old', admission: 'old', expiresAt: 1000, summary: {} } as SoundPackImportAdmission));
  expect(api.submit).not.toHaveBeenCalled(); expect(screen.getByText('Chosen: notification.wav')).toBeInTheDocument();
});
it.each(['resolve', 'reject'] as const)('old %s across ABA cannot replace newer lost response or remount recovery', async disposition => {
  let finishOld!: () => void, loseNew!: () => void;
  vi.mocked(api.submit).mockImplementationOnce((_host, input) => new Promise((resolve, reject) => {
    finishOld = () => disposition === 'resolve' ? resolve({ operation: input.operation, packId: 'Human pack', state: 'completed' }) : reject(new Error('old lost'));
  })).mockImplementationOnce(() => new Promise((_resolve, reject) => { loseNew = () => reject(new Error('new lost')); }));
  const ui = render(<SoundPackImportPanel {...props()} />); await ready(); await choose();
  fireEvent.click(screen.getByRole('button', { name: 'Import to Studio' }));
  await waitFor(() => expect(api.submit).toHaveBeenCalledTimes(1));
  ui.rerender(<SoundPackImportPanel {...props()} host="other" />); await ready();
  ui.rerender(<SoundPackImportPanel {...props()} />); await ready();
  fireEvent.click(screen.getByRole('button', { name: 'Check original import status' }));
  await screen.findByText('Host confirmed the import.');
  fireEvent.click(screen.getByRole('button', { name: 'Review current host packs for a separate import' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Import to Studio' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: 'Import to Studio' }));
  await waitFor(() => expect(api.submit).toHaveBeenCalledTimes(2));
  await act(async () => finishOld());
  expect(screen.getByRole('button', { name: 'Check original import status' })).toBeDisabled();
  expect(screen.getByText(/Import outcome unknown/)).toBeInTheDocument();
  await act(async () => loseNew()); await screen.findByRole('alert');
  ui.unmount(); render(<SoundPackImportPanel {...props()} />); await ready();
  expect(screen.getByText(/Import outcome unknown/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Check original import status' }));
  await waitFor(() => expect(api.status).toHaveBeenLastCalledWith('original', 'operation-2'));
  expect(api.submit).toHaveBeenCalledTimes(2); expect(api.review).toHaveBeenCalledTimes(2);
});
const clearButton = () => screen.queryByRole('button', { name: 'Clear chosen files' });
const calls = () => Object.values(api).map(fn => vi.mocked(fn).mock.calls.length);
/** Clear, and show that nothing was asked of the other computer. */
const clear = async () => {
  const before = calls();
  expect(screen.getAllByRole('button', { name: 'Clear chosen files' })).toHaveLength(1);
  await act(async () => { fireEvent.click(clearButton()!); });
  expect(calls()).toEqual(before);
  expect(clearButton()).toBeNull();
  expect(screen.queryByText(/^Chosen:|chosen files are retained/)).toBeNull();
};
it('clears the chosen files while the computer is offline, sending nothing', async () => {
  const ui = render(<SoundPackImportPanel {...props()} />); await ready(); await choose();
  ui.rerender(<SoundPackImportPanel {...props()} connected={false} />);
  expect(screen.getByText('Host offline. Your draft and original outcome are retained.')).toBeInTheDocument();
  expect(clearButton()).toBeEnabled();
  await clear();
  expect(screen.getByText('Host offline. Your original outcome is retained.')).toBeInTheDocument();
});
it('offers the clear before any pack read, after reopening offline', async () => {
  const first = render(<SoundPackImportPanel {...props()} />); await ready(); await choose();
  first.unmount();
  vi.mocked(api.capabilities).mockClear(); vi.mocked(api.catalog).mockClear();
  render(<SoundPackImportPanel {...props()} connected={false} />);
  expect(screen.queryByLabelText('Imported pack name')).toBeNull();
  await clear();
  expect(api.capabilities).not.toHaveBeenCalled(); expect(api.catalog).not.toHaveBeenCalled();
});
it('clears the chosen files after a successful import and keeps its outcome and status check', async () => {
  render(<SoundPackImportPanel {...props()} />); await ready(); await choose();
  fireEvent.click(screen.getByRole('button', { name: 'Import to Studio' }));
  await screen.findByText('Host confirmed the import.');
  expect(screen.queryByLabelText('Imported pack name')).toBeNull();
  await clear();
  expect(screen.getByText('Host confirmed the import.')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Check original import status' }));
  await waitFor(() => expect(api.status).toHaveBeenCalledExactlyOnceWith('original', 'operation-1'));
  expect(api.submit).toHaveBeenCalledOnce(); expect(api.review).toHaveBeenCalledOnce();
});
it('keeps the human import step after a clear: files must be chosen again', async () => {
  render(<SoundPackImportPanel {...props()} />); await ready(); await choose();
  await clear();
  expect(screen.getByRole('button', { name: 'Import to Studio' })).toBeDisabled();
  expect(screen.getByLabelText('Imported pack name')).toHaveValue('Human pack');
});
it('keeps the clear off while a request for that computer is running', async () => {
  let finish!: (a: SoundPackImportAdmission) => void;
  vi.mocked(api.review).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  render(<SoundPackImportPanel {...props()} />); await ready(); await choose();
  fireEvent.click(screen.getByRole('button', { name: 'Import to Studio' }));
  await waitFor(() => expect(api.review).toHaveBeenCalledOnce());
  expect(clearButton()).toBeDisabled();
  await act(async () => finish({ operation: 'held', admission: 'held', expiresAt: 1000, summary: {} } as SoundPackImportAdmission));
  await waitFor(() => expect(clearButton()).toBeEnabled());
});
it('frees a place under the draft limit for another computer', async () => {
  const pick = () => fireEvent.change(screen.getByLabelText('Event sound files'), { target: { files: [file()] } });
  const open = async (host: string) => { const ui = render(<SoundPackImportPanel {...props()} host={host} />); await ready(); return ui; };
  for (let i = 0; i < SOUND_PACK_IMPORT_LIMITS.reviews; i++) {
    const ui = await open(`host-${i}`); pick(); await screen.findByText('Chosen: notification.wav'); ui.unmount();
  }
  const refused = await open('another'); pick();
  expect(await screen.findByRole('alert')).toHaveTextContent('Clear another sound import draft');
  refused.unmount();
  const held = render(<SoundPackImportPanel {...props()} host="host-0" connected={false} />);
  await clear();
  held.unmount();
  await open('another'); pick();
  expect(await screen.findByText('Chosen: notification.wav')).toBeInTheDocument();
});
it('a retired strict-mode capability read cannot publish or clear its successor busy state', async () => {
  let finish!: () => void;
  vi.mocked(api.capabilities).mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ version: 1, supported: false, limits: SOUND_PACK_IMPORT_LIMITS }); }));
  render(<StrictMode><SoundPackImportPanel {...props()} /></StrictMode>); await ready();
  await act(async () => finish());
  expect(screen.queryByText(/cannot currently publish/)).not.toBeInTheDocument();
  expect(api.submit).not.toHaveBeenCalled();
});
