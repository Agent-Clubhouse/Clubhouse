import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { AgentLaunchCatalogField } from './RemoteAgentLaunchCatalog';
const target = { projectId: 'project', agentId: 'agent' };
const data = { version: 1 as const, target, editable: false as const, wrapperConfigured: true, catalog: [{ id: 'ado', name: '<b>ADO</b>', description: 'Saved metadata', args: [{ name: '--org', required: true, description: 'Organization' }] }], defaultMcpIds: ['ado'], agentMcpIds: null, nextStartMcpIds: ['ado'] };
const props = { host: 'host', target, connected: true, generation: 'original' };
it('renders host metadata as text, distinguishes saved defaults, and exposes only a read button', async () => {
  const read = vi.fn(async () => data); render(<AgentLaunchCatalogField {...props} read={read} />);
  expect(await screen.findByText('<b>ADO</b>')).toBeInTheDocument(); expect(document.querySelector('b')).toBeNull();
  expect(screen.getByText('Agent selection: Follows project defaults')).toBeInTheDocument();
  expect(screen.getByText(/--org.*required/)).toBeInTheDocument(); expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  expect(screen.getAllByRole('button')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'Read current launch catalog' })); await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
});
it('shows explicit empty selection without substituting project defaults', async () => {
  render(<AgentLaunchCatalogField {...props} read={async () => ({ ...data, agentMcpIds: [], nextStartMcpIds: [] })} />);
  expect(await screen.findByText('Agent selection: None (explicit selection)')).toBeInTheDocument();
});
it.each(['malformed', 'old-host'] as const)('fails closed for %s without private error text or cached metadata', async kind => {
  render(<AgentLaunchCatalogField {...props} read={async () => { if (kind === 'old-host') throw new Error('PRIVATE_NATIVE_PATH'); return { ...data, editable: true } as never; }} />);
  expect(await screen.findByRole('alert')).toHaveTextContent('No defaults have been substituted'); expect(document.body).not.toHaveTextContent('PRIVATE_NATIVE_PATH'); expect(screen.queryByText('<b>ADO</b>')).not.toBeInTheDocument();
});
it.each(['selection', 'pairing', 'disconnect', 'unmount'] as const)('discards late host metadata after %s', async kind => {
  let finish!: (v: typeof data) => void;
  const read = vi.fn(() => new Promise<typeof data>(r => { finish = r; }));
  const view = render(<AgentLaunchCatalogField {...props} read={read} />);
  const original = finish;
  if (kind === 'unmount') view.unmount();
  else view.rerender(<AgentLaunchCatalogField {...props} read={read} {...(kind === 'selection' ? { target: { ...target, agentId: 'other' } } : kind === 'pairing' ? { generation: 'renewed' } : { connected: false })} />);
  await act(async () => { original(data); }); expect(screen.queryByText('<b>ADO</b>')).not.toBeInTheDocument();
});
