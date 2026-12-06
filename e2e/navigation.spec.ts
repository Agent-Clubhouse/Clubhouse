/**
 * E2E: navigation between projects, tabs, Settings and Help.
 *
 * Runs on the new layout, and on classic in the Classic layout E2E job
 * (#2843). Where the two layouts differ, a test branches on the layout, or
 * each layout has its own test and skips the other's.
 */
import { test, expect, _electron as electron, Page } from '@playwright/test';
import * as path from 'path';
import { launchApp } from './launch';
import {
  addProject,
  assertActiveProject,
  assertRunLayout,
  clickExplorerTab,
  projectButton,
  selectProject,
  showProjectTree,
} from './smoke-helpers';
import { isNewLayout } from './layout';

let electronApp: Awaited<ReturnType<typeof electron.launch>>;
let window: Page;

const FIXTURE_A = path.resolve(__dirname, 'fixtures/project-a');
const FIXTURE_B = path.resolve(__dirname, 'fixtures/project-b');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * The title bar's text. On the new layout this is the breadcrumb, which shows
 * Settings, Help or the project's tab ("Agents" with no agent open) in every
 * window width, but drops the project name below 1100px. So project names are
 * checked with assertActiveProject, never here.
 */
const titleBar = () => window.locator('[data-testid="title-bar"]').first();

async function expectTitle(text: string) {
  await expect(titleBar()).toContainText(text, { timeout: 5_000 });
}

async function expectTitleNot(text: string) {
  await expect(titleBar()).not.toContainText(text, { timeout: 5_000 });
}

/** New layout: the sidebar's "Agents" crumb, shown while Settings, Help or a tab's list has the sidebar. */
const sidebarCrumbBack = () => window.getByTestId('list-breadcrumb').getByRole('button', { name: 'Agents', exact: true });

/** New layout: the pane shows the named project's start page. */
async function expectStartPage(name: string) {
  const startPage = window.getByTestId('start-page');
  await expect(startPage.getByRole('heading', { level: 1, name, exact: true })).toBeVisible({ timeout: 10_000 });
}

// ---------------------------------------------------------------------------
// Setup / Teardown
// ---------------------------------------------------------------------------

test.beforeAll(async () => {
  ({ electronApp, window } = await launchApp());
  await assertRunLayout(window);
});

test.afterAll(async () => {
  await electronApp?.close();
});

// ---------------------------------------------------------------------------
// 1. Project Rail (the project tree on the new layout): basic navigation
// ---------------------------------------------------------------------------

test.describe('Project Rail', () => {
  test('starts with a non-empty title when no projects are active', async () => {
    const title = await titleBar().textContent() ?? '';
    // With no project open the title is "Clubhouse" (Home was removed for v1),
    // or a project may already be loaded if fixtures persisted; we just check
    // the title bar is visible and non-empty
    expect(title.length).toBeGreaterThan(0);
  });

  test('add first project and verify it becomes active', async () => {
    await addProject(electronApp, window, FIXTURE_A);
    if (await isNewLayout(window)) {
      await expect(await projectButton(window, 'project-a')).toBeVisible({ timeout: 10_000 });
    }
    await assertActiveProject(window, 'project-a');
  });

  test('add second project and verify it becomes active', async () => {
    await addProject(electronApp, window, FIXTURE_B);
    await assertActiveProject(window, 'project-b');
  });

  test('clicking project-a in rail switches back', async () => {
    await selectProject(window, 'project-a');
    await assertActiveProject(window, 'project-a');
    if (await isNewLayout(window)) {
      await expectStartPage('project-a');
      await expect(await projectButton(window, 'project-b')).toHaveAttribute('data-active', 'false');
      await expect(
        window.getByTestId('project-tree').locator('[role="treeitem"][aria-label="project-a"]'),
      ).toHaveAttribute('aria-expanded', 'true');
    }
  });

  test('clicking project-b in rail switches to it', async () => {
    await selectProject(window, 'project-b');
    await assertActiveProject(window, 'project-b');
    if (await isNewLayout(window)) {
      await expectStartPage('project-b');
      await expect(window.getByTestId('agent-list')).toBeVisible({ timeout: 5_000 });
      await expect(await projectButton(window, 'project-a')).toHaveAttribute('data-active', 'false');
      await expect(
        window.getByTestId('project-tree').locator('[role="treeitem"][aria-label="project-b"]'),
      ).toHaveAttribute('aria-expanded', 'true');
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Explorer Tab Navigation
// ---------------------------------------------------------------------------

test.describe('Explorer Tabs', () => {
  test('defaults to agents tab', async () => {
    // Make sure a project is active
    await selectProject(window, 'project-a');
    await assertActiveProject(window, 'project-a');

    await expectTitle('Agents');
    if (await isNewLayout(window)) {
      // The active tab always stays in the title bar's row, never in More.
      await expect(window.getByTestId('explorer-tab-agents')).toHaveAttribute('aria-selected', 'true');
    }
  });

  test('agents tab shows agent list and no-active-agent placeholder', async () => {
    if (await isNewLayout(window)) {
      // The tree is the agent list, and with the project's header selected
      // (no agent open) the pane is the project's start page.
      await expect(window.getByTestId('agent-list')).toBeVisible({ timeout: 5_000 });
      await expect(window.getByTestId('start-page')).toBeVisible({ timeout: 5_000 });
      return;
    }

    // Classic layout renders both the agent-list accessory panel and the
    // no-active-agent main pane simultaneously when the active fixture project
    // has no agents.
    await expect(window.getByTestId('agent-list')).toBeVisible({ timeout: 5_000 });
    await expect(window.getByTestId('no-active-agent')).toBeVisible({ timeout: 5_000 });
  });

  test('settings toggle opens settings view', async () => {
    await window.locator('[data-testid="nav-settings"]').click();

    await expect(window.getByTestId('settings-shell')).toBeVisible({ timeout: 5_000 });
    await expectTitle('Settings');
    if (await isNewLayout(window)) await expect(window.getByTestId('settings-nav')).toBeVisible({ timeout: 5_000 });
  });

  test('settings toggle again returns to previous tab', async () => {
    await window.locator('[data-testid="nav-settings"]').click();

    // Should return to agents (the previous tab on project-a)
    await expect(window.getByTestId('settings-shell')).toBeHidden({ timeout: 5_000 });
    await expectTitleNot('Settings');
    await expectTitle('Agents');
    if (await isNewLayout(window)) {
      await expect(window.getByTestId('settings-nav')).toBeHidden({ timeout: 5_000 });
      await expect(window.getByTestId('project-tree')).toBeVisible({ timeout: 5_000 });
    } else {
      await expect(window.getByTestId('agent-list')).toBeVisible({ timeout: 5_000 });
    }
  });

  test('help toggle opens help view', async () => {
    await window.locator('[data-testid="nav-help"]').click();

    await expectTitle('Help');
    if (await isNewLayout(window)) {
      await expect(window.getByTestId('help-nav')).toBeVisible({ timeout: 5_000 });
    } else {
      await expect(window.getByPlaceholder('Search help...')).toBeVisible({ timeout: 5_000 });
    }
  });

  test('help toggle again returns to previous tab', async () => {
    await window.locator('[data-testid="nav-help"]').click();

    await expectTitleNot('Help');
    await expectTitle('Agents');
    if (await isNewLayout(window)) {
      await expect(window.getByTestId('help-nav')).toBeHidden({ timeout: 5_000 });
      await expect(window.getByTestId('project-tree')).toBeVisible({ timeout: 5_000 });
    } else {
      await expect(window.getByPlaceholder('Search help...')).toBeHidden({ timeout: 5_000 });
      await expect(window.getByTestId('agent-list')).toBeVisible({ timeout: 5_000 });
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Per-Project Tab Persistence
// ---------------------------------------------------------------------------

test.describe('Per-Project Tab Persistence', () => {
  test('switching project restores its saved tab', async () => {
    // Navigate to project-a -> agents tab (default)
    await selectProject(window, 'project-a');
    await assertActiveProject(window, 'project-a');
    await expectTitle('Agents');

    // Navigate to project-b
    await selectProject(window, 'project-b');
    await assertActiveProject(window, 'project-b');

    // Switch back to project-a, which should still be on agents
    await selectProject(window, 'project-a');
    await assertActiveProject(window, 'project-a');
    await expectTitle('Agents');
  });

  test('new project defaults to agents tab', async () => {
    // project-b was never explicitly set to a tab, so it should default to agents
    await selectProject(window, 'project-b');
    await assertActiveProject(window, 'project-b');

    await expectTitle('Agents');
  });

  test('settings view does not override saved project tab', async () => {
    test.skip(await isNewLayout(window), 'Clicks a rail project while Settings is open; on the new layout Settings takes the sidebar, so no project row is there to click.');
    // Go to project-a (should be on agents)
    await selectProject(window, 'project-a');
    await assertActiveProject(window, 'project-a');
    await expectTitle('Agents');

    // Open settings
    await window.locator('[data-testid="nav-settings"]').click();
    await expect(window.getByTestId('settings-shell')).toBeVisible({ timeout: 5_000 });
    await expectTitle('Settings');

    // Now switch to project-b, which should restore project-b's tab, not settings
    await selectProject(window, 'project-b');

    await assertActiveProject(window, 'project-b');
    await expect(window.getByTestId('settings-shell')).toBeHidden({ timeout: 5_000 });
    await expectTitleNot('Settings');
    await expectTitle('Agents');
  });

  test('new layout: closing Settings returns to the project\'s tab', async () => {
    test.skip(!(await isNewLayout(window)), 'The new layout\'s path back from Settings; classic clicks a rail project instead.');
    const filesTab = window.getByTestId('explorer-tab-plugin:files');
    const agentsTab = window.getByTestId('explorer-tab-agents');

    // project-a on a tab other than Agents, so returning to it means something.
    await selectProject(window, 'project-a');
    await clickExplorerTab(electronApp, window, 'explorer-tab-plugin:files');
    await expect(filesTab).toHaveAttribute('aria-selected', 'true', { timeout: 10_000 });

    await window.getByTestId('nav-settings').click();
    await expect(window.getByTestId('settings-nav')).toBeVisible({ timeout: 10_000 });
    await expectTitle('Settings');

    // Settings didn't replace the tab: closing it brings Files back, on project-a.
    await window.getByTestId('nav-settings').click();
    await expect(window.getByTestId('settings-nav')).toBeHidden({ timeout: 10_000 });
    await expect(filesTab).toHaveAttribute('aria-selected', 'true', { timeout: 10_000 });
    await expectTitleNot('Settings');

    // The sidebar's tree is reached through Agents; later tests expect it.
    await clickExplorerTab(electronApp, window, 'explorer-tab-agents');
    await expect(agentsTab).toHaveAttribute('aria-selected', 'true', { timeout: 10_000 });
    await assertActiveProject(window, 'project-a');
    await selectProject(window, 'project-b');
    await assertActiveProject(window, 'project-b');
    await expect(agentsTab).toHaveAttribute('aria-selected', 'true', { timeout: 10_000 });
  });
});

// ---------------------------------------------------------------------------
// 4. Cross-Project Agent Guard
// ---------------------------------------------------------------------------

test.describe('Cross-Project Agent Guard', () => {
  test('agent from project-a is not shown when project-b is active', async () => {
    // When on project-b, the main content should never show an agent from project-a
    await selectProject(window, 'project-b');
    await assertActiveProject(window, 'project-b');

    if (await isNewLayout(window)) {
      // With project-b's header selected the pane is project-b's own start page.
      const startPage = window.getByTestId('start-page');
      await expect(startPage).toBeVisible({ timeout: 5_000 });
      await expect(startPage.getByRole('heading', { level: 1 })).toHaveText('project-b');
      return;
    }

    // Classic layout: project-b fixture has no agents, so the main pane must
    // render the no-active-agent placeholder and never an agent terminal view.
    await expect(window.getByTestId('agent-list')).toBeVisible({ timeout: 5_000 });
    await expect(window.getByTestId('no-active-agent')).toBeVisible({ timeout: 5_000 });
    await expect(window.getByTestId('agent-terminal-view')).toHaveCount(0);
  });
});

// ---------------------------------------------------------------------------
// 5. Keyboard Shortcuts
// ---------------------------------------------------------------------------

test.describe('Keyboard Shortcuts', () => {
  test('Cmd+Shift+N switches between projects by ordinal position', async () => {
    test.skip(await isNewLayout(window), 'The new layout has no switch-project shortcuts; there Cmd+Option+1-9 switch agents and Cmd+1-9 select tabs.');
    // Get the list of project buttons in the rail to determine order
    const projectBtns = window.locator('[data-testid^="project-"]');
    const count = await projectBtns.count();

    if (count < 2) {
      // Not enough projects to test switching, so skip
      return;
    }

    // Read the title attribute of the first two project buttons
    const firstTitle = await projectBtns.nth(0).getAttribute('title');
    const secondTitle = await projectBtns.nth(1).getAttribute('title');

    // Switch to the second project first
    await projectBtns.nth(1).click();
    await expectTitle(secondTitle!);

    // Press Cmd+Option+1 to switch to first project
    await window.keyboard.press('Meta+Alt+1');
    await expectTitle(firstTitle!);

    // Press Cmd+Option+2 to switch to second project
    await window.keyboard.press('Meta+Alt+2');
    await expectTitle(secondTitle!);
  });

  // Note: Cmd+9 is not tested here because Chromium intercepts it at the
  // browser level ("go to last tab") before it reaches the app's keydown handler.
});

// ---------------------------------------------------------------------------
// 6. No Home (removed for v1)
// ---------------------------------------------------------------------------

test.describe('No Home', () => {
  test('the rail has no Home button', async () => {
    // Neither layout has Home any more.
    await expect(window.locator('[data-testid="nav-home"]')).toHaveCount(0);
  });

  test('clicking a project restores its saved tab', async () => {
    await selectProject(window, 'project-a');

    await assertActiveProject(window, 'project-a');
    // Should restore to agents tab (the default/saved tab)
    await expectTitle('Agents');
  });
});

// ---------------------------------------------------------------------------
// 7. Settings from Different Contexts
// ---------------------------------------------------------------------------

test.describe('Settings Context', () => {
  test('opening settings from project-a then clicking project-b exits settings', async () => {
    test.skip(await isNewLayout(window), 'Clicks a rail project while Settings is open; on the new layout Settings takes the sidebar, so no project row is there to click.');
    // Navigate to project-a
    await selectProject(window, 'project-a');
    await assertActiveProject(window, 'project-a');

    // Open settings
    await window.locator('[data-testid="nav-settings"]').click();
    await expect(window.getByTestId('settings-shell')).toBeVisible({ timeout: 5_000 });
    await expectTitle('Settings');

    // Click project-b, which should exit settings and show project-b's view
    await selectProject(window, 'project-b');

    await assertActiveProject(window, 'project-b');
    await expect(window.getByTestId('settings-shell')).toBeHidden({ timeout: 5_000 });
    await expectTitleNot('Settings');
  });

  test('opening help then clicking a project exits help', async () => {
    test.skip(await isNewLayout(window), 'Clicks a rail project while Help is open; on the new layout Help takes the sidebar, so no project row is there to click.');
    // Open help
    await window.locator('[data-testid="nav-help"]').click();
    await expect(window.getByPlaceholder('Search help...')).toBeVisible({ timeout: 5_000 });
    await expectTitle('Help');

    // Click project-a, which should exit help
    await selectProject(window, 'project-a');

    await assertActiveProject(window, 'project-a');
    await expect(window.getByPlaceholder('Search help...')).toBeHidden({ timeout: 5_000 });
    await expectTitleNot('Help');
  });

  test('new layout: the sidebar\'s Agents crumb leaves Settings and Help for the project tree', async () => {
    test.skip(!(await isNewLayout(window)), 'The new layout\'s sidebar crumb; classic keeps the rail beside Settings and Help.');
    const tree = window.getByTestId('project-tree');

    // Settings from project-a, back by the crumb, then project-b from the tree.
    await selectProject(window, 'project-a');
    await window.getByTestId('nav-settings').click();
    await expect(window.getByTestId('settings-nav')).toBeVisible({ timeout: 10_000 });
    await expectTitle('Settings');
    await sidebarCrumbBack().click();
    await expect(window.getByTestId('settings-nav')).toBeHidden({ timeout: 10_000 });
    await expect(tree).toBeVisible();
    await expectTitleNot('Settings');
    await (await projectButton(window, 'project-b')).click();
    await assertActiveProject(window, 'project-b');
    await expectTitle('Agents');

    // Help, back by the crumb, then project-a from the tree.
    await window.getByTestId('nav-help').click();
    await expect(window.getByTestId('help-nav')).toBeVisible({ timeout: 10_000 });
    await expectTitle('Help');
    await sidebarCrumbBack().click();
    await expect(window.getByTestId('help-nav')).toBeHidden({ timeout: 10_000 });
    await expect(tree).toBeVisible();
    await expectTitleNot('Help');
    await (await projectButton(window, 'project-a')).click();
    await assertActiveProject(window, 'project-a');
    await expectTitle('Agents');
  });
});

// ---------------------------------------------------------------------------
// 8. Rapid Project Switching
// ---------------------------------------------------------------------------

test.describe('Rapid Switching', () => {
  test('rapid back-and-forth does not corrupt state', async () => {
    const newLayout = await isNewLayout(window);
    if (newLayout) await showProjectTree(window);
    const projA = await projectButton(window, 'project-a');
    const projB = await projectButton(window, 'project-b');

    // Rapidly switch 5 times
    for (let i = 0; i < 5; i++) {
      await projA.click();
      await projB.click();
    }

    // Immediate landing state after the final click (project-b, Agents tab)
    await assertActiveProject(window, 'project-b');
    await expectTitle('Agents');

    // Negative observation window: confirm delayed async project-switch effects
    // from earlier clicks do not flip or corrupt the settled selection.
    await window.waitForTimeout(1_000);

    // Should still be on project-b (last click) and a valid Agents tab
    await assertActiveProject(window, 'project-b');
    await expectTitle('Agents');
    if (newLayout) {
      await expectStartPage('project-b');
      await expect(projA).toHaveAttribute('data-active', 'false');
    } else {
      await expect(window.getByTestId('agent-list')).toBeVisible({ timeout: 5_000 });
      await expect(window.getByTestId('no-active-agent')).toBeVisible({ timeout: 5_000 });
    }
  });
});
