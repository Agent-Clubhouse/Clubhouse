import { test, expect, _electron as electron, Page } from '@playwright/test';
import * as path from 'path';
import * as fs from 'fs';

import { launchApp } from './launch';

let electronApp: Awaited<ReturnType<typeof electron.launch>>;
let window: Page;

const FIXTURE_A = path.resolve(__dirname, 'fixtures/project-a');
const AGENTS_JSON = path.join(FIXTURE_A, '.clubhouse', 'agents.json');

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

/** Write durable agents to agents.json in the fixture project. */
function writeAgentsJson(
  agents: Array<{ id: string; name: string; color: string }>,
) {
  const dir = path.join(FIXTURE_A, '.clubhouse');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const configs = agents.map((a) => ({
    id: a.id,
    name: a.name,
    color: a.color,
    createdAt: new Date().toISOString(),
  }));
  fs.writeFileSync(
    path.join(dir, 'agents.json'),
    JSON.stringify(configs, null, 2),
    'utf-8',
  );
}

/** Get agent IDs in DOM order from the agent list. */
async function getDurableAgentOrder(): Promise<string[]> {
  // Wait for at least one durable agent to render before querying DOM order.
  // Durable agents load asynchronously via IPC after the project is added,
  // so a raw evaluate() can return an empty array if called too early.
  await expect(
    window.locator('[data-testid^="durable-drag-"]').first(),
  ).toBeVisible({ timeout: 15_000 });
  return window.evaluate(() => {
    const items = document.querySelectorAll('[data-testid^="durable-drag-"]');
    return Array.from(items).map((el) => el.getAttribute('data-agent-id') || '');
  });
}

/** Read whether the completed footer items container is currently collapsed. */
async function isCompletedCollapsed(): Promise<boolean> {
  const maxHeight = await window
    .locator('[data-testid="completed-items"]')
    .evaluate((el) => el.style.maxHeight);
  return maxHeight === '0px' || maxHeight === '0';
}

/**
 * Wait until the completed footer toggle and collapsible items container have
 * finished their CSS transitions and settled into their final rendered geometry.
 */
async function waitForCompletedSectionSettled(collapsed: boolean) {
  const toggle = window.locator('[data-testid="completed-toggle"]');
  const items = window.locator('[data-testid="completed-items"]');
  const chevron = toggle.locator('svg');

  await expect(items).toBeAttached({ timeout: 5_000 });
  if (collapsed) {
    await expect(chevron).not.toHaveAttribute('class', /rotate-90/, { timeout: 5_000 });
  } else {
    await expect(chevron).toHaveAttribute('class', /rotate-90/, { timeout: 5_000 });
  }

  await expect(async () => {
    const [itemsState, chevronAnimating] = await Promise.all([
      items.evaluate((el) => {
        const view = el.ownerDocument.defaultView!;
        const computed = view.getComputedStyle(el);
        const inner = el.firstElementChild;
        return {
          inlineMaxHeight: el.style.maxHeight,
          computedMaxHeight: parseFloat(computed.maxHeight),
          computedMinHeight: parseFloat(computed.minHeight) || 0,
          rectHeight: el.getBoundingClientRect().height,
          innerHeight: inner ? inner.getBoundingClientRect().height : 0,
          targetExpandedMaxHeight: view.innerHeight * 0.33,
          animating: el.getAnimations().some((anim) => anim.playState === 'running' || anim.pending),
        };
      }),
      chevron.evaluate((el) =>
        el.getAnimations().some((anim) => anim.playState === 'running' || anim.pending),
      ),
    ]);

    expect(itemsState.animating).toBe(false);
    expect(chevronAnimating).toBe(false);

    if (collapsed) {
      expect(itemsState.inlineMaxHeight).toMatch(/^0(px)?$/);
      expect(itemsState.computedMaxHeight).toBe(0);
      expect(itemsState.rectHeight).toBeLessThanOrEqual(0.5);
    } else {
      const expectedExpandedHeight = Math.max(
        itemsState.computedMinHeight,
        Math.min(itemsState.innerHeight, itemsState.targetExpandedMaxHeight),
      );
      expect(itemsState.inlineMaxHeight).toBe('33vh');
      expect(
        Math.abs(itemsState.computedMaxHeight - itemsState.targetExpandedMaxHeight),
      ).toBeLessThanOrEqual(2);
      expect(itemsState.rectHeight).toBeGreaterThan(0);
      expect(Math.abs(itemsState.rectHeight - expectedExpandedHeight)).toBeLessThanOrEqual(1.5);
    }
  }).toPass({ timeout: 5_000 });
}

/** Ensure the completed footer section is in the requested collapsed state and settled. */
async function setCompletedCollapsed(collapsed: boolean) {
  const items = window.locator('[data-testid="completed-items"]');
  await expect(items).toBeAttached({ timeout: 5_000 });
  const currentlyCollapsed = await isCompletedCollapsed();
  if (currentlyCollapsed !== collapsed) {
    await window.locator('[data-testid="completed-toggle"]').click();
  }
  await waitForCompletedSectionSettled(collapsed);
}

// ---------------------------------------------------------------------------
// Setup / Teardown
// ---------------------------------------------------------------------------

test.beforeAll(async () => {
  // Write durable agents to agents.json BEFORE launching the app
  // so they load when the project is first added
  writeAgentsJson([
    { id: 'durable_r1', name: 'alpha-agent', color: 'indigo' },
    { id: 'durable_r2', name: 'beta-agent', color: 'green' },
    { id: 'durable_r3', name: 'gamma-agent', color: 'red' },
  ]);

  ({ electronApp, window } = await launchApp({ experimental: { newChrome: false } }));
  await addProject(FIXTURE_A);
  await expect(window.locator('[data-testid="agent-list"]')).toBeVisible({ timeout: 15_000 });
  await expect(window.locator('[data-testid="completed-footer"]')).toBeVisible({ timeout: 15_000 });
  await expect(window.locator('[data-testid="completed-toggle"]')).toContainText('Completed (0)', {
    timeout: 15_000,
  });
  await expect(window.locator('[data-testid^="durable-drag-"]')).toHaveCount(3, {
    timeout: 15_000,
  });
  await expect(window.locator('[data-testid="durable-drag-2"]')).toBeVisible({ timeout: 15_000 });
});

test.afterAll(async () => {
  // Clean up agents.json
  if (fs.existsSync(AGENTS_JSON)) {
    fs.writeFileSync(AGENTS_JSON, '[]', 'utf-8');
  }
  await electronApp?.close();
});

// ---------------------------------------------------------------------------
// 1. Completed Footer — Always Visible
// ---------------------------------------------------------------------------

test.describe('Completed Footer', () => {
  test('completed footer is visible even with zero completed agents', async () => {
    const footer = window.locator('[data-testid="completed-footer"]');
    await expect(footer).toBeVisible({ timeout: 5_000 });

    const toggle = window.locator('[data-testid="completed-toggle"]');
    await expect(toggle).toContainText('Completed (0)');
  });

  test('"Clear all" is hidden when no completed agents', async () => {
    const clearBtn = window.locator('[data-testid="completed-clear-all"]');
    await expect(clearBtn).not.toBeVisible();
  });
});

// ---------------------------------------------------------------------------
// 2. Collapsible Completed Section
// ---------------------------------------------------------------------------

test.describe('Collapsible Completed Section', () => {
  test('clicking toggle collapses the completed items', async () => {
    // Ensure expanded first
    await setCompletedCollapsed(false);

    // Now collapse
    await window.locator('[data-testid="completed-toggle"]').click();
    await waitForCompletedSectionSettled(true);

    const items = window.locator('[data-testid="completed-items"]');
    const maxHeight = await items.evaluate((el) => el.style.maxHeight);
    expect(maxHeight).toBe('0px');
  });

  test('clicking toggle again expands the completed items', async () => {
    await setCompletedCollapsed(true);

    await window.locator('[data-testid="completed-toggle"]').click();
    await waitForCompletedSectionSettled(false);

    const items = window.locator('[data-testid="completed-items"]');
    const maxHeight = await items.evaluate((el) => el.style.maxHeight);
    expect(maxHeight).toBe('33vh');
  });

  test('"Clear all" is hidden when collapsed', async () => {
    await setCompletedCollapsed(false);

    // Collapse
    await window.locator('[data-testid="completed-toggle"]').click();
    await waitForCompletedSectionSettled(true);

    const clearBtn = window.locator('[data-testid="completed-clear-all"]');
    await expect(clearBtn).not.toBeVisible();

    // Expand back
    await window.locator('[data-testid="completed-toggle"]').click();
    await waitForCompletedSectionSettled(false);
  });

  test('collapse state persists in localStorage', async () => {
    await setCompletedCollapsed(false);

    // Collapse
    await window.locator('[data-testid="completed-toggle"]').click();
    await waitForCompletedSectionSettled(true);

    await expect
      .poll(
        () => window.evaluate(() => localStorage.getItem('clubhouse_completed_collapsed')),
        { timeout: 5_000 },
      )
      .toBe('true');

    // Expand back
    await window.locator('[data-testid="completed-toggle"]').click();
    await waitForCompletedSectionSettled(false);

    await expect
      .poll(
        () => window.evaluate(() => localStorage.getItem('clubhouse_completed_collapsed')),
        { timeout: 5_000 },
      )
      .toBe('false');
  });
});

// ---------------------------------------------------------------------------
// 3. Completed Footer with Items
// ---------------------------------------------------------------------------
// NOTE: Injecting completed agents via localStorage + page reload is fragile
// in e2e (Zustand store re-init timing + dynamic project IDs). The core
// completed-section behaviors (always-visible footer, collapse/expand toggle,
// localStorage persistence, Clear all visibility, 33vh cap) are covered above.
// The "Clear all removes items" flow is best tested via unit tests.

// ---------------------------------------------------------------------------
// 4. Drag-to-Reorder Durable Agents
// ---------------------------------------------------------------------------

test.describe('Drag-to-Reorder', () => {
  test('durable agents render in insertion order from agents.json', async () => {
    const order = await getDurableAgentOrder();
    expect(order).toContain('durable_r1');
    expect(order).toContain('durable_r2');
    expect(order).toContain('durable_r3');

    const idx1 = order.indexOf('durable_r1');
    const idx2 = order.indexOf('durable_r2');
    const idx3 = order.indexOf('durable_r3');
    expect(idx1).toBeLessThan(idx2);
    expect(idx2).toBeLessThan(idx3);
  });

  test('durable agent containers have draggable attribute', async () => {
    const drag0 = window.locator('[data-testid="durable-drag-0"]');
    await expect(drag0).toBeVisible({ timeout: 5_000 });
    const draggable = await drag0.getAttribute('draggable');
    expect(draggable).toBe('true');
  });

  test('all three durable agents have drag containers', async () => {
    for (let i = 0; i < 3; i++) {
      const drag = window.locator(`[data-testid="durable-drag-${i}"]`);
      await expect(drag).toBeVisible();
      expect(await drag.getAttribute('draggable')).toBe('true');
    }
  });

  test('each drag container has an agent-id attribute', async () => {
    const expectedIds = ['durable_r1', 'durable_r2', 'durable_r3'];
    for (let i = 0; i < 3; i++) {
      const drag = window.locator(`[data-testid="durable-drag-${i}"]`);
      const agentId = await drag.getAttribute('data-agent-id');
      expect(expectedIds).toContain(agentId);
    }
  });

  test('agent name text is visible for each durable agent', async () => {
    const names = ['alpha-agent', 'beta-agent', 'gamma-agent'];
    for (const name of names) {
      await expect(
        window.locator(`[data-agent-name="${name}"]`).first(),
      ).toBeVisible({ timeout: 3_000 });
    }
  });

  // GH #1521 — dragging an UNSELECTED agent must reorder it (no prior click).
  // NOTE: Playwright's HTML5 DnD is synthesized and cannot reproduce the real
  // macOS native-gesture failure, so a green run here does NOT by itself prove
  // the fix. It is a regression guard that the reorder wiring + persistence
  // keep working when the drag starts from a row that was never click-selected.
  // Keep this LAST in the describe — it mutates the persisted order.
  test('reorders a durable agent dragged from an unselected row (GH #1521)', async () => {
    const before = await getDurableAgentOrder();
    expect(before.length).toBeGreaterThanOrEqual(3);

    // Drag the first row onto the third — without selecting it first.
    await window
      .locator('[data-testid="durable-drag-0"]')
      .dragTo(window.locator('[data-testid="durable-drag-2"]'));

    // Order must change and persist (reorderAgents → agents.json → re-render).
    await expect
      .poll(async () => (await getDurableAgentOrder()).join(','), { timeout: 5_000 })
      .not.toBe(before.join(','));

    const after = await getDurableAgentOrder();
    // The dragged row moved later in the list.
    expect(after.indexOf(before[0])).toBeGreaterThan(0);
    // No agents lost in the shuffle.
    expect([...after].sort()).toEqual([...before].sort());
  });
});

// ---------------------------------------------------------------------------
// 5. Completed Footer — Min Height & Padding
// ---------------------------------------------------------------------------

test.describe('Completed Footer Min Height & Padding', () => {
  test('completed items container has minHeight 0 when collapsed', async () => {
    // Ensure collapsed
    await setCompletedCollapsed(true);

    const items = window.locator('[data-testid="completed-items"]');
    await expect(items).toHaveCSS('min-height', '0px');
    await expect
      .poll(() => items.evaluate((el) => el.style.minHeight), { timeout: 5_000 })
      .toMatch(/^0(px)?$/);

    // Expand back for subsequent tests
    await setCompletedCollapsed(false);
  });

  test('inner scroll container has bottom padding', async () => {
    // Ensure expanded
    await setCompletedCollapsed(false);

    const items = window.locator('[data-testid="completed-items"]');
    const innerContainer = items.locator('> div').first();
    // pb-2 = 8px
    await expect
      .poll(
        () =>
          innerContainer.evaluate((el) =>
            parseFloat(el.ownerDocument.defaultView!.getComputedStyle(el).paddingBottom),
          ),
        { timeout: 5_000 },
      )
      .toBeGreaterThanOrEqual(8);
  });
});

// ---------------------------------------------------------------------------
// 6. Completed Footer Position (pinned at bottom)
// ---------------------------------------------------------------------------

test.describe('Completed Footer Position', () => {
  test('completed footer is below the scrollable agent area', async () => {
    const agentList = window.locator('[data-testid="agent-list"]');
    const footer = window.locator('[data-testid="completed-footer"]');

    await expect(agentList).toBeVisible();
    await expect(footer).toBeVisible();

    await expect(async () => {
      const agentListBox = await agentList.boundingBox();
      const footerBox = await footer.boundingBox();

      expect(agentListBox).not.toBeNull();
      expect(footerBox).not.toBeNull();

      // Footer bottom should be at or near the agent-list bottom
      const agentListBottom = agentListBox!.y + agentListBox!.height;
      const footerBottom = footerBox!.y + footerBox!.height;
      expect(footerBottom).toBeCloseTo(agentListBottom, -1);
    }).toPass({ timeout: 5_000 });
  });

  test('completed items max-height CSS is 33vh when expanded', async () => {
    // Ensure expanded
    await setCompletedCollapsed(false);

    const items = window.locator('[data-testid="completed-items"]');
    const mh = await items.evaluate((el) => el.style.maxHeight);
    expect(mh).toBe('33vh');
  });
});

// ---------------------------------------------------------------------------
// 7. Window Frame Integrity — Completed Footer
// ---------------------------------------------------------------------------
// These tests guard against the completed footer (especially with minHeight)
// pushing content outside the visible window frame or breaking sibling layout.

test.describe('Window Frame Integrity — Completed Footer', () => {
  test('no document-level overflow exists (root is not scrollable)', async () => {
    const { scrollHeight, clientHeight } = await window.evaluate(() => ({
      scrollHeight: document.documentElement.scrollHeight,
      clientHeight: document.documentElement.clientHeight,
    }));
    // The root element should never be scrollable — all scroll is in child containers
    expect(scrollHeight).toBeLessThanOrEqual(clientHeight);
  });

  test('agent-list container fits entirely within the viewport', async () => {
    const agentList = window.locator('[data-testid="agent-list"]');
    await expect(agentList).toBeVisible();

    const box = await agentList.boundingBox();
    expect(box).not.toBeNull();

    const viewport = await window.evaluate(() => ({
      width: window.innerWidth,
      height: window.innerHeight,
    }));

    // Top edge within viewport
    expect(box!.y).toBeGreaterThanOrEqual(0);
    // Bottom edge within viewport
    expect(box!.y + box!.height).toBeLessThanOrEqual(viewport.height + 1);
  });

  test('footer stays within agent-list bounds when expanded', async () => {
    // Ensure expanded
    await setCompletedCollapsed(false);

    const agentList = window.locator('[data-testid="agent-list"]');
    const footer = window.locator('[data-testid="completed-footer"]');

    await expect(async () => {
      const agentListBox = await agentList.boundingBox();
      const footerBox = await footer.boundingBox();

      expect(agentListBox).not.toBeNull();
      expect(footerBox).not.toBeNull();

      // Footer top must be within agent-list bounds
      expect(footerBox!.y).toBeGreaterThanOrEqual(agentListBox!.y);
      // Footer bottom must not exceed agent-list bottom
      const agentListBottom = agentListBox!.y + agentListBox!.height;
      const footerBottom = footerBox!.y + footerBox!.height;
      expect(footerBottom).toBeLessThanOrEqual(agentListBottom + 1);
    }).toPass({ timeout: 5_000 });
  });

  test('scrollable content area retains positive height when footer is expanded', async () => {
    // Ensure expanded
    await setCompletedCollapsed(false);

    const content = window.locator('[data-testid="agent-list-content"]');
    await expect(content).toBeVisible();
    await expect(async () => {
      const contentBox = await content.boundingBox();
      expect(contentBox).not.toBeNull();
      // Must still have usable height (at least 30px) so agents remain accessible
      expect(contentBox!.height).toBeGreaterThanOrEqual(30);
    }).toPass({ timeout: 5_000 });
  });

  test('toggle expand/collapse/expand cycle preserves frame layout', async () => {
    const agentList = window.locator('[data-testid="agent-list"]');
    const footer = window.locator('[data-testid="completed-footer"]');

    // Capture baseline (expanded)
    await setCompletedCollapsed(false);

    const baselineAgentListBox = await agentList.boundingBox();
    expect(baselineAgentListBox).not.toBeNull();

    // Collapse
    await window.locator('[data-testid="completed-toggle"]').click();
    await waitForCompletedSectionSettled(true);

    // Expand again
    await window.locator('[data-testid="completed-toggle"]').click();
    await waitForCompletedSectionSettled(false);

    await expect(async () => {
      // Agent-list bounding box should be stable (same height/position within 2px)
      const afterCycleBox = await agentList.boundingBox();
      expect(afterCycleBox).not.toBeNull();
      expect(afterCycleBox!.height).toBeCloseTo(baselineAgentListBox!.height, 0);
      expect(afterCycleBox!.y).toBeCloseTo(baselineAgentListBox!.y, 0);

      // Footer should still be pinned to the bottom
      const footerBox = await footer.boundingBox();
      expect(footerBox).not.toBeNull();
      const agentListBottom = afterCycleBox!.y + afterCycleBox!.height;
      const footerBottom = footerBox!.y + footerBox!.height;
      expect(footerBottom).toBeCloseTo(agentListBottom, -1);
    }).toPass({ timeout: 5_000 });
  });

  test('completed items section never renders taller than 33vh', async () => {
    // Ensure expanded
    await setCompletedCollapsed(false);

    const items = window.locator('[data-testid="completed-items"]');
    await expect(async () => {
      const itemsBox = await items.boundingBox();
      expect(itemsBox).not.toBeNull();

      const viewportHeight = await window.evaluate(() => window.innerHeight);
      const maxAllowed = viewportHeight * 0.33 + 1; // 33vh + 1px tolerance

      expect(itemsBox!.height).toBeLessThanOrEqual(maxAllowed);
    }).toPass({ timeout: 5_000 });
  });

  test('footer does not overlap the scrollable content area', async () => {
    // Ensure expanded
    await setCompletedCollapsed(false);

    const content = window.locator('[data-testid="agent-list-content"]');
    const footer = window.locator('[data-testid="completed-footer"]');

    await expect(async () => {
      const contentBox = await content.boundingBox();
      const footerBox = await footer.boundingBox();

      expect(contentBox).not.toBeNull();
      expect(footerBox).not.toBeNull();

      // Footer top should be at or below content bottom (no overlap)
      const contentBottom = contentBox!.y + contentBox!.height;
      expect(footerBox!.y).toBeGreaterThanOrEqual(contentBottom - 1);
    }).toPass({ timeout: 5_000 });
  });
});
