import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FeedbackStatus } from '../../../shared/feedback-types';
import type { ManagedLibraryPage } from '../../../shared/remote-managed-library';
import type { OtherAppPreferences } from '../../../shared/remote-other-app-preferences';
import { EDITOR_SETTINGS } from '../../../shared/settings-definitions';
import {
  RemoteDisplaySettingsView,
  RemoteEditorSettingsView,
  RemoteFeedbackSettingsView,
  RemoteKeyboardShortcutsSettingsView,
  RemoteLoggingSettingsView,
  RemoteManagedPartLibraryView,
  RemoteOrchestratorSettingsView,
} from './RemoteSettingsPages';

const PAGE = { satelliteId: 'mini', fingerprint: 'fp', hostName: 'Mac Mini', connected: true, generation: 1 };
/** The bridge of the test setup, with what a test has the computer answer. */
const host = () => window.clubhouse.annexClient as unknown as Record<string, ReturnType<typeof vi.fn>>;
const button = (name: string) => screen.getByRole('button', { name });

beforeEach(() => {
  host().getAppSettings = vi.fn(async () => ({ version: 1, revision: 'a', startup: { safeMode: false }, catalog: [] }));
  host().getAgentAppDefaults = vi.fn(async () => ({ version: 1, state: 'unavailable', reason: 'unreadable' }));
});

describe('the managed library of a paired computer', () => {
  const selection = 'a'.repeat(64);
  const page = (kind: 'skill' | 'mcp', offset: number, ids: string[]): ManagedLibraryPage => ({
    version: 1, state: 'recorded', kind, offset, selection, total: 26, next: offset ? null : 25, payloadsVerified: false,
    rows: ids.map((id) => ({ id, kind, name: `Part ${id}`, revision: 1, builtin: false, source: 'user', description: null })),
  });
  const ids = Array.from({ length: 25 }, (_, i) => `p${i}`);
  const first = page('skill', 0, ids), second = page('skill', 25, ['last']);

  it('goes to the next page and back within one selection, and Refresh starts over', async () => {
    const read = host().getManagedLibrary = vi.fn(async (_host, query) => (query.offset ? second : first));
    render(<RemoteManagedPartLibraryView kind="skill" {...PAGE} />);
    expect(await screen.findByText('Showing entries 1 to 25 of 26.')).toBeInTheDocument();
    expect(button('Previous page')).toBeDisabled();
    fireEvent.click(button('Next page'));
    expect(screen.queryByText('Part p0')).not.toBeInTheDocument();
    expect(await screen.findByText('Part last')).toBeInTheDocument();
    expect(read).toHaveBeenLastCalledWith('fp', { kind: 'skill', offset: 25, selection });
    expect(button('Next page')).toBeDisabled();
    fireEvent.click(button('Previous page'));
    await screen.findByText('Part p0');
    expect(read).toHaveBeenLastCalledWith('fp', { kind: 'skill', offset: 0, selection });
    for (let calls = 4; calls <= 5; calls++) {
      fireEvent.click(button('Refresh'));
      await waitFor(() => expect(read).toHaveBeenCalledTimes(calls));
      expect(read).toHaveBeenLastCalledWith('fp', { kind: 'skill' });
      await screen.findByText('Part p0');
    }
  });

  it.each([
    ['another kind', page('mcp', 0, ids)],
    ['another page', second],
    ['something else', { hello: 1 }],
  ])('shows no answer for %s', async (_what, answer) => {
    host().getManagedLibrary = vi.fn(async () => answer);
    render(<RemoteManagedPartLibraryView kind="skill" {...PAGE} />);
    expect(await screen.findByText('Could not read the library on Mac Mini. It may be offline or need a newer Clubhouse.')).toBeInTheDocument();
    expect(screen.queryByText(/Showing entries/)).not.toBeInTheDocument();
  });
});

describe('the editor and clipboard preferences of a paired computer', () => {
  it.each([
    [RemoteEditorSettingsView, 'Editor name', /Could not read editor preferences on Mac Mini/],
    [RemoteKeyboardShortcutsSettingsView, 'Clipboard compatibility', /Could not read clipboard preference on Mac Mini/],
  ])('are gone once reading them again fails', async (View, label, failed) => {
    const saved = <T,>(value: T) => ({
      stored: { state: 'stored' as const, value }, resolved: { state: 'resolved' as const, value, source: 'stored' as const }, effective: { state: 'unavailable' as const, reason: 'host-cache-unobserved' as const },
    });
    const { editorCommand, editorName } = EDITOR_SETTINGS.defaults;
    const answer: OtherAppPreferences = {
      version: 1,
      update: { version: 1, state: 'unavailable', reason: 'unreadable' },
      clipboard: { version: 1, state: 'recorded', scope: 'clipboard', clipboardObserved: false, clipboardCompat: { ...saved(true), default: { value: false, source: 'default', reason: 'platform' } } },
      editor: {
        version: 1, state: 'recorded', scope: 'preferences', editorObserved: false, commandTreatment: 'text',
        editorCommand: { ...saved('code'), default: editorCommand }, editorName: { ...saved('My editor'), default: editorName },
      },
    };
    host().getOtherAppPreferences = vi.fn().mockResolvedValueOnce(answer).mockRejectedValue(new Error('offline'));
    render(<View {...PAGE} />);
    expect(await screen.findByText(label)).toBeInTheDocument();
    fireEvent.click(button('Refresh'));
    expect(await screen.findByText(failed)).toBeInTheDocument();
    expect(screen.queryByText(label)).not.toBeInTheDocument();
  });
});

describe('a paired computer that still lists an official pack (#2755)', () => {
  it('shows the built-in once, selected', async () => {
    host().appGetTheme = vi.fn(async () => ({ settings: { themeId: 'plugin:fall-themes:maple' }, revision: 'r', availableThemes: [
      { id: 'maple', name: 'Maple' }, { id: 'plugin:fall-themes:maple', name: 'Maple', source: 'plugin' }, { id: 'plugin:acme:maple', name: 'Acme Maple', source: 'plugin' },
    ] }));
    render(<RemoteDisplaySettingsView {...PAGE} />);
    const select = await screen.findByLabelText('Theme');
    expect(select).toHaveValue('maple');
    expect([...select.querySelectorAll('option')].map((option) => option.value)).toEqual(['maple', 'plugin:acme:maple']);
  });
});

describe('theme pairs on a paired computer', () => {
  it('selects the concrete host palette when the host names a future pair', async () => {
    host().appGetTheme = vi.fn(async () => ({
      settings: { themeId: 'polar-night' },
      paired: { pairId: 'future-pair', appearance: 'dark' as const, side: 'dark' as const },
      revision: 'r',
      availableThemes: [{ id: 'polar-night', name: 'Polar Night', type: 'dark' as const, source: 'builtin' as const }],
    }));
    render(<RemoteDisplaySettingsView {...PAGE} />);
    expect(await screen.findByLabelText('Theme')).toHaveValue('polar-night');
    expect(screen.getByRole('option', { name: 'Polar Night' })).toBeInTheDocument();
  });

  it('sends pair identity and appearance as separate revisioned writes', async () => {
    const first = {
      settings: { themeId: 'seattle' },
      paired: { pairId: 'daffodil', appearance: 'system', side: 'dark' } as const,
      revision: 'pair-rev',
      availableThemes: [],
    };
    host().appGetTheme = vi.fn(async () => first);
    host().appSaveTheme = vi.fn().mockResolvedValueOnce({
      ...first, settings: { themeId: 'moonrise' }, paired: { ...first.paired, pairId: 'horizon' }, revision: 'appearance-rev',
    }).mockResolvedValueOnce({
      ...first, settings: { themeId: 'bluebell' }, paired: { pairId: 'horizon', appearance: 'light', side: 'light' }, revision: 'last-rev',
    });
    render(<RemoteDisplaySettingsView {...PAGE} />);
    expect(await screen.findByLabelText('Theme')).toHaveValue('pair:daffodil');
    expect(screen.getByLabelText('Appearance')).toHaveValue('system');
    fireEvent.change(screen.getByLabelText('Theme'), { target: { value: 'pair:horizon' } });
    await waitFor(() => expect(screen.getByLabelText('Theme')).toHaveValue('pair:horizon'));
    expect(host().appSaveTheme).toHaveBeenLastCalledWith('fp', { expectedRevision: 'pair-rev', pairId: 'horizon' });
    expect(screen.getByLabelText('Appearance')).toHaveValue('system');
    fireEvent.change(screen.getByLabelText('Appearance'), { target: { value: 'light' } });
    await waitFor(() => expect(screen.getByLabelText('Appearance')).toHaveValue('light'));
    expect(host().appSaveTheme).toHaveBeenLastCalledWith('fp', { expectedRevision: 'appearance-rev', appearance: 'light' });
  });
});

describe('a change on a paired computer that fails', () => {
  it('keeps the theme and says to refresh', async () => {
    host().appGetTheme = vi.fn(async () => ({ settings: { themeId: 'a' }, revision: 'r', availableThemes: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B', source: 'plugin' }] }));
    host().appSaveTheme = vi.fn(async () => { throw new Error('conflict'); });
    render(<RemoteDisplaySettingsView {...PAGE} />);
    fireEvent.change(await screen.findByLabelText('Theme'), { target: { value: 'b' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save theme on Mac Mini. Refresh and try again.');
    expect(screen.getByLabelText('Theme')).toHaveValue('a');
  });

  it('says why an agent default was refused, and leaves the other defaults', async () => {
    host().appGetDefaultAccess = vi.fn(async () => ({ level: 'ask', revision: 'r1' }));
    host().appGetHeadlessSettings = vi.fn(async () => ({ defaultMode: 'headless', revision: 'r2' }));
    host().appGetOrchestratorSettings = vi.fn(async () => ({ settings: { enabled: ['claude-code'] }, revision: 'r3', registeredProviders: [{ id: 'claude-code', displayName: 'Claude Code' }, { id: 'codex-cli', displayName: 'Codex CLI' }] }));
    host().appSaveHeadlessSettings = vi.fn(async () => { throw new Error('Saved on another computer meanwhile.'); });
    host().appSaveOrchestratorSettings = vi.fn(async (_host, patch) => ({ settings: { enabled: patch.enabled }, revision: 'r4', registeredProviders: [{ id: 'codex-cli', displayName: 'Codex CLI' }] }));
    render(<RemoteOrchestratorSettingsView {...PAGE} />);
    fireEvent.change(await screen.findByLabelText('Quick agent mode'), { target: { value: 'interactive' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('Saved on another computer meanwhile.');
    fireEvent.click(screen.getByLabelText('Enable Codex CLI'));
    await waitFor(() => expect(host().appSaveOrchestratorSettings).toHaveBeenCalledWith('fp', { expectedRevision: 'r3', enabled: ['claude-code', 'codex-cli'] }));
    await waitFor(() => expect(screen.getByLabelText('Enable Codex CLI')).toBeChecked());
    expect(screen.getByLabelText('Default access')).toHaveValue('ask');
    fireEvent.click(screen.getByLabelText('Enable Codex CLI'));
    await waitFor(() => expect(host().appSaveOrchestratorSettings).toHaveBeenLastCalledWith('fp', { expectedRevision: 'r4', enabled: ['claude-code'] }));
  });

  it('shows a refused telemetry change under its own destination, keeps what was typed and lets go of it on Cancel', async () => {
    const status = { exportPaused: false, enabled: true, running: true, destinations: [], sampleRate: 1, azure: { configured: true }, otlp: { configured: true }, secureStorage: 'available', offlineItems: 0 };
    host().appGetLoggingSettings = vi.fn(async () => { throw new Error('offline'); });
    host().appGetLoggingNamespaces = vi.fn(async () => ({ namespaces: [] }));
    host().appGetTelemetryStatus = vi.fn(async () => status);
    host().appSaveTelemetryOtlp = vi.fn(async () => ({ ok: false, reason: 'invalid', message: 'HTTPS is required.', status }));
    render(<RemoteLoggingSettingsView {...PAGE} />);
    expect(await screen.findByText('Could not read logging settings on Mac Mini.')).toBeInTheDocument();
    const azure = within(await screen.findByTestId('remote-telemetry-azure-controls')), otlp = within(screen.getByTestId('remote-telemetry-otlp-controls'));
    // Both can be open at once.
    fireEvent.click(azure.getByRole('button', { name: 'Replace' }));
    fireEvent.click(otlp.getByRole('button', { name: 'Replace' }));
    expect(azure.getByLabelText('Azure connection string')).toBeInTheDocument();
    fireEvent.change(otlp.getByLabelText('OTLP endpoint'), { target: { value: 'http://collector.test' } });
    fireEvent.click(otlp.getByRole('button', { name: 'Save OTLP' }));
    expect(await screen.findByTestId('remote-telemetry-otlp-error')).toHaveTextContent('HTTPS is required.');
    expect(screen.queryByTestId('remote-telemetry-azure-error')).not.toBeInTheDocument();
    expect(otlp.getByLabelText('OTLP endpoint')).toHaveValue('http://collector.test');
    fireEvent.click(otlp.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByTestId('remote-telemetry-otlp-error')).not.toBeInTheDocument();
    fireEvent.click(otlp.getByRole('button', { name: 'Replace' }));
    expect(otlp.getByLabelText('OTLP endpoint')).toHaveValue('');
  });
});

describe('answers that cross on the way', () => {
  it('keeps a setting that a Refresh brought in while another one was saved', async () => {
    const providers = { settings: { enabled: [] }, revision: 'r3', registeredProviders: [] };
    host().appGetDefaultAccess = vi.fn(async () => ({ level: 'ask', revision: 'r1' }));
    host().appGetHeadlessSettings = vi.fn().mockResolvedValueOnce({ defaultMode: 'headless', revision: 'old' }).mockResolvedValue({ defaultMode: 'interactive', revision: 'new' });
    host().appGetOrchestratorSettings = vi.fn(async () => providers);
    let saved!: (value: unknown) => void;
    host().appSetDefaultAccess = vi.fn(() => new Promise((resolve) => { saved = resolve; }));
    host().appSaveHeadlessSettings = vi.fn(async () => ({ defaultMode: 'headless', revision: 'newer' }));
    render(<RemoteOrchestratorSettingsView {...PAGE} />);
    await screen.findByLabelText('Default access');
    fireEvent.click(button('Refresh'));
    fireEvent.change(screen.getByLabelText('Default access'), { target: { value: 'auto' } });
    await waitFor(() => expect(screen.getByLabelText('Quick agent mode')).toHaveValue('interactive'));
    await act(async () => { saved({ level: 'auto', revision: 'r2' }); });
    expect(screen.getByLabelText('Default access')).toHaveValue('auto');
    expect(screen.getByLabelText('Quick agent mode')).toHaveValue('interactive');
    fireEvent.change(screen.getByLabelText('Quick agent mode'), { target: { value: 'headless' } });
    await waitFor(() => expect(host().appSaveHeadlessSettings).toHaveBeenCalledWith('fp', { expectedRevision: 'new', defaultMode: 'headless' }));
  });

  it('leaves the next connection’s settings alone when telemetry saved over the one before', async () => {
    const status = { exportPaused: false, enabled: true, running: true, destinations: [], sampleRate: 1, azure: { configured: false }, otlp: { configured: false }, secureStorage: 'available', offlineItems: 0 };
    host().appGetLoggingSettings = vi.fn(async () => { throw new Error('offline'); });
    host().appGetLoggingNamespaces = vi.fn(async () => ({ namespaces: [] }));
    host().appGetTelemetryStatus = vi.fn(async () => status);
    let saved!: (value: unknown) => void;
    host().appSaveTelemetryAzure = vi.fn(() => new Promise((resolve) => { saved = resolve; }));
    const view = render(<RemoteLoggingSettingsView {...PAGE} />);
    fireEvent.change(await screen.findByLabelText('Azure connection string'), { target: { value: 'InstrumentationKey=x' } });
    fireEvent.click(button('Save'));
    view.rerender(<RemoteLoggingSettingsView {...PAGE} generation={2} />);
    await waitFor(() => expect(screen.getByLabelText('Azure connection string')).toBeEnabled());
    expect(screen.getByLabelText('Azure connection string')).toHaveValue('');
    expect(host().getAppSettings).toHaveBeenCalledTimes(2);
    await act(async () => { saved({ ok: true, status: { ...status, azure: { configured: true } } }); });
    expect(host().getAppSettings).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('remote-telemetry-azure-saved')).not.toBeInTheDocument();
  });
});

describe('Feedback on a paired computer', () => {
  const status = (over: Partial<FeedbackStatus> = {}) => ({
    started: true, state: 'disconnected', connected: false, enrolled: true, canCapture: false, notice: null, expiresAt: null, storage: { available: true },
    outbox: { state: 'idle', pending: 0, blocked: 0, heldForEnrollment: 0, heldBytes: 0, heldUnreadable: 0, heldUnreadableBytes: 0, releaseToken: null, clearToken: null, bytes: 0, maxItems: 10, maxBytes: 1 }, received: [], ...over,
  });

  it.each([
    [{ forgotten: false }, 'Couldn\'t disconnect on Mac Mini. The saved access couldn\'t be removed from secure storage.'],
    [{ forgotten: true, revoked: false }, 'Disconnected on Mac Mini. The server couldn\'t be told; the access will lapse on its own.'],
    [{ forgotten: true, revoked: true }, 'Disconnected on Mac Mini.'],
    [undefined, 'Couldn\'t disconnect on Mac Mini.'],
  ])('says how disconnecting went: %j', async (answer, message) => {
    host().appGetFeedbackStatus = vi.fn(async () => status());
    host().appDisconnectFeedback = vi.fn(async () => { if (!answer) throw new Error('secret detail'); return { ...answer, status: status({ enrolled: false }) }; });
    render(<RemoteFeedbackSettingsView {...PAGE} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect' }));
    expect((await screen.findByTestId('remote-feedback-message')).textContent).toBe(message);
    expect(screen.queryByTestId('remote-feedback-enrolled') !== null).toBe(!answer);
  });

  it('drops the message and a late answer of the connection before', async () => {
    host().appGetFeedbackStatus = vi.fn(async () => status());
    let finish!: (value: unknown) => void;
    host().appConnectFeedback = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
    const view = render(<RemoteFeedbackSettingsView {...PAGE} />);
    fireEvent.change(await screen.findByLabelText('Invitation'), { target: { value: 'invitation' } });
    fireEvent.click(button('Connect'));
    view.rerender(<RemoteFeedbackSettingsView {...PAGE} generation={2} />);
    expect(await screen.findByLabelText('Invitation')).toBeEnabled();
    await act(async () => { finish({ connected: true, status: status({ connected: true }) }); });
    expect(screen.queryByTestId('remote-feedback-connected')).not.toBeInTheDocument();
    expect(screen.queryByTestId('remote-feedback-message')).not.toBeInTheDocument();
  });
});
