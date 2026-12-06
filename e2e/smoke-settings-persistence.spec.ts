/**
 * E2E Smoke Test: Settings Persistence
 *
 * Verifies that theme and toggle settings persist across navigation,
 * project switches, and multiple roundtrips. Tests settings sub-page
 * navigation and completed-section collapse persistence.
 *
 * Issue #233 — Consolidated from smoke.spec.ts + PR #257. Runs on the new
 * layout, and on classic in the Classic layout E2E job (#2843).
 */
import { test, expect, _electron as electron, Page } from '@playwright/test';
import { launchApp } from './launch';
import {
  FIXTURE_SMOKE,
  FIXTURE_B,
  addProject,
  assertActiveProject,
  assertNotBlankScreen,
  assertRunLayout,
  openSettings,
  closeSettings,
  openSettingsPage,
  navigateToDisplaySettings,
  projectButton,
  selectProject,
  getBaseColorVar,
} from './smoke-helpers';
import { isNewLayout } from './layout';

let electronApp: Awaited<ReturnType<typeof electron.launch>>;
let window: Page;

interface ThemeExpectation {
  id: string;
  name: string;
  base: string;
}

const THEMES = {
  mocha: { id: 'catppuccin-mocha', name: 'Catppuccin Mocha', base: '30 30 46' },
  dracula: { id: 'dracula', name: 'Dracula', base: '40 42 54' },
  nord: { id: 'nord', name: 'Nord', base: '46 52 64' },
} as const satisfies Record<string, ThemeExpectation>;

function themeCard(themeId: string) {
  return window.getByTestId(`theme-card-${themeId}`);
}

async function getSavedThemeId(): Promise<string | null> {
  return window.evaluate(async () => {
    const api = (globalThis as unknown as {
      clubhouse: { app: { getTheme(): Promise<{ themeId?: string } | null> } };
    }).clubhouse;
    const saved = await api.app.getTheme();
    return saved?.themeId ?? null;
  });
}

async function getCachedThemeVars(): Promise<Record<string, string> | null> {
  return window.evaluate(() => {
    const raw = localStorage.getItem('clubhouse-theme-vars');
    return raw ? (JSON.parse(raw) as Record<string, string>) : null;
  });
}

async function selectAndVerifyTheme(theme: ThemeExpectation) {
  const card = themeCard(theme.id);
  await expect(card).toBeVisible({ timeout: 5_000 });
  await card.click();

  await expect(card).toHaveAttribute('aria-pressed', 'true', { timeout: 5_000 });
  await expect(window.getByTestId('current-theme')).toContainText(theme.name, { timeout: 5_000 });
  await expect.poll(() => getBaseColorVar(window), { timeout: 5_000 }).toBe(theme.base);
  await expect.poll(async () => (await getCachedThemeVars())?.['--ctp-base'], { timeout: 5_000 }).toBe(theme.base);
  await expect.poll(() => getSavedThemeId(), { timeout: 5_000 }).toBe(theme.id);
}

async function expectSettingsPageHeading(heading: string) {
  await expect(
    window.getByTestId('settings-shell').getByRole('heading', { level: 2, name: heading, exact: true }),
  ).toBeVisible({ timeout: 5_000 });
}

async function openDisplaySettings() {
  await openSettings(window);
  await expect(window.getByTestId('settings-shell')).toBeVisible({ timeout: 5_000 });
  await navigateToDisplaySettings(window);
  await expectSettingsPageHeading('Display & UI');
}

async function closeSettingsAndVerify() {
  await closeSettings(window);
  await expect(window.getByTestId('settings-shell')).toBeHidden({ timeout: 5_000 });
}

async function navigateToProject(name: 'project-smoke' | 'project-b') {
  const other = name === 'project-smoke' ? 'project-b' : 'project-smoke';
  await selectProject(window, name);
  await assertActiveProject(window, name);
  await expect(window.getByTestId('settings-shell')).toBeHidden({ timeout: 5_000 });
  if (await isNewLayout(window)) {
    await expect(
      window.getByTestId('start-page').getByRole('heading', { level: 1, name, exact: true }),
    ).toBeVisible({ timeout: 5_000 });
    await expect(await projectButton(window, other)).toHaveAttribute('data-active', 'false', { timeout: 5_000 });
  } else {
    await expect(window.getByTestId('agent-list')).toBeVisible({ timeout: 5_000 });
  }
}

async function expectCompletedCollapsedState(
  toggle: ReturnType<Page['locator']>,
  items: ReturnType<Page['locator']>,
  collapsed: boolean,
) {
  await expect.poll(
    () => items.evaluate((el) => el.style.maxHeight),
    { timeout: 5_000 },
  ).toMatch(collapsed ? /^0(px)?$/ : /^33vh$/);

  const chevron = toggle.locator('svg');
  if (collapsed) {
    await expect(chevron).not.toHaveAttribute('class', /rotate-90/, { timeout: 5_000 });
  } else {
    await expect(chevron).toHaveAttribute('class', /rotate-90/, { timeout: 5_000 });
  }

  await expect.poll(
    () => window.evaluate(() => localStorage.getItem('clubhouse_completed_collapsed')),
    { timeout: 5_000 },
  ).toBe(String(collapsed));
}

test.beforeAll(async () => {
  ({ electronApp, window } = await launchApp());
  await assertRunLayout(window);

  await addProject(electronApp, window, FIXTURE_SMOKE);
  await addProject(electronApp, window, FIXTURE_B);
});

test.afterAll(async () => {
  await electronApp?.close();
});

// ---------------------------------------------------------------------------
// Theme persistence
// ---------------------------------------------------------------------------

test.describe('Settings Persistence — Theme', () => {
  test('open settings and navigate to display page', async () => {
    await openDisplaySettings();
  });

  test('theme selection heading is visible', async () => {
    const themeHeading = window.locator('text=Color theme');
    await expect(themeHeading).toBeVisible({ timeout: 5_000 });
  });

  test('changing theme by clicking named theme (Dracula) updates CSS variables', async () => {
    const beforeColor = await getBaseColorVar(window);

    await selectAndVerifyTheme(THEMES.dracula);

    const afterColor = await getBaseColorVar(window);
    expect(afterColor).not.toBe(beforeColor);
  });

  test('theme persists in localStorage after change (clubhouse-theme-vars key)', async () => {
    await expect.poll(async () => (await getCachedThemeVars())?.['--ctp-base'], { timeout: 5_000 }).toBe(THEMES.dracula.base);
    const themeVars = await getCachedThemeVars();
    expect(themeVars).not.toBeNull();
    expect(themeVars!['--ctp-base']).toBeDefined();
    // Dracula base = "40 42 54"
    expect(themeVars!['--ctp-base']).toBe(THEMES.dracula.base);
  });

  test('theme persists after navigating away and back (CSS variable check)', async () => {
    const colorBeforeNav = await getBaseColorVar(window);

    // Navigate away to project view
    await navigateToProject('project-smoke');
    const colorOnProject = await getBaseColorVar(window);
    expect(colorOnProject).toBe(colorBeforeNav);

    // Navigate back to settings
    await openDisplaySettings();
    const colorAfterReturn = await getBaseColorVar(window);
    expect(colorAfterReturn).toBe(colorBeforeNav);
  });

  test('selected theme button has visual indicator after returning', async () => {
    const draculaBtn = themeCard(THEMES.dracula.id);
    await expect(draculaBtn).toHaveAttribute('aria-pressed', 'true', { timeout: 5_000 });
    await expect(window.getByTestId('current-theme')).toContainText(THEMES.dracula.name, { timeout: 5_000 });
  });

  test('theme persists after switching projects (project-b roundtrip)', async () => {
    const colorBefore = await getBaseColorVar(window);

    await closeSettingsAndVerify();

    // Switch to project-b
    await navigateToProject('project-b');
    expect(await getBaseColorVar(window)).toBe(colorBefore);

    // Switch back to smoke project
    await navigateToProject('project-smoke');
    expect(await getBaseColorVar(window)).toBe(colorBefore);

    // Re-open settings
    await openDisplaySettings();

    const colorAfter = await getBaseColorVar(window);
    expect(colorAfter).toBe(colorBefore);
  });

  test('restore original theme (cleanup)', async () => {
    await selectAndVerifyTheme(THEMES.mocha);
  });
});

// ---------------------------------------------------------------------------
// Display settings (the Home toggle was removed for v1)
// ---------------------------------------------------------------------------

test.describe('Settings Persistence — Display', () => {
  test('Display settings have the Classic layout switch and no Home toggle', async () => {
    const titleBar = window.locator('[data-testid="title-bar"]');
    const titleText = await titleBar.textContent();
    if (!titleText?.includes('Settings')) {
      await openSettings(window);
    }
    await expect(window.getByTestId('settings-shell')).toBeVisible({ timeout: 5_000 });
    await navigateToDisplaySettings(window);
    await expectSettingsPageHeading('Display & UI');

    await expect(window.locator('[role="switch"][aria-label="Classic layout"]').first()).toBeVisible({ timeout: 5_000 });
    await expect(window.locator('[role="switch"][aria-label="Home"]')).toHaveCount(0);
  });
});

// ---------------------------------------------------------------------------
// Navigation & stability
// ---------------------------------------------------------------------------

test.describe('Settings Persistence — Navigation & Stability', () => {
  test('settings sub-page navigation (Notifications, Logging, About, Display & UI)', async () => {
    const titleBar = window.locator('[data-testid="title-bar"]');
    const titleText = await titleBar.textContent();
    if (!titleText?.includes('Settings')) {
      await openSettings(window);
    }
    await expect(window.getByTestId('settings-shell')).toBeVisible({ timeout: 5_000 });

    const subPages: Array<{ page: string; label: string; heading: string }> = [
      { page: 'notifications', label: 'Notifications & alerts', heading: 'Notifications & alerts' },
      { page: 'logging', label: 'Logging', heading: 'Logging' },
      { page: 'about', label: 'About', heading: 'About' },
      { page: 'display', label: 'Display & UI', heading: 'Display & UI' },
    ];
    if (await isNewLayout(window)) {
      // Every page is in the sidebar's settings list.
      for (const { page, label, heading } of subPages) {
        await openSettingsPage(window, page, label);
        await expect(window.getByTestId(`settings-nav-app-${page}`)).toHaveAttribute('aria-current', 'page', { timeout: 5_000 });
        await expectSettingsPageHeading(heading);
        await assertNotBlankScreen(window);
      }
    } else {
      for (const { page, label, heading } of subPages) {
        await openSettingsPage(window, page, label);
        await expect(window.locator('nav button', { hasText: label }).first()).toHaveClass(/bg-surface-1/, { timeout: 5_000 });
        await expectSettingsPageHeading(heading);
        await assertNotBlankScreen(window);
      }
    }

    await closeSettingsAndVerify();
  });

  test('completed section collapse persists in localStorage', async () => {
    test.skip(await isNewLayout(window), 'The Completed footer is classic only; the new layout lists finished quick agents in its tree.');
    await navigateToProject('project-smoke');

    const toggle = window.locator('[data-testid="completed-toggle"]');
    await expect(toggle).toBeVisible({ timeout: 5_000 });

    const items = window.locator('[data-testid="completed-items"]');
    await expect(items).toBeAttached({ timeout: 5_000 });
    const initialMaxHeight = await items.evaluate((el) => el.style.maxHeight);
    const wasCollapsed = initialMaxHeight === '0px' || initialMaxHeight === '0';

    // Toggle collapse state
    await toggle.click();
    await expectCompletedCollapsedState(toggle, items, !wasCollapsed);

    const storedValue = await window.evaluate(() =>
      localStorage.getItem('clubhouse_completed_collapsed'),
    );
    const isNowCollapsed = storedValue === 'true';
    expect(isNowCollapsed).not.toBe(wasCollapsed);

    // Toggle back to restore
    await toggle.click();
    await expectCompletedCollapsedState(toggle, items, wasCollapsed);

    const restoredValue = await window.evaluate(() =>
      localStorage.getItem('clubhouse_completed_collapsed'),
    );
    expect(restoredValue === 'true').toBe(wasCollapsed);
  });

  test('3x roundtrip stability test (Nord theme)', async () => {
    await openDisplaySettings();

    // Pick Nord theme
    await selectAndVerifyTheme(THEMES.nord);

    const colorAfterChange = await getBaseColorVar(window);
    expect(colorAfterChange).toBe(THEMES.nord.base);

    // Navigate away and back 3 times
    for (let i = 0; i < 3; i++) {
      await navigateToProject('project-smoke');
      const colorOnProject = await getBaseColorVar(window);
      expect(colorOnProject).toBe(colorAfterChange);

      await openSettings(window);
      await expect(window.getByTestId('settings-shell')).toBeVisible({ timeout: 5_000 });
      const colorInSettings = await getBaseColorVar(window);
      expect(colorInSettings).toBe(colorAfterChange);
    }

    // Restore default theme
    await navigateToDisplaySettings(window);
    await expectSettingsPageHeading('Display & UI');
    await selectAndVerifyTheme(THEMES.mocha);
  });
});
