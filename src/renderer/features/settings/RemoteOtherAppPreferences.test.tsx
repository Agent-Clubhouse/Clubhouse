import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ClipboardPreference } from '../../../shared/remote-clipboard-security-preferences';
import type { EditorTextPreference } from '../../../shared/remote-editor-preferences';
import type { OtherAppPreferences } from '../../../shared/remote-other-app-preferences';
import { EDITOR_SETTINGS } from '../../../shared/settings-definitions';
import { remoteControlReason } from './remoteCapabilityReasons';
import { RemoteEditorSettingsView, RemoteKeyboardShortcutsSettingsView } from './RemoteOtherAppPreferences';
import type { RemotePageProps } from './remotePageParts';

function makePageProps(overrides: Partial<RemotePageProps> = {}): RemotePageProps {
  return {
    satelliteId: 'sat-mini',
    fingerprint: 'fp-mini',
    hostName: 'Mac Mini',
    connected: true,
    generation: 1,
    ...overrides,
  };
}

function makeEditorPref(
  fallback: string,
  stored: EditorTextPreference['stored'],
  resolved: EditorTextPreference['resolved'],
): EditorTextPreference {
  return {
    stored,
    default: fallback,
    resolved,
    effective: { state: 'unavailable', reason: 'host-cache-unobserved' },
  };
}

function makeClipboardPref(
  stored: ClipboardPreference['stored'],
  resolved: ClipboardPreference['resolved'],
  platformDefault = false,
): ClipboardPreference {
  return {
    stored,
    default: { value: platformDefault, source: 'default', reason: 'platform' },
    resolved,
    effective: { state: 'unavailable', reason: 'host-cache-unobserved' },
  };
}

function makePreferences(overrides: Partial<OtherAppPreferences> = {}): OtherAppPreferences {
  return {
    version: 1,
    update: { version: 1, state: 'unavailable', reason: 'unreadable' },
    clipboard: {
      version: 1,
      state: 'recorded',
      scope: 'clipboard',
      clipboardObserved: false,
      clipboardCompat: makeClipboardPref(
        { state: 'stored', value: true },
        { state: 'resolved', value: true, source: 'stored' },
      ),
    },
    editor: {
      version: 1,
      state: 'recorded',
      scope: 'preferences',
      editorObserved: false,
      commandTreatment: 'text',
      editorCommand: makeEditorPref(
        EDITOR_SETTINGS.defaults.editorCommand,
        { state: 'stored', value: 'cursor' },
        { state: 'resolved', value: 'cursor', source: 'stored' },
      ),
      editorName: makeEditorPref(
        EDITOR_SETTINGS.defaults.editorName,
        { state: 'stored', value: 'Cursor' },
        { state: 'resolved', value: 'Cursor', source: 'stored' },
      ),
    },
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('RemoteEditorSettingsView', () => {
  it('renders recorded editor name and command as read-only fields with capability notices', async () => {
    window.clubhouse.annexClient.getOtherAppPreferences = vi.fn(async () => makePreferences());

    render(<RemoteEditorSettingsView {...makePageProps()} />);

    const page = screen.getByTestId('remote-editor-settings');
    expect(within(page).getByRole('heading', { name: 'External editor' })).toBeInTheDocument();
    expect(page).toHaveTextContent('Read-only external editor preferences from this computer.');

    expect(await screen.findByText('Cursor')).toBeInTheDocument();
    expect(screen.getByText('cursor')).toBeInTheDocument();
    expect(window.clubhouse.annexClient.getOtherAppPreferences).toHaveBeenCalledWith('fp-mini');

    const editorNameRow = screen.getByText('Editor name').closest('div')?.parentElement;
    const editorCommandRow = screen.getByText('Editor command').closest('div')?.parentElement;
    expect(editorNameRow).toHaveTextContent(remoteControlReason('app.editor.preset', 'Mac Mini'));
    expect(editorCommandRow).toHaveTextContent(remoteControlReason('app.editor.custom-command', 'Mac Mini'));
    expect(screen.getByRole('heading', { name: 'HTML previews' })).toBeInTheDocument();
    expect(screen.getByText('Remembered remote content choices')).toBeInTheDocument();
    expect(screen.getByText(remoteControlReason('app.editor.html-preview-choices', 'Mac Mini'))).toBeInTheDocument();

    // Read-only page exposes no editable inputs or switches.
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('formats empty strings as Empty and unavailable preferences as Unavailable', async () => {
    window.clubhouse.annexClient.getOtherAppPreferences = vi.fn(async () => makePreferences({
      editor: {
        version: 1,
        state: 'recorded',
        scope: 'preferences',
        editorObserved: false,
        commandTreatment: 'text',
        editorName: makeEditorPref(
          EDITOR_SETTINGS.defaults.editorName,
          { state: 'stored', value: '' },
          { state: 'resolved', value: '', source: 'stored' },
        ),
        editorCommand: makeEditorPref(
          EDITOR_SETTINGS.defaults.editorCommand,
          { state: 'unavailable', reason: 'unreadable' },
          { state: 'unavailable', reason: 'unreadable' },
        ),
      },
    }));

    render(<RemoteEditorSettingsView {...makePageProps()} />);

    expect(await screen.findByText('Empty')).toBeInTheDocument();
    expect(screen.getByText('Unavailable')).toBeInTheDocument();
  });

  it('shows disconnected status, disables Refresh, and avoids IPC calls when offline', () => {
    const spy = vi.fn();
    window.clubhouse.annexClient.getOtherAppPreferences = spy;

    render(<RemoteEditorSettingsView {...makePageProps({ connected: false })} />);

    expect(screen.getByRole('button', { name: 'Refresh' })).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent('Reconnect to Mac Mini to read its editor preferences.');
    expect(screen.getByText(remoteControlReason('app.editor.preset', 'Mac Mini'))).toBeInTheDocument();
    expect(spy).not.toHaveBeenCalled();
  });

  it('shows loading status while reading and shows unavailable editor snapshot reasons', async () => {
    let resolveRead!: (value: OtherAppPreferences) => void;
    window.clubhouse.annexClient.getOtherAppPreferences = vi.fn(
      () => new Promise<OtherAppPreferences>((resolve) => { resolveRead = resolve; }),
    );

    render(<RemoteEditorSettingsView {...makePageProps()} />);

    expect(screen.getByRole('status')).toHaveTextContent('Reading editor preferences from Mac Mini…');

    await act(async () => {
      resolveRead(makePreferences({ editor: { version: 1, state: 'unavailable', reason: 'invalid' } }));
    });
    expect(await screen.findByText('Editor preferences on Mac Mini are unavailable (invalid).')).toBeInTheDocument();
    expect(screen.queryByText('Editor name')).toBeNull();
  });

  it.each([
    { label: 'rejected IPC call', reply: () => Promise.reject(new Error('PRIVATE_ERR')) },
    { label: 'malformed payload', reply: () => Promise.resolve({ version: 1, bad: 'PRIVATE_DATA' } as unknown as OtherAppPreferences) },
  ])('shows a safe error message on $label and reloads cleanly via Refresh', async ({ reply }) => {
    const readSpy = vi.fn<typeof window.clubhouse.annexClient.getOtherAppPreferences>()
      .mockImplementationOnce(reply)
      .mockResolvedValueOnce(makePreferences());
    window.clubhouse.annexClient.getOtherAppPreferences = readSpy;

    render(<RemoteEditorSettingsView {...makePageProps()} />);

    await screen.findByText('Could not read editor preferences on Mac Mini. It may be offline or need a newer Clubhouse.');
    expect(document.body.textContent).not.toContain('PRIVATE_');

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText('Cursor')).toBeInTheDocument();
    expect(readSpy).toHaveBeenCalledTimes(2);
  });

  it('drops late answers when connection generation changes', async () => {
    let resolveOld!: (value: OtherAppPreferences) => void;
    const readSpy = vi.fn<typeof window.clubhouse.annexClient.getOtherAppPreferences>()
      .mockImplementationOnce(() => new Promise<OtherAppPreferences>((resolve) => { resolveOld = resolve; }))
      .mockResolvedValueOnce(makePreferences());
    window.clubhouse.annexClient.getOtherAppPreferences = readSpy;

    const { rerender } = render(<RemoteEditorSettingsView {...makePageProps({ generation: 1 })} />);
    rerender(<RemoteEditorSettingsView {...makePageProps({ generation: 2 })} />);

    expect(await screen.findByText('Cursor')).toBeInTheDocument();

    await act(async () => {
      resolveOld(makePreferences({
        editor: {
          version: 1,
          state: 'recorded',
          scope: 'preferences',
          editorObserved: false,
          commandTreatment: 'text',
          editorCommand: makeEditorPref(
            EDITOR_SETTINGS.defaults.editorCommand,
            { state: 'stored', value: 'vim' },
            { state: 'resolved', value: 'vim', source: 'stored' },
          ),
          editorName: makeEditorPref(
            EDITOR_SETTINGS.defaults.editorName,
            { state: 'stored', value: 'Old Vim' },
            { state: 'resolved', value: 'Old Vim', source: 'stored' },
          ),
        },
      }));
    });
    await waitFor(() => expect(screen.getByText('Cursor')).toBeInTheDocument());
    expect(screen.queryByText('Old Vim')).toBeNull();
  });
});

describe('RemoteKeyboardShortcutsSettingsView', () => {
  it.each([
    {
      label: 'stored On',
      pref: makeClipboardPref({ state: 'stored', value: true }, { state: 'resolved', value: true, source: 'stored' }),
      expected: 'On',
    },
    {
      label: 'platform default Off',
      pref: makeClipboardPref({ state: 'absent', source: 'missing' }, { state: 'resolved', value: false, source: 'default', reason: 'platform' }, false),
      expected: 'Off',
    },
    {
      label: 'unavailable preference',
      pref: makeClipboardPref({ state: 'unavailable', reason: 'unreadable' }, { state: 'unavailable', reason: 'unreadable' }),
      expected: 'Unavailable',
    },
  ])('renders recorded clipboard compatibility ($label) with read-only capability notices', async ({ pref, expected }) => {
    window.clubhouse.annexClient.getOtherAppPreferences = vi.fn(async () => makePreferences({
      clipboard: {
        version: 1,
        state: 'recorded',
        scope: 'clipboard',
        clipboardObserved: false,
        clipboardCompat: pref,
      },
    }));

    render(<RemoteKeyboardShortcutsSettingsView {...makePageProps()} />);

    const page = screen.getByTestId('remote-keyboard-shortcuts-settings');
    expect(within(page).getByRole('heading', { name: 'Keyboard shortcuts' })).toBeInTheDocument();
    expect(page).toHaveTextContent('Keyboard bindings and clipboard compatibility.');

    expect(await screen.findByText(expected)).toBeInTheDocument();
    expect(screen.getByText(remoteControlReason('app.keyboard-shortcuts.clipboard-compat', 'Mac Mini'))).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Shortcuts' })).toBeInTheDocument();
    expect(screen.getByText('App and plugin shortcuts')).toBeInTheDocument();
    expect(screen.getByText(remoteControlReason('app.keyboard-shortcuts.app-binding', 'Mac Mini'))).toBeInTheDocument();

    expect(screen.queryByRole('switch')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('shows disconnected state and disables Refresh when offline', () => {
    const spy = vi.fn();
    window.clubhouse.annexClient.getOtherAppPreferences = spy;

    render(<RemoteKeyboardShortcutsSettingsView {...makePageProps({ connected: false })} />);

    expect(screen.getByRole('button', { name: 'Refresh' })).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent('Reconnect to Mac Mini to read its clipboard preference.');
    expect(screen.queryByText('Clipboard compatibility')).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });

  it('shows loading status, handles unavailable clipboard snapshot, and recovers from errors on Refresh', async () => {
    let resolveFirst!: (value: OtherAppPreferences) => void;
    const readSpy = vi.fn<typeof window.clubhouse.annexClient.getOtherAppPreferences>()
      .mockImplementationOnce(() => new Promise<OtherAppPreferences>((resolve) => { resolveFirst = resolve; }))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(makePreferences());
    window.clubhouse.annexClient.getOtherAppPreferences = readSpy;

    render(<RemoteKeyboardShortcutsSettingsView {...makePageProps()} />);
    expect(screen.getByRole('status')).toHaveTextContent('Reading clipboard preference from Mac Mini…');

    await act(async () => {
      resolveFirst(makePreferences({ clipboard: { version: 1, state: 'unavailable', reason: 'changed' } }));
    });
    expect(await screen.findByText('Clipboard preference on Mac Mini is unavailable (changed).')).toBeInTheDocument();
    expect(screen.queryByText('Clipboard compatibility')).toBeNull();

    // Refresh hits an error.
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText('Could not read clipboard preference on Mac Mini.')).toBeInTheDocument();

    // Refresh again recovers to recorded state.
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText('On')).toBeInTheDocument();
    expect(readSpy).toHaveBeenCalledTimes(3);
  });
});
