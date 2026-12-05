import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { emptyUsageTotals } from '../../../shared/dispatcher-usage';
import { RemoteHostControls } from './RemoteHostControls';
import { remoteCommand, remoteRead } from '../../services/remote-commands';
import { useAnnexClientStore } from '../../stores/annexClientStore';

vi.mock('../../services/remote-commands', () => ({ remoteCommand: vi.fn(), remoteRead: vi.fn() }));
const dispatcher = () => ({
  agentId: 'host-dispatcher', behavior: { value: 'standard', choices: [{ id: 'standard', label: 'Standard' }] },
  identity: { name: { value: 'Host Dispatcher', maxLength: 80 }, color: { value: 'blue' }, emoji: { value: null } },
  personality: { value: { preset: 'custom', text: 'Keep custom host text.' }, maxLength: 4000 },
  models: { byHand: false, note: 'Model note', roles: [{ id: 'chat', label: 'Talking with you', pick: { provider: 'codex-cli', model: 'host-model', effort: null, contextWindow: null } }] },
  usage: { day: '2026-12-02', conversations: { ...emptyUsageTotals(), turns: 3, input: 1200 }, background: emptyUsageTotals() },
  clearChat: { expectedState: 'clear-token' }, forgetEverything: { expectedState: 'forget-token' },
});
const routing = () => ({ revision: 'revision-1', auto: { scopes: { app: { value: false, editable: true } } }, copilotAuto: true, providers: {
  'codex-cli': { autoEligible: true, cells: { medium: { editable: true, effective: { model: 'host-model', effort: null } } }, choices: { models: [{ id: 'host-model', label: 'Host model', efforts: ['high'] }, { id: 'other-model', label: 'Other model', efforts: [] }] } },
} });
const withRules = (id = 'host-rule') => ({ ...routing(), serverTime: '2026-12-03T12:00:00.000Z', autoRules: { editable: true, rules: [{
  id, provider: 'codex-cli', startMs: Date.parse('2026-12-03T11:00:00Z'), endMs: Date.parse('2026-12-03T13:00:00Z'), createdAtMs: 0, zone: 'America/Los_Angeles',
}] } });
const withBudget = () => ({ ...routing(), serverTime: '2026-12-03T12:00:00.000Z', autoBudget: { invalid: false, policy: {
  version: 1, enabled: true, reserves: { 'claude-code': 30, 'codex-cli': 0 },
} }, providers: { 'codex-cli': { ...routing().providers['codex-cli'], enabled: true, available: false, autoCandidate: false } } });
const update = { state: 'ready', currentVersion: '1', availableVersion: '2', reason: null, downloadProgress: 100, request: null };
function open() { render(<RemoteHostControls satelliteId="host" />); fireEvent.click(screen.getByRole('button', { name: 'Settings on Office' })); }

beforeEach(() => {
  vi.clearAllMocks();
  useAnnexClientStore.setState({ satellites: [{ id: 'host', alias: 'Office', state: 'connected', snapshot: { dispatcher: { enabled: true } } } as never] });
  vi.mocked(remoteRead).mockImplementation(async (_id, resource) => (resource === 'dispatcher-settings' ? dispatcher() : routing()) as never);
});

describe('remote host controls', () => {
  it('labels an unavailable or missing remote target without a local fallback', () => {
    useAnnexClientStore.setState(state => ({ satellites: state.satellites.map(s => ({ ...s, state: 'disconnected' as const })) }));
    const view = render(<RemoteHostControls satelliteId="host" />);
    expect(screen.getByRole('button', { name: 'Settings on Office (unavailable)' })).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('remote-host-controls'));
    expect(screen.getByRole('dialog', { name: 'Office settings' })).toBeInTheDocument();
    expect(remoteRead).not.toHaveBeenCalled(); expect(remoteCommand).not.toHaveBeenCalled();
    view.unmount();
    useAnnexClientStore.setState({ satellites: [] });
    render(<RemoteHostControls satelliteId="missing" />);
    expect(screen.getByRole('button', { name: 'Remote computer unavailable' })).toBeDisabled();
    expect(remoteRead).not.toHaveBeenCalled();
  });

  it('updates the entry target while retaining the open modal target and unsaved draft', async () => {
    useAnnexClientStore.setState(state => ({ satellites: [...state.satellites, { ...state.satellites[0], id: 'lab', alias: 'Lab' }] }));
    const view = render(<RemoteHostControls satelliteId="host" />);
    fireEvent.click(screen.getByTestId('remote-host-controls'));
    const name = await screen.findByRole('textbox', { name: 'Dispatcher name' });
    fireEvent.change(name, { target: { value: 'Unsaved Office draft' } });
    view.rerender(<RemoteHostControls satelliteId="lab" />);
    expect(screen.getByTestId('remote-host-controls')).toHaveAccessibleName('Settings on Lab');
    expect(screen.getByRole('dialog', { name: 'Office settings' })).toBeInTheDocument();
    expect(name).toHaveValue('Unsaved Office draft');
    expect(vi.mocked(remoteRead).mock.calls.every(([id]) => id === 'host')).toBe(true);
    expect(remoteCommand).not.toHaveBeenCalled();
  });

  it('uses the existing selected-host settings read for usage without local usage reads or commands', async () => {
    const local = vi.spyOn(window.clubhouse.dispatcher, 'getUsage');
    open(); await screen.findByRole('table', { name: 'Dispatcher usage on Office' });
    expect(screen.getByText('3 turns, 1.2K tokens in and 0 out')).toBeInTheDocument();
    expect(remoteRead).toHaveBeenCalledWith('host', 'dispatcher-settings'); expect(remoteCommand).not.toHaveBeenCalled(); expect(local).not.toHaveBeenCalled();
  });
  it('hides the previous usage after a connection generation changes until a fresh explicit read', async () => {
    open(); await screen.findByRole('table', { name: 'Dispatcher usage on Office' });
    act(() => useAnnexClientStore.setState(state => ({ satellites: state.satellites.map(s => ({ ...s, connectionGeneration: 2 })) })));
    expect(screen.queryByRole('table', { name: 'Dispatcher usage on Office' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh host settings' })); await screen.findByRole('table', { name: 'Dispatcher usage on Office' });
  });
  it('does not resurrect a usage observation when pairing state returns to the same values', async () => {
    open(); await screen.findByRole('table', { name: 'Dispatcher usage on Office' });
    act(() => useAnnexClientStore.setState(state => ({ satellites: state.satellites.map(s => ({ ...s, needsPairing: true })) })));
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    act(() => useAnnexClientStore.setState(state => ({ satellites: state.satellites.map(s => ({ ...s, needsPairing: false })) })));
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh host settings' })); await screen.findByRole('table', { name: 'Dispatcher usage on Office' });
  });
  it('withholds late usage from a retired connection and does not display it after reconnect', async () => {
    let release!: (value: unknown) => void;
    vi.mocked(remoteRead).mockImplementation((_host, resource) => resource === 'dispatcher-settings' ? new Promise(resolve => { release = resolve; }) : Promise.resolve(routing()));
    open(); await waitFor(() => expect(release).toBeTypeOf('function'));
    act(() => useAnnexClientStore.setState(state => ({ satellites: state.satellites.map(s => ({ ...s, connectionGeneration: 5, state: 'disconnected' as const })) })));
    await act(async () => { release(dispatcher()); }); expect(screen.queryByRole('table')).not.toBeInTheDocument();
    act(() => useAnnexClientStore.setState(state => ({ satellites: state.satellites.map(s => ({ ...s, state: 'connected' as const })) })));
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });
  it('keeps the latest explicit read when an older settings response arrives afterwards', async () => {
    const reads: Array<(value: unknown) => void> = [];
    vi.mocked(remoteRead).mockImplementation((_host, resource) => resource === 'dispatcher-settings' ? new Promise(resolve => { reads.push(resolve); }) : Promise.resolve(routing()));
    open(); await waitFor(() => expect(reads).toHaveLength(1)); fireEvent.click(screen.getByRole('button', { name: 'Refresh host settings' })); await waitFor(() => expect(reads).toHaveLength(2));
    await act(async () => { reads[1]({ ...dispatcher(), usage: { ...dispatcher().usage, day: '2026-12-03' } }); });
    await screen.findByText('Host day on Office: 2026-12-03. From the latest settings read.');
    await act(async () => { reads[0](dispatcher()); }); expect(screen.queryByText(/Host day on Office: 2026-12-02/)).not.toBeInTheDocument();
  });
  it('shows usage, quota, scheduled rules and saved budget together from two GETs and hides all four across pairing renewal', async () => {
    const helpers = withRules();
    vi.mocked(remoteRead).mockImplementation(async (_id, resource) => (resource === 'dispatcher-settings' ? dispatcher() : {
      ...helpers, autoBudget: withBudget().autoBudget, providers: { 'codex-cli': { ...helpers.providers['codex-cli'], ...withBudget().providers['codex-cli'], quota: {
        state: 'known', source: 'cli_query', asOf: helpers.serverTime, weekly: { usedPercent: 42, resetsAt: null },
      } } },
    }) as never);
    open();
    await screen.findByRole('table', { name: 'Scheduled provider preferences on Office' });
    expect(screen.getByRole('table', { name: 'Dispatcher usage on Office' })).toBeInTheDocument();
    expect(screen.getByRole('table', { name: 'Helper provider quota on Office' })).toHaveTextContent('42% used');
    expect(screen.getByRole('table', { name: 'Auto budget and providers on Office' })).toHaveTextContent('30% (saved)');
    expect(screen.getAllByRole('table')).toHaveLength(4);
    expect(remoteRead).toHaveBeenCalledTimes(2);
    const original = useAnnexClientStore.getState().satellites;
    act(() => useAnnexClientStore.setState({ satellites: original.map(s => ({ ...s, needsPairing: true })) }));
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    act(() => useAnnexClientStore.setState({ satellites: original }));
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh host settings' }));
    await screen.findByRole('table', { name: 'Scheduled provider preferences on Office' });
    expect(screen.getAllByRole('table')).toHaveLength(4);
    expect(remoteRead).toHaveBeenCalledTimes(4);
    expect(remoteCommand).not.toHaveBeenCalled();
  });

  it('projects quota from the existing helper GET without extra calls or writes, and withholds it after connection renewal', async () => {
    vi.mocked(remoteRead).mockImplementation(async (_id, resource) => (resource === 'dispatcher-settings' ? dispatcher() : {
      ...routing(), serverTime: '2026-12-02T12:00:00Z', providers: { 'codex-cli': { ...routing().providers['codex-cli'], quota: {
        state: 'known', source: 'cli_query', asOf: '2026-12-02T11:59:00Z', weekly: { usedPercent: 42, resetsAt: null },
      } } },
    }) as never);
    open();
    expect(await screen.findByText('42% used')).toBeInTheDocument();
    expect(remoteRead).toHaveBeenCalledTimes(2);
    expect(remoteCommand).not.toHaveBeenCalled();
    const original = useAnnexClientStore.getState().satellites;
    act(() => useAnnexClientStore.setState({ satellites: original.map(satellite => ({ ...satellite, connectionGeneration: 2 })) }));
    expect(screen.queryByRole('table', { name: 'Helper provider quota on Office' })).not.toBeInTheDocument();
    act(() => useAnnexClientStore.setState({ satellites: original }));
    expect(screen.queryByText('42% used')).not.toBeInTheDocument();
    expect(remoteRead).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh host settings' }));
    expect(await screen.findByText('42% used')).toBeInTheDocument();
    expect(remoteRead).toHaveBeenCalledTimes(4);
    expect(remoteCommand).not.toHaveBeenCalled();
  });

  it('shows saved scheduled preferences from the existing host GET and invalidates them across renewal and ABA', async () => {
    vi.mocked(remoteRead).mockImplementation(async (_id, resource) => (resource === 'dispatcher-settings' ? dispatcher() : withRules()) as never);
    open();
    expect(await screen.findByRole('table', { name: 'Scheduled provider preferences on Office' })).toBeInTheDocument();
    expect(remoteRead).toHaveBeenCalledTimes(2);
    expect(remoteRead).toHaveBeenCalledWith('host', 'helper-routing');
    expect(remoteCommand).not.toHaveBeenCalled();
    const original = useAnnexClientStore.getState().satellites;
    act(() => useAnnexClientStore.setState({ satellites: original.map(s => ({ ...s, connectionGeneration: 2 })) }));
    expect(screen.queryByRole('table', { name: 'Scheduled provider preferences on Office' })).not.toBeInTheDocument();
    act(() => useAnnexClientStore.setState({ satellites: original }));
    expect(screen.queryByRole('table', { name: 'Scheduled provider preferences on Office' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh host settings' }));
    expect(await screen.findByText('host-rule')).toBeInTheDocument();
    expect(remoteRead).toHaveBeenCalledTimes(4);
    expect(remoteCommand).not.toHaveBeenCalled();
  });

  it('does not resurrect scheduled rules when pairing state returns to its original value', async () => {
    vi.mocked(remoteRead).mockImplementation(async (_id, resource) => (resource === 'dispatcher-settings' ? dispatcher() : withRules()) as never);
    open(); await screen.findByText('host-rule');
    act(() => useAnnexClientStore.setState(state => ({ satellites: state.satellites.map(s => ({ ...s, needsPairing: true })) })));
    expect(screen.queryByText('host-rule')).not.toBeInTheDocument();
    act(() => useAnnexClientStore.setState(state => ({ satellites: state.satellites.map(s => ({ ...s, needsPairing: false })) })));
    expect(screen.queryByText('host-rule')).not.toBeInTheDocument();
    expect(remoteRead).toHaveBeenCalledTimes(2);
  });

  it('withholds a retired helper read and keeps the newest rule snapshot when an old response arrives later', async () => {
    const reads: Array<(value: unknown) => void> = [];
    vi.mocked(remoteRead).mockImplementation((_id, resource) => resource === 'helper-routing' ? new Promise(resolve => reads.push(resolve)) : Promise.resolve(dispatcher()));
    open(); await waitFor(() => expect(reads).toHaveLength(1));
    act(() => useAnnexClientStore.setState(state => ({ satellites: state.satellites.map(s => ({ ...s, connectionGeneration: 2 })) })));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh host settings' }));
    await waitFor(() => expect(reads).toHaveLength(2));
    await act(async () => reads[1](withRules('new-rule')));
    expect(await screen.findByText('new-rule')).toBeInTheDocument();
    await act(async () => reads[0](withRules('retired-rule')));
    expect(screen.queryByText('retired-rule')).not.toBeInTheDocument();
    expect(screen.getByText('new-rule')).toBeInTheDocument();
  });

  it('clears rule evidence on refresh and leaves it unavailable after a rejected GET', async () => {
    vi.mocked(remoteRead).mockImplementation(async (_id, resource) => (resource === 'dispatcher-settings' ? dispatcher() : withRules()) as never);
    open(); await screen.findByText('host-rule');
    vi.mocked(remoteRead).mockImplementation(async (_id, resource) => { if (resource === 'helper-routing') throw new Error('Host read refused'); return dispatcher() as never; });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh host settings' }));
    expect(screen.queryByText('host-rule')).not.toBeInTheDocument();
    expect(await screen.findByText('Host read refused')).toBeInTheDocument();
    expect(screen.getByText(/Scheduled provider preferences are unavailable/)).toBeInTheDocument();
    expect(remoteCommand).not.toHaveBeenCalled();
  });

  it('shows saved Auto budget and provider flags from the existing helper GET with no additional requests or commands', async () => {
    vi.mocked(remoteRead).mockImplementation(async (_id, resource) => (resource === 'dispatcher-settings' ? dispatcher() : withBudget()) as never);
    open();
    expect(await screen.findByRole('table', { name: 'Auto budget and providers on Office' })).toHaveTextContent('0% (saved)');
    expect(screen.getByText('30% (saved)')).toBeInTheDocument();
    expect(remoteRead).toHaveBeenCalledTimes(2);
    expect(remoteCommand).not.toHaveBeenCalled();
    const original = useAnnexClientStore.getState().satellites;
    act(() => useAnnexClientStore.setState({ satellites: original.map(s => ({ ...s, connectionGeneration: 3 })) }));
    expect(screen.queryByRole('table', { name: 'Auto budget and providers on Office' })).not.toBeInTheDocument();
    act(() => useAnnexClientStore.setState({ satellites: original }));
    expect(screen.queryByRole('table', { name: 'Auto budget and providers on Office' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh host settings' }));
    expect(await screen.findByText('30% (saved)')).toBeInTheDocument();
    expect(remoteRead).toHaveBeenCalledTimes(4);
    expect(remoteCommand).not.toHaveBeenCalled();
  });

  it('keeps the newest budget observation and discards a late response from retired pairing', async () => {
    const reads: Array<(value: unknown) => void> = [];
    vi.mocked(remoteRead).mockImplementation((_id, resource) => resource === 'helper-routing' ? new Promise(resolve => reads.push(resolve)) : Promise.resolve(dispatcher()));
    open(); await waitFor(() => expect(reads).toHaveLength(1));
    act(() => useAnnexClientStore.setState(state => ({ satellites: state.satellites.map(s => ({ ...s, needsPairing: true })) })));
    act(() => useAnnexClientStore.setState(state => ({ satellites: state.satellites.map(s => ({ ...s, needsPairing: false })) })));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh host settings' }));
    await waitFor(() => expect(reads).toHaveLength(2));
    await act(async () => reads[1](withBudget()));
    expect(await screen.findByText('30% (saved)')).toBeInTheDocument();
    const older = withBudget(); older.autoBudget.policy.reserves['claude-code'] = 80;
    await act(async () => reads[0](older));
    expect(screen.queryByText('80% (saved)')).not.toBeInTheDocument();
    expect(screen.getByText('30% (saved)')).toBeInTheDocument();
  });

  it('clears budget evidence before refresh and leaves it unavailable when the host refuses', async () => {
    vi.mocked(remoteRead).mockImplementation(async (_id, resource) => (resource === 'dispatcher-settings' ? dispatcher() : withBudget()) as never);
    open(); await screen.findByText('30% (saved)');
    vi.mocked(remoteRead).mockImplementation(async (_id, resource) => { if (resource === 'helper-routing') throw new Error('Budget read refused'); return dispatcher() as never; });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh host settings' }));
    expect(screen.queryByText('30% (saved)')).not.toBeInTheDocument();
    expect(await screen.findByText('Budget read refused')).toBeInTheDocument();
    expect(screen.getByText(/Auto budget and provider settings are unavailable/)).toBeInTheDocument();
    expect(remoteCommand).not.toHaveBeenCalled();
  });

  it('opens only after a person chooses settings, reads the selected host, and retains a refused draft before a successful save', async () => {
    render(<RemoteHostControls satelliteId="host" />);
    expect(remoteRead).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Settings on Office' }));
    const name = await screen.findByRole('textbox', { name: 'Dispatcher name' });
    expect(name).toHaveValue('Host Dispatcher');
    expect(screen.getByRole('textbox', { name: 'Dispatcher personality' })).toHaveValue('Keep custom host text.');
    expect(remoteRead).toHaveBeenCalledWith('host', 'dispatcher-settings');
    vi.mocked(remoteCommand).mockRejectedValueOnce(new Error('Host refuses stale settings')).mockResolvedValueOnce({ ...dispatcher(), identity: { ...dispatcher().identity, name: { value: 'Changed', maxLength: 80 } } });
    fireEvent.change(name, { target: { value: 'Changed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Dispatcher settings' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Host refuses stale settings');
    expect(name).toHaveValue('Changed');
    expect(screen.queryByText('Host confirmed the Dispatcher settings.')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save Dispatcher settings' }));
    expect(await screen.findByText('Host confirmed the Dispatcher settings.')).toBeInTheDocument();
    expect(remoteCommand).toHaveBeenLastCalledWith('host', { type: 'dispatcher.update', name: 'Changed' });
  });

  it('keeps host read failures visible without an editable local settings form', async () => {
    vi.mocked(remoteRead).mockRejectedValue(new Error('Read forbidden by host'));
    open();
    expect((await screen.findAllByText('Read forbidden by host')).length).toBe(2);
    expect(screen.queryByRole('textbox', { name: 'Dispatcher name' })).not.toBeInTheDocument();
  });

  it.each(['dispatcher', 'routing'])('treats malformed nested %s reads as unavailable without mounting broken controls', async (kind) => {
    vi.mocked(remoteRead).mockImplementation(async (_id, resource) => {
      if (kind === 'dispatcher' && resource === 'dispatcher-settings') return { ...dispatcher(), models: { byHand: true, roles: [{ id: 'chat' }] } } as never;
      if (kind === 'routing' && resource === 'helper-routing') return { ...routing(), providers: { broken: { autoEligible: true, cells: null, choices: { models: [{ id: 'm', efforts: null }] } } } } as never;
      return (resource === 'dispatcher-settings' ? dispatcher() : routing()) as never;
    });
    open();
    expect(await screen.findByText(kind === 'dispatcher' ? 'The host did not share editable Dispatcher settings.' : 'The host did not share editable helper presets.')).toBeInTheDocument();
    expect(screen.queryByRole(kind === 'dispatcher' ? 'textbox' : 'combobox', { name: kind === 'dispatcher' ? 'Dispatcher name' : 'Helper CLI' })).not.toBeInTheDocument();
  });

  it('waits for enable receipts, keeps refusal visible, then loads the host setup', async () => {
    useAnnexClientStore.setState({ satellites: [{ id: 'host', alias: 'Office', state: 'connected', snapshot: { dispatcher: { enabled: false } } } as never] });
    vi.mocked(remoteRead).mockImplementation(async (_id, resource) => { if (resource === 'dispatcher-settings') throw new Error('dispatcher_off'); return routing() as never; });
    open();
    await screen.findByText('dispatcher_off');
    vi.mocked(remoteCommand).mockRejectedValueOnce(new Error('Host layout unavailable')).mockResolvedValueOnce({ enabled: true });
    fireEvent.click(screen.getByRole('button', { name: 'Turn on Dispatcher' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Host layout unavailable');
    expect(screen.getByRole('button', { name: 'Turn on Dispatcher' })).toBeInTheDocument();
    vi.mocked(remoteRead).mockImplementation(async (_id, resource) => (resource === 'dispatcher-settings' ? dispatcher() : routing()) as never);
    fireEvent.click(screen.getByRole('button', { name: 'Turn on Dispatcher' }));
    expect(await screen.findByRole('textbox', { name: 'Dispatcher name' })).toHaveValue('Host Dispatcher');
    expect(remoteCommand).toHaveBeenLastCalledWith('host', { type: 'dispatcher.setEnabled', enabled: true });
  });

  it.each(['Clear chat', 'Forget everything'])('confirms %s using host state and shows rejection before success', async (label) => {
    open();
    await screen.findByRole('textbox', { name: 'Dispatcher name' });
    vi.mocked(remoteCommand).mockRejectedValueOnce(new Error('Host state changed')).mockResolvedValueOnce({ cleared: true });
    fireEvent.click(screen.getByRole('button', { name: label }));
    expect(remoteCommand).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('confirm-destructive-confirm'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Host state changed');
    fireEvent.click(screen.getByRole('button', { name: label }));
    fireEvent.click(screen.getByTestId('confirm-destructive-confirm'));
    await waitFor(() => expect(remoteCommand).toHaveBeenCalledTimes(2));
    expect(remoteCommand).toHaveBeenLastCalledWith('host', { type: label === 'Clear chat' ? 'dispatcher.clearChat' : 'dispatcher.forgetEverything', expectedState: label === 'Clear chat' ? 'clear-token' : 'forget-token' });
    expect(await screen.findByText(label === 'Clear chat' ? 'Host confirmed the chat was cleared.' : 'Host confirmed its memory was forgotten.')).toBeInTheDocument();
  });

  it('offers only Forget everything while the host Dispatcher is off, behind the same confirmation (#4663)', async () => {
    useAnnexClientStore.setState({ satellites: [{ id: 'host', alias: 'Office', state: 'connected', snapshot: { dispatcher: { enabled: false } } } as never] });
    vi.mocked(remoteRead).mockImplementation(async (_id, resource) => (resource === 'dispatcher-settings' ? { error: 'dispatcher_off', forgetEverything: { expectedState: 'off-forget-token' } } : routing()) as never);
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Forget everything' }));
    expect(screen.queryByRole('button', { name: 'Clear chat' })).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'Dispatcher name' })).not.toBeInTheDocument();
    // Nothing is sent until the person confirms; cancelling sends nothing.
    expect(remoteCommand).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('confirm-destructive-cancel'));
    expect(remoteCommand).not.toHaveBeenCalled();
    vi.mocked(remoteCommand).mockResolvedValueOnce({ removed: 1, heldNews: 0 });
    fireEvent.click(screen.getByRole('button', { name: 'Forget everything' }));
    fireEvent.click(screen.getByTestId('confirm-destructive-confirm'));
    await waitFor(() => expect(remoteCommand).toHaveBeenCalledTimes(1));
    expect(remoteCommand).toHaveBeenCalledWith('host', { type: 'dispatcher.forgetEverything', expectedState: 'off-forget-token' });
    expect(await screen.findByText('Host confirmed its memory was forgotten.')).toBeInTheDocument();
  });

  it('offers nothing to forget while off when the host gives no confirmation or never created its Dispatcher', async () => {
    useAnnexClientStore.setState({ satellites: [{ id: 'host', alias: 'Office', state: 'connected', snapshot: { dispatcher: { enabled: false } } } as never] });
    vi.mocked(remoteRead).mockImplementation(async (_id, resource) => (resource === 'dispatcher-settings' ? { error: 'dispatcher_off', forgetEverything: { expectedState: null } } : routing()) as never);
    const view = render(<RemoteHostControls satelliteId="host" />); fireEvent.click(screen.getByRole('button', { name: 'Settings on Office' }));
    expect(await screen.findByRole('button', { name: 'Forget everything' })).toBeDisabled();
    view.unmount();
    vi.mocked(remoteRead).mockImplementation(async (_id, resource) => (resource === 'dispatcher-settings' ? { error: 'dispatcher_off' } : routing()) as never);
    open();
    await screen.findByRole('button', { name: 'Turn on Dispatcher' });
    await waitFor(() => expect(remoteRead).toHaveBeenCalledWith('host', 'helper-routing'));
    expect(screen.queryByRole('button', { name: 'Forget everything' })).not.toBeInTheDocument();
    expect(remoteCommand).not.toHaveBeenCalled();
  });

  it('changes model selection mode and then role values with separate confirmed operations', async () => {
    open();
    await screen.findByRole('textbox', { name: 'Dispatcher name' });
    vi.mocked(remoteCommand).mockRejectedValueOnce(new Error('Model choice refused')).mockResolvedValueOnce({ ...dispatcher(), models: { ...dispatcher().models, byHand: true } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Choose models yourself' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save model choices' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Model choice refused');
    expect(screen.getByRole('checkbox', { name: 'Choose models yourself' })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Save model choices' }));
    expect(await screen.findByRole('textbox', { name: 'Dispatcher provider' })).toHaveValue('codex-cli');
    expect(remoteCommand).toHaveBeenLastCalledWith('host', { type: 'dispatcher.setModels', byHand: true });
    vi.mocked(remoteCommand).mockResolvedValueOnce({ ...dispatcher(), models: { ...dispatcher().models, byHand: true } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Dispatcher model' }), { target: { value: 'different' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save model choices' }));
    await waitFor(() => expect(remoteCommand).toHaveBeenLastCalledWith('host', { type: 'dispatcher.setModels', role: 'chat', provider: 'codex-cli', model: 'different', effort: null, contextWindow: null }));
  });

  it('saves helper options and presets with the read revision, preserving failed edits', async () => {
    open();
    await screen.findByRole('checkbox', { name: 'Allow automatic CLI selection' });
    vi.mocked(remoteCommand).mockRejectedValueOnce(new Error('helper_routing_stale')).mockResolvedValueOnce({ ...routing(), revision: 'revision-2', auto: { scopes: { app: { value: true, editable: true } } } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Allow automatic CLI selection' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save helper options' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('helper_routing_stale');
    expect(screen.getByRole('checkbox', { name: 'Allow automatic CLI selection' })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Save helper options' }));
    await screen.findByText('Host confirmed the helper presets.');
    expect(remoteCommand).toHaveBeenLastCalledWith('host', { type: 'helperRouting.update', scope: 'app', revision: 'revision-1', auto: true });
    fireEvent.change(screen.getByRole('combobox', { name: 'Helper CLI' }), { target: { value: 'codex-cli' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Helper model' }), { target: { value: 'other-model' } });
    vi.mocked(remoteCommand).mockResolvedValueOnce(routing());
    fireEvent.click(screen.getByRole('button', { name: 'Save helper preset' }));
    await waitFor(() => expect(remoteCommand).toHaveBeenLastCalledWith('host', { type: 'helperRouting.update', scope: 'app', revision: 'revision-2', cells: [{ provider: 'codex-cli', difficulty: 'medium', model: 'other-model', effort: null }] }));
  });

  it('keeps an unsaved preset when separate helper options are saved', async () => {
    open();
    await screen.findByRole('checkbox', { name: 'Allow automatic CLI selection' });
    fireEvent.change(screen.getByRole('combobox', { name: 'Helper CLI' }), { target: { value: 'codex-cli' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Helper model' }), { target: { value: 'other-model' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Allow automatic CLI selection' }));
    vi.mocked(remoteCommand).mockResolvedValueOnce({ ...routing(), revision: 'revision-2' });
    fireEvent.click(screen.getByRole('button', { name: 'Save helper options' }));
    await screen.findByText('Host confirmed the helper presets.');
    expect(screen.getByRole('combobox', { name: 'Helper model' })).toHaveValue('other-model');
    expect(screen.getByRole('button', { name: 'Save helper preset' })).not.toBeDisabled();
  });

  it('can clear the helper CLI selection without dereferencing an absent provider', async () => {
    open();
    const picker = await screen.findByRole('combobox', { name: 'Helper CLI' });
    fireEvent.change(picker, { target: { value: 'codex-cli' } });
    expect(screen.getByRole('combobox', { name: 'Helper model' })).toBeInTheDocument();
    fireEvent.change(picker, { target: { value: '' } });
    expect(screen.queryByRole('combobox', { name: 'Helper model' })).not.toBeInTheDocument();
    expect(remoteCommand).not.toHaveBeenCalled();
  });

  it('requests and cancels an update without answering its approval, and shows failures', async () => {
    open();
    await screen.findByRole('textbox', { name: 'Dispatcher name' });
    vi.mocked(remoteCommand).mockRejectedValueOnce(new Error('Update feed unavailable')).mockResolvedValueOnce(update);
    fireEvent.click(screen.getByRole('button', { name: 'Check for update' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Update feed unavailable');
    fireEvent.click(screen.getByRole('button', { name: 'Check for update' }));
    await screen.findByRole('button', { name: 'Request update' });
    vi.mocked(remoteCommand).mockResolvedValueOnce({ requestId: 'update-1', state: 'pending_approval', version: '2' });
    fireEvent.click(screen.getByRole('button', { name: 'Request update' }));
    expect(await screen.findByText('Update request: pending_approval')).toBeInTheDocument();
    expect(remoteCommand).toHaveBeenLastCalledWith('host', { type: 'app.update.request' });
    vi.mocked(remoteCommand).mockResolvedValueOnce({ requestId: 'update-1', state: 'cancelled', version: '2' });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel update request' }));
    expect(await screen.findByText('Update request: cancelled')).toBeInTheDocument();
    expect(remoteCommand).toHaveBeenLastCalledWith('host', { type: 'app.update.cancel', requestId: 'update-1' });
    expect(vi.mocked(remoteCommand).mock.calls.some(([, command]) => command.type === 'grant.answer')).toBe(false);
  });
});
