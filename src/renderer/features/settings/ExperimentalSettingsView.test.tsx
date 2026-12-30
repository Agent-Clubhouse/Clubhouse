import { useThemeStore } from '../../stores/themeStore';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { EXPERIMENTAL_FEATURES, ExperimentalSettingsView } from './ExperimentalSettingsView';
import { PREVIEW_ONLY_EXPERIMENTAL_FLAGS } from '../../../shared/types';
import { SETTING_NOT_SAVED_TEXT } from './SettingsLayout';
import { useDispatcherDebugStore } from '../dispatcher/dispatcherDebug';
import { VOICE_DISPATCHER_FLAG } from '../../../shared/voice';

// The key status section has its own tests; here it only has to be there.
vi.mock('./VoiceKeySection', () => ({ VoiceKeySection: () => null }));

const mockGetExperimentalSettings = vi.fn();
const mockSaveExperimentalSettings = vi.fn();
const mockRestart = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  useDispatcherDebugStore.setState({ on: false });
  mockGetExperimentalSettings.mockResolvedValue({});
  mockSaveExperimentalSettings.mockResolvedValue(undefined);
  mockRestart.mockResolvedValue(undefined);

  (window as any).clubhouse = {
    ...(window as any).clubhouse,
    app: {
      ...(window as any).clubhouse?.app,
      getExperimentalSettings: mockGetExperimentalSettings,
      saveExperimentalSettings: mockSaveExperimentalSettings,
      restart: mockRestart,
    },
  };
});

describe('ExperimentalSettingsView', () => {
  it('lists only preview-only flags, so a new one has to join the gate or say why not', () => {
    const offered = EXPERIMENTAL_FEATURES.map((f) => f.id);
    expect([...offered].sort()).toEqual(PREVIEW_ONLY_EXPERIMENTAL_FLAGS.filter((id) => id !== 'copilotSdk' && id !== 'goobers' && id !== 'voiceGroupCalls').sort());
  });

  it('toggles paired themes without writing the other Experimental flags', async () => {
    const previous = useThemeStore.getState().changeSelection;
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const changeSelection = vi.fn(async (change) => {
      await pending;
      useThemeStore.setState({ paired: change.pairedThemes ? { pairId: 'frost', appearance: 'light', side: 'light' } : undefined });
    });
    useThemeStore.setState({ paired: undefined, changeSelection });
    try {
      render(<ExperimentalSettingsView />);
      const toggle = await screen.findByRole('switch', { name: 'Paired themes' });
      expect(toggle).not.toBeChecked();
      toggle.focus();
      fireEvent.click(toggle);
      expect(toggle).toHaveAttribute('aria-busy', 'true');
      expect(toggle).toHaveAttribute('aria-disabled', 'true');
      expect(toggle).not.toBeDisabled();
      expect(toggle).toHaveFocus();
      fireEvent.click(toggle);
      expect(changeSelection).toHaveBeenCalledTimes(1);
      await act(async () => { finish(); await pending; });
      await waitFor(() => expect(toggle).toBeChecked());
      await waitFor(() => expect(toggle).not.toHaveAttribute('aria-busy'));
      expect(toggle).toHaveFocus();
      expect(changeSelection).toHaveBeenCalledWith({ pairedThemes: true });
      fireEvent.click(toggle);
      await waitFor(() => expect(toggle).not.toBeChecked());
      expect(changeSelection).toHaveBeenLastCalledWith({ pairedThemes: false });
      expect(mockSaveExperimentalSettings).not.toHaveBeenCalled();
    } finally {
      useThemeStore.setState({ paired: undefined, changeSelection: previous });
    }
  });

  it('no longer offers voice, Azure Voice Live, paired-device calls or Antigravity: they left Experimental', async () => {
    mockGetExperimentalSettings.mockResolvedValue({ [VOICE_DISPATCHER_FLAG]: true, voiceAzureLive: true, voiceRemoteCalls: true, antigravityProvider: true });
    render(<ExperimentalSettingsView />);
    await screen.findByRole('switch', { name: 'Dispatcher debug view' });
    for (const name of ['Voice with the Dispatcher', 'Azure Voice Live', 'Allow calls from paired devices', 'Antigravity CLI']) {
      expect(screen.queryByRole('switch', { name })).toBeNull();
    }
  });

  it('turns the Dispatcher debug view on and off at once, no restart (#3188)', async () => {
    render(<ExperimentalSettingsView />);
    const toggle = await screen.findByLabelText('Dispatcher debug view');
    fireEvent.click(toggle);
    await waitFor(() => expect(useDispatcherDebugStore.getState().on).toBe(true));
    expect(mockSaveExperimentalSettings).toHaveBeenCalledWith({ dispatcherDebug: true });
    fireEvent.click(toggle);
    await waitFor(() => expect(useDispatcherDebugStore.getState().on).toBe(false));
  });

  it('renders the heading and disclaimer', async () => {
    render(<ExperimentalSettingsView />);
    await waitFor(() => {
      expect(screen.getByText('Experimental')).toBeInTheDocument();
    });
    expect(screen.getByText(/may change or go away in future releases/)).toBeInTheDocument();
    expect(screen.getByText(/unstable and may be buggy/)).toBeInTheDocument();
  });

  it('loads settings on mount', async () => {
    render(<ExperimentalSettingsView />);
    await waitFor(() => {
      expect(mockGetExperimentalSettings).toHaveBeenCalled();
    });
  });

  it('renders feature toggles', async () => {
    render(<ExperimentalSettingsView />);
    await waitFor(() => {
      expect(screen.getByText('Dispatcher debug view')).toBeInTheDocument();
    });
    // Graduated features moved to their own settings pages
    expect(screen.queryByText('Theme gradients & fonts')).not.toBeInTheDocument();
    expect(screen.queryByText('Chat')).not.toBeInTheDocument();
    expect(screen.queryByText('Rich chat content')).not.toBeInTheDocument();
    expect(screen.queryByText('Clubhouse-managed agents')).not.toBeInTheDocument();
    // Removed features no longer have toggles
    expect(screen.queryByText('Structured Mode')).not.toBeInTheDocument();
    expect(screen.queryByText('Assistant')).not.toBeInTheDocument();
    expect(screen.queryByText('Agent Queue')).not.toBeInTheDocument();
    expect(screen.queryByText('Sessions')).not.toBeInTheDocument();
  });

  it('no longer offers Goobers, and saving another flag keeps its saved value (#4720)', async () => {
    mockGetExperimentalSettings.mockResolvedValue({ goobers: true });
    render(<ExperimentalSettingsView />);
    fireEvent.click(await screen.findByRole('switch', { name: 'Dispatcher debug view' }));
    expect(screen.queryByText('Goobers')).toBeNull();
    await waitFor(() => expect(mockSaveExperimentalSettings).toHaveBeenCalledWith({ goobers: true, dispatcherDebug: true }));
  });

  it('no longer offers Group voice calls, and saving another flag keeps its saved value', async () => {
    mockGetExperimentalSettings.mockResolvedValue({ voiceGroupCalls: true });
    render(<ExperimentalSettingsView />);
    fireEvent.click(await screen.findByRole('switch', { name: 'Dispatcher debug view' }));
    expect(screen.queryByText('Group voice calls')).toBeNull();
    await waitFor(() => expect(mockSaveExperimentalSettings).toHaveBeenCalledWith({ voiceGroupCalls: true, dispatcherDebug: true }));
  });

  it('no longer offers a Dispatcher flag: it has its own page', async () => {
    render(<ExperimentalSettingsView />);
    await screen.findByText('Dispatcher debug view');
    expect(screen.queryByRole('switch', { name: 'Dispatcher' })).toBeNull();
  });

  it('no longer offers legacy Copilot ACP: the driver was removed (#2868)', async () => {
    mockGetExperimentalSettings.mockResolvedValue({ copilotLegacyAcp: true });
    render(<ExperimentalSettingsView />);
    await screen.findByRole('switch', { name: 'Dispatcher debug view' });
    expect(screen.queryByRole('switch', { name: /Copilot ACP/ })).toBeNull();
    expect(screen.queryByText(/legacy Copilot ACP/i)).toBeNull();
  });

  it('does not list Telemetry export, and saving another flag keeps its saved value for a downgrade', async () => {
    mockGetExperimentalSettings.mockResolvedValue({ telemetry: true });
    render(<ExperimentalSettingsView />);
    await waitFor(() => {
      expect(screen.getByText('Dispatcher debug view')).toBeInTheDocument();
    });
    expect(screen.queryByText('Telemetry export')).toBeNull();
    fireEvent.click(screen.getByRole('switch', { name: 'Dispatcher debug view' }));
    await waitFor(() => {
      expect(mockSaveExperimentalSettings).toHaveBeenCalledWith({ telemetry: true, dispatcherDebug: true });
    });
  });

  it('shows a failed save and puts the switch back', async () => {
    mockGetExperimentalSettings.mockResolvedValue({});
    mockSaveExperimentalSettings.mockRejectedValueOnce(new Error('refused'));
    render(<ExperimentalSettingsView />);
    const toggle = await screen.findByRole('switch', { name: 'Dispatcher debug view' });
    fireEvent.click(toggle);
    expect(await screen.findByRole('alert')).toHaveTextContent(SETTING_NOT_SAVED_TEXT);
    expect(toggle).toHaveAttribute('aria-checked', 'false');
  });

  it('a failed save rolls back, blocks duplicate changes, then retries without changing other flags', async () => {
    mockGetExperimentalSettings.mockResolvedValue({ dispatcherDebug: false, goobers: true, telemetry: true });
    let reject!: (reason: Error) => void;
    mockSaveExperimentalSettings.mockImplementationOnce(() => new Promise<void>((_resolve, fail) => { reject = fail; }));
    render(<ExperimentalSettingsView />);
    const toggle = await screen.findByRole('switch', { name: 'Dispatcher debug view' });
    fireEvent.click(toggle);
    await waitFor(() => expect(mockSaveExperimentalSettings).toHaveBeenCalledTimes(1));
    expect(toggle).toBeDisabled();
    fireEvent.click(toggle);
    expect(mockSaveExperimentalSettings).toHaveBeenCalledTimes(1);
    reject(new Error('synthetic refusal'));
    expect(await screen.findByRole('alert')).toHaveTextContent(SETTING_NOT_SAVED_TEXT);
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    expect(mockRestart).not.toHaveBeenCalled();
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).not.toBeDisabled());
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    expect(mockSaveExperimentalSettings).toHaveBeenLastCalledWith({ dispatcherDebug: true, goobers: true, telemetry: true });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('does not list Clubhouse MCP as experimental (promoted)', async () => {
    render(<ExperimentalSettingsView />);
    await waitFor(() => {
      expect(screen.getByText('Dispatcher debug view')).toBeInTheDocument();
    });
    expect(screen.queryByText('Clubhouse MCP')).not.toBeInTheDocument();
  });

  it('toggles a feature and saves', async () => {
    mockGetExperimentalSettings.mockResolvedValue({ dispatcherDebug: false });
    render(<ExperimentalSettingsView />);
    fireEvent.click(await screen.findByRole('switch', { name: 'Dispatcher debug view' }));
    await waitFor(() => {
      expect(mockSaveExperimentalSettings).toHaveBeenCalledWith({ dispatcherDebug: true });
    });
  });

  it('renders the restart button', async () => {
    render(<ExperimentalSettingsView />);
    await waitFor(() => {
      expect(screen.getByText('Restart')).toBeInTheDocument();
    });
  });

  it('calls restart when button is clicked', async () => {
    render(<ExperimentalSettingsView />);
    await waitFor(() => {
      expect(screen.getByText('Restart')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText('Restart'));
    expect(mockRestart).toHaveBeenCalled();
  });

  it('shows restart description text', async () => {
    render(<ExperimentalSettingsView />);
    await waitFor(() => {
      expect(screen.getByText(/Restart Clubhouse to apply/)).toBeInTheDocument();
    });
  });

  it('no longer renders the global Diagnostics hook server escape hatch', async () => {
    render(<ExperimentalSettingsView />);
    await waitFor(() => {
      expect(screen.getByText('Experimental')).toBeInTheDocument();
    });
    expect(screen.queryByText('Diagnostics')).not.toBeInTheDocument();
    expect(screen.queryByText('Hook server')).not.toBeInTheDocument();
  });
});
