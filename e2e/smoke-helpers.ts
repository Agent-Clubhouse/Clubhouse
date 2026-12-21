/**
 * Shared helpers for E2E smoke tests.
 *
 * All functions accept `electronApp` / `window` as parameters — no
 * module-level globals so each spec file can manage its own lifecycle.
 */
import { expect, Page } from '@playwright/test';
import * as path from 'path';
import * as fs from 'fs';
import { reportActionFailure } from './renderer-diagnostics';
import { isClassicRun, isNewLayout } from './layout';

type ElectronApp = Awaited<ReturnType<typeof import('@playwright/test')._electron.launch>>;

// ---------------------------------------------------------------------------
// Constants — dedicated fixtures for smoke tests (not shared with other specs)
// ---------------------------------------------------------------------------
export const FIXTURE_SMOKE = path.resolve(__dirname, 'fixtures/project-smoke');
export const FIXTURE_B = path.resolve(__dirname, 'fixtures/project-b');
export const AGENTS_JSON_DIR = path.join(FIXTURE_SMOKE, '.clubhouse');
export const AGENTS_JSON = path.join(AGENTS_JSON_DIR, 'agents.json');

// ---------------------------------------------------------------------------
// Dialog / Project helpers
// ---------------------------------------------------------------------------

/** Stub Electron's dialog so the next pickAndAddProject resolves to `dirPath`. */
export async function stubDialogForPath(electronApp: ElectronApp, dirPath: string) {
  await electronApp.evaluate(
    async ({ dialog, BrowserWindow }, fixturePath) => {
      const win =
        BrowserWindow.getAllWindows().find(
          (w) => !w.webContents.getURL().startsWith('devtools://'),
        ) ?? BrowserWindow.getAllWindows()[0] ?? null;
      BrowserWindow.getFocusedWindow = () => win;
      dialog.showOpenDialog = async () => ({
        canceled: false,
        filePaths: [fixturePath],
      });
    },
    dirPath,
  );
}

/** Add a fixture project by stubbing the dialog and clicking the add button. */
export async function addProject(electronApp: ElectronApp, window: Page, dirPath: string) {
  await stubDialogForPath(electronApp, dirPath);
  const addBtn = window.locator('[data-testid="nav-add-project"]');
  try {
    await addBtn.click();
  } catch (cause) {
    await reportActionFailure(electronApp, window, 'nav-add-project', cause);
    throw cause;
  }
  const name = path.basename(dirPath);
  await expect(window.locator(`text=${name}`).first()).toBeVisible({
    timeout: 10_000,
  });
}

/** Classic explorer navigation, with Chrome destinations for shared journeys. */
export async function clickExplorerTab(electronApp: ElectronApp, window: Page, testId: string) {
  try {
    if (await isNewLayout(window)) {
      if (testId === 'explorer-tab-plugin:canvas') return openProjectCanvas(window);
      if (testId === 'explorer-tab-agents') {
        await returnToAgentChat(window);
        const close = window.getByRole('button', { name: 'Close panel', exact: true });
        if (await close.isVisible()) await close.click();
        return;
      }
      const surfaces: Record<string, PanelSurfaceName> = {
        'explorer-tab-plugin:files': 'Files', 'explorer-tab-plugin:git': 'Changes',
        'explorer-tab-plugin:terminal': 'Terminal', 'explorer-tab-plugin:browser': 'Browser',
      };
      const surface = surfaces[testId];
      if (!surface) throw new Error(`No Chrome destination for ${testId}`);
      return openAgentPanelSurface(window, surface);
    }
    if (await window.locator('[data-testid="rail-container"]').count()) {
      const point = await window.evaluate(() => ({ x: globalThis.innerWidth - 1, y: globalThis.innerHeight / 2 }));
      await window.mouse.move(point.x, point.y);
    }
    // Preserve Classic's real hover-flyout transition and ordinary actionability.
    await window.getByTestId(testId).click();
  } catch (cause) {
    await reportActionFailure(electronApp, window, testId, cause);
    throw cause;
  }
}

async function returnToAgentChat(window: Page): Promise<void> {
  await showProjectTree(window);
  const tree = window.getByTestId('project-tree');
  const agent = tree.locator('[data-testid^="agent-item-"][data-active="true"]').first();
  if (await agent.isVisible()) await agent.click();
  else await tree.locator('button[data-testid^="project-"][data-active="true"]').first().click();
}

type PanelSurfaceName = 'Files' | 'Changes' | 'Terminal' | 'Browser' | 'Artifacts';

/** Select a real sleeping durable agent without starting a CLI. New fixtures use the project root. */
export async function ensurePanelAgent(page: Page): Promise<void> {
  await showProjectTree(page);
  if (await page.getByTestId('agent-panel-rail').isVisible()) return;
  const selected = page.getByTestId('project-tree').locator('[data-testid^="agent-item-"][data-active="true"]').first();
  if (await selected.isVisible()) {
    await selected.click();
    if (await page.getByTestId('agent-panel-rail').isVisible()) return;
  }
  const projects = await page.evaluate(async () => await window.clubhouse.project.list() as Array<{ id: string; path: string }>);
  let project = projects[0];
  for (const candidate of projects) {
    if (await page.getByTestId(`project-${candidate.id}`).getAttribute('data-active') === 'true') project = candidate;
  }
  if (!project) throw new Error('Panel navigation needs an open project');
  const fixture = await page.evaluate(async ({ path: projectPath }) => {
    const agents = await window.clubhouse.agent.listDurable(projectPath) as Array<{ id: string; name: string; disposedAt?: string }>;
    const existing = agents.find(agent => agent.name === 'panel-tools' && !agent.disposedAt);
    if (existing) return { id: existing.id, created: false };
    // Use the normal creation service without a worktree or a running CLI.
    const created = await window.clubhouse.agent.createDurable(projectPath, 'panel-tools', 'blue', undefined, false) as { id: string };
    return { id: created.id, created: true };
  }, project);
  if (fixture.created) {
    await expect.poll(async () => page.evaluate(async ({ path: projectPath, id }) => {
      const agents = await window.clubhouse.agent.listDurable(projectPath) as Array<{ id: string }>;
      return agents.some(agent => agent.id === id);
    }, { path: project.path, id: fixture.id }), { timeout: 15_000 }).toBe(true);
    // Reload after persistence so renderer hydration, not a filesystem-watcher race, supplies the row.
    await page.reload();
  }
  await showProjectTree(page);
  await page.getByTestId(`project-${project.id}`).click();
  const row = page.getByTestId(`agent-item-${fixture.id}`);
  if (!await row.isVisible()) {
    const fold = page.getByTestId(`sleeping-fold-${project.id}`);
    await expect(fold).toBeVisible({ timeout: 10_000 });
    if (await fold.getAttribute('aria-expanded') !== 'true') await fold.click();
    await fold.hover();
  }
  await expect(row).toBeVisible({ timeout: 10_000 });
  await row.click();
  await expect(page.getByTestId('agent-panel-rail')).toBeVisible({ timeout: 15_000 });
}

export async function openAgentPanelSurface(window: Page, surface: PanelSurfaceName): Promise<void> {
  await ensurePanelAgent(window);
  const button = window.getByTestId('agent-panel-rail').getByRole('button', { name: surface, exact: true });
  if (await button.getAttribute('aria-pressed') !== 'true') await button.click();
  await expect(button).toHaveAttribute('aria-pressed', 'true');
  await expect(window.getByTestId(`agent-panel-surface-${surface.toLowerCase()}`)).toBeVisible();
  if (surface === 'Terminal' && await window.getByRole('tablist', { name: 'Terminal tabs' }).getByRole('tab').count() === 0) {
    await window.getByRole('button', { name: 'New terminal tab', exact: true }).click();
  }
}

/** Chrome Canvas always opens through its left-nav hub, including project canvases. */
export async function openProjectCanvas(page: Page): Promise<void> {
  await showProjectTree(page);
  const active = page.getByTestId('project-tree').locator('button[data-testid^="project-"][data-active="true"]').first();
  const projectId = (await active.getAttribute('data-testid'))?.slice('project-'.length);
  const projects = await page.evaluate(async () => await window.clubhouse.project.list() as Array<{ id: string; name: string; displayName?: string }>);
  const project = projects.find(candidate => candidate.id === projectId);
  if (!project) throw new Error('Canvas navigation needs an active project');
  await page.getByTestId('app-row-canvas').click();
  const section = page.getByTestId('canvas-hub').getByRole('region', { name: project.displayName || project.name, exact: true });
  await expect(section).toHaveAttribute('aria-busy', 'false');
  const board = section.getByRole('list').getByRole('button').first();
  if (await board.count()) await board.click();
  else await section.getByRole('button', { name: /^Open canvas/ }).click();
  await expect(page.getByTestId('canvas-panel')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('agent-panel-rail')).toHaveCount(0);
}

/** Preview-capable Files remains available as a Canvas widget. */
export async function openCanvasFilePreview(window: Page): Promise<void> {
  await openProjectCanvas(window);
  const workspace = window.getByTestId('canvas-workspace');
  await workspace.click({ button: 'right', position: { x: 250, y: 150 } });
  await window.getByTestId('canvas-context-menu-plugin:files:file-viewer').click();
}

/** Assert navigation using the control that belongs to this layout. */
export async function expectProjectSurfaceActive(window: Page, id: string): Promise<void> {
  if (!(await isNewLayout(window))) {
    await expect(window.getByTestId(`explorer-tab-${id}`)).toHaveAttribute('data-active', 'true');
    return;
  }
  await expect(window.getByTestId('chrome-title-bar').locator('[data-testid^="explorer-tab-"]')).toHaveCount(0);
  if (id === 'plugin:canvas') { await expect(window.getByTestId('canvas-panel')).toBeVisible(); return; }
  if (id === 'agents') {
    await expect(window.getByTestId('project-tree')).toBeVisible();
    await expect(window.getByTestId('agent-panel')).toBeHidden();
    return;
  }
  const labels: Record<string, PanelSurfaceName> = { 'plugin:files': 'Files', 'plugin:terminal': 'Terminal', 'plugin:git': 'Changes', 'plugin:browser': 'Browser' };
  await expect(window.getByTestId('agent-panel-rail').getByRole('button', { name: labels[id], exact: true })).toHaveAttribute('aria-pressed', 'true');
}

// ---------------------------------------------------------------------------
// Assertion helpers
// ---------------------------------------------------------------------------

/**
 * Verify the page has meaningful content (not blank-screened).
 * Uses the stronger check: children > 0 AND innerText.length > 0.
 */
export async function assertNotBlankScreen(window: Page) {
  const root = window.locator('#root');
  await expect(root).toBeVisible({ timeout: 5_000 });
  const childCount = await root.evaluate((el) => el.children.length);
  expect(childCount).toBeGreaterThan(0);

  const bodyText = await root.evaluate((el: HTMLElement) => el.innerText.trim());
  expect(bodyText.length).toBeGreaterThan(0);
}

/** Assert the title bar is visible and contains expected text. */
export async function assertTitleBarContains(window: Page, expected: string) {
  const titleBar = window.locator('[data-testid="title-bar"]');
  await expect(titleBar).toBeVisible({ timeout: 5_000 });
  await expect(titleBar).toContainText(expected, { timeout: 5_000 });
}

/** Get the title bar text. */
export async function getTitleBarText(window: Page): Promise<string> {
  return window.locator('[data-testid="title-bar"]').first().textContent() as Promise<string>;
}

// ---------------------------------------------------------------------------
// Navigation helpers
// ---------------------------------------------------------------------------

/**
 * A project's button in the sidebar, by its name: the rail icon on classic,
 * the tree row's header on the new layout.
 */
export async function projectButton(window: Page, name: string) {
  return (await isNewLayout(window))
    ? window.locator(`[data-testid="project-tree"] [role="treeitem"][aria-label="${name}"] button[data-active]`).first()
    : window.locator(`[title="${name}"]`).first();
}

/** Settings and Help replace the tree; panel tools and Canvas keep it visible. */
export async function showProjectTree(window: Page) {
  const tree = window.getByTestId('project-tree');
  await expect(async () => {
    if (await window.getByTestId('settings-nav').isVisible()) await window.getByTestId('nav-settings').click();
    else if (await window.getByTestId('help-nav').isVisible()) await window.getByTestId('nav-help').click();
    await expect(tree).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
}

/** Select a project by name, from wherever the sidebar is. */
export async function selectProject(window: Page, name: string) {
  if (!(await isNewLayout(window))) {
    await (await projectButton(window, name)).click();
    return;
  }
  await showProjectTree(window);
  const button = await projectButton(window, name);
  await button.click();
  await expect(button).toHaveAttribute('data-active', 'true');
}

/**
 * Assert the named project is the active one: the title bar on classic, the
 * tree on the new layout, whose breadcrumb drops the project name in a
 * narrow window.
 */
export async function assertActiveProject(window: Page, name: string) {
  if (!(await isNewLayout(window))) {
    await assertTitleBarContains(window, name);
    return;
  }
  await expect(await projectButton(window, name)).toHaveAttribute('data-active', 'true', { timeout: 10_000 });
}

/** The project id Clubhouse gave a folder. */
export async function projectIdFor(window: Page, dirPath: string): Promise<string> {
  const id = await window.evaluate(async (dir) => {
    const api = (globalThis as unknown as { clubhouse: { project: { list(): Promise<Array<{ id: string; path: string }>> } } }).clubhouse;
    const projects = await api.project.list();
    return projects.find((p) => p.path === dir)?.id;
  }, dirPath);
  if (!id) throw new Error(`No project for ${dirPath}`);
  return id;
}

/**
 * Show an agent's row and return it. On the new layout a sleeping agent is in
 * its project's "sleeping" fold, which closes by itself a few seconds after
 * the pointer leaves. So this opens it whenever the row isn't showing, and
 * leaves the pointer on the fold's own row to keep it open.
 */
export async function revealAgent(window: Page, agentId: string, timeout = 30_000) {
  const row = window.locator(`[data-testid="agent-item-${agentId}"]`);
  if (!(await isNewLayout(window))) {
    await expect(row).toBeVisible({ timeout });
    return row;
  }
  const tree = window.getByTestId('project-tree');
  await expect(async () => {
    if (!(await row.isVisible())) {
      for (const fold of await tree.locator('[data-testid^="sleeping-fold-"][aria-expanded="false"]').all()) {
        await fold.click();
      }
    }
    await expect(row).toBeVisible({ timeout: 1_000 });
    // An awake agent isn't in a fold; a sleeping one's fold row is in its project's group.
    const fold = tree.locator('[data-testid^="project-group-"]').filter({ has: row })
      .locator('[data-testid^="sleeping-fold-"][aria-expanded="true"]');
    if (await fold.count()) await fold.first().hover();
    await expect(row).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout });
  return row;
}

/**
 * New layout: open the New agent page from a project row's "New agent in"
 * button. The button shows only while the row is hovered, and a re-render can
 * take the hover away before the click lands, so hover and click retry
 * together until the page is open.
 */
export async function openNewAgentPage(window: Page, projectName: string) {
  await showProjectTree(window);
  const header = await projectButton(window, projectName);
  const button = window.getByRole('button', { name: `New agent in ${projectName}`, exact: true });
  const page = window.getByTestId('new-agent-page');
  await expect(async () => {
    if (await page.isVisible()) return;
    await header.hover();
    await button.click({ timeout: 2_000 });
    await expect(page).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
}

export interface CreateDurableAgentOptions {
  /** The project's name as the sidebar shows it. On classic the agent goes in the active project, as "+ Agent" does. */
  projectName: string;
  name: string;
  /** The CLI it runs on, by orchestrator id (`claude-code`, …). */
  orchestrator: string;
  /** Its own worktree and branch. Off unless set, as on classic, where the checkbox starts off. */
  worktree?: boolean;
  /** An Access level (`full_access`, …). Unset leaves the app's Default access. */
  access?: string;
}

/**
 * Create a plain durable agent from the UI and return its id once its row
 * shows. Classic: the agent list's "+ Agent" dialog. New layout: the project
 * row's New agent button, then the New agent page with Clubhouse managed off.
 * Both layouts make the new agent the active one.
 */
export async function createDurableAgent(window: Page, opts: CreateDurableAgentOptions): Promise<string> {
  const worktree = opts.worktree ?? false;
  const item = window.locator(`[data-agent-name="${opts.name}"][data-testid^="agent-item-durable_"]`);
  const newLayout = await isNewLayout(window);
  if (!newLayout) {
    await window.locator('button:has-text("+ Agent")').first().click();
    await expect(window.locator('h2:has-text("New Agent")')).toBeVisible({ timeout: 5_000 });
    await window.locator('input[type="text"]').first().fill(opts.name);
    if (worktree) await window.getByText('Use git worktree', { exact: false }).click();
    await window.locator('label:has-text("Runs on") select').selectOption(opts.orchestrator);
    if (opts.access) await window.getByRole('combobox', { name: 'Access', exact: true }).selectOption(opts.access);
    await window.locator('button:has-text("Create Agent")').click();
  } else {
    await openNewAgentPage(window, opts.projectName);
    const page = window.getByTestId('new-agent-page');

    // A plain agent: Clubhouse managed is on by default in a fresh profile.
    const managed = page.getByRole('switch', { name: 'Clubhouse managed' });
    if (await managed.getAttribute('aria-checked') === 'true') await managed.click();
    await expect(managed).toHaveAttribute('aria-checked', 'false');
    await page.getByTestId('new-agent-name').fill(opts.name);
    // Enabled once the project's git check is back, which decides the worktree row.
    const submit = page.getByTestId('new-agent-submit');
    await expect(submit).toBeEnabled({ timeout: 10_000 });
    const runsOn = page.locator('#new-agent-orchestrator');
    await runsOn.selectOption(opts.orchestrator);
    await expect(runsOn).toHaveValue(opts.orchestrator);
    // The worktree row is there only in a git project, where it starts on.
    const ownWorktree = page.getByRole('switch', { name: 'Own worktree and branch' });
    if (worktree) {
      await expect(ownWorktree).toHaveAttribute('aria-checked', 'true');
    } else if (await ownWorktree.count()) {
      if (await ownWorktree.getAttribute('aria-checked') === 'true') await ownWorktree.click();
      await expect(ownWorktree).toHaveAttribute('aria-checked', 'false');
    }
    if (opts.access) await page.getByTestId('new-agent-access').selectOption(opts.access);
    await submit.click();
    // A failed create keeps the page open with its reason; show that rather than a timeout.
    await expect(async () => {
      const error = page.getByTestId('new-agent-error');
      if (await error.isVisible()) throw new Error(`New agent page: ${await error.textContent()}`);
      await expect(page).toBeHidden({ timeout: 1_000 });
    }).toPass({ timeout: 30_000 });
  }
  await expect(async () => {
    // Created agents start awake. One that stopped since is in its project's sleeping fold.
    if (newLayout && !(await item.isVisible())) {
      for (const fold of await window.locator('[data-testid^="sleeping-fold-"][aria-expanded="false"]').all()) await fold.click();
    }
    await expect(item).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
  return (await item.getAttribute('data-testid'))!.slice('agent-item-'.length);
}

/** Open Settings from the sidebar. On the new layout this leaves it open if it already is. */
export async function openSettings(window: Page) {
  const titleBar = window.locator('[data-testid="title-bar"]');
  if (await isNewLayout(window)) {
    const nav = window.getByTestId('settings-nav');
    if (!(await nav.isVisible())) await window.getByTestId('nav-settings').click();
    await expect(nav).toBeVisible({ timeout: 10_000 });
    await expect(titleBar).toContainText('Settings', { timeout: 5_000 });
    return;
  }
  const settingsBtn = window.locator('[data-testid="nav-settings"]');
  await settingsBtn.click();
  await window.waitForTimeout(500);
  await expect(titleBar).toContainText('Settings', { timeout: 5_000 });
}

/** Close Settings with the sidebar's settings button. */
export async function closeSettings(window: Page) {
  if (await isNewLayout(window)) {
    const nav = window.getByTestId('settings-nav');
    if (await nav.isVisible()) await window.getByTestId('nav-settings').click();
    await expect(nav).toBeHidden({ timeout: 10_000 });
    return;
  }
  await window.locator('[data-testid="nav-settings"]').click();
  await window.waitForTimeout(500);
}

/** Go to an app settings page by its id (`display`, `about`, …). Settings must already be open. */
export async function openSettingsPage(window: Page, page: string, label: string) {
  const button = (await isNewLayout(window))
    ? window.getByTestId(`settings-nav-app-${page}`)
    : window.locator(`button:has-text("${label}")`).first();
  await expect(button).toBeVisible({ timeout: 5_000 });
  await button.click();
}

/**
 * Navigate to the Display & UI settings sub-page.
 * Settings must already be open.
 */
export async function navigateToDisplaySettings(window: Page) {
  if (await isNewLayout(window)) {
    await openSettingsPage(window, 'display', 'Display & UI');
  } else {
    const displayBtn = window.locator('button:has-text("Display & UI")');
    await expect(displayBtn).toBeVisible({ timeout: 5_000 });
    await displayBtn.click();
    await window.waitForTimeout(500);
  }

  const colorThemeHeading = window.locator('text=Color theme').first();
  await expect(colorThemeHeading).toBeVisible({ timeout: 5_000 });
}

/**
 * Fail fast if this launch isn't on the layout its job runs: new by default,
 * classic in the Classic layout E2E job. Otherwise a spec's layout branches
 * would quietly test the other one.
 */
export async function assertRunLayout(window: Page) {
  expect(await isNewLayout(window), isClassicRun ? 'Classic layout E2E run, so classic' : 'new layout by default').toBe(!isClassicRun);
}

/** Select the smoke project, from wherever the sidebar is. */
export async function navigateToSmokeProject(window: Page) {
  await selectProject(window, 'project-smoke');
  await window.waitForTimeout(500);
}

/** Read the current CSS variable for --ctp-base (background color). */
export async function getBaseColorVar(window: Page): Promise<string> {
  return window.evaluate(() => {
    return getComputedStyle(document.documentElement).getPropertyValue('--ctp-base').trim();
  });
}

// ---------------------------------------------------------------------------
// Agents JSON helpers
// ---------------------------------------------------------------------------

/** Write durable agents to agents.json in the smoke fixture project. */
export function writeAgentsJson(
  agents: Array<{ id: string; name: string; color: string }>,
) {
  if (!fs.existsSync(AGENTS_JSON_DIR)) fs.mkdirSync(AGENTS_JSON_DIR, { recursive: true });
  const configs = agents.map((a) => ({
    id: a.id,
    name: a.name,
    color: a.color,
    createdAt: new Date().toISOString(),
  }));
  fs.writeFileSync(AGENTS_JSON, JSON.stringify(configs, null, 2), 'utf-8');
}

/** Clean up agents.json to restore fixture state. */
export function cleanupAgentsJson() {
  if (fs.existsSync(AGENTS_JSON_DIR)) {
    fs.rmSync(AGENTS_JSON_DIR, { recursive: true, force: true });
  }
}
