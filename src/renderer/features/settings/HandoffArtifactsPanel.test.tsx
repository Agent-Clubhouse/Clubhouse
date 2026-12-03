vi.mock('../agents/chat/rich/FileChips', () => ({ PreviewBody: ({ preview }: { preview: { text?: string; kind: string } }) => <pre data-testid="received-preview-source">{preview.text ?? preview.kind}</pre> }));
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { HandoffArtifactsPanel } from './HandoffArtifactsPanel';
import { ARTIFACT_ARCHIVE_DISCLOSURE, ARTIFACT_PATH_ONLY_DISCLOSURE, type ArtifactFileSelection, type ArtifactOfferView, type HandoffArtifactOffer } from '../../../shared/handoff-artifacts';
import type { AnnexDevice } from '../../../shared/types';

const machine = Array(32).fill('bb').join(':'), source = Array(32).fill('aa').join(':');
const device = { fingerprint: machine, alias: 'Recipient laptop', role: 'member', kind: 'desktop', state: 'offline', pairedAt: 'original', sessionOnly: false } as AnnexDevice;
const manifest = { v: 1 as const, kind: 'artifact' as const, file: { name: 'sample.zip', size: 2 * 1024 ** 2, sha256: 'a'.repeat(64) }, inspection: { detected: 'zip' as const, archive: true, coverage: 'path-only' as const }, manifest_sha256: 'b'.repeat(64) };
const selected = (): ArtifactFileSelection => ({ reference: 'c'.repeat(64), expiresAt: Date.now() + 60000, manifest });
const offer = (state: HandoffArtifactOffer['state'] = 'offered'): HandoffArtifactOffer => ({ v: 1, kind: 'artifact', id: '11111111-1111-4111-8111-111111111111', createdAt: 1000, expiresAt: Date.now() + 60000, from: { actor: 'human', name: 'Sender desktop', machine: source }, to: { machine }, state, manifest });
let rows: ArtifactOfferView[];
const pick = vi.fn(), list = vi.fn(), save = vi.fn(), previewFile = vi.fn();
beforeEach(() => {
  previewFile.mockReset();
  rows = []; list.mockImplementation(async () => ({ ok: true, value: rows }));
  pick.mockImplementation(async raw => ({ ok: true, value: raw.action === 'pick' ? { kind: 'selection', selection: selected() } : raw.action === 'offer' ? { kind: 'offer', offer: offer() } : { kind: 'cancelled' } }));
  save.mockResolvedValue({ ok: true, value: { kind: 'saved', offer: offer('saved'), cleanupFailed: false } });
  Object.assign(window.clubhouse.project, { pickHandoffArtifact: pick, listHandoffArtifactOffers: list, saveHandoffArtifact: save, previewHandoffArtifact: previewFile });
});
afterEach(() => vi.useRealTimers());
const mount = () => render(<HandoffArtifactsPanel devices={[device]} enabled />);
async function choose() { fireEvent.click(screen.getByRole('button', { name: 'Choose a file to offer' })); return screen.findByRole('article', { name: 'Selected file offer' }); }
it('shows the archive/path-only disclosure on both human offer cards and never sends on selection', async () => {
  rows = [{ direction: 'received', offer: offer() }]; mount(); const card = await choose();
  expect(pick).toHaveBeenCalledExactlyOnceWith({ action: 'pick' }); expect(save).not.toHaveBeenCalled();
  expect(within(card).getByText(ARTIFACT_ARCHIVE_DISCLOSURE)).toBeInTheDocument(); expect(within(card).getByText(ARTIFACT_PATH_ONLY_DISCLOSURE)).toBeInTheDocument();
  const incoming = await screen.findByRole('article', { name: 'Received file offer: sample.zip' });
  expect(within(incoming).getByText(ARTIFACT_ARCHIVE_DISCLOSURE)).toBeInTheDocument(); expect(within(incoming).getByText(ARTIFACT_PATH_ONLY_DISCLOSURE)).toBeInTheDocument();
  expect(incoming).toHaveTextContent('Reported type: zip'); expect(incoming).toHaveTextContent('verified here before saving');
});
it('offers once to the explicitly selected saved desktop, permits reverse-only reachability and never attaches an agent or path', async () => {
  mount(); await choose(); fireEvent.change(screen.getByLabelText('Destination computer'), { target: { value: machine } });
  fireEvent.click(screen.getByRole('button', { name: 'Send file offer' }));
  await waitFor(() => expect(pick).toHaveBeenCalledWith({ action: 'offer', reference: 'c'.repeat(64), machine }));
  expect(screen.queryByRole('button', { name: 'Send file offer' })).not.toBeInTheDocument();
  expect(pick.mock.calls.filter(([raw]) => raw.action === 'offer')).toHaveLength(1); expect(JSON.stringify(pick.mock.calls)).not.toMatch(/agentId|sourcePath|destinationPath/);
});
it('does not restore a consumed send draft after an ambiguous response or refresh automatically into another offer', async () => {
  pick.mockImplementation(async raw => raw.action === 'pick' ? { ok: true, value: { kind: 'selection', selection: selected() } } : { ok: false, error: { code: 'interrupted', indeterminate: true, findingClasses: [], cleanupFailed: false } });
  rows = [{ direction: 'sent', offer: offer('unknown') }]; mount(); await choose(); fireEvent.change(screen.getByLabelText('Destination computer'), { target: { value: machine } }); fireEvent.click(screen.getByText('Send file offer'));
  await screen.findByText(/The outcome is unknown/); fireEvent.click(screen.getByText('Check receiver status'));
  await waitFor(() => expect(list).toHaveBeenCalledWith(offer().id)); expect(pick.mock.calls.filter(([raw]) => raw.action === 'offer')).toHaveLength(1);
  expect(screen.queryByText('Send file offer')).not.toBeInTheDocument();
});
it('requires the save click, invokes no renderer folder/path or overwrite authority, and prevents a second pending save', async () => {
  let release!: (value: unknown) => void; save.mockImplementationOnce(() => new Promise(resolve => { release = resolve; })); rows = [{ direction: 'received', offer: offer() }]; mount();
  fireEvent.click(await screen.findByRole('button', { name: 'Choose folder and save' }));
  await waitFor(() => expect(save).toHaveBeenCalledExactlyOnceWith({ action: 'save', id: offer().id }));
  expect(screen.getByRole('button', { name: 'Choose folder and save' })).toBeDisabled();
  fireEvent.click(screen.getByText('Cancel transfer')); await waitFor(() => expect(save).toHaveBeenCalledWith({ action: 'cancel', id: offer().id }));
  await act(async () => { release({ ok: true, value: { kind: 'saved', offer: offer('saved'), cleanupFailed: false } }); });
});
it.each(['saved', 'unknown', 'saving', 'cancelled', 'declined'] as const)('never offers a save retry for %s rows', async state => {
  rows = [{ direction: 'received', offer: offer(state) }]; mount(); await screen.findByRole('article'); expect(screen.queryByText('Choose folder and save')).not.toBeInTheDocument(); expect(screen.queryByText('Decline')).not.toBeInTheDocument(); expect(save).not.toHaveBeenCalled();
});
it('retires a draft when the selected peer pairing changes and rejects a late picker reply on unmount', async () => {
  const view = mount(); await choose(); view.rerender(<HandoffArtifactsPanel devices={[{ ...device, pairedAt: 'replacement' }]} enabled />);
  await waitFor(() => expect(pick).toHaveBeenCalledWith({ action: 'cancel', reference: 'c'.repeat(64) })); expect(screen.queryByText('Send file offer')).not.toBeInTheDocument();
  let release!: (value: unknown) => void; pick.mockImplementationOnce(() => new Promise(resolve => { release = resolve; })); fireEvent.click(screen.getByText('Choose a file to offer')); view.unmount();
  await act(async () => { release({ ok: true, value: { kind: 'selection', selection: { ...selected(), reference: 'd'.repeat(64) } } }); });
  expect(pick).toHaveBeenCalledWith({ action: 'cancel', reference: 'd'.repeat(64) }); expect(pick.mock.calls.some(([raw]) => raw.action === 'offer')).toBe(false);
});
it('expires and cancels an unspent selection without network offer', async () => {
  vi.useFakeTimers(); mount(); await act(async () => { fireEvent.click(screen.getByText('Choose a file to offer')); });
  expect(screen.getByRole('article', { name: 'Selected file offer' })).toBeInTheDocument();
  await act(async () => { await vi.advanceTimersByTimeAsync(60001); });
  expect(screen.queryByText('Send file offer')).not.toBeInTheDocument(); expect(screen.getByText(/file selection expired/)).toBeInTheDocument();
  expect(pick).toHaveBeenCalledWith({ action: 'cancel', reference: 'c'.repeat(64) }); expect(pick.mock.calls.some(([raw]) => raw.action === 'offer')).toBe(false);
});
it('shows bounded refusal classes without a matched value and keeps phone/session-only peers out of the destination picker', async () => {
  pick.mockResolvedValueOnce({ ok: false, error: { code: 'secret_blocked', findingClasses: ['content.private_key'], indeterminate: false, cleanupFailed: false } });
  render(<HandoffArtifactsPanel devices={[{ ...device, kind: 'phone' }, { ...device, sessionOnly: true }]} enabled />);
  fireEvent.click(screen.getByText('Choose a file to offer')); await screen.findByText('Finding: content.private_key. This file cannot be sent as an artifact.');
  expect(pick).toHaveBeenCalledTimes(1); expect(save).not.toHaveBeenCalled();
});
it.each([false, true])('preserves the cleanup-failure flag in a source secret refusal (cleanupFailed=%s)', async cleanupFailed => {
  pick.mockResolvedValueOnce({ ok: false, error: { code: 'secret_blocked', findingClasses: ['content.private_key'], indeterminate: false, cleanupFailed,
    matchedValue: 'INERT_MATCHED_VALUE_MUST_NOT_APPEAR', path: '/inert/private/source' } });
  mount(); fireEvent.click(screen.getByText('Choose a file to offer'));
  const message = await screen.findByRole('status'); await waitFor(() => expect(message).toHaveTextContent('This file cannot be sent as an artifact.'));
  expect(message).toHaveTextContent('Finding: content.private_key.');
  expect(message.textContent.includes('Private temporary-file cleanup could not be confirmed.')).toBe(cleanupFailed);
  expect(message).not.toHaveTextContent('cannot be saved'); expect(message).not.toHaveTextContent('INERT_MATCHED_VALUE'); expect(message).not.toHaveTextContent('/inert/private');
  expect(pick).toHaveBeenCalledExactlyOnceWith({ action: 'pick' }); expect(save).not.toHaveBeenCalled();
});
it.each([false, true])('uses receive-appropriate secret refusal wording without losing cleanup state (cleanupFailed=%s)', async cleanupFailed => {
  rows = [{ direction: 'received', offer: offer() }];
  save.mockResolvedValueOnce({ ok: false, error: { code: 'secret_blocked', findingClasses: ['path.env'], indeterminate: false, cleanupFailed,
    matchedValue: 'INERT_MATCHED_VALUE_MUST_NOT_APPEAR', path: '/inert/private/received' } });
  mount(); fireEvent.click(await screen.findByText('Choose folder and save'));
  const message = await screen.findByRole('status'); await waitFor(() => expect(message).toHaveTextContent('This file cannot be saved from this artifact offer.'));
  expect(message).toHaveTextContent('Finding: path.env.');
  expect(message.textContent.includes('Private temporary-file cleanup could not be confirmed.')).toBe(cleanupFailed);
  expect(message).not.toHaveTextContent('cannot be sent'); expect(message).not.toHaveTextContent('INERT_MATCHED_VALUE'); expect(message).not.toHaveTextContent('/inert/private');
  expect(save).toHaveBeenCalledExactlyOnceWith({ action: 'save', id: offer().id }); expect(pick).not.toHaveBeenCalled();
});
it('preserves simultaneous secret, uncertainty and cleanup flags on receive without retrying', async () => {
  rows = [{ direction: 'received', offer: offer('unknown') }];
  // The action starts from an offered row; the next read supplies the indeterminate receipt.
  list.mockResolvedValueOnce({ ok: true, value: [{ direction: 'received', offer: offer() }] });
  save.mockResolvedValueOnce({ ok: false, error: { code: 'secret_blocked', findingClasses: ['content.private_key'], indeterminate: true, cleanupFailed: true } });
  mount(); fireEvent.click(await screen.findByText('Choose folder and save'));
  const message = await screen.findByRole('status'); await waitFor(() => expect(message).toHaveTextContent('This file cannot be saved from this artifact offer.'));
  expect(message).toHaveTextContent('The outcome is unknown. Check status; do not send or save again.');
  expect(message).toHaveTextContent('Private temporary-file cleanup could not be confirmed.');
  await waitFor(() => expect(screen.queryByText('Choose folder and save')).not.toBeInTheDocument()); expect(save).toHaveBeenCalledOnce();
});

it.each([false, true])('declines explicitly and shows cleanup failure=%s', async cleanupFailed => {
  rows = [{ direction: 'received', offer: offer() }];
  save.mockImplementationOnce(async raw => { expect(raw).toEqual({ action: 'decline', id: offer().id }); rows = [{ direction: 'received', offer: offer('declined') }]; return { ok: true, value: { kind: 'declined', offer: offer('declined'), cleanupFailed } }; });
  mount(); fireEvent.click(await screen.findByRole('button', { name: 'Decline' }));
  await screen.findByText('You declined this file offer', { exact: false });
  const message = await screen.findByRole('status'); expect(message).toHaveTextContent('The file offer was declined');
  expect(message.textContent.includes('cleanup could not be confirmed')).toBe(cleanupFailed);
  expect(save).toHaveBeenCalledOnce(); expect(pick).not.toHaveBeenCalled(); expect(screen.queryByText('Choose folder and save')).not.toBeInTheDocument();
});
it('shows a declined sender status without withdrawal or another status action', async () => {
  rows = [{ direction: 'sent', offer: offer('declined') }]; mount();
  await screen.findByText(/Declined by the receiver/);
  expect(screen.queryByText('Check receiver status')).not.toBeInTheDocument(); expect(screen.queryByText('Withdraw file offer')).not.toBeInTheDocument();
});

it.each(['agent', 'dispatcher'] as const)('labels %s origin and waits for the person to choose saving', async actor => {
  const incoming = offer(); incoming.from = { ...incoming.from, actor, name: 'File sender' };
  rows = [{ direction: 'received', offer: incoming }]; mount();
  const card = await screen.findByRole('article', { name: 'Received file offer: sample.zip' });
  expect(card).toHaveTextContent(`From ${actor === 'agent' ? 'Agent' : 'Dispatcher'} File sender`);
  expect(save).not.toHaveBeenCalled(); expect(pick).not.toHaveBeenCalled();
  fireEvent.click(within(card).getByRole('button', { name: 'Choose folder and save' }));
  await waitFor(() => expect(save).toHaveBeenCalledWith({ action: 'save', id: incoming.id }));
});

it('previews only on a human click, without invoking Save or a native destination choice', async () => {
  rows = [{ direction: 'received', offer: offer() }];
  previewFile.mockResolvedValue({ ok: true, value: { kind: 'preview', offer: offer('verified'), preview: { kind: 'text', name: 'sample.zip', size: 5, text: '<script>inert</script>', reportedType: 'zip', typeMismatch: true } } });
  mount(); await screen.findByRole('article'); expect(previewFile).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Preview received file' }));
  await screen.findByTestId('received-preview-source');
  expect(previewFile).toHaveBeenCalledExactlyOnceWith({ id: offer().id }); expect(save).not.toHaveBeenCalled();
  expect(document.querySelector('script')).toBeNull(); expect(screen.getByText(/does not match the detected content/)).toBeInTheDocument();
});

it('shows the staging cap without attempting a large preview transfer', async () => {
  const large = offer(); large.manifest = { ...large.manifest, file: { ...large.manifest.file, size: 64 * 1024 * 1024 + 1 } };
  rows = [{ direction: 'received', offer: large }]; mount();
  expect(await screen.findByText(/exceeds the 64 MiB preview staging limit/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Preview received file' })).not.toBeInTheDocument();
  expect(previewFile).not.toHaveBeenCalled(); expect(save).not.toHaveBeenCalled();
});

it.each(['cancel', 'pairing'] as const)('drops a late preview reply after %s retirement', async kind => {
  let release!: (value: unknown) => void;
  rows = [{ direction: 'received', offer: offer() }]; previewFile.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const ui = mount(); fireEvent.click(await screen.findByRole('button', { name: 'Preview received file' }));
  if (kind === 'cancel') fireEvent.click(await screen.findByRole('button', { name: 'Cancel preview' }));
  else ui.rerender(<HandoffArtifactsPanel devices={[{ ...device, pairedAt: 'replacement' }]} enabled />);
  await act(async () => { release({ ok: true, value: { kind: 'preview', offer: offer('verified'), preview: { kind: 'text', name: 'sample.zip', size: 5, text: 'Late private bytes' } } }); });
  expect(screen.queryByText('Late private bytes')).not.toBeInTheDocument();
  expect(save).toHaveBeenCalledWith({ action: 'cancel', id: offer().id });
});

it('keeps rendered HTML unavailable while preserving the exact inert source', async () => {
  rows = [{ direction: 'received', offer: offer() }];
  previewFile.mockResolvedValue({ ok: true, value: { kind: 'preview', offer: offer('verified'), preview: { kind: 'text', name: 'sample.html', size: 25, text: '<script>inert</script>', mimeType: 'text/html', previewUnavailableReason: 'html_preview_unavailable' } } });
  mount(); fireEvent.click(await screen.findByRole('button', { name: 'Preview received file' }));
  expect(await screen.findByText(/Rendered HTML preview is unavailable/)).toBeInTheDocument();
  expect(screen.getByTestId('received-preview-source')).toHaveTextContent('<script>inert</script>'); expect(document.querySelector('iframe, script')).toBeNull();
});
