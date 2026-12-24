import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  agentWorkOpen, assertLaunchesOpen, closeAgentWork,
  closeLaunches, hasAgentWorkInFlight, LaunchesClosedError, launchesOpen,
  reopenLaunches, runAgentWork, whenAgentWorkOpen,
} from './launch-gate';

afterEach(() => reopenLaunches());

describe('launch gate', () => {
  it('refuses launches once closed, and allows them again after reopening', () => {
    expect(launchesOpen()).toBe(true);
    expect(() => assertLaunchesOpen()).not.toThrow();
    closeLaunches('quitting');
    expect(launchesOpen()).toBe(false);
    expect(() => assertLaunchesOpen()).toThrow(LaunchesClosedError);
    expect(() => assertLaunchesOpen()).toThrow('Clubhouse is quitting; not starting new agents');
    reopenLaunches();
    expect(() => assertLaunchesOpen()).not.toThrow();
  });

  it('closes launches without canceling work already in flight', async () => {
    let finish!: () => void;
    const held = new Promise<void>((resolve) => { finish = resolve; });
    const work = runAgentWork('existing-work', () => held);
    try {
      closeLaunches('quitting');
      expect(launchesOpen()).toBe(false);
      expect(agentWorkOpen()).toBe(true);
      expect(hasAgentWorkInFlight('existing-work')).toBe(true);
    } finally {
      finish();
      await work;
    }
    expect(hasAgentWorkInFlight('existing-work')).toBe(false);
  });

  it('leaves the separate agent-work gate and reopen waiters unchanged', async () => {
    closeAgentWork();
    expect(agentWorkOpen()).toBe(false);
    expect(launchesOpen()).toBe(true);
    const released = vi.fn();
    const waiting = whenAgentWorkOpen().then(released);
    await Promise.resolve();
    expect(released).not.toHaveBeenCalled();
    reopenLaunches();
    await waiting;
    expect(released).toHaveBeenCalledOnce();
    expect(agentWorkOpen()).toBe(true);
    expect(launchesOpen()).toBe(true);
  });
});
