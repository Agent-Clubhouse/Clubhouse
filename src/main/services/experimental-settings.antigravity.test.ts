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
import { isGraduatedFlagOn } from '../../shared/graduated-flags';

/**
 * Antigravity CLI is listed when this reads on at startup (ipc/index.ts reads
 * isGraduatedFlagOn(getSettings(), flag)). It graduated for v1.0: listed unless
 * saved false, in every build. Listed is not on: the CLI stays off until the
 * person turns it on in Agents & CLIs, and first-run detection never does.
 */
const listed = () => isGraduatedFlagOn(getSettings(), ANTIGRAVITY_EXPERIMENTAL_FLAG);

describe.each([true, false])('the graduated Antigravity CLI listing flag, preview-eligible %s', (eligible) => {
  beforeEach(() => {
    resetAllSettingsStoresForTests();
    previewEligible.value = eligible;
  });

  it('is listed when never saved', () => {
    saved.text = '{}';
    expect(listed()).toBe(true);
  });

  it('is listed when saved on', () => {
    saved.text = JSON.stringify({ [ANTIGRAVITY_EXPERIMENTAL_FLAG]: true });
    expect(listed()).toBe(true);
  });

  it('stays hidden when saved off, and the saved value is kept', () => {
    saved.text = JSON.stringify({ [ANTIGRAVITY_EXPERIMENTAL_FLAG]: false });
    expect(listed()).toBe(false);
    expect(getStoredSettings()[ANTIGRAVITY_EXPERIMENTAL_FLAG]).toBe(false);
  });
});
