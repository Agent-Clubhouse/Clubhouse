import React from 'react';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PluginMarketplaceDialog } from './PluginMarketplaceDialog';
import { usePluginStore } from '../../plugins/plugin-store';
import { _resetAcceptedPermissions, acceptPermissions } from '../../plugins/accepted-permissions';
import { PERMISSION_DESCRIPTIONS } from '../../../shared/plugin-types';
import { DEPRECATED_PLUGIN_API_VERSIONS, type MarketplaceFetchResult } from '../../../shared/marketplace-types';

// Isolate marketplace flows from unrelated widget/chat activation imports; real refreshCommunityPlugins still runs.
vi.mock('../../plugins/plugin-api-factory', () => ({ createPluginAPI: vi.fn(), computeWorkspaceRoot: vi.fn() }));
vi.mock('../../plugins/builtin', () => ({ getBuiltinPlugins: vi.fn(() => []), getDefaultEnabledIds: vi.fn(() => []) }));

const hostFixture = vi.hoisted(() => ({ satellites: [] as Array<{ fingerprint: string; alias: string; state: string }> }));
vi.mock('../../stores/annexClientStore', () => ({ useAnnexClientStore: (select: (value: typeof hostFixture) => unknown) => select(hostFixture) }));

const sampleResult: MarketplaceFetchResult = {
  registry: {
    version: 1,
    updated: '2025-01-01T00:00:00Z',
    plugins: [
      {
        id: 'hello-world',
        name: 'Hello World',
        description: 'A simple hello world plugin',
        author: 'Clubhouse',
        official: true,
        repo: 'https://github.com/test/hello',
        path: 'plugins/hello',
        tags: ['example', 'starter'],
        latest: '0.1.0',
        releases: {
          '0.1.0': {
            api: 0.9,
            asset: 'https://example.com/hello-0.1.0.zip',
            sha256: 'abc123',
            permissions: ['logging', 'storage'],
            size: 2048,
          },
        },
      },
      {
        id: 'code-review',
        name: 'Code Review',
        description: 'AI-powered code review',
        author: 'Clubhouse',
        official: true,
        repo: 'https://github.com/test/review',
        path: 'plugins/review',
        tags: ['ai', 'code-review'],
        latest: '1.0.0',
        releases: {
          '1.0.0': {
            api: 0.9,
            asset: 'https://example.com/review-1.0.0.zip',
            sha256: 'def456',
            permissions: ['files', 'git', 'agents'],
            size: 10240,
          },
        },
      },
      {
        id: 'community-tool',
        name: 'Community Tool',
        description: 'A community contributed tool',
        author: 'Community',
        official: false,
        repo: 'https://github.com/community/tool',
        path: 'plugins/tool',
        tags: ['utility'],
        latest: '0.2.0',
        releases: {
          '0.2.0': {
            api: 0.9,
            asset: 'https://example.com/tool-0.2.0.zip',
            sha256: 'ghi789',
            permissions: [],
            size: 512,
          },
        },
      },
    ],
  },
  featured: {
    version: 1,
    updated: '2025-01-01T00:00:00Z',
    featured: [
      { id: 'code-review', reason: 'Essential for code quality' },
    ],
  },
};

beforeEach(() => {
  hostFixture.satellites = [];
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
});

describe('PluginMarketplaceDialog', () => {
  it('renders loading state initially', () => {
    window.clubhouse.marketplace.fetchRegistry = vi.fn(() => new Promise(() => {})); // never resolves
    render(<PluginMarketplaceDialog onClose={vi.fn()} />);
    expect(screen.getByText('Loading marketplace...')).toBeInTheDocument();
  });

  it('renders plugin list after loading', async () => {
    window.clubhouse.marketplace.fetchRegistry = vi.fn(async () => sampleResult);
    render(<PluginMarketplaceDialog onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('Hello World')).toBeInTheDocument();
    });
    expect(screen.getByText('Code Review')).toBeInTheDocument();
    expect(screen.getByText('Community Tool')).toBeInTheDocument();
    expect(screen.getByText('3 plugin(s) available')).toBeInTheDocument();
  });

  it('renders error state on fetch failure', async () => {
    window.clubhouse.marketplace.fetchRegistry = vi.fn(async () => {
      throw new Error('Network error');
    });
    render(<PluginMarketplaceDialog onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('Failed to load marketplace')).toBeInTheDocument();
    });
    expect(screen.getByText('Network error')).toBeInTheDocument();
  });

  it('calls onClose when overlay is clicked', async () => {
    window.clubhouse.marketplace.fetchRegistry = vi.fn(async () => sampleResult);
    const onClose = vi.fn();
    render(<PluginMarketplaceDialog onClose={onClose} />);

    await waitFor(() => {
      expect(screen.getByText('Hello World')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId('marketplace-overlay'));
    expect(onClose).toHaveBeenCalled();
  });

  it('calls onClose when close button is clicked', async () => {
    window.clubhouse.marketplace.fetchRegistry = vi.fn(async () => sampleResult);
    const onClose = vi.fn();
    render(<PluginMarketplaceDialog onClose={onClose} />);

    await waitFor(() => {
      expect(screen.getByText('Hello World')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId('marketplace-close'));
    expect(onClose).toHaveBeenCalled();
  });

  it('does not close when dialog body is clicked', async () => {
    window.clubhouse.marketplace.fetchRegistry = vi.fn(async () => sampleResult);
    const onClose = vi.fn();
    render(<PluginMarketplaceDialog onClose={onClose} />);

    await waitFor(() => {
      expect(screen.getByText('Hello World')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId('marketplace-dialog'));
    expect(onClose).not.toHaveBeenCalled();
  });

  it('filters plugins by search term', async () => {
    window.clubhouse.marketplace.fetchRegistry = vi.fn(async () => sampleResult);
    render(<PluginMarketplaceDialog onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('Hello World')).toBeInTheDocument();
    });

    fireEvent.change(screen.getByTestId('marketplace-search'), {
      target: { value: 'code review' },
    });

    expect(screen.queryByText('Hello World')).not.toBeInTheDocument();
    expect(screen.getByText('Code Review')).toBeInTheDocument();
    expect(screen.queryByText('Community Tool')).not.toBeInTheDocument();
  });

  it('filters by tag in search', async () => {
    window.clubhouse.marketplace.fetchRegistry = vi.fn(async () => sampleResult);
    render(<PluginMarketplaceDialog onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('Hello World')).toBeInTheDocument();
    });

    fireEvent.change(screen.getByTestId('marketplace-search'), {
      target: { value: 'starter' },
    });

    expect(screen.getByText('Hello World')).toBeInTheDocument();
    expect(screen.queryByText('Code Review')).not.toBeInTheDocument();
  });

  it('tabs from search to one filter and changes results with Left, Right, Home and End', async () => {
    const user = userEvent.setup();
    window.clubhouse.marketplace.fetchRegistry = vi.fn(async () => sampleResult);
    render(<PluginMarketplaceDialog onClose={vi.fn()} />);
    await screen.findByText('Hello World');
    const search = screen.getByRole('textbox', { name: 'Search plugins' });
    const list = screen.getByRole('tablist', { name: 'Filter plugins' });
    const tabs = within(list).getAllByRole('tab');
    for (const tab of tabs) expect(tab).toHaveAttribute('type', 'button');
    search.focus();
    await user.keyboard('{End}');
    expect(search).toHaveFocus();
    await user.tab();
    expect(tabs[0]).toHaveFocus();
    for (const [key, index] of [['ArrowLeft', 2], ['ArrowRight', 0], ['ArrowRight', 1], ['End', 2], ['Home', 0]] as const) {
      await user.keyboard(`{${key}}`);
      expect(tabs[index]).toHaveFocus();
      expect(within(list).getByRole('tab', { selected: true })).toBe(tabs[index]);
      expect(tabs.filter((tab) => tab.tabIndex === 0)).toEqual([tabs[index]]);
      expect(screen.getByTestId('marketplace-list').children).toHaveLength([3, 1, 2][index]);
    }
    await user.tab({ shift: true });
    expect(search).toHaveFocus();
  });

  it('lets filters wrap below a usable search field and within the available width', () => {
    window.clubhouse.marketplace.fetchRegistry = vi.fn(() => new Promise(() => {}));
    render(<PluginMarketplaceDialog onClose={vi.fn()} />);
    const search = screen.getByRole('textbox', { name: 'Search plugins' });
    const list = screen.getByRole('tablist', { name: 'Filter plugins' });
    expect(search.parentElement).toHaveClass('flex-wrap');
    expect(search).toHaveClass('basis-40', 'min-w-0');
    expect(list).toHaveClass('flex-wrap', 'max-w-full');
    expect(list).not.toHaveClass('h-7');
  });

  it('filters by featured tab', async () => {
    window.clubhouse.marketplace.fetchRegistry = vi.fn(async () => sampleResult);
    render(<PluginMarketplaceDialog onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('Hello World')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId('marketplace-tab-featured'));

    expect(screen.queryByText('Hello World')).not.toBeInTheDocument();
    expect(screen.getByText('Code Review')).toBeInTheDocument();
    expect(screen.getByText('Essential for code quality')).toBeInTheDocument();
  });

  it('filters by official tab', async () => {
    window.clubhouse.marketplace.fetchRegistry = vi.fn(async () => sampleResult);
    render(<PluginMarketplaceDialog onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('Hello World')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId('marketplace-tab-official'));

    expect(screen.getByText('Hello World')).toBeInTheDocument();
    expect(screen.getByText('Code Review')).toBeInTheDocument();
    expect(screen.queryByText('Community Tool')).not.toBeInTheDocument();
  });

  it('shows "Installed" badge for already installed plugins', async () => {
    usePluginStore.setState({
      plugins: {
        'hello-world': {
          manifest: { id: 'hello-world', name: 'Hello World', version: '0.1.0', engine: { api: 0.9 }, scope: 'app' },
          status: 'activated',
          source: 'community',
          pluginPath: '/test',
        },
      },
      projectEnabled: {},
      appEnabled: ['hello-world'],
      modules: {},
      safeModeActive: false,
      pluginSettings: {},
      externalPluginsEnabled: true,
      permissionViolations: [],
    });

    window.clubhouse.marketplace.fetchRegistry = vi.fn(async () => sampleResult);
    render(<PluginMarketplaceDialog onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('Hello World')).toBeInTheDocument();
    });

    // The install button for hello-world should say "Installed"
    const installButtons = screen.getAllByRole('button', { name: /Install/i });
    const installedButton = installButtons.find(
      (btn) => btn.textContent === 'Installed',
    );
    expect(installedButton).toBeDefined();
    expect(installedButton).toBeDisabled();
  });

  it('shows registry version warning when version is higher than supported', async () => {
    const futureResult: MarketplaceFetchResult = {
      registry: { ...sampleResult.registry, version: 99 },
      featured: sampleResult.featured,
    };

    window.clubhouse.marketplace.fetchRegistry = vi.fn(async () => futureResult);
    render(<PluginMarketplaceDialog onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText(/newer registry format/i)).toBeInTheDocument();
    });
  });

  it('shows empty state when search matches nothing', async () => {
    window.clubhouse.marketplace.fetchRegistry = vi.fn(async () => sampleResult);
    render(<PluginMarketplaceDialog onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('Hello World')).toBeInTheDocument();
    });

    fireEvent.change(screen.getByTestId('marketplace-search'), {
      target: { value: 'nonexistent-xyz' },
    });

    expect(screen.getByText('No plugins match your search.')).toBeInTheDocument();
  });

  it('installs a plugin and triggers full community plugin refresh', async () => {
    // refreshCommunityPlugins requires externalPluginsEnabled to proceed
    usePluginStore.setState({ externalPluginsEnabled: true });
    window.clubhouse.marketplace.fetchRegistry = vi.fn(async () => sampleResult);
    window.clubhouse.marketplace.installPlugin = vi.fn(async () => ({ success: true }));
    window.clubhouse.plugin.discoverCommunity = vi.fn(async () => [
      {
        manifest: {
          id: 'hello-world',
          name: 'Hello World',
          version: '0.1.0',
          engine: { api: 0.9 },
          scope: 'app',
        },
        pluginPath: '/home/.clubhouse/plugins/hello-world',
      },
    ]);

    render(<PluginMarketplaceDialog onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('Hello World')).toBeInTheDocument();
    });

    // Click the first Install button
    const installButtons = screen.getAllByRole('button', { name: 'Install' });
    fireEvent.click(installButtons[0]);

    await waitFor(() => {
      expect(window.clubhouse.marketplace.installPlugin).toHaveBeenCalledWith({
        pluginId: 'hello-world',
        version: '0.1.0',
        assetUrl: 'https://example.com/hello-0.1.0.zip',
        sha256: 'abc123',
        api: 0.9,
        permissions: ['logging', 'storage'],
      });
    });

    // After install, refreshCommunityPlugins calls discoverCommunity
    await waitFor(() => {
      expect(window.clubhouse.plugin.discoverCommunity).toHaveBeenCalled();
    });
  });

  it('renders inside the shared Modal with a sentence-case title', async () => {
    window.clubhouse.marketplace.fetchRegistry = vi.fn(async () => sampleResult);
    render(<PluginMarketplaceDialog onClose={vi.fn()} />);
    expect(screen.getByRole('heading', { level: 2, name: 'Plugin marketplace' })).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByText('Hello World')).toBeInTheDocument();
    });
  });

  it('closes on Escape', async () => {
    window.clubhouse.marketplace.fetchRegistry = vi.fn(async () => sampleResult);
    const onClose = vi.fn();
    render(<PluginMarketplaceDialog onClose={onClose} />);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });

  it('shows plain meta text and risk words instead of chips', async () => {
    window.clubhouse.marketplace.fetchRegistry = vi.fn(async () => sampleResult);
    render(<PluginMarketplaceDialog onClose={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByText('Hello World')).toBeInTheDocument();
    });
    const row = screen.getByTestId('marketplace-plugin-code-review');
    expect(row).toHaveTextContent('Official · 1.0.0 · by Clubhouse · 10.0 KB');
    expect(row).toHaveTextContent('Can change things · View permissions (3)');
    expect(screen.queryByText('API 0.9')).not.toBeInTheDocument();
    // API 0.9 is current: no warning line
    expect(screen.queryByText(/Uses plugin API/)).toBeNull();
  });

  it('shows one plain warning line per plugin when its API is deprecated', async () => {
    DEPRECATED_PLUGIN_API_VERSIONS[0.9] = 'v2.0';
    try {
      window.clubhouse.marketplace.fetchRegistry = vi.fn(async () => sampleResult);
      render(<PluginMarketplaceDialog onClose={vi.fn()} />);
      await waitFor(() => expect(screen.getByText('Hello World')).toBeInTheDocument());
      expect(screen.getAllByText('Uses plugin API 0.9, which stops loading in v2.0.').length).toBe(3);
    } finally {
      delete DEPRECATED_PLUGIN_API_VERSIONS[0.9];
    }
  });

  it.each([['permissions', { permissions: undefined }], ['names for its permissions', { permissions: [{}] }], ['text for its permissions', { permissions: [1] }], ['its API version', { api: undefined }]])('shows a plugin whose listing leaves out %s as not installable, beside the others', async (_label, change) => {
    const plugins = sampleResult.registry.plugins.map((p) => (p.id === 'code-review'
      ? { ...p, releases: { '1.0.0': { ...p.releases['1.0.0'], ...change } } } : p));
    window.clubhouse.marketplace.fetchRegistry = vi.fn(async () => ({ ...sampleResult, registry: { ...sampleResult.registry, plugins } }) as MarketplaceFetchResult);
    render(<PluginMarketplaceDialog onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('Hello World')).toBeInTheDocument());

    const row = screen.getByTestId('marketplace-plugin-code-review');
    expect(row).toHaveTextContent("Can't be installed, because its marketplace listing is incomplete.");
    expect(row).not.toHaveTextContent('Uses plugin API');
    expect(within(row).getByRole('button', { name: 'Install' })).toBeDisabled();
    const complete = screen.getByTestId('marketplace-plugin-community-tool');
    expect(complete).not.toHaveTextContent('incomplete');
    expect(within(complete).getByRole('button', { name: 'Install' })).toBeEnabled();
  });

  it.each([['tags', { tags: undefined }, true], ['releases', { releases: undefined }, false], ['its latest release', { latest: '9.9.9' }, false]])('lists and searches the other plugins when an entry leaves out %s', async (_label, change, installable) => {
    const plugins = sampleResult.registry.plugins.map((p) => (p.id === 'code-review' ? { ...p, ...change } : p));
    window.clubhouse.marketplace.fetchRegistry = vi.fn(async () => ({ ...sampleResult, registry: { ...sampleResult.registry, plugins } }) as MarketplaceFetchResult);
    render(<PluginMarketplaceDialog onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('Hello World')).toBeInTheDocument());

    const row = screen.getByTestId('marketplace-plugin-code-review');
    const button = within(row).getByRole('button', { name: 'Install' });
    if (installable) expect(button).toBeEnabled();
    else {
      expect(button).toBeDisabled();
      expect(row).toHaveTextContent("Can't be installed, because its marketplace listing is incomplete.");
    }
    fireEvent.change(screen.getByTestId('marketplace-search'), { target: { value: 'starter' } });
    expect(screen.getByText('Hello World')).toBeInTheDocument();
    expect(screen.queryByText('Code Review')).toBeNull();
  });

  describe('preview of a listed plugin', () => {
    const preview = { api: 0.9, asset: 'https://example.com/hello-0.2.0.zip', sha256: 'fed987', permissions: ['storage', 'terminal'], size: 4096 };
    async function openWithPreview(change: Record<string, unknown> = {}) {
      window.clubhouse.marketplace.fetchRegistry = vi.fn(async () => sampleResult);
      window.clubhouse.marketplace.installPlugin = vi.fn(async () => ({ success: true }));
      window.clubhouse.marketplace.fetchCustomRegistries = vi.fn(async () => [{
        marketplace: { id: '_preview', name: 'Preview plugins', url: 'https://example.com/preview.json', enabled: true },
        registry: { version: 1, updated: '', plugins: [{ ...sampleResult.registry.plugins[0], latest: '0.2.0', releases: { '0.2.0': { ...preview, ...change } } }] },
        featured: null,
      }]) as unknown as typeof window.clubhouse.marketplace.fetchCustomRegistries;
      render(<PluginMarketplaceDialog onClose={vi.fn()} />);
      return screen.findByRole('button', { name: 'Install preview' });
    }

    it('sends the API version and permissions its listing gave', async () => {
      fireEvent.click(await openWithPreview());
      await waitFor(() => expect(window.clubhouse.marketplace.installPlugin).toHaveBeenCalledWith({
        pluginId: 'hello-world', version: '0.2.0', assetUrl: preview.asset, sha256: preview.sha256, api: 0.9, permissions: ['storage', 'terminal'],
      }));
    });

    it('accepts the permissions the preview listed, and keeps those of the version still in use', async () => {
      _resetAcceptedPermissions();
      await acceptPermissions('hello-world', ['agents']);
      const storageWrite = vi.spyOn(window.clubhouse.plugin, 'storageWrite').mockResolvedValue(undefined);
      fireEvent.click(await openWithPreview());
      await waitFor(() => expect(storageWrite).toHaveBeenCalledWith(expect.objectContaining({
        key: 'accepted-plugin-permissions',
        value: expect.objectContaining({ plugins: expect.objectContaining({ 'hello-world': { accepted: ['agents', 'storage', 'terminal'] } }) }),
      })));
    });

    it('accepts nothing when the preview could not be installed', async () => {
      const storageWrite = vi.spyOn(window.clubhouse.plugin, 'storageWrite').mockResolvedValue(undefined);
      const button = await openWithPreview();
      window.clubhouse.marketplace.installPlugin = vi.fn(async () => ({ success: false, error: 'Download failed' }));
      fireEvent.click(button);
      expect(await screen.findByText(/Download failed/)).toBeInTheDocument();
      expect(storageWrite).not.toHaveBeenCalled();
    });

    it('shows the permissions of the preview itself without a click, and which ones the listed release does not ask for', async () => {
      await openWithPreview();
      const rows = [...screen.getByTestId('preview-permissions-hello-world').children].map((row) => row.textContent);
      expect(rows).toHaveLength(2);
      expect(rows.find((text) => text?.startsWith('terminal'))).toContain('Not in 0.1.0');
      expect(rows.find((text) => text?.startsWith('storage'))).not.toContain('Not in');
      // The listed release's own permissions stay behind its button.
      expect(screen.queryByText('logging')).toBeNull();
      expect(screen.getByRole('button', { name: /View permissions \(2\)/ })).toBeInTheDocument();
    });

    it('says when a preview asks for no permissions', async () => {
      expect(await openWithPreview({ permissions: [] })).toBeEnabled();
      expect(screen.getByTestId('marketplace-plugin-hello-world')).toHaveTextContent('It asks for no permissions.');
      expect(screen.queryByTestId('preview-permissions-hello-world')).toBeNull();
    });

    it.each([['permissions', { permissions: undefined }], ['API version', { api: undefined }]])('cannot be installed when its listing leaves out its %s', async (_label, change) => {
      expect(await openWithPreview(change)).toBeDisabled();
      const row = screen.getByTestId('marketplace-plugin-hello-world');
      expect(row).toHaveTextContent("Can't be installed, because its marketplace listing is incomplete.");
      expect(row).not.toHaveTextContent('Uses plugin API');
      expect(within(row).getByRole('button', { name: 'Install' })).toBeEnabled();
    });
  });

  it('says a plugin was installed when only the list could not be refreshed', async () => {
    usePluginStore.setState({ externalPluginsEnabled: true });
    window.clubhouse.marketplace.fetchRegistry = vi.fn(async () => sampleResult);
    window.clubhouse.marketplace.installPlugin = vi.fn(async () => ({ success: true }));
    window.clubhouse.plugin.discoverCommunity = vi.fn(async () => { throw new Error('EACCES'); });
    render(<PluginMarketplaceDialog onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('Hello World')).toBeInTheDocument());

    fireEvent.click(screen.getAllByRole('button', { name: 'Install' })[0]);

    expect(await screen.findByText('Installed, but the list of plugins could not be refreshed: EACCES. Restart Clubhouse to see the plugin.')).toBeInTheDocument();
  });

  it('shows error when install fails', async () => {
    window.clubhouse.marketplace.fetchRegistry = vi.fn(async () => sampleResult);
    window.clubhouse.marketplace.installPlugin = vi.fn(async () => ({
      success: false,
      error: 'Integrity check failed',
    }));

    render(<PluginMarketplaceDialog onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('Hello World')).toBeInTheDocument();
    });

    const installButtons = screen.getAllByRole('button', { name: 'Install' });
    fireEvent.click(installButtons[0]);

    await waitFor(() => {
      expect(screen.getByText('Integrity check failed')).toBeInTheDocument();
    });
  });
});

describe('selected-host marketplace from the real dialog entry', () => {
  let hostA: string; let hostB: string;
  const catalog = (name = 'Host plugin') => ({ protocol: 1 as const, warnings: [], installedPlugins: [{ id: 'fixture-plugin', version: '1.0.0', warnings: [] }], entries: [{ id: 'fixture-plugin', name, description: 'Host catalog entry', author: 'Host author', version: '2.0.0', api: 0.9, size: 100, permissions: ['storage'], source: 'Official', installedVersion: '1.0.0', warnings: ['pending-permissions' as const], review: 'host-resolved-review', action: 'update' as const }] });
  beforeEach(() => {
    hostA = `host-a-${crypto.randomUUID()}`; hostB = `host-b-${crypto.randomUUID()}`;
    hostFixture.satellites = [{ fingerprint: hostA, alias: 'Machine A', state: 'connected' }, { fingerprint: hostB, alias: 'Machine B', state: 'connected' }];
    window.clubhouse.marketplace.fetchRegistry = vi.fn(async () => sampleResult);
    window.clubhouse.marketplace.installPlugin = vi.fn(async () => ({ success: true }));
    window.clubhouse.annexClient.marketplaceCatalog = vi.fn(async () => catalog());
    window.clubhouse.annexClient.marketplaceSubmit = vi.fn(async (_host, input) => ({ operation: input.operation, pluginId: 'fixture-plugin', version: '2.0.0', state: 'installed', phase: 'complete', warnings: ['pending-permissions'] }));
    window.clubhouse.annexClient.marketplaceStatus = vi.fn();
  });
  function openHost(host: string) {
    render(<PluginMarketplaceDialog onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Marketplace computer'), { target: { value: host } });
  }
  it('shows host warnings/review and sends the human click to that host without controller-local effects', async () => {
    openHost(hostA);
    expect(await screen.findByText('Host plugin · 2.0.0 · Official · by Host author')).toBeInTheDocument();
    expect(screen.getByText('New permissions are pending approval on the host.')).toBeInTheDocument();
    expect(screen.getByText('View permissions (1)')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Update to 2.0.0' }));
    await waitFor(() => expect(window.clubhouse.annexClient.marketplaceSubmit).toHaveBeenCalledOnce());
    expect(window.clubhouse.annexClient.marketplaceSubmit).toHaveBeenCalledWith(hostA, { operation: expect.any(String), review: 'host-resolved-review' });
    expect(await screen.findByText('Machine A: installed')).toBeInTheDocument();
    expect(window.clubhouse.marketplace.installPlugin).not.toHaveBeenCalled();
  });
  it('ignores a late old-host catalog when the human switches computers', async () => {
    let finish!: (value: ReturnType<typeof catalog>) => void;
    vi.mocked(window.clubhouse.annexClient.marketplaceCatalog).mockImplementation(host => host === hostA ? new Promise(resolve => { finish = resolve; }) : Promise.resolve(catalog('Machine B plugin')));
    openHost(hostA);
    fireEvent.change(screen.getByLabelText('Marketplace computer'), { target: { value: hostB } });
    expect(await screen.findByText('Machine B plugin · 2.0.0 · Official · by Host author')).toBeInTheDocument();
    finish(catalog('Old Machine A plugin'));
    await waitFor(() => expect(screen.queryByText(/Old Machine A plugin/)).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Update to 2.0.0' }));
    await waitFor(() => expect(window.clubhouse.annexClient.marketplaceSubmit).toHaveBeenCalledWith(hostB, expect.anything()));
  });
  it('deduplicates clicks and queries a lost submission outcome without any automatic resubmission', async () => {
    let reject!: (error: Error) => void;
    vi.mocked(window.clubhouse.annexClient.marketplaceSubmit).mockImplementation(() => new Promise((_resolve, fail) => { reject = fail; }));
    openHost(hostA); const button = await screen.findByRole('button', { name: 'Update to 2.0.0' });
    fireEvent.click(button); fireEvent.click(button);
    expect(window.clubhouse.annexClient.marketplaceSubmit).toHaveBeenCalledOnce();
    reject(new Error('Connection closed after submission'));
    expect(await screen.findByText('Machine A: outcome unconfirmed. No install was resubmitted.')).toBeInTheDocument();
    const input = vi.mocked(window.clubhouse.annexClient.marketplaceSubmit).mock.calls[0][1];
    vi.mocked(window.clubhouse.annexClient.marketplaceStatus).mockResolvedValue({ operation: input.operation, pluginId: 'fixture-plugin', version: '2.0.0', state: 'installed', phase: 'complete', warnings: [] });
    fireEvent.click(screen.getByRole('button', { name: 'Check outcome on Machine A' }));
    expect(await screen.findByText('Machine A: installed')).toBeInTheDocument();
    expect(window.clubhouse.annexClient.marketplaceStatus).toHaveBeenCalledWith(hostA, input.operation);
    expect(window.clubhouse.annexClient.marketplaceSubmit).toHaveBeenCalledOnce();
  });
  it('surfaces stale host review without resubmitting', async () => {
    vi.mocked(window.clubhouse.annexClient.marketplaceSubmit).mockRejectedValue(new Error('marketplace_review_expired'));
    openHost(hostA); fireEvent.click(await screen.findByRole('button', { name: 'Update to 2.0.0' }));
    expect(await screen.findByText(/Host refused the reviewed action/)).toBeInTheDocument();
    expect(window.clubhouse.annexClient.marketplaceSubmit).toHaveBeenCalledOnce();
  });
  it('shows host-reported progress and failure rather than controller-local success', async () => {
    vi.mocked(window.clubhouse.annexClient.marketplaceSubmit).mockImplementation(async (_host, input) => ({ operation: input.operation, pluginId: 'fixture-plugin', version: '2.0.0', state: 'running', phase: 'downloading', warnings: [] }));
    vi.mocked(window.clubhouse.annexClient.marketplaceStatus).mockImplementation(async (_host, operation) => ({ operation, pluginId: 'fixture-plugin', version: '2.0.0', state: 'failed', phase: 'complete', warnings: [], error: 'marketplace_install_failed' }));
    openHost(hostA); fireEvent.click(await screen.findByRole('button', { name: 'Update to 2.0.0' }));
    expect(await screen.findByText('Machine A: downloading…')).toBeInTheDocument();
    expect(await screen.findByText('Machine A: failed')).toBeInTheDocument();
    expect(window.clubhouse.marketplace.installPlugin).not.toHaveBeenCalled();
  });
  it.each(['unknown', 'expired'] as const)('reconciles an %s outcome with a fresh host review and a distinct human submission', async kind => {
    let submissions = 0;
    vi.mocked(window.clubhouse.annexClient.marketplaceSubmit).mockImplementation(async (_host, input) => {
      submissions++;
      return { operation: input.operation, pluginId: 'fixture-plugin', version: submissions === 1 ? '2.0.0' : '3.0.0', state: submissions === 1 ? 'unknown' : 'installed', phase: 'complete', warnings: [] };
    });
    vi.mocked(window.clubhouse.annexClient.marketplaceStatus).mockImplementation(async (_host, operation) => {
      if (kind === 'expired') throw new Error('marketplace_outcome_unknown');
      return { operation, pluginId: 'fixture-plugin', version: '2.0.0', state: 'unknown', phase: 'complete', warnings: [] };
    });
    openHost(hostA); fireEvent.click(await screen.findByRole('button', { name: 'Update to 2.0.0' }));
    expect(await screen.findByText('Machine A: unknown')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Check outcome on Machine A' }));
    if (kind === 'expired') expect(await screen.findByText('Machine A: outcome unconfirmed. No install was resubmitted.')).toBeInTheDocument();
    const fresh = catalog(); fresh.entries[0] = { ...fresh.entries[0], version: '3.0.0', review: 'fresh-host-reviewed-artifact', installedVersion: '1.0.0' };
    vi.mocked(window.clubhouse.annexClient.marketplaceCatalog).mockResolvedValue(fresh);
    fireEvent.click(screen.getByRole('button', { name: 'Review current host state' }));
    expect(await screen.findByRole('dialog', { name: 'Review host marketplace after uncertain outcome' })).toBeInTheDocument();
    expect(screen.getByText('Installed version: 1.0.0')).toBeInTheDocument(); expect(screen.getByText('New available version: 3.0.0')).toBeInTheDocument();
    expect(window.clubhouse.annexClient.marketplaceSubmit).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: 'Use this host review for a new action' }));
    expect(window.clubhouse.annexClient.marketplaceSubmit).toHaveBeenCalledOnce();
    fireEvent.click(await screen.findByRole('button', { name: 'Update to 3.0.0' }));
    expect(await screen.findByText('Machine A: installed')).toBeInTheDocument();
    const calls = vi.mocked(window.clubhouse.annexClient.marketplaceSubmit).mock.calls;
    expect(calls).toHaveLength(2); expect(calls[0][1].operation).not.toBe(calls[1][1].operation);
    expect(calls[1]).toEqual([hostA, { operation: expect.any(String), review: 'fresh-host-reviewed-artifact' }]);
    expect(window.clubhouse.marketplace.installPlugin).not.toHaveBeenCalled();
  });

  it('ignores a late status from the old operation after an explicitly reviewed new intent', async () => {
    let calls = 0; let finish!: (value: Awaited<ReturnType<typeof window.clubhouse.annexClient.marketplaceStatus>>) => void;
    vi.mocked(window.clubhouse.annexClient.marketplaceSubmit).mockImplementation(async (_host, input) => ({ operation: input.operation, pluginId: 'fixture-plugin', version: ++calls === 1 ? '2.0.0' : '3.0.0', state: calls === 1 ? 'unknown' : 'installed', phase: 'complete', warnings: [] }));
    vi.mocked(window.clubhouse.annexClient.marketplaceStatus).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    openHost(hostA); fireEvent.click(await screen.findByRole('button', { name: 'Update to 2.0.0' }));
    expect(await screen.findByText('Machine A: unknown')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Check outcome on Machine A' }));
    const old = vi.mocked(window.clubhouse.annexClient.marketplaceSubmit).mock.calls[0][1];
    const fresh = catalog(); fresh.entries[0] = { ...fresh.entries[0], version: '3.0.0', review: 'fresh-review' };
    vi.mocked(window.clubhouse.annexClient.marketplaceCatalog).mockResolvedValue(fresh);
    fireEvent.click(screen.getByRole('button', { name: 'Review current host state' }));
    await screen.findByRole('dialog', { name: 'Review host marketplace after uncertain outcome' });
    fireEvent.click(screen.getByRole('button', { name: 'Use this host review for a new action' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Update to 3.0.0' }));
    expect(await screen.findByText('Machine A: installed')).toBeInTheDocument();
    await act(async () => finish({ operation: old.operation, pluginId: 'fixture-plugin', version: '2.0.0', state: 'unknown', phase: 'complete', warnings: [] }));
    expect(screen.getByText('Machine A: installed')).toBeInTheDocument();
    expect(window.clubhouse.annexClient.marketplaceSubmit).toHaveBeenCalledTimes(2);
  });

});

describe('permission text before an install', () => {
  it('shows the whole free agent mode permission, on wrapping lines', async () => {
    const [plugin] = sampleResult.registry.plugins;
    const release = plugin.releases[plugin.latest];
    window.clubhouse.marketplace.fetchRegistry = vi.fn(async () => ({ ...sampleResult, registry: { ...sampleResult.registry,
      plugins: [{ ...plugin, releases: { [plugin.latest]: { ...release, permissions: ['agents.free-agent-mode'] } } }] } }));
    render(<PluginMarketplaceDialog onClose={() => {}} />);
    const card = await screen.findByTestId(`marketplace-plugin-${plugin.id}`);
    if (!within(card).queryByTestId('permission-row-agents.free-agent-mode')) fireEvent.click(within(card).getByRole('button', { name: /permission/i }));
    const row = within(card).getByTestId('permission-row-agents.free-agent-mode');
    expect(row).toHaveTextContent(PERMISSION_DESCRIPTIONS['agents.free-agent-mode']);
    expect(row).toHaveTextContent('Start agents above Ask first, at Auto-accept edits, Auto or Full access');
    for (const el of [row, ...row.querySelectorAll('*')]) expect(el.className).not.toMatch(/\btruncate\b|line-clamp|(^| )h-\[/);
  });
});
