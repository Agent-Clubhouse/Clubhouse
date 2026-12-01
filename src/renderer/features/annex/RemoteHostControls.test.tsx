import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { RemoteHostControls } from './RemoteHostControls';
import { remoteCommand, remoteRead } from '../../services/remote-commands';
import { useAnnexClientStore } from '../../stores/annexClientStore';

vi.mock('../../services/remote-commands', () => ({ remoteCommand: vi.fn(), remoteRead: vi.fn() }));
const dispatcher = () => ({
  agentId: 'host-dispatcher', behavior: { value: 'standard', choices: [{ id: 'standard', label: 'Standard' }] },
  identity: { name: { value: 'Host Dispatcher', maxLength: 80 }, color: { value: 'blue' }, emoji: { value: null } },
  personality: { value: { preset: 'custom', text: 'Keep custom host text.' }, maxLength: 4000 },
  models: { byHand: false, note: 'Model note', roles: [{ id: 'chat', label: 'Talking with you', pick: { provider: 'codex-cli', model: 'host-model', effort: null, contextWindow: null } }] },
  clearChat: { expectedState: 'clear-token' }, forgetEverything: { expectedState: 'forget-token' },
});
const routing = () => ({ revision: 'revision-1', auto: { scopes: { app: { value: false, editable: true } } }, copilotAuto: true, providers: {
  'codex-cli': { autoEligible: true, cells: { medium: { editable: true, effective: { model: 'host-model', effort: null } } }, choices: { models: [{ id: 'host-model', label: 'Host model', efforts: ['high'] }, { id: 'other-model', label: 'Other model', efforts: [] }] } },
} });
const update = { state: 'ready', currentVersion: '1', availableVersion: '2', reason: null, downloadProgress: 100, request: null };
function open() { render(<RemoteHostControls satelliteId="host" />); fireEvent.click(screen.getByRole('button', { name: 'Computer settings' })); }

beforeEach(() => {
  vi.clearAllMocks();
  useAnnexClientStore.setState({ satellites: [{ id: 'host', alias: 'Office', state: 'connected', snapshot: { dispatcher: { enabled: true } } } as never] });
  vi.mocked(remoteRead).mockImplementation(async (_id, resource) => (resource === 'dispatcher-settings' ? dispatcher() : routing()) as never);
});

describe('remote host controls', () => {
  it('opens only after a person chooses settings, reads the selected host, and retains a refused draft before a successful save', async () => {
    render(<RemoteHostControls satelliteId="host" />);
    expect(remoteRead).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Computer settings' }));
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
