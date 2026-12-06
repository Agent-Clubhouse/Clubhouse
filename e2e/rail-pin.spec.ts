import { test, expect, _electron as electron, Page } from '@playwright/test';
import * as path from 'path';
import { launchApp } from './launch';

let electronApp: Awaited<ReturnType<typeof electron.launch>>;
let window: Page;

const FIXTURE_A = path.resolve(__dirname, 'fixtures/project-a');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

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

async function addProject(dirPath: string) {
  await stubDialogForPath(dirPath);
  const addBtn = window.locator('[data-testid="nav-add-project"]');
  await addBtn.click();
  const name = path.basename(dirPath);
  await expect(window.locator(`text=${name}`).first()).toBeVisible({
    timeout: 10_000,
  });
}

/** Hover rail until it expands (600ms delay + animation) */
async function hoverRailUntilExpanded() {
  const railOuter = window.locator('[data-testid="rail-container"]');
  await railOuter.hover();
  const innerRail = railOuter.locator('> div').first();
  await expect(async () => {
    const w = await innerRail.evaluate((el) => el.getBoundingClientRect().width);
    expect(w).toBeGreaterThanOrEqual(140);
  }).toPass({ timeout: 5_000 });
}

/** Move mouse away from rail to trigger collapse */
async function moveMouseAway() {
  await window.locator('[data-testid="title-bar"]').hover();
}

/** Get current inner rail width */
async function getInnerRailWidth(): Promise<number> {
  const railOuter = window.locator('[data-testid="rail-container"]');
  const innerRail = railOuter.locator('> div').first();
  return innerRail.evaluate((el) => el.getBoundingClientRect().width);
}

/** Check if the rail is currently pinned by reading the SVG fill attribute */
async function isRailPinned(): Promise<boolean> {
  const pinBtn = window.locator('[data-testid="rail-pin-button"]');
  const svg = pinBtn.locator('svg');
  const fill = await svg.getAttribute('fill');
  return fill === 'currentColor';
}

/** Locate the rail's own resize divider (adjacent to rail-container, distinct from panel dividers). */
function railResizeDivider() {
  return window.locator('[data-testid="rail-container"] + [data-testid="resize-divider"]');
}

/** Wait for the rail pin button icon and adjacent rail resize divider to reflect pinned state. */
async function waitForRailPinState(pinned: boolean) {
  const pinSvg = window.locator('[data-testid="rail-pin-button"] svg');
  await expect(pinSvg).toHaveAttribute('fill', pinned ? 'currentColor' : 'none', {
    timeout: 5_000,
  });
  if (pinned) {
    await expect(railResizeDivider()).toBeVisible({ timeout: 5_000 });
  } else {
    await expect(railResizeDivider()).toHaveCount(0, { timeout: 5_000 });
  }
}

/** Wait for the rail width transition and CSS grid column to settle at target geometry. */
async function waitForRailGeometrySettled(mode: 'collapsed' | 'pinned') {
  const railOuter = window.locator('[data-testid="rail-container"]');
  await expect(async () => {
    const state = await railOuter.evaluate((outer) => {
      const inner = outer.firstElementChild as HTMLElement | null;
      if (!inner) return null;
      const view = inner.ownerDocument.defaultView!;
      const targetWidth = Number.parseFloat(inner.style.width);
      return {
        targetWidth,
        innerWidth: inner.getBoundingClientRect().width,
        outerWidth: outer.getBoundingClientRect().width,
        position: view.getComputedStyle(inner).position,
        animating: inner.getAnimations().some((anim) => anim.playState === 'running' || anim.pending),
      };
    });
    expect(state).not.toBeNull();
    expect(Number.isFinite(state!.targetWidth)).toBe(true);
    expect(state!.animating).toBe(false);
    expect(Math.abs(state!.innerWidth - state!.targetWidth)).toBeLessThanOrEqual(1);
    expect(Math.abs(state!.outerWidth - state!.targetWidth)).toBeLessThanOrEqual(1);
    if (mode === 'collapsed') {
      expect(state!.targetWidth).toBeLessThan(100);
      expect(state!.position).not.toBe('absolute');
    } else {
      expect(state!.targetWidth).toBeGreaterThanOrEqual(140);
    }
  }).toPass({ timeout: 5_000 });
}

/** Read persisted panel sizes from localStorage. */
async function getPersistedPanelSizes(): Promise<{ railPinned?: boolean } | null> {
  return window.evaluate(() => {
    const raw = localStorage.getItem('clubhouse_panel_sizes');
    return raw ? (JSON.parse(raw) as { railPinned?: boolean }) : null;
  });
}

/** Ensure rail is unpinned — click pin button if currently pinned */
async function ensureUnpinned() {
  if (await isRailPinned()) {
    const pinBtn = window.locator('[data-testid="rail-pin-button"]');
    await pinBtn.click();
    await waitForRailPinState(false);
  }
  // Move mouse away to let any hover state collapse
  await moveMouseAway();
  await waitForRailGeometrySettled('collapsed');
}

// ---------------------------------------------------------------------------
// Setup / Teardown
// ---------------------------------------------------------------------------

test.beforeAll(async () => {
  ({ electronApp, window } = await launchApp({ experimental: { newChrome: false } }));
  await window.waitForLoadState('load');
  await expect(window.locator('[data-testid="nav-add-project"]')).toBeVisible({
    timeout: 30_000,
  });
  // Add a project so the rail has content
  await addProject(FIXTURE_A);
});

test.afterAll(async () => {
  await electronApp?.close();
});

// ---------------------------------------------------------------------------
// Rail Pin Tests
// ---------------------------------------------------------------------------

test.describe('Rail Pin Feature', () => {
  // Clean up pin state after each test to avoid bleed into other tests/files
  test.afterEach(async () => {
    await ensureUnpinned();
  });

  test('pin button is visible when rail is hover-expanded', async () => {
    await hoverRailUntilExpanded();

    const pinBtn = window.locator('[data-testid="rail-pin-button"]');
    await expect(pinBtn).toBeVisible();

    // Verify it has opacity-100 (visible)
    const opacity = await pinBtn.evaluate((el) => {
      return window.getComputedStyle(el).opacity;
    });
    expect(Number(opacity)).toBeGreaterThan(0);
  });

  test('clicking pin keeps rail expanded after mouse leaves', async () => {
    // Hover to expand
    await hoverRailUntilExpanded();

    // Click the pin button
    const pinBtn = window.locator('[data-testid="rail-pin-button"]');
    await pinBtn.click();

    // Move mouse away
    await moveMouseAway();
    await window.waitForTimeout(500);

    // Rail should still be expanded (>= 140px, the minimum pinned width)
    const width = await getInnerRailWidth();
    expect(width).toBeGreaterThanOrEqual(140);
  });

  test('pinned rail shows project labels', async () => {
    // Hover and pin
    await hoverRailUntilExpanded();
    const pinBtn = window.locator('[data-testid="rail-pin-button"]');
    await pinBtn.click();

    // Move away — labels should still be visible
    await moveMouseAway();
    await window.waitForTimeout(300);

    const label = window.locator('text=project-a').first();
    const bbox = await label.boundingBox();
    expect(bbox).not.toBeNull();
    expect(bbox!.width).toBeGreaterThan(10);
  });

  test('resize divider appears when rail is pinned', async () => {
    // Hover and pin
    await hoverRailUntilExpanded();
    const pinBtn = window.locator('[data-testid="rail-pin-button"]');
    await pinBtn.click();
    await expect(pinBtn.locator('svg')).toHaveAttribute('fill', 'currentColor', {
      timeout: 5_000,
    });
    await moveMouseAway();

    // A resize divider should now be in the DOM adjacent to the rail
    await expect(railResizeDivider()).toBeVisible({ timeout: 5_000 });
    const dividers = window.locator('[data-testid="resize-divider"]');
    const count = await dividers.count();
    // At least one divider should exist (the rail one)
    expect(count).toBeGreaterThanOrEqual(1);
  });

  test('pinned rail is resizable by dragging divider', async () => {
    // Hover and pin
    await hoverRailUntilExpanded();
    const pinBtn = window.locator('[data-testid="rail-pin-button"]');
    await pinBtn.click();
    await waitForRailPinState(true);
    await moveMouseAway();
    await waitForRailGeometrySettled('pinned');

    const widthBefore = await getInnerRailWidth();

    // Find the first resize divider (which should be the rail divider)
    const divider = window.locator('[data-testid="resize-divider"]').first();
    const dividerBox = await divider.boundingBox();
    expect(dividerBox).not.toBeNull();

    // Drag the divider to the right by 80px
    const startX = dividerBox!.x + dividerBox!.width / 2;
    const startY = dividerBox!.y + dividerBox!.height / 2;
    await window.mouse.move(startX, startY);
    await window.mouse.down();
    // Use more steps for smoother drag simulation in CI
    await window.mouse.move(startX + 80, startY, { steps: 10 });
    await window.mouse.up();

    // Poll for width change to handle CI timing
    await expect(async () => {
      const widthAfter = await getInnerRailWidth();
      expect(widthAfter).toBeGreaterThan(widthBefore);
    }).toPass({ timeout: 3_000 });
  });

  test('unpinning restores hover collapse behavior', async () => {
    // Pin the rail
    await hoverRailUntilExpanded();
    const pinBtn = window.locator('[data-testid="rail-pin-button"]');
    await pinBtn.click();
    await moveMouseAway();
    await window.waitForTimeout(300);

    // Verify it stays open
    await expect(async () => {
      const w = await getInnerRailWidth();
      expect(w).toBeGreaterThanOrEqual(140);
    }).toPass({ timeout: 3_000 });

    // Now unpin by clicking pin again (it's visible because rail is pinned open)
    await pinBtn.click();
    await waitForRailPinState(false);

    // Move mouse away — rail should collapse
    await moveMouseAway();

    // Poll for collapse
    await expect(async () => {
      const w = await getInnerRailWidth();
      expect(w).toBeLessThan(100);
    }).toPass({ timeout: 3_000 });
  });

  test('pin state persists in localStorage', async () => {
    // Pin the rail
    await hoverRailUntilExpanded();
    await expect.poll(
      async () => (await getPersistedPanelSizes())?.railPinned ?? null,
      { timeout: 5_000 },
    ).not.toBe(true);
    const pinBtn = window.locator('[data-testid="rail-pin-button"]');
    await pinBtn.click();

    // Check localStorage (persist is debounced to 300ms)
    await expect(async () => {
      const persisted = await getPersistedPanelSizes();
      expect(persisted).not.toBeNull();
      expect(persisted!.railPinned).toBe(true);
    }).toPass({ timeout: 5_000 });
  });

  test('pinned rail does not use overlay positioning', async () => {
    // Pin the rail
    await hoverRailUntilExpanded();
    const pinBtn = window.locator('[data-testid="rail-pin-button"]');
    await pinBtn.click();
    await waitForRailPinState(true);
    await moveMouseAway();
    await waitForRailGeometrySettled('pinned');

    // The inner rail should not have position: absolute
    const railOuter = window.locator('[data-testid="rail-container"]');
    const innerRail = railOuter.locator('> div').first();
    const position = await innerRail.evaluate((el) => {
      return window.getComputedStyle(el).position;
    });
    expect(position).not.toBe('absolute');
  });

  test('pin button shows filled icon when pinned', async () => {
    // Pin the rail
    await hoverRailUntilExpanded();
    const pinBtn = window.locator('[data-testid="rail-pin-button"]');
    await pinBtn.click();

    // Check SVG fill attribute
    const svg = pinBtn.locator('svg');
    await expect(svg).toHaveAttribute('fill', 'currentColor', { timeout: 5_000 });
  });

  test('pin button shows outline icon when unpinned', async () => {
    // Ensure we start unpinned (afterEach from prior test should have handled this)
    await hoverRailUntilExpanded();

    // Verify the rail is not pinned
    const pinned = await isRailPinned();
    expect(pinned).toBe(false);

    const pinBtn = window.locator('[data-testid="rail-pin-button"]');
    const svg = pinBtn.locator('svg');
    const fill = await svg.getAttribute('fill');
    expect(fill).toBe('none');
  });
});
