import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { DisplaySettingsView } from './DisplaySettingsView';
import { useThemeStore } from '../../stores/themeStore';

vi.mock('../../themes', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../themes')>();
  return {
    ...orig,
    getTheme: (id: string) => ({
      id,
      name: id === 'catppuccin-mocha' ? 'Mocha' : 'Latte',
      type: id === 'catppuccin-mocha' ? 'dark' : 'light',
      colors: { base: '#1e1e2e', mantle: '#181825', surface0: '#313244', text: '#cdd6f4', accent: '#cba6f7' },
    }),
  };
});

const realSetThemeGradients = useThemeStore.getState().setThemeGradients;
const mockSetTheme = vi.fn();

function resetStores() {
  useThemeStore.setState({
    themeId: 'catppuccin-mocha' as any,
    availableThemeIds: ['catppuccin-mocha', 'catppuccin-latte'] as any,
    setTheme: mockSetTheme,
  });
}

describe('DisplaySettingsView', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetStores();
  });

  it('renders without crash', () => {
    render(<DisplaySettingsView />);
    expect(screen.getByText('Display & UI')).toBeInTheDocument();
  });

  it('renders theme options', () => {
    render(<DisplaySettingsView />);
    expect(screen.getByText('Mocha')).toBeInTheDocument();
    expect(screen.getByText('Latte')).toBeInTheDocument();
  });

  it('selects a theme when clicked', () => {
    render(<DisplaySettingsView />);
    fireEvent.click(screen.getByText('Latte'));
    expect(mockSetTheme).toHaveBeenCalledWith('catppuccin-latte');
  });

  it('offers Theme gradients & fonts, on unless saved off, and changes it through the store', () => {
    const setThemeGradients = vi.fn().mockResolvedValue(true);
    useThemeStore.setState({ experimentalGradients: true, setThemeGradients });
    render(<DisplaySettingsView />);
    const toggle = screen.getByRole('switch', { name: 'Theme gradients & fonts' });
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(toggle);
    expect(setThemeGradients).toHaveBeenCalledWith(false);
  });

  it('keeps keyboard focus and prevents duplicate gradient changes during a save', async () => {
    let finish!: (saved: boolean) => void;
    const save = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve; }));
    useThemeStore.setState({ experimentalGradients: true, setThemeGradients: save });
    const view = render(<DisplaySettingsView />);
    try {
      const toggle = screen.getByRole('switch', { name: 'Theme gradients & fonts' });
      toggle.focus();
      fireEvent.click(toggle);
      expect(toggle).toHaveFocus();
      expect(toggle).not.toBeDisabled();
      expect(toggle).toHaveAttribute('aria-disabled', 'true');
      expect(toggle).toHaveAttribute('aria-busy', 'true');
      fireEvent.click(toggle);
      expect(save).toHaveBeenCalledTimes(1);
      finish(true);
      await waitFor(() => expect(toggle).not.toHaveAttribute('aria-disabled'));
      expect(toggle).not.toHaveAttribute('aria-busy');
      expect(toggle).toHaveFocus();
    } finally {
      view.unmount();
      useThemeStore.setState({ setThemeGradients: realSetThemeGradients });
    }
  });

  it('reverts Theme gradients & fonts and says so when the save is refused, and a retry works', async () => {
    const save = vi.fn().mockRejectedValueOnce(new Error('refused')).mockResolvedValue(undefined);
    vi.spyOn(window.clubhouse.app, 'getExperimentalSettings').mockResolvedValue({});
    vi.spyOn(window.clubhouse.app, 'setThemeGradients').mockImplementation(save);
    useThemeStore.setState({ experimentalGradients: true, setThemeGradients: realSetThemeGradients });
    render(<DisplaySettingsView />);
    const toggle = screen.getByRole('switch', { name: 'Theme gradients & fonts' });

    fireEvent.click(toggle);
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't save that setting, so it wasn't changed. Try again.");
    expect(toggle).toHaveAttribute('aria-checked', 'true');

    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'false'));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(save).toHaveBeenLastCalledWith(false);
    expect(save).toHaveBeenCalledTimes(2);
  });

  it('shows the idle window and sidebar order', async () => {
    const { useChromeStore } = await import('../../chrome/chromeStore');
    render(<DisplaySettingsView />);
    expect(screen.queryByText('Home')).toBeNull();
    fireEvent.change(screen.getByTestId('idle-days'), { target: { value: '30' } });
    expect(useChromeStore.getState().idleDays).toBe(30);
    // Project and agent order (#2116).
    fireEvent.change(screen.getByTestId('project-sort'), { target: { value: 'recent' } });
    fireEvent.change(screen.getByTestId('agent-sort'), { target: { value: 'recent' } });
    expect(useChromeStore.getState()).toMatchObject({ projectSort: 'recent', agentSort: 'recent' });
    useChromeStore.setState({ projectSort: 'manual', agentSort: 'manual' });
  });

  it('has no layout switch or restart, whatever is saved, and leaves the saved layout alone (#3983)', () => {
    const get = vi.spyOn(window.clubhouse.app, 'getExperimentalSettings').mockResolvedValue({ newChrome: false });
    const save = vi.spyOn(window.clubhouse.app, 'saveExperimentalSettings');
    save.mockClear();
    render(<DisplaySettingsView />);
    expect(screen.queryByText('Layout')).toBeNull();
    expect(screen.queryByText(/classic layout/i)).toBeNull();
    expect(screen.queryByRole('switch', { name: 'Classic layout' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Restart' })).toBeNull();
    expect(save).not.toHaveBeenCalled();
    get.mockRestore();
    save.mockRestore();
  });
});
