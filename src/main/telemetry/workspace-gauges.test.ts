import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ active: false, listeners: [] as Array<() => void> }));
vi.mock('./facade', () => ({
  isTelemetryActive: () => state.active,
  onRuntimeChange: (listener: () => void) => { state.listeners.push(listener); },
  tel: { count: vi.fn() },
}));
import { _resetWorkspaceTelemetryForTests, installWorkspaceTelemetry, WORKSPACE_SAMPLE_INTERVAL_MS } from './workspace-gauges';

afterEach(() => {
  _resetWorkspaceTelemetryForTests();
  state.active = false;
  state.listeners = [];
  vi.useRealTimers();
});

function activate(active: boolean): void {
  state.active = active;
  for (const listener of state.listeners) listener();
}

describe('workspace sampling lifecycle', () => {
  it('keeps one interval, cancels on disable, and resumes with current sources after reinstall', async () => {
    vi.useFakeTimers();
    const first = { projectCount: vi.fn(async () => 1), activeWatchCount: vi.fn(() => 2) };
    installWorkspaceTelemetry(first);
    expect(vi.getTimerCount()).toBe(0);
    activate(true);
    activate(true);
    installWorkspaceTelemetry(first);
    expect(vi.getTimerCount()).toBe(1);
    expect(first.activeWatchCount).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(WORKSPACE_SAMPLE_INTERVAL_MS);
    expect(first.activeWatchCount).toHaveBeenCalledTimes(2);
    activate(false);
    expect(vi.getTimerCount()).toBe(0);
    activate(true);
    expect(first.activeWatchCount).toHaveBeenCalledTimes(3);
    _resetWorkspaceTelemetryForTests();
    state.listeners = [];
    const second = { projectCount: vi.fn(async () => 3), activeWatchCount: vi.fn(() => 4) };
    installWorkspaceTelemetry(second);
    await vi.advanceTimersByTimeAsync(WORKSPACE_SAMPLE_INTERVAL_MS);
    expect(first.activeWatchCount).toHaveBeenCalledTimes(3);
    expect(second.activeWatchCount).toHaveBeenCalledTimes(2);
    _resetWorkspaceTelemetryForTests();
    _resetWorkspaceTelemetryForTests();
    expect(vi.getTimerCount()).toBe(0);
  });
});
