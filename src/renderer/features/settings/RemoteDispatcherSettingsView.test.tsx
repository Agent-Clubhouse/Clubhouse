import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emptyUsageTotals } from '../../../shared/dispatcher-usage';
import type { MobileDispatcherSettings } from '../../../main/services/mobile-dispatcher-settings';
import type { RemoteAppSettings } from '../../../shared/remote-app-settings';
import { remoteCommand, remoteRead } from '../../services/remote-commands';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { RemoteDispatcherSettingsView } from './RemoteDispatcherSettingsView';

vi.mock('../../services/remote-commands', () => ({
  remoteCommand: vi.fn(),
  remoteRead: vi.fn(),
}));

const rev = (ch = 'a') => ch.repeat(64);

function makeSatellite(
  id: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    id,
    alias: id === 'mini' ? 'Mac Mini' : 'Mac Studio',
    fingerprint: `fp-${id}`,
    state: 'connected' as const,
    connectionGeneration: 1,
    snapshot: { dispatcher: { enabled: true } } as never,
    host: '127.0.0.1',
    mainPort: 1,
    pairingPort: 2,
    icon: '',
    color: 'blue',
    lastError: null,
    ...overrides,
  };
}

function makeDispatcherSettings(
  overrides: Partial<MobileDispatcherSettings> = {},
): MobileDispatcherSettings {
  return {
    agentId: 'host-dispatcher',
    behavior: {
      value: 'standard',
      editable: 'always',
      applies: 'now',
      choices: [
        { id: 'light', label: 'Light', description: 'Checks in occasionally.' },
        { id: 'standard', label: 'Standard', description: 'Balanced check-ins.' },
        { id: 'thorough', label: 'Thorough', description: 'Frequent check-ins.' },
      ],
      setsModels: true,
      auto: { ready: true },
      note: null,
    },
    identity: {
      name: { value: 'Host Dispatcher', editable: 'always', maxLength: 80 },
      color: { value: 'blue', editable: 'always' },
      emoji: { value: '🧭', editable: 'always' },
      hasImageIcon: false,
    },
    personality: {
      value: { preset: 'custom', text: 'Keep responses concise.' },
      editable: 'always',
      applies: 'next_start',
      maxLength: 4000,
      presets: [{ id: 'custom', label: 'Custom', description: 'Your own words.', text: null }],
    },
    models: {
      byHand: false,
      editable: 'always',
      note: 'Choose a CLI and model for each Dispatcher job.',
      applies: {
        provider: 'next_start',
        model: 'now_or_next_start',
        effort: 'now_or_next_start',
        contextWindow: 'next_start',
      },
      roles: [
        {
          id: 'chat',
          label: 'Talking with you',
          help: 'Handles direct conversation.',
          pick: { provider: 'codex-cli', model: 'gpt-5', effort: 'high', contextWindow: '200k' },
        },
        {
          id: 'work',
          label: 'Background work',
          help: 'Handles check-ins and background tasks.',
          pick: null,
        },
      ],
    },
    usage: {
      day: '2026-12-02',
      conversations: { ...emptyUsageTotals(), turns: 4, input: 2400, output: 600 },
      background: emptyUsageTotals(),
    },
    notHonored: [],
    clearChat: { expectedState: 'clear-token-1', applies: 'now' },
    forgetEverything: { expectedState: 'forget-token-1' },
    ...overrides,
  };
}

const emptyAppSettings: RemoteAppSettings = {
  version: 1,
  revision: rev('a'),
  richChatContent: { stored: true, effective: true, source: 'saved' },
  startup: { safeMode: false },
  catalog: [],
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.clearAllMocks();
  useAnnexClientStore.setState({
    satellites: [makeSatellite('mini'), makeSatellite('studio')],
  });
  vi.mocked(remoteRead).mockResolvedValue(makeDispatcherSettings());
  vi.mocked(remoteCommand).mockReset();
  window.clubhouse.annexClient.getAppSettings = vi.fn(async () => emptyAppSettings);
  window.clubhouse.annexClient.patchAppSettings = vi.fn(async () => emptyAppSettings);
});

afterEach(() => {
  cleanup();
  useAnnexClientStore.setState({ satellites: [] });
});

describe('RemoteDispatcherSettingsView', () => {
  it.each([
    ['disconnected', { state: 'disconnected' as const }],
    ['needs pairing', { state: 'connected' as const, needsPairing: true }],
  ])('shows reconnect status, skips remoteRead, and disables controls when %s', (_label, overrides) => {
    useAnnexClientStore.setState({ satellites: [makeSatellite('mini', overrides)] });

    render(<RemoteDispatcherSettingsView satelliteId="mini" hostName="Mac Mini" />);

    expect(screen.getByText('Reconnect to Mac Mini to change its Dispatcher settings.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Refresh host settings' })).toBeDisabled();
    expect(screen.getByRole('switch', { name: 'Dispatcher' })).toBeDisabled();
    expect(screen.getByText('Reconnect to read Dispatcher usage.')).toBeInTheDocument();
    expect(screen.getByText('Not available remotely yet. View or change this directly on Mac Mini.')).toBeInTheDocument();
    expect(remoteRead).not.toHaveBeenCalled();
  });

  it('shows read error on failure and recovers when clicking Refresh host settings', async () => {
    vi.mocked(remoteRead)
      .mockRejectedValueOnce(new Error('Host timed out'))
      .mockResolvedValueOnce(makeDispatcherSettings());

    render(<RemoteDispatcherSettingsView satelliteId="mini" hostName="Mac Mini" />);

    expect(await screen.findByText('Host timed out')).toBeInTheDocument();
    expect(screen.getByText('Dispatcher usage is unavailable on Mac Mini. Refresh host settings to read again.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Refresh host settings' }));
    expect(await screen.findByRole('textbox', { name: 'Dispatcher name' })).toHaveValue('Host Dispatcher');
    expect(screen.queryByText('Host timed out')).not.toBeInTheDocument();
    expect(screen.getByRole('table', { name: 'Dispatcher usage on Mac Mini' })).toBeInTheDocument();
  });

  it('reports an error when the host returns malformed Dispatcher settings', async () => {
    vi.mocked(remoteRead).mockResolvedValueOnce({ agentId: 'broken', identity: {} });

    render(<RemoteDispatcherSettingsView satelliteId="mini" hostName="Mac Mini" />);

    expect(await screen.findByText('The host did not share editable Dispatcher settings.')).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'Dispatcher name' })).not.toBeInTheDocument();
  });

  it('renders dispatcher_off state with optional Forget everything and hides enabled-only sections', async () => {
    useAnnexClientStore.setState({
      satellites: [makeSatellite('mini', { snapshot: { dispatcher: { enabled: false } } })],
    });
    vi.mocked(remoteRead).mockResolvedValueOnce({
      error: 'dispatcher_off',
      forgetEverything: { expectedState: 'off-forget-token' },
    });

    render(<RemoteDispatcherSettingsView satelliteId="mini" hostName="Mac Mini" />);

    const forgetBtn = await screen.findByRole('button', { name: 'Forget everything' });
    expect(forgetBtn).toBeEnabled();
    expect(screen.getByRole('switch', { name: 'Dispatcher' })).toHaveAttribute('aria-checked', 'false');
    expect(screen.queryByRole('textbox', { name: 'Dispatcher name' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear chat' })).not.toBeInTheDocument();
  });

  it('renders identity, personality, behavior, and saves only changed fields including null emoji', async () => {
    render(<RemoteDispatcherSettingsView satelliteId="mini" hostName="Mac Mini" />);

    const nameInput = await screen.findByRole('textbox', { name: 'Dispatcher name' });
    const emojiInput = screen.getByRole('textbox', { name: 'Dispatcher emoji' });
    const personalityInput = screen.getByRole('textbox', { name: 'Dispatcher personality' });
    const behaviorSelect = screen.getByRole('combobox', { name: 'Dispatcher behavior' });
    const saveBtn = screen.getByRole('button', { name: 'Save Dispatcher settings' });

    expect(nameInput).toHaveValue('Host Dispatcher');
    expect(emojiInput).toHaveValue('🧭');
    expect(personalityInput).toHaveValue('Keep responses concise.');
    expect(behaviorSelect).toHaveValue('standard');
    expect(saveBtn).toBeDisabled();

    fireEvent.change(emojiInput, { target: { value: '' } });
    fireEvent.change(personalityInput, { target: { value: 'Be direct and thorough.' } });
    fireEvent.change(behaviorSelect, { target: { value: 'thorough' } });
    expect(saveBtn).toBeEnabled();

    const base = makeDispatcherSettings();
    const updated = makeDispatcherSettings({
      behavior: { ...base.behavior, value: 'thorough' },
      identity: { ...base.identity, emoji: { ...base.identity.emoji, value: null } },
      personality: { ...base.personality, value: { preset: 'custom', text: 'Be direct and thorough.' } },
    });
    vi.mocked(remoteCommand).mockResolvedValueOnce(updated);

    fireEvent.click(saveBtn);
    expect(await screen.findByText('Host confirmed the Dispatcher settings.')).toBeInTheDocument();
    expect(remoteCommand).toHaveBeenCalledExactlyOnceWith('mini', {
      type: 'dispatcher.update',
      emoji: null,
      personality: { text: 'Be direct and thorough.' },
      behavior: 'thorough',
    });
    expect(saveBtn).toBeDisabled();
  });

  it('preserves dirty draft fields across a host refresh while updating untouched fields', async () => {
    render(<RemoteDispatcherSettingsView satelliteId="mini" hostName="Mac Mini" />);

    const nameInput = await screen.findByRole('textbox', { name: 'Dispatcher name' });
    const colorInput = screen.getByRole('textbox', { name: 'Dispatcher color' });

    fireEvent.change(nameInput, { target: { value: 'Unsaved Local Name' } });

    const base = makeDispatcherSettings();
    const refreshed = makeDispatcherSettings({
      identity: {
        ...base.identity,
        name: { ...base.identity.name, value: 'Server Name' },
        color: { ...base.identity.color, value: 'emerald' },
      },
    });
    vi.mocked(remoteRead).mockResolvedValueOnce(refreshed);

    fireEvent.click(screen.getByRole('button', { name: 'Refresh host settings' }));

    await waitFor(() => expect(colorInput).toHaveValue('emerald'));
    expect(nameInput).toHaveValue('Unsaved Local Name');
  });

  it('shows an error if dispatcher.update returns an unparseable payload', async () => {
    render(<RemoteDispatcherSettingsView satelliteId="mini" hostName="Mac Mini" />);

    const nameInput = await screen.findByRole('textbox', { name: 'Dispatcher name' });
    fireEvent.change(nameInput, { target: { value: 'New Name' } });
    vi.mocked(remoteCommand).mockResolvedValueOnce({ invalid: true });

    fireEvent.click(screen.getByRole('button', { name: 'Save Dispatcher settings' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The host confirmed the change but its settings could not be refreshed. Reload to verify saved values.',
    );
  });

  it('toggles Dispatcher enabled state and rejects malformed toggle replies', async () => {
    render(<RemoteDispatcherSettingsView satelliteId="mini" hostName="Mac Mini" />);
    await screen.findByRole('textbox', { name: 'Dispatcher name' });

    // Malformed reply surfaces an alert and keeps current state.
    vi.mocked(remoteCommand).mockResolvedValueOnce({});
    fireEvent.click(screen.getByRole('switch', { name: 'Dispatcher' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The host did not return the Dispatcher state. Refresh before trying again.',
    );

    // Valid disable reply sends command and reloads settings.
    vi.mocked(remoteCommand).mockResolvedValueOnce({ enabled: false });
    vi.mocked(remoteRead).mockResolvedValueOnce({ error: 'dispatcher_off', forgetEverything: { expectedState: null } });
    fireEvent.click(screen.getByRole('switch', { name: 'Dispatcher' }));

    expect(await screen.findByText('Host confirmed the Dispatcher setting.')).toBeInTheDocument();
    expect(remoteCommand).toHaveBeenLastCalledWith('mini', { type: 'dispatcher.setEnabled', enabled: false });
    expect(screen.getByRole('switch', { name: 'Dispatcher' })).toHaveAttribute('aria-checked', 'false');
  });

  it('manages manual model selection, role switching, discard, save, and malformed save error', async () => {
    const manual = makeDispatcherSettings({
      models: { ...makeDispatcherSettings().models, byHand: true },
    });
    vi.mocked(remoteRead).mockResolvedValueOnce(makeDispatcherSettings());

    render(<RemoteDispatcherSettingsView satelliteId="mini" hostName="Mac Mini" />);
    await screen.findByRole('textbox', { name: 'Dispatcher name' });

    const byHandToggle = screen.getByRole('switch', { name: 'Choose models yourself' });
    const saveModelsBtn = screen.getByRole('button', { name: 'Save model choices' });
    expect(saveModelsBtn).toBeDisabled();
    expect(screen.queryByRole('combobox', { name: 'Dispatcher job' })).not.toBeInTheDocument();

    // Flipping byHand enables Save and sends { byHand: true }.
    fireEvent.click(byHandToggle);
    expect(saveModelsBtn).toBeEnabled();
    vi.mocked(remoteCommand).mockResolvedValueOnce(manual);
    fireEvent.click(saveModelsBtn);

    expect(await screen.findByText('Host confirmed the model choices.')).toBeInTheDocument();
    expect(remoteCommand).toHaveBeenLastCalledWith('mini', { type: 'dispatcher.setModels', byHand: true });

    // Role controls now appear with chat role values.
    const jobSelect = screen.getByRole('combobox', { name: 'Dispatcher job' });
    expect(jobSelect).toHaveValue('chat');
    expect(screen.getByRole('textbox', { name: 'Dispatcher provider' })).toHaveValue('codex-cli');
    expect(screen.getByRole('textbox', { name: 'Dispatcher model' })).toHaveValue('gpt-5');
    expect(screen.getByRole('textbox', { name: 'Dispatcher effort' })).toHaveValue('high');
    expect(screen.getByRole('textbox', { name: 'Dispatcher contextWindow' })).toHaveValue('200k');

    // Switch to a role with null pick -> defaults apply.
    fireEvent.change(jobSelect, { target: { value: 'work' } });
    expect(screen.getByRole('textbox', { name: 'Dispatcher provider' })).toHaveValue('');
    expect(screen.getByRole('textbox', { name: 'Dispatcher model' })).toHaveValue('default');

    // Editing locks job switch and shows Discard model edit.
    fireEvent.change(screen.getByRole('textbox', { name: 'Dispatcher provider' }), { target: { value: 'claude-code' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Dispatcher model' }), { target: { value: 'sonnet' } });
    expect(jobSelect).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Discard model edit' }));
    expect(jobSelect).toBeEnabled();
    expect(screen.getByRole('textbox', { name: 'Dispatcher provider' })).toHaveValue('');
    expect(screen.getByRole('textbox', { name: 'Dispatcher model' })).toHaveValue('default');

    // Edit again and save role selection (blank effort/contextWindow become null).
    fireEvent.change(screen.getByRole('textbox', { name: 'Dispatcher provider' }), { target: { value: 'claude-code' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Dispatcher model' }), { target: { value: 'sonnet' } });
    vi.mocked(remoteCommand).mockResolvedValueOnce(manual);
    fireEvent.click(saveModelsBtn);

    expect(await screen.findByText('Host confirmed the model choices.')).toBeInTheDocument();
    expect(remoteCommand).toHaveBeenLastCalledWith('mini', {
      type: 'dispatcher.setModels',
      role: 'work',
      provider: 'claude-code',
      model: 'sonnet',
      effort: null,
      contextWindow: null,
    });

    // Malformed reply surfaces error alert.
    fireEvent.change(screen.getByRole('textbox', { name: 'Dispatcher effort' }), { target: { value: 'low' } });
    vi.mocked(remoteCommand).mockResolvedValueOnce({ bad: true });
    fireEvent.click(saveModelsBtn);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The host confirmed the change but its model settings could not be refreshed. Reload to verify.',
    );
  });

  it('confirms Clear chat and Forget everything including damagedCopiesKept notice and disables null tokens', async () => {
    vi.mocked(remoteRead).mockResolvedValueOnce(makeDispatcherSettings({
      clearChat: { expectedState: null, applies: 'now' },
      forgetEverything: { expectedState: 'forget-token-1' },
    }));

    render(<RemoteDispatcherSettingsView satelliteId="mini" hostName="Mac Mini" />);

    expect(await screen.findByRole('button', { name: 'Clear chat' })).toBeDisabled();
    const forgetBtn = screen.getByRole('button', { name: 'Forget everything' });
    expect(forgetBtn).toBeEnabled();

    // Cancel closes dialog without commanding host.
    fireEvent.click(forgetBtn);
    fireEvent.click(screen.getByTestId('confirm-destructive-cancel'));
    expect(remoteCommand).not.toHaveBeenCalled();

    // Confirm with damagedCopiesKept: true displays retention warning and reloads.
    vi.mocked(remoteCommand).mockResolvedValueOnce({ removed: 1, damagedCopiesKept: true });
    vi.mocked(remoteRead).mockResolvedValueOnce(makeDispatcherSettings());
    fireEvent.click(forgetBtn);
    fireEvent.click(screen.getByTestId('confirm-destructive-confirm'));

    expect(await screen.findByText(/Clubhouse left some old copies in place/)).toBeInTheDocument();
    expect(remoteCommand).toHaveBeenCalledWith('mini', {
      type: 'dispatcher.forgetEverything',
      expectedState: 'forget-token-1',
    });

    // After reload, Clear chat has a token and confirms cleanly.
    const clearBtn = await screen.findByRole('button', { name: 'Clear chat' });
    expect(clearBtn).toBeEnabled();
    vi.mocked(remoteCommand).mockResolvedValueOnce({ cleared: true });
    vi.mocked(remoteRead).mockResolvedValueOnce(makeDispatcherSettings());
    fireEvent.click(clearBtn);
    fireEvent.click(screen.getByTestId('confirm-destructive-confirm'));

    expect(await screen.findByText('Host confirmed the chat was cleared.')).toBeInTheDocument();
    expect(remoteCommand).toHaveBeenLastCalledWith('mini', {
      type: 'dispatcher.clearChat',
      expectedState: 'clear-token-1',
    });
  });

  it('ignores a stale remoteRead response when switching satelliteId mid-flight and blocks cross-host confirmation', async () => {
    const miniRead = deferred<MobileDispatcherSettings>();
    const studioRead = deferred<MobileDispatcherSettings>();
    vi.mocked(remoteRead)
      .mockReturnValueOnce(miniRead.promise)
      .mockReturnValueOnce(studioRead.promise);

    const { rerender } = render(<RemoteDispatcherSettingsView satelliteId="mini" hostName="Mac Mini" />);

    rerender(<RemoteDispatcherSettingsView satelliteId="studio" hostName="Mac Studio" />);

    const base = makeDispatcherSettings();
    await act(async () => {
      miniRead.resolve(makeDispatcherSettings({
        identity: { ...base.identity, name: { ...base.identity.name, value: 'Stale Mini' }, emoji: { ...base.identity.emoji, value: null } },
      }));
      await Promise.resolve();
    });
    expect(screen.queryByDisplayValue('Stale Mini')).not.toBeInTheDocument();

    await act(async () => {
      studioRead.resolve(makeDispatcherSettings({
        identity: {
          ...base.identity,
          name: { ...base.identity.name, value: 'Fresh Studio' },
          color: { ...base.identity.color, value: 'emerald' },
          emoji: { ...base.identity.emoji, value: null },
        },
      }));
      await Promise.resolve();
    });
    expect(screen.getByRole('textbox', { name: 'Dispatcher name' })).toHaveValue('Fresh Studio');

    // Open confirmation on studio, switch back to mini before confirming -> refused.
    fireEvent.click(screen.getByRole('button', { name: 'Forget everything' }));
    vi.mocked(remoteRead).mockResolvedValueOnce(makeDispatcherSettings());
    rerender(<RemoteDispatcherSettingsView satelliteId="mini" hostName="Mac Mini" />);
    await screen.findByDisplayValue('Host Dispatcher');

    fireEvent.click(screen.getByTestId('confirm-destructive-confirm'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Reload the host settings before confirming this action.');
    expect(remoteCommand).not.toHaveBeenCalled();
  });
});
