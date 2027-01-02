import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const fake = vi.hoisted(() => ({
  preflight: vi.fn(async () => {}), apply: vi.fn(async (..._args: unknown[]) => {}),
  capture: vi.fn(async () => {}), shutdown: vi.fn(async () => {}), cancel: vi.fn(), clear: vi.fn(async () => {}), close: vi.fn(),
  live: vi.fn((_opts?: unknown) => [] as Array<{ agentId: string; runtime: string; orchestrator: string; isWorking: boolean }>),
  markStopped: vi.fn(() => vi.fn()),
  runtime: vi.fn(),
}));
vi.mock('./auto-update-service', () => ({ getStatus: () => ({ state: 'ready' }), preflightUpdate: fake.preflight, applyUpdate: fake.apply }));
vi.mock('./restart-session-service', () => ({ captureSessionState: fake.capture, clearPendingResume: fake.clear, getLiveAgentsForUpdate: fake.live, markAgentStoppedForUpdate: fake.markStopped }));
vi.mock('./app-shutdown', () => ({ runAppShutdown: fake.shutdown, cancelAppShutdown: fake.cancel }));
vi.mock('./launch-gate', () => ({ closeLaunches: fake.close, closeAgentWork: fake.close }));
vi.mock('./pty-manager', () => ({ isRunning: vi.fn(() => false), write: vi.fn(), kill: vi.fn() }));
vi.mock('./headless-manager', () => ({ isHeadless: vi.fn(() => false), kill: vi.fn() }));
vi.mock('./agent-runtime', () => ({ getAgentRuntime: fake.runtime }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
import { UPDATE_AGENT_ACTION_TIMEOUT_MS } from '../../shared/types';
import { applyUpdateRestart, resolveAgentForUpdate } from './update-restart-service';
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
beforeEach(() => { Object.defineProperty(process, 'platform', { value: 'linux' }); vi.clearAllMocks(); fake.preflight.mockResolvedValue(undefined); fake.live.mockReturnValue([]); fake.runtime.mockReturnValue(undefined); });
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

describe('resolveAgentForUpdate (#4703)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('polls interrupt completion with includePendingWork so accepted chat prompts do not resolve early', async () => {
    const interrupt = vi.fn(async () => {});
    fake.runtime.mockReturnValue({ kind: 'chat', interrupt, stop: vi.fn(async () => {}), isRunning: () => true });
    let pendingWork = true;
    fake.live.mockImplementation((opts?: unknown) => [{
      agentId: 'chat-pending', runtime: 'chat', orchestrator: 'claude-code',
      isWorking: !!(opts as { includePendingWork?: boolean } | undefined)?.includePendingWork && pendingWork,
    }]);

    const promise = resolveAgentForUpdate('chat-pending', 'interrupt');
    const done = vi.fn();
    void promise.then(done);

    await vi.advanceTimersByTimeAsync(500);
    expect(interrupt).toHaveBeenCalledOnce();
    expect(done).not.toHaveBeenCalled();
    expect(fake.live).toHaveBeenCalledWith({ includePendingWork: true });

    pendingWork = false;
    await vi.advanceTimersByTimeAsync(250);
    expect(await promise).toEqual({ status: 'resolved', isWorking: false });
  });

  it('times out interrupt when chat pending work does not clear so Restart now can fall back to kill', async () => {
    const interrupt = vi.fn(async () => {});
    fake.runtime.mockReturnValue({ kind: 'chat', interrupt, stop: vi.fn(async () => {}), isRunning: () => true });
    fake.live.mockImplementation((opts?: unknown) => [{
      agentId: 'chat-stuck', runtime: 'chat', orchestrator: 'claude-code',
      isWorking: !!(opts as { includePendingWork?: boolean } | undefined)?.includePendingWork,
    }]);

    const promise = resolveAgentForUpdate('chat-stuck', 'interrupt');
    await vi.advanceTimersByTimeAsync(UPDATE_AGENT_ACTION_TIMEOUT_MS);
    expect(await promise).toMatchObject({ status: 'timeout', isWorking: true });
  });

  it('waits for a chat runtime to report !isRunning() on kill before resolving', async () => {
    let running = true;
    const stop = vi.fn(async () => {});
    fake.runtime.mockReturnValue({ kind: 'chat', interrupt: vi.fn(async () => {}), stop, isRunning: () => running });
    fake.live.mockReturnValue([{ agentId: 'chat-kill', runtime: 'chat', orchestrator: 'claude-code', isWorking: true }]);

    const promise = resolveAgentForUpdate('chat-kill', 'kill');
    const done = vi.fn();
    void promise.then(done);

    await vi.advanceTimersByTimeAsync(500);
    expect(stop).toHaveBeenCalledWith({ graceful: false, throwOnFailure: true });
    expect(done).not.toHaveBeenCalled();

    running = false;
    fake.live.mockReturnValue([]);
    await vi.advanceTimersByTimeAsync(250);
    expect(await promise).toEqual({ status: 'resolved', isWorking: false });
  });
});
