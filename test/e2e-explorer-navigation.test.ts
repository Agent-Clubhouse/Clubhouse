import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Page } from '@playwright/test';
import type { ElectronApp } from '../e2e/launch';

const pw = vi.hoisted(() => ({ toBeVisible: vi.fn(), toHaveAttribute: vi.fn(), expect: vi.fn() }));
vi.mock('@playwright/test', () => ({ expect: pw.expect }));
vi.mock('../e2e/renderer-diagnostics', () => ({ reportActionFailure: vi.fn() }));
import { clickExplorerTab } from '../e2e/smoke-helpers';
import { reportActionFailure } from '../e2e/renderer-diagnostics';

/** A page with a project tree and an agent panel rail, and no Settings or Help open. */
function pageWithPanel() {
  const click = vi.fn().mockResolvedValue(undefined);
  const button = { click, getAttribute: vi.fn().mockResolvedValue('false') };
  const rail = { isVisible: vi.fn().mockResolvedValue(true), getByRole: vi.fn(() => button) };
  const getByTestId = vi.fn((testId: string) => ({
    click,
    isVisible: vi.fn().mockResolvedValue(!['settings-nav', 'help-nav'].includes(testId)),
    getByRole: rail.getByRole,
  }));
  return { getByTestId, getByRole: vi.fn(() => button), rail, click };
}

beforeEach(() => {
  vi.clearAllMocks();
  pw.toBeVisible.mockResolvedValue(undefined);
  pw.toHaveAttribute.mockResolvedValue(undefined);
  pw.expect.mockImplementation((value: unknown) => ({
    toPass: () => (value as () => Promise<void>)(), toBeVisible: pw.toBeVisible, toHaveAttribute: pw.toHaveAttribute,
  }));
});

describe('explorer navigation to the agent panel', () => {
  it('selects the Files rail surface without using a title-bar tab', async () => {
    const page = pageWithPanel();
    await clickExplorerTab({} as ElectronApp, page as unknown as Page, 'explorer-tab-plugin:files');
    expect(page.getByTestId).not.toHaveBeenCalledWith('explorer-tab-plugin:files');
    expect(page.rail.getByRole).toHaveBeenCalledWith('button', { name: 'Files', exact: true });
    expect(page.click).toHaveBeenCalledOnce();
    expect(pw.toHaveAttribute).toHaveBeenCalledWith('aria-pressed', 'true');
  });

  it('captures evidence and preserves a failed click', async () => {
    const page = pageWithPanel();
    const app = {} as ElectronApp;
    const cause = new Error('rail button is obstructed');
    page.click.mockRejectedValue(cause);
    await expect(clickExplorerTab(app, page as unknown as Page, 'explorer-tab-plugin:files')).rejects.toBe(cause);
    expect(reportActionFailure).toHaveBeenCalledWith(app, page, 'explorer-tab-plugin:files', cause);
  });
});
