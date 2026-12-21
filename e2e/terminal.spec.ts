/** Terminal shell proof in Classic's project tab and Chrome's per-agent panel. */
import { test, expect, _electron as electron, Locator, Page } from '@playwright/test';
import * as path from 'path';
import { launchApp } from './launch';
import {
  addProject,
  assertActiveProject,
  assertRunLayout,
  clickExplorerTab,
  ensurePanelAgent,
  openAgentPanelSurface,
  getTitleBarText,
  projectIdFor,
  selectProject,
} from './smoke-helpers';
import { isNewLayout } from './layout';

let electronApp: Awaited<ReturnType<typeof electron.launch>>;
let window: Page;
let commandSeq = 0;
let lastExitedMarker: string | undefined;

const FIXTURE_A = path.resolve(__dirname, 'fixtures/project-a');
const TERMINAL_TAB = 'explorer-tab-plugin:terminal';

interface ViewportSize {
  width: number;
  height: number;
}

interface TerminalLayoutMetrics {
  containerWidth: number;
  containerHeight: number;
  hostWidth: number;
  hostHeight: number;
  screenWidth: number;
  screenHeight: number;
  cellWidth: number;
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

/** Classic waits for its plugin tab; Chrome selects a durable agent for the rail. */
async function waitForTerminalTabReady(timeout = 15_000) {
  if (await isNewLayout(window)) {
    await ensurePanelAgent(window);
    await expect(window.getByTestId('agent-panel-rail').getByRole('button', { name: 'Terminal', exact: true })).toBeVisible({ timeout });
    return;
  }
  await expect(window.getByTestId(TERMINAL_TAB)).toBeVisible({ timeout });
}

async function navigateToTerminal() {
  if (await isNewLayout(window)) {
    await openAgentPanelSurface(window, 'Terminal');
    return;
  }
  await clickExplorerTab(electronApp, window, TERMINAL_TAB);
  await expect(window.getByTestId('title-bar')).toContainText('Terminal', { timeout: 10_000 });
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

  if (!(await isNewLayout(window))) await expect(status).toContainText('Running', { timeout: 15_000 });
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

/**
 * Set shell-local CLUBHOUSE_RESTART_PROBE to a unique suffix on its own command
 * line, then run a separate subsequent command that prints a marker derived
 * from that variable (proving the variable is actually live in the shell before
 * restart, with visible typed echo before checking joined stdout absent).
 */
async function setRestartProbeAndEmitMarker(shellTerminal: Locator, tag: string): Promise<string> {
  const prefix = 'TERM_OUT_';
  const probeValue = `${tag}_${++commandSeq}_${Date.now().toString(36)}`;
  const expectedOutput = `${prefix}${probeValue}`;
  const xtermRows = shellTerminal.locator('.xterm-rows');

  const assignCommand = process.platform === 'win32'
    ? `set "CLUBHOUSE_RESTART_PROBE=${probeValue}"`
    : `CLUBHOUSE_RESTART_PROBE=${probeValue}`;
  const readCommand = process.platform === 'win32'
    ? `echo ${prefix}%CLUBHOUSE_RESTART_PROBE%`
    : `printf '%s%s\\n' ${prefix} "$CLUBHOUSE_RESTART_PROBE"`;
  const readEchoToken = process.platform === 'win32'
    ? '%CLUBHOUSE_RESTART_PROBE%'
    : '$CLUBHOUSE_RESTART_PROBE';

  expect(assignCommand).not.toContain(expectedOutput);
  expect(readCommand).not.toContain(expectedOutput);

  await focusTerminal(shellTerminal);
  await expect(xtermRows).not.toContainText(expectedOutput, { timeout: 5_000 });

  // Line 1: assign CLUBHOUSE_RESTART_PROBE on its own command line.
  await window.keyboard.type(assignCommand, { delay: 30 });
  await expect(xtermRows).toContainText(probeValue, { timeout: 10_000 });
  await expect(xtermRows).not.toContainText(expectedOutput);
  await window.keyboard.press('Enter');

  // Line 2: separate command deriving stdout from CLUBHOUSE_RESTART_PROBE.
  return executeCommandAndVerifyOutput(shellTerminal, {
    command: readCommand,
    typedSuffix: readEchoToken,
    expectedOutput,
  });
}

/**
 * Verify the restarted shell is a distinct OS shell process (where the prior
 * shell-local CLUBHOUSE_RESTART_PROBE variable is unset) while preserving the
 * typed-echo -> negative-joined-output -> real-stdout check.
 */
async function verifyFreshShellProcessAfterRestart(
  shellTerminal: Locator,
  tag: string,
): Promise<string> {
  const prefix = 'TERM_OUT_';
  const typedSuffix = `${tag}_${++commandSeq}_${Date.now().toString(36)}`;
  const expectedOutput = `${prefix}${typedSuffix}`;
  const command = process.platform === 'win32'
    ? `if defined CLUBHOUSE_RESTART_PROBE (echo ${prefix}STALE) else (echo ${prefix}^${typedSuffix})`
    : `printf '%s%s\\n' ${prefix} "\${CLUBHOUSE_RESTART_PROBE:+STALE}\${CLUBHOUSE_RESTART_PROBE:-${typedSuffix}}"`;
  return executeCommandAndVerifyOutput(shellTerminal, { command, typedSuffix, expectedOutput });
}

/** Resolve the project terminal's main-process PTY session id. */
async function getProjectTerminalSessionId(): Promise<string> {
  const projectId = await projectIdFor(window, FIXTURE_A);
  return `plugin:terminal:terminal:${projectId}:project`;
}

/** Read the main-process PTY output buffer for a terminal session. */
async function getPtyBuffer(sessionId: string): Promise<string> {
  return window.evaluate(async (id) => {
    const api = (
      globalThis as unknown as {
        clubhouse: { pty: { getBuffer(sid: string): Promise<string> } };
      }
    ).clubhouse;
    return api.pty.getBuffer(id);
  }, sessionId);
}

/** Read the current renderer viewport dimensions without falling back to a guessed size. */
async function getViewportSize(): Promise<ViewportSize> {
  return (
    window.viewportSize() ??
    (await window.evaluate(() => ({
      width: globalThis.innerWidth,
      height: globalThis.innerHeight,
    })))
  );
}

/** Read current layout geometry for the terminal container and fitted xterm screen. */
async function readTerminalLayoutMetrics(shellTerminal: Locator): Promise<TerminalLayoutMetrics> {
  return shellTerminal.evaluate((el) => {
    const containerRect = el.getBoundingClientRect();
    const hostRect = el.firstElementChild?.getBoundingClientRect();
    const screenRect = el.querySelector('.xterm-screen')?.getBoundingClientRect();
    const rowsEl = el.querySelector('.xterm-rows');
    let cellWidth = 0;
    if (rowsEl instanceof HTMLElement) {
      const rowsStyle = globalThis.getComputedStyle(rowsEl);
      const probe = el.ownerDocument.createElement('span');
      probe.textContent = 'W'.repeat(32);
      probe.setAttribute('aria-hidden', 'true');
      probe.style.position = 'fixed';
      probe.style.top = '-9999px';
      probe.style.left = '-9999px';
      probe.style.visibility = 'hidden';
      probe.style.pointerEvents = 'none';
      probe.style.whiteSpace = 'pre';
      probe.style.fontFamily = rowsStyle.fontFamily;
      probe.style.fontSize = rowsStyle.fontSize;
      probe.style.fontWeight = 'normal';
      probe.style.fontStyle = 'normal';
      probe.style.letterSpacing = rowsStyle.letterSpacing;
      probe.style.fontKerning = 'none';
      el.ownerDocument.body.appendChild(probe);
      try {
        cellWidth = probe.getBoundingClientRect().width / 32;
      } finally {
        probe.remove();
      }
    }
    const rowCount = el.querySelectorAll('.xterm-rows > div').length;
    return {
      containerWidth: containerRect.width,
      containerHeight: containerRect.height,
      hostWidth: hostRect?.width ?? 0,
      hostHeight: hostRect?.height ?? 0,
      screenWidth: screenRect?.width ?? 0,
      screenHeight: screenRect?.height ?? 0,
      cellWidth,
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

/**
 * Wait until xterm's rendered screen fits its host container, optionally also
 * waiting until restored dimensions match `restoredFrom` (exact row count and
 * rendered screen height within 1px; screen width within 1px by default, or
 * within 1px of zero or 1px of exactly one measured normal character cell when
 * `allowSingleColumnWidthQuantization` is set for Tests 4.2 and 4.3's CDP
 * viewport restores while host width/height restore within 1px).
 */
async function waitForTerminalFitted(
  shellTerminal: Locator,
  restoredFrom?: TerminalLayoutMetrics,
  allowSingleColumnWidthQuantization = false,
): Promise<TerminalLayoutMetrics> {
  let latest!: TerminalLayoutMetrics;
  await expect(async () => {
    latest = await readTerminalLayoutMetrics(shellTerminal);
    assertTerminalFitted(latest);
    if (restoredFrom) {
      expect(latest.rowCount).toBe(restoredFrom.rowCount);
      expect(Math.abs(latest.screenHeight - restoredFrom.screenHeight)).toBeLessThanOrEqual(1);
      if (allowSingleColumnWidthQuantization) {
        expect(Math.abs(latest.hostWidth - restoredFrom.hostWidth)).toBeLessThanOrEqual(1);
        expect(Math.abs(latest.hostHeight - restoredFrom.hostHeight)).toBeLessThanOrEqual(1);
        expect(latest.cellWidth).toBeGreaterThan(0);
        const widthDelta = Math.abs(latest.screenWidth - restoredFrom.screenWidth);
        const distanceToExpectedDelta = Math.min(
          widthDelta,
          Math.abs(widthDelta - latest.cellWidth),
        );
        expect(distanceToExpectedDelta).toBeLessThanOrEqual(1);
      } else {
        expect(Math.abs(latest.screenWidth - restoredFrom.screenWidth)).toBeLessThanOrEqual(1);
      }
    }
  }).toPass({ timeout: 10_000 });
  return latest;
}

/**
 * Wait for the renderer viewport to match `target` and for xterm's rendered
 * screen to fit its host container. Pass `resize: true` to apply the viewport
 * resize first, and `restoredFrom` to verify exact row-count restoration and
 * rendered screen dimensions.
 */
async function waitForViewportAndTerminalFitted(
  shellTerminal: Locator,
  target: ViewportSize,
  options: {
    resize?: boolean;
    restoredFrom?: TerminalLayoutMetrics;
    allowSingleColumnWidthQuantization?: boolean;
  } = {},
): Promise<TerminalLayoutMetrics> {
  if (options.resize) {
    await window.setViewportSize(target);
  }
  await expect
    .poll(
      () => window.evaluate(() => ({ width: globalThis.innerWidth, height: globalThis.innerHeight })),
      { timeout: 5_000 },
    )
    .toEqual(target);
  return waitForTerminalFitted(
    shellTerminal,
    options.restoredFrom,
    options.allowSingleColumnWidthQuantization ?? false,
  );
}

/**
 * Click Restart and observe a distinct new PTY session without assuming
 * React commits the transient 'starting' unmount on fast Linux spawns:
 * 1. Verify pre-restart PTY buffer state (live session holds `previousMarker`;
 *    already-exited session has an empty buffer after cleanupSession).
 * 2. Click Restart and wait for the main-process PTY buffer to carry fresh
 *    non-whitespace output from the newly spawned shell without `previousMarker`.
 * 3. Verify status is Running (not Exited), xterm is visible and fitted, and
 *    xterm rows contain non-whitespace output.
 */
async function restartTerminalAndWaitForNewSession(options: {
  previousMarker?: string;
  fromExited?: boolean;
} = {}) {
  const { previousMarker, fromExited = false } = options;
  const status = window.locator('[data-testid="terminal-status"]');
  const restartBtn = window.locator('[data-testid="terminal-restart-btn"]');
  const sessionId = await getProjectTerminalSessionId();

  await expect(restartBtn).toBeVisible({ timeout: 5_000 });
  if (fromExited) {
    await expect(status).toContainText('Exited', { timeout: 5_000 });
    await expect
      .poll(() => getPtyBuffer(sessionId), { timeout: 5_000 })
      .toBe('');
  } else if (previousMarker) {
    await expect
      .poll(() => getPtyBuffer(sessionId), { timeout: 5_000 })
      .toContain(previousMarker);
  }

  await restartBtn.click();

  await expect
    .poll(
      async () => {
        const buf = await getPtyBuffer(sessionId);
        return {
          hasFreshOutput: /\S/.test(buf),
          hasPreviousMarker: previousMarker ? buf.includes(previousMarker) : false,
        };
      },
      { timeout: 15_000 },
    )
    .toEqual({ hasFreshOutput: true, hasPreviousMarker: false });

  const ready = await waitForTerminalReady();
  await expect(status).not.toContainText('Exited', { timeout: 5_000 });
  await waitForTerminalFitted(ready.shellTerminal);
  return ready;
}

/** Record live shell output, send `exit`, and verify the Running -> Exited transition. */
async function exitRunningShell(): Promise<string> {
  const { status, shellTerminal, xterm } = await waitForTerminalReady();
  const marker = await runTerminalCommand(shellTerminal, 'PRE_EXIT');

  await window.keyboard.type('exit', { delay: 30 });
  await window.keyboard.press('Enter');

  await expect(status).toContainText('Exited', { timeout: 15_000 });
  await expect(status).not.toContainText('Running', { timeout: 5_000 });
  await expect(shellTerminal).toBeVisible({ timeout: 5_000 });
  await expect(xterm).toBeVisible({ timeout: 5_000 });
  return marker;
}

// ---------------------------------------------------------------------------
// Setup / Teardown
// ---------------------------------------------------------------------------

test.beforeAll(async () => {
  ({ electronApp, window } = await launchApp());
  await assertRunLayout(window);

  // Add a project so plugin tabs become available
  await addProject(electronApp, window, FIXTURE_A);

  // Ensure the project is active
  await assertActiveProject(window, 'project-a');

  // Wait for built-in plugins to register the Terminal tab across both layouts
  await waitForTerminalTabReady(15_000);

  // Dismiss any notification banners that might shift layout or block clicks
  await dismissNotifications();
});

test.afterAll(async () => {
  await electronApp?.close();
});

// ---------------------------------------------------------------------------
// 1. Open Terminal Plugin Tab
// ---------------------------------------------------------------------------

test.describe('Terminal Plugin Tab', () => {
  test.beforeEach(async () => {
    test.skip(await isNewLayout(window), 'Classic project-terminal controls; Chrome panel journeys are covered below.');
  });
  test('terminal tab is visible in explorer rail', async () => {
    await waitForTerminalTabReady(10_000);
  });

  test('clicking terminal tab switches view to Terminal', async () => {
    await navigateToTerminal();
    const title = await getTitleBarText(window);
    expect(title).toContain('Terminal');
    const terminalTab = window.getByTestId(TERMINAL_TAB);
    // Classic marks the active tab with data-active="true"; on the new
    // layout the active tab always stays in the title bar's row, never in More.
    await expect(terminalTab).toHaveAttribute('data-active', 'true', { timeout: 5_000 });
  });
});

// ---------------------------------------------------------------------------
// 2. Terminal Widget Renders
// ---------------------------------------------------------------------------

test.describe('Terminal Widget Rendering', () => {
  test.beforeEach(async () => {
    test.skip(await isNewLayout(window), 'Classic project-terminal controls; Chrome panel journeys are covered below.');
  });
  test('terminal main panel and sidebar render after tab click', async () => {
    await navigateToTerminal();

    const mainPanel = window.locator('[data-testid="terminal-main-panel"]');
    await expect(mainPanel).toBeVisible({ timeout: 15_000 });

    const sidebar = window.locator('[data-testid="terminal-sidebar-panel"]');
    await expect(sidebar).toBeVisible({ timeout: 5_000 });
  });

  test('terminal sidebar shows Targets header and Project target', async () => {
    test.skip(await isNewLayout(window), 'Classic has a project targets list; Chrome has per-agent panel sessions.');
    await navigateToTerminal();

    const sidebar = window.locator('[data-testid="terminal-sidebar-panel"]');
    await expect(sidebar).toBeVisible({ timeout: 10_000 });
    await expect(sidebar.locator('text=Targets')).toBeVisible({ timeout: 5_000 });
    await expect(sidebar.locator('text=Project')).toBeVisible({ timeout: 5_000 });
  });

  test('terminal spawns and shows Running status', async () => {
    await navigateToTerminal();

    const status = window.locator('[data-testid="terminal-status"]');
    await expect(status).toContainText('Running', { timeout: 15_000 });
  });

  test('shell terminal xterm widget is rendered', async () => {
    await navigateToTerminal();

    // Wait for the terminal to be in Running state first
    const status = window.locator('[data-testid="terminal-status"]');
    await expect(status).toContainText('Running', { timeout: 15_000 });

    // xterm.js creates elements with class "xterm" inside the shell-terminal container
    const shellTerminal = window.locator('[data-testid="shell-terminal"]');
    await expect(shellTerminal).toBeVisible({ timeout: 10_000 });

    // Verify xterm.js has initialized inside the container
    const xtermElement = shellTerminal.locator('.xterm');
    await expect(xtermElement).toBeVisible({ timeout: 10_000 });
  });
});

// ---------------------------------------------------------------------------
// 3. Command Execution — Type a Command and Verify Output
// ---------------------------------------------------------------------------

test.describe('Terminal Command Execution', () => {
  test('typing a command produces output in terminal', async () => {
    await navigateToTerminal();
    const { shellTerminal } = await waitForTerminalReady();

    // Run a command whose stdout differs from its typed input and verify real output
    await runTerminalCommand(shellTerminal, 'CMD');
  });
});

// ---------------------------------------------------------------------------
// 4. Terminal Resize — Verify No Crash
// ---------------------------------------------------------------------------

test.describe('Terminal Resize', () => {
  test.beforeEach(async () => {
    test.skip(await isNewLayout(window), 'Classic project-terminal controls; Chrome panel journeys are covered below.');
  });
  test('terminal survives Electron BrowserWindow resize and restore', async () => {
    await navigateToTerminal();
    const { status, shellTerminal, xterm: xtermElement } = await waitForTerminalReady();
    const initialMetrics = await waitForTerminalFitted(shellTerminal);

    const getMainWindowSize = () => electronApp.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find(
        (w) => !w.webContents.getURL().startsWith('devtools://'),
      );
      if (!win) throw new Error('Main BrowserWindow not found');
      const [width, height] = win.getSize();
      return { width, height };
    });

    const setMainWindowSize = (size: { width: number; height: number }) =>
      electronApp.evaluate(({ BrowserWindow }, nextSize) => {
        const win = BrowserWindow.getAllWindows().find(
          (w) => !w.webContents.getURL().startsWith('devtools://'),
        );
        if (win) {
          win.setSize(nextSize.width, nextSize.height);
        }
      }, size);

    const origSize = await getMainWindowSize();
    const origInnerWidth = await window.evaluate(() => globalThis.innerWidth);
    const targetSize = {
      width: Math.max(900, origSize.width - 200),
      height: Math.max(600, origSize.height - 100),
    };

    try {
      await setMainWindowSize(targetSize);
      if (targetSize.width < origSize.width) {
        await expect.poll(() => window.evaluate(() => globalThis.innerWidth), { timeout: 5_000 })
          .toBeLessThan(origInnerWidth);
      }

      await waitForTerminalFitted(shellTerminal);
      await expect(xtermElement).toBeVisible({ timeout: 5_000 });
      await expect(status).toContainText('Running', { timeout: 5_000 });
      await expect(status).not.toContainText('Exited', { timeout: 5_000 });
    } finally {
      await setMainWindowSize(origSize);
    }

    if (targetSize.width < origSize.width) {
      await expect.poll(() => window.evaluate(() => globalThis.innerWidth), { timeout: 5_000 })
        .toBeGreaterThanOrEqual(origInnerWidth - 4);
    }
    await waitForTerminalFitted(shellTerminal, initialMetrics);
    await expect(xtermElement).toBeVisible({ timeout: 5_000 });
    await expect(status).toContainText('Running', { timeout: 5_000 });
    await expect(status).not.toContainText('Exited', { timeout: 5_000 });
  });

  test('resizing the window does not crash the terminal', async () => {
    await navigateToTerminal();
    const { status, shellTerminal, xterm } = await waitForTerminalReady();

    const origViewport = await getViewportSize();
    const initialMetrics = await waitForTerminalFitted(shellTerminal);

    try {
      // Resize smaller and wait for viewport and rendered xterm fit to settle
      const smallMetrics = await waitForViewportAndTerminalFitted(
        shellTerminal,
        { width: 800, height: 400 },
        { resize: true },
      );
      if (origViewport.width > 800) {
        expect(smallMetrics.containerWidth).toBeLessThan(initialMetrics.containerWidth);
        expect(smallMetrics.screenWidth).toBeLessThan(initialMetrics.screenWidth);
      }
      if (origViewport.height > 400) {
        expect(smallMetrics.containerHeight).toBeLessThan(initialMetrics.containerHeight);
        expect(smallMetrics.screenHeight).toBeLessThan(initialMetrics.screenHeight);
        expect(smallMetrics.rowCount).toBeLessThan(initialMetrics.rowCount);
      }

      // Verify terminal is still visible and Running after shrink
      await expect(shellTerminal).toBeVisible();
      await expect(xterm).toBeVisible();
      await expect(status).toContainText('Running', { timeout: 5_000 });
      await expect(status).not.toContainText('Exited', { timeout: 5_000 });

      // Resize larger and verify rendered xterm expands to match the larger container
      const largeMetrics = await waitForViewportAndTerminalFitted(
        shellTerminal,
        { width: 1400, height: 900 },
        { resize: true },
      );
      expect(largeMetrics.containerWidth).toBeGreaterThan(smallMetrics.containerWidth);
      expect(largeMetrics.containerHeight).toBeGreaterThan(smallMetrics.containerHeight);
      expect(largeMetrics.screenWidth).toBeGreaterThan(smallMetrics.screenWidth);
      expect(largeMetrics.screenHeight).toBeGreaterThan(smallMetrics.screenHeight);
      expect(largeMetrics.rowCount).toBeGreaterThan(smallMetrics.rowCount);

      await expect(shellTerminal).toBeVisible();
      await expect(xterm).toBeVisible();
      await expect(status).toContainText('Running', { timeout: 5_000 });
      await expect(status).not.toContainText('Exited', { timeout: 5_000 });
    } finally {
      await window.setViewportSize(origViewport);
    }

    await waitForViewportAndTerminalFitted(shellTerminal, origViewport, {
      restoredFrom: initialMetrics,
      allowSingleColumnWidthQuantization: true,
    });
    await expect(shellTerminal).toBeVisible();
    await expect(xterm).toBeVisible();
    await expect(status).toContainText('Running', { timeout: 5_000 });
    await expect(status).not.toContainText('Exited', { timeout: 5_000 });
  });

  test('command execution works after resize', async () => {
    await navigateToTerminal();
    const { status, shellTerminal } = await waitForTerminalReady();

    const origViewport = await getViewportSize();
    const initialMetrics = await waitForTerminalFitted(shellTerminal);

    try {
      // Resize window and wait for viewport and rendered xterm fit to settle
      await waitForViewportAndTerminalFitted(
        shellTerminal,
        { width: 900, height: 500 },
        { resize: true },
      );

      // Focus and run a real command after resize
      await runTerminalCommand(shellTerminal, 'RESIZE_CHECK');
    } finally {
      await window.setViewportSize(origViewport);
    }

    await waitForViewportAndTerminalFitted(shellTerminal, origViewport, {
      restoredFrom: initialMetrics,
      allowSingleColumnWidthQuantization: true,
    });
    await expect(status).toContainText('Running', { timeout: 5_000 });
    await expect(status).not.toContainText('Exited', { timeout: 5_000 });
  });
});

// ---------------------------------------------------------------------------
// 5. Terminal Restart and Cleanup
// ---------------------------------------------------------------------------

test.describe('Terminal Restart and Cleanup', () => {
  test.beforeEach(async () => {
    test.skip(await isNewLayout(window), 'Classic project-terminal controls; Chrome panel journeys are covered below.');
  });
  test('restart button restarts the terminal session', async () => {
    await navigateToTerminal();
    const { shellTerminal } = await waitForTerminalReady();

    // Seed shell-local state and observable output in the active session so
    // restart proves both PTY buffer replacement and a fresh OS shell process.
    const beforeRestartMarker = await setRestartProbeAndEmitMarker(shellTerminal, 'PRE_RESTART');

    // Click restart and wait for the main-process PTY buffer to replace the
    // old session and emit fresh shell output.
    const { shellTerminal: restartedTerminal } = await restartTerminalAndWaitForNewSession({
      previousMarker: beforeRestartMarker,
    });

    // Verify the restarted terminal executes commands in a fresh shell process
    // (CLUBHOUSE_RESTART_PROBE unset) and produces real output.
    await verifyFreshShellProcessAfterRestart(restartedTerminal, 'RESTART_CHECK');
  });

  test('switching away from terminal tab and back restores session', async () => {
    await navigateToTerminal();
    const { status, shellTerminal } = await waitForTerminalReady();

    // Produce a unique real-stdout marker in the active terminal session
    const persistMarker = await runTerminalCommand(shellTerminal, 'PERSIST_CHECK');
    const previousShellHandle = await shellTerminal.elementHandle({ timeout: 5_000 });
    if (!previousShellHandle) {
      throw new Error('Expected mounted shell-terminal element before switching tabs');
    }

    // Both New (ChromeBody -> ProjectHome / MainContentView agents branch) and
    // Classic (ProjectPanelLayout -> MainContentView agents branch) unmount
    // PluginContentView when switching from Terminal to Agents.
    try {
      await clickExplorerTab(electronApp, window, 'explorer-tab-agents');
      await expect(window.locator('[data-testid="title-bar"]')).toContainText(
        'Agents',
        { timeout: 5_000 },
      );
      await expect(window.locator('[data-testid="terminal-main-panel"]')).toBeHidden({
        timeout: 5_000,
      });
      await expect
        .poll(() => previousShellHandle.evaluate((el) => el.isConnected), { timeout: 5_000 })
        .toBe(false);
    } finally {
      await previousShellHandle.dispose();
    }

    // Switch back to terminal tab
    await navigateToTerminal();

    // The terminal should still be running, refit its newly mounted xterm, and
    // replay the prior session's output
    await expect(status).toContainText('Running', { timeout: 10_000 });
    await expect(status).not.toContainText('Exited', { timeout: 5_000 });

    const shellTerminalAfter = window.locator('[data-testid="shell-terminal"]');
    await expect(shellTerminalAfter).toBeVisible({ timeout: 10_000 });
    await expect(shellTerminalAfter.locator('.xterm')).toBeVisible({ timeout: 10_000 });
    await waitForTerminalFitted(shellTerminalAfter);
    await expect(shellTerminalAfter.locator('.xterm-rows')).toContainText(persistMarker, {
      timeout: 10_000,
    });
  });

  test('terminal main panel is hidden when switching to agents tab', async () => {
    await navigateToTerminal();

    // Verify terminal is visible
    const mainPanel = window.locator('[data-testid="terminal-main-panel"]');
    await expect(mainPanel).toBeVisible({ timeout: 10_000 });
    const previousPanelHandle = await mainPanel.elementHandle({ timeout: 5_000 });
    if (!previousPanelHandle) {
      throw new Error('Expected mounted terminal-main-panel element before switching tabs');
    }

    // Switch to agents tab and confirm unmount on both New and Classic layouts
    try {
      await clickExplorerTab(electronApp, window, 'explorer-tab-agents');
      await expect(window.locator('[data-testid="title-bar"]')).toContainText(
        'Agents',
        { timeout: 5_000 },
      );

      // Terminal main panel should no longer be visible and should disconnect
      await expect(mainPanel).toBeHidden({ timeout: 5_000 });
      await expect
        .poll(() => previousPanelHandle.evaluate((el) => el.isConnected), { timeout: 5_000 })
        .toBe(false);
    } finally {
      await previousPanelHandle.dispose();
    }

    await expect(window.getByTestId(TERMINAL_TAB)).toHaveAttribute('data-active', 'false', { timeout: 5_000 });
  });
});

// ---------------------------------------------------------------------------
// 6. Terminal Exit Handling (Alternate Screen Buffer Reset)
// ---------------------------------------------------------------------------

test.describe('Terminal Exit Handling', () => {
  test.beforeEach(async () => {
    test.skip(await isNewLayout(window), 'Classic project-terminal controls; Chrome panel journeys are covered below.');
  });
  test('terminal shows exited status when shell process exits', async () => {
    await navigateToTerminal();
    lastExitedMarker = await exitRunningShell();
  });

  test('restart after exit re-spawns the terminal', async () => {
    // The previous test should have left the terminal in exited state
    const status = window.locator('[data-testid="terminal-status"]');
    const alreadyExited =
      (await status.isVisible()) && ((await status.textContent()) ?? '').includes('Exited');

    if (!alreadyExited) {
      await navigateToTerminal();
      lastExitedMarker = await exitRunningShell();
    }

    // Click restart and verify the exited session is replaced by a fresh running shell
    const { shellTerminal } = await restartTerminalAndWaitForNewSession({
      previousMarker: lastExitedMarker,
      fromExited: true,
    });
    lastExitedMarker = undefined;

    // Verify terminal executes commands and produces real output after restart
    await runTerminalCommand(shellTerminal, 'EXIT_RESTART');
  });
});


test.describe('Chrome agent Terminal panel', () => {
  test.beforeEach(async () => {
    test.skip(!(await isNewLayout(window)), 'Chrome rail and per-agent terminal tabs.');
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
