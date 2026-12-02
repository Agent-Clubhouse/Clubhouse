import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { RemoteAgentAppDefaults } from './RemoteAgentAppDefaults';
import { BUILTIN_PROVIDER_IDS } from '../../../shared/providers/descriptors';
import type { AgentAppDefaultsView, AppPreference } from '../../../shared/remote-agent-app-defaults';
const pref = <T,>(value: T): AppPreference<T> => ({ stored: { state: 'absent', source: 'missing' }, default: value, resolved: { state: 'resolved', value, source: 'default' }, effective: { state: 'unavailable', reason: 'host-cache-unobserved' } });
function fixture(): AgentAppDefaultsView {
  return { version: 1, state: 'recorded', scope: 'app', runningAgentsObserved: false, enabledProviders: pref(['claude-code']), chatEnabled: pref(true),
    providers: BUILTIN_PROVIDER_IDS.map(id => ({ id, hooks: pref(id === 'claude-code'), runtime: pref('chat') })), quickMode: pref('headless'), legacyQuickEnabled: { state: 'absent', source: 'field' }, access: pref('ask'), idleMinutes: pref(30), promptForName: pref(false) };
}
beforeEach(() => { window.clubhouse.annexClient.getAgentAppDefaults = vi.fn(async () => fixture()); });
it('renders distinct stored/default/next-start/effective evidence without controls or grants', async () => {
  const value = fixture(); value.enabledProviders.stored = { state: 'stored', value: [] }; value.enabledProviders.resolved = { state: 'resolved', value: [], source: 'stored' };
  value.idleMinutes.stored = { state: 'stored', value: 0 }; value.idleMinutes.resolved = { state: 'resolved', value: 0, source: 'stored' }; value.idleMinutes.effective = { state: 'observed', value: 60, source: 'host-cache' };
  value.quickMode.stored = { state: 'stored', value: 'structured' }; value.quickMode.resolved = { state: 'resolved', value: 'interactive', source: 'legacy' };
  vi.mocked(window.clubhouse.annexClient.getAgentAppDefaults).mockResolvedValue(value);
  render(<RemoteAgentAppDefaults host="host" name="Desk" />); await screen.findByRole('table');
  const idle = screen.getByRole('row', { name: /Idle timeout/ });
  expect(within(idle).getAllByRole('cell').map(cell => cell.textContent)).toEqual(['Never (0 minutes)', '30 minutes', 'Never (0 minutes) (stored)', '60 minutes (host-cache)']);
  const enabled = screen.getByRole('row', { name: /Enabled providers/ }); expect(enabled).toHaveTextContent('None'); expect(enabled).toHaveTextContent('Claude Code');
  expect(screen.getByRole('row', { name: /Quick mode/ })).toHaveTextContent('structured'); expect(screen.getByRole('row', { name: /Quick mode/ })).toHaveTextContent('interactive (legacy)');
  expect(screen.getByRole('row', { name: /Default Access/ })).toHaveTextContent('Unavailable (host cache not observed)');
  expect(screen.queryByRole('switch')).toBeNull(); expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.getByText(/These values grant no access/)).toBeInTheDocument();
});
it('does not render an unreadable selected preference as its default or Off', async () => {
  const value = fixture(); value.promptForName.stored = { state: 'unavailable', reason: 'unreadable' }; value.promptForName.resolved = { state: 'unavailable', reason: 'unreadable' };
  vi.mocked(window.clubhouse.annexClient.getAgentAppDefaults).mockResolvedValue(value);
  render(<RemoteAgentAppDefaults host="host" name="Desk" />); await screen.findByRole('table');
  expect(within(screen.getByRole('row', { name: /Prompt for session name/ })).getAllByRole('cell').map(cell => cell.textContent)).toEqual(['Unavailable (unreadable)', 'Off', 'Unavailable (unreadable)', 'Unavailable (host cache not observed)']);
});
it.each(['unavailable', 'older', 'malformed'])('keeps %s sources visibly unknown without local fallback', async kind => {
  if (kind === 'older') vi.mocked(window.clubhouse.annexClient.getAgentAppDefaults).mockRejectedValue(new Error('404 PRIVATE'));
  else vi.mocked(window.clubhouse.annexClient.getAgentAppDefaults).mockResolvedValue(kind === 'unavailable' ? { version: 1, state: 'unavailable', reason: 'changed' } : { private: 'PRIVATE' } as never);
  render(<RemoteAgentAppDefaults host="host" name="Desk" />); await waitFor(() => expect(screen.getByRole('status')).not.toHaveTextContent('Reading'));
  expect(screen.queryByRole('table')).toBeNull(); expect(document.body.textContent).not.toContain('PRIVATE');
});
it('discards late replies for another host and reloads only on explicit request', async () => {
  let release!: (v: AgentAppDefaultsView) => void;
  vi.mocked(window.clubhouse.annexClient.getAgentAppDefaults).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const view = render(<RemoteAgentAppDefaults host="a" name="A" />); view.rerender(<RemoteAgentAppDefaults host="b" name="B" />);
  await screen.findByRole('table', { name: 'Agent app preference evidence on B' }); await act(async () => release(fixture()));
  expect(screen.queryByRole('table', { name: 'Agent app preference evidence on A' })).toBeNull(); expect(window.clubhouse.annexClient.getAgentAppDefaults).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole('button', { name: 'Reload agent app defaults on B' })); await waitFor(() => expect(window.clubhouse.annexClient.getAgentAppDefaults).toHaveBeenCalledTimes(3));
});
