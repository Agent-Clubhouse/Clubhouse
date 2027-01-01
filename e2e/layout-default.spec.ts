import { test, expect, type Page } from '@playwright/test';
import { execSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createDisposableProfile, type DisposableProfile } from './app-profile';
import { installFakeClis, type FakeClis } from './chat-fake-cli';
import { launchApp, type ElectronApp, type LaunchedApp, type LaunchOptions } from './launch';
import { clickExplorerTab, addProject } from './smoke-helpers';

/**
 * The new layout always opens (#3983): on a fresh install, over a saved
 * `newChrome: false`, and when the saved flags can't be read. What a classic
 * user saved stays on disk, and pop-out windows get the new layout too.
 *
 * This build plays both sides of the upgrade: one session writes the state, then
 * a relaunch reads it. An upgrade from a released build is not run. See
 * docs/ci.md for the budget: this runs in the Stable-mode E2E job.
 *
 * The last group is a smoke of the default layout's paths. It lives here because
 * this file already runs in that job on Linux and Windows.
 */

const STABLE_BUILD = { CLUBHOUSE_TEST_STABLE_BUILD: '1' };
const CHROME_KEY = 'clubhouse_chrome_v2';
/** Saved by the removed onboarding modal; startup deletes it. */
const ONBOARDING_KEY = 'clubhouse_onboarding';
const FLAGS_FILE = 'experimental-settings.json';

let app: LaunchedApp | undefined;
let profile: DisposableProfile | undefined;
const tempDirs: string[] = [];

test.afterEach(async () => {
  await app?.electronApp.close().catch(() => {});
  app = undefined;
  profile?.dispose();
  profile = undefined;
  for (const dir of tempDirs.splice(0)) {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

async function launch(opts: LaunchOptions = {}): Promise<Page> {
  app = await launchApp({ profile, env: STABLE_BUILD, ...opts, preserveFirstLoad: true });
  return app.window;
}

async function quit(): Promise<void> {
  await app?.electronApp.close();
  app = undefined;
}

function makeProject(name: string, { owner = tempDirs, agents = [] }: { owner?: string[]; agents?: unknown[] } = {}): string {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-e2e-layout-')), name);
  owner.push(path.dirname(dir));
  fs.mkdirSync(path.join(dir, '.clubhouse'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.clubhouse', 'agents.json'), JSON.stringify(agents));
  fs.writeFileSync(path.join(dir, 'README.md'), '# layout default e2e\n');
  const env = { ...process.env, GIT_AUTHOR_NAME: 'E2E', GIT_AUTHOR_EMAIL: 'e2e@test.local', GIT_COMMITTER_NAME: 'E2E', GIT_COMMITTER_EMAIL: 'e2e@test.local' };
  execSync('git init -q && git add -A && git commit -qm init', { cwd: dir, env, stdio: 'pipe' });
  return dir;
}

const launchedNew = (w: Page) => w.evaluate(() => (window.clubhouse as { newChromeLayout?: unknown }).newChromeLayout);

async function expectNewLayout(w: Page): Promise<void> {
  await expect(w.locator('[data-testid="chrome-title-bar"]')).toBeVisible({ timeout: 15_000 });
  await expect(w.locator('[data-testid="chrome-sidebar"]')).toBeVisible();
  expect(await launchedNew(w)).toBe(true);
}

const savedFlagsText = (target: DisposableProfile) => fs.promises.readFile(path.join(target.userDataDir, FLAGS_FILE), 'utf8');
const readStorage = (w: Page, key: string) => w.evaluate((k) => localStorage.getItem(k), key);
const projectOrder = (w: Page) => w.evaluate(async () => (await window.clubhouse.project.list() as Array<{ id: string }>).map((p) => p.id));
const treeOrder = (w: Page) => w.locator('[data-testid^="project-group-"]').evaluateAll(
  (rows) => rows.map((row) => (row as HTMLElement).dataset.testid!.replace('project-group-', '')),
);

const agentOrder = (w: Page, dir: string) => w.evaluate(async (p) => (await window.clubhouse.agent.listDurable(p) as Array<{ id: string }>).map((a) => a.id), dir);
const savedAgent = (id: string, name: string) => ({ id, name, color: 'emerald', createdAt: new Date().toISOString(), orchestrator: 'claude-code' });

test('fresh install: the new layout and its first-run page', async () => {
  profile = createDisposableProfile({ label: 'layout-fresh' });
  const w = await launch();

  await expectNewLayout(w);
  await expect(w.locator('[data-testid="first-run"]')).toBeVisible({ timeout: 15_000 });
  // On by default here, beside the first-run page, with nothing saved for it.
  await expect(w.locator('[data-testid="dispatcher-row"]')).toBeVisible({ timeout: 15_000 });
  expect(fs.existsSync(path.join(profile.userDataDir, 'dispatcher-settings.json'))).toBe(false);
  // Nothing saves onboarding state any more.
  expect(await readStorage(w, ONBOARDING_KEY)).toBeNull();

  // The default isn't written down, so a later default can still change it.
  if (fs.existsSync(path.join(profile.userDataDir, FLAGS_FILE))) expect(JSON.parse(await savedFlagsText(profile))).not.toHaveProperty('newChrome');
});

test('unreadable flags: the new layout, and the file is left as it was', async () => {
  profile = createDisposableProfile({ label: 'layout-corrupt' });
  fs.writeFileSync(path.join(profile.userDataDir, FLAGS_FILE), '{"newChrome": fal');
  const w = await launch();

  await expectNewLayout(w);
  // Off, not on by default: the file may hold a saved opt-out.
  expect(await w.evaluate(async () => (await window.clubhouse.dispatcher.get()).enabled)).toBe(false);
  await quit();
  expect(await savedFlagsText(profile)).toBe('{"newChrome": fal');
});

test('upgrade from a saved classic layout: the new layout, with everything that was saved still on disk', async () => {
  profile = createDisposableProfile({ label: 'layout-upgrader' });
  let w = await launch({ experimental: { newChrome: false } });
  const seededFlags = await savedFlagsText(profile);
  await expectNewLayout(w);

  // What a classic user has: two projects in a chosen order, one with agents in a chosen order.
  const alpha = makeProject('layout-alpha', { agents: [savedAgent('durable_layout_one', 'layout-one'), savedAgent('durable_layout_two', 'layout-two')] });
  await addProject(app!.electronApp, w, alpha);
  await addProject(app!.electronApp, w, makeProject('layout-beta'));
  const added = await projectOrder(w);
  expect(added).toHaveLength(2);
  const order = [...added].reverse();
  await w.evaluate((ids) => window.clubhouse.project.reorder(ids), order);
  const agents = ['durable_layout_two', 'durable_layout_one'];
  await w.evaluate(({ dir, ids }) => window.clubhouse.agent.reorderDurable(dir, ids), { dir: alpha, ids: agents });

  // The classic shell's own keys, as it wrote them.
  const classicKeys: Record<string, string> = {
    clubhouse_panel_sizes: JSON.stringify({ explorerWidth: 260, explorerCollapsed: false, accessoryWidth: 320, accessoryCollapsed: true, railPinned: true, railWidth: 240 }),
    clubhouse_completed_collapsed: 'true',
    clubhouse_keyboard_shortcut_overrides: JSON.stringify({
      'command-palette': 'Meta+Shift+K',
      'switch-agent-1': 'Meta+Shift+1',
      // Retired in the new layout: not seeded there, and still kept.
      'switch-project-1': 'Meta+Alt+P',
    }),
    ...Object.fromEntries(added.map((id) => [`clubhouse_explorer_tab_order_${id}`, JSON.stringify(['plugin:files', 'agents'])])),
  };
  // The stores' own writes have settled, and nothing writes these again on the way out.
  // Quiescence window: chromeStore saves on a private 300 ms debounce timer with no observable
  // "flushed" signal, so a pending save could recreate the key removed below.
  await w.waitForTimeout(1_000);
  await w.evaluate(({ chromeKey, keys }) => {
    localStorage.removeItem(chromeKey);
    for (const [key, value] of Object.entries(keys)) localStorage.setItem(key, value);
  }, { chromeKey: CHROME_KEY, keys: classicKeys });
  await quit();
  expect(await savedFlagsText(profile)).toBe(seededFlags);

  w = await launch();
  await expectNewLayout(w);
  await expect(w.locator('[data-testid="project-tree"]')).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => treeOrder(w)).toEqual(order);
  await expect(w.locator('[data-testid="first-run"]')).toHaveCount(0);
  // The Dispatcher no longer needs anything saved to be on for a classic user.
  await expect(w.locator('[data-testid="dispatcher-row"]')).toBeVisible({ timeout: 15_000 });
  // The new layout's shortcuts are seeded from the classic set.
  await expect.poll(async () => JSON.parse(await readStorage(w, CHROME_KEY) ?? '{}').shortcuts?.overrides).toEqual({
    'command-palette': 'Meta+Shift+K',
    'switch-agent-1': 'Meta+Shift+1',
  });
  // Nothing offers the classic layout any more.
  await w.locator('[data-testid="nav-settings"]').click();
  await w.getByRole('button', { name: 'Display & UI', exact: true }).click();
  await expect(w.getByRole('switch', { name: 'Theme gradients & fonts' })).toBeVisible({ timeout: 10_000 });
  await expect(w.getByRole('switch', { name: 'Classic layout' })).toHaveCount(0);

  for (const [key, value] of Object.entries(classicKeys)) expect(await readStorage(w, key), key).toBe(value);
  expect(await projectOrder(w)).toEqual(order);
  expect(await agentOrder(w, alpha)).toEqual(agents);
  await quit();
  expect(await savedFlagsText(profile)).toBe(seededFlags);
  expect(JSON.parse(seededFlags)).toEqual({ newChrome: false });
});

test('pop-out windows get the new layout too with a saved classic layout', async () => {
  profile = createDisposableProfile({ label: 'layout-popout' });
  const w = await launch({ experimental: { newChrome: false } });
  const seededFlags = await savedFlagsText(profile);
  await expectNewLayout(w);
  await addProject(app!.electronApp, w, makeProject('layout-popout', { agents: [savedAgent('durable_layout_popout', 'layout-popout-agent')] }));
  const [projectId] = await projectOrder(w);

  const windowId = await w.evaluate((id) => window.clubhouse.window.createPopout({ type: 'agent', agentId: 'durable_layout_popout', projectId: id }), projectId);
  const match: { popout?: Page } = {};
  await expect.poll(async () => {
    for (const page of app!.electronApp.windows()) {
      if (page === w || page.isClosed() || page.url().startsWith('devtools://')) continue;
      if (await page.locator('[data-testid="popout-window"]').count().catch(() => 0)) match.popout = page;
    }
    return match.popout !== undefined;
  }, { timeout: 15_000 }).toBe(true);
  const popout = match.popout!;
  expect(await launchedNew(popout)).toBe(true);
  await expect(popout.locator('[data-testid="popout-agent-name"]')).toHaveText('layout-popout-agent', { timeout: 15_000 });
  await expect(popout.locator('[data-testid="popout-syncing"]')).toHaveCount(0, { timeout: 15_000 });

  await w.evaluate((id) => window.clubhouse.window.closePopout(id), windowId);
  await expect.poll(() => popout.isClosed(), { timeout: 10_000 }).toBe(true);
  await expectNewLayout(w);
  expect(await savedFlagsText(profile)).toBe(seededFlags);
});

/**
 * A smoke: each path works once, on one launch with no pinned flags. `claude` is the
 * fake CLI and the other providers point at nothing, so no prompt can reach a real one.
 */
test.describe.serial('default path smoke', () => {
  const SEEDED_AGENT_ID = 'durable_default_smoke';
  const SEEDED_AGENT = 'smoke-seeded';
  const CREATED_AGENT = 'smoke-created';
  const MISSION = 'smoke-mission';

  let smokeApp: ElectronApp;
  let w: Page;
  let smokeFakes: FakeClis;
  let projects: Array<{ id: string; name: string; dir: string }>;
  const smokeDirs: string[] = [];

  const projectHeader = (id: string) => w.locator(`[data-testid="project-${id}"]`);
  const newAgentPage = () => w.locator('[data-testid="new-agent-page"]');
  const palette = () => w.locator('[data-testid="command-palette-overlay"]');

  async function selectTab(id: string): Promise<void> {
    await clickExplorerTab(smokeApp, w, `explorer-tab-${id}`);
  }

  async function runPaletteCommand(label: string): Promise<void> {
    await palette().locator('input').fill(label);
    await expect(palette().locator('[role="option"][aria-selected="true"]')).toContainText(label);
    await w.keyboard.press('Enter');
    await expect(palette()).toBeHidden({ timeout: 5_000 });
  }

  test.beforeAll(async () => {
    smokeFakes = await installFakeClis({ claude: 'session-info' }, { npmStyleShims: true });
    const dirs = [
      makeProject('smoke-alpha', { owner: smokeDirs, agents: [{
        id: SEEDED_AGENT_ID, name: SEEDED_AGENT, color: 'emerald', createdAt: new Date().toISOString(), orchestrator: 'claude-code',
      }] }),
      makeProject('smoke-beta', { owner: smokeDirs }),
    ];
    ({ electronApp: smokeApp, window: w } = await launchApp({
      label: 'default-smoke',
      userDataFiles: { 'orchestrator-settings.json': { enabled: ['claude-code'], autoDetected: true } },
      env: smokeFakes.env,
    }));
    await expect(w.locator('[data-testid="chrome-title-bar"]')).toBeVisible({ timeout: 15_000 });
    for (const dir of dirs) await addProject(smokeApp, w, dir);
    const listed = await w.evaluate(async () => (await window.clubhouse.project.list() as Array<{ id: string; path: string }>).map(({ id, path: p }) => ({ id, path: p })));
    projects = dirs.map((dir) => ({ id: listed.find((p) => p.path === dir)!.id, name: path.basename(dir), dir }));
  });

  test.afterAll(async () => {
    await smokeApp?.close();
    await smokeFakes?.cleanup();
    for (const dir of smokeDirs) await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  test('sidebar: selects a project, an agent and the tabs', async () => {
    const [alpha, beta] = projects;
    await projectHeader(beta.id).click();
    await expect(projectHeader(beta.id)).toHaveAttribute('data-active', 'true');
    await expect(projectHeader(alpha.id)).toHaveAttribute('data-active', 'false');

    await projectHeader(alpha.id).click();
    await expect(projectHeader(alpha.id)).toHaveAttribute('data-active', 'true');
    await w.locator(`[data-testid="sleeping-fold-${alpha.id}"]`).click();
    await w.locator(`[data-testid="agent-item-${SEEDED_AGENT_ID}"]`).click();
    await expect(w.locator('[data-testid="wake-button"]')).toBeVisible({ timeout: 10_000 });

    // Files opens beside chat while the project tree stays visible.
    await selectTab('plugin:files');
    await expect(w.locator('[data-testid="project-tree"]')).toBeVisible({ timeout: 10_000 });
    await expect(w.getByTestId('agent-panel-surface-files')).toBeVisible();
    await expect(w.getByTestId('chrome-title-bar').locator('[data-testid^="explorer-tab-"]')).toHaveCount(0);
    await selectTab('agents');
    await expect(w.locator('[data-testid="project-tree"]')).toBeVisible({ timeout: 10_000 });
    await expect(w.locator('[data-testid="wake-button"]')).toBeVisible({ timeout: 10_000 });
  });

  test('settings: opens, moves between pages, closes and returns to the agent', async () => {
    await w.locator('[data-testid="nav-settings"]').click();
    await expect(w.locator('[data-testid="settings-nav"]')).toBeVisible({ timeout: 10_000 });

    for (const [page, title] of [['keyboard-shortcuts', 'Keyboard shortcuts'], ['about', 'About']]) {
      await w.locator(`[data-testid="settings-nav-app-${page}"]`).click();
      await expect(w.getByRole('heading', { name: title, exact: true })).toBeVisible({ timeout: 10_000 });
    }

    await w.locator('[data-testid="nav-settings"]').click();
    await expect(w.locator('[data-testid="settings-nav"]')).toBeHidden({ timeout: 10_000 });
    await expect(w.locator('[data-testid="project-tree"]')).toBeVisible();
    await expect(w.locator('[data-testid="wake-button"]')).toBeVisible({ timeout: 10_000 });
  });

  test('palette: opens, runs a command and closes', async () => {
    const sidebarToggle = w.locator('[data-testid="chrome-sidebar-toggle"]');
    await expect(sidebarToggle).toHaveAttribute('aria-pressed', 'true');

    await w.locator('[data-testid="chrome-palette-button"]').click();
    await expect(palette()).toBeVisible({ timeout: 5_000 });
    await runPaletteCommand('Toggle sidebar');
    await expect(sidebarToggle).toHaveAttribute('aria-pressed', 'false');

    // The sidebar's button is gone with it, so back by the shortcut.
    await w.keyboard.press('Meta+k');
    await expect(palette()).toBeVisible({ timeout: 5_000 });
    await runPaletteCommand('Toggle sidebar');
    await expect(sidebarToggle).toHaveAttribute('aria-pressed', 'true');

    await w.keyboard.press('Meta+k');
    await expect(palette()).toBeVisible({ timeout: 5_000 });
    await w.keyboard.press('Escape');
    await expect(palette()).toBeHidden({ timeout: 5_000 });
  });

  test('new agent page: offers both kinds, and cancels', async () => {
    await w.locator('[data-testid="chrome-new"]').click();
    await w.getByRole('menuitem', { name: 'Quick agent…' }).click();
    await expect(newAgentPage()).toBeVisible({ timeout: 10_000 });
    await expect(w.locator('[data-testid="new-agent-kind-quick"]')).toHaveAttribute('aria-checked', 'true');
    await expect(w.locator('[data-testid="new-agent-mission"]')).toBeVisible();

    await w.locator('[data-testid="new-agent-kind-durable"]').click();
    await expect(w.locator('[data-testid="new-agent-kind-durable"]')).toHaveAttribute('aria-checked', 'true');
    await expect(w.locator('[data-testid="new-agent-name"]')).toBeVisible();

    await newAgentPage().getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(newAgentPage()).toBeHidden({ timeout: 5_000 });
  });

  test('new agent page: creates a durable agent from a project row', async () => {
    const [alpha] = projects;
    await projectHeader(alpha.id).hover();
    await w.getByRole('button', { name: `New agent in ${alpha.name}`, exact: true }).click();
    await expect(newAgentPage()).toBeVisible({ timeout: 10_000 });

    // A plain agent: Clubhouse managed is on by default, and its Start with template flow is managed-agents.spec's.
    const managed = newAgentPage().getByRole('switch', { name: 'Clubhouse managed' });
    await expect(managed).toHaveAttribute('aria-checked', 'true');
    await managed.click();
    await expect(managed).toHaveAttribute('aria-checked', 'false');
    await w.locator('[data-testid="new-agent-name"]').fill(CREATED_AGENT);
    await expect(w.locator('[data-testid="new-agent-submit"]')).toBeEnabled({ timeout: 10_000 });
    await w.locator('[data-testid="new-agent-submit"]').click();

    await expect(newAgentPage()).toBeHidden({ timeout: 30_000 });
    await expect(w.locator(`[data-agent-name="${CREATED_AGENT}"]`)).toBeVisible({ timeout: 15_000 });
    const saved = JSON.parse(await fs.promises.readFile(path.join(alpha.dir, '.clubhouse', 'agents.json'), 'utf8'));
    expect(saved.map((a: { name: string }) => a.name)).toContain(CREATED_AGENT);
  });

  test('new agent page: starts a quick agent on the fake CLI', async () => {
    await w.locator('[data-testid="chrome-new"]').click();
    await w.getByRole('menuitem', { name: 'Quick agent…' }).click();
    await expect(newAgentPage()).toBeVisible({ timeout: 10_000 });

    await w.locator('[data-testid="new-agent-mission"]').fill(MISSION);
    await w.locator('[data-testid="new-agent-submit"]').click();

    await expect(newAgentPage()).toBeHidden({ timeout: 30_000 });
    await expect(w.locator('[data-testid="new-agent-error"]')).toHaveCount(0);
    // The fake was what started, and it was given the mission.
    await expect.poll(async () => (await smokeFakes.report('claude').catch(() => null))?.argv.join(' ') ?? '', { timeout: 20_000 }).toContain(MISSION);
  });

  test('quick prompt: Cmd+N, type, Enter starts a quick agent (#2812)', async () => {
    const task = 'smoke-quick-prompt';
    await w.keyboard.press('Meta+n');
    const prompt = w.getByRole('dialog', { name: 'New quick agent' });
    await expect(prompt).toBeVisible({ timeout: 5_000 });
    await expect(newAgentPage()).toBeHidden();
    // Esc closes it without starting anything.
    await w.keyboard.press('Escape');
    await expect(prompt).toBeHidden({ timeout: 5_000 });

    await w.keyboard.press('Meta+n');
    await expect(prompt).toBeVisible({ timeout: 5_000 });
    await w.keyboard.type(task);
    await w.keyboard.press('Enter');
    await expect(prompt).toBeHidden({ timeout: 30_000 });
    await expect.poll(async () => (await smokeFakes.report('claude').catch(() => null))?.argv.join(' ') ?? '', { timeout: 20_000 }).toContain(task);
  });
});
