import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { RelationshipAdmission, RelationshipOutcome, RelationshipView } from '../../../../shared/remote-relationships';
import { RemoteRelationshipControls, clearRelationshipControlSessionsForTesting, type RelationshipControlPort } from './RemoteRelationshipControls';

const selection = { projectId: 'p1', agentId: 'a1' };
const view: RelationshipView = { version: 1, epoch: 'e', revision: 'rev1', readToken: 'original-host-read-token', selection, agentName: 'One', complete: true, unreadable: [],
  candidates: [{ id: 'a3', name: 'Three', projectId: 'p2' }],
  directions: [{ fromId: 'a1', toId: 'a2', fromName: 'One', toName: 'Two', sources: ['card_link', 'helper'],
    allow: ['get_status'], bound: true, editableTools: true, editableWake: false, removable: ['card_link'] }] };
let port: RelationshipControlPort;
let next: number;
const admission = (): RelationshipAdmission => ({ version: 1, epoch: 'e', id: `intent-${++next}`, expiresAt: 10000, token: 'opaque-host-admission' });
const props = () => ({ host: 'sat', hostName: 'Studio', selection, generation: 'g1', connected: true, port });
beforeEach(() => {
  clearRelationshipControlSessionsForTesting(); next = 0;
  port = { read: vi.fn(async () => structuredClone(view)), admit: vi.fn(async () => admission()),
    submit: vi.fn(async () => ({ state: 'completed', changed: true })), status: vi.fn(async () => ({ state: 'unknown' })) };
});
const loaded = async () => { await screen.findByText('Held by: Made in Connections, Helper.'); };

it('renders ownership and only the allocated personal source, with the normal removal confirmation', async () => {
  render(<RemoteRelationshipControls {...props()} />); await loaded();
  expect(screen.queryByRole('button', { name: 'Remove Helper' })).not.toBeInTheDocument();
  expect(screen.queryByLabelText('Wake it: One to Two')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Remove Made in Connections', exact: true }));
  expect(port.admit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Confirm remove Made in Connections' }));
  await screen.findByText('Host confirmed the change.');
  expect(port.admit).toHaveBeenCalledWith('sat', selection, view.readToken, { kind: 'remove-source', fromId: 'a1', toId: 'a2', source: 'card_link' });
  expect(port.submit).toHaveBeenCalledOnce();
});
it('prevents duplicate submissions before the first admission resolves', async () => {
  let finish!: (a: RelationshipAdmission) => void;
  vi.mocked(port.admit).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  render(<RemoteRelationshipControls {...props()} />); await loaded();
  const button = screen.getByRole('button', { name: 'Save tools: One to Two' });
  fireEvent.click(button); fireEvent.click(button);
  expect(port.admit).toHaveBeenCalledOnce(); expect(port.submit).not.toHaveBeenCalled();
  await act(async () => { finish(admission()); });
  await screen.findByText('Host confirmed the change.'); expect(port.submit).toHaveBeenCalledOnce();
});
it('sends no POST when the selected host changes after admission but before submission', async () => {
  let finish!: (a: RelationshipAdmission) => void;
  vi.mocked(port.admit).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const ui = render(<RemoteRelationshipControls {...props()} />); await loaded();
  fireEvent.click(screen.getByRole('button', { name: 'Save tools: One to Two' }));
  ui.rerender(<RemoteRelationshipControls {...props()} host="other" hostName="Laptop" />);
  await waitFor(() => expect(port.read).toHaveBeenCalledWith('other', selection));
  await act(async () => { finish(admission()); });
  expect(port.submit).not.toHaveBeenCalled();
  expect(screen.getByRole('region', { name: 'Manage connections on Laptop' })).toBeInTheDocument();
});
it('retains draft and unknown receipt after disconnect, then requires a separate new human submission', async () => {
  let finish!: (value: RelationshipOutcome) => void;
  vi.mocked(port.submit).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const ui = render(<RemoteRelationshipControls {...props()} />); await loaded();
  fireEvent.change(screen.getByRole('combobox', { name: 'Connection target' }), { target: { value: 'a3' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save tools: One to Two' }));
  await waitFor(() => expect(port.submit).toHaveBeenCalledOnce());
  const old = vi.mocked(port.submit).mock.calls[0][1];
  ui.rerender(<RemoteRelationshipControls {...props()} connected={false} generation="g2" />);
  await act(async () => { finish({ state: 'completed', changed: true }); });
  expect(screen.queryByText('Host confirmed the change.')).not.toBeInTheDocument();
  ui.rerender(<RemoteRelationshipControls {...props()} generation="g3" />); await loaded();
  expect(screen.getByRole('combobox', { name: 'Connection target' })).toHaveValue('a3');
  fireEvent.click(screen.getByRole('button', { name: 'Check original change status' }));
  await waitFor(() => expect(port.status).toHaveBeenCalledWith('sat', old));
  expect(port.submit).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: 'Review current host state for a separate change' }));
  await screen.findByText(/Current host state is shown/);
  expect(port.admit).toHaveBeenCalledOnce(); expect(port.submit).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: 'Save tools: One to Two' }));
  await waitFor(() => expect(port.submit).toHaveBeenCalledTimes(2));
  expect(vi.mocked(port.submit).mock.calls[1][1].id).not.toBe(old.id);
  expect(vi.mocked(port.submit).mock.calls.filter(([, a]) => a.id === old.id)).toHaveLength(1);
  expect(screen.getByRole('button', { name: 'Check earlier change 1 status' })).toBeInTheDocument();
});
it('reports host refusal before admission without a controller-local mutation or lost draft', async () => {
  vi.mocked(port.admit).mockRejectedValueOnce(new Error('stale host review'));
  render(<RemoteRelationshipControls {...props()} />); await loaded();
  fireEvent.change(screen.getByRole('combobox', { name: 'Connection target' }), { target: { value: 'a3' } });
  fireEvent.click(screen.getByRole('button', { name: 'Connect agents' }));
  await screen.findByRole('alert');
  expect(port.submit).not.toHaveBeenCalled();
  expect(screen.getByRole('combobox', { name: 'Connection target' })).toHaveValue('a3');
});
