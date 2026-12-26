import { render, screen, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { KeyboardShortcutsSettingsView } from './KeyboardShortcutsSettingsView';
import { buildShortcuts, CHROME_SHORTCUTS, useKeyboardShortcutsStore } from '../../stores/keyboardShortcutsStore';
import { usePluginStore } from '../../plugins/plugin-store';
import { useClipboardSettingsStore } from '../../stores/clipboardSettingsStore';

const EMPTY_PLUGIN_SHORTCUTS: import('../../plugins/plugin-hotkeys').PluginShortcut[] = [];

vi.mock('../../plugins/plugin-hotkeys', () => ({
  pluginHotkeyRegistry: {
    getAll: () => EMPTY_PLUGIN_SHORTCUTS,
    onChange: () => ({ dispose: vi.fn() }),
    setBinding: vi.fn(),
    resetBinding: vi.fn(),
  },
}));

const mockResetAll = vi.fn();
const mockStartEditing = vi.fn();
const mockStopEditing = vi.fn();
const mockSetBinding = vi.fn();
const mockResetBinding = vi.fn();
const mockLoadClipboard = vi.fn();
const mockSaveClipboard = vi.fn();

function resetStores() {
  useKeyboardShortcutsStore.setState({
    shortcuts: {
      'command-palette': {
        id: 'command-palette',
        label: 'Command Palette',
        category: 'General',
        defaultBinding: 'Meta+K',
        currentBinding: 'Meta+K',
      },
      'toggle-settings': {
        id: 'toggle-settings',
        label: 'Toggle Settings',
        category: 'General',
        defaultBinding: 'Meta+,',
        currentBinding: 'Meta+,',
      },
      'focus-chat': {
        id: 'focus-chat',
        label: 'Focus Chat',
        category: 'Navigation',
        defaultBinding: 'Meta+L',
        currentBinding: 'Meta+L',
      },
    },
    editingId: null,
    resetAll: mockResetAll,
    startEditing: mockStartEditing,
    stopEditing: mockStopEditing,
    setBinding: mockSetBinding,
    resetBinding: mockResetBinding,
  });

  usePluginStore.setState({
    plugins: {},
    modules: {},
  });

  useClipboardSettingsStore.setState({
    clipboardCompat: false,
    loaded: true,
    loadSettings: mockLoadClipboard,
    saveSettings: mockSaveClipboard,
  });
}

describe('KeyboardShortcutsSettingsView', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetStores();
  });

  it('renders without crash', () => {
    render(<KeyboardShortcutsSettingsView />);
    expect(screen.getByText('Keyboard shortcuts')).toBeInTheDocument();
  });

  it('groups shortcuts by category', () => {
    render(<KeyboardShortcutsSettingsView />);
    expect(screen.getByText('General')).toBeInTheDocument();
    expect(screen.getByText('Navigation')).toBeInTheDocument();
  });

  it('shows shortcut labels', () => {
    render(<KeyboardShortcutsSettingsView />);
    expect(screen.getByText('Command Palette')).toBeInTheDocument();
    expect(screen.getByText('Toggle Settings')).toBeInTheDocument();
    expect(screen.getByText('Focus Chat')).toBeInTheDocument();
  });

  it('keeps focus on the named binding when recording, cancelling, saving and resetting', async () => {
    const user = userEvent.setup();
    useKeyboardShortcutsStore.setState({
      startEditing: (editingId) => useKeyboardShortcutsStore.setState({ editingId }),
      stopEditing: () => useKeyboardShortcutsStore.setState({ editingId: null }),
      setBinding: (id, currentBinding) => useKeyboardShortcutsStore.setState(({ shortcuts }) => ({
        shortcuts: { ...shortcuts, [id]: { ...shortcuts[id], currentBinding } }, editingId: null,
      })),
      resetBinding: (id) => useKeyboardShortcutsStore.getState().setBinding(id, 'Meta+K'),
    });
    render(<KeyboardShortcutsSettingsView />);
    const binding = screen.getByRole('button', { name: /Command Palette/ });
    binding.focus();
    await user.keyboard('{Enter}');
    expect(binding).toHaveFocus();
    expect(binding).toHaveAccessibleName(/Press a key combo/);
    await user.keyboard('{Escape}');
    expect(binding).toHaveFocus();
    expect(binding).toHaveAccessibleName(/Command Palette.*K/);
    await user.keyboard(' {Control>}p{/Control}');
    expect(binding).toHaveFocus();
    expect(binding).toHaveAccessibleName(/Command Palette.*P/i);
    await user.tab({ shift: true });
    expect(screen.getByRole('button', { name: 'Reset Command Palette to default' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(binding).toHaveFocus();
    expect(binding).toHaveAccessibleName(/Command Palette.*K/);
  });

  it('lists the five Chrome panel slots and toggle without retired tab rows', () => {
    useKeyboardShortcutsStore.setState({ shortcuts: buildShortcuts(CHROME_SHORTCUTS, { 'tab-1': 'Meta+P' }) });
    render(<KeyboardShortcutsSettingsView />);
    for (let index = 1; index <= 5; index++) expect(screen.getByTestId(`shortcut-row-panel-surface-${index}`)).toBeInTheDocument();
    expect(screen.getByTestId('shortcut-row-toggle-agent-panel')).toBeInTheDocument();
    expect(screen.queryAllByTestId(/^shortcut-row-tab-/)).toHaveLength(0);
  });

  it('shows clipboard compatibility toggle', () => {
    render(<KeyboardShortcutsSettingsView />);
    expect(screen.getByText('Clipboard compatibility')).toBeInTheDocument();
  });

  it('hides Reset All button when no overrides exist', () => {
    render(<KeyboardShortcutsSettingsView />);
    expect(screen.queryByText('Reset all to defaults')).not.toBeInTheDocument();
  });

  it('offers a named reset for the modified shortcut alongside Reset All', () => {
    useKeyboardShortcutsStore.setState({
      shortcuts: {
        'command-palette': {
          id: 'command-palette',
          label: 'Command Palette',
          category: 'General',
          defaultBinding: 'Meta+K',
          currentBinding: 'Meta+P', // modified
        },
      },
    });

    render(<KeyboardShortcutsSettingsView />);
    expect(screen.getByText('Reset all to defaults')).toBeInTheDocument();
    const reset = screen.getByRole('button', { name: 'Reset Command Palette to default' });
    expect(reset).toHaveAttribute('title', 'Reset to default');
    expect(reset).toHaveClass('w-7', 'h-7', 'px-0');
    expect(reset.querySelector('svg')?.parentElement).toHaveClass('[&>svg]:w-4', '[&>svg]:h-4');
    fireEvent.click(reset);
    expect(mockResetBinding).toHaveBeenCalledWith('command-palette');
  });

  it('calls resetAll when Reset All button clicked', () => {
    useKeyboardShortcutsStore.setState({
      shortcuts: {
        'command-palette': {
          id: 'command-palette',
          label: 'Command Palette',
          category: 'General',
          defaultBinding: 'Meta+K',
          currentBinding: 'Meta+P',
        },
      },
    });

    render(<KeyboardShortcutsSettingsView />);
    fireEvent.click(screen.getByText('Reset all to defaults'));
    expect(mockResetAll).toHaveBeenCalled();
  });

  it('loads clipboard settings on mount', () => {
    render(<KeyboardShortcutsSettingsView />);
    expect(mockLoadClipboard).toHaveBeenCalled();
  });

  it('shows an action left unbound by a conflicting user binding', () => {
    useKeyboardShortcutsStore.setState((st) => ({
      shortcuts: {
        ...st.shortcuts,
        'panel-surface-1': { id: 'panel-surface-1', label: 'Files Panel', category: 'Panel', defaultBinding: 'Meta+1', currentBinding: '', conflictWith: 'toggle-help' },
        'toggle-help': { id: 'toggle-help', label: 'Toggle Help', category: 'General', defaultBinding: 'Meta+Shift+/', currentBinding: 'Meta+1' },
      },
    }));
    render(<KeyboardShortcutsSettingsView />);
    const row = screen.getByTestId('shortcut-row-panel-surface-1');
    expect(row.textContent).toContain('Unbound');
    expect(row.textContent).toContain('Toggle Help');
    expect(row.querySelector('[title="Reset to default"]')).toBeNull();
  });
});
