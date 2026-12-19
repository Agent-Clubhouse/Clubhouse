import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('../telemetry/feature-events', () => ({ settingsChanged: vi.fn() }));
vi.mock('../util/ipc-broadcast', () => ({ broadcastToAllWindows: vi.fn() }));
vi.mock('./managed-agents', () => ({ managedAgents: vi.fn() }));
vi.mock('./managed-agents/service', () => ({
  ManagedError: class ManagedError extends Error {
    constructor(readonly code: string) {
      super(code);
    }
  },
}));
vi.mock('./orchestration-settings', () => ({
  getGlobalHelperCap: vi.fn(() => 6),
  getSettings: vi.fn(() => ({ globalHelperCap: 6 })),
  saveSettings: vi.fn(),
}));

import * as orchestration from './orchestration-settings';
import { GlobalHelperCapChangedError } from './orchestration-settings-errors';
import { annexHelperSettings } from './annex-helper-settings-host';

const current = () => {};

beforeEach(() => {
  vi.clearAllMocks();
});

it('maps GlobalHelperCapChangedError to helper_settings_stale without treating plain message-matching errors as stale', async () => {
  vi.mocked(orchestration.saveSettings).mockRejectedValueOnce(new GlobalHelperCapChangedError());
  const staleIntent = {
    ...annexHelperSettings.admission('pairing', current),
    change: { key: 'globalHelperCap' as const, value: 8, expected: 6 },
  };
  expect(await annexHelperSettings.submit('pairing', staleIntent, current)).toEqual({
    operation: staleIntent.operation,
    state: 'rejected',
    error: 'helper_settings_stale',
  });

  vi.mocked(orchestration.saveSettings).mockRejectedValueOnce(new Error('global_helper_cap_changed'));
  const plainIntent = {
    ...annexHelperSettings.admission('pairing', current),
    change: { key: 'globalHelperCap' as const, value: 8, expected: 6 },
  };
  expect(await annexHelperSettings.submit('pairing', plainIntent, current)).toEqual({
    operation: plainIntent.operation,
    state: 'rejected',
    error: 'helper_settings_change_failed',
  });
});
