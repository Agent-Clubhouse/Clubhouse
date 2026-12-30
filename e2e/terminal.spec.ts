/** Terminal shell proof in the per-agent panel. */
import { test, expect, _electron as electron, Locator, Page } from '@playwright/test';
import * as path from 'path';
import { launchApp } from './launch';
import {
  addProject,
  assertActiveProject,
  ensurePanelAgent,
  openAgentPanelSurface,
  selectProject,
} from './smoke-helpers';

let electronApp: Awaited<ReturnType<typeof electron.launch>>;
let window: Page;
let commandSeq = 0;

const FIXTURE_A = path.resolve(__dirname, 'fixtures/project-a');

interface TerminalLayoutMetrics {
  containerWidth: number;
  containerHeight: number;
  hostWidth: number;
  hostHeight: number;
  screenWidth: number;
  screenHeight: number;
  rowCount: number;
  inViewport: boolean;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Dismiss any "No git repository" banner if shown and wait for it to disappear. */
async function dismissNotifications() {
  const gitBanner = window
    .locator('div')
    .filter({ hasText: 'No git repository detected.' })
    .filter({ has: window.getByRole('button', { name: 'x', exact: true }) })
    .last();

  while ((await gitBanner.count()) > 0 && (await gitBanner.isVisible())) {
    await gitBanner.getByRole('button', { name: 'x', exact: true }).first().click();
    await expect(gitBanner).toBeHidden({ timeout: 5_000 });
  }
}

/** Select a durable agent so the panel rail offers Terminal. */
async function waitForTerminalTabReady(timeout = 15_000) {
  await ensurePanelAgent(window);
  await expect(window.getByTestId('agent-panel-rail').getByRole('button', { name: 'Terminal', exact: true })).toBeVisible({ timeout });
}

async function navigateToTerminal() {
  await openAgentPanelSurface(window, 'Terminal');
}

/**
 * Wait until the terminal session is running, xterm is mounted, and the real
 * shell has rendered initial output into xterm's DOM rows.
 */
async function waitForTerminalReady() {
  const status = window.locator('[data-testid="terminal-status"]');
  const shellTerminal = window.locator('[data-testid="shell-terminal"]');
  const xterm = shellTerminal.locator('.xterm');
  const xtermRows = shellTerminal.locator('.xterm-rows');

  await expect(shellTerminal).toBeVisible({ timeout: 10_000 });
  await expect(xterm).toBeVisible({ timeout: 10_000 });
  await expect(xtermRows).toContainText(/\S/, { timeout: 15_000 });

  return { status, shellTerminal, xterm, xtermRows };
}

/**
 * Click the terminal and wait until xterm's keyboard-capture textarea holds
 * DOM focus and xterm reflects focused state.
 */
async function focusTerminal(shellTerminal: Locator) {
  const xterm = shellTerminal.locator('.xterm');
  const helperTextarea = shellTerminal.locator('textarea.xterm-helper-textarea');

  await expect(xterm).toBeVisible({ timeout: 10_000 });
  await expect(helperTextarea).toBeAttached({ timeout: 10_000 });
  await expect(async () => {
    await shellTerminal.click();
    await expect(helperTextarea).toBeFocused({ timeout: 1_000 });
    await expect(xterm).toHaveClass(/\bfocus\b/, { timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
}

/**
 * Build a command whose real stdout produces a unique marker that never
 * appears verbatim in the typed command itself, separating actual command
 * execution from PTY line-discipline echo on POSIX shells and Windows cmd.exe.
 */
function buildOutputCheckCommand(tag: string): {
  command: string;
  typedSuffix: string;
  expectedOutput: string;
} {
  const prefix = 'TERM_OUT_';
  const typedSuffix = `${tag}_${++commandSeq}_${Date.now().toString(36)}`;
  const expectedOutput = `${prefix}${typedSuffix}`;
  // Quotes keep the operands separated in DOM text even when xterm soft-wraps away their intervening space.
  const command = process.platform === 'win32'
    ? `echo ${prefix}^${typedSuffix}`
    : `printf '%s%s\\n' '${prefix}' '${typedSuffix}'`;
  return { command, typedSuffix, expectedOutput };
}

/**
 * Focus the terminal, type `spec.command`, wait for `spec.typedSuffix` to echo
 * in xterm rows while joined `spec.expectedOutput` is still absent, press Enter,
 * and verify actual stdout `spec.expectedOutput` renders in xterm rows.
 */
async function executeCommandAndVerifyOutput(
  shellTerminal: Locator,
  spec: { command: string; typedSuffix: string; expectedOutput: string },
): Promise<string> {
  const xtermRows = shellTerminal.locator('.xterm-rows');
  expect(spec.command).not.toContain(spec.expectedOutput);

  await focusTerminal(shellTerminal);
  await expect(xtermRows).not.toContainText(spec.expectedOutput, { timeout: 5_000 });

  await window.keyboard.type(spec.command, { delay: 30 });
  // Wait for the typed input echo to appear in xterm rows before verifying the
  // joined stdout marker is still absent prior to pressing Enter.
  await expect(xtermRows).toContainText(spec.typedSuffix, { timeout: 10_000 });
  await expect(xtermRows).not.toContainText(spec.expectedOutput);
  await window.keyboard.press('Enter');

  await expect(xtermRows).toContainText(spec.expectedOutput, { timeout: 10_000 });
  return spec.expectedOutput;
}

/** Focus the terminal, execute a real command, and verify its actual output. */
async function runTerminalCommand(shellTerminal: Locator, tag: string): Promise<string> {
  return executeCommandAndVerifyOutput(shellTerminal, buildOutputCheckCommand(tag));
}

/** Read current layout geometry for the terminal container and fitted xterm screen. */
async function readTerminalLayoutMetrics(shellTerminal: Locator): Promise<TerminalLayoutMetrics> {
  return shellTerminal.evaluate((el) => {
    const containerRect = el.getBoundingClientRect();
    const hostRect = el.firstElementChild?.getBoundingClientRect();
    const screenRect = el.querySelector('.xterm-screen')?.getBoundingClientRect();
    const rowCount = el.querySelectorAll('.xterm-rows > div').length;
    return {
      containerWidth: containerRect.width,
      containerHeight: containerRect.height,
      hostWidth: hostRect?.width ?? 0,
      hostHeight: hostRect?.height ?? 0,
      screenWidth: screenRect?.width ?? 0,
      screenHeight: screenRect?.height ?? 0,
      rowCount,
      inViewport:
        containerRect.width > 0 &&
        containerRect.height > 0 &&
        containerRect.right <= globalThis.innerWidth + 1 &&
        containerRect.bottom <= globalThis.innerHeight + 1,
    };
  });
}

/**
 * Assert xterm's rendered screen fits within its host container.
 * Observes rendered xterm DOM geometry only (does not directly prove PTY resize).
 * The 48px gap bound is a loose cross-platform scrollbar+cell envelope, not a
 * pixel-exact fit proof.
 */
function assertTerminalFitted(metrics: TerminalLayoutMetrics) {
  expect(metrics.inViewport).toBe(true);
  expect(metrics.hostWidth).toBeGreaterThan(0);
  expect(metrics.hostHeight).toBeGreaterThan(0);
  expect(metrics.screenWidth).toBeGreaterThan(0);
  expect(metrics.screenHeight).toBeGreaterThan(0);
  expect(metrics.rowCount).toBeGreaterThan(0);
  const widthGap = metrics.hostWidth - metrics.screenWidth;
  const heightGap = metrics.hostHeight - metrics.screenHeight;
  expect(widthGap).toBeGreaterThanOrEqual(-2);
  expect(widthGap).toBeLessThanOrEqual(48);
  expect(heightGap).toBeGreaterThanOrEqual(-2);
  expect(heightGap).toBeLessThanOrEqual(48);
}

/** Wait until xterm's rendered screen fits its host container. */
async function waitForTerminalFitted(shellTerminal: Locator): Promise<void> {
  await expect(async () => {
    assertTerminalFitted(await readTerminalLayoutMetrics(shellTerminal));
  }).toPass({ timeout: 10_000 });
}

// ---------------------------------------------------------------------------
// Setup / Teardown
// ---------------------------------------------------------------------------

test.beforeAll(async () => {
  ({ electronApp, window } = await launchApp());

  // Add a project so plugin tabs become available
  await addProject(electronApp, window, FIXTURE_A);

  // Ensure the project is active
  await assertActiveProject(window, 'project-a');

  // Wait for the panel rail to offer Terminal
  await waitForTerminalTabReady(15_000);

  // Dismiss any notification banners that might shift layout or block clicks
  await dismissNotifications();
});

test.afterAll(async () => {
  await electronApp?.close();
});

// ---------------------------------------------------------------------------
// Command Execution — Type a Command and Verify Output
// ---------------------------------------------------------------------------

test.describe('Terminal Command Execution', () => {
  test('typing a command produces output in terminal', async () => {
    await navigateToTerminal();
    const { shellTerminal } = await waitForTerminalReady();

    // Run a command whose stdout differs from its typed input and verify real output
    await runTerminalCommand(shellTerminal, 'CMD');
  });

  test('keeps rendered terminal glyphs monospace under a themed UI font', async () => {
    await navigateToTerminal();
    const { shellTerminal, xterm } = await waitForTerminalReady();
    const marker = await runTerminalCommand(shellTerminal, 'mmilli');

    const fonts = await xterm.evaluate((terminal, output) => {
      const row = Array.from(terminal.querySelectorAll('.xterm-rows > div'))
        .find((line) => line.textContent?.includes(output));
      const glyphs = Array.from(row?.querySelectorAll('span') ?? [])
        .filter((span) => /[mil]/.test(span.textContent ?? ''));
      const measure = terminal.querySelector('.xterm-char-measure-element');
      if (!glyphs.length || !terminal.parentElement) {
        throw new Error('Expected xterm glyph and host elements');
      }

      const textElements = measure ? [measure, ...glyphs] : glyphs;
      const readTerminalFonts = () => textElements.map((el) => getComputedStyle(el).fontFamily);
      const root = document.documentElement;
      const classes = root.getAttribute('class');
      const style = root.getAttribute('style');
      const original = readTerminalFonts();
      // Monaco mounts its font measurement container directly under body.
      const editorMeasure = document.createElement('div');
      editorMeasure.style.fontFamily = 'monospace';
      const editorGlyph = document.createElement('span');
      editorGlyph.textContent = 'mmilli';
      editorMeasure.append(editorGlyph);
      try {
        document.body.append(editorMeasure);
        root.classList.remove('theme-font-ui', 'theme-font-mono');
        root.classList.add('theme-mono');
        const legacy = {
          ui: getComputedStyle(document.body).fontFamily,
          terminal: readTerminalFonts(),
          editorMeasure: getComputedStyle(editorGlyph).fontFamily,
        };
        root.classList.remove('theme-mono');
        root.classList.add('theme-font-ui', 'theme-font-mono');
        root.style.setProperty('--theme-font-ui', 'serif');
        root.style.setProperty('--theme-font-mono', 'monospace');
        return {
          legacy,
          original,
          themed: readTerminalFonts(),
          ui: getComputedStyle(terminal.parentElement).fontFamily,
          editorMeasure: getComputedStyle(editorGlyph).fontFamily,
        };
      } finally {
        editorMeasure.remove();
        if (classes === null) root.removeAttribute('class');
        else root.setAttribute('class', classes);
        if (style === null) root.removeAttribute('style');
        else root.setAttribute('style', style);
      }
    }, marker);

    expect(fonts.legacy.ui).toMatch(/\bmonospace$/);
    expect(fonts.legacy.terminal).toEqual(fonts.original);
    expect(fonts.legacy.editorMeasure).toBe('monospace');
    expect(fonts.ui).toBe('serif');
    expect(fonts.editorMeasure).toBe('monospace');
    for (const family of fonts.original) expect(family).toMatch(/\bmonospace$/);
    expect(fonts.themed).toEqual(fonts.original);
  });
});

test.describe('Chrome agent Terminal panel', () => {
  test.beforeEach(async () => {
    await navigateToTerminal();
  });

  test('opens from the rail with no title tabs and keeps chat mounted', async () => {
    await expect(window.getByTestId('chrome-title-bar').locator('[data-testid^="explorer-tab-"]')).toHaveCount(0);
    await expect(window.getByTestId('project-tree')).toBeVisible();
    await expect(window.getByTestId('agent-panel-surface-terminal')).toBeVisible();
    const { shellTerminal } = await waitForTerminalReady();
    await runTerminalCommand(shellTerminal, 'PANEL_COMMAND');
  });

  test('closing and reopening the panel keeps its shell session and output', async () => {
    const { shellTerminal } = await waitForTerminalReady();
    const marker = await runTerminalCommand(shellTerminal, 'PANEL_RETAIN');
    const handle = await shellTerminal.elementHandle();
    if (!handle) throw new Error('Expected mounted panel shell');
    try {
      const terminal = window.getByTestId('agent-panel-rail').getByRole('button', { name: 'Terminal', exact: true });
      await terminal.click();
      await expect(window.getByTestId('agent-panel')).toBeHidden();
      await expect(window.getByTestId('agent-panel-rail')).toBeVisible();
      expect(await handle.evaluate(element => element.isConnected)).toBe(true);
      await window.keyboard.press('Meta+3');
      await expect(shellTerminal).toBeVisible();
      await expect(shellTerminal.locator('.xterm-rows')).toContainText(marker);
      await window.keyboard.press('Meta+\\');
      await expect(window.getByTestId('agent-panel')).toBeHidden();
      await window.keyboard.press('Meta+\\');
      await expect(shellTerminal).toBeVisible();
    } finally { await handle.dispose(); }
  });

  test('keeps separate shell sessions in inner tabs', async () => {
    const { shellTerminal } = await waitForTerminalReady();
    const marker = await runTerminalCommand(shellTerminal, 'PANEL_FIRST');
    const tabs = window.getByRole('tablist', { name: 'Terminal tabs' });
    const firstId = await tabs.getByRole('tab', { selected: true }).getAttribute('id');
    if (!firstId) throw new Error('Expected first terminal tab id');
    const firstTab = window.locator(`[id="${firstId}"]`);
    const first = window.getByTestId('shell-terminal').filter({ hasText: marker });
    await window.getByRole('button', { name: 'New terminal tab', exact: true }).click();
    await expect(tabs.getByRole('tab')).toHaveCount(2);
    const secondTab = tabs.getByRole('tab', { name: 'Terminal 2', exact: true });
    await expect(secondTab).toHaveAttribute('aria-selected', 'true');
    await expect(firstTab).toHaveAttribute('aria-selected', 'false');
    await expect(first).toBeHidden();
    const second = window.getByTestId('shell-terminal').filter({ visible: true });
    await expect(second).toHaveCount(1);
    await expect(second.locator('.xterm')).toBeVisible();
    await expect(second.locator('.xterm-rows')).toContainText(/\S/, { timeout: 15_000 });
    await expect(second.locator('.xterm-rows')).not.toContainText(marker);
    await waitForTerminalFitted(second);
    const secondMarker = await runTerminalCommand(second, 'PANEL_SECOND');
    const secondSession = window.getByTestId('shell-terminal').filter({ hasText: secondMarker });
    await expect(secondSession).toBeVisible();
    await firstTab.click();
    await expect(firstTab).toHaveAttribute('aria-selected', 'true');
    await expect(secondTab).toHaveAttribute('aria-selected', 'false');
    await expect(first).toBeVisible();
    await expect(secondSession).toBeHidden();
    await expect(first.locator('.xterm-rows')).toContainText(marker);
    await expect(first.locator('.xterm-rows')).not.toContainText(secondMarker);
    await window.getByRole('button', { name: 'Close Terminal 2', exact: true }).click();
    await expect(tabs.getByRole('tab')).toHaveCount(1);
  });

  test('fits the panel terminal after a real window resize', async () => {
    const { shellTerminal } = await waitForTerminalReady();
    await waitForTerminalFitted(shellTerminal);
    const original = await electronApp.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find(candidate => !candidate.webContents.getURL().startsWith('devtools://'));
      if (!win) throw new Error('Main window unavailable');
      const size = win.getSize(); win.setSize(1000, 750); return size;
    });
    try {
      await waitForTerminalFitted(shellTerminal);
      await runTerminalCommand(shellTerminal, 'PANEL_RESIZE');
    } finally {
      await electronApp.evaluate(({ BrowserWindow }, size) => {
        BrowserWindow.getAllWindows().find(candidate => !candidate.webContents.getURL().startsWith('devtools://'))?.setSize(size[0], size[1]);
      }, original);
    }
  });

  test('selecting the project root hides the rail and makes panel shortcuts no-ops', async () => {
    await selectProject(window, 'project-a');
    await expect(window.getByTestId('agent-panel-rail')).toHaveCount(0);
    for (const key of ['1', '2', '3', '4', '5', '\\']) await window.keyboard.press(`Meta+${key}`);
    await expect(window.getByTestId('agent-panel-rail')).toHaveCount(0);
    await expect(window.getByTestId('agent-panel')).toBeHidden();
  });
});
