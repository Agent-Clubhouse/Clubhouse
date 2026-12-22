/**
 * E2E Smoke Test: Agent Lifecycle Basics
 *
 * Verifies durable agent display (from agents.json), UI-driven creation,
 * deletion via context menu, and cross-project agent isolation.
 *
 * Issue #233 — Consolidated from smoke.spec.ts + PR #257.
 */
import { test, expect, _electron as electron, Page } from '@playwright/test';
import { launchApp } from './launch';
import {
  FIXTURE_SMOKE,
  FIXTURE_B,
  addProject,
  assertActiveProject,
  assertNotBlankScreen,
  navigateToSmokeProject,
  openNewAgentPage,
  projectIdFor,
  revealAgent,
  writeAgentsJson,
  cleanupAgentsJson,
} from './smoke-helpers';

let electronApp: Awaited<ReturnType<typeof electron.launch>>;
let window: Page;

// Unique agent name per test run to avoid collisions from retries
const AGENT_NAME = `e2e-agent-${Date.now()}`;

test.beforeAll(async () => {
  // Pre-populate durable agents so the agent list has content to render
  writeAgentsJson([
    { id: 'smoke_agent_1', name: 'smoke-alpha', color: 'indigo' },
    { id: 'smoke_agent_2', name: 'smoke-beta', color: 'green' },
  ]);

  ({ electronApp, window } = await launchApp());

  // Add smoke project (agents.json was pre-written above)
  await addProject(electronApp, window, FIXTURE_SMOKE);

  // Wait for durable agents to load asynchronously via IPC
  await revealAgent(window, 'smoke_agent_1');
});

/** Durable agents are the project tree's agent rows. */
const durableRows = () => window.locator('[data-testid^="agent-item-"]');

test.afterAll(async () => {
  cleanupAgentsJson();
  await electronApp?.close();
});

// ---------------------------------------------------------------------------
// Fixture-based agents + cross-project guard
// ---------------------------------------------------------------------------

test.describe('Agent Lifecycle — Fixture Agents', () => {
  test('agent list is visible when project is active', async () => {
    await navigateToSmokeProject(window);
    const agentList = window.locator('[data-testid="agent-list"]');
    await expect(agentList).toBeVisible({ timeout: 5_000 });
  });

  test('durable agents from agents.json appear in list', async () => {
    await revealAgent(window, 'smoke_agent_1');
    // Durable agents load asynchronously after project activation
    await expect(
      window.locator('[data-agent-name="smoke-alpha"]').first(),
    ).toBeVisible({ timeout: 30_000 });

    await expect(
      window.locator('[data-agent-name="smoke-beta"]').first(),
    ).toBeVisible({ timeout: 5_000 });

    const order = await durableRows().evaluateAll(
      (items) => items.map((el) => el.getAttribute('data-agent-id') || ''),
    );

    expect(order).toContain('smoke_agent_1');
    expect(order).toContain('smoke_agent_2');
  });

  test('agent names are visible in the list', async () => {
    await revealAgent(window, 'smoke_agent_1');
    await expect(
      window.locator('[data-agent-name="smoke-alpha"]').first(),
    ).toBeVisible({ timeout: 5_000 });

    await expect(
      window.locator('[data-agent-name="smoke-beta"]').first(),
    ).toBeVisible({ timeout: 5_000 });
  });

  test('agent status displays correctly (sleeping for unstarted)', async () => {
    // The new layout puts sleeping agents in their project's "sleeping" fold.
    const projectId = await projectIdFor(window, FIXTURE_SMOKE);
    await expect(window.locator(`[data-testid="sleeping-fold-${projectId}"]`)).toContainText('2 sleeping', { timeout: 5_000 });
    await revealAgent(window, 'smoke_agent_1');
  });

  test('clicking an agent selects it (active state)', async () => {
    const agentItem = await revealAgent(window, 'smoke_agent_1');
    await agentItem.click();

    await expect(agentItem).toHaveAttribute('data-active', 'true', { timeout: 5_000 });
    await assertNotBlankScreen(window);
  });

  test('agent delete button visible via hover', async () => {
    const agentItem = await revealAgent(window, 'smoke_agent_2', 15_000);

    await agentItem.hover();

    const overflowBtn = agentItem.locator('[data-testid="action-overflow"]');

    await expect(overflowBtn).toBeVisible({ timeout: 5_000 });
  });

  test('cross-project agent guard (smoke agents NOT in project-b)', async () => {
    // Add project-b and switch to it
    await addProject(electronApp, window, FIXTURE_B);
    await assertActiveProject(window, 'project-b');

    const bGroup = window.locator(`[data-testid="project-group-${await projectIdFor(window, FIXTURE_B)}"]`);
    await expect(bGroup).toBeVisible({ timeout: 10_000 });

    // Delayed negative guard: project-b has no agents, so async durable-agent
    // loading emits no DOM change on completion; observe briefly before
    // asserting that no smoke agents leak into project-b.
    await window.waitForTimeout(500);

    // The tree shows every project at once, so the guard is that project-b's
    // group holds none of the smoke agents, and project-smoke's still does.
    await expect(bGroup.locator('[data-testid^="agent-item-smoke"]')).toHaveCount(0);
    await expect(bGroup.locator('[data-testid^="sleeping-fold-"]')).toHaveCount(0);
    const smokeGroup = window.locator(`[data-testid="project-group-${await projectIdFor(window, FIXTURE_SMOKE)}"]`);
    await revealAgent(window, 'smoke_agent_1');
    await expect(smokeGroup.locator('[data-testid="agent-item-smoke_agent_1"]')).toBeVisible();
    // Switch back to smoke project for subsequent tests
    await navigateToSmokeProject(window);
  });
});

test.describe('Agent Lifecycle — New Agent Page', () => {
  const page = () => window.locator('[data-testid="new-agent-page"]');

  test('the project row opens the New agent page with its fields', async () => {
    await navigateToSmokeProject(window);
    await openNewAgentPage(window, 'project-smoke');

    await expect(window.locator('[data-testid="new-agent-kind-durable"]')).toHaveAttribute('aria-checked', 'true');
    await expect(window.locator('[data-testid="new-agent-name"]')).toBeVisible();
    await expect(window.locator('[data-testid="new-agent-submit"]')).toBeVisible();
    await expect(page().getByRole('button', { name: 'Cancel', exact: true })).toBeVisible();
  });

  test('cancel closes the page without creating', async () => {
    await window.locator('[data-testid="new-agent-name"]').fill(AGENT_NAME);
    await page().getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(page()).toBeHidden({ timeout: 5_000 });
    // Creating from this page, on a fake CLI, is layout-default.spec.ts's.
    await expect(window.locator(`[data-agent-name="${AGENT_NAME}"]`)).toHaveCount(0);
  });
});

// ---------------------------------------------------------------------------
// Deletion via context menu (uses pre-seeded smoke-beta — always sleeping)
// ---------------------------------------------------------------------------

test.describe('Agent Lifecycle — Delete via Context Menu', () => {
  test('right-click delete removes agent after confirmation', async () => {
    await navigateToSmokeProject(window);

    const item = await revealAgent(window, 'smoke_agent_2', 15_000);

    // Open context menu
    await item.click({ button: 'right' });

    const contextMenu = window.locator('[data-testid="agent-context-menu"]');
    await expect(contextMenu).toBeVisible({ timeout: 5_000 });

    const ctxDelete = window.locator('[data-testid="ctx-delete"]');
    await expect(ctxDelete).toBeVisible({ timeout: 3_000 });
    await ctxDelete.click();
    await expect(contextMenu).toBeHidden({ timeout: 3_000 });

    // The delete/remove confirmation dialog should appear
    const removeHeader = window.locator('text=Remove smoke-beta').first();
    const deleteHeader = window.locator('text=Delete smoke-beta').first();
    const confirmHeader = removeHeader.or(deleteHeader).first();
    await expect(confirmHeader).toBeVisible({ timeout: 5_000 });

    // Confirm deletion
    const removeBtn = window.locator('button:has-text("Remove")').last();
    const deleteBtnConfirm = window.locator('button:has-text("Delete")').last();
    const leaveBtn = window.locator('button:has-text("Leave files")');
    await expect(removeBtn.or(leaveBtn).or(deleteBtnConfirm).first()).toBeVisible({ timeout: 5_000 });

    if (await removeBtn.isVisible()) {
      await removeBtn.click();
    } else if (await leaveBtn.isVisible()) {
      await leaveBtn.click();
    } else {
      await expect(deleteBtnConfirm).toBeVisible({ timeout: 5_000 });
      await deleteBtnConfirm.click();
    }

    await expect(confirmHeader).toBeHidden({ timeout: 10_000 });

    // Its row only exists while the fold is open, so count what the fold says.
    const projectId = await projectIdFor(window, FIXTURE_SMOKE);
    await expect(window.locator(`[data-testid="sleeping-fold-${projectId}"]`)).toContainText('1 sleeping', { timeout: 10_000 });
    await expect(window.locator('[data-agent-name="smoke-beta"]')).toHaveCount(0, { timeout: 10_000 });
  });
});

// ---------------------------------------------------------------------------
// Agent creation dropdown
// ---------------------------------------------------------------------------

test.describe('Agent Lifecycle — Dropdown', () => {
  test('the New menu offers durable and quick agents (new layout)', async () => {
    await navigateToSmokeProject(window);
    await window.locator('[data-testid="chrome-new"]').click();
    await expect(window.getByRole('menuitem', { name: 'Durable agent…' })).toBeVisible({ timeout: 3_000 });
    await expect(window.getByRole('menuitem', { name: 'Quick agent…' })).toBeVisible({ timeout: 3_000 });
    // The button toggles the menu.
    await window.locator('[data-testid="chrome-new"]').click();
    await expect(window.getByRole('menuitem', { name: 'Quick agent…' })).toBeHidden({ timeout: 3_000 });
  });
});
