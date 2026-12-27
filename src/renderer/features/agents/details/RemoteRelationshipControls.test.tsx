import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { StrictMode } from 'react';
import type { RelationshipAdmission, RelationshipOutcome, RelationshipView } from '../../../../shared/remote-relationships';
import { RemoteRelationshipControls, clearRelationshipControlSessionsForTesting } from './RemoteRelationshipControls';

const selection = { projectId: 'p1', agentId: 'a1' };
const view: RelationshipView = { version: 1, epoch: 'e', revision: 'rev1', readToken: 'original-host-read-token', selection, agentName: 'One', complete: true, unreadable: [],
  candidates: [{ id: 'a3', name: 'Three', projectId: 'p2' }],
  directions: [{ fromId: 'a1', toId: 'a2', fromName: 'One', toName: 'Two', sources: ['card_link', 'helper'],
    allow: ['get_status'], bound: true, editableTools: true, editableWake: false, removable: ['card_link'] }] };
type Annex = typeof window.clubhouse.annexClient;
let port: { read: Annex['relationshipView']; admit: Annex['relationshipAdmit']; submit: Annex['relationshipSubmit']; status: Annex['relationshipStatus'] };
let next: number;
const admission = (): RelationshipAdmission => ({ version: 1, epoch: 'e', id: `intent-${++next}`, expiresAt: 10000, token: 'opaque-host-admission' });
const props = () => ({ host: 'sat', hostName: 'Studio', selection, generation: 'g1', connected: true });
beforeEach(() => {
  clearRelationshipControlSessionsForTesting(); next = 0;
  port = { read: vi.fn(async () => structuredClone(view)), admit: vi.fn(async () => admission()),
    submit: vi.fn(async () => ({ state: 'completed', changed: true })), status: vi.fn(async () => ({ state: 'unknown' })) };
  Object.assign(window.clubhouse.annexClient, { relationshipView: port.read, relationshipAdmit: port.admit, relationshipSubmit: port.submit, relationshipStatus: port.status });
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
it('switches direction without submitting or changing the selected tools', async () => {
  render(<RemoteRelationshipControls {...props()} />); await loaded();
  const twoWay = screen.getByRole('switch', { name: 'Two-way' });
  expect(twoWay).toBeChecked();
  const outgoing = screen.getByRole('switch', { name: 'Send messages: new outgoing connection' });
  expect(outgoing).toBeChecked();
  fireEvent.click(outgoing);
  fireEvent.click(twoWay);
  expect(twoWay).not.toBeChecked();
  expect(screen.queryByRole('switch', { name: /new incoming connection/ })).toBeNull();
  expect(outgoing).not.toBeChecked();
  fireEvent.click(twoWay);
  expect(screen.getByRole('switch', { name: 'Send messages: new incoming connection' })).toBeChecked();
  expect(outgoing).not.toBeChecked();
  expect(port.admit).not.toHaveBeenCalled();
  expect(port.submit).not.toHaveBeenCalled();
});

it('stages a single direction permission and locks switches during admission', async () => {
  render(<RemoteRelationshipControls {...props()} />); await loaded();
  const send = screen.getByRole('switch', { name: 'Send messages: One to Two' });
  expect(send).not.toBeChecked();
  fireEvent.click(send);
  expect(send).toBeChecked();
  expect(port.admit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Save tools: One to Two' }));
  expect(send).toBeDisabled();
  expect(screen.getByRole('switch', { name: 'Two-way' })).toBeDisabled();
  await screen.findByText('Host confirmed the change.');
  expect(port.admit).toHaveBeenCalledExactlyOnceWith('sat', selection, view.readToken, {
    kind: 'set-tools', fromId: 'a1', toId: 'a2', allow: ['get_status', 'send_message'],
  });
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

it('retires the first strict-mode effect read permanently before its replacement can publish', async () => {
  let finish!: (value: RelationshipView) => void;
  vi.mocked(port.read).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  render(<StrictMode><RemoteRelationshipControls {...props()} /></StrictMode>); await loaded();
  expect(port.read).toHaveBeenCalledTimes(2);
  await act(async () => { finish({ ...structuredClone(view), agentName: 'PRIVATE_RETIRED_EFFECT' }); });
  expect(screen.queryByText(/PRIVATE_RETIRED_EFFECT/)).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Save tools: One to Two' })).toBeEnabled();
  expect(port.admit).not.toHaveBeenCalled(); expect(port.submit).not.toHaveBeenCalled();
});

it.each(['submit-success', 'submit-failure', 'readback-success', 'readback-failure'] as const)(
  'never revives %s from intent 1 across A→B→A or lets its finally clear intent 2', async stage => {
    let finishOld!: () => void, loseSecond!: () => void;
    let oldReadStarted = false;
    const old = new Promise<RelationshipOutcome>((resolve, reject) => {
      finishOld = () => stage === 'submit-failure' ? reject(new Error('old submission lost')) : resolve({ state: 'completed', changed: true });
    });
    const second = new Promise<RelationshipOutcome>((_resolve, reject) => { loseSecond = () => reject(new Error('intent 2 response lost')); });
    const delayedRead = new Promise<RelationshipView>((resolve, reject) => {
      if (stage.startsWith('readback')) finishOld = () => stage === 'readback-failure' ? reject(new Error('old readback lost'))
        : resolve({ ...structuredClone(view), agentName: 'PRIVATE_OLD_READBACK' });
    });
    let reads = 0;
    vi.mocked(port.read).mockImplementation(async () => {
      if (++reads === 2 && stage.startsWith('readback')) { oldReadStarted = true; return delayedRead; }
      return structuredClone(view);
    });
    vi.mocked(port.submit).mockImplementationOnce(() => stage.startsWith('readback') ? Promise.resolve({ state: 'completed', changed: true }) : old)
      .mockImplementationOnce(() => second);
    vi.mocked(port.status).mockResolvedValue({ state: 'completed', changed: true });
    const ui = render(<RemoteRelationshipControls {...props()} />); await loaded();
    fireEvent.change(screen.getByLabelText('Connection target'), { target: { value: 'a3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save tools: One to Two' }));
    await waitFor(() => expect(port.submit).toHaveBeenCalledTimes(1));
    const firstIntent = vi.mocked(port.submit).mock.calls[0][1];
    if (stage.startsWith('readback')) await waitFor(() => expect(oldReadStarted).toBe(true));

    // A returns with exactly the same host, selection and generation strings as before.
    ui.rerender(<RemoteRelationshipControls {...props()} host="other" hostName="Laptop" />);
    await waitFor(() => expect(port.read).toHaveBeenCalledWith('other', selection));
    ui.rerender(<RemoteRelationshipControls {...props()} />); await loaded();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Check original change status' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Check original change status' }));
    await waitFor(() => expect(port.status).toHaveBeenCalledExactlyOnceWith('sat', firstIntent));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Review current host state for a separate change' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Review current host state for a separate change' }));
    await screen.findByText(/Current host state is shown/);
    expect(port.submit).toHaveBeenCalledTimes(1); expect(port.admit).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Save tools: One to Two' }));
    await waitFor(() => expect(port.submit).toHaveBeenCalledTimes(2));
    const secondIntent = vi.mocked(port.submit).mock.calls[1][1]; expect(secondIntent.id).not.toBe(firstIntent.id);

    await act(async () => { finishOld(); });
    expect(screen.queryByText('Host confirmed the change.')).not.toBeInTheDocument();
    expect(screen.queryByText(/PRIVATE_OLD_READBACK/)).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check original change status' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Review current host state for a separate change' })).toBeDisabled();
    expect(port.submit).toHaveBeenCalledTimes(2);

    await act(async () => { loseSecond(); }); await screen.findByRole('alert');
    ui.unmount(); render(<RemoteRelationshipControls {...props()} />); await loaded();
    expect(screen.getByText(/original change has an unknown outcome/)).toBeInTheDocument();
    expect(screen.queryByText('Host confirmed the change.')).not.toBeInTheDocument();
    expect(screen.getByText('Earlier change 1: completed.')).toBeInTheDocument();
    expect(screen.getByLabelText('Connection target')).toHaveValue('a3');
    expect(port.submit).toHaveBeenCalledTimes(2); expect(port.admit).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: 'Check original change status' }));
    await screen.findByText('Host confirmed the change.');
    expect(port.status).toHaveBeenLastCalledWith('sat', secondIntent);
    expect(port.status).toHaveBeenCalledTimes(2); expect(port.submit).toHaveBeenCalledTimes(2);
    expect(vi.mocked(port.submit).mock.calls.map(([, receipt]) => receipt.id)).toEqual([firstIntent.id, secondIntent.id]);
  },
);
