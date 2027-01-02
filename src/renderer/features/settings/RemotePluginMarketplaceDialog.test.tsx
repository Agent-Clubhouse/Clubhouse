import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  RemoteMarketplaceCatalog,
  RemoteMarketplaceEntry,
  RemoteMarketplaceOperation,
} from '../../../shared/annex-marketplace';
import { PERMISSION_DESCRIPTIONS } from '../../../shared/plugin-types';
import { RemotePluginMarketplaceDialog } from './RemotePluginMarketplaceDialog';

let host: string;

function makeEntry(overrides: Partial<RemoteMarketplaceEntry> = {}): RemoteMarketplaceEntry {
  return {
    id: 'lint-helper',
    name: 'Lint Helper',
    description: 'Formats and lints code cleanly.',
    author: 'Clubhouse Labs',
    version: '1.2.0',
    api: 1,
    size: 4096,
    permissions: ['git', 'custom.unknown.perm'],
    source: 'official',
    installedVersion: null,
    warnings: [],
    review: 'review-token-1',
    action: 'install',
    ...overrides,
  };
}

function makeCatalog(overrides: Partial<RemoteMarketplaceCatalog> = {}): RemoteMarketplaceCatalog {
  return {
    protocol: 1,
    installedPlugins: [],
    entries: [makeEntry()],
    warnings: [],
    ...overrides,
  };
}

beforeEach(() => {
  // Unique host per test keeps the dialog's module-level retained-outcome map isolated.
  host = `marketplace-host-${crypto.randomUUID()}`;
  window.clubhouse.annexClient.marketplaceCatalog = vi.fn(async () => makeCatalog());
  window.clubhouse.annexClient.marketplaceSubmit = vi.fn<typeof window.clubhouse.annexClient.marketplaceSubmit>(async (_h, intent) => ({
    operation: intent.operation,
    pluginId: 'lint-helper',
    version: '1.2.0',
    state: 'installed',
    phase: 'complete',
    warnings: [],
  }));
  window.clubhouse.annexClient.marketplaceStatus = vi.fn<typeof window.clubhouse.annexClient.marketplaceStatus>(async (_h, operation) => ({
    operation,
    pluginId: 'lint-helper',
    version: '1.2.0',
    state: 'installed',
    phase: 'complete',
    warnings: [],
  }));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('RemotePluginMarketplaceDialog', () => {
  it('renders dialog chrome, host selector, catalog entries, permissions, warnings, installed-only plugins, and closes via Close/Escape', async () => {
    const onClose = vi.fn();
    window.clubhouse.annexClient.marketplaceCatalog = vi.fn(async () => makeCatalog({
      warnings: ['safe-mode', 'external-plugins-disabled', 'runtime-unavailable'],
      installedPlugins: [
        { id: 'local-only', version: '0.9.0', warnings: ['disabled', 'activation-failed'] },
        { id: 'update-me', version: '1.0.0', warnings: [] },
      ],
      entries: [
        makeEntry({
          id: 'lint-helper',
          name: 'Lint Helper',
          version: '1.2.0',
          warnings: ['deprecated', 'pending-permissions'],
          permissions: ['git', 'unknown-perm'],
          action: 'install',
        }),
        makeEntry({
          id: 'update-me',
          name: 'Updater Plugin',
          version: '2.0.0',
          installedVersion: '1.0.0',
          warnings: ['incompatible', 'inspection-unavailable'],
          action: 'update',
        }),
        makeEntry({
          id: 'already-current',
          name: 'Current Plugin',
          version: '3.0.0',
          installedVersion: '3.0.0',
          action: null,
        }),
      ],
    }));

    render(
      <RemotePluginMarketplaceDialog
        host={host}
        hostLabel="Mac Mini"
        hostSelector={<div data-testid="host-selector-slot">Host picker</div>}
        onClose={onClose}
      />,
    );

    expect(screen.getByRole('heading', { name: 'Plugin Marketplace · Mac Mini' })).toBeInTheDocument();
    expect(screen.getByTestId('host-selector-slot')).toHaveTextContent('Host picker');
    expect(screen.getByText('Plugins and warnings on Mac Mini. Existing host permission and activation controls still apply.')).toBeInTheDocument();
    expect(screen.getByText('Loading host marketplace…')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Refresh host catalog' })).toBeDisabled();

    await screen.findByTestId('remote-marketplace-plugin-lint-helper');
    expect(screen.queryByText('Loading host marketplace…')).toBeNull();
    expect(screen.getByRole('button', { name: 'Refresh host catalog' })).toBeEnabled();

    // Catalog-level warnings.
    expect(screen.getByText('The host is in safe mode.')).toBeInTheDocument();
    expect(screen.getByText('External plugins are disabled on the host.')).toBeInTheDocument();
    expect(screen.getByText('Host runtime warnings are unavailable.')).toBeInTheDocument();

    // Installed-only plugin (not present in entries) is shown separately with its warnings.
    expect(screen.getByText('local-only · 0.9.0 installed on Mac Mini')).toBeInTheDocument();
    expect(screen.getByText('This plugin is disabled on the host.')).toBeInTheDocument();
    expect(screen.getByText('Plugin activation failed on the host.')).toBeInTheDocument();
    // Plugin present in entries is NOT duplicated in the installed-only section.
    expect(screen.queryByText('update-me · 1.0.0 installed on Mac Mini')).toBeNull();

    // Install entry details & permissions.
    const installRow = screen.getByTestId('remote-marketplace-plugin-lint-helper');
    expect(installRow).toHaveTextContent('Lint Helper · 1.2.0 · official · by Clubhouse Labs');
    expect(installRow).toHaveTextContent('Not installed on Mac Mini');
    expect(installRow).toHaveTextContent('This plugin uses a deprecated API.');
    expect(installRow).toHaveTextContent('New permissions are pending approval on the host.');
    expect(installRow).toHaveTextContent('View permissions (2)');
    expect(installRow).toHaveTextContent(`git: ${PERMISSION_DESCRIPTIONS.git}`);
    expect(installRow).toHaveTextContent('unknown-perm: Unknown permission');
    expect(within(installRow).getByRole('button', { name: 'Install' })).toBeEnabled();

    // Update entry shows installed version and Update button.
    const updateRow = screen.getByTestId('remote-marketplace-plugin-update-me');
    expect(updateRow).toHaveTextContent('Installed on Mac Mini: 1.0.0');
    expect(updateRow).toHaveTextContent('This plugin cannot load with the host’s plugin API.');
    expect(updateRow).toHaveTextContent('This installation cannot be safely inspected for a remote update.');
    expect(within(updateRow).getByRole('button', { name: 'Update to 2.0.0' })).toBeEnabled();

    // Entry with action: null has no action button.
    const currentRow = screen.getByTestId('remote-marketplace-plugin-already-current');
    expect(within(currentRow).queryByRole('button')).toBeNull();

    // Closing via footer Close button, header X button, and Escape all invoke onClose.
    const closeButtons = screen.getAllByRole('button', { name: 'Close' });
    const headerClose = closeButtons.find((btn) => btn.hasAttribute('data-modal-close'));
    const footerClose = closeButtons.find((btn) => !btn.hasAttribute('data-modal-close'));
    expect(headerClose).toBeDefined();
    expect(footerClose).toBeDefined();
    fireEvent.click(footerClose!);
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(headerClose!);
    expect(onClose).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it('shows catalog load errors and recovers when Refresh host catalog is clicked', async () => {
    const catalogSpy = vi.fn<typeof window.clubhouse.annexClient.marketplaceCatalog>()
      .mockRejectedValueOnce(new Error('Host offline'))
      .mockRejectedValueOnce('raw non-error')
      .mockResolvedValueOnce(makeCatalog());
    window.clubhouse.annexClient.marketplaceCatalog = catalogSpy;

    render(
      <RemotePluginMarketplaceDialog host={host} hostLabel="Mac Mini" hostSelector={null} onClose={vi.fn()} />,
    );

    expect(await screen.findByRole('alert')).toHaveTextContent('Host offline');

    fireEvent.click(screen.getByRole('button', { name: 'Refresh host catalog' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Host marketplace is unavailable');

    fireEvent.click(screen.getByRole('button', { name: 'Refresh host catalog' }));
    await screen.findByTestId('remote-marketplace-plugin-lint-helper');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(catalogSpy).toHaveBeenCalledTimes(3);
  });

  it('submits an install, shows running progress, blocks duplicate clicks, and renders reload-needed warnings', async () => {
    let finishSubmit!: (op: RemoteMarketplaceOperation) => void;
    const submitSpy = vi.fn<typeof window.clubhouse.annexClient.marketplaceSubmit>(
      () => new Promise<RemoteMarketplaceOperation>((resolve) => { finishSubmit = resolve; }),
    );
    window.clubhouse.annexClient.marketplaceSubmit = submitSpy;

    render(
      <RemotePluginMarketplaceDialog host={host} hostLabel="Mac Mini" hostSelector={null} onClose={vi.fn()} />,
    );

    const row = await screen.findByTestId('remote-marketplace-plugin-lint-helper');
    const installButton = within(row).getByRole('button', { name: 'Install' });
    fireEvent.click(installButton);

    expect(within(row).getByRole('status')).toHaveTextContent('Mac Mini: resolving…');
    expect(installButton).toBeDisabled();
    expect(submitSpy).toHaveBeenCalledTimes(1);
    const [calledHost, intent] = submitSpy.mock.calls[0];
    expect(calledHost).toBe(host);
    expect(intent.review).toBe('review-token-1');
    expect(intent.operation).toMatch(/^[0-9a-f-]+$/i);

    // Extra click while in flight is ignored.
    fireEvent.click(installButton);
    expect(submitSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      finishSubmit({
        operation: intent.operation,
        pluginId: 'lint-helper',
        version: '1.2.0',
        state: 'installed-reload-needed',
        phase: 'complete',
        warnings: ['reload-needed'],
      });
    });

    expect(within(row).getByRole('status')).toHaveTextContent('Mac Mini: installed-reload-needed');
    expect(within(row).getByRole('status')).toHaveTextContent('Files were installed; the host still needs to reload the plugin.');
    // Installed for this exact version remains blocked.
    expect(installButton).toBeDisabled();
  });

  it.each([
    'marketplace_review_expired',
    'marketplace_action_unavailable',
    'marketplace_plugin_busy',
    'marketplace_operation_budget',
    'invalid_marketplace_intent',
    'marketplace_intent_conflict',
  ])('treats host refusal code %s as failed and allows a fresh human retry', async (code) => {
    const submitSpy = vi.fn<typeof window.clubhouse.annexClient.marketplaceSubmit>()
      .mockRejectedValueOnce(new Error(code))
      .mockImplementationOnce(async (_h, intent) => ({
        operation: intent.operation,
        pluginId: 'lint-helper',
        version: '1.2.0',
        state: 'installed',
        phase: 'complete',
        warnings: [],
      }));
    window.clubhouse.annexClient.marketplaceSubmit = submitSpy;

    render(
      <RemotePluginMarketplaceDialog host={host} hostLabel="Mac Mini" hostSelector={null} onClose={vi.fn()} />,
    );

    const row = await screen.findByTestId('remote-marketplace-plugin-lint-helper');
    const installButton = within(row).getByRole('button', { name: 'Install' });
    fireEvent.click(installButton);

    await waitFor(() => expect(within(row).getByRole('status')).toHaveTextContent(`Host refused the reviewed action (${code}). Refresh the host catalog before trying again.`));
    expect(within(row).getByRole('status')).toHaveTextContent('Mac Mini: failed');
    // Failed refusal re-enables the action button for a new human click (and shows no Check outcome button).
    expect(installButton).toBeEnabled();
    expect(within(row).queryByRole('button', { name: /Check outcome/ })).toBeNull();

    fireEvent.click(installButton);
    await waitFor(() => expect(within(row).getByRole('status')).toHaveTextContent('Mac Mini: installed'));
    expect(submitSpy).toHaveBeenCalledTimes(2);
    expect(submitSpy.mock.calls[0][1].operation).not.toBe(submitSpy.mock.calls[1][1].operation);
  });

  it('polls marketplaceStatus after 700ms when an operation returns running', async () => {
    vi.useFakeTimers();
    const submitSpy = vi.fn<typeof window.clubhouse.annexClient.marketplaceSubmit>(async (_h, intent) => ({
      operation: intent.operation,
      pluginId: 'lint-helper',
      version: '1.2.0',
      state: 'running',
      phase: 'downloading',
      warnings: [],
    }));
    const statusSpy = vi.fn<typeof window.clubhouse.annexClient.marketplaceStatus>(async (_h, operation) => ({
      operation,
      pluginId: 'lint-helper',
      version: '1.2.0',
      state: 'installed',
      phase: 'complete',
      warnings: [],
    }));
    window.clubhouse.annexClient.marketplaceSubmit = submitSpy;
    window.clubhouse.annexClient.marketplaceStatus = statusSpy;

    render(
      <RemotePluginMarketplaceDialog host={host} hostLabel="Mac Mini" hostSelector={null} onClose={vi.fn()} />,
    );

    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const row = screen.getByTestId('remote-marketplace-plugin-lint-helper');
    fireEvent.click(within(row).getByRole('button', { name: 'Install' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    expect(within(row).getByRole('status')).toHaveTextContent('Mac Mini: downloading…');
    expect(statusSpy).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(700);
    });

    expect(statusSpy).toHaveBeenCalledTimes(1);
    expect(statusSpy).toHaveBeenCalledWith(host, submitSpy.mock.calls[0][1].operation);
    expect(within(row).getByRole('status')).toHaveTextContent('Mac Mini: installed');
    expect(submitSpy).toHaveBeenCalledTimes(1);
  });

  it('marks mismatched or transport-lost submissions unconfirmed, retains them across remount, and resolves via Check outcome', async () => {
    const submitSpy = vi.fn<typeof window.clubhouse.annexClient.marketplaceSubmit>(async () => ({
      operation: 'wrong-operation-id',
      pluginId: 'lint-helper',
      version: '1.2.0',
      state: 'installed',
      phase: 'complete',
      warnings: [],
    }));
    const statusSpy = vi.fn<typeof window.clubhouse.annexClient.marketplaceStatus>()
      .mockRejectedValueOnce(new Error('host still unreachable'))
      .mockResolvedValueOnce({
        operation: 'mismatched-op',
        pluginId: 'lint-helper',
        version: '1.2.0',
        state: 'installed',
        phase: 'complete',
        warnings: [],
      });
    window.clubhouse.annexClient.marketplaceSubmit = submitSpy;
    window.clubhouse.annexClient.marketplaceStatus = statusSpy;

    const { unmount } = render(
      <RemotePluginMarketplaceDialog host={host} hostLabel="Mac Mini" hostSelector={null} onClose={vi.fn()} />,
    );

    const row = await screen.findByTestId('remote-marketplace-plugin-lint-helper');
    fireEvent.click(within(row).getByRole('button', { name: 'Install' }));

    await waitFor(() => expect(within(row).getByRole('status')).toHaveTextContent('Mac Mini: outcome unconfirmed. No install was resubmitted.'));
    expect(within(row).getByRole('status')).toHaveTextContent('marketplace_outcome_mismatch');
    expect(within(row).getByRole('button', { name: 'Install' })).toBeDisabled();

    const originalOp = submitSpy.mock.calls[0][1].operation;

    // Unmount and remount for the same host: unconfirmed outcome is retained without re-submitting.
    unmount();
    render(
      <RemotePluginMarketplaceDialog host={host} hostLabel="Mac Mini" hostSelector={null} onClose={vi.fn()} />,
    );
    const remountedRow = await screen.findByTestId('remote-marketplace-plugin-lint-helper');
    expect(within(remountedRow).getByRole('status')).toHaveTextContent('Mac Mini: outcome unconfirmed. No install was resubmitted.');
    expect(submitSpy).toHaveBeenCalledTimes(1);

    // Failed Check outcome keeps unconfirmed state and shows its error.
    fireEvent.click(within(remountedRow).getByRole('button', { name: 'Check outcome on Mac Mini' }));
    await waitFor(() => expect(within(remountedRow).getByRole('status')).toHaveTextContent('host still unreachable'));

    // Mismatched Check outcome reply also stays unconfirmed with mismatch error.
    fireEvent.click(within(remountedRow).getByRole('button', { name: 'Check outcome on Mac Mini' }));
    await waitFor(() => expect(within(remountedRow).getByRole('status')).toHaveTextContent('marketplace_outcome_mismatch'));

    // Matching Check outcome resolves cleanly to installed.
    statusSpy.mockResolvedValueOnce({
      operation: originalOp,
      pluginId: 'lint-helper',
      version: '1.2.0',
      state: 'installed',
      phase: 'complete',
      warnings: [],
    });
    fireEvent.click(within(remountedRow).getByRole('button', { name: 'Check outcome on Mac Mini' }));
    await waitFor(() => expect(within(remountedRow).getByRole('status')).toHaveTextContent('Mac Mini: installed'));
    expect(submitSpy).toHaveBeenCalledTimes(1);
  });

  it('reconciles an uncertain outcome with a fresh host review before allowing a separate new action', async () => {
    const freshCatalog = makeCatalog({
      installedPlugins: [{ id: 'lint-helper', version: '1.1.0', warnings: [] }],
      entries: [makeEntry({ id: 'lint-helper', version: '1.3.0', installedVersion: '1.1.0', action: 'update', review: 'review-token-2' })],
    });
    const catalogSpy = vi.fn<typeof window.clubhouse.annexClient.marketplaceCatalog>()
      .mockResolvedValueOnce(makeCatalog())
      .mockRejectedValueOnce(new Error('reconcile network error'))
      .mockResolvedValueOnce(freshCatalog)
      .mockResolvedValueOnce(freshCatalog);
    const submitSpy = vi.fn<typeof window.clubhouse.annexClient.marketplaceSubmit>()
      .mockRejectedValueOnce(new Error('socket closed'))
      .mockImplementationOnce(async (_h, intent) => ({
        operation: intent.operation,
        pluginId: 'lint-helper',
        version: '1.3.0',
        state: 'installed',
        phase: 'complete',
        warnings: [],
      }));
    window.clubhouse.annexClient.marketplaceCatalog = catalogSpy;
    window.clubhouse.annexClient.marketplaceSubmit = submitSpy;

    render(
      <RemotePluginMarketplaceDialog host={host} hostLabel="Mac Mini" hostSelector={null} onClose={vi.fn()} />,
    );

    const row = await screen.findByTestId('remote-marketplace-plugin-lint-helper');
    fireEvent.click(within(row).getByRole('button', { name: 'Install' }));
    await waitFor(() => expect(within(row).getByRole('status')).toHaveTextContent('socket closed'));

    // Reconciliation catalog read error is surfaced as an alert.
    fireEvent.click(within(row).getByRole('button', { name: 'Review current host state' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('reconcile network error');

    // Successful reconciliation read opens review panel and lets user keep it unresolved first.
    fireEvent.click(within(row).getByRole('button', { name: 'Review current host state' }));
    const reviewDialog = await screen.findByRole('dialog', { name: 'Review host marketplace after uncertain outcome' });
    expect(reviewDialog).toHaveTextContent('The previous operation remains unresolved. This is a fresh read from Mac Mini; no installation has been submitted.');
    expect(reviewDialog).toHaveTextContent('Installed version: 1.1.0');
    expect(reviewDialog).toHaveTextContent('New available version: 1.3.0');

    fireEvent.click(within(reviewDialog).getByRole('button', { name: 'Keep outcome unresolved' }));
    expect(screen.queryByRole('dialog', { name: 'Review host marketplace after uncertain outcome' })).toBeNull();
    expect(within(row).getByRole('status')).toHaveTextContent('outcome unconfirmed');
    expect(submitSpy).toHaveBeenCalledTimes(1);

    // Accepting the fresh host review clears the old outcome, adopts the fresh catalog, and does NOT auto-submit.
    fireEvent.click(within(row).getByRole('button', { name: 'Review current host state' }));
    const secondReview = await screen.findByRole('dialog', { name: 'Review host marketplace after uncertain outcome' });
    fireEvent.click(within(secondReview).getByRole('button', { name: 'Use this host review for a new action' }));

    expect(screen.queryByRole('dialog', { name: 'Review host marketplace after uncertain outcome' })).toBeNull();
    const updatedRow = screen.getByTestId('remote-marketplace-plugin-lint-helper');
    expect(within(updatedRow).queryByRole('status')).toBeNull();
    expect(submitSpy).toHaveBeenCalledTimes(1);

    const updateButton = within(updatedRow).getByRole('button', { name: 'Update to 1.3.0' });
    expect(updateButton).toBeEnabled();
    fireEvent.click(updateButton);

    await waitFor(() => expect(within(updatedRow).getByRole('status')).toHaveTextContent('Mac Mini: installed'));
    expect(submitSpy).toHaveBeenCalledTimes(2);
    expect(submitSpy.mock.calls[1][1].review).toBe('review-token-2');
    expect(submitSpy.mock.calls[1][1].operation).not.toBe(submitSpy.mock.calls[0][1].operation);
  });
});
