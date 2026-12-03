import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { ManagedMcpField, RemoteMcpDraft } from './RemoteManagedMcpParts';
import type { ManagedPartTarget } from '../../../shared/remote-managed-parts';
import { cleanedManagedMcpDraft, type ManagedMcpDraft, type ManagedMcpView, type ManagedMcpAdmission, type ManagedMcpReceipt } from '../../../shared/remote-managed-mcps';
vi.mock('../../components/SettingsMonacoEditor', () => ({ SettingsMonacoEditor: ({ value, onChange, readOnly }: { value: string; onChange(value: string): void; readOnly: boolean }) =>
  <textarea aria-label="Text content" value={value} readOnly={readOnly} onChange={event => onChange(event.target.value)} /> }));
const target = { projectId: 'project', agentId: 'agent', partId: 'original' };
const old: ManagedMcpDraft = { name: 'MCP', description: 'Human literal', content: { serverKey: 'human-mcp', transport: 'stdio', command: 'node', args: ['Human literal\r\n🙂'], envVars: ['MODE'] } };
const next = { ...old, description: 'Human description' };
const view = (selection: ManagedPartTarget = target, draft = old): ManagedMcpView => ({ version: 1, target: selection, revision: 'a'.repeat(64), part: selection.partId ? { ...draft, id: selection.partId, revision: 1, builtin: false } : null, selected: !!selection.partId, consumers: [], templates: [] });
it('shares pure literal MCP controls with local editing, requiring a human Save', () => {
  const action = vi.fn(), dirty = vi.fn(), ui = render(<RemoteMcpDraft source={view()} scopeId="owner" active busy={false} onDirty={dirty} onAction={action} />);
  fireEvent.change(screen.getByLabelText('Arguments'), { target: { value: 'literal argument\n\nsecond\r\n' } });
  expect(screen.getByLabelText('Arguments')).toHaveValue('literal argument\n\nsecond\n'); expect(action).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Save MCP server' }));
  expect(action).toHaveBeenCalledWith('update', { ...old, content: { ...old.content, args: ['literal argument', 'second'] } });
  ui.rerender(<RemoteMcpDraft source={view()} scopeId="retired" active={false} busy={false} onDirty={dirty} onAction={action} />);
  expect(screen.getByLabelText('Arguments')).not.toHaveValue('literal argument\n\nsecond\n'); expect(dirty).toHaveBeenLastCalledWith(false);
});
it('requires a separate shared impact click and exposes only copy on built-ins', async () => {
  const action = vi.fn(), ui = render(<RemoteMcpDraft source={{ ...view(), consumers: [{ name: '<Human>', project: 'Project', running: true }], templates: ['Shared template'] }} scopeId="owner" active busy={false} onDirty={vi.fn()} onAction={action} />);
  fireEvent.change(screen.getByLabelText('MCP description'), { target: { value: next.description } }); fireEvent.click(screen.getByRole('button', { name: 'Save MCP server' }));
  expect(await screen.findByRole('dialog')).toHaveTextContent('<Human>'); expect(action).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Save shared MCP server' })); expect(action).toHaveBeenCalledWith('update', next);
  ui.rerender(<RemoteMcpDraft source={{ ...view(), part: { ...view().part!, builtin: true } }} scopeId="builtin" active busy={false} onDirty={vi.fn()} onAction={action} />);
  expect(screen.getByLabelText('Command')).toBeDisabled(); expect(screen.queryByRole('button', { name: 'Save MCP server' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Make an agent copy' })); expect(action).toHaveBeenLastCalledWith('fork');
});
it('keeps a large MCP command literal and editable without adding a remote-only content cap', () => {
  render(<RemoteMcpDraft source={view()} scopeId="owner" active busy={false} onDirty={vi.fn()} onAction={vi.fn()} />);
  const text = 'x'.repeat(5 * 1024 * 1024 + 1); fireEvent.change(screen.getByLabelText('Command'), { target: { value: text } });
  expect(screen.getByLabelText('Command')).toHaveValue(text); expect(screen.getByRole('button', { name: 'Save MCP server' })).toBeEnabled();
});
const admission = (action: 'update' | 'create' | 'fork' = 'update', draft = next): ManagedMcpAdmission => ({ operation: 'a'.repeat(36), admission: 'c'.repeat(64),
  summary: { action, name: draft.name.trim(), description: draft.description.trim(), serverKey: draft.content.serverKey, transport: draft.content.transport, payloadHash: 'd'.repeat(64), shared: action === 'update', ...(action !== 'fork' && { stageDigest: 'e'.repeat(64) }) } });
const receipt = (selection: ManagedPartTarget = target, id = target.partId): ManagedMcpReceipt => ({ operation: 'a'.repeat(36), subject: selection, state: 'settled', applied: true,
  result: { partId: id, complete: true, catalog: 'committed', metadata: 'saved', selection: 'not_requested' } });
function controller(selection: ManagedPartTarget = target) {
  const api = { read: vi.fn(async (_host: string, t: ManagedPartTarget) => ({ ...view(t), readProof: 'b'.repeat(64) })), review: vi.fn(async () => admission()), submit: vi.fn(async () => receipt(selection)), status: vi.fn(async () => receipt(selection)) };
  const saved = vi.fn(), busy = vi.fn();
  return { api, saved, busy, props: { host: 'host', target: selection, generation: 'original', connected: true, disabled: false, current: () => true, onDirty: vi.fn(), onBusy: busy, onSaved: saved, api } };
}
async function edit() { await screen.findByLabelText('MCP description'); await waitFor(() => expect(screen.getByLabelText('MCP description')).toBeEnabled()); fireEvent.change(screen.getByLabelText('MCP description'), { target: { value: next.description } }); fireEvent.click(screen.getByRole('button', { name: 'Save MCP server' })); }
it('reviews the complete literal draft once and confirms the native normalized readback', async () => {
  const c = controller(); c.api.read.mockResolvedValueOnce({ ...view(), readProof: 'b'.repeat(64) }).mockResolvedValueOnce({ ...view(target, cleanedManagedMcpDraft(next)), readProof: 'd'.repeat(64) });
  render(<ManagedMcpField {...c.props} />); await edit(); await waitFor(() => expect(c.saved).toHaveBeenCalledWith('update', target.partId));
  expect(c.api.review).toHaveBeenCalledExactlyOnceWith('host', { target, revision: 'a'.repeat(64), readProof: 'b'.repeat(64), action: 'update', draft: next });
  expect(c.api.submit).toHaveBeenCalledOnce(); expect(c.busy).toHaveBeenLastCalledWith(false);
});
it.each(['create', 'fork'] as const)('never replays an uncertain %s, retaining its original GET-only outcome and literal draft', async action => {
  const selection = action === 'create' ? { projectId: 'project', agentId: 'agent' } : target, c = controller(selection);
  c.api.review.mockImplementationOnce(async () => admission(action, action === 'create' ? { name: next.name, description: '', content: { serverKey: 'new-mcp', transport: 'stdio', command: 'node' } } : old));
  c.api.submit.mockRejectedValueOnce(new Error('PRIVATE_NATIVE_OUTCOME'));
  render(<ManagedMcpField {...c.props} />); await screen.findByLabelText('MCP name'); await waitFor(() => expect(screen.getByLabelText('MCP name')).toBeEnabled());
  if (action === 'create') { fireEvent.change(screen.getByLabelText('MCP name'), { target: { value: next.name } }); fireEvent.change(screen.getByLabelText('Server key'), { target: { value: 'new-mcp' } }); fireEvent.change(screen.getByLabelText('Command'), { target: { value: 'node' } }); }
  fireEvent.click(screen.getByRole('button', { name: action === 'create' ? 'Create MCP server' : 'Make an agent copy' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Check its original outcome'); expect(c.api.review).toHaveBeenCalledOnce(); expect(c.api.submit).toHaveBeenCalledOnce();
  expect(screen.getByRole('button', { name: /read host MCP/i })).toBeDisabled(); expect(c.busy).toHaveBeenLastCalledWith(true);
  c.api.status.mockResolvedValueOnce({ ...receipt(selection, 'recorded'), result: { partId: 'recorded', complete: false, catalog: 'committed', metadata: 'unknown', selection: 'unknown' } });
  fireEvent.click(screen.getByRole('button', { name: 'Check original MCP outcome' })); await screen.findByText(/Some library, metadata or selection stages remain unconfirmed/);
  expect(c.api.status).toHaveBeenCalledExactlyOnceWith('host', selection, 'a'.repeat(36)); expect(c.api.submit).toHaveBeenCalledOnce(); expect(c.api.review).toHaveBeenCalledOnce();
  expect(screen.queryByText(/PRIVATE_NATIVE_OUTCOME/)).not.toBeInTheDocument();
});
it('retires an in-flight review with its originating human window before any submit', async () => {
  const c = controller(); let resolve!: (value: ManagedMcpAdmission) => void; c.api.review.mockReturnValueOnce(new Promise(r => { resolve = r; }));
  const ui = render(<ManagedMcpField {...c.props} />); await edit(); ui.rerender(<ManagedMcpField {...c.props} generation="retired" connected={false} />);
  await act(async () => resolve(admission())); expect(c.api.submit).not.toHaveBeenCalled(); expect(screen.queryByDisplayValue(next.description)).not.toBeInTheDocument();
});
it('keeps a native payload refusal editable with every literal MCP field intact and never submits', async () => {
  const c = controller(); c.api.review.mockRejectedValueOnce(new Error('managed_mcps_invalid_payload: PRIVATE_NATIVE_DETAILS'));
  render(<ManagedMcpField {...c.props} />); await edit();
  expect(await screen.findByRole('alert')).toHaveTextContent('Check its fields');
  expect(screen.getByLabelText('MCP description')).toHaveValue(next.description); expect(screen.getByLabelText('MCP description')).toBeEnabled();
  expect(c.api.submit).not.toHaveBeenCalled(); expect(screen.queryByText(/PRIVATE_NATIVE_DETAILS/)).not.toBeInTheDocument();
});
it('explains staging resource admission as busy, preserves the draft and performs no automatic retry', async () => {
  const c = controller(); c.api.review.mockRejectedValueOnce(new Error('managed_mcps_staging_busy'));
  render(<ManagedMcpField {...c.props} />); await edit();
  expect(await screen.findByRole('alert')).toHaveTextContent('cannot be staged right now'); expect(screen.getByLabelText('MCP description')).toHaveValue(next.description);
  expect(screen.getByRole('button', { name: 'Save MCP server' })).toBeEnabled(); expect(c.api.review).toHaveBeenCalledOnce(); expect(c.api.submit).not.toHaveBeenCalled();
});

it('keeps the required Clubhouse MCP read-only and offers no copy, as the native builder does', async () => {
  const { CLUBHOUSE_MCP_PART_ID, CLUBHOUSE_PART_ALWAYS_ON } = await import('../../../shared/managed-agents-types');
  const action = vi.fn();
  render(<RemoteMcpDraft source={{ ...view(), part: { ...view().part!, id: CLUBHOUSE_MCP_PART_ID, builtin: true } }} scopeId="required" active busy={false} onDirty={vi.fn()} onAction={action} />);
  expect(screen.getByText(CLUBHOUSE_PART_ALWAYS_ON)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Make an agent copy' })).not.toBeInTheDocument();
  expect(screen.getByLabelText('Command')).toBeDisabled(); expect(action).not.toHaveBeenCalled();
});

it('allows a human to save a description over 2000 characters without truncation', () => {
  const action = vi.fn(), description = 'd'.repeat(2001);
  render(<RemoteMcpDraft source={view()} scopeId="long-description" active busy={false} onDirty={vi.fn()} onAction={action} />);
  fireEvent.change(screen.getByLabelText('MCP description'), { target: { value: description } });
  fireEvent.click(screen.getByRole('button', { name: 'Save MCP server' }));
  expect(action).toHaveBeenCalledWith('update', { ...old, description });
});
