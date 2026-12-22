import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const fake = vi.hoisted(() => ({
  preflight: vi.fn(async () => {}), apply: vi.fn(async (..._args: unknown[]) => {}),
  capture: vi.fn(async () => {}), shutdown: vi.fn(async () => {}), cancel: vi.fn(), clear: vi.fn(async () => {}), close: vi.fn(),
}));
vi.mock('./auto-update-service', () => ({ getStatus: () => ({ state: 'ready' }), preflightUpdate: fake.preflight, applyUpdate: fake.apply }));
vi.mock('./restart-session-service', () => ({ captureSessionState: fake.capture, clearPendingResume: fake.clear, getLiveAgentsForUpdate: () => [], markAgentStoppedForUpdate: vi.fn() }));
vi.mock('./app-shutdown', () => ({ runAppShutdown: fake.shutdown, cancelAppShutdown: fake.cancel }));
vi.mock('./launch-gate', () => ({ closeLaunches: fake.close, closeAgentWork: fake.close }));
vi.mock('./pty-manager', () => ({}));
vi.mock('./headless-manager', () => ({}));
vi.mock('./agent-runtime', () => ({ getAgentRuntime: vi.fn() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
import { applyUpdateRestart } from './update-restart-service';
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
beforeEach(() => { Object.defineProperty(process, 'platform', { value: 'linux' }); vi.clearAllMocks(); fake.preflight.mockResolvedValue(undefined); });
afterEach(() => { Object.defineProperty(process, 'platform', platform); });

describe.each(['darwin', 'win32', 'linux'])('restart sequencing on %s', (name) => {
  beforeEach(() => { Object.defineProperty(process, 'platform', { value: name }); });

  it('keeps agents and launch gates untouched when preparing or installing the update fails', async () => {
    fake.apply.mockRejectedValueOnce(new Error('OS denied'));
    const interrupt = vi.fn(async () => {});
    await expect(applyUpdateRestart({ agentNames: {} }, () => {}, interrupt)).rejects.toThrow('OS denied');
    expect(interrupt).not.toHaveBeenCalled();
    expect(fake.close).not.toHaveBeenCalled();
    expect(fake.capture).not.toHaveBeenCalled();
    expect(fake.shutdown).not.toHaveBeenCalled();
  });
  it('keeps agents untouched and clears any resume record when a desktop update cannot be prepared', async () => {
    fake.apply.mockRejectedValueOnce(new Error('No .app found in update archive'));
    await expect(applyUpdateRestart({ agentNames: {} })).rejects.toThrow('No .app found in update archive');
    expect(fake.close).not.toHaveBeenCalled();
    expect(fake.capture).not.toHaveBeenCalled();
    expect(fake.shutdown).not.toHaveBeenCalled();
    expect(fake.clear).toHaveBeenCalledOnce();
  });
  it('clears the resume record when a desktop restart fails after the capture', async () => {
    fake.apply.mockImplementationOnce(async (_status, options) => {
      await (options as { beforeRestart: () => Promise<void> }).beforeRestart();
      expect(fake.clear).not.toHaveBeenCalled();
      throw new Error('spawn failed');
    });
    await expect(applyUpdateRestart({ agentNames: {} })).rejects.toThrow('spawn failed');
    expect(fake.capture).toHaveBeenCalledOnce();
    expect(fake.clear).toHaveBeenCalledOnce();
    expect(fake.cancel).toHaveBeenCalledOnce();
  });
  it('keeps the resume record when a desktop restart succeeds', async () => {
    fake.apply.mockImplementationOnce(async (_status, options) => { await (options as { beforeRestart: () => Promise<void> }).beforeRestart(); });
    await applyUpdateRestart({ agentNames: {} });
    expect(fake.capture).toHaveBeenCalledOnce();
    expect(fake.clear).not.toHaveBeenCalled();
  });
  it('requires an applied installer for approvals, and on Linux where a failure would otherwise return', async () => {
    await applyUpdateRestart({ agentNames: {} });
    expect(fake.apply).toHaveBeenLastCalledWith(undefined, { beforeRestart: expect.any(Function), ...(name === 'linux' && { requireApplied: true }) });
    const validate = () => {};
    await applyUpdateRestart({ agentNames: {} }, validate);
    expect(fake.apply).toHaveBeenLastCalledWith(undefined, { beforeRestart: expect.any(Function), requireApplied: true, validateInstall: validate });
  });
  it('checks prerequisites before any interruption or installation', async () => {
    fake.preflight.mockRejectedValueOnce(new Error('missing pkexec'));
    await expect(applyUpdateRestart({ agentNames: {} }, () => {})).rejects.toThrow('missing pkexec');
    expect(fake.apply).not.toHaveBeenCalled();
    expect(fake.close).not.toHaveBeenCalled();
    expect(fake.shutdown).not.toHaveBeenCalled();
  });
  it('installs before interrupting and capturing; rechecks activity before touching agents', async () => {
    const order: string[] = [];
    fake.apply.mockImplementationOnce(async (_status, options) => { order.push('installed'); await (options as { beforeRestart: () => Promise<void> }).beforeRestart(); });
    const interrupt = vi.fn(async () => { order.push('interrupted'); });
    fake.capture.mockImplementationOnce(async () => { order.push('captured'); });
    await applyUpdateRestart({ agentNames: {} }, () => {}, interrupt);
    expect(order).toEqual(['installed', 'interrupted', 'captured']);
    expect(fake.shutdown).toHaveBeenCalledOnce();
  });
  it('does not interrupt when approval becomes stale during installation', async () => {
    let stale = false;
    fake.apply.mockImplementationOnce(async (_status, options) => { stale = true; await (options as { beforeRestart: () => Promise<void> }).beforeRestart(); });
    const interrupt = vi.fn(async () => {});
    await expect(applyUpdateRestart({ agentNames: {} }, () => { if (stale) throw new Error('stale'); }, interrupt)).rejects.toThrow('stale');
    expect(interrupt).not.toHaveBeenCalled();
    expect(fake.shutdown).not.toHaveBeenCalled();
  });
});

describe('update restart without a remote approval', () => {
  beforeEach(() => { Object.defineProperty(process, 'platform', { value: 'darwin' }); });

  it('closes launches before it records the sessions, so a Restart arriving now leaves the record alone (#5641)', async () => {
    const order: string[] = [];
    fake.close.mockImplementation(() => { order.push('close'); });
    fake.capture.mockImplementationOnce(async () => { order.push('capture'); });
    fake.shutdown.mockImplementationOnce(async () => { order.push('shutdown'); });
    fake.apply.mockImplementationOnce(async (_status, options) => { await (options as { beforeRestart: () => Promise<void> }).beforeRestart(); });
    try {
      await applyUpdateRestart({ agentNames: {} });
      expect(fake.close.mock.calls).toEqual([['restarting']]);
    } finally {
      fake.close.mockReset();
    }
    expect(order).toEqual(['close', 'capture', 'shutdown']);
  });
});
