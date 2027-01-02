import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEPRECATED_PLUGIN_API_VERSIONS,
  type PluginUpdateInfo,
} from '../../../shared/marketplace-types';
import type { PluginPermission, PluginRegistryEntry } from '../../../shared/plugin-types';
import { REMOTE_PROJECT_PATH } from '../../plugins/open-project';
import { usePluginStore } from '../../plugins/plugin-store';
import { usePluginUpdateStore } from '../../stores/pluginUpdateStore';
import { useProjectStore } from '../../stores/projectStore';
import { namespacedProjectId } from '../../stores/remoteProjectStore';
import { PluginStatusLines } from './PluginStatusLines';

const mockApprove = vi.fn(async (..._args: unknown[]) => undefined);
const mockReject = vi.fn((..._args: unknown[]) => undefined);

vi.mock('../../plugins/plugin-loader', () => ({
  approvePluginPermissions: (...args: unknown[]) => mockApprove(...args),
  rejectPluginPermissions: (...args: unknown[]) => mockReject(...args),
}));

function makeEntry(overrides: Partial<PluginRegistryEntry> = {}, manifestOverrides: Partial<PluginRegistryEntry['manifest']> = {}): PluginRegistryEntry {
  return {
    manifest: {
      id: 'sample-plugin',
      name: 'Sample Plugin',
      version: '1.0.0',
      engine: { api: 0.9 },
      scope: 'app',
      ...manifestOverrides,
    },
    status: 'activated',
    source: 'marketplace',
    pluginPath: '/plugins/sample-plugin',
    ...overrides,
  };
}

function makeUpdate(overrides: Partial<PluginUpdateInfo> = {}): PluginUpdateInfo {
  return {
    pluginId: 'sample-plugin',
    pluginName: 'Sample Plugin',
    currentVersion: '1.0.0',
    latestVersion: '2.0.0',
    assetUrl: 'https://example.test/sample-2.0.0.zip',
    sha256: 'a'.repeat(64),
    size: 1024,
    api: 0.9,
    ...overrides,
  };
}

const mockUpdatePlugin = vi.fn(async (_pluginId: string) => ({ success: true, newVersion: '2.0.0' }));

beforeEach(() => {
  mockApprove.mockClear();
  mockReject.mockClear();
  mockUpdatePlugin.mockClear();

  usePluginStore.setState({
    plugins: {},
    projectEnabled: {},
    appEnabled: [],
    modules: {},
    safeModeActive: false,
    pluginSettings: {},
    externalPluginsEnabled: false,
    permissionViolations: [],
  });

  useProjectStore.setState({
    activeProjectId: null,
    projects: [],
  });

  usePluginUpdateStore.setState({
    updates: [],
    incompatibleUpdates: [],
    checking: false,
    lastCheck: null,
    updating: {},
    error: null,
    updateErrors: {},
    dismissed: false,
    updatePlugin: mockUpdatePlugin,
  });
});

afterEach(() => {
  delete DEPRECATED_PLUGIN_API_VERSIONS[0.7];
  cleanup();
  vi.restoreAllMocks();
});

describe('PluginStatusLines', () => {
  it.each(['activated', 'disabled', 'deactivated', 'registered', 'enabled'] as const)(
    'renders nothing for a healthy %s plugin with no errors, updates, or deprecation',
    (status) => {
      const { container } = render(<PluginStatusLines entry={makeEntry({ status })} />);
      expect(container.firstChild).toBeNull();
    },
  );

  it('renders incompatible status message and suppresses generic line when entry.error is present', () => {
    const { rerender } = render(<PluginStatusLines entry={makeEntry({ status: 'incompatible' })} />);
    expect(screen.getByText("Doesn't work with this version of Clubhouse.")).toBeInTheDocument();

    rerender(
      <PluginStatusLines
        entry={makeEntry({ status: 'incompatible', error: 'Requires plugin API 1.2' })}
      />,
    );
    expect(screen.queryByText("Doesn't work with this version of Clubhouse.")).toBeNull();
    expect(screen.getByTestId('plugin-error-sample-plugin')).toHaveTextContent('Requires plugin API 1.2');
  });

  it('renders errored fallback, single-line errors, and collapsible stack details for multiline errors', () => {
    const { rerender } = render(<PluginStatusLines entry={makeEntry({ status: 'errored' })} />);
    expect(screen.getByTestId('plugin-error-sample-plugin')).toHaveTextContent('Error');
    expect(screen.queryByText('View details')).toBeNull();

    rerender(
      <PluginStatusLines
        entry={makeEntry({ status: 'errored', error: 'Activation failed' })}
      />,
    );
    expect(screen.getByTestId('plugin-error-sample-plugin')).toHaveTextContent('Activation failed');
    expect(screen.queryByText('View details')).toBeNull();

    rerender(
      <PluginStatusLines
        entry={makeEntry({
          status: 'errored',
          error: 'Activation failed\nTypeError: boom\n  at activate (index.js:12)',
        })}
      />,
    );
    const errBlock = screen.getByTestId('plugin-error-sample-plugin');
    expect(errBlock).toHaveTextContent('Activation failed');
    expect(screen.getByText('View details')).toBeInTheDocument();
    expect(errBlock).toHaveTextContent('TypeError: boom');
    expect(errBlock).toHaveTextContent('at activate (index.js:12)');
  });

  it('renders deprecated API warning for non-incompatible plugins and hides it when incompatible', () => {
    DEPRECATED_PLUGIN_API_VERSIONS[0.7] = 'Clubhouse 2.0';

    const { rerender } = render(
      <PluginStatusLines entry={makeEntry({ status: 'activated' }, { engine: { api: 0.7 } })} />,
    );
    expect(screen.getByTestId('deprecated-api-sample-plugin')).toHaveTextContent(
      'Uses plugin API 0.7, which stops loading in Clubhouse 2.0.',
    );

    rerender(
      <PluginStatusLines entry={makeEntry({ status: 'incompatible' }, { engine: { api: 0.7 } })} />,
    );
    expect(screen.queryByTestId('deprecated-api-sample-plugin')).toBeNull();
  });

  it('renders pending permissions with risk styling and dispatches reject/approve callbacks', () => {
    const pendingPermissions: PluginPermission[] = ['files', 'agents.free-agent-mode'];
    usePluginStore.setState({ appEnabled: ['sample-plugin'] });

    const { rerender } = render(
      <PluginStatusLines
        entry={makeEntry({ status: 'pending-approval', pendingPermissions }, { scope: 'app' })}
      />,
    );

    const pending = screen.getByTestId('pending-approval-sample-plugin');
    expect(pending).toHaveTextContent('This plugin isn\'t running. It needs your approval for: files, agents.free-agent-mode');
    expect(screen.getByText('files').className).not.toContain('text-ctp-error');
    expect(screen.getByText('agents.free-agent-mode').className).toContain('text-ctp-error');
    expect(screen.getByTestId('approve-btn-sample-plugin')).toHaveTextContent('Approve and turn on');

    fireEvent.click(screen.getByTestId('reject-btn-sample-plugin'));
    expect(mockReject).toHaveBeenCalledWith('sample-plugin');

    fireEvent.click(screen.getByTestId('approve-btn-sample-plugin'));
    expect(mockApprove).toHaveBeenCalledWith('sample-plugin', {
      listed: pendingPermissions,
      activeProjectId: undefined,
      activeProjectPath: undefined,
    });

    // Without pendingPermissions array, pending-approval block is not rendered.
    rerender(<PluginStatusLines entry={makeEntry({ status: 'pending-approval' })} />);
    expect(screen.queryByTestId('pending-approval-sample-plugin')).toBeNull();
  });

  it('computes startsOnApproval accurately for project-scoped plugins across local and remote projects', () => {
    const pendingPermissions: PluginPermission[] = ['storage'];
    usePluginStore.setState({
      appEnabled: ['sample-plugin'],
      projectEnabled: { 'proj-1': ['sample-plugin'] },
    });

    // No open project -> Approve only.
    const { rerender } = render(
      <PluginStatusLines
        entry={makeEntry({ status: 'pending-approval', pendingPermissions }, { scope: 'project' })}
      />,
    );
    expect(screen.getByTestId('approve-btn-sample-plugin')).toHaveTextContent(/^Approve$/);

    // Local active project where plugin is enabled -> Approve and turn on + passes project id & path.
    act(() => {
      useProjectStore.setState({
        activeProjectId: 'proj-1',
        projects: [{ id: 'proj-1', name: 'Repo', path: '/repos/one' }],
      });
    });
    rerender(
      <PluginStatusLines
        entry={makeEntry({ status: 'pending-approval', pendingPermissions }, { scope: 'project' })}
      />,
    );
    expect(screen.getByTestId('approve-btn-sample-plugin')).toHaveTextContent('Approve and turn on');
    fireEvent.click(screen.getByTestId('approve-btn-sample-plugin'));
    expect(mockApprove).toHaveBeenLastCalledWith('sample-plugin', {
      listed: pendingPermissions,
      activeProjectId: 'proj-1',
      activeProjectPath: '/repos/one',
    });

    // Remote project where plugin is enabled -> resolves REMOTE_PROJECT_PATH and enables "Approve and turn on".
    const remoteId = namespacedProjectId('sat-1', 'proj-remote');
    act(() => {
      usePluginStore.setState({
        appEnabled: ['sample-plugin'],
        projectEnabled: { [remoteId]: ['sample-plugin'] },
      });
      useProjectStore.setState({ activeProjectId: remoteId, projects: [] });
    });
    rerender(
      <PluginStatusLines
        entry={makeEntry({ status: 'pending-approval', pendingPermissions }, { scope: 'project' })}
      />,
    );
    expect(screen.getByTestId('approve-btn-sample-plugin')).toHaveTextContent('Approve and turn on');
    fireEvent.click(screen.getByTestId('approve-btn-sample-plugin'));
    expect(mockApprove).toHaveBeenLastCalledWith('sample-plugin', {
      listed: pendingPermissions,
      activeProjectId: remoteId,
      activeProjectPath: REMOTE_PROJECT_PATH,
    });
  });

  it('renders update badge with extra permission notices, triggers updatePlugin, and displays update phases and errors', () => {
    usePluginUpdateStore.setState({
      updates: [
        makeUpdate({
          latestVersion: '2.1.0',
          // logging is safe, storage is already accepted, files + agents.free-agent-mode need approval.
          permissions: ['logging', 'storage', 'files', 'agents.free-agent-mode'],
        }),
      ],
    });

    const entry = makeEntry({ status: 'activated' }, { permissions: ['storage'] });
    const { rerender } = render(<PluginStatusLines entry={entry} />);

    const badge = screen.getByTestId('update-badge-sample-plugin');
    expect(badge).toHaveTextContent(
      'Version 2.1.0 is available. It asks for more permissions: files, agents.free-agent-mode.',
    );
    const updateBtn = screen.getByTestId('update-btn-sample-plugin');
    expect(updateBtn).toHaveAttribute('title', 'Update to 2.1.0');
    fireEvent.click(updateBtn);
    expect(mockUpdatePlugin).toHaveBeenCalledWith('sample-plugin');

    // Update without new elevated/dangerous permissions omits the permissions sentence.
    act(() => {
      usePluginUpdateStore.setState({
        updates: [makeUpdate({ latestVersion: '2.2.0', permissions: ['logging', 'storage'] })],
      });
    });
    rerender(<PluginStatusLines entry={entry} />);
    expect(screen.getByTestId('update-badge-sample-plugin')).toHaveTextContent('Version 2.2.0 is available.');
    expect(screen.getByTestId('update-badge-sample-plugin')).not.toHaveTextContent('It asks for more permissions');

    // Update phases hide the update badge and show phase label (plus fallback for unknown phase).
    for (const [phase, label] of [
      ['downloading', 'Downloading…'],
      ['installing', 'Installing…'],
      ['reloading', 'Reloading…'],
      ['verifying', 'Updating…'],
    ] as const) {
      act(() => {
        usePluginUpdateStore.setState({ updating: { 'sample-plugin': phase } });
      });
      rerender(<PluginStatusLines entry={entry} />);
      expect(screen.queryByTestId('update-badge-sample-plugin')).toBeNull();
      expect(screen.getByTestId('update-phase-sample-plugin')).toHaveTextContent(label);
    }

    // Update error renders alongside any other lines.
    act(() => {
      usePluginUpdateStore.setState({
        updating: {},
        updateErrors: { 'sample-plugin': 'Checksum mismatch' },
      });
    });
    rerender(<PluginStatusLines entry={entry} />);
    expect(screen.getByText('Update failed. Checksum mismatch')).toBeInTheDocument();
  });
});
