/**
 * Find & Replace E2E Tests
 * GitHub Issue #488: In-file find and replace via Monaco's built-in widget.
 *
 * Tests verify that the find widget opens, highlights matches, navigates
 * between them, supports replace, and respects theming.
 *
 * Uses a dedicated fixture (project-find-replace) with a sample.ts file
 * containing known, repeated tokens for predictable match counts.
 *
 * Runs on the new layout, and on classic in the Classic layout E2E job
 * (#2843). Only opening the file differs: on the new layout the Files tab's
 * tree lives inside the agent's panel. The editor and its find widget are shared.
 *
 * NOTE: Cmd+H is intercepted by macOS to hide the app, so replace mode
 * is tested via Cmd+Option+F and the Toggle Replace button instead.
 */
import { test, expect, _electron as electron, Page } from '@playwright/test';
import * as path from 'path';
import { launchApp } from './launch';
import { isNewLayout } from './layout';
import {
  addProject,
  assertActiveProject,
  assertNotBlankScreen,
  assertRunLayout,
  clickExplorerTab,
} from './smoke-helpers';

let electronApp: Awaited<ReturnType<typeof electron.launch>>;
let window: Page;

const FIXTURE_DIR = path.resolve(__dirname, 'fixtures/project-find-replace');

// These tests intentionally build on one editor session. Serial mode makes a
// retry replay the whole file instead of restarting midway without that state.
test.describe.configure({ mode: 'serial' });

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Focus the Monaco editor by clicking its view lines area. */
async function focusEditor() {
  const viewLines = window.locator('.monaco-editor .view-lines').first();
  await viewLines.click();
  await expect(window.locator('.monaco-editor.focused').first()).toBeVisible({ timeout: 5_000 });
}

/**
 * Focus the editor on the first `export` keyword token (line 2, cols 1–7) and
 * verify the cursor stays on it across animation frames. MonacoEditor's
 * `initialScrollState` effect (#3638) re-applies `rAF(() => editor.setPosition(...))`
 * after cursor updates, so a single click can otherwise be reverted by an
 * already-queued frame from the previous test.
 */
async function focusEditorOnExportToken() {
  const exportToken = window.locator('.monaco-editor .view-lines .view-line > span > span', {
    hasText: /^\s*export\s*$/,
  }).first();
  await expect(exportToken).toBeVisible({ timeout: 5_000 });
  const cursor = window.getByTestId('files-cursor');
  await expect(async () => {
    const box = await exportToken.boundingBox({ timeout: 2_000 });
    expect(box).not.toBeNull();
    // Dispatch a real pointer click at the visible token's coordinates rather
    // than locator.click(): when Monaco's presentation caret (`.cursors-layer
    // > .cursor`) is already parked on the token's center (Ln 2, Col 4 after
    // the prior Cmd+D test), Playwright's hit-target check rejects the click
    // even though Monaco handles the pointer event normally.
    await window.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await expect(window.locator('.monaco-editor.focused').first()).toBeVisible({ timeout: 2_000 });
    await window.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    );
    expect(await cursor.textContent()).toMatch(/^Ln 2, Col [1-7]$/);
  }).toPass({ intervals: [20, 50, 50, 100], timeout: 10_000 });
  await expect(window.locator('.monaco-editor .cursors-layer > .cursor')).toHaveCount(1, { timeout: 3_000 });
}

/** Open find widget via Cmd+F after focusing editor. */
async function openFind() {
  await focusEditor();
  await window.keyboard.press('ControlOrMeta+f');
  await expect(window.locator('.monaco-editor .find-widget.visible')).toBeVisible({ timeout: 5_000 });
  await expect(window.locator('.find-widget .find-part textarea.input').first()).toBeFocused({ timeout: 5_000 });
}

/** Open find+replace by opening find and clicking the Toggle Replace button. */
async function openFindReplace() {
  await openFind();
  // Click the "Toggle Replace" button to expand the replace row
  const toggleBtn = window.locator('.find-widget .button.toggle[aria-label="Toggle Replace"]');
  // If replace is already expanded, skip the click
  const isExpanded = await toggleBtn.getAttribute('aria-expanded');
  if (isExpanded !== 'true') {
    await toggleBtn.click();
  }
  // Verify replace part is visible and expanded
  await expect(toggleBtn).toHaveAttribute('aria-expanded', 'true', { timeout: 3_000 });
  await expect(window.locator('.find-widget.replaceToggled')).toBeVisible({ timeout: 3_000 });
}

/** Close find widget via Escape and wait until it is hidden. */
async function closeFindWidget() {
  await window.keyboard.press('Escape');
  await expect(window.locator('.monaco-editor .find-widget.visible')).toBeHidden({ timeout: 5_000 });
}

// ---------------------------------------------------------------------------
// Setup / Teardown
// ---------------------------------------------------------------------------

test.beforeAll(async () => {
  // Isolate the app profile from other E2E files and from a failed serial
  // attempt. Playwright restarts this worker and replays the whole file on
  // retry, so reusing the default Electron profile can restore a stale
  // project/tab/editor model and make the replay start midway through state.
  ({ electronApp, window } = await launchApp());
  await assertRunLayout(window);
  // Ensure the window is wide enough for Monaco's find widget to show all
  // elements (matchesCount, toggle buttons). With the minimap enabled the
  // editor viewport is narrower and Monaco hides these at small widths.
  await electronApp.evaluate(async ({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find(
      (w) => !w.webContents.getURL().startsWith('devtools://'),
    );
    win?.setSize(1280, 800);
  });
  await expect.poll(() => window.evaluate(() => globalThis.innerWidth), { timeout: 5_000 }).toBeLessThanOrEqual(1280);
  await expect.poll(() => window.evaluate(() => globalThis.innerHeight), { timeout: 5_000 }).toBeLessThanOrEqual(800);
  await addProject(electronApp, window, FIXTURE_DIR);
  await assertActiveProject(window, path.basename(FIXTURE_DIR));
});

test.afterAll(async () => {
  await electronApp?.close();
});

// ===========================================================================
// PART A: Find Widget Activation
// ===========================================================================

test.describe('Find Widget Activation', () => {
  test('navigate to Files tab and open sample.ts in editor', async () => {
    await clickExplorerTab(electronApp, window, 'explorer-tab-plugin:files');
    const chrome = await isNewLayout(window);
    let fileTree = window.locator('[role="tree"]');
    if (chrome) {
      await expect(window.getByTestId('project-tree')).toBeVisible();
      await expect(window.getByTestId('chrome-title-bar').locator('[data-testid^="explorer-tab-"]')).toHaveCount(0);
      await window.getByRole('button', { name: 'Expand panel', exact: true }).click();
      fileTree = window.getByTestId('agent-panel-surface-files');
    }
    const fileNode = chrome ? fileTree.locator('[title="sample.ts"]') : fileTree.locator('[role="treeitem"][data-path$="sample.ts"]');
    await expect(fileNode).toBeVisible({ timeout: 10_000 });
    await fileNode.click();

    // Wait for Monaco editor to load sample.ts content
    const editorContent = window.locator('.monaco-editor .view-lines');
    await expect(editorContent).toBeVisible({ timeout: 15_000 });
    await expect(editorContent).toContainText('export function greet', { timeout: 10_000 });
  });

  test('Cmd+F opens the find widget', async () => {
    await openFind();
    const findWidget = window.locator('.monaco-editor .find-widget.visible');
    await expect(findWidget).toBeVisible({ timeout: 5_000 });
  });

  test('find widget has a search textarea', async () => {
    // Monaco uses a <textarea> for the search input
    const searchInput = window.locator('.find-widget .find-part textarea.input');
    await expect(searchInput.first()).toBeVisible({ timeout: 3_000 });
  });

  test('Escape closes the find widget', async () => {
    await closeFindWidget();
    const findWidget = window.locator('.monaco-editor .find-widget.visible');
    await expect(findWidget).toBeHidden({ timeout: 3_000 });
  });

  test('Cmd+Option+F opens find and replace widget', async () => {
    await focusEditor();
    await window.keyboard.press('ControlOrMeta+Alt+f');

    // Find widget should appear with replace toggled
    const findWidget = window.locator('.monaco-editor .find-widget.visible.replaceToggled');
    await expect(findWidget).toBeVisible({ timeout: 5_000 });

    // Replace textarea should be visible
    const replaceInput = window.locator('.find-widget .replace-part textarea.input');
    await expect(replaceInput.first()).toBeVisible({ timeout: 3_000 });

    await closeFindWidget();
  });

  test('Toggle Replace button expands replace row', async () => {
    await openFind();

    // Click the toggle button
    const toggleBtn = window.locator('.find-widget .button.toggle[aria-label="Toggle Replace"]');
    await expect(toggleBtn).toBeVisible({ timeout: 3_000 });
    await toggleBtn.click();

    // Widget should now have replaceToggled class
    const widget = window.locator('.find-widget.replaceToggled');
    await expect(widget).toBeVisible({ timeout: 3_000 });

    // Toggle button should show expanded state
    await expect(toggleBtn).toHaveAttribute('aria-expanded', 'true');

    await closeFindWidget();
  });
});

// ===========================================================================
// PART B: Search and Match Highlighting
// ===========================================================================

test.describe('Search and Match Highlighting', () => {
  test('typing a query highlights matches in the editor', async () => {
    await openFind();

    // Type "name" — sample.ts has multiple occurrences
    await window.keyboard.type('name', { delay: 50 });

    // Wait for Monaco's debounced search to report matches and render highlights
    await expect(window.locator('.find-widget .matchesCount')).toHaveText(/\d+\s+of\s+\d+/, { timeout: 5_000 });
    const highlights = window.locator('.monaco-editor .cdr.findMatch, .monaco-editor .cdr.currentFindMatch');
    await expect(highlights.first()).toBeVisible({ timeout: 5_000 });
    await expect.poll(() => highlights.count(), { timeout: 5_000 }).toBeGreaterThan(1); // "name" appears multiple times in sample.ts
  });

  test('match count is displayed in the find widget', async () => {
    // The find widget shows match count like "1 of 7"
    const matchInfo = window.locator('.find-widget .matchesCount');
    await expect(matchInfo).toBeVisible({ timeout: 3_000 });
    await expect(matchInfo).toHaveText(/\d+\s+of\s+\d+/);
  });

  test('Enter navigates to next match', async () => {
    const matchInfo = window.locator('.find-widget .matchesCount');
    const initialText = (await matchInfo.textContent()) ?? '';

    await window.keyboard.press('Enter');
    await expect(matchInfo).not.toHaveText(initialText, { timeout: 3_000 });
  });

  test('Shift+Enter navigates to previous match', async () => {
    const matchInfo = window.locator('.find-widget .matchesCount');
    const initialText = (await matchInfo.textContent()) ?? '';

    await window.keyboard.press('Shift+Enter');
    await expect(matchInfo).not.toHaveText(initialText, { timeout: 3_000 });
  });

  test('find widget option toggles are visible (case, word, regex)', async () => {
    // Monaco renders toggles as .monaco-custom-toggle with codicon classes
    const caseToggle = window.locator('.find-widget .codicon-case-sensitive');
    await expect(caseToggle).toBeVisible({ timeout: 3_000 });

    const wordToggle = window.locator('.find-widget .codicon-whole-word');
    await expect(wordToggle).toBeVisible({ timeout: 3_000 });

    const regexToggle = window.locator('.find-widget .codicon-regex');
    await expect(regexToggle).toBeVisible({ timeout: 3_000 });

    await closeFindWidget();
  });
});

// ===========================================================================
// PART C: Replace Functionality
// ===========================================================================

test.describe('Replace Functionality', () => {
  test('replace a single match and verify dirty state', async () => {
    await openFindReplace();

    // Type search query in the find textarea
    const findInput = window.locator('.find-widget .find-part textarea.input').first();
    await findInput.click();
    await window.keyboard.press('ControlOrMeta+a');
    await window.keyboard.type('_defaultName', { delay: 50 });
    await expect(findInput).toHaveValue('_defaultName', { timeout: 3_000 });

    // Wait for Monaco to recompute matches for the unique `_defaultName` token
    const matchInfo = window.locator('.find-widget .matchesCount');
    await expect(matchInfo).toHaveText('1 of 1', { timeout: 5_000 });

    // Type replacement in the replace textarea
    const replaceInput = window.locator('.find-widget .replace-part textarea.input').first();
    await replaceInput.click();
    await window.keyboard.type('_replacedName', { delay: 50 });
    await expect(replaceInput).toHaveValue('_replacedName', { timeout: 3_000 });

    // Click the Replace button (single replacement)
    const replaceBtn = window.locator('.find-widget .codicon-find-replace[aria-label*="Replace"]').first();
    await replaceBtn.click();

    // Replacement mutates the editor buffer, clears remaining matches, and marks file dirty
    const viewLines = window.locator('.monaco-editor .view-lines');
    await expect(viewLines).toContainText('_replacedName', { timeout: 5_000 });
    await expect(matchInfo).toHaveText('No results', { timeout: 5_000 });
    const dirtyDot = (await isNewLayout(window) ? window.getByTestId('agent-panel-surface-files') : window.getByTestId('files-tab-strip')).getByTitle('Unsaved changes');
    await expect(dirtyDot).toBeVisible({ timeout: 5_000 });
  });

  test('undo reverses the replacement', async () => {
    await closeFindWidget();
    await focusEditor();

    // Undo the replacement
    await window.keyboard.press('ControlOrMeta+z');

    // Buffer restores `_defaultName` and dirty state clears
    const viewLines = window.locator('.monaco-editor .view-lines');
    await expect(viewLines).toContainText('_defaultName', { timeout: 5_000 });
    await expect(viewLines).not.toContainText('_replacedName', { timeout: 5_000 });
    const dirtyDot = (await isNewLayout(window) ? window.getByTestId('agent-panel-surface-files') : window.getByTestId('files-tab-strip')).getByTitle('Unsaved changes');
    await expect(dirtyDot).toBeHidden({ timeout: 5_000 });
  });
});

// ===========================================================================
// PART D: Theme Integration
// ===========================================================================

test.describe('Find Widget Theme Integration', () => {
  test('find widget uses themed colors for background', async () => {
    await openFind();

    const findWidget = window.locator('.monaco-editor .find-widget.visible');
    const bgColor = await findWidget.evaluate((el) => {
      return getComputedStyle(el).backgroundColor;
    });

    // Background should not be transparent or white (default) — it should be themed
    expect(bgColor).not.toBe('rgba(0, 0, 0, 0)');
    expect(bgColor).not.toBe('transparent');

    await closeFindWidget();
  });
});

// ===========================================================================
// PART E: Multi-cursor Find Keybindings
// ===========================================================================

test.describe('Multi-cursor Find Keybindings', () => {
  test('Cmd+D adds selection to next find match without crashing', async () => {
    await focusEditorOnExportToken();
    const findInput = window.locator('.find-widget .find-part textarea.input').first();
    const ariaStatus = window.locator('.monaco-aria-container');
    const cursors = window.locator('.monaco-editor .cursors-layer > .cursor');

    // Note: MonacoEditor's initialScrollState effect (#3638) schedules
    // rAF(setPosition) after cursor moves, which collapses active selections on
    // the next frame. Assert the synchronous find-seed and ARIA cursor
    // announcement proving Cmd+D executed on `export`, then exercise the second
    // Cmd+D press and Escape cleanup without crashing.
    await window.keyboard.press('ControlOrMeta+d');
    await expect(findInput).toHaveValue('export', { timeout: 3_000 });
    await expect(ariaStatus).toContainText('Cursor added: line 2 column 7', { timeout: 3_000 });

    await window.keyboard.press('ControlOrMeta+d');
    await assertNotBlankScreen(window);

    // Escape returns focus cleanly to a single cursor
    await window.keyboard.press('Escape');
    await expect(window.locator('.monaco-editor.focused').first()).toBeVisible({ timeout: 3_000 });
    await expect(cursors).toHaveCount(1, { timeout: 3_000 });
  });

  test('Cmd+Shift+L selects all occurrences without crashing', async () => {
    await focusEditorOnExportToken();
    const ariaStatus = window.locator('.monaco-aria-container');
    const cursors = window.locator('.monaco-editor .cursors-layer > .cursor');

    // Selects both `export` occurrences in sample.ts (lines 2 and 6, ending at
    // column 7). Assert the plural multi-cursor ARIA announcement, distinct from
    // Cmd+D's singular announcement (see #3638 note above regarding next-frame
    // selection collapse).
    await window.keyboard.press('ControlOrMeta+Shift+l');
    await expect(ariaStatus).toContainText('Cursors added: line 2 column 7, line 6 column 7', { timeout: 3_000 });

    await assertNotBlankScreen(window);

    // Escape returns focus cleanly to a single cursor
    await window.keyboard.press('Escape');
    await expect(window.locator('.monaco-editor.focused').first()).toBeVisible({ timeout: 3_000 });
    await expect(cursors).toHaveCount(1, { timeout: 3_000 });
  });
});

// ===========================================================================
// PART F: Console Error Monitoring
// ===========================================================================

test.describe('Find/Replace Console Errors', () => {
  const consoleErrors: string[] = [];

  test.beforeAll(async () => {
    window.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });
  });

  test('exercise find/replace to collect any errors', async () => {
    await openFind();
    const findInput = window.locator('.find-widget .find-part textarea.input').first();
    const matchInfo = window.locator('.find-widget .matchesCount');
    await window.keyboard.press('ControlOrMeta+a');
    await window.keyboard.type('greet', { delay: 30 });
    await expect(findInput).toHaveValue('greet', { timeout: 3_000 });
    await expect(matchInfo).toHaveText('1 of 1', { timeout: 5_000 });

    await window.keyboard.press('Enter');
    await expect(findInput).toBeFocused({ timeout: 3_000 });
    await expect(matchInfo).toHaveText('1 of 1', { timeout: 3_000 });

    await window.keyboard.press('Shift+Enter');
    await expect(findInput).toBeFocused({ timeout: 3_000 });
    await expect(matchInfo).toHaveText('1 of 1', { timeout: 3_000 });
    await closeFindWidget();

    // Open find+replace via toggle
    await openFindReplace();
    await closeFindWidget();

    // Residual observation window: checks for the absence of deferred async
    // console errors after find/replace teardown (no completion event exists).
    await window.waitForTimeout(500);
  });

  test('no find/replace-related crash errors in console', async () => {
    const crashErrors = consoleErrors.filter(
      (e) =>
        !e.includes('DevTools') &&
        !e.includes('source map') &&
        !e.includes('favicon') &&
        !e.includes('Autofill') &&
        !e.includes('ResizeObserver') &&
        !e.includes('net::ERR') &&
        !e.includes('Failed to fetch') &&
        (e.includes('Cannot read properties of undefined') ||
         e.includes('Cannot read properties of null') ||
         e.includes('is not a function') ||
         e.includes('Maximum update depth') ||
         e.includes('findWidget') ||
         e.includes('find-widget')),
    );
    expect(crashErrors).toEqual([]);
  });
});
