import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NotificationSettingsView } from './NotificationSettingsView';
import { useNotificationStore } from '../../stores/notificationStore';
import { useBadgeSettingsStore } from '../../stores/badgeSettingsStore';
import { useSoundStore } from '../../stores/soundStore';

vi.mock('../../stores/badgeStore', () => ({
  useBadgeStore: Object.assign(vi.fn((sel: any) => sel({
    clearAll: vi.fn(),
  })), {
    getState: vi.fn(() => ({ clearAll: vi.fn() })),
  }),
}));

const mockLoadSettings = vi.fn();
const mockSaveSettings = vi.fn();
const mockLoadBadgeSettings = vi.fn();
const mockSaveAppSettings = vi.fn();
const mockSaveSoundSettings = vi.fn();

/** What a profile that used sound packs has saved. */
const SAVED_PACK_SETTINGS = {
  activePack: 'legacy-pack',
  slotAssignments: { 'agent-done': { packId: 'retro' }, 'agent-wake': { packId: 'plugin:chime' } },
  eventSettings: { 'agent-done': { enabled: true, volume: 30 }, error: { enabled: false, volume: 80 } },
  projectOverrides: { 'proj-1': { slotAssignments: { error: { packId: 'retro' } } } },
} as any;

function resetStores() {
  useNotificationStore.setState({
    settings: {
      enabled: true,
      permissionNeeded: true,
      agentStopped: true,
      agentIdle: false,
      agentError: true,
      agentRequestedAttention: true,
      playSound: true,
    },
    loadSettings: mockLoadSettings,
    saveSettings: mockSaveSettings,
  });
  useBadgeSettingsStore.setState({
    enabled: true,
    pluginBadges: true,
    projectRailBadges: true,
    loadSettings: mockLoadBadgeSettings,
    saveAppSettings: mockSaveAppSettings,
  });
  useSoundStore.setState({
    settings: { eventSettings: {}, slotAssignments: {} } as any,
    loadSettings: vi.fn().mockResolvedValue(undefined),
    saveSettings: mockSaveSoundSettings,
  });
}

describe('NotificationSettingsView', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLoadSettings.mockResolvedValue(undefined);
    mockSaveSettings.mockResolvedValue(undefined);
    mockLoadBadgeSettings.mockResolvedValue(undefined);
    mockSaveAppSettings.mockResolvedValue(undefined);
  });

  it('renders loading state when settings are null', () => {
    useNotificationStore.setState({ settings: null, loadSettings: mockLoadSettings });
    useBadgeSettingsStore.setState({ loadSettings: mockLoadBadgeSettings });
    useSoundStore.setState({ loadSettings: vi.fn().mockResolvedValue(undefined) });
    render(<NotificationSettingsView />);
    expect(screen.getByText(/Loading/)).toBeInTheDocument();
  });

  it('renders notification toggles in app context', () => {
    resetStores();
    render(<NotificationSettingsView />);
    expect(screen.getByText('Notifications & alerts')).toBeInTheDocument();
    expect(screen.getByText('Desktop notifications')).toBeInTheDocument();
    expect(screen.getByText('An agent needs permission')).toBeInTheDocument();
    expect(screen.getByText('An agent goes idle')).toBeInTheDocument();
    // One switch for a finished turn: the two saved keys fire on the same event.
    expect(screen.queryByText('An agent stops')).toBeNull();
    expect(screen.queryByText('An agent is waiting for input')).toBeNull();
  });

  it('shows the idle switch on when either saved key is on, and sets both', () => {
    resetStores();
    render(<NotificationSettingsView />);
    const idle = screen.getByLabelText('An agent goes idle');
    expect(idle).toBeChecked();
    fireEvent.click(idle);
    expect(mockSaveSettings).toHaveBeenCalledWith({ agentIdle: false, agentStopped: false });
  });

  it('loads saved sound-pack settings cleanly: on/off switches only, and a save keeps the rest', () => {
    resetStores();
    useSoundStore.setState({ settings: SAVED_PACK_SETTINGS });
    render(<NotificationSettingsView />);

    expect(screen.getByLabelText('Agent Finished sound')).toBeChecked();
    expect(screen.getByLabelText('Error sound')).not.toBeChecked();
    expect(screen.getByLabelText('Permission Request sound')).toBeChecked();
    expect(screen.getByLabelText('General Notification sound')).toBeChecked();
    // Events with no system notification have nothing to switch.
    expect(screen.queryByLabelText('Agent Wake sound')).toBeNull();
    expect(screen.queryByText(/sound pack/i)).toBeNull();
    expect(screen.queryByRole('slider')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();

    fireEvent.click(screen.getByLabelText('Agent Finished sound'));
    expect(mockSaveSoundSettings).toHaveBeenCalledWith({
      eventSettings: { ...SAVED_PACK_SETTINGS.eventSettings, 'agent-done': { enabled: false, volume: 30 } },
    });
  });

  it('describes the supported badge surfaces', () => {
    resetStores();
    render(<NotificationSettingsView />);
    expect(screen.queryByText('Project rail badges')).not.toBeInTheDocument();
    expect(screen.getByText('Counts on the Dock icon.')).toBeInTheDocument();
  });

  it('switches badges for the whole app', () => {
    resetStores();
    render(<NotificationSettingsView />);
    fireEvent.click(screen.getByLabelText('Plugin badges'));
    expect(mockSaveAppSettings).toHaveBeenCalledWith({ pluginBadges: false });
    fireEvent.click(screen.getByLabelText('Show badges'));
    expect(mockSaveAppSettings).toHaveBeenCalledWith({ enabled: false });
  });
});
