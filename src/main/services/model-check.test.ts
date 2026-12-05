import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelList } from '../orchestrators/types';

const mocks = vi.hoisted(() => ({ listModels: vi.fn() }));
vi.mock('../orchestrators', () => ({ getProvider: () => ({ listModels: mocks.listModels }) }));
vi.mock('./helper-model-catalog', () => ({ observeHelperModelCatalog: vi.fn() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

import { checkHelperEffort } from './model-check';

describe('Antigravity helper effort', () => {
  const catalogue = (efforts?: string[], source: ModelList['source'] = 'live'): ModelList => ({
    models: [{ id: 'default', label: 'CLI default', efforts }],
    source, via: 'command', fetchedAt: Date.now(),
  });
  beforeEach(() => { mocks.listModels.mockReset(); });

  it('checks the default model advertised set and allows its offered value', async () => {
    mocks.listModels.mockResolvedValue(catalogue(['high', 'xhigh']));
    expect(await checkHelperEffort('antigravity-cli', undefined, 'xhigh')).toEqual({ ok: true });
    expect(await checkHelperEffort('antigravity-cli', 'default', 'low')).toMatchObject({ ok: false });
  });

  it('does not reject a globally valid level on stale fallback evidence', async () => {
    mocks.listModels.mockResolvedValue(catalogue(['high'], 'fallback'));
    expect(await checkHelperEffort('antigravity-cli', undefined, 'max')).toMatchObject({
      ok: true, warning: expect.stringContaining('fallback catalogue may be stale'),
    });
  });

  it('uses the documented flag values when the catalogue is unavailable', async () => {
    mocks.listModels.mockRejectedValue(new Error('unavailable'));
    expect(await checkHelperEffort('antigravity-cli', undefined, 'max')).toEqual({ ok: true });
    mocks.listModels.mockClear();
    expect(await checkHelperEffort('antigravity-cli', undefined, 'turbo')).toMatchObject({ ok: false });
    expect(mocks.listModels).not.toHaveBeenCalled();
  });
});
