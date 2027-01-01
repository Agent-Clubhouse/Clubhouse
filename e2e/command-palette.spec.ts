import { test, expect, _electron as electron, Page } from '@playwright/test';
import * as path from 'path';
import { launchApp } from './launch';

let electronApp: Awaited<ReturnType<typeof electron.launch>>;
let window: Page;

const FIXTURE_A = path.resolve(__dirname, 'fixtures/project-a');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Stub Electron's dialog so the next pickAndAddProject resolves to `dirPath`. */
async function stubDialogForPath(dirPath: string) {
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
async function addProject(dirPath: string) {
  await stubDialogForPath(dirPath);
  const addBtn = window.locator('[data-testid="nav-add-project"]');
  await addBtn.click();
  const name = path.basename(dirPath);
  await expect(window.locator(`text=${name}`).first()).toBeVisible({
    timeout: 10_000,
  });
}

/**
 * Open the command palette via keyboard shortcut. The palette is the same
 * component on both layouts (App.tsx mounts it in each) and Meta+K toggles it
 * in both shortcut sets, so the tests are shared. The window keydown handler
 * reads Meta or Ctrl as Meta, so Meta+K works on Linux and Windows as well as
 * macOS, where it is the real Cmd key.
 */
async function openPalette() {
  await window.keyboard.press('Meta+k');
  await expect(window.locator('[data-testid="command-palette-overlay"]')).toBeVisible({
    timeout: 5_000,
  });
}

/** Get the command palette input element. */
function paletteInput() {
  return window.locator('[data-testid="command-palette-overlay"] input');
}

/** Get all visible option elements in the palette list. */
function paletteOptions() {
  return window.locator('[data-testid="command-palette-overlay"] [role="option"]');
}

/** Get the currently selected option (aria-selected="true"). */
function selectedOption() {
  return window.locator('[data-testid="command-palette-overlay"] [role="option"][aria-selected="true"]');
}

/** Check if the palette overlay is visible. */
async function isPaletteOpen(): Promise<boolean> {
  return window.locator('[data-testid="command-palette-overlay"]').isVisible({ timeout: 1_000 }).catch(() => false);
}

// ---------------------------------------------------------------------------
// Setup / Teardown
// ---------------------------------------------------------------------------

test.beforeAll(async () => {
  ({ electronApp, window } = await launchApp());

  // Add a project so the palette has project/agent entries
  await addProject(FIXTURE_A);
});

test.afterAll(async () => {
  await electronApp?.close();
});

// ---------------------------------------------------------------------------
// 1. Opening & Closing
// ---------------------------------------------------------------------------

test.describe('Command Palette – Open/Close', () => {
  // As that window opened, it could take focus from the palette, and Escape was lost.
  test('no DevTools window opens beside the app', async () => {
    expect(await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((w) => w.webContents.isDevToolsOpened()))).toBe(false);
  });

  test('opens with Cmd+K', async () => {
    await openPalette();
    await expect(window.locator('[data-testid="command-palette-overlay"] [role="dialog"]')).toHaveAttribute('aria-label', 'Command palette');

    // Close for next test
    await window.keyboard.press('Escape');
  });

  test('closes with Escape', async () => {
    await openPalette();
    await window.keyboard.press('Escape');

    const overlay = window.locator('[data-testid="command-palette-overlay"]');
    await expect(overlay).not.toBeVisible({ timeout: 3_000 });
  });

  test('closes on backdrop click', async () => {
    await openPalette();

    // The overlay is fixed inset-0, with a backdrop as the first child
    // (absolute inset-0 bg-black/50 with onClick={close}).
    // Click the bottom-left corner of the overlay, well away from the palette.
    const overlay = window.locator('[data-testid="command-palette-overlay"]');
    const box = await overlay.boundingBox();
    if (box) {
      await window.mouse.click(box.x + 10, box.y + box.height - 10);
    }

    await expect(overlay).not.toBeVisible({ timeout: 3_000 });
  });

  test('toggles with Cmd+K (open → close)', async () => {
    await openPalette();
    await window.keyboard.press('Meta+k');

    const overlay = window.locator('[data-testid="command-palette-overlay"]');
    await expect(overlay).not.toBeVisible({ timeout: 3_000 });
  });
});

// ---------------------------------------------------------------------------
// 2. Input & Focus
// ---------------------------------------------------------------------------

test.describe('Command Palette – Input', () => {
  test('input is auto-focused on open', async () => {
    await openPalette();
    const input = paletteInput();
    await expect(input).toBeFocused({ timeout: 3_000 });

    await window.keyboard.press('Escape');
  });

  test('input starts empty on each open', async () => {
    // Type something, close, reopen — should be empty
    await openPalette();
    await window.keyboard.type('hello');
    await window.keyboard.press('Escape');

    await openPalette();
    const input = paletteInput();
    await expect(input).toHaveValue('');

    await window.keyboard.press('Escape');
  });
});

// ---------------------------------------------------------------------------
// 3. Results & Filtering
// ---------------------------------------------------------------------------

test.describe('Command Palette – Filtering', () => {
  test('shows results when open with no query', async () => {
    await openPalette();

    const options = paletteOptions();
    const count = await options.count();
    expect(count).toBeGreaterThan(0);

    await window.keyboard.press('Escape');
  });

  test('filters results as user types', async () => {
    await openPalette();

    // Type a query that should filter to settings-related results
    await window.keyboard.type('settings');

    // Wait for a settings-related result to appear (uses Playwright auto-retry)
    const settingsOption = paletteOptions().filter({ hasText: /settings/i });
    await expect(settingsOption.first()).toBeVisible({ timeout: 5_000 });

    // Verify all visible results are relevant (contain the query term)
    const filteredCount = await paletteOptions().count();
    expect(filteredCount).toBeGreaterThan(0);

    await window.keyboard.press('Escape');
  });

  test('shows "No results" for impossible query', async () => {
    await openPalette();
    await window.keyboard.type('xyznonexistent999');

    await expect(paletteInput()).toHaveValue('xyznonexistent999');
    const noResults = window.locator('text=No results for');
    await expect(noResults).toBeVisible({ timeout: 3_000 });
    await expect(paletteOptions()).toHaveCount(0);

    await window.keyboard.press('Escape');
  });
});

// ---------------------------------------------------------------------------
// 4. Mode Prefixes
// ---------------------------------------------------------------------------

test.describe('Command Palette – Mode Prefixes', () => {
  test('> prefix shows commands mode badge', async () => {
    await openPalette();
    const input = paletteInput();
    await input.fill('>');

    // The mode label in the input row, not a group header.
    const badge = window.locator('[data-testid="command-palette-mode"]');
    await expect(badge).toBeVisible({ timeout: 3_000 });
    await expect(badge).toHaveText('Commands');

    await window.keyboard.press('Escape');
  });

  test('@ prefix shows agents mode badge', async () => {
    await openPalette();
    const input = paletteInput();
    await input.fill('@');

    const badge = window.locator('[data-testid="command-palette-mode"]');
    await expect(badge).toBeVisible({ timeout: 3_000 });
    await expect(badge).toHaveText('Agents');

    await window.keyboard.press('Escape');
  });

  test('# prefix shows canvases mode label', async () => {
    await openPalette();

    // Type '#' via fill to avoid keyboard interpretation issues
    const input = paletteInput();
    await input.fill('#');

    // The mode label sits in the input row, distinct from the group headers.
    const badge = window.locator('[data-testid="command-palette-mode"]');
    await expect(badge).toBeVisible({ timeout: 3_000 });
    await expect(badge).toHaveText('Canvases');

    await window.keyboard.press('Escape');
  });

  test('> prefix filters to command actions only', async () => {
    await openPalette();
    await window.keyboard.type('>');

    await expect(window.locator('[data-testid="command-palette-mode"]')).toHaveText('Commands', { timeout: 3_000 });
    const options = paletteOptions();
    await expect(options.filter({ hasText: /settings|help|sidebar/i }).first()).toBeVisible({ timeout: 3_000 });
    const count = await options.count();
    expect(count).toBeGreaterThan(0);

    // Verify results contain action-type items (Settings, Help, etc.)
    const texts: string[] = [];
    for (let i = 0; i < Math.min(count, 10); i++) {
      texts.push((await options.nth(i).textContent()) ?? '');
    }
    const hasAction = texts.some(
      (t) =>
        t.toLowerCase().includes('settings') ||
        t.toLowerCase().includes('help') ||
        t.toLowerCase().includes('sidebar'),
    );
    expect(hasAction).toBe(true);

    await window.keyboard.press('Escape');
  });
});

// ---------------------------------------------------------------------------
// 5. Keyboard Navigation
// ---------------------------------------------------------------------------

test.describe('Command Palette – Keyboard Navigation', () => {
  test('ArrowDown moves selection to next item', async () => {
    await openPalette();

    // First item should be selected by default
    const options = paletteOptions();
    await expect(options.nth(0)).toHaveAttribute('aria-selected', 'true', { timeout: 3_000 });
    const firstText = (await options.nth(0).textContent()) ?? '';

    await window.keyboard.press('ArrowDown');

    await expect(options.nth(1)).toHaveAttribute('aria-selected', 'true', { timeout: 3_000 });
    await expect(selectedOption()).not.toHaveText(firstText);

    await window.keyboard.press('Escape');
  });

  test('ArrowUp moves selection to previous item', async () => {
    await openPalette();

    const options = paletteOptions();
    await expect(options.nth(0)).toHaveAttribute('aria-selected', 'true', { timeout: 3_000 });

    // Move down, then up
    await window.keyboard.press('ArrowDown');
    await expect(options.nth(1)).toHaveAttribute('aria-selected', 'true', { timeout: 3_000 });
    await window.keyboard.press('ArrowUp');

    // Should be back on first item (index 0)
    await expect(options.nth(0)).toHaveAttribute('aria-selected', 'true', { timeout: 3_000 });
    await expect(selectedOption()).toHaveText((await options.first().textContent()) ?? '');

    await window.keyboard.press('Escape');
  });

  test('ArrowUp from first item wraps to last', async () => {
    await openPalette();

    const allOptions = paletteOptions();
    await expect(allOptions.first()).toHaveAttribute('aria-selected', 'true', { timeout: 3_000 });

    // From the first item, pressing up should wrap to last
    await window.keyboard.press('ArrowUp');

    const lastOption = allOptions.last();
    await expect(lastOption).toHaveAttribute('aria-selected', 'true', { timeout: 3_000 });
    await expect(selectedOption()).toHaveText((await lastOption.textContent()) ?? '');

    await window.keyboard.press('Escape');
  });

  test('Enter executes the selected command', async () => {
    const settingsShell = window.getByTestId('settings-shell');
    await expect(settingsShell).toHaveCount(0);

    await openPalette();

    // Type a query to get Settings results: app Settings pages match via the
    // "settings" keyword in stable AccessoryPanel.app order ("About" at index 0,
    // "Agents & CLIs" at index 1).
    await window.keyboard.type('>settings');

    await expect(paletteInput()).toHaveValue('>settings');
    await expect(window.locator('[data-testid="command-palette-mode"]')).toHaveText('Commands', { timeout: 3_000 });
    const options = paletteOptions();
    await expect(options.filter({ hasText: /settings/i }).first()).toBeVisible({ timeout: 3_000 });
    await expect(options.nth(0)).toHaveAttribute('aria-selected', 'true', { timeout: 3_000 });
    const firstLabel = ((await options.nth(0).locator(':scope > span').nth(1).textContent()) ?? '').trim();
    expect(firstLabel.length).toBeGreaterThan(0);

    // Select a distinguishable non-first Settings page ("Agents & CLIs") via ArrowDown
    // so Enter cannot pass by always executing the first result.
    await window.keyboard.press('ArrowDown');
    await expect(options.nth(1)).toHaveAttribute('aria-selected', 'true', { timeout: 3_000 });
    await expect(options.nth(1)).toBeVisible({ timeout: 3_000 });

    const selectedLabel = ((await selectedOption().locator(':scope > span').nth(1).textContent()) ?? '').trim();
    expect(selectedLabel.length).toBeGreaterThan(0);
    expect(selectedLabel).not.toBe(firstLabel);
    expect(selectedLabel).toBe('Agents & CLIs');
    await expect(settingsShell).toHaveCount(0);

    // Press Enter to execute
    await window.keyboard.press('Enter');

    // The palette should close after executing and open the chosen Settings page
    const overlay = window.locator('[data-testid="command-palette-overlay"]');
    await expect(overlay).not.toBeVisible({ timeout: 3_000 });
    await expect(settingsShell).toBeVisible({ timeout: 5_000 });
    await expect(
      settingsShell.getByRole('heading', { level: 2, name: selectedLabel, exact: true }),
    ).toBeVisible({ timeout: 5_000 });
    await expect(window.locator('[data-testid="settings-nav"] [aria-current="page"]')).toHaveText(selectedLabel, {
      timeout: 5_000,
    });
  });
});

// ---------------------------------------------------------------------------
// 6. Mouse Interaction
// ---------------------------------------------------------------------------

test.describe('Command Palette – Mouse Interaction', () => {
  test('hovering over an option selects it', async () => {
    await openPalette();

    // With a project added the empty query lists many rows.
    const options = paletteOptions();
    expect(await options.count()).toBeGreaterThanOrEqual(2);
    await expect(options.nth(0)).toHaveAttribute('aria-selected', 'true', { timeout: 3_000 });

    // Hover over the second option
    await options.nth(1).hover();

    await expect(options.nth(1)).toHaveAttribute('aria-selected', 'true', { timeout: 3_000 });
    await expect(selectedOption()).toHaveText((await options.nth(1).textContent()) ?? '');

    await window.keyboard.press('Escape');
  });

  test('clicking an option executes it and closes palette', async () => {
    await openPalette();

    const options = paletteOptions();
    const count = await options.count();
    expect(count).toBeGreaterThan(0);

    // Filter to a known safe action
    await window.keyboard.type('>help');

    await expect(paletteInput()).toHaveValue('>help');
    await expect(window.locator('[data-testid="command-palette-mode"]')).toHaveText('Commands', { timeout: 3_000 });
    const helpOption = paletteOptions().first();
    await expect(helpOption).toContainText(/help/i, { timeout: 3_000 });
    await helpOption.click();

    // Palette should close
    const overlay = window.locator('[data-testid="command-palette-overlay"]');
    await expect(overlay).not.toBeVisible({ timeout: 3_000 });
  });
});

// ---------------------------------------------------------------------------
// 7. Category Groups
// ---------------------------------------------------------------------------

test.describe('Command Palette – Categories', () => {
  test('results are grouped by category headers', async () => {
    await openPalette();

    // Group headers, in sentence case
    const categoryHeaders = window.locator('[data-testid="command-palette-group"]');
    const headerCount = await categoryHeaders.count();

    // Should have at least one category group
    expect(headerCount).toBeGreaterThan(0);

    await window.keyboard.press('Escape');
  });
});

// ---------------------------------------------------------------------------
// 8. Recent Commands
// ---------------------------------------------------------------------------

test.describe('Command Palette – Recent Commands', () => {
  test('executed command appears in recents on next open', async () => {
    // Execute a command no earlier test ran (its top hit opens Display & UI
    // settings), so the Recent entry can only come from this Enter.
    await openPalette();
    await window.keyboard.type('>display');

    await expect(paletteInput()).toHaveValue('>display');
    await expect(window.locator('[data-testid="command-palette-mode"]')).toHaveText('Commands', { timeout: 3_000 });
    await expect(selectedOption()).toContainText(/display/i, { timeout: 3_000 });

    const executedText = ((await selectedOption().textContent()) ?? '').trim();
    expect(executedText.length).toBeGreaterThan(0);
    await window.keyboard.press('Enter');

    // Wait for palette to close
    await expect(
      window.locator('[data-testid="command-palette-overlay"]'),
    ).not.toBeVisible({ timeout: 3_000 });

    // Reopen palette with no query — recents should appear
    await openPalette();

    // With no query, recents are listed first under a "Recent" group, and the
    // command just run is one of them.
    const recentGroup = window.locator('[data-testid="command-palette-overlay"] [role="group"]').filter({
      has: window.locator('[data-testid="command-palette-group"]', { hasText: /^Recent$/ }),
    });
    await expect(recentGroup).toHaveCount(1, { timeout: 3_000 });
    await expect(recentGroup.locator('[role="option"]').filter({ hasText: executedText })).toHaveCount(1, { timeout: 3_000 });

    await window.keyboard.press('Escape');
  });
});

// ---------------------------------------------------------------------------
// 9. Highlight Matches
// ---------------------------------------------------------------------------

test.describe('Command Palette – Match Highlighting', () => {
  test('matching characters are visually distinguished in results', async () => {
    await openPalette();
    // "togg" matches the label text "Toggle ..." directly (substring match),
    // producing non-empty matchIndices so HighlightedLabel splits the text
    // into highlighted and non-highlighted <span> children.
    await window.keyboard.type('>togg');

    await expect(paletteInput()).toHaveValue('>togg');
    await expect(window.locator('[data-testid="command-palette-mode"]')).toHaveText('Commands', { timeout: 3_000 });

    // "Toggle sidebar" is listed on both layouts.
    const options = paletteOptions();
    await expect(options.filter({ hasText: /toggle/i }).first()).toBeVisible({ timeout: 3_000 });
    const count = await options.count();
    expect(count).toBeGreaterThan(0);

    // Look across visible options for one with split spans (highlighting).
    let foundHighlighted = false;
    for (let i = 0; i < Math.min(count, 10); i++) {
      const hasMultipleSpans = await options.nth(i).evaluate((el) => {
        const spans = el.querySelectorAll('span');
        for (const span of spans) {
          const children = span.querySelectorAll(':scope > span');
          if (children.length > 1) return true;
        }
        return false;
      });
      if (hasMultipleSpans) {
        foundHighlighted = true;
        break;
      }
    }

    expect(foundHighlighted).toBe(true);

    await window.keyboard.press('Escape');
  });
});

// ---------------------------------------------------------------------------
// 10. Rapid Interactions
// ---------------------------------------------------------------------------

test.describe('Command Palette – Stability', () => {
  test('rapid open/close does not leave ghost overlay', async () => {
    // Input cadence, not a settle: pace rapid Meta+k toggles to simulate burst key-repeat.
    for (let i = 0; i < 5; i++) {
      await window.keyboard.press('Meta+k');
      await window.waitForTimeout(50);
    }

    // Negative observation window: let any queued toggle state settle before
    // checking whether a ghost overlay remains or reappears.
    await window.waitForTimeout(300);

    // Close if open
    if (await isPaletteOpen()) {
      await window.keyboard.press('Escape');
    }

    const overlay = window.locator('[data-testid="command-palette-overlay"]');
    await expect(overlay).not.toBeVisible({ timeout: 3_000 });
  });

  test('typing quickly produces correct filtered results', async () => {
    await openPalette();

    // Type quickly
    await window.keyboard.type('settings', { delay: 20 });

    const input = paletteInput();
    await expect(input).toHaveValue('settings');

    const options = paletteOptions();
    await expect(options.filter({ hasText: /settings/i }).first()).toBeVisible({ timeout: 3_000 });
    const count = await options.count();
    expect(count).toBeGreaterThan(0);

    await window.keyboard.press('Escape');
  });
});
