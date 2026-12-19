import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const events: string[] = [];
const mocks = vi.hoisted(() => ({
  killAll: vi.fn(),
  stopAllHeadless: vi.fn(),
  stopAllChat: vi.fn(),
  flushTranscripts: vi.fn(),
  checkpointsIdle: vi.fn(),
  flushConfigs: vi.fn(),
  flushGroups: vi.fn(),
  flushBulletins: vi.fn(),
  restoreAll: vi.fn(),
  cancelChatStarts: vi.fn(),
  spawnsSettled: vi.fn(),
}));

vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('../telemetry/lifecycle', () => ({ shutdownStarted: vi.fn(), shutdownStep: vi.fn(), shutdownCompleted: vi.fn() }));
vi.mock('./pty-manager', () => ({ killAll: () => mocks.killAll() }));
vi.mock('./headless-manager', () => ({ stopAll: () => mocks.stopAllHeadless() }));
vi.mock('./agent-runtime/chat-spawn', () => ({ stopAllChatAgents: () => mocks.stopAllChat(), cancelAllChatStarts: () => mocks.cancelChatStarts() }));
vi.mock('./agent-system', () => ({ whenSpawnsSettled: () => mocks.spawnsSettled() }));
vi.mock('./agent-runtime/chat-transcript', () => ({ flushAllTranscripts: () => mocks.flushTranscripts() }));
vi.mock('./agent-runtime/checkpoint-tracker', () => ({ whenCheckpointsIdle: () => mocks.checkpointsIdle() }));
vi.mock('./agent-config', () => ({ flushAllAgentConfigs: () => mocks.flushConfigs() }));
vi.mock('./group-project-registry', () => ({ groupProjectRegistry: { flush: () => mocks.flushGroups() } }));
vi.mock('./group-project-bulletin', () => ({ flushAllBulletinBoards: () => mocks.flushBulletins() }));
vi.mock('./config-pipeline', () => ({ restoreAll: () => mocks.restoreAll() }));

import { cancelAppShutdown, resetAppShutdownForTests, runAppShutdown, setShutdownBegin } from './app-shutdown';
import { captureLaunchAdmission, launchesOpen } from './launch-gate';
import { clearSessionCaptures, trackSessionCapture } from './session-capture-barrier';

const step = (name: string, ms = 0) => async () => {
  if (ms) await new Promise((r) => setTimeout(r, ms));
  events.push(name);
};

beforeEach(() => {
  events.length = 0;
  mocks.killAll.mockImplementation(step('pty-stopped'));
  mocks.stopAllHeadless.mockImplementation(step('headless-stopped'));
  // Ending a chat session starts its native-id write, as chat-spawn's cleanup does.
  mocks.stopAllChat.mockImplementation(async () => {
    events.push('chat-stopped');
    trackSessionCapture('chat-agent', (async () => {
      for (let i = 0; i < 8; i++) await Promise.resolve();
      events.push('chat-session-saved');
    })());
  });
  mocks.flushTranscripts.mockImplementation(step('transcripts-flushed'));
  mocks.checkpointsIdle.mockImplementation(step('checkpoints-idle'));
  mocks.flushConfigs.mockImplementation(step('configs-flushed'));
  mocks.flushGroups.mockImplementation(step('groups-flushed'));
  mocks.flushBulletins.mockImplementation(step('bulletins-flushed'));
  mocks.restoreAll.mockImplementation(step('config-restored', 10));
  mocks.cancelChatStarts.mockImplementation(step('chat-starts-cancelled'));
  mocks.spawnsSettled.mockImplementation(step('spawns-settled', 5));
});

afterEach(() => {
  resetAppShutdownForTests();
  clearSessionCaptures();
  setShutdownBegin(() => undefined);
});

describe('app shutdown (#2053)', () => {
  it('invalidates an old admission before the actual quit begin hook and never reopens it', async () => {
    const admitted = captureLaunchAdmission();
    const commit = vi.fn();
    let observed: { open: boolean; admitted: boolean } | undefined;
    const begin = vi.fn(() => {
      observed = { open: launchesOpen(), admitted: admitted() };
      if (admitted()) commit();
    });
    setShutdownBegin(begin);
    await runAppShutdown('quit');
    expect(begin).toHaveBeenCalledOnce();
    expect(observed).toEqual({ open: false, admitted: false });
    expect(commit).not.toHaveBeenCalled();
    cancelAppShutdown();
    expect(launchesOpen()).toBe(false);
    expect(admitted()).toBe(false);
    expect(captureLaunchAdmission()()).toBe(false);
  });

  it.each(['success', 'failure'] as const)('refuses an old %s effect after a real guarded update fails and reopens', async (outcome) => {
    const admitted = captureLaunchAdmission();
    const effect = vi.fn();
    let resolve!: () => void;
    let reject!: (reason: Error) => void;
    const held = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    const completed = held.then(
      () => { if (admitted()) effect('start'); },
      () => { if (admitted()) effect('stop replacement'); },
    );
    await expect(runAppShutdown('update', undefined, () => {
      expect(admitted()).toBe(false);
      throw new Error('Update validation changed');
    })).rejects.toThrow('Update validation changed');
    expect(mocks.killAll).not.toHaveBeenCalled();
    expect(mocks.restoreAll).not.toHaveBeenCalled();
    cancelAppShutdown();
    expect(launchesOpen()).toBe(true);
    if (outcome === 'success') resolve();
    else reject(new Error('late startup failure'));
    await completed;
    expect(effect).not.toHaveBeenCalled();
    expect(admitted()).toBe(false);
    const fresh = captureLaunchAdmission();
    if (fresh()) effect('fresh explicit request');
    expect(effect).toHaveBeenCalledExactlyOnceWith('fresh explicit request');
  });

  it('rejects a guarded update after the drain without stopping agents or restoring their live config', async () => {
    const guard = vi.fn(() => {
      expect(events).toEqual(['chat-starts-cancelled', 'spawns-settled']);
      throw new Error('New work appeared');
    });
    await expect(runAppShutdown('update', undefined, guard)).rejects.toThrow('New work appeared');
    expect(mocks.killAll).not.toHaveBeenCalled();
    expect(mocks.stopAllChat).not.toHaveBeenCalled();
    expect(mocks.stopAllHeadless).not.toHaveBeenCalled();
    expect(mocks.restoreAll).not.toHaveBeenCalled();
    cancelAppShutdown();
    expect(launchesOpen()).toBe(true);
  });

  it('lets spawns settle, stops terminals, chat and headless, saves session ids before the flush, then awaits the restore', async () => {
    await runAppShutdown('update');
    expect(events.slice(0, 2)).toEqual(['chat-starts-cancelled', 'spawns-settled']);
    expect(events.slice(2, 5).sort()).toEqual(['chat-stopped', 'headless-stopped', 'pty-stopped']);
    expect(events.slice(5)).toEqual([
      'chat-session-saved',
      'transcripts-flushed',
      'checkpoints-idle',
      'configs-flushed',
      'groups-flushed',
      'bulletins-flushed',
      'config-restored',
    ]);
  });

  it('closes launches for the whole run and keeps them closed for the exit', async () => {
    let openDuringStop: boolean | undefined;
    mocks.killAll.mockImplementation(async () => { openDuringStop = launchesOpen(); });
    await runAppShutdown('update');
    expect(openDuringStop).toBe(false);
    expect(launchesOpen()).toBe(false);
    cancelAppShutdown();
    expect(launchesOpen()).toBe(true);
  });

  it('the coordinator waits for pre-existing mocked spawn settlement before stopping terminals', async () => {
    let releaseSpawn!: () => void;
    const spawnSettlement = new Promise<void>((resolve) => { releaseSpawn = resolve; })
      .then(() => { events.push('late-spawn-started'); });
    let run: Promise<void> | undefined;
    try {
      // Every drain call observes the same work, created before shutdown starts.
      mocks.spawnsSettled.mockReturnValue(spawnSettlement);
      run = runAppShutdown('quit');
      // The drain has entered, but its in-flight spawn is still held.
      await vi.waitFor(() => expect(mocks.spawnsSettled).toHaveBeenCalledOnce());
      expect(events).toEqual(['chat-starts-cancelled']);
      expect(mocks.killAll).not.toHaveBeenCalled();
    } finally {
      releaseSpawn();
      // runTask races its work against a timeout; joining run alone cannot join
      // a losing settlement operation. Drain both, without masking an assertion.
      await Promise.allSettled([spawnSettlement, ...(run ? [run] : [])]);
    }
    await run;
    expect(mocks.killAll).toHaveBeenCalledOnce();
    expect(events).toContain('late-spawn-started');
    expect(events).toContain('pty-stopped');
    expect(events.indexOf('late-spawn-started')).toBeLessThan(events.indexOf('pty-stopped'));
  });

  it('doesn\'t reopen launches while a run is in progress, or once a quit began', async () => {
    let finishRestore!: () => void;
    mocks.restoreAll.mockImplementation(() => new Promise<void>((r) => { finishRestore = r; }));
    const update = runAppShutdown('update');
    await vi.waitFor(() => expect(mocks.restoreAll).toHaveBeenCalled());
    cancelAppShutdown();
    expect(launchesOpen()).toBe(false);
    finishRestore();
    await update;

    await runAppShutdown('quit');
    cancelAppShutdown();
    expect(launchesOpen()).toBe(false);
  });

  it('stops timers and servers on quit only', async () => {
    const begin = vi.fn();
    setShutdownBegin(begin);
    await runAppShutdown('update');
    expect(begin).not.toHaveBeenCalled();
    cancelAppShutdown();
    await runAppShutdown('quit');
    expect(begin).toHaveBeenCalledOnce();
  });

  it('an update restart and a quit share one run', async () => {
    await Promise.all([runAppShutdown('update'), runAppShutdown('quit')]);
    expect(mocks.killAll).toHaveBeenCalledOnce();
    expect(mocks.restoreAll).toHaveBeenCalledOnce();
  });

  it('still restores config when a runtime stop fails', async () => {
    mocks.stopAllChat.mockRejectedValue(new Error('driver close failed'));
    await runAppShutdown('quit');
    expect(events.at(-1)).toBe('config-restored');
  });
});
