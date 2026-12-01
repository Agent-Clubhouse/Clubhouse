import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { Agent } from '../../../../shared/types';
import type { RemoteAgentDetails, RemoteDetailsCard } from '../../../../shared/remote-agent-details';
import { useAnnexClientStore } from '../../../stores/annexClientStore';
import { RemoteConnectionsCard } from './RemoteConnectionsCard';
import { clearRelationshipControlSessionsForTesting } from './RemoteRelationshipControls';
const agent = { id: 'remote||sat||a1', projectId: 'remote||sat||p1', name: 'Remote', kind: 'durable', status: 'running' } as Agent;
const card: RemoteDetailsCard = { id: 'connections', title: 'Connections', state: 'ok', summary: 'Overview records', rows: [{ label: 'Overview', value: 'Selected host records' }], notes: [], omitted: 0, observedAt: 1 };
const details = { agentId: 'a1', connectionPages: 1, readAt: 1, cards: [card] } as RemoteAgentDetails;
const request = vi.fn();
const relationships = { relationshipView: vi.fn(), relationshipAdmit: vi.fn(), relationshipSubmit: vi.fn(), relationshipStatus: vi.fn() };
const relationshipView = (selection = { projectId: 'p1', agentId: 'a1' }) => ({ version: 1, epoch: 'epoch', revision: 'revision', readToken: 'signed-original-read',
  selection, agentName: 'Selected agent', directions: [], candidates: [{ id: 'b1', name: 'Other host agent', projectId: selection.projectId }], complete: true, unreadable: [] });
const show = (extra = {}) => render(<RemoteConnectionsCard agent={agent} details={details} status="ok" freshnessKey="run1" dispatcher={false} open onToggle={() => {}} {...extra} />);
beforeEach(() => {
  request.mockReset();
  clearRelationshipControlSessionsForTesting();
  Object.values(relationships).forEach(mock => mock.mockReset());
  relationships.relationshipView.mockImplementation(async (_host, selection) => relationshipView(selection));
  useAnnexClientStore.setState({ satellites: [{ id: 'sat', state: 'connected', snapshot: {} }] as never });
  Object.assign(window.clubhouse.annexClient, { agentDetails: request, ...relationships });
  request.mockImplementation(async (_host, _id, query) => ({ status: 'ok', value: { ...details, cards: [{ ...card, summary: 'Selected source page', rows: [{ label: query.offset ? 'Final helper' : 'First helper', value: 'Scoped source' }], connectionPage: { source: query.source, offset: query.offset ?? 0, projectOffset: query.projectOffset ?? 0, known: 9, complete: false, next: query.offset ? null : { offset: 8, projectOffset: 0 } } }] } }));
});
it('opens the real selected-host connection controls only after a human click and sends a reviewed new intent', async () => {
  relationships.relationshipAdmit.mockResolvedValue({ version: 1, epoch: 'epoch', id: 'new-human-intent', expiresAt: 1234, token: 'admitted' });
  relationships.relationshipSubmit.mockResolvedValue({ state: 'completed', changed: true });
  show(); expect(relationships.relationshipView).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Manage host connections' }));
  await screen.findByRole('option', { name: 'Other host agent' });
  expect(relationships.relationshipView).toHaveBeenCalledExactlyOnceWith('sat', { projectId: 'p1', agentId: 'a1' });
  expect(relationships.relationshipSubmit).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('Connection target'), { target: { value: 'b1' } });
  fireEvent.click(screen.getByRole('button', { name: 'Connect agents' }));
  await waitFor(() => expect(relationships.relationshipSubmit).toHaveBeenCalledTimes(1));
  expect(relationships.relationshipAdmit).toHaveBeenCalledWith('sat', { projectId: 'p1', agentId: 'a1' }, 'signed-original-read', expect.objectContaining({ kind: 'connect', targetId: 'b1', twoWay: true }));
  expect(relationships.relationshipSubmit).toHaveBeenCalledWith('sat', expect.objectContaining({ id: 'new-human-intent' }));
});
it('shows the selected old host update requirement without submitting or querying local relationships', async () => {
  relationships.relationshipView.mockRejectedValue(new Error('relationships_not_supported'));
  useAnnexClientStore.setState({ satellites: [{ id: 'sat', alias: 'Laptop', state: 'connected', snapshot: {} }] as never });
  show(); fireEvent.click(screen.getByRole('button', { name: 'Manage host connections' }));
  await screen.findByText('Update Laptop to manage its connections.');
  expect(relationships.relationshipAdmit).not.toHaveBeenCalled(); expect(relationships.relationshipSubmit).not.toHaveBeenCalled();
});
it('keeps same-name remote selections separate and withholds the first host late relationship view', async () => {
  let finish!: (value: unknown) => void;
  relationships.relationshipView.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const view = show(); fireEvent.click(screen.getByRole('button', { name: 'Manage host connections' }));
  await waitFor(() => expect(relationships.relationshipView).toHaveBeenCalledTimes(1));
  act(() => useAnnexClientStore.setState({ satellites: [{ id: 'other', state: 'connected', snapshot: {} }] as never }));
  const other = { ...agent, id: 'remote||other||a1', projectId: 'remote||other||p1' };
  view.rerender(<RemoteConnectionsCard agent={other} details={details} status="ok" freshnessKey="other-run" dispatcher={false} open onToggle={() => {}} />);
  await waitFor(() => expect(relationships.relationshipView).toHaveBeenLastCalledWith('other', { projectId: 'p1', agentId: 'a1' }));
  await act(async () => finish({ ...relationshipView(), candidates: [{ id: 'private', name: 'PRIVATE_OLD_HOST', projectId: 'p1' }] }));
  expect(screen.queryByText('PRIVATE_OLD_HOST')).not.toBeInTheDocument();
  expect(relationships.relationshipAdmit).not.toHaveBeenCalled(); expect(relationships.relationshipSubmit).not.toHaveBeenCalled();
});
it('shows the existing overview without probing, then reads and replaces bounded selected-source pages', async () => {
  show(); expect(screen.getByText('Selected host records')).toBeInTheDocument(); expect(request).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Helper relationships' })); await screen.findByText('First helper');
  expect(request).toHaveBeenCalledWith('sat', 'a1', { card: 'connections', source: 'helpers', offset: 0, projectOffset: 0 });
  fireEvent.click(screen.getByRole('button', { name: 'Next', exact: true })); await screen.findByText('Final helper');
  expect(screen.queryByText('First helper')).not.toBeInTheDocument(); expect(screen.getByText(/additional records may be unavailable/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Previous', exact: true })); await screen.findByText('First helper');
  fireEvent.click(screen.getByRole('button', { name: 'Saved switches' })); await waitFor(() => expect(request).toHaveBeenLastCalledWith('sat', 'a1', { card: 'connections', source: 'directions', offset: 0, projectOffset: 0 }));
});
it('withholds a delayed previous-source page and all prior evidence after denial, selection or offline transition', async () => {
  let finish!: (value: unknown) => void; request.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const view = show(); fireEvent.click(screen.getByRole('button', { name: 'Helper relationships' })); await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole('button', { name: 'Saved switches' })); await screen.findByText('First helper');
  await act(async () => finish({ status: 'ok', value: { ...details, cards: [{ ...card, rows: [{ label: 'PRIVATE_STALE_SOURCE', value: 'late' }], connectionPage: { source: 'helpers', offset: 0, projectOffset: 0, known: 1, complete: true, next: null } }] } }));
  expect(screen.queryByText('PRIVATE_STALE_SOURCE')).not.toBeInTheDocument();
  view.rerender(<RemoteConnectionsCard agent={agent} details={null} status="forbidden" freshnessKey="run1" dispatcher={false} open onToggle={() => {}} />);
  expect(screen.queryByText('First helper')).not.toBeInTheDocument(); expect(screen.getByTestId('details-card-connections')).toHaveTextContent('does not allow');
  act(() => useAnnexClientStore.setState({ satellites: [{ id: 'sat', state: 'disconnected' }] as never })); expect(screen.getByTestId('details-card-connections')).toHaveTextContent('Host offline');
});
it('does not query old hosts or malformed remote identities, while preserving authorized old-host overview', async () => {
  const view = show({ details: { ...details, connectionPages: undefined } }); expect(screen.getByText('Selected host records')).toBeInTheDocument(); expect(screen.getByText(/needs a host update|needs a host|host update/)).toBeInTheDocument(); expect(request).not.toHaveBeenCalled();
  view.rerender(<RemoteConnectionsCard agent={{ ...agent, id: 'a1' }} details={details} status="ok" freshnessKey="run1" dispatcher={false} open onToggle={() => {}} />);
  expect(screen.queryByText('Selected host records')).not.toBeInTheDocument(); expect(request).not.toHaveBeenCalled();
});
it('offers the canonical Dispatcher inventory independently of normal durable manual/helper sources', () => {
  show({ dispatcher: true }); expect(screen.getByRole('button', { name: 'Automatic agent connections' })).toBeInTheDocument(); expect(screen.queryByRole('button', { name: 'Helper relationships' })).not.toBeInTheDocument(); expect(screen.queryByRole('button', { name: 'Saved Dispatcher connections' })).not.toBeInTheDocument();
});
it('rejects a successful response for a different page instead of rendering its records', async () => {
  request.mockResolvedValue({ status: 'ok', value: { ...details, cards: [{ ...card, rows: [{ label: 'PRIVATE_WRONG_PAGE', value: 'wrong' }], connectionPage: { source: 'incoming', offset: 0, projectOffset: 0, known: 1, complete: true, next: null } }] } });
  show(); fireEvent.click(screen.getByRole('button', { name: 'Helper relationships' }));
  await waitFor(() => expect(request).toHaveBeenCalledTimes(1)); await act(async () => { await Promise.resolve(); });
  expect.soft(screen.queryByText('PRIVATE_WRONG_PAGE')).not.toBeInTheDocument();
  expect.soft(screen.getByTestId('details-card-connections')).toHaveTextContent('did not return the selected source page');
});

it('offers new saved-source views only when the admitted host explicitly advertises them', async () => {
  const view = show(); expect(screen.queryByRole('button', { name: 'Saved tool connections' })).not.toBeInTheDocument();
  view.rerender(<RemoteConnectionsCard agent={agent} details={{ ...details, connectionPageSources: ['tool-records'] }} status="ok" freshnessKey="run1" dispatcher={false} open onToggle={() => {}} />);
  expect(screen.queryByRole('button', { name: 'Outgoing connections' })).not.toBeInTheDocument(); fireEvent.click(screen.getByRole('button', { name: 'Saved tool connections' }));
  await waitFor(() => expect(request).toHaveBeenCalledWith('sat', 'a1', { card: 'connections', source: 'tool-records', offset: 0, projectOffset: 0 }));
});
it('offers only explicitly supported live Quick inventories and no durable source readers', async () => {
  show({ agent: { ...agent, kind: 'quick' }, details: { ...details, connectionPageSources: ['outgoing', 'incoming', 'directions', 'sources'] } });
  expect(screen.queryByRole('button', { name: 'Saved tool connections' })).not.toBeInTheDocument(); expect(screen.queryByRole('button', { name: 'Saved Dispatcher connections' })).not.toBeInTheDocument(); expect(screen.queryByRole('button', { name: 'Helper relationships' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Outgoing connections' })); await waitFor(() => expect(request).toHaveBeenCalledWith('sat', 'a1', { card: 'connections', source: 'outgoing', offset: 0, projectOffset: 0 }));
});
it.each([['canvas-records', 'Saved Canvas connections'], ['zone-records', 'Saved zone connections']] as const)('requires explicit capability and reads the bounded %s page on the selected host', async (source, label) => {
  const view = show(); expect(screen.queryByRole('button', { name: label })).not.toBeInTheDocument();
  view.rerender(<RemoteConnectionsCard agent={agent} details={{ ...details, connectionPageSources: [source] }} status="ok" freshnessKey="run1" dispatcher={false} open onToggle={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: label })); await screen.findByText('First helper'); expect(request).toHaveBeenCalledWith('sat', 'a1', { card: 'connections', source, offset: 0, projectOffset: 0 });
  fireEvent.click(screen.getByRole('button', { name: 'Next', exact: true })); await screen.findByText('Final helper'); expect(screen.queryByText('First helper')).not.toBeInTheDocument();
});
it('uses admitted host parent applicability even when cached snapshot helper metadata is absent', async () => {
  const view = show(); expect(screen.queryByRole('button', { name: 'Saved parent connection' })).not.toBeInTheDocument();
  view.rerender(<RemoteConnectionsCard agent={agent} details={{ ...details, connectionPageSources: ['helper-parent'] }} status="ok" freshnessKey="run1" dispatcher={false} open onToggle={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: 'Saved parent connection' })); await screen.findByText('First helper'); expect(request).toHaveBeenCalledWith('sat', 'a1', { card: 'connections', source: 'helper-parent', offset: 0, projectOffset: 0 });
});
it('offers the selected saved group registry page only with explicit host support', async () => {
  const view = show(); expect(screen.queryByRole('button', { name: 'Saved group membership' })).not.toBeInTheDocument();
  view.rerender(<RemoteConnectionsCard agent={agent} details={{ ...details, connectionPageSources: ['group-records'] }} status="ok" freshnessKey="run1" dispatcher={false} open onToggle={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: 'Saved group membership' })); await screen.findByText('First helper'); expect(request).toHaveBeenCalledWith('sat', 'a1', { card: 'connections', source: 'group-records', offset: 0, projectOffset: 0 });
});
it('withholds a declared independent page which omits its page-only envelope flag', async () => {
  request.mockResolvedValue({ status: 'ok', value: { ...details, connectionPageEnvelope: 1, cards: [{ ...card, rows: [{ label: 'PRIVATE_IGNORED_ENVELOPE', value: 'wrong' }], connectionPage: { source: 'helpers', offset: 0, projectOffset: 0, known: 1, complete: true, next: null } }] } });
  show(); fireEvent.click(screen.getByRole('button', { name: 'Helper relationships' })); await waitFor(() => expect(request).toHaveBeenCalledTimes(1)); await act(async () => { await Promise.resolve(); }); expect(screen.queryByText('PRIVATE_IGNORED_ENVELOPE')).not.toBeInTheDocument(); expect(screen.getByTestId('details-card-connections')).toHaveTextContent('did not return');
});
