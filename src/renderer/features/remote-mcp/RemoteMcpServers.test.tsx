import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultRemoteMcpInput, type RemoteMcpServerView } from '../../../shared/remote-mcp';
import { RemoteMcpServers } from './RemoteMcpServers';

const view = (change: Partial<RemoteMcpServerView> = {}): RemoteMcpServerView => ({
  ...defaultRemoteMcpInput(), id: 's1', name: 'Tracker', url: 'https://example.com/mcp', status: 'not_connected', signingIn: false, toolCount: 0, allowedToolCount: 0, ...change,
});
let servers: RemoteMcpServerView[];
let changed: (agentId: string) => void;
const api = {
  list: vi.fn(async () => servers), save: vi.fn(async () => view()), remove: vi.fn(async () => {}), signIn: vi.fn(async () => view()),
  cancelSignIn: vi.fn(async () => {}), disconnect: vi.fn(async () => {}), onChanged: vi.fn((callback: (agentId: string) => void) => { changed = callback; return () => {}; }),
};

beforeEach(() => { servers = []; vi.clearAllMocks(); (window as unknown as { clubhouse: unknown }).clubhouse = { ...window.clubhouse, remoteMcp: api }; });
afterEach(cleanup);
async function open() {
  const shown = render(<RemoteMcpServers agentId="agent-1" agentName="web" />);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Add server' })).toBeInTheDocument());
  return shown;
}
const type = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const click = async (name: string) => { await act(async () => { fireEvent.click(screen.getByRole('button', { name })); }); };

describe('RemoteMcpServers', () => {
  it('adds a server with checking off', async () => {
    await open();
    await click('Add server');
    expect(screen.getByRole('switch', { name: 'Wake for new activity' })).toHaveAttribute('aria-checked', 'false');
    expect(screen.queryByTestId('remote-mcp-wake-fields')).not.toBeInTheDocument();
    type('Name', 'Tracker');
    type('Server address', 'https://example.com/api/mcp/1');
    await click('Save');
    expect(api.save).toHaveBeenCalledWith('agent-1', null, expect.objectContaining({ name: 'Tracker', url: 'https://example.com/api/mcp/1', toolAccess: 'all', wake: expect.objectContaining({ enabled: false }) }));
  });

  it('can limit the agent to read-only tools', async () => {
    await open();
    await click('Add server');
    const readOnly = screen.getByRole('switch', { name: 'Read-only tools only' });
    expect(readOnly).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText(/Codex runs them without asking you first/)).toBeInTheDocument();
    fireEvent.click(readOnly);
    type('Name', 'Tracker');
    type('Server address', 'https://example.com/api/mcp/1');
    await click('Save');
    expect(api.save).toHaveBeenCalledWith('agent-1', null, expect.objectContaining({ toolAccess: 'read' }));
  });

  it('says what to fix and saves nothing', async () => {
    await open();
    await click('Add server');
    type('Name', 'Tracker');
    type('Server address', 'http://example.com');
    await click('Save');
    expect(screen.getByRole('alert')).toHaveTextContent('must start with https://');
    expect(api.save).not.toHaveBeenCalled();
  });

  it('sets up both ways to check', async () => {
    servers = [view({ status: 'connected' })];
    await open();
    await click('Edit Tracker');
    fireEvent.click(screen.getByRole('switch', { name: 'Wake for new activity' }));
    type('Tool or event', 'list_unread');
    type('Arguments (optional)', '{"limit": 5}');
    await click('Save');
    expect(api.save).toHaveBeenLastCalledWith('agent-1', 's1', expect.objectContaining({ wake: { enabled: true, idleMinutes: 10, burstSeconds: 30, check: { mode: 'tool', tool: 'list_unread', args: { limit: 5 }, field: '' } } }));

    await click('Edit Tracker');
    fireEvent.click(screen.getByRole('switch', { name: 'Wake for new activity' }));
    type('How to check', 'endpoint');
    type('Address to check', 'https://other.example/unread');
    await click('Save');
    expect(screen.getByRole('alert')).toHaveTextContent('same site');
    type('Address to check', 'https://example.com/unread');
    type('Field to watch (optional)', 'unreadCount');
    await click('Save');
    expect(api.save).toHaveBeenLastCalledWith('agent-1', 's1', expect.objectContaining({ wake: expect.objectContaining({ check: { mode: 'endpoint', url: 'https://example.com/unread', method: 'GET', field: 'unreadCount' } }) }));
  });

  it.each([
    ['not_connected', 'Not connected', ['Sign in']],
    ['connected', 'Connected', ['Reconnect', 'Disconnect']],
    ['reconnect_needed', 'Reconnect needed', ['Reconnect', 'Disconnect']],
  ] as const)('shows %s with its actions', async (status, label, actions) => {
    servers = [view({ status, toolCount: 3, allowedToolCount: 2 })];
    await open();
    expect(screen.getByTestId('remote-mcp-status')).toHaveTextContent(label);
    for (const name of ['Sign in', 'Reconnect', 'Disconnect']) expect(!!screen.queryByRole('button', { name })).toBe((actions as readonly string[]).includes(name));
  });

  it('signs in, and follows changes from the app for this agent only', async () => {
    servers = [view()];
    await open();
    await click('Sign in');
    expect(api.signIn).toHaveBeenCalledWith('agent-1', 's1');
    servers = [view({ signingIn: true })];
    const reads = api.list.mock.calls.length;
    await act(async () => { changed('agent-2'); });
    expect(api.list).toHaveBeenCalledTimes(reads);
    await act(async () => { changed('agent-1'); });
    await click('Cancel sign-in');
    expect(api.cancelSignIn).toHaveBeenCalledWith('agent-1', 's1');
  });

  it('asks before removing', async () => {
    servers = [view({ status: 'connected' })];
    await open();
    await click('Remove Tracker');
    expect(api.remove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('confirm-destructive-confirm'));
    await waitFor(() => expect(api.remove).toHaveBeenCalledWith('agent-1', 's1'));
  });
});
