import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const { invoke, on, removeListener } = vi.hoisted(() => ({
  invoke: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcRenderer: { invoke, on, removeListener },
}));

import { IPC } from '../shared/ipc-channels';
import { PLUGIN_ISOLATED_RUNTIME_ARG } from '../shared/plugin-protocol-url';
import { plugin } from './plugin';

describe('preload plugin bridge dormancy (#4939 step 4)', () => {
  const originalArgv = [...process.argv];

  beforeEach(() => {
    vi.clearAllMocks();
    process.argv = originalArgv.filter((arg) => arg !== PLUGIN_ISOLATED_RUNTIME_ARG);
  });

  afterEach(() => {
    process.argv = [...originalArgv];
  });

  it('makes setPendingApproval and isolatedDeactivate no-ops without invoking IPC when dormant', async () => {
    await expect(plugin.plugin.setPendingApproval('demo-plugin', true)).resolves.toBe(0);
    await expect(plugin.plugin.isolatedDeactivate({ activationId: 'act-1', pluginId: 'demo-plugin' })).resolves.toBe(false);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('invokes IPC for setPendingApproval and isolatedDeactivate when isolated runtime arg is present', async () => {
    process.argv = [...process.argv, PLUGIN_ISOLATED_RUNTIME_ARG];
    invoke.mockResolvedValueOnce(1).mockResolvedValueOnce(true);

    await expect(plugin.plugin.setPendingApproval('demo-plugin', true)).resolves.toBe(1);
    await expect(plugin.plugin.isolatedDeactivate({ activationId: 'act-1', pluginId: 'demo-plugin' })).resolves.toBe(true);

    expect(invoke).toHaveBeenNthCalledWith(1, IPC.PLUGIN.SET_PENDING_APPROVAL, 'demo-plugin', true);
    expect(invoke).toHaveBeenNthCalledWith(2, IPC.PLUGIN.ISOLATED_DEACTIVATE, {
      activationId: 'act-1',
      pluginId: 'demo-plugin',
    });
  });
});
