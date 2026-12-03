import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { RemoteBlockDraft, ManagedPartField } from './RemoteManagedParts';
import type { ManagedPartTarget, ManagedPartView, ManagedPartAdmission, ManagedPartReceipt } from '../../../shared/remote-managed-parts';
const target = { projectId: 'project', agentId: 'agent', partId: 'original' };
const old = { name: 'Original block', description: 'Original description', content: 'Literal <script> block\n' };
const next = { ...old, content: '\uFEFFHuman draft🙂\n' };
const view = (selection: ManagedPartTarget = target, draft = old): ManagedPartView => ({ version: 1, target: selection, revision: 'a'.repeat(64), part: selection.partId ? { ...draft, id: selection.partId, revision: 1, builtin: false } : null, selected: !!selection.partId, consumers: [], templates: [] });
it('keeps the literal private draft and emits only an explicit save; retirement clears old text', () => {
  const action = vi.fn(), dirty = vi.fn();
  const ui = render(<RemoteBlockDraft source={view()} scopeId="owner" active busy={false} onDirty={dirty} onAction={action} />);
  expect(screen.getByLabelText('Block instructions')).toHaveValue(old.content); expect(document.querySelector('script')).toBeNull();
  fireEvent.change(screen.getByLabelText('Block instructions'), { target: { value: next.content } }); expect(action).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Save block' })); expect(action).toHaveBeenCalledExactlyOnceWith('update', next);
  ui.rerender(<RemoteBlockDraft source={view()} scopeId="retired" active={false} busy={false} onDirty={dirty} onAction={action} />);
  expect(screen.queryByDisplayValue(next.content)).not.toBeInTheDocument(); expect(dirty).toHaveBeenLastCalledWith(false);
});
it('preserves the local shared-consumer confirmation and never starts a save before the confirming click', async () => {
  const action = vi.fn();
  render(<RemoteBlockDraft source={{ ...view(), consumers: [{ name: '<Human>', project: 'Project', running: true }], templates: ['Shared template'] }} scopeId="owner" active busy={false} onDirty={vi.fn()} onAction={action} />);
  fireEvent.change(screen.getByLabelText('Block instructions'), { target: { value: next.content } }); fireEvent.click(screen.getByRole('button', { name: 'Save block' }));
  expect(await screen.findByRole('dialog')).toHaveTextContent('Save Original block for 1 agent and 1 template?'); expect(action).not.toHaveBeenCalled();
  expect(screen.getByRole('dialog')).toHaveTextContent('<Human>'); fireEvent.click(screen.getByRole('button', { name: 'Save shared block' }));
  expect(action).toHaveBeenCalledExactlyOnceWith('update', next);
});
it('keeps built-ins read-only and offers a native agent copy without modifying their literal content', () => {
  const action = vi.fn(), source = view(); source.part!.builtin = true;
  render(<RemoteBlockDraft source={source} scopeId="owner" active busy={false} onDirty={vi.fn()} onAction={action} />);
  expect(screen.getByLabelText('Block instructions')).toBeDisabled(); expect(screen.queryByRole('button', { name: 'Save block' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Make an agent copy' })); expect(action).toHaveBeenCalledExactlyOnceWith('fork');
});
it('accepts the full local block size, refuses only excess and leaves the oversized draft intact', () => {
  const action = vi.fn();
  render(<RemoteBlockDraft source={view()} scopeId="owner" active busy={false} onDirty={vi.fn()} onAction={action} />);
  const largest = 'x'.repeat(1024 * 1024); fireEvent.change(screen.getByLabelText('Block instructions'), { target: { value: largest } });
  expect(screen.getByRole('button', { name: 'Save block' })).toBeEnabled();
  const excess = largest + '🙂'; fireEvent.change(screen.getByLabelText('Block instructions'), { target: { value: excess } });
  expect(screen.getByLabelText('Block instructions')).toHaveValue(excess); expect(screen.getByRole('button', { name: 'Save block' })).toBeDisabled(); expect(action).not.toHaveBeenCalled();
});
const admission = (action: 'update' | 'fork' | 'create' = 'update', draft = next): ManagedPartAdmission => ({ operation: 'a'.repeat(36), admission: 'c'.repeat(64), summary: { action, draft, shared: action === 'update' } });
const receipt = (selection: ManagedPartTarget = target, id = target.partId): ManagedPartReceipt => ({ operation: 'a'.repeat(36), subject: selection, state: 'settled', applied: true,
  result: { partId: id, complete: true, catalog: 'committed', metadata: 'saved', selection: 'not_requested' } });
function controller(selection: ManagedPartTarget = target) {
  const api = { read: vi.fn(async (_host: string, t: ManagedPartTarget) => ({ ...view(t), readProof: 'b'.repeat(64) })), review: vi.fn(async () => admission()), submit: vi.fn(async () => receipt(selection)), status: vi.fn(async () => receipt(selection)) };
  const dirty = vi.fn(), busy = vi.fn(), saved = vi.fn();
  return { api, dirty, busy, saved, props: { host: 'host', target: selection, generation: 'original', connected: true, disabled: false, current: () => true, onDirty: dirty, onBusy: busy, onSaved: saved, api } };
}
const edit = async () => { await screen.findByLabelText('Block instructions'); await waitFor(() => expect(screen.getByLabelText('Block instructions')).toBeEnabled()); fireEvent.change(screen.getByLabelText('Block instructions'), { target: { value: next.content } }); fireEvent.click(screen.getByRole('button', { name: 'Save block' })); };
it('reviews the full proposal/proof once, submits once and confirms a matching host readback', async () => {
  const c = controller(); c.api.read.mockResolvedValueOnce({ ...view(), readProof: 'b'.repeat(64) }).mockResolvedValueOnce({ ...view(target, next), readProof: 'd'.repeat(64) });
  render(<ManagedPartField {...c.props} />); await edit(); await screen.findByText('The host applied the block change.');
  await waitFor(() => expect(c.saved).toHaveBeenCalledExactlyOnceWith('update', target.partId));
  expect(c.api.review).toHaveBeenCalledExactlyOnceWith('host', { target, revision: 'a'.repeat(64), readProof: 'b'.repeat(64), action: 'update', draft: next });
  expect(c.api.submit).toHaveBeenCalledExactlyOnceWith('host', target, admission()); expect(c.api.read).toHaveBeenCalledTimes(2); expect(c.busy).toHaveBeenLastCalledWith(false);
});
it.each(['create', 'fork'] as const)('never replays an uncertain %s and recovers only its original operation ID', async action => {
  const selection = action === 'create' ? { projectId: 'project', agentId: 'agent' } : target, c = controller(selection), expected = action === 'create' ? next : old;
  c.api.review.mockResolvedValueOnce(admission(action, expected)); c.api.submit.mockRejectedValueOnce(new Error('PRIVATE_NATIVE_OUTCOME'));
  render(<ManagedPartField {...c.props} />); await screen.findByLabelText('Block instructions'); await waitFor(() => expect(screen.getByLabelText('Block instructions')).toBeEnabled());
  if (action === 'create') { fireEvent.change(screen.getByLabelText('Block name'), { target: { value: next.name } }); fireEvent.change(screen.getByLabelText('Block description'), { target: { value: next.description } }); fireEvent.change(screen.getByLabelText('Block instructions'), { target: { value: next.content } }); }
  fireEvent.click(screen.getByRole('button', { name: action === 'create' ? 'Create block' : 'Make an agent copy' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Check its original outcome'); expect(c.busy).toHaveBeenLastCalledWith(true);
  expect(screen.getByRole('button', { name: action === 'create' ? 'Create block' : 'Make an agent copy' })).toBeDisabled(); expect(screen.getByRole('button', { name: /read host block/i })).toBeDisabled();
  const created = { ...view({ ...selection, partId: 'created' }, expected), readProof: 'e'.repeat(64) }; if (action === 'fork') created.part!.forkedFrom = target.partId;
  c.api.read.mockResolvedValueOnce(created); c.api.status.mockResolvedValueOnce({ ...receipt(selection, 'created'), result: { ...receipt().result!, partId: 'created', selection: 'observed' } });
  fireEvent.click(screen.getByRole('button', { name: 'Check original block outcome' })); await waitFor(() => expect(c.saved).toHaveBeenCalledWith(action, 'created'));
  expect(c.api.status).toHaveBeenCalledExactlyOnceWith('host', selection, 'a'.repeat(36)); expect(c.api.submit).toHaveBeenCalledTimes(1); expect(c.api.review).toHaveBeenCalledTimes(1);
  expect(screen.queryByText(/PRIVATE_NATIVE_OUTCOME/)).not.toBeInTheDocument();
});
it('keeps an acknowledged partial copy bound to its recorded existing ID and offers no implicit second fork', async () => {
  const c = controller(); c.api.review.mockResolvedValueOnce(admission('fork', old));
  c.api.submit.mockResolvedValueOnce({ ...receipt(), result: { partId: 'created', complete: false, catalog: 'committed', metadata: 'unknown', selection: 'unknown' } });
  render(<ManagedPartField {...c.props} />); await screen.findByRole('button', { name: 'Make an agent copy' }); await waitFor(() => expect(screen.getByRole('button', { name: 'Make an agent copy' })).toBeEnabled()); fireEvent.click(screen.getByRole('button', { name: 'Make an agent copy' }));
  await screen.findByText(/Some library, metadata or selection stages remain unconfirmed/);
  expect(screen.getByRole('button', { name: 'Make an agent copy' })).toBeDisabled(); expect(screen.getByRole('button', { name: 'Read host block again' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Open recorded library block' })); expect(c.saved).toHaveBeenCalledExactlyOnceWith('fork', 'created'); expect(c.api.submit).toHaveBeenCalledTimes(1);
});
it('retires an in-flight review when the originating selected host lifetime changes', async () => {
  const c = controller(); let release!: (value: ManagedPartAdmission) => void; c.api.review.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  const ui = render(<ManagedPartField {...c.props} />); await edit();
  ui.rerender(<ManagedPartField {...c.props} generation="retired" connected={false} />); await act(async () => release(admission()));
  expect(c.api.submit).not.toHaveBeenCalled(); expect(screen.queryByDisplayValue(next.content)).not.toBeInTheDocument();
});

it('keeps a pre-admission validation refusal editable without discarding the private draft or submitting', async () => {
  const c = controller(); c.api.review.mockRejectedValueOnce(new Error('managed_parts_name_taken: PRIVATE_DETAILS'));
  render(<ManagedPartField {...c.props} />); await edit();
  expect(await screen.findByRole('alert')).toHaveTextContent('Choose another name');
  expect(screen.getByLabelText('Block instructions')).toHaveValue(next.content); expect(screen.getByLabelText('Block name')).toBeEnabled();
  expect(c.api.submit).not.toHaveBeenCalled(); expect(screen.queryByRole('button', { name: 'Check original block outcome' })).not.toBeInTheDocument();
});

it('allows a human to save a description over 2000 characters without truncation', () => {
  const action = vi.fn(), description = 'd'.repeat(2001);
  render(<RemoteBlockDraft source={view()} scopeId="long-description" active busy={false} onDirty={vi.fn()} onAction={action} />);
  fireEvent.change(screen.getByLabelText('Block description'), { target: { value: description } });
  fireEvent.click(screen.getByRole('button', { name: 'Save block' }));
  expect(action).toHaveBeenCalledWith('update', { ...old, description });
});
