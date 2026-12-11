import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/test-app' },
}));

const previewEligible = vi.hoisted(() => ({ value: true }));
vi.mock('./preview-eligible', () => ({ isPreviewEligible: () => previewEligible.value }));

const saved = vi.hoisted(() => ({ text: '{}' }));
vi.mock('fs', async () => {
  const { atomicFsPromises } = await import('../../../test/atomic-fs-mock');
  const writeFile = vi.fn(async () => {});
  return {
    existsSync: vi.fn(() => true),
    readFileSync: vi.fn(() => saved.text),
    promises: {
      ...atomicFsPromises(writeFile),
      writeFile,
    },
  };
});

import { resetAllSettingsStoresForTests } from './settings-store';
import { getSettings, getStoredSettings } from './experimental-settings';
import { ANTIGRAVITY_EXPERIMENTAL_FLAG } from '../../shared/providers/antigravity';

/**
 * Antigravity CLI is always listed since v1.0 (ipc/index.ts registers it without
 * reading this flag; index.integration.test covers that). A saved
 * antigravityProvider came from a preview switch that no longer exists, so it is
 * ignored but kept as saved, in every build: nothing is rewritten or dropped.
 */
describe.each([true, false])('the old Antigravity CLI listing flag, preview-eligible %s', (eligible) => {
  beforeEach(() => {
    resetAllSettingsStoresForTests();
    previewEligible.value = eligible;
  });

  it.each([true, false])('keeps a saved %s as saved', (value) => {
    saved.text = JSON.stringify({ [ANTIGRAVITY_EXPERIMENTAL_FLAG]: value });
    expect(getStoredSettings()[ANTIGRAVITY_EXPERIMENTAL_FLAG]).toBe(value);
    expect(getSettings()[ANTIGRAVITY_EXPERIMENTAL_FLAG]).toBe(value);
  });

  it('adds nothing when never saved', () => {
    saved.text = '{}';
    expect(getStoredSettings()).not.toHaveProperty(ANTIGRAVITY_EXPERIMENTAL_FLAG);
  });
});
