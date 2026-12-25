import { beforeEach, describe, expect, it, vi } from 'vitest';

const { registerSpy } = vi.hoisted(() => ({ registerSpy: vi.fn() }));
vi.mock('./register-all', () => ({
  registerClubhouseMcpTools: registerSpy,
}));

import { ensureMcpToolsRegistered, resetMcpToolsLoadedForTesting } from './loader';

describe('ensureMcpToolsRegistered', () => {
  beforeEach(() => {
    resetMcpToolsLoadedForTesting();
    registerSpy.mockReset();
  });

  it('loads and registers tools once across concurrent and subsequent calls', async () => {
    await Promise.all([ensureMcpToolsRegistered(), ensureMcpToolsRegistered()]);
    await ensureMcpToolsRegistered();
    expect(registerSpy).toHaveBeenCalledTimes(1);
  });

  it('retries cleanly after a registration failure', async () => {
    registerSpy.mockImplementationOnce(() => {
      throw new Error('register failed');
    });
    await expect(ensureMcpToolsRegistered()).rejects.toThrow('register failed');
    await ensureMcpToolsRegistered();
    expect(registerSpy).toHaveBeenCalledTimes(2);
  });
});
