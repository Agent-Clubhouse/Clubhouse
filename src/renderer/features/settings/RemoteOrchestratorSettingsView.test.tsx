import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACCESS_LEVELS, accessLabel } from '../../../shared/agent-access';
import type {
  RemoteDefaultAccessRequest,
  RemoteDefaultAccessResponse,
  RemoteHeadlessSettingsPatch,
  RemoteHeadlessSettingsResponse,
  RemoteOrchestratorHookServerRequest,
  RemoteOrchestratorSettingsPatch,
  RemoteOrchestratorSettingsResponse,
} from '../../../shared/remote-app-parity';
import type { RemoteAppSetting, RemoteAppSettings } from '../../../shared/remote-app-settings';
import { remoteControlReason } from './remoteCapabilityReasons';
import type { RemotePageProps } from './remotePageParts';
import { RemoteOrchestratorSettingsView } from './RemoteOrchestratorSettingsView';

const PAGE: RemotePageProps = {
  satelliteId: 'mini',
  fingerprint: 'fp-mini',
  hostName: 'Mac Mini',
  connected: true,
  generation: 1,
};

const REV = 'a'.repeat(64);

function catalogRow(overrides: Partial<RemoteAppSetting> & Pick<RemoteAppSetting, 'key' | 'effective'>): RemoteAppSetting {
  return {
    revision: REV,
    stored: overrides.effective,
    source: 'saved',
    writable: true,
    ...overrides,
  };
}

function makeAppSettings(catalog: RemoteAppSetting[] = []): RemoteAppSettings {
  return {
    version: 1,
    revision: REV,
    richChatContent: { stored: true, effective: true, source: 'saved' },
    startup: { safeMode: false },
    catalog,
  };
}

function makeAccess(overrides: Partial<RemoteDefaultAccessResponse> = {}): RemoteDefaultAccessResponse {
  return { level: 'ask', revision: 'rev-access-1', ...overrides };
}

function makeHeadless(overrides: Partial<RemoteHeadlessSettingsResponse> = {}): RemoteHeadlessSettingsResponse {
  return { defaultMode: 'headless', projectOverridesById: {}, revision: 'rev-headless-1', ...overrides };
}

function makeOrchestrators(overrides: Partial<RemoteOrchestratorSettingsResponse> = {}): RemoteOrchestratorSettingsResponse {
  return {
    settings: { enabled: ['claude-code'] },
    registeredProviders: [
      { id: 'claude-code', displayName: 'Claude Code' },
      { id: 'codex-cli', displayName: 'Codex' },
      { id: 'copilot-cli', displayName: 'GitHub Copilot' },
    ],
    revision: 'rev-orch-1',
    ...overrides,
  };
}

beforeEach(() => {
  window.clubhouse.annexClient.getAppSettings = vi.fn(async () => makeAppSettings([
    catalogRow({ key: 'experimental.chat', effective: true }),
    catalogRow({ key: 'experimental.richChatContent', effective: false }),
    catalogRow({ key: 'chatRuntime.claude-code', effective: 'chat' }),
    catalogRow({ key: 'chatRuntime.codex-cli', effective: 'terminal' }),
  ]));
  window.clubhouse.annexClient.patchAppSettings = vi.fn(async () => makeAppSettings());
  window.clubhouse.annexClient.appGetDefaultAccess = vi.fn(async () => makeAccess());
  window.clubhouse.annexClient.appSetDefaultAccess = vi.fn(async (_fp: string, req: RemoteDefaultAccessRequest) => makeAccess({
    level: req.level,
    revision: 'rev-access-2',
  }));
  window.clubhouse.annexClient.appGetHeadlessSettings = vi.fn(async () => makeHeadless());
  window.clubhouse.annexClient.appSaveHeadlessSettings = vi.fn(async (_fp: string, req: RemoteHeadlessSettingsPatch) => makeHeadless({
    defaultMode: req.defaultMode ?? 'headless',
    revision: 'rev-headless-2',
  }));
  window.clubhouse.annexClient.appGetOrchestratorSettings = vi.fn(async () => makeOrchestrators());
  window.clubhouse.annexClient.appSaveOrchestratorSettings = vi.fn(async (_fp: string, req: RemoteOrchestratorSettingsPatch) => makeOrchestrators({
    settings: { enabled: req.enabled },
    revision: 'rev-orch-2',
  }));
  window.clubhouse.annexClient.appSetOrchestratorHookServer = vi.fn(async (_fp: string, req: RemoteOrchestratorHookServerRequest) => makeOrchestrators({
    settings: {
      enabled: ['claude-code', 'codex-cli'],
      hookServerEnabled: { [req.orchestratorId]: req.enabled },
    },
    revision: 'rev-orch-3',
  }));
  window.clubhouse.annexClient.getAgentAppDefaults = vi.fn(async () => ({
    version: 1 as const,
    state: 'unavailable' as const,
    reason: 'unreadable' as const,
  }));
});

afterEach(() => {
  cleanup();
});

describe('RemoteOrchestratorSettingsView', () => {
  it('renders page sections, catalog fields, access/mode options, and local-only idle timeout reason', async () => {
    render(<RemoteOrchestratorSettingsView {...PAGE} />);

    expect(screen.getByTestId('remote-orchestrators-settings')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Agents & CLIs' })).toBeInTheDocument();
    expect(screen.getByText('Chat view, per-CLI defaults and app agent preferences.')).toBeInTheDocument();

    // Catalog fields with label overrides and runtime selects.
    expect(await screen.findByRole('switch', { name: 'Chat view' })).toBeChecked();
    expect(screen.getByRole('switch', { name: 'Rich chat content' })).not.toBeChecked();
    expect(screen.getByLabelText('Claude Code view')).toHaveValue('chat');
    expect(screen.getByLabelText('Codex CLI view')).toHaveValue('terminal');

    // Default access lists every AccessLevel with its display label.
    const accessSelect = await screen.findByLabelText('Default access');
    expect(accessSelect).toHaveValue('ask');
    expect([...accessSelect.querySelectorAll('option')].map((o) => [o.value, o.textContent])).toEqual(
      ACCESS_LEVELS.map((level) => [level, accessLabel(level)]),
    );

    // Quick agent mode lists Headless and Interactive.
    const modeSelect = screen.getByLabelText('Quick agent mode');
    expect(modeSelect).toHaveValue('headless');
    expect([...modeSelect.querySelectorAll('option')].map((o) => [o.value, o.textContent])).toEqual([
      ['headless', 'Headless'],
      ['interactive', 'Interactive'],
    ]);

    // Local-only section explains why idle timeout cannot be edited remotely.
    expect(screen.getByText('Sleep idle chat agents after')).toBeInTheDocument();
    expect(screen.getByText(remoteControlReason('app.orchestrators.chat-idle-timeout', 'Mac Mini'))).toBeInTheDocument();

    // Agent app defaults section is mounted for the connected host.
    expect(await screen.findByText(/Agent app defaults on Mac Mini are unavailable/)).toBeInTheDocument();
  });

  it('saves catalog settings, default access, and quick agent mode with expected revisions', async () => {
    render(<RemoteOrchestratorSettingsView {...PAGE} />);

    // Catalog toggle write.
    fireEvent.click(await screen.findByRole('switch', { name: 'Chat view' }));
    await waitFor(() => expect(window.clubhouse.annexClient.patchAppSettings).toHaveBeenCalledWith('fp-mini', {
      version: 1,
      expectedRevision: REV,
      key: 'experimental.chat',
      value: false,
    }));

    // Default access change.
    const accessSelect = await screen.findByLabelText('Default access');
    fireEvent.change(accessSelect, { target: { value: 'auto_edit' } });
    await waitFor(() => expect(window.clubhouse.annexClient.appSetDefaultAccess).toHaveBeenCalledWith('fp-mini', {
      expectedRevision: 'rev-access-1',
      level: 'auto_edit',
    }));
    await waitFor(() => expect(accessSelect).toHaveValue('auto_edit'));

    // Subsequent edit uses the updated revision returned by the first save.
    fireEvent.change(accessSelect, { target: { value: 'full_access' } });
    await waitFor(() => expect(window.clubhouse.annexClient.appSetDefaultAccess).toHaveBeenLastCalledWith('fp-mini', {
      expectedRevision: 'rev-access-2',
      level: 'full_access',
    }));

    // Quick agent mode change.
    const modeSelect = screen.getByLabelText('Quick agent mode');
    fireEvent.change(modeSelect, { target: { value: 'interactive' } });
    await waitFor(() => expect(window.clubhouse.annexClient.appSaveHeadlessSettings).toHaveBeenCalledWith('fp-mini', {
      expectedRevision: 'rev-headless-1',
      defaultMode: 'interactive',
    }));
    await waitFor(() => expect(modeSelect).toHaveValue('interactive'));
  });

  it('renders CLI toggles and hook server defaults/overrides, and saves CLI and hook server changes', async () => {
    window.clubhouse.annexClient.appGetOrchestratorSettings = vi.fn(async () => makeOrchestrators({
      settings: {
        enabled: ['claude-code', 'codex-cli'],
        // Omit both from hookServerEnabled so descriptor defaults apply: claude-code -> true, codex-cli -> false.
      },
      revision: 'rev-orch-init',
    }));

    render(<RemoteOrchestratorSettingsView {...PAGE} />);

    // Enabled CLIs show their hook server switches; disabled CLIs hide them.
    const claudeToggle = await screen.findByRole('switch', { name: 'Enable Claude Code' });
    const codexToggle = screen.getByRole('switch', { name: 'Enable Codex' });
    const copilotToggle = screen.getByRole('switch', { name: 'Enable GitHub Copilot' });

    expect(claudeToggle).toBeChecked();
    expect(codexToggle).toBeChecked();
    expect(copilotToggle).not.toBeChecked();

    const claudeHooks = screen.getByRole('switch', { name: 'Claude Code hook server' });
    const codexHooks = screen.getByRole('switch', { name: 'Codex hook server' });
    expect(claudeHooks).toBeChecked();
    expect(codexHooks).not.toBeChecked();
    expect(screen.queryByRole('switch', { name: 'GitHub Copilot hook server' })).toBeNull();

    // Turning on Codex hook server calls appSetOrchestratorHookServer with expectedRevision.
    fireEvent.click(codexHooks);
    await waitFor(() => expect(window.clubhouse.annexClient.appSetOrchestratorHookServer).toHaveBeenCalledWith('fp-mini', {
      expectedRevision: 'rev-orch-init',
      orchestratorId: 'codex-cli',
      enabled: true,
    }));
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Codex hook server' })).toBeChecked());

    // Enabling Copilot adds it without duplicating existing entries, using the updated revision.
    fireEvent.click(screen.getByRole('switch', { name: 'Enable GitHub Copilot' }));
    await waitFor(() => expect(window.clubhouse.annexClient.appSaveOrchestratorSettings).toHaveBeenCalledWith('fp-mini', {
      expectedRevision: 'rev-orch-3',
      enabled: ['claude-code', 'codex-cli', 'copilot-cli'],
    }));

    // Disabling Claude Code filters it out and hides its hook server toggle.
    fireEvent.click(screen.getByRole('switch', { name: 'Enable Claude Code' }));
    await waitFor(() => expect(window.clubhouse.annexClient.appSaveOrchestratorSettings).toHaveBeenLastCalledWith('fp-mini', {
      expectedRevision: 'rev-orch-2',
      enabled: ['codex-cli', 'copilot-cli'],
    }));
    await waitFor(() => expect(screen.queryByRole('switch', { name: 'Claude Code hook server' })).toBeNull());
  });

  it('respects explicit hookServerEnabled false for Claude Code over descriptor default true', async () => {
    window.clubhouse.annexClient.appGetOrchestratorSettings = vi.fn(async () => makeOrchestrators({
      settings: { enabled: ['claude-code'], hookServerEnabled: { 'claude-code': false } },
    }));

    render(<RemoteOrchestratorSettingsView {...PAGE} />);

    expect(await screen.findByRole('switch', { name: 'Claude Code hook server' })).not.toBeChecked();
  });

  it('shows defaults read error when initial load fails', async () => {
    window.clubhouse.annexClient.appGetDefaultAccess = vi.fn(async () => { throw new Error('timeout'); });

    render(<RemoteOrchestratorSettingsView {...PAGE} />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not read agent defaults on Mac Mini.');
    expect(screen.queryByLabelText('Default access')).toBeNull();
    expect(screen.queryByLabelText('Quick agent mode')).toBeNull();
  });

  it.each([
    [
      'default access',
      () => { window.clubhouse.annexClient.appSetDefaultAccess = vi.fn(async () => { throw 'raw-fail'; }); },
      () => { fireEvent.change(screen.getByLabelText('Default access'), { target: { value: 'plan' } }); },
      'Could not update default access on Mac Mini.',
    ],
    [
      'quick agent mode',
      () => { window.clubhouse.annexClient.appSaveHeadlessSettings = vi.fn(async () => { throw new Error(''); }); },
      () => { fireEvent.change(screen.getByLabelText('Quick agent mode'), { target: { value: 'interactive' } }); },
      'Could not update quick agent mode on Mac Mini.',
    ],
    [
      'enabled CLIs',
      () => { window.clubhouse.annexClient.appSaveOrchestratorSettings = vi.fn(async () => { throw null; }); },
      () => { fireEvent.click(screen.getByRole('switch', { name: 'Enable Codex' })); },
      'Could not update enabled CLIs on Mac Mini.',
    ],
    [
      'hook server setting',
      () => { window.clubhouse.annexClient.appSetOrchestratorHookServer = vi.fn(async () => { throw new Error(''); }); },
      () => { fireEvent.click(screen.getByRole('switch', { name: 'Claude Code hook server' })); },
      'Could not update hook server setting on Mac Mini.',
    ],
  ])('shows fallback error message when updating %s fails without an Error message', async (_what, stubFailure, trigger, expected) => {
    stubFailure();
    render(<RemoteOrchestratorSettingsView {...PAGE} />);
    await screen.findByLabelText('Default access');

    trigger();
    expect(await screen.findByRole('alert')).toHaveTextContent(expected);
  });

  it('locks controls while a save is in flight and reloads catalog + defaults on Refresh', async () => {
    let resolveSave!: (v: RemoteDefaultAccessResponse) => void;
    window.clubhouse.annexClient.appSetDefaultAccess = vi.fn(() => new Promise<RemoteDefaultAccessResponse>((r) => {
      resolveSave = r;
    }));

    render(<RemoteOrchestratorSettingsView {...PAGE} />);
    const accessSelect = await screen.findByLabelText('Default access');
    const modeSelect = screen.getByLabelText('Quick agent mode');
    const refreshButton = screen.getByRole('button', { name: 'Refresh' });

    fireEvent.change(accessSelect, { target: { value: 'auto' } });

    await waitFor(() => expect(accessSelect).toBeDisabled());
    expect(modeSelect).toBeDisabled();
    expect(refreshButton).toBeDisabled();

    await act(async () => { resolveSave(makeAccess({ level: 'auto', revision: 'rev-access-2' })); });
    await waitFor(() => expect(accessSelect).toBeEnabled());
    expect(refreshButton).toBeEnabled();

    fireEvent.click(refreshButton);
    await waitFor(() => expect(window.clubhouse.annexClient.getAppSettings).toHaveBeenCalledTimes(2));
    expect(window.clubhouse.annexClient.appGetDefaultAccess).toHaveBeenCalledTimes(2);
    expect(window.clubhouse.annexClient.appGetHeadlessSettings).toHaveBeenCalledTimes(2);
    expect(window.clubhouse.annexClient.appGetOrchestratorSettings).toHaveBeenCalledTimes(2);
  });

  it('shows disconnected fallback for agent app defaults and skips remote reads while offline', () => {
    render(<RemoteOrchestratorSettingsView {...PAGE} connected={false} />);

    expect(screen.getByRole('button', { name: 'Refresh' })).toBeDisabled();
    expect(screen.getByText('Reconnect to Mac Mini to read or change these settings.')).toBeInTheDocument();
    expect(screen.getByText('Reconnect to Mac Mini to read its agent app defaults.')).toBeInTheDocument();
    expect(window.clubhouse.annexClient.appGetDefaultAccess).not.toHaveBeenCalled();
    expect(window.clubhouse.annexClient.getAgentAppDefaults).not.toHaveBeenCalled();
  });

  it('remounts RemoteAgentAppDefaults and reloads defaults when connection generation advances', async () => {
    const view = render(<RemoteOrchestratorSettingsView {...PAGE} />);
    await screen.findByLabelText('Default access');
    await waitFor(() => expect(window.clubhouse.annexClient.getAgentAppDefaults).toHaveBeenCalledTimes(1));

    view.rerender(<RemoteOrchestratorSettingsView {...PAGE} generation={2} />);
    await waitFor(() => expect(window.clubhouse.annexClient.getAgentAppDefaults).toHaveBeenCalledTimes(2));
    expect(window.clubhouse.annexClient.appGetDefaultAccess).toHaveBeenCalledTimes(2);
    expect(window.clubhouse.annexClient.getAppSettings).toHaveBeenCalledTimes(2);
  });
});
