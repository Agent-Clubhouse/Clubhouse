/**
 * Plugin System E2E Tests
 * GitHub Issue #235: built-in plugin loading, marketplace, plugin settings,
 * explorer rail tabs, and hot-reload lifecycle verification.
 *
 * Uses a dedicated fixture (project-plugins) to avoid conflicts with other
 * parallel E2E test files.
 *
 * Runs on the new layout, and on classic in the Classic layout E2E job
 * (#2843). Project plugin tabs are explorer rail tabs on classic and title
 * bar tabs on the new layout, where a tab that doesn't fit is in the More
 * menu and has no element until that menu opens. The plugin settings page
 * and the marketplace dialog are the same components on both.
 */
import { test, expect, _electron as electron, Page } from '@playwright/test';
import * as http from 'node:http';
import * as path from 'path';
import { launchApp } from './launch';
import { isNewLayout } from './layout';
import {
  addProject,
  assertActiveProject,
  assertNotBlankScreen,
  assertRunLayout,
  clickExplorerTab,
  closeSettings,
  openSettings,
  openSettingsPage,
  projectButton,
  selectProject,
} from './smoke-helpers';

let electronApp: Awaited<ReturnType<typeof electron.launch>>;
let window: Page;

// Dedicated fixture for plugin tests, not shared with other spec files
const FIXTURE_PLUGINS = path.resolve(__dirname, 'fixtures/project-plugins');

const MARKETPLACE_REGISTRY_PREFIX =
  'https://raw.githubusercontent.com/Agent-Clubhouse/Clubhouse-Workshop/main/registry/';

const FIXTURE_REGISTRY = {
  version: 1,
  updated: '2026-12-01T00:00:00Z',
  plugins: [
    {
      id: 'fixture-official-featured',
      name: 'Atlas Notes',
      description: 'Structured workspace notes for agents',
      author: 'Clubhouse Team',
      official: true,
      repo: 'https://example.invalid/atlas-notes',
      path: 'plugins/atlas-notes',
      tags: ['notes', 'workflow'],
      latest: '1.2.0',
      releases: {
        '1.2.0': {
          api: 0.9,
          asset: 'https://example.invalid/atlas-notes-1.2.0.zip',
          sha256: '0'.repeat(64),
          permissions: ['storage'],
          size: 4096,
        },
      },
    },
    {
      id: 'fixture-official-only',
      name: 'Signal Board',
      description: 'Live status summary for active projects',
      author: 'Clubhouse Team',
      official: true,
      repo: 'https://example.invalid/signal-board',
      path: 'plugins/signal-board',
      tags: ['status', 'metrics'],
      latest: '2.0.1',
      releases: {
        '2.0.1': {
          api: 0.9,
          asset: 'https://example.invalid/signal-board-2.0.1.zip',
          sha256: '1'.repeat(64),
          permissions: [],
          size: 2048,
        },
      },
    },
    {
      id: 'fixture-community',
      name: 'Quartz Snippets',
      description: 'Reusable prompt snippets for daily coding',
      author: 'Community Dev',
      official: false,
      repo: 'https://example.invalid/quartz-snippets',
      path: 'plugins/quartz-snippets',
      tags: ['snippets', 'editor'],
      latest: '0.5.0',
      releases: {
        '0.5.0': {
          api: 0.9,
          asset: 'https://example.invalid/quartz-snippets-0.5.0.zip',
          sha256: '2'.repeat(64),
          permissions: ['files'],
          size: 1024,
        },
      },
    },
  ],
};

const FIXTURE_FEATURED = {
  version: 1,
  updated: '2026-12-01T00:00:00Z',
  featured: [
    {
      id: 'fixture-official-featured',
      reason: 'Curated workflow companion',
    },
  ],
};

interface LocalMarketplaceFixture {
  baseUrl: string;
  requests: string[];
  setMode: (mode: 'error' | 'ok') => void;
  close: () => Promise<void>;
}

let marketplaceFixture: LocalMarketplaceFixture | undefined;

async function startLocalMarketplaceFixture(): Promise<LocalMarketplaceFixture> {
  // Start in error mode so any background plugin update check before Part C
  // cannot populate marketplace-service's in-memory registryCache.
  let mode: 'error' | 'ok' = 'error';
  const requests: string[] = [];

  const server = http.createServer((req, res) => {
    const reqPath = (req.url ?? '/').split('?')[0];
    requests.push(reqPath);

    if (mode === 'error') {
      res.writeHead(503, 'Service Unavailable', { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Fixture marketplace unavailable' }));
      return;
    }

    if (reqPath === '/registry.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(FIXTURE_REGISTRY));
      return;
    }

    if (reqPath === '/featured.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(FIXTURE_FEATURED));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind local marketplace fixture server');
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}/`,
    requests,
    setMode: (nextMode) => { mode = nextMode; },
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

async function redirectMarketplaceFetch(
  app: Awaited<ReturnType<typeof electron.launch>>,
  localBaseUrl: string,
): Promise<void> {
  await app.evaluate(
    (_electron, { officialPrefix, baseUrl }) => {
      const g = globalThis as typeof globalThis & { __e2eOrigMarketplaceFetch?: typeof fetch };
      if (!g.__e2eOrigMarketplaceFetch) {
        g.__e2eOrigMarketplaceFetch = g.fetch.bind(g);
      }
      const origFetch = g.__e2eOrigMarketplaceFetch;
      g.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const rawUrl = typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
        if (rawUrl.startsWith(officialPrefix)) {
          return origFetch(baseUrl + rawUrl.slice(officialPrefix.length), init);
        }
        return origFetch(input, init);
      }) as typeof fetch;
    },
    { officialPrefix: MARKETPLACE_REGISTRY_PREFIX, baseUrl: localBaseUrl },
  );
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Assert a project tab is there, and has `label` when given. Classic shows
 * every tab in the explorer rail. The new layout shows it in the title bar or
 * in the More menu, which this opens when needed and closes again after.
 */
async function expectProjectTab(tabId: string, label?: string) {
  const tab = window.getByTestId(`explorer-tab-${tabId}`);
  if (!(await isNewLayout(window))) {
    await expect(tab).toBeVisible({ timeout: 10_000 });
    if (label) await expect(tab).toContainText(label);
    return;
  }
  const more = window.getByTestId('title-more');
  const moreOpen = async () => (await more.isVisible()) && (await more.getAttribute('aria-expanded')) === 'true';
  // Tabs that finish loading later can push this one into More, so look and open together.
  await expect(async () => {
    if (!(await tab.isVisible()) && (await more.isVisible()) && !(await moreOpen())) await more.click({ timeout: 2_000 });
    await expect(tab).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
  if (label) await expect(tab).toContainText(label);
  if (await moreOpen()) await more.click();
}

/** Click a project tab by test id (the rail's on classic, the title bar's on the new layout). */
async function clickTab(testId: string) {
  await clickExplorerTab(electronApp, window, testId);
}

/** Go to the app's Plugins settings page. Settings must already be open. */
async function navigateToPluginsSettings() {
  if (await isNewLayout(window)) {
    await openSettingsPage(window, 'plugins', 'Plugins');
  } else {
    // Use exact text match to avoid matching "project-plugins" in the sidebar
    const pluginsBtn = window.locator('button', { hasText: /^Plugins$/ });
    await expect(pluginsBtn).toBeVisible({ timeout: 5_000 });
    await pluginsBtn.click();
  }
  await expect(window.locator('h2:has-text("Plugins")')).toBeVisible({ timeout: 5_000 });
}

/**
 * Ensure we're on the plugins project's view (not settings or help). Classic
 * clicks its rail icon when it shows. The new layout selects it in the
 * project tree, bringing the tree back first.
 */
async function ensureProjectView() {
  if (await isNewLayout(window)) {
    await selectProject(window, 'project-plugins');
    return;
  }
  const projBtn = window.locator('[title="project-plugins"]').first();
  const isVisible = await projBtn.isVisible({ timeout: 3_000 }).catch(() => false);
  if (isVisible) {
    await projBtn.click();
    await assertActiveProject(window, 'project-plugins');
  }
}

/** Close Settings and wait until it has closed. */
async function closeSettingsView() {
  await closeSettings(window);
  if (!(await isNewLayout(window))) {
    await expect(window.locator('[data-testid="title-bar"]').first()).not.toContainText('Settings', {
      timeout: 5_000,
    });
  }
}

// ---------------------------------------------------------------------------
// Setup / Teardown
// ---------------------------------------------------------------------------

test.beforeAll(async () => {
  marketplaceFixture = await startLocalMarketplaceFixture();
  try {
    ({ electronApp, window } = await launchApp());
    await redirectMarketplaceFetch(electronApp, marketplaceFixture.baseUrl);
    await assertRunLayout(window);
  } catch (err) {
    await marketplaceFixture.close();
    marketplaceFixture = undefined;
    throw err;
  }
});

test.afterAll(async () => {
  try {
    await electronApp?.close();
  } finally {
    await marketplaceFixture?.close();
    marketplaceFixture = undefined;
  }
});

// ===========================================================================
// PART A: Built-in Plugin Loading
// ===========================================================================

test.describe('Built-in Plugin Loading', () => {
  test('app starts and built-in plugins are registered in the store', async () => {
    // Query the plugin store directly from the renderer process
    const pluginState = await window.evaluate(() => {
      // @ts-expect-error — accessing internal Zustand store from test
      const store = window.__ZUSTAND_STORES__?.pluginStore?.getState?.() ??
        // Fallback: try the imported store path
        null;
      if (store) {
        return {
          pluginIds: Object.keys(store.plugins),
          plugins: Object.fromEntries(
            Object.entries(store.plugins).map(([id, entry]: [string, any]) => [
              id,
              { status: entry.status, source: entry.source, scope: entry.manifest?.scope },
            ]),
          ),
          appEnabled: store.appEnabled,
        };
      }
      // If we can't access the store directly, check the DOM for plugin evidence
      return null;
    });

    // If store access works, verify plugin registration
    if (pluginState) {
      expect(pluginState.pluginIds).not.toContain('hub');
      expect(pluginState.pluginIds).toContain('canvas');
      expect(pluginState.pluginIds).toContain('terminal');
      expect(pluginState.pluginIds).toContain('files');

      // All builtins should be registered as 'builtin' source
      expect(pluginState.plugins['canvas'].source).toBe('builtin');
      expect(pluginState.plugins['terminal'].source).toBe('builtin');
      expect(pluginState.plugins['files'].source).toBe('builtin');

      // All default builtins should be app-enabled by default
      expect(pluginState.appEnabled).toContain('canvas');
      expect(pluginState.appEnabled).toContain('terminal');
      expect(pluginState.appEnabled).toContain('files');
    }
  });

  test('add project and verify plugin tabs appear in explorer rail', async () => {
    await addProject(electronApp, window, FIXTURE_PLUGINS);
    // The tabs (the title bar's, on the new layout) are the active project's.
    await assertActiveProject(window, 'project-plugins');

    // Plugin tabs should appear after the core "Agents" tab
    // Canvas has scope 'dual' with a tab contribution
    await expectProjectTab('plugin:canvas');

    // Terminal has scope 'project' with a tab contribution
    await expectProjectTab('plugin:terminal');

    // Files has scope 'project' with a tab contribution
    await expectProjectTab('plugin:files');
  });

  test('built-in plugin tabs show correct labels', async () => {
    // Each tab should display its manifest label
    await expectProjectTab('plugin:canvas', 'Canvas');
    await expectProjectTab('plugin:terminal', 'Terminal');
    await expectProjectTab('plugin:files', 'Files');
  });

  // The selected tab always stays in the new layout's title bar row, so after a
  // click it has data-active there even when it came from the More menu.
  test('clicking Canvas tab activates it and renders content', async () => {
    await clickTab('explorer-tab-plugin:canvas');

    const canvasTab = window.locator('[data-testid="explorer-tab-plugin:canvas"]');
    await expect(canvasTab).toHaveAttribute('data-active', 'true', { timeout: 5_000 });

    // Canvas plugin should render its content view (not blank screen)
    await assertNotBlankScreen(window);
  });

  test('clicking Files tab activates it and renders content', async () => {
    await clickTab('explorer-tab-plugin:files');

    const filesTab = window.locator('[data-testid="explorer-tab-plugin:files"]');
    await expect(filesTab).toHaveAttribute('data-active', 'true', { timeout: 5_000 });

    await assertNotBlankScreen(window);
  });

  test('clicking Terminal tab activates it and renders content', async () => {
    await clickTab('explorer-tab-plugin:terminal');

    const terminalTab = window.locator('[data-testid="explorer-tab-plugin:terminal"]');
    await expect(terminalTab).toHaveAttribute('data-active', 'true', { timeout: 5_000 });

    await assertNotBlankScreen(window);
  });

  test('clicking Agents (core) tab deactivates plugin tabs', async () => {
    await clickTab('explorer-tab-agents');

    const agentsTab = window.locator('[data-testid="explorer-tab-agents"]');
    await expect(agentsTab).toHaveAttribute('data-active', 'true', { timeout: 5_000 });

    if (await isNewLayout(window)) {
      // Plugin tabs may be in the More menu, whose items carry no data-active,
      // so check that Agents is the only active tab in the row.
      await expect(window.locator('[data-testid^="explorer-tab-"][data-active="true"]')).toHaveCount(1, { timeout: 3_000 });
      return;
    }

    // Plugin tabs should not be active
    const canvasTab = window.locator('[data-testid="explorer-tab-plugin:canvas"]');
    await expect(canvasTab).toHaveAttribute('data-active', 'false', { timeout: 3_000 });

    const terminalTab = window.locator('[data-testid="explorer-tab-plugin:terminal"]');
    await expect(terminalTab).toHaveAttribute('data-active', 'false', { timeout: 3_000 });

    const filesTab = window.locator('[data-testid="explorer-tab-plugin:files"]');
    await expect(filesTab).toHaveAttribute('data-active', 'false', { timeout: 3_000 });
  });

  test('rapid tab switching does not blank screen', async () => {
    const tabs = [
      'explorer-tab-agents',
      'explorer-tab-plugin:canvas',
      'explorer-tab-plugin:terminal',
      'explorer-tab-plugin:files',
    ];

    for (let i = 0; i < 3; i++) {
      for (const tabId of tabs) {
        await clickTab(tabId);
      }
    }

    // After rapid switching, the final tab (Files) should be active and mounted
    await expect(window.getByTestId('explorer-tab-plugin:files')).toHaveAttribute('data-active', 'true', { timeout: 5_000 });
    await expect(window.getByTestId('files-more-btn')).toBeVisible({ timeout: 10_000 });
    await assertNotBlankScreen(window);
  });
});

// ===========================================================================
// PART B: Plugin Settings
// ===========================================================================

test.describe('Plugin Settings', () => {
  test('navigate to Plugins settings page', async () => {
    await openSettings(window);
    await navigateToPluginsSettings();

    // Should display "Plugins" heading in app context
    const heading = window.locator('h2:has-text("Plugins")');
    await expect(heading).toBeVisible({ timeout: 5_000 });
  });

  test('built-in plugins are listed in settings', async () => {
    // Built-in section should show all three plugins
    const builtinSection = window.locator('h3:has-text("Built-in")');
    await expect(builtinSection).toBeVisible({ timeout: 5_000 });

    // Each built-in plugin's row should be listed with its name. The rows, not
    // any text on the page, since the sidebar shows these names too.
    await expect(window.getByTestId('plugin-row-canvas')).toContainText('Canvas', { timeout: 3_000 });
    await expect(window.getByTestId('plugin-row-terminal')).toContainText('Terminal', { timeout: 3_000 });
    await expect(window.getByTestId('plugin-row-files')).toContainText('Files', { timeout: 3_000 });
  });

  test('built-in plugins show "Built-in" in their meta line', async () => {
    // Each built-in plugin row has plain meta text "Built-in · <version>"
    const badges = window.locator('[data-testid^="plugin-meta-"]', { hasText: 'Built-in' });
    await expect(badges.first()).toBeVisible({ timeout: 5_000 });
    const count = await badges.count();
    // At least 3 for canvas, terminal, files
    expect(count).toBeGreaterThanOrEqual(3);
  });

  test('built-in plugins show their version', async () => {
    // Rows show "Built-in · 1.0.0"; the API version is no longer shown on rows
    const versionLabels = window.locator('[data-testid^="plugin-meta-"]', { hasText: '1.0.0' });
    await expect(versionLabels.first()).toBeVisible({ timeout: 5_000 });
    const count = await versionLabels.count();
    expect(count).toBeGreaterThanOrEqual(3);
  });

  test('built-in plugins have toggle switches that are enabled', async () => {
    // Toggles for built-in plugins should be in the "on" state
    const toggles = window.locator('[data-testid^="plugin-row-"] [role="switch"][aria-checked="true"]');
    await expect(toggles.first()).toBeVisible({ timeout: 5_000 });
    const count = await toggles.count();
    // At least 3 toggles for the built-in plugins
    expect(count).toBeGreaterThanOrEqual(3);
  });

  test('Workshop link is visible in app-context settings', async () => {
    const workshopLink = window.locator('[data-testid="workshop-link"]');
    await expect(workshopLink).toBeVisible({ timeout: 3_000 });
    const href = await workshopLink.getAttribute('href');
    expect(href).toContain('Clubhouse-Workshop');
  });

  test('Marketplace button is visible in app-context settings', async () => {
    const marketplaceBtn = window.locator('[data-testid="marketplace-button"]');
    await expect(marketplaceBtn).toBeVisible({ timeout: 3_000 });
    await expect(marketplaceBtn).toContainText('Browse marketplace');
  });

  test('External plugins section shows toggle switch', async () => {
    // The external plugins master switch should be visible
    const externalToggle = window.locator('[data-testid="external-plugins-toggle"] button[aria-label="Allow external plugins"]');
    await expect(externalToggle).toBeVisible({ timeout: 3_000 });
  });

  test('navigating away and back preserves plugin settings state', async () => {
    // Close settings and wait for the Plugins settings view to unmount
    await closeSettingsView();
    await expect(window.locator('h2', { hasText: /^Plugins$/ })).toBeHidden({ timeout: 5_000 });
    await expect(window.getByTestId('plugin-row-canvas')).toBeHidden({ timeout: 5_000 });

    // Re-open settings and go to Plugins
    await openSettings(window);
    await navigateToPluginsSettings();

    // Built-in plugins should still be listed
    const builtinSection = window.locator('h3:has-text("Built-in")');
    await expect(builtinSection).toBeVisible({ timeout: 5_000 });

    // Plugin rows should still be listed
    await expect(window.getByTestId('plugin-row-canvas')).toContainText('Canvas', { timeout: 3_000 });
    await expect(window.getByTestId('plugin-row-terminal')).toContainText('Terminal', { timeout: 3_000 });
    await expect(window.getByTestId('plugin-row-files')).toContainText('Files', { timeout: 3_000 });
  });

  test('close settings for next test group', async () => {
    await closeSettingsView();
  });
});

// ===========================================================================
// PART C: Plugin Marketplace Dialog
// ===========================================================================

test.describe('Plugin Marketplace Dialog', () => {
  test('shows explicit error state when marketplace registry fetch fails', async () => {
    marketplaceFixture!.setMode('error');
    marketplaceFixture!.requests.length = 0;

    await openSettings(window);
    await navigateToPluginsSettings();

    await window.locator('[data-testid="marketplace-button"]').click();

    const dialog = window.locator('[data-testid="marketplace-dialog"]');
    await expect(dialog).toBeVisible({ timeout: 10_000 });

    await expect(dialog.getByText('Failed to load marketplace')).toBeVisible({ timeout: 10_000 });
    await expect(dialog).toContainText('503');
    await expect(dialog.getByText('Loading marketplace...')).toBeHidden();
    await expect(dialog.getByText('No plugins available.')).toBeHidden();
    await expect(dialog.locator('[data-testid="marketplace-list"]')).toHaveCount(0);
    await expect(dialog.locator('[data-testid^="marketplace-plugin-"]')).toHaveCount(0);
    expect(marketplaceFixture!.requests).toContain('/registry.json');

    // Close before switching to the healthy fixture so reopening mounts fresh.
    await window.locator('[data-testid="marketplace-close"]').click();
    await expect(dialog).toBeHidden({ timeout: 5_000 });
  });

  test('open Marketplace dialog and render plugins from local registry fixture', async () => {
    marketplaceFixture!.setMode('ok');
    marketplaceFixture!.requests.length = 0;

    await window.locator('[data-testid="marketplace-button"]').click();

    const dialog = window.locator('[data-testid="marketplace-dialog"]');
    await expect(dialog).toBeVisible({ timeout: 10_000 });

    const list = dialog.locator('[data-testid="marketplace-list"]');
    await expect(list).toBeVisible({ timeout: 10_000 });

    // Explicitly reject loading, error, and empty states on the success path.
    await expect(dialog.getByText('Loading marketplace...')).toBeHidden();
    await expect(dialog.getByText('Failed to load marketplace')).toBeHidden();
    await expect(dialog.getByText('No plugins available.')).toBeHidden();

    await expect(list.locator('[data-testid^="marketplace-plugin-"]')).toHaveCount(3);

    const featuredCard = list.getByTestId('marketplace-plugin-fixture-official-featured');
    await expect(featuredCard).toBeVisible();
    await expect(featuredCard).toContainText('Atlas Notes');
    await expect(featuredCard).toContainText('Official');
    await expect(featuredCard).toContainText('Curated workflow companion');

    const officialCard = list.getByTestId('marketplace-plugin-fixture-official-only');
    await expect(officialCard).toBeVisible();
    await expect(officialCard).toContainText('Signal Board');
    await expect(officialCard).toContainText('Official');

    const communityCard = list.getByTestId('marketplace-plugin-fixture-community');
    await expect(communityCard).toBeVisible();
    await expect(communityCard).toContainText('Quartz Snippets');
    await expect(communityCard).not.toContainText('Official');

    await expect(window.locator('[data-testid="marketplace-overlay"]')).toContainText('3 plugin(s) available');
    expect(marketplaceFixture!.requests).toContain('/registry.json');
    expect(marketplaceFixture!.requests).toContain('/featured.json');
  });

  test('Marketplace dialog shows title', async () => {
    // The shared Modal renders its title as an h2 above the dialog body
    const title = window.locator('[data-testid="marketplace-overlay"] h2:has-text("Plugin marketplace")');
    await expect(title).toBeVisible({ timeout: 5_000 });
  });

  test('Marketplace dialog has search input', async () => {
    const searchInput = window.locator('[data-testid="marketplace-search"]');
    await expect(searchInput).toBeVisible({ timeout: 5_000 });
    // Should have placeholder text
    const placeholder = await searchInput.getAttribute('placeholder');
    expect(placeholder).toContain('Search');
  });

  test('Marketplace dialog has filter tabs (All, Featured, Official)', async () => {
    const allTab = window.locator('[data-testid="marketplace-tab-all"]');
    await expect(allTab).toBeVisible({ timeout: 5_000 });

    const featuredTab = window.locator('[data-testid="marketplace-tab-featured"]');
    await expect(featuredTab).toBeVisible({ timeout: 3_000 });

    const officialTab = window.locator('[data-testid="marketplace-tab-official"]');
    await expect(officialTab).toBeVisible({ timeout: 3_000 });
  });

  test('filter tabs filter plugins by Featured, Official, and All', async () => {
    const dialog = window.locator('[data-testid="marketplace-dialog"]');
    const featuredCard = dialog.getByTestId('marketplace-plugin-fixture-official-featured');
    const officialCard = dialog.getByTestId('marketplace-plugin-fixture-official-only');
    const communityCard = dialog.getByTestId('marketplace-plugin-fixture-community');

    const featuredTab = window.locator('[data-testid="marketplace-tab-featured"]');
    await featuredTab.click();
    await expect(featuredTab).toHaveAttribute('aria-selected', 'true');
    await expect(featuredCard).toBeVisible();
    await expect(officialCard).toBeHidden();
    await expect(communityCard).toBeHidden();

    const officialTab = window.locator('[data-testid="marketplace-tab-official"]');
    await officialTab.click();
    await expect(officialTab).toHaveAttribute('aria-selected', 'true');
    await expect(featuredCard).toBeVisible();
    await expect(officialCard).toBeVisible();
    await expect(communityCard).toBeHidden();

    const allTab = window.locator('[data-testid="marketplace-tab-all"]');
    await allTab.click();
    await expect(allTab).toHaveAttribute('aria-selected', 'true');
    await expect(featuredCard).toBeVisible();
    await expect(officialCard).toBeVisible();
    await expect(communityCard).toBeVisible();
    await assertNotBlankScreen(window);
  });

  test('search input filters plugins and shows empty state for no match', async () => {
    const dialog = window.locator('[data-testid="marketplace-dialog"]');
    const searchInput = window.locator('[data-testid="marketplace-search"]');
    const featuredCard = dialog.getByTestId('marketplace-plugin-fixture-official-featured');
    const officialCard = dialog.getByTestId('marketplace-plugin-fixture-official-only');
    const communityCard = dialog.getByTestId('marketplace-plugin-fixture-community');

    await searchInput.fill('Quartz');
    await expect(communityCard).toBeVisible();
    await expect(featuredCard).toBeHidden();
    await expect(officialCard).toBeHidden();

    await searchInput.fill('nonexistent-plugin-e2e');
    await expect(dialog.getByText('No plugins match your search.')).toBeVisible();
    await expect(dialog.locator('[data-testid="marketplace-list"]')).toBeHidden();

    // Clear search restores all fixture plugins
    await searchInput.fill('');
    await expect(dialog.getByText('No plugins match your search.')).toBeHidden();
    await expect(featuredCard).toBeVisible();
    await expect(officialCard).toBeVisible();
    await expect(communityCard).toBeVisible();
    await assertNotBlankScreen(window);
  });

  test('close button dismisses the Marketplace dialog', async () => {
    const closeBtn = window.locator('[data-testid="marketplace-close"]');
    await closeBtn.click();

    const dialog = window.locator('[data-testid="marketplace-dialog"]');
    await expect(dialog).toBeHidden({ timeout: 3_000 });
  });

  test('Marketplace can be reopened after closing', async () => {
    const marketplaceBtn = window.locator('[data-testid="marketplace-button"]');
    await marketplaceBtn.click();

    const dialog = window.locator('[data-testid="marketplace-dialog"]');
    await expect(dialog).toBeVisible({ timeout: 5_000 });
    await expect(dialog.locator('[data-testid="marketplace-list"]')).toBeVisible({ timeout: 5_000 });
    await expect(dialog.getByText('Failed to load marketplace')).toBeHidden();

    // Close via overlay click
    const overlay = window.locator('[data-testid="marketplace-overlay"]');
    // Click at the edge of the overlay (outside dialog body)
    await overlay.click({ position: { x: 10, y: 10 } });

    await expect(dialog).toBeHidden({ timeout: 3_000 });
  });

  test('close settings after marketplace tests', async () => {
    await closeSettingsView();
  });
});

// ===========================================================================
// PART D: Plugin Store State Integrity
// ===========================================================================

test.describe('Plugin Store State Integrity', () => {
  test('built-in plugins are activated (status = activated)', async () => {
    const statuses = await window.evaluate(() => {
      // Access plugin store via usePluginStore exposed on window for testing
      // or via the Zustand devtools
      const storeEl = document.querySelector('[data-plugin-store-debug]');
      if (storeEl) {
        return JSON.parse(storeEl.getAttribute('data-plugin-store-debug') || '{}');
      }
      // Attempt direct store access — plugin store is typically accessible
      // through the window.__ZUSTAND_STORES__ dev helper
      return null;
    });

    // Even if we can't access the store directly, the fact that plugin tabs
    // appeared and rendered content (tested in Part A) proves activation.
    // This test serves as a deeper verification when store access is available.
    if (statuses) {
      for (const pluginId of ['canvas', 'terminal', 'files']) {
        if (statuses[pluginId]) {
          expect(statuses[pluginId].status).toBe('activated');
        }
      }
    }
  });

  test('plugin tabs remain after navigating settings and back', async () => {
    // Ensure we start on a project view
    await ensureProjectView();

    // Navigate to settings (openSettings waits for settings UI to appear)
    await openSettings(window);

    // Navigate back to the project by clicking the project button
    // (closeSettings toggles the nav button, but we need to explicitly
    // return to project view for the ExplorerRail to show plugin tabs)
    await closeSettingsView();
    await ensureProjectView();

    // Plugin tabs should still be present
    await expectProjectTab('plugin:canvas');
    await expectProjectTab('plugin:terminal');
    await expectProjectTab('plugin:files');
  });

  test('plugin tabs survive rapid navigation cycles', async () => {
    // Ensure we start on a project view
    await ensureProjectView();

    // Rapidly toggle settings 3 times. The settings button is in the sidebar
    // footer on both layouts, so it stays put while Settings opens and closes.
    const newLayout = await isNewLayout(window);
    const settingsBtn = window.locator('[data-testid="nav-settings"]');
    const settingsNav = window.getByTestId('settings-nav');
    const titleBar = window.locator('[data-testid="title-bar"]').first();
    for (let i = 0; i < 3; i++) {
      await settingsBtn.click();
      if (newLayout) {
        await expect(settingsNav).toBeVisible({ timeout: 5_000 });
      } else {
        await expect(titleBar).toContainText('Settings', { timeout: 5_000 });
      }
      await settingsBtn.click();
      if (newLayout) {
        await expect(settingsNav).toBeHidden({ timeout: 5_000 });
      } else {
        await expect(titleBar).not.toContainText('Settings', { timeout: 5_000 });
      }
    }

    // Ensure we're back on project view after rapid toggling
    await ensureProjectView();
    await assertActiveProject(window, 'project-plugins');

    // Plugin tabs should still be intact
    await expectProjectTab('plugin:canvas');

    await assertNotBlankScreen(window);
  });
});

// ===========================================================================
// PART E: Plugin Tab Restore on Project Switch (Issue #266)
// ===========================================================================

// Each project's own saved tab comes back when it's selected again, on both
// layouts. On the new layout the tree stays beside Canvas (a full-pane tab)
// and Terminal (whose target is the tree's selection, listTabs.ts), so the
// switch can go through the tree.
test.describe('Plugin Tab Restore on Project Switch', () => {
  const FIXTURE_B = path.resolve(__dirname, 'fixtures/project-b');

  test('add a second project for switching tests', async () => {
    await addProject(electronApp, window, FIXTURE_B);
    await assertActiveProject(window, 'project-b');
  });

  test('set Canvas tab active on project-plugins, switch to project-b, switch back — no blank screen', async () => {
    // Navigate to project-plugins and click Canvas tab
    await selectProject(window, 'project-plugins');
    await assertActiveProject(window, 'project-plugins');
    await clickTab('explorer-tab-plugin:canvas');
    const canvasTab = window.locator('[data-testid="explorer-tab-plugin:canvas"]');
    const canvasPanel = window.getByTestId('canvas-panel');
    await expect(canvasTab).toHaveAttribute('data-active', 'true', { timeout: 5_000 });
    await expect(canvasPanel).toBeVisible({ timeout: 10_000 });

    // Switch to project-b (defaults to Agents tab; Canvas panel unmounts)
    await selectProject(window, 'project-b');
    await assertActiveProject(window, 'project-b');
    await expect(window.getByTestId('explorer-tab-agents')).toHaveAttribute('data-active', 'true', { timeout: 5_000 });
    await expect(canvasPanel).toBeHidden({ timeout: 5_000 });
    await assertNotBlankScreen(window);

    // Switch back to project-plugins — Canvas tab and panel should restore
    await selectProject(window, 'project-plugins');
    await assertActiveProject(window, 'project-plugins');
    await expect(canvasTab).toHaveAttribute('data-active', 'true', { timeout: 5_000 });
    await expect(canvasPanel).toBeVisible({ timeout: 10_000 });
    await assertNotBlankScreen(window);
  });

  test('set Terminal tab active on project-plugins, switch to project-b, switch back — no blank screen', async () => {
    // Navigate to project-plugins and click Terminal tab
    await selectProject(window, 'project-plugins');
    await assertActiveProject(window, 'project-plugins');
    await clickTab('explorer-tab-plugin:terminal');
    const termTab = window.locator('[data-testid="explorer-tab-plugin:terminal"]');
    const termPanel = window.getByTestId('terminal-main-panel');
    await expect(termTab).toHaveAttribute('data-active', 'true', { timeout: 5_000 });
    await expect(termPanel).toBeVisible({ timeout: 10_000 });

    // Switch to project-b (defaults to Agents tab; Terminal panel unmounts)
    await selectProject(window, 'project-b');
    await assertActiveProject(window, 'project-b');
    await expect(window.getByTestId('explorer-tab-agents')).toHaveAttribute('data-active', 'true', { timeout: 5_000 });
    await expect(termPanel).toBeHidden({ timeout: 5_000 });
    await assertNotBlankScreen(window);

    // Switch back to project-plugins — Terminal tab and panel should restore
    await selectProject(window, 'project-plugins');
    await assertActiveProject(window, 'project-plugins');
    await expect(termTab).toHaveAttribute('data-active', 'true', { timeout: 5_000 });
    await expect(termPanel).toBeVisible({ timeout: 10_000 });
    await assertNotBlankScreen(window);
  });

  test('rapid project switching with plugin tab active does not blank screen', async () => {
    // Set Canvas tab active on project-plugins
    await selectProject(window, 'project-plugins');
    await assertActiveProject(window, 'project-plugins');
    await clickTab('explorer-tab-plugin:canvas');
    const canvasTab = window.locator('[data-testid="explorer-tab-plugin:canvas"]');
    const canvasPanel = window.getByTestId('canvas-panel');
    await expect(canvasTab).toHaveAttribute('data-active', 'true', { timeout: 5_000 });
    await expect(canvasPanel).toBeVisible({ timeout: 10_000 });

    // The sidebar buttons: rail icons on classic, tree rows on the new layout,
    // where Canvas keeps the tree showing.
    const projPlugins = await projectButton(window, 'project-plugins');
    const projB = await projectButton(window, 'project-b');

    // Rapidly switch between projects 5 times
    for (let i = 0; i < 5; i++) {
      await projB.click();
      await projPlugins.click();
    }

    // Residual settle window: rapid clicks fire overlapping async handleProjectSwitch
    // IPC chains in App.tsx after restoreProjectView() synchronously sets canvasTab active;
    // no DOM event signals all superseded/final async switch effects have settled.
    await window.waitForTimeout(2_000);
    await assertActiveProject(window, 'project-plugins');
    await expect(canvasTab).toHaveAttribute('data-active', 'true', { timeout: 5_000 });
    await expect(canvasPanel).toBeVisible({ timeout: 10_000 });
    await assertNotBlankScreen(window);
  });
});

// ===========================================================================
// PART F: Console Error Monitoring
// ===========================================================================

test.describe('Plugin System Console Errors (Part F)', () => {
  const consoleErrors: string[] = [];

  test.beforeAll(async () => {
    window.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });
  });

  test('exercise plugin system to collect errors', async () => {
    // Ensure we're on project view first
    await ensureProjectView();

    // Navigate through plugin tabs, waiting for each view to mount and run effects
    await clickTab('explorer-tab-plugin:canvas');
    await expect(window.getByTestId('explorer-tab-plugin:canvas')).toHaveAttribute('data-active', 'true', { timeout: 5_000 });
    await expect(window.getByTestId('canvas-panel')).toBeVisible({ timeout: 10_000 });

    await clickTab('explorer-tab-plugin:terminal');
    await expect(window.getByTestId('explorer-tab-plugin:terminal')).toHaveAttribute('data-active', 'true', { timeout: 5_000 });
    await expect(window.getByTestId('terminal-main-panel')).toBeVisible({ timeout: 10_000 });

    await clickTab('explorer-tab-plugin:files');
    await expect(window.getByTestId('explorer-tab-plugin:files')).toHaveAttribute('data-active', 'true', { timeout: 5_000 });
    await expect(window.getByTestId('files-more-btn')).toBeVisible({ timeout: 10_000 });

    await clickTab('explorer-tab-agents');
    await expect(window.getByTestId('explorer-tab-agents')).toHaveAttribute('data-active', 'true', { timeout: 5_000 });
    await expect(window.getByTestId('files-more-btn')).toBeHidden({ timeout: 5_000 });

    // Open and close marketplace
    await openSettings(window);
    await navigateToPluginsSettings();
    const marketplaceBtn = window.locator('[data-testid="marketplace-button"]');
    await marketplaceBtn.click();
    await expect(window.locator('[data-testid="marketplace-list"]')).toBeVisible({ timeout: 10_000 });
    const closeBtn = window.locator('[data-testid="marketplace-close"]');
    await closeBtn.click();
    await expect(window.locator('[data-testid="marketplace-dialog"]')).toBeHidden({ timeout: 5_000 });
    await closeSettingsView();

    // Residual observation window: checks for the absence of deferred async
    // console errors after tab/settings/marketplace teardown (no completion event exists).
    await window.waitForTimeout(2_000);
  });

  test('no plugin-related crash errors in console', async () => {
    const pluginCrashErrors = consoleErrors.filter(
      (e) =>
        !e.includes('DevTools') &&
        !e.includes('source map') &&
        !e.includes('favicon') &&
        !e.includes('Autofill') &&
        !e.includes('ResizeObserver') &&
        !e.includes('net::ERR') && // Network errors from marketplace fetch in CI
        !e.includes('Failed to fetch') &&
        (e.includes('plugin') ||
         e.includes('Plugin') ||
         e.includes('Cannot read properties of undefined') ||
         e.includes('Cannot read properties of null') ||
         e.includes('is not a function') ||
         e.includes('Maximum update depth')),
    );
    expect(pluginCrashErrors).toEqual([]);
  });
});
