/**
 * E2E Smoke Test: Blank-Screen Prevention
 *
 * Verifies the app does not blank-screen on common navigation flows.
 * Guards against Zustand selector crashes, missing content, and
 * infinite re-render console errors.
 *
 * Issue #233 — Consolidated from smoke.spec.ts + PR #257. Runs on the new
 * layout through its existing E2E shard and macOS smoke selectors.
 */
import { test, expect, _electron as electron, Page, ConsoleMessage } from '@playwright/test';
import { launchApp } from './launch';
import {
  FIXTURE_SMOKE,
  FIXTURE_B,
  addProject,
  assertNotBlankScreen,
  assertRunLayout,
  assertActiveProject,
  assertTitleBarContains,
  getTitleBarText,
  navigateToSmokeProject,
  projectButton,
  selectProject,
} from './smoke-helpers';
import { isNewLayout } from './layout';
import { replayCompleteStartupHistory } from './startup-history';

let electronApp: Awaited<ReturnType<typeof electron.launch>>;
let window: Page;

// Collect console errors throughout the entire test suite
const consoleErrors: string[] = [];

async function expectProjectView(name: string) {
  await assertActiveProject(window, name);
  if (await isNewLayout(window)) {
    await expect(
      window.getByTestId('start-page').getByRole('heading', { level: 1, name, exact: true }),
    ).toBeVisible({ timeout: 5_000 });
  } else {
    await expect(window.getByTestId('no-active-agent')).toBeVisible({ timeout: 5_000 });
  }
}

async function expectHelpView() {
  const content = (await isNewLayout(window))
    ? window.getByTestId('help-article')
    : window.getByText('Select a topic from the sidebar', { exact: true });
  await expect(content).toBeVisible({ timeout: 5_000 });
}

test.beforeAll(async () => {
  ({ electronApp, window } = await launchApp({ preserveFirstLoad: true }));
  const startupConsoleErrors: string[] = [];
  const startupPageErrors: string[] = [];
  let startup = true;
  // The launch primitive returns after load. Include the default first page as
  // well as the selected renderer; its buffered history covers that early gap.
  const pages = [...new Set([await electronApp.firstWindow(), window])];
  const collectors = pages.map(page => {
    const seenMessages = new Set<string>();
    const seenErrors = new Set<string>();
    const consoleMessage = (message: ConsoleMessage) => {
      if (message.type() !== 'error') return;
      const location = message.location();
      const key = JSON.stringify([message.timestamp(), message.text(), location.url, location.lineNumber, location.columnNumber]);
      if (seenMessages.has(key)) return;
      seenMessages.add(key);
      if (page === window) consoleErrors.push(message.text());
      if (startup) startupConsoleErrors.push(message.text());
    };
    const pageError = (error: Error) => {
      const key = JSON.stringify([error.name, error.message, error.stack]);
      if (seenErrors.has(key)) return;
      seenErrors.add(key);
      if (startup) startupPageErrors.push(error.message);
    };
    // Attach all live listeners before any asynchronous history request; merging
    // by stable message/error fields deduplicates overlap with those listeners.
    page.on('console', consoleMessage);
    page.on('pageerror', pageError);
    return { page, consoleMessage, pageError };
  });
  const root = window.locator('#root');
  await expect(root).toBeVisible({ timeout: 10_000 });
  const initialContent = await root.evaluate((el: HTMLElement) => ({ children: el.children.length, text: el.innerText.trim() }));
  expect(initialContent.children).toBeGreaterThan(0);
  expect(initialContent.text.length).toBeGreaterThan(0);
  for (const collector of collectors) {
    const [messages, errors] = await Promise.all([
      collector.page.consoleMessages({ filter: 'all' }),
      collector.page.pageErrors({ filter: 'all' }),
    ]);
    replayCompleteStartupHistory(messages, errors, collector.consoleMessage, collector.pageError);
  }
  await assertRunLayout(window);
  // Preserve app-launch's deferred-startup negative-observation window. The
  // boundary ends here, before any navigation; later guards keep their scope.
  await window.waitForTimeout(2_000);
  startup = false;
  for (const collector of collectors) {
    collector.page.off('pageerror', collector.pageError);
    if (collector.page !== window) collector.page.off('console', collector.consoleMessage);
  }
  const criticalErrors = startupConsoleErrors.filter(
    e => !e.includes('DevTools') && !e.includes('source map') &&
      !e.includes('favicon') && !e.includes('Autofill'),
  );
  expect(criticalErrors).toEqual([]);
  expect(startupPageErrors).toEqual([]);
});

test.afterAll(async () => {
  await electronApp?.close();
});

// ---------------------------------------------------------------------------
// Navigation — blank-screen prevention
// ---------------------------------------------------------------------------

test.describe('Blank-Screen Prevention — Navigation', () => {
  test('the first view renders content on initial launch', async () => {
    await assertNotBlankScreen(window);

    const titleBar = window.locator('[data-testid="title-bar"]');
    await expect(titleBar).toBeVisible({ timeout: 5_000 });
    const titleText = await titleBar.textContent();
    expect(titleText!.length).toBeGreaterThan(0);
  });

  test('adding project-smoke renders project view (not blank)', async () => {
    await addProject(electronApp, window, FIXTURE_SMOKE);
    await expectProjectView('project-smoke');
    await assertNotBlankScreen(window);
    await assertActiveProject(window, 'project-smoke');
  });

  test('adding project-b renders project view (not blank)', async () => {
    await addProject(electronApp, window, FIXTURE_B);
    await assertNotBlankScreen(window);
    await assertActiveProject(window, 'project-b');
  });

  test('switching to project-smoke renders content', async () => {
    await navigateToSmokeProject(window);
    await assertNotBlankScreen(window);
    await assertActiveProject(window, 'project-smoke');
  });

  test('agent list or no-agent placeholder renders in project view', async () => {
    // The previous test left project-smoke active with no agent open. Both
    // layouts render the agent list (the new layout's project tree, Classic's
    // accessory panel); Classic additionally shows the no-active-agent pane,
    // while the new layout's equivalent start page is asserted by the earlier
    // expectProjectView calls on this project.
    await expect(window.getByTestId('agent-list')).toBeVisible({ timeout: 5_000 });
    if (!(await isNewLayout(window))) {
      await expect(window.getByTestId('no-active-agent')).toBeVisible({ timeout: 5_000 });
    }
    await assertNotBlankScreen(window);
  });

  test('settings view renders content (not blank)', async () => {
    const settingsBtn = window.locator('[data-testid="nav-settings"]');
    await settingsBtn.click();
    await expect(window.getByTestId('settings-shell')).toBeVisible({ timeout: 5_000 });

    await assertNotBlankScreen(window);
    await assertTitleBarContains(window, 'Settings');

    // Toggle settings off
    await settingsBtn.click();
    await expectProjectView('project-smoke');
  });

  test('help view renders content (not blank)', async () => {
    const helpBtn = window.locator('[data-testid="nav-help"]');
    await helpBtn.click();
    await expectHelpView();

    await assertNotBlankScreen(window);
    await assertTitleBarContains(window, 'Help');
  });

  test('returning from help to project view renders content', async () => {
    // Toggle help off
    const helpBtn = window.locator('[data-testid="nav-help"]');
    await helpBtn.click();
    await expectProjectView('project-smoke');

    await assertNotBlankScreen(window);
    const titleText = await getTitleBarText(window);
    expect(titleText).not.toContain('Help');
  });

  test('switching between projects does not blank screen', async () => {
    await selectProject(window, 'project-b');
    await expectProjectView('project-b');

    await assertActiveProject(window, 'project-b');
    await assertNotBlankScreen(window);

    await navigateToSmokeProject(window);
    await assertActiveProject(window, 'project-smoke');
    await assertNotBlankScreen(window);
  });

  test('rapid project switching (10x) does not blank-screen', async () => {
    const projSmoke = await projectButton(window, 'project-smoke');
    const projB = await projectButton(window, 'project-b');

    for (let i = 0; i < 10; i++) {
      await projSmoke.click();
      await projB.click();
    }

    await window.waitForTimeout(1_000);
    await assertNotBlankScreen(window);
  });

  test('rapid navigation between views does not blank-screen', async () => {
    const settingsBtn = window.locator('[data-testid="nav-settings"]');
    const helpBtn = window.locator('[data-testid="nav-help"]');

    if (await isNewLayout(window)) {
      // Settings and Help take the sidebar, so each project click goes back to
      // the tree first.
      await selectProject(window, 'project-smoke');
      await settingsBtn.click();
      await selectProject(window, 'project-b');
      await helpBtn.click();
      await selectProject(window, 'project-smoke');
      await settingsBtn.click();
      await helpBtn.click();
      await selectProject(window, 'project-b');
    } else {
      const projSmoke = await projectButton(window, 'project-smoke');
      const projB = await projectButton(window, 'project-b');
      await projSmoke.click();
      await settingsBtn.click();
      await projB.click();
      await helpBtn.click();
      await projSmoke.click();
      await settingsBtn.click();
      await helpBtn.click();
      await projB.click();
    }

    await window.waitForTimeout(1_000);
    await assertNotBlankScreen(window);
  });

  test('navigating project → settings → help → project does not blank screen', async () => {
    // Project
    await navigateToSmokeProject(window);
    await assertNotBlankScreen(window);

    // Settings
    const settingsBtn = window.locator('[data-testid="nav-settings"]');
    await settingsBtn.click();
    await expect(window.getByTestId('settings-shell')).toBeVisible({ timeout: 5_000 });
    await assertNotBlankScreen(window);

    // Help (while settings is open)
    const helpBtn = window.locator('[data-testid="nav-help"]');
    await helpBtn.click();
    await expectHelpView();
    await assertNotBlankScreen(window);

    // Back to project
    await navigateToSmokeProject(window);
    await assertNotBlankScreen(window);
  });

  test('command palette open/close does not blank screen', async () => {
    // Open command palette
    await window.keyboard.press('Meta+k');
    await expect(window.locator('[data-testid="command-palette-overlay"]')).toBeVisible({
      timeout: 5_000,
    });

    // The overlay should contain options
    const options = window.locator('[data-testid="command-palette-overlay"] [role="option"]');
    const count = await options.count();
    expect(count).toBeGreaterThan(0);

    // Background content should still exist
    const root = window.locator('#root');
    const childCount = await root.evaluate((el) => el.children.length);
    expect(childCount).toBeGreaterThan(0);

    // Close palette
    await window.keyboard.press('Escape');
    await expect(
      window.locator('[data-testid="command-palette-overlay"]'),
    ).not.toBeVisible({ timeout: 3_000 });

    // Verify content restored
    await assertNotBlankScreen(window);
  });
});

// ---------------------------------------------------------------------------
// Console error guards
// ---------------------------------------------------------------------------

test.describe('Blank-Screen Prevention — Console Error Guard', () => {
  test('no "Maximum update depth" errors (includes "Too many re-renders")', async () => {
    await window.waitForTimeout(1_000);

    const infiniteLoopErrors = consoleErrors.filter(
      (e) =>
        e.includes('Maximum update depth') ||
        e.includes('maximum update depth') ||
        e.includes('Too many re-renders'),
    );
    expect(infiniteLoopErrors).toEqual([]);
  });

  test('no uncaught React errors in console', async () => {
    const criticalErrors = consoleErrors.filter(
      (e) =>
        !e.includes('DevTools') &&
        !e.includes('source map') &&
        !e.includes('favicon') &&
        !e.includes('Autofill') &&
        !e.includes('ResizeObserver') &&
        !e.includes('net::ERR') &&
        (e.includes('Uncaught') ||
         e.includes('unhandled') ||
         e.includes('React error') ||
         e.includes('Cannot read properties of undefined') ||
         e.includes('Cannot read properties of null') ||
         e.includes('is not a function') ||
         e.includes('Maximum update depth')),
    );
    expect(criticalErrors).toEqual([]);
  });

  test('no blank screen at end of all navigation tests', async () => {
    await assertNotBlankScreen(window);
  });
});
