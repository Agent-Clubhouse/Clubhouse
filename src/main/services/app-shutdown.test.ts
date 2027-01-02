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
  replaceFileOverride: undefined as ((filePath: string, body: string, mode?: number) => Promise<void>) | undefined,
}));

vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('../telemetry/lifecycle', () => ({ shutdownStarted: vi.fn(), shutdownStep: vi.fn(), shutdownCompleted: vi.fn() }));
vi.mock('../util/atomic-file', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../util/atomic-file')>();
  return {
    ...actual,
    replaceFile: (...args: Parameters<typeof actual.replaceFile>) =>
      mocks.replaceFileOverride ? mocks.replaceFileOverride(args[0], args[1], args[2]) : actual.replaceFile(...args),
  };
});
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
import { launchesOpen } from './launch-gate';
import { appLog } from './log-service';
import { clearSessionCaptures, trackSessionCapture } from './session-capture-barrier';
import { createSettingsStore, resetAllSettingsStoresForTests } from './settings-store';
import { shutdownStep } from '../telemetry/lifecycle';
import { deferredVoid as deferred } from '../../../test/deferred';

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
  vi.useRealTimers();
  mocks.replaceFileOverride = undefined;
  resetAllSettingsStoresForTests();
  resetAppShutdownForTests();
  clearSessionCaptures();
  setShutdownBegin(() => undefined);
});

describe('app shutdown (#2053)', () => {
  it('closes launches before the quit begin hook and never reopens them', async () => {
    let open: boolean | undefined;
    const begin = vi.fn(() => { open = launchesOpen(); });
    setShutdownBegin(begin);
    await runAppShutdown('quit');
    expect(begin).toHaveBeenCalledOnce();
    expect(open).toBe(false);
    cancelAppShutdown();
    expect(launchesOpen()).toBe(false);
  });

  it('reopens launches after a real guarded update fails', async () => {
    await expect(runAppShutdown('update', undefined, () => {
      expect(launchesOpen()).toBe(false);
      throw new Error('Update validation changed');
    })).rejects.toThrow('Update validation changed');
    expect(mocks.killAll).not.toHaveBeenCalled();
    expect(mocks.restoreAll).not.toHaveBeenCalled();
    cancelAppShutdown();
    expect(launchesOpen()).toBe(true);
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

  it('delays pending_writes until a held settings-store replaceFile is released (#4461)', async () => {
    const writeStarted = deferred();
    const writeGate = deferred();
    mocks.replaceFileOverride = async () => {
      writeStarted.resolve();
      await writeGate.promise;
      events.push('settings-write-finished');
    };

    const store = createSettingsStore('held-settings.json', { count: 0 });
    const savePromise = store.save({ count: 1 });
    await writeStarted.promise;

    const shutdown = runAppShutdown('quit');
    await vi.waitFor(() => expect(events).toContain('bulletins-flushed'));
    await Promise.resolve();
    expect(events).not.toContain('config-restored');

    writeGate.resolve();
    await Promise.all([savePromise, shutdown]);

    expect(events.indexOf('bulletins-flushed')).toBeLessThan(events.indexOf('settings-write-finished'));
    expect(events.indexOf('settings-write-finished')).toBeLessThan(events.indexOf('config-restored'));
    expect(shutdownStep).toHaveBeenCalledWith('pending_writes', expect.any(Number), expect.any(Number), true);
    expect(appLog).not.toHaveBeenCalledWith('core:shutdown', 'warn', expect.any(String), expect.anything());
  });

  it('completes shutdown and logs the timed-out store name when a settings-store write exceeds PERSIST_TIMEOUT_MS (#4461)', async () => {
    vi.useFakeTimers();
    const writeStarted = deferred();
    const writeGate = deferred();
    mocks.replaceFileOverride = async () => {
      writeStarted.resolve();
      await writeGate.promise;
    };

    const store = createSettingsStore('stuck-settings.json', { count: 0 });
    const savePromise = store.save({ count: 1 });
    await writeStarted.promise;

    const shutdown = runAppShutdown('quit');
    // Drain spawns (5ms) so shutdown enters the persist phase and blocks on pending_writes.
    await vi.advanceTimersByTimeAsync(5);
    expect(events).toContain('bulletins-flushed');
    expect(events).not.toContain('config-restored');

    await vi.advanceTimersByTimeAsync(4_999);
    expect(events).not.toContain('config-restored');

    // Hitting the 5s PERSIST_TIMEOUT_MS logs the stuck store name and proceeds to config_restore (10ms).
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(10);
    await shutdown;

    expect(events.at(-1)).toBe('config-restored');
    expect(appLog).toHaveBeenCalledWith(
      'core:shutdown',
      'warn',
      expect.stringContaining('pending store writes'),
      { meta: { timedOut: ['stuck-settings.json'] } },
    );
    expect(shutdownStep).toHaveBeenCalledWith('pending_writes', expect.any(Number), expect.any(Number), false);

    // Release the held write so no dangling promise remains after the test.
    writeGate.resolve();
    await savePromise;
  });
});
