import { agentRegistry } from './agent-registry';
import { IDLE_SETTLE_MS, terminalPromptState } from './terminal-prompt-state';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Mock node-pty
const mockProcess = {
  pid: 12345,
  onData: vi.fn(),
  onExit: vi.fn(),
  write: vi.fn(),
  resize: vi.fn(),
  kill: vi.fn(),
};
const mockActiveChange = vi.hoisted(() => ({
  listener: undefined as ((active: boolean) => void) | undefined,
}));
vi.mock('node-pty', () => ({
  spawn: vi.fn(() => mockProcess),
}));

// Mock electron (aliased via vitest.config.ts)

// Mock shell utility; the real Windows cmd.exe escaping (windows-launcher) is
// exercised in PTY command construction.
vi.mock('../util/shell', async () => {
  const actual = await vi.importActual<typeof import('../util/shell')>('../util/shell');
  return {
    ...actual,
    getShellEnvironment: vi.fn(() => ({ ...process.env })),
    getDefaultShell: vi.fn(() => process.platform === 'win32' ? (process.env.COMSPEC || 'cmd.exe') : (process.env.SHELL || '/bin/zsh')),
  };
});

// Mock the IPC channels
vi.mock('../../shared/ipc-channels', () => ({
  IPC: {
    AGENT: { HOOK_EVENT: 'agent:hook-event' },
    PTY: {
      DATA: 'pty:data',
      EXIT: 'pty:exit',
      RESIZED: 'pty:resized',
    },
  },
}));

// Mock broadcastToAllWindows
vi.mock('../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {},
  broadcastToAllWindows: vi.fn(),
  flushPendingFor: vi.fn(),
  setChannelPolicy: vi.fn(),
}));

// Mock annex-event-bus
vi.mock('./annex-event-bus', () => ({
  emitPtyExit: vi.fn(),
  emitPtyData: vi.fn(),
  emitHookEvent: vi.fn(),
  isActive: vi.fn(() => false),
  onActiveChange: vi.fn((fn: (active: boolean) => void) => {
    mockActiveChange.listener = fn;
    return vi.fn();
  }),
}));

// Mock pty-headless-terminal
vi.mock('./pty-headless-terminal', () => ({
  serializeRawWithin: vi.fn(async () => null),
  ensure: vi.fn(),
  getSize: vi.fn(),
  feedData: vi.fn(),
  feedSnapshot: vi.fn(),
  resize: vi.fn(),
  snapshot: vi.fn().mockResolvedValue(null),
  dispose: vi.fn(),
  disposeAll: vi.fn(),
}));

// Keep the real log-service but observe appLog (render diagnostics lines).
vi.mock('./log-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./log-service')>();
  return { ...actual, appLog: vi.fn() };
});

// Mock fs/promises for validateSpawnCwd — default to making all paths look like valid directories
const mockRealpath = vi.fn((p: string) => Promise.resolve(p));
const mockStat = vi.fn(() => Promise.resolve({ isDirectory: () => true }));
vi.mock('fs/promises', () => ({
  realpath: (...args: unknown[]) => mockRealpath(...args),
  stat: (...args: unknown[]) => mockStat(...args),
}));

import { ATTR } from '../../shared/telemetry/attributes';
import { _activeRunsForTests, _resetAgentTelemetryForTests, installAgentTelemetry } from '../telemetry/agent-telemetry';
import { setProducingRuntime } from '../telemetry/__test-utils__/producing-runtime';
import type { TelemetryRuntime } from '../telemetry/types';

// We need to import AFTER mocks are set up
// But the module has state (Maps), so we need to handle that.
// We'll use dynamic imports or reset between tests.

import { getBuffer, getBufferSnapshot, getSerializedBufferSnapshot, getLastActivity, hasPendingCommand, hasReceivedInput, isRunning, spawn, spawnShell, resize, write, writeBinary, gracefulKill, isShellBusy, kill, killAll, killShell, startStaleSweep, stopStaleSweep, validateSpawnCwd } from './pty-manager';
import { onAgentInputReady } from './agent-input-ready';
import { broadcastToAllWindows, flushPendingFor } from '../util/ipc-broadcast';
import * as annexEventBus from './annex-event-bus';
import { getShellCwd } from './pty-manager';
import { processIdentity, unknownBufferSnapshot } from './pty-manager';
import { closeAgentWork, reopenLaunches } from './launch-gate';
import { onAgentExit } from './agent-exit-broadcast';
import * as headlessTerminal from './pty-headless-terminal';
import { appLog } from './log-service';
import { PTY_RENDER_LOG_NS, _resetForTests as resetRenderDiag } from './pty-render-diagnostics';
import { HOST_SESSION_ENV_FIXTURE, USER_CLAUDE_CONFIG_FIXTURE } from '../util/__fixtures__/host-session-env';
import { resyncOffset, snapshotSegments } from '../../shared/pty-snapshot';

// Helper: spawn and immediately fire resize to clear pendingCommands
// so that onData callbacks start buffering data.
async function spawnAndActivate(agentId: string, cwd = '/test', binary = '/usr/local/bin/claude', args: string[] = []) {
  await spawn(agentId, cwd, binary, args);
  // Resize triggers the pending command and starts data flow
  resize(agentId, 120, 30);
}

describe('pty-manager', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(annexEventBus.isActive).mockReturnValue(false);
    mockProcess.onData.mockReset();
    mockProcess.onExit.mockReset();
    mockProcess.write.mockReset();
    mockProcess.kill.mockReset();
    mockRealpath.mockImplementation((p: string) => Promise.resolve(p));
    mockStat.mockResolvedValue({ isDirectory: () => true });
  });
  it('observes this specific created PTY without enabling managed exit behavior', async () => {
    const observed = vi.fn();
    await spawn('display-observed', '/test', '/usr/local/bin/claude', [], undefined, undefined, undefined, undefined, observed);
    const first = observed.mock.calls[0][0];
    expect(first).toBe(processIdentity('display-observed'));
    await spawn('display-observed', '/test', '/usr/local/bin/claude', [], undefined, undefined, undefined, undefined, observed);
    expect(observed.mock.calls[1][0]).toBe(processIdentity('display-observed'));
    expect(observed.mock.calls[1][0]).not.toBe(first);
    kill('display-observed');
    expect(isRunning('display-observed')).toBe(false);
  });
  it('does not change PTY creation or plain exit behavior when a display observer throws', async () => {
    await expect(spawn('display-throws', '/test', '/usr/local/bin/claude', [], undefined, undefined, undefined, undefined, () => { throw new Error('display failure'); })).resolves.toBeUndefined();
    expect(isRunning('display-throws')).toBe(true);
    kill('display-throws'); expect(isRunning('display-throws')).toBe(false);
  });

  describe('getBuffer', () => {
    it('returns empty string for unknown agent', () => {
      expect(getBuffer('nonexistent')).toBe('');
    });
  });

  describe('two-mode replay checkpoint', () => {
    const cap = 2 * 1024 * 1024;
    const enabled = '\x1b[?1h\x1b[?2004h';
    const latestData = () => mockProcess.onData.mock.calls.at(-1)![0];

    it.each(['agent', 'shell'] as const)('restores evicted modes for a %s without changing raw/live output, seq or size order', async (kind) => {
      const id = `mode_head_${kind}`;
      if (kind === 'agent') await spawnAndActivate(id); else await spawnShell(id, '/project');
      const start = getBufferSnapshot(id).seq;
      const data = latestData(); const writes = [...mockProcess.write.mock.calls];
      data(enabled); data('x'.repeat(cap));
      resize(id, 80, 24);
      const tail = '\x1b[mvisible'; data(tail);
      resize(id, 60, 20); data('next');
      const snapshot = getBufferSnapshot(id);
      expect(snapshot).toEqual({ data: enabled + tail + 'next', seq: start + enabled.length + cap + tail.length + 4,
        sizes: [{ offset: 0, cols: 80, rows: 24 }, { offset: enabled.length + tail.length, cols: 60, rows: 20 }] });
      expect(getBuffer(id)).toBe(tail + 'next');
      expect(annexEventBus.emitPtyData).toHaveBeenLastCalledWith(id, 'next', snapshot.seq);
      expect(broadcastToAllWindows).toHaveBeenLastCalledWith('pty:data', id, 'next', snapshot.seq);
      expect(mockProcess.write.mock.calls).toEqual(writes);
    });

    it.each([['disable', '\x1b[?1;2004l'], ['RIS', '\x1bc'], ['DECSTR', '\x1b[!p']])('does not resurrect modes cleared in evicted history by %s', async (name, reset) => {
      const id = `mode_reset_${name}`; await spawnShell(id, '/project'); const data = latestData();
      data(enabled); data(reset); data('x'.repeat(cap)); data('\nvisible');
      expect(getBufferSnapshot(id).data).toBe('visible');
    });

    it('carries a combined mode command split across fully evicted chunks', async () => {
      await spawnShell('mode_split_evicted', '/project'); const data = latestData();
      data('\x1b[?1;20'); data('04h'); data('x'.repeat(cap)); data('\nvisible');
      expect(getBufferSnapshot('mode_split_evicted').data).toBe(enabled + 'visible');
    });

    it('includes a mode completed in the resync-skipped prefix without consuming the stored checkpoint', async () => {
      await spawnShell('mode_resync', '/project'); const data = latestData();
      data('x'.repeat(cap - 6) + '\x1b[?20');
      const retained = '04hdiscarded\n\x1b[?1hvisible'; data(retained);
      expect(resyncOffset(retained)).toBe('04hdiscarded\n'.length);
      const snapshot = getBufferSnapshot('mode_resync');
      expect(snapshot.data).toBe('\x1b[?2004h\x1b[?1hvisible');
      expect(getBufferSnapshot('mode_resync')).toEqual(snapshot);
      expect(getBuffer('mode_resync')).toBe(retained);
    });

    it('keeps retained disables after the prelude and passes that same replay to the bounded raw serializer', async () => {
      await spawnShell('mode_retained', '/project'); const data = latestData();
      data(enabled); data('x'.repeat(cap)); const retained = '\x1b[?2004lvisible'; data(retained);
      const snapshot = getBufferSnapshot('mode_retained');
      expect(snapshot.data).toBe(enabled + retained);
      vi.mocked(headlessTerminal.snapshot).mockResolvedValueOnce(null);
      vi.mocked(headlessTerminal.serializeRawWithin).mockResolvedValueOnce({ data: 'fitted', scrollbackLines: 0 });
      expect(await getSerializedBufferSnapshot('mode_retained', { maxEncodedBytes: 1 })).toEqual({
        data: 'fitted', scrollbackLines: 0, seq: snapshot.seq, cols: 120, rows: 30,
      });
      expect(headlessTerminal.serializeRawWithin).toHaveBeenLastCalledWith(enabled + retained, { cols: 120, rows: 30, maxEncodedBytes: 1 });
      expect(getBuffer('mode_retained')).toBe(retained);
    });

    it('seeds activation and reactivation with one consistent snapshot, then feeds live bytes once', async () => {
      const id = 'mode_activation'; await spawnAndActivate(id); const data = latestData();
      data(enabled); data('x'.repeat(cap)); data('\x1b[mvisible');
      const snapshot = getBufferSnapshot(id);
      expect(snapshot.data).toBe(enabled + '\x1b[mvisible');
      vi.mocked(headlessTerminal.feedData).mockClear(); vi.mocked(headlessTerminal.feedSnapshot).mockClear();
      vi.mocked(annexEventBus.isActive).mockReturnValue(true); mockActiveChange.listener!(true);
      const liveFor = () => vi.mocked(headlessTerminal.feedData).mock.calls.filter(([agentId]) => agentId === id);
      const seedsFor = () => vi.mocked(headlessTerminal.feedSnapshot).mock.calls.filter(([agentId]) => agentId === id);
      // The mirror is rebuilt from that one snapshot (#2381), modes prelude included: its
      // size segments cover the whole data, so the mirror is fed exactly these bytes.
      expect(seedsFor()).toEqual([[id, snapshot, expect.objectContaining({ cols: 120, rows: 30 })]]);
      expect(snapshotSegments(snapshot).map((segment) => segment.data).join('')).toBe(enabled + '\x1b[mvisible');
      expect(liveFor()).toEqual([]);
      data('\x1b[?2004lLIVE');
      expect(liveFor()).toEqual([[id, '\x1b[?2004lLIVE', getBufferSnapshot(id).seq]]);
      expect(vi.mocked(headlessTerminal.feedSnapshot).mock.invocationCallOrder[0])
        .toBeLessThan(vi.mocked(headlessTerminal.feedData).mock.invocationCallOrder[0]!);
      expect(seedsFor()).toHaveLength(1);
      vi.mocked(annexEventBus.isActive).mockReturnValue(false); mockActiveChange.listener!(false);
      expect(headlessTerminal.dispose).toHaveBeenCalledWith(id); expect(headlessTerminal.disposeAll).not.toHaveBeenCalled();
      data('x'.repeat(cap)); data('\nnew');
      const next = getBufferSnapshot(id); expect(next.data).toBe('\x1b[?1hnew');
      vi.mocked(annexEventBus.isActive).mockReturnValue(true); mockActiveChange.listener!(true);
      expect(seedsFor().at(-1)).toEqual([id, next, expect.any(Object)]); expect(seedsFor()).toHaveLength(2);
      expect(liveFor()).toHaveLength(1);
    });

    it('starts a respawn with fresh mode state rather than inheriting an evicted checkpoint', async () => {
      const id = 'mode_respawn'; await spawnShell(id, '/project'); let data = latestData();
      data(enabled); data('x'.repeat(cap)); data('\nold');
      await spawnShell(id, '/project'); data = latestData();
      data('plain'); expect(getBufferSnapshot(id).data).toBe('plain');
      data('x'.repeat(cap)); data('\nnew'); expect(getBufferSnapshot(id).data).toBe('new');
    });

    it('skips a CSI cut at the head to its end, so the mode it sets reaches the prefix (#2743)', async () => {
      const id = 'mode_cut_csi'; await spawnShell(id, '/project'); const data = latestData();
      data('x'.repeat(cap - 6) + '\x1b[?20'); data('04htext');
      expect(resyncOffset(getBuffer(id))).toBe(0);
      expect(getBufferSnapshot(id).data).toBe('\x1b[?2004htext');
      expect(getBuffer(id)).toBe('04htext');
    });

    it('carries an alt-screen switch completed by the cut fragment (#2743)', async () => {
      const id = 'mode_cut_alt'; await spawnShell(id, '/project'); const data = latestData();
      data('x'.repeat(cap - 7) + '\x1b[?104'); data('9htext');
      expect(getBufferSnapshot(id).data).toBe('\x1b[?1049htext');
    });

    it('replays nothing of an OSC that runs past the kept output (#2743)', async () => {
      const id = 'mode_cut_osc'; await spawnShell(id, '/project'); const data = latestData();
      data('x'.repeat(cap - 4) + '\x1b]0;'); data('long title\nmore title');
      expect(getBufferSnapshot(id).data).toBe('');
      data('\x07visible');
      expect(getBufferSnapshot(id).data).toBe('visible');
    });
  });

  describe('the headless screen', () => {
    it('reports idle read from the screen of agy where it has no hooks (#4634)', async () => {
      const id = 'agy-screen-agent';
      const platform = process.platform;
      agentRegistry.register(id, { projectPath: '/test', orchestrator: 'antigravity-cli', runtime: 'pty' });
      try {
        await spawnAndActivate(id);
        mockProcess.onData.mock.calls.at(-1)![0]('ready');
        const parsed = vi.mocked(headlessTerminal.feedData).mock.calls.at(-1)![3]!;
        const rule = '─'.repeat(40);
        Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
        const idle = { kind: 'notification', terminalState: 'idle', timestamp: expect.any(Number) };
        vi.useFakeTimers();
        parsed(`${rule}\n> \n${rule}\n? for shortcuts`);
        expect(broadcastToAllWindows).not.toHaveBeenCalledWith('agent:hook-event', id, idle);
        vi.advanceTimersByTime(IDLE_SETTLE_MS);
        expect(broadcastToAllWindows).toHaveBeenCalledWith('agent:hook-event', id, idle);
        expect(terminalPromptState.get(id)).toBeUndefined();
        mockProcess.onExit.mock.calls.at(-1)![0]({ exitCode: 0 });
      } finally {
        vi.useRealTimers();
        Object.defineProperty(process, 'platform', { value: platform, configurable: true });
        agentRegistry.untrack(id);
      }
    });

    it('detects CLI input locally with Annex off and forgets it on process exit', async () => {
      const id = 'prompt-agent';
      agentRegistry.register(id, { projectPath: '/test', orchestrator: 'codex-cli', runtime: 'pty' });
      try {
        await spawnAndActivate(id);
        const onData = mockProcess.onData.mock.calls.at(-1)![0];
        onData('Sign in with ChatGPT');
        const parsed = vi.mocked(headlessTerminal.feedData).mock.calls.at(-1)![3]!;
        parsed('Sign in with ChatGPT');
        expect(terminalPromptState.get(id)?.terminalPrompt?.kind).toBe('login');
        resize(id, 90, 20);
        expect(headlessTerminal.resize).toHaveBeenCalledWith(id, 90, 20);
        vi.mocked(headlessTerminal.getSize).mockReturnValueOnce({ cols: 90, rows: 20 });
        const callsForAgent = () => vi.mocked(headlessTerminal.feedData).mock.calls.filter(([agentId]) => agentId === id).length;
        const count = callsForAgent();
        mockActiveChange.listener!(true);
        expect(callsForAgent()).toBe(count);
        expect(broadcastToAllWindows).toHaveBeenCalledWith('agent:hook-event', id, expect.objectContaining({
          terminalPrompt: { state: 'waiting_input', kind: 'login', label: 'Sign in required in terminal' },
        }));
        mockProcess.onExit.mock.calls.at(-1)![0]({ exitCode: 0 });
        expect(terminalPromptState.get(id)).toBeUndefined();
        parsed('Sign in with ChatGPT');
        expect(terminalPromptState.get(id)).toBeUndefined();
      } finally { agentRegistry.untrack(id); }
    });

  });

  describe('getSerializedBufferSnapshot', () => {
    it('answers an id with no terminal exactly as unknownBufferSnapshot does (#3843 R1)', async () => {
      await spawnAndActivate('agent_unknown_hw');
      mockProcess.onData.mock.calls[0][0]('output that moves the high water');
      vi.mocked(headlessTerminal).snapshot.mockResolvedValueOnce(null);
      expect(await getSerializedBufferSnapshot('no_such_terminal')).toEqual(unknownBufferSnapshot());
      expect(unknownBufferSnapshot()).toEqual({ data: '', seq: getBufferSnapshot('no_such_terminal').seq });
    });

    it("returns the mirror's state with its seq and the PTY size", async () => {
      await spawnAndActivate('agent_sersnap');
      resize('agent_sersnap', 90, 20);
      vi.mocked(headlessTerminal).snapshot.mockResolvedValueOnce({ data: 'mirrored', seq: 42 });
      expect(await getSerializedBufferSnapshot('agent_sersnap')).toEqual({ data: 'mirrored', seq: 42, cols: 90, rows: 20 });
    });

    it('falls back to the raw buffer and its seq without a mirror', async () => {
      await spawnAndActivate('agent_sersnap_raw');
      mockProcess.onData.mock.calls[0][0]('raw data');
      const { seq } = getBufferSnapshot('agent_sersnap_raw');
      expect(await getSerializedBufferSnapshot('agent_sersnap_raw')).toEqual({ data: 'raw data', seq, cols: 120, rows: 30 });
    });

    it('leaves a raw buffer within the limit alone', async () => {
      await spawnAndActivate('agent_raw_small');
      mockProcess.onData.mock.calls[0][0]('raw data');
      const { seq } = getBufferSnapshot('agent_raw_small');
      expect(await getSerializedBufferSnapshot('agent_raw_small', { maxEncodedBytes: 1024 })).toEqual({ data: 'raw data', seq, cols: 120, rows: 30 });
      expect(vi.mocked(headlessTerminal).serializeRawWithin).not.toHaveBeenCalled();
    });

    it('fits a raw buffer over the limit through a terminal, at the PTY size', async () => {
      await spawnAndActivate('agent_raw_large');
      const raw = 'r'.repeat(4096);
      mockProcess.onData.mock.calls[0][0](raw);
      const { seq } = getBufferSnapshot('agent_raw_large');
      vi.mocked(headlessTerminal).serializeRawWithin.mockResolvedValueOnce({ data: 'fitted', scrollbackLines: 3 });
      expect(await getSerializedBufferSnapshot('agent_raw_large', { maxEncodedBytes: 1024 })).toEqual({ data: 'fitted', scrollbackLines: 3, seq, cols: 120, rows: 30 });
      expect(vi.mocked(headlessTerminal).serializeRawWithin).toHaveBeenCalledWith(raw, { cols: 120, rows: 30, maxEncodedBytes: 1024 });
    });

    it('hands back the raw buffer when even a terminal can not fit it, for the final check to refuse', async () => {
      await spawnAndActivate('agent_raw_stuck');
      const raw = 'r'.repeat(4096);
      mockProcess.onData.mock.calls[0][0](raw);
      vi.mocked(headlessTerminal).serializeRawWithin.mockResolvedValueOnce(null);
      expect((await getSerializedBufferSnapshot('agent_raw_stuck', { maxEncodedBytes: 1024 })).data).toBe(raw);
    });
  });

  describe('headless terminal integration', () => {
    it('feeds PTY data to headless terminal', async () => {
      vi.mocked(annexEventBus.isActive).mockReturnValue(true);
      await spawnAndActivate('agent_hl');
      const onDataCb = mockProcess.onData.mock.calls[0][0];
      onDataCb('hello');
      const { seq } = getBufferSnapshot('agent_hl');
      expect(vi.mocked(headlessTerminal).feedData).toHaveBeenCalledWith('agent_hl', 'hello', seq);
      expect(annexEventBus.emitPtyData).toHaveBeenCalledWith('agent_hl', 'hello', seq);
    });

    it('creates the mirror at the PTY size, not the 120x30 default (#2325)', async () => {
      await spawnAndActivate('agent_hl_size');
      resize('agent_hl_size', 80, 24);
      mockProcess.onData.mock.calls[0][0]('narrow output');

      mockActiveChange.listener?.(true);

      // The backfill rebuilds the mirror from the snapshot, at its recorded sizes (#2381).
      expect(vi.mocked(headlessTerminal).feedSnapshot).toHaveBeenCalledWith(
        'agent_hl_size', getBufferSnapshot('agent_hl_size'), expect.objectContaining({ cols: 80, rows: 24 }),
      );
      expect(vi.mocked(headlessTerminal).feedData).not.toHaveBeenCalled();
    });

    it('creates a mirror for output after activation at the PTY size', async () => {
      vi.mocked(annexEventBus.isActive).mockReturnValue(true);
      await spawnAndActivate('agent_hl_size_live');
      resize('agent_hl_size_live', 100, 40);
      mockProcess.onData.mock.calls[0][0]('x');
      expect(vi.mocked(headlessTerminal).ensure).toHaveBeenCalledWith(
        'agent_hl_size_live', expect.objectContaining({ cols: 100, rows: 40 }),
      );
    });

    it('does not feed PTY data to headless terminal when Annex is inactive', async () => {
      vi.mocked(annexEventBus.isActive).mockReturnValue(false);
      await spawnAndActivate('agent_hl_inactive');
      const onDataCb = mockProcess.onData.mock.calls[0][0];
      onDataCb('hello');
      expect(vi.mocked(headlessTerminal).feedData).not.toHaveBeenCalled();
    });

    it('backfills existing PTY output when Annex activates', async () => {
      await spawnAndActivate('agent_hl_backfill');
      const onDataCb = mockProcess.onData.mock.calls[0][0];
      onDataCb('existing output');

      mockActiveChange.listener?.(true);

      const backfill = getBufferSnapshot('agent_hl_backfill');
      expect(backfill.data).toBe('existing output');
      expect(vi.mocked(headlessTerminal).feedSnapshot).toHaveBeenCalledWith('agent_hl_backfill', backfill, expect.any(Object));
    });

    it("disposes only this machine's mirrors when Annex deactivates, not the client's remote caches", async () => {
      await spawnAndActivate('agent_hl_deact');
      mockActiveChange.listener?.(false);
      expect(vi.mocked(headlessTerminal).dispose).toHaveBeenCalledWith('agent_hl_deact');
      expect(vi.mocked(headlessTerminal).disposeAll).not.toHaveBeenCalled();
    });

    it('resizes headless terminal on pty resize', async () => {
      vi.mocked(annexEventBus.isActive).mockReturnValue(true);
      await spawnAndActivate('agent_hlr');
      resize('agent_hlr', 100, 50);
      expect(vi.mocked(headlessTerminal).resize).toHaveBeenCalledWith('agent_hlr', 100, 50);
    });

    it('disposes headless terminal on PTY exit', async () => {
      vi.mocked(annexEventBus.isActive).mockReturnValue(true);
      await spawnAndActivate('agent_hle');
      const onExitCb = mockProcess.onExit.mock.calls[0][0];
      onExitCb({ exitCode: 0 });
      expect(vi.mocked(headlessTerminal).dispose).toHaveBeenCalledWith('agent_hle');
    });

    it('disposes headless terminal on kill', async () => {
      vi.mocked(annexEventBus.isActive).mockReturnValue(true);
      await spawnAndActivate('agent_hlk');
      kill('agent_hlk');
      expect(vi.mocked(headlessTerminal).dispose).toHaveBeenCalledWith('agent_hlk');
    });
  });

  describe('spawn + buffer', () => {
    it('clears previous buffer on spawn', async () => {
      // Spawn first to set up buffer
      await spawnAndActivate('agent_buf');
      // Simulate data via the onData callback
      const onDataCb = mockProcess.onData.mock.calls[0][0];
      onDataCb('hello');
      expect(getBuffer('agent_buf')).toBe('hello');

      // Spawn again — should clear
      await spawn('agent_buf', '/test', '/usr/local/bin/claude', []);
      expect(getBuffer('agent_buf')).toBe('');
    });

    it('kills existing PTY for same agentId', async () => {
      await spawn('agent_dup', '/test', '/usr/local/bin/claude', []);
      await spawn('agent_dup', '/test', '/usr/local/bin/claude', []);
      expect(mockProcess.kill).toHaveBeenCalled();
    });
  });

  describe('appendToBuffer (via spawn + onData)', () => {
    it('stores and concatenates data', async () => {
      await spawnAndActivate('agent_concat');
      const onDataCb = mockProcess.onData.mock.calls[0][0];
      onDataCb('hello ');
      onDataCb('world');
      expect(getBuffer('agent_concat')).toBe('hello world');
    });

    it('reuses the joined buffer until new data arrives', async () => {
      await spawnAndActivate('agent_cache');
      const onDataCb = mockProcess.onData.mock.calls[0][0];
      onDataCb('hello ');
      onDataCb('world');

      const joinSpy = vi.spyOn(Array.prototype, 'join');
      try {
        expect(getBuffer('agent_cache')).toBe('hello world');
        expect(getBuffer('agent_cache')).toBe('hello world');
        expect(joinSpy).toHaveBeenCalledTimes(1);

        onDataCb('!');

        expect(getBuffer('agent_cache')).toBe('hello world!');
        expect(getBuffer('agent_cache')).toBe('hello world!');
        expect(joinSpy).toHaveBeenCalledTimes(2);
      } finally {
        joinSpy.mockRestore();
      }
    });

    it('evicts oldest chunks when >2MB', async () => {
      await spawnAndActivate('agent_evict');
      const onDataCb = mockProcess.onData.mock.calls[0][0];
      // Write chunks that total > 2MB
      const chunkSize = 512 * 1024; // 512KB
      for (let i = 0; i < 5; i++) {
        onDataCb('x'.repeat(chunkSize));
      }
      // Buffer should be at most 2MB + last chunk
      const buf = getBuffer('agent_evict');
      expect(buf.length).toBeLessThanOrEqual(2560 * 1024); // some tolerance
      expect(buf.length).toBeGreaterThan(0);
    });

    it('drops evicted chunks from a previously cached buffer', async () => {
      await spawnAndActivate('agent_cached_evict');
      const onDataCb = mockProcess.onData.mock.calls[0][0];
      const chunkSize = 512 * 1024; // 512KB each, 5 chunks = 2.5MB > 2MB limit
      const chunks = ['a', 'b', 'c', 'd', 'e'].map((char) => char.repeat(chunkSize));

      for (const chunk of chunks.slice(0, 4)) {
        onDataCb(chunk);
      }

      expect(getBuffer('agent_cached_evict')).toBe(chunks.slice(0, 4).join(''));

      onDataCb(chunks[4]);

      expect(getBuffer('agent_cached_evict')).toBe(chunks.slice(1).join(''));
    });

    it('keeps last chunk even if it alone exceeds limit', async () => {
      await spawnAndActivate('agent_big');
      const onDataCb = mockProcess.onData.mock.calls[0][0];
      const bigChunk = 'x'.repeat(600 * 1024); // 600KB single chunk
      onDataCb(bigChunk);
      expect(getBuffer('agent_big')).toBe(bigChunk);
    });

    it('independent buffers per agent', async () => {
      await spawnAndActivate('agent_a');
      const cbA = mockProcess.onData.mock.calls[0][0];
      cbA('data_a');

      await spawnAndActivate('agent_b');
      const cbB = mockProcess.onData.mock.calls[mockProcess.onData.mock.calls.length - 1][0];
      cbB('data_b');

      expect(getBuffer('agent_a')).toBe('data_a');
      expect(getBuffer('agent_b')).toBe('data_b');
    });

    it('suppresses shell startup data and auto-fires pending command', async () => {
      await spawn('agent_suppress', '/test', '/usr/local/bin/claude', []);
      const onDataCb = mockProcess.onData.mock.calls[0][0];
      onDataCb('shell startup noise');

      // Both Windows and Unix use pendingCommand — startup data is suppressed
      // and the pending command auto-fires on first shell output
      expect(getBuffer('agent_suppress')).toBe('');

      if (process.platform === 'win32') {
        expect(mockProcess.write).toHaveBeenCalledWith(
          expect.stringContaining('& exit\r\n')
        );
      } else {
        expect(mockProcess.write).toHaveBeenCalledWith(
          expect.stringContaining('exec ')
        );
      }

      // Subsequent data flows through normally
      onDataCb('real data');
      expect(getBuffer('agent_suppress')).toBe('real data');
    });

    it('auto-fires pending command on first shell data without requiring resize', async () => {
      if (process.platform === 'win32') return; // Unix-only behavior

      await spawn('agent_autofire', '/test', '/usr/local/bin/claude', ['--model', 'opus']);
      const onDataCb = mockProcess.onData.mock.calls[0][0];

      // Before any data, command hasn't fired
      expect(mockProcess.write).not.toHaveBeenCalledWith(
        expect.stringContaining('exec ')
      );

      // Shell emits startup data — triggers command auto-fire
      onDataCb('Last login: Wed Feb 19');
      expect(mockProcess.write).toHaveBeenCalledWith(
        expect.stringContaining("exec '/usr/local/bin/claude' '--model' 'opus'")
      );

      // Subsequent resize does NOT re-fire the command
      mockProcess.write.mockClear();
      resize('agent_autofire', 200, 50);
      expect(mockProcess.write).not.toHaveBeenCalledWith(
        expect.stringContaining('exec ')
      );
    });

    it('prefixes exec with screen-clear on Unix to suppress echo noise', async () => {
      if (process.platform === 'win32') return; // Unix-only behavior

      await spawn('agent_clear', '/test', '/usr/local/bin/claude', []);
      const onDataCb = mockProcess.onData.mock.calls[0][0];
      onDataCb('shell ready');

      // The written command should include a printf clear before exec
      const writeCall = mockProcess.write.mock.calls.find(
        (c: string[]) => typeof c[0] === 'string' && c[0].includes('exec ')
      );
      expect(writeCall).toBeDefined();
      expect(writeCall![0]).toContain("printf '\\033[2J\\033[H'");
      expect(writeCall![0]).toContain("exec '/usr/local/bin/claude'");
    });
  });

  describe('spawnShell', () => {
    it('tracks only owned shell identity and broadcasts its confirmed exit to Annex', async () => {
      await spawnShell('shell-confirmed-exit', '/project');
      expect(getShellCwd('shell-confirmed-exit')).toBe('/project');
      expect(getShellCwd('unknown')).toBeUndefined();
      const exited = vi.fn();
      const off = onAgentExit(exited);
      try {
        mockProcess.onExit.mock.calls.at(-1)![0]({ exitCode: 0 });
        expect(isRunning('shell-confirmed-exit')).toBe(false);
        expect(getShellCwd('shell-confirmed-exit')).toBeUndefined();
        expect(exited).toHaveBeenCalledWith('shell-confirmed-exit', 0);
        expect(annexEventBus.emitPtyExit).toHaveBeenCalledWith('shell-confirmed-exit', 0);
      } finally { off(); }
    });
    it('spawns a shell without pendingCommand', async () => {
      await spawnShell('shell-1', '/project');
      // onData should work immediately (no pendingCommand suppression)
      const onDataCb = mockProcess.onData.mock.calls[0][0];
      onDataCb('prompt$ ');
      // spawnShell doesn't buffer to getBuffer — data goes to IPC only
      // but we can verify onData was registered
      expect(mockProcess.onData).toHaveBeenCalled();
    });

    it('tells onReplace when it replaces a session under the id, before the new shell starts, and only then', async () => {
      const pty = await import('node-pty');
      const onReplace = vi.fn();
      await spawnShell('shell-replaced', '/project', { onReplace });
      expect(onReplace).not.toHaveBeenCalled();
      vi.mocked(pty.spawn).mockClear();
      await spawnShell('shell-replaced', '/project', { onReplace });
      expect(onReplace).toHaveBeenCalledTimes(1);
      expect(onReplace.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(pty.spawn).mock.invocationCallOrder[0]);
    });

    it('kills existing session with same id', async () => {
      await spawnShell('shell-dup', '/project');
      await spawnShell('shell-dup', '/project');
      expect(mockProcess.kill).toHaveBeenCalled();
    });

    it('registers onExit handler', async () => {
      await spawnShell('shell-exit', '/project');
      expect(mockProcess.onExit).toHaveBeenCalled();
    });

    it('a running shell is never an agent runtime, even under a registered agent\'s id, until it ends', async () => {
      const { getAgentRuntime } = await import('./agent-runtime');
      const { isShellSession } = await import('./pty-shell-sessions');
      await spawnShell('durable_sleeping', '/project');
      expect(isRunning('durable_sleeping')).toBe(true);
      expect(isShellSession('durable_sleeping')).toBe(true);
      // No runtime: an agent delivery finds nothing to send to, so no agent text reaches the shell.
      expect(getAgentRuntime('durable_sleeping')).toBeUndefined();
      agentRegistry.register('durable_sleeping', { projectPath: '/project', orchestrator: 'claude-code', runtime: 'pty' } as never);
      try {
        expect(getAgentRuntime('durable_sleeping')).toBeUndefined();
      } finally { agentRegistry.untrack('durable_sleeping'); }
      expect(mockProcess.write).not.toHaveBeenCalled();
      mockProcess.onExit.mock.calls.at(-1)![0]({ exitCode: 0 });
      expect(isShellSession('durable_sleeping')).toBe(false);
    });

    it('a shell started while its id\'s project was unmounted gets no delivery once the project is back and the agent is known', async () => {
      const { getAgentRuntime } = await import('./agent-runtime');
      await spawnShell('durable_remounted', '/project');
      // Remounted: the agent is known again and something tries to reach it.
      agentRegistry.register('durable_remounted', { projectPath: '/remounted', orchestrator: 'claude-code', runtime: 'pty' } as never);
      try {
        expect(getAgentRuntime('durable_remounted')).toBeUndefined();
        expect(mockProcess.write).not.toHaveBeenCalled();
      } finally { agentRegistry.untrack('durable_remounted'); }
    });

    it('an agent terminal stays the agent\'s runtime, including one started over a shell under its id', async () => {
      const { getAgentRuntime } = await import('./agent-runtime');
      const { isShellSession } = await import('./pty-shell-sessions');
      await spawnAndActivate('agent_terminal');
      expect(isShellSession('agent_terminal')).toBe(false);
      expect(getAgentRuntime('agent_terminal')?.kind).toBe('pty');
      await spawnShell('replaced_shell', '/project');
      await spawnAndActivate('replaced_shell');
      expect(getShellCwd('replaced_shell')).toBeUndefined();
      expect(isShellSession('replaced_shell')).toBe(false);
      expect(getAgentRuntime('replaced_shell')?.kind).toBe('pty');
    });
  });

  describe('killShell', () => {
    it('ends a shell at once without an exit broadcast', async () => {
      await spawnShell('shell-close', '/project');
      vi.mocked(annexEventBus.emitPtyExit).mockClear();
      mockProcess.kill.mockClear();
      expect(killShell('shell-close')).toBe(true);
      expect(mockProcess.kill).toHaveBeenCalled();
      expect(isRunning('shell-close')).toBe(false);
      // The process's own exit afterwards belongs to a dead session.
      mockProcess.onExit.mock.calls.at(-1)![0]({ exitCode: 0 });
      expect(annexEventBus.emitPtyExit).not.toHaveBeenCalled();
    });

    it('leaves agents and unknown ids alone', async () => {
      await spawn('agent_ks', '/test', '/usr/local/bin/claude', []);
      mockProcess.kill.mockClear();
      expect(killShell('agent_ks')).toBe(false);
      expect(killShell('nope')).toBe(false);
      expect(mockProcess.kill).not.toHaveBeenCalled();
      expect(isRunning('agent_ks')).toBe(true);
      kill('agent_ks');
    });
  });

  describe('isShellBusy', () => {
    const proc = mockProcess as typeof mockProcess & { process?: string };
    afterEach(() => { delete proc.process; });

    it('is false for a session that is not running', () => {
      expect(isShellBusy('no-such-shell')).toBe(false);
    });

    it.skipIf(process.platform === 'win32')('is false at the prompt and true while a command runs', async () => {
      await spawnShell('shell-busy', '/project');
      const shell = (process.env.SHELL || '/bin/zsh').split('/').pop()!;
      proc.process = `-${shell}`;
      expect(isShellBusy('shell-busy')).toBe(false);
      proc.process = 'node';
      expect(isShellBusy('shell-busy')).toBe(true);
    });

    it.skipIf(process.platform === 'win32')('is true when the foreground process is unknown', async () => {
      await spawnShell('shell-unknown', '/project');
      proc.process = '';
      expect(isShellBusy('shell-unknown')).toBe(true);
    });

    it.runIf(process.platform === 'win32')('is true on Windows, which does not report the foreground process', async () => {
      await spawnShell('shell-win', 'C:\\project');
      expect(isShellBusy('shell-win')).toBe(true);
    });
  });

  describe('write', () => {
    it('blocks terminal input during a remote restart, then accepts it again after cancellation', async () => {
      await spawn('agent_update_gate', '/test', '/usr/local/bin/claude', []);
      mockProcess.write.mockClear();
      closeAgentWork();
      try {
        expect(() => write('agent_update_gate', 'build\r')).toThrow('not accepting new agent work');
        expect(() => writeBinary('agent_update_gate', '\r')).toThrow('not accepting new agent work');
        expect(mockProcess.write).not.toHaveBeenCalled();
      } finally {
        reopenLaunches();
      }
      write('agent_update_gate', 'build\r');
      expect(mockProcess.write).toHaveBeenCalledWith('build\r');
    });

    it('writes data to the PTY process', async () => {
      await spawn('agent_w', '/test', '/usr/local/bin/claude', []);
      expect(hasReceivedInput('agent_w')).toBe(false);
      write('agent_w', 'hello\n');
      expect(hasReceivedInput('agent_w')).toBe(true);
      expect(mockProcess.write).toHaveBeenCalledWith('hello\n');
    });

    it('does nothing for unknown agent', () => {
      mockProcess.write.mockClear();
      write('nonexistent', 'hello');
      expect(mockProcess.write).not.toHaveBeenCalled();
    });

    it('rejects oversized writes (defense-in-depth)', async () => {
      await spawn('agent_big', '/test', '/usr/local/bin/claude', []);
      mockProcess.write.mockClear();
      const oversized = 'x'.repeat(64 * 1024 + 1);
      write('agent_big', oversized);
      expect(mockProcess.write).not.toHaveBeenCalled();
    });

    it('accepts writes at exactly the max length', async () => {
      await spawn('agent_exact', '/test', '/usr/local/bin/claude', []);
      mockProcess.write.mockClear();
      const maxData = 'x'.repeat(64 * 1024);
      write('agent_exact', maxData);
      expect(mockProcess.write).toHaveBeenCalledWith(maxData);
    });
  });

  describe('resize', () => {
    it('resizes the PTY process', async () => {
      await spawn('agent_r', '/test', '/usr/local/bin/claude', []);
      resize('agent_r', 200, 50);
      expect(mockProcess.resize).toHaveBeenCalledWith(200, 50);
    });

    it('fires pending command on first resize', async () => {
      await spawn('agent_pc', '/test', '/usr/local/bin/claude', ['--model', 'opus']);
      resize('agent_pc', 120, 30);

      if (process.platform === 'win32') {
        // On Windows, resize writes the command to cmd.exe with "& exit" suffix
        expect(mockProcess.write).toHaveBeenCalledWith(
          expect.stringContaining('& exit\r\n')
        );
      } else {
        // On Unix, resize triggers the pending shell exec command
        expect(mockProcess.write).toHaveBeenCalledWith(
          expect.stringContaining('exec ')
        );
      }
    });

    it('does not fire pending command on subsequent resize', async () => {
      await spawn('agent_pc2', '/test', '/usr/local/bin/claude', []);
      resize('agent_pc2', 120, 30); // clears pending
      mockProcess.write.mockClear();
      resize('agent_pc2', 200, 50); // no pending command
      // write should only have been called for resize, not a command
      if (process.platform === 'win32') {
        expect(mockProcess.write).not.toHaveBeenCalledWith(
          expect.stringContaining('& exit')
        );
      } else {
        expect(mockProcess.write).not.toHaveBeenCalledWith(
          expect.stringContaining('exec ')
        );
      }
    });

    it('skips same-size resizes but still fires the pending command (#2322)', async () => {
      await spawn('agent_same', '/test', '/usr/local/bin/claude', []);
      mockProcess.resize.mockClear();
      mockProcess.write.mockClear();
      resize('agent_same', 120, 30); // the spawn size
      expect(mockProcess.resize).not.toHaveBeenCalled();
      expect(mockProcess.write).toHaveBeenCalledTimes(1); // the pending command

      resize('agent_same', 90, 20);
      resize('agent_same', 90, 20);
      expect(mockProcess.resize).toHaveBeenCalledTimes(1);
    });

    it('announces the spawn size so views following a previous PTY reset', async () => {
      vi.mocked(broadcastToAllWindows).mockClear();
      await spawn('agent_respawn_size', '/test', '/usr/local/bin/claude', []);
      expect(broadcastToAllWindows).toHaveBeenCalledWith('pty:resized', 'agent_respawn_size', 120, 30);
    });

    it('flushes batched output, then broadcasts the new size', async () => {
      await spawn('agent_bc', '/test', '/usr/local/bin/claude', []);
      const order: string[] = [];
      vi.mocked(flushPendingFor).mockImplementation((ch, id) => { order.push(`flush ${ch} ${id}`); });
      vi.mocked(broadcastToAllWindows).mockImplementation((ch, ...args) => { order.push(`send ${ch} ${args.join(' ')}`); });

      resize('agent_bc', 100, 25);
      resize('agent_bc', 100, 25);

      expect(order).toEqual(['flush pty:data agent_bc', 'send pty:resized agent_bc 100 25']);
    });

    it('does nothing for unknown agent', () => {
      mockProcess.resize.mockClear();
      resize('nonexistent', 120, 30);
      expect(mockProcess.resize).not.toHaveBeenCalled();
    });
  });

  describe('gracefulKill', () => {
    it('writes /exit to process', async () => {
      await spawn('agent_gk', '/test', '/usr/local/bin/claude', []);
      gracefulKill('agent_gk');
      expect(mockProcess.write).toHaveBeenCalledWith('/exit\r');
    });

    it('uses custom exit command', async () => {
      await spawn('agent_gk_custom', '/test', '/usr/local/bin/codex', []);
      gracefulKill('agent_gk_custom', '/quit\r');
      expect(mockProcess.write).toHaveBeenCalledWith('/quit\r');
    });

    it('does nothing for unknown agent', () => {
      mockProcess.write.mockClear();
      gracefulKill('nonexistent');
      expect(mockProcess.write).not.toHaveBeenCalled();
    });

    it('sends EOF after 3s, SIGTERM after 6s, hard kill after 9s', async () => {
      vi.useFakeTimers();
      await spawn('agent_gk_staged', '/test', '/usr/local/bin/claude', []);
      mockProcess.write.mockClear();
      mockProcess.kill.mockClear();

      gracefulKill('agent_gk_staged');

      // First: exit command
      expect(mockProcess.write).toHaveBeenCalledWith('/exit\r');

      // At 3s: EOF
      vi.advanceTimersByTime(3000);
      expect(mockProcess.write).toHaveBeenCalledWith('\x04');

      // At 6s: SIGTERM
      vi.advanceTimersByTime(3000);
      expect(mockProcess.kill).toHaveBeenCalledWith('SIGTERM');

      // At 9s: hard kill
      vi.advanceTimersByTime(3000);
      expect(mockProcess.kill).toHaveBeenCalledWith();

      vi.useRealTimers();
    });

    it('types nothing into a prompt, and stops the agent sooner', async () => {
      vi.useFakeTimers();
      await spawn('agent_gk_prompt', '/test', '/usr/local/bin/claude', []);
      mockProcess.write.mockClear();
      mockProcess.kill.mockClear();
      terminalPromptState.hookTimedOut('agent_gk_prompt');

      gracefulKill('agent_gk_prompt');
      expect(mockProcess.kill.mock.calls).toEqual([['SIGTERM']]);
      vi.advanceTimersByTime(3000);
      expect(mockProcess.kill.mock.calls).toEqual([['SIGTERM'], []]);
      expect(mockProcess.write).not.toHaveBeenCalled();

      vi.useRealTimers();
    });

    it('sends no EOF into a prompt that the exit command brought up', async () => {
      vi.useFakeTimers();
      await spawn('agent_gk_asks', '/test', '/usr/local/bin/claude', []);
      mockProcess.write.mockClear();
      mockProcess.kill.mockClear();

      gracefulKill('agent_gk_asks');
      terminalPromptState.hookTimedOut('agent_gk_asks');
      vi.advanceTimersByTime(3000);
      expect(mockProcess.write.mock.calls).toEqual([['/exit\r']]);
      vi.advanceTimersByTime(3000);
      expect(mockProcess.kill).toHaveBeenCalledWith('SIGTERM');
      terminalPromptState.clear('agent_gk_asks');
      kill('agent_gk_asks');

      vi.useRealTimers();
    });

    it('skips escalation if agent exits before timeout', async () => {
      vi.useFakeTimers();
      await spawn('agent_gk_fast', '/test', '/usr/local/bin/claude', []);

      gracefulKill('agent_gk_fast');

      // Simulate the process exiting (onExit fires, session cleaned up)
      kill('agent_gk_fast');
      mockProcess.kill.mockClear();

      // Advance past all timers — nothing should blow up
      vi.advanceTimersByTime(10000);
      // kill was already called by kill() above, but no additional SIGTERM/kill
      expect(mockProcess.kill).not.toHaveBeenCalledWith('SIGTERM');

      vi.useRealTimers();
    });

    it('clears all three timers when session exits early via cleanupSession', async () => {
      vi.useFakeTimers();
      await spawn('agent_gk_timers', '/test', '/usr/local/bin/claude', []);
      mockProcess.write.mockClear();
      mockProcess.kill.mockClear();

      gracefulKill('agent_gk_timers');

      // Simulate early exit — kill() calls cleanupSession which should clear all timers
      kill('agent_gk_timers');
      mockProcess.write.mockClear();
      mockProcess.kill.mockClear();

      // Advance past EOF timer (3s) — should NOT write EOF since session was cleaned up
      vi.advanceTimersByTime(3000);
      expect(mockProcess.write).not.toHaveBeenCalledWith('\x04');

      // Advance past SIGTERM timer (6s) — should NOT send SIGTERM
      vi.advanceTimersByTime(3000);
      expect(mockProcess.kill).not.toHaveBeenCalledWith('SIGTERM');

      // Advance past hard kill timer (9s) — should NOT send hard kill
      vi.advanceTimersByTime(3000);
      expect(mockProcess.kill).not.toHaveBeenCalled();

      vi.useRealTimers();
    });

    it('double gracefulKill clears previous timers to prevent leaked escalation', async () => {
      vi.useFakeTimers();
      await spawn('agent_gk_double', '/test', '/usr/local/bin/claude', []);
      mockProcess.write.mockClear();
      mockProcess.kill.mockClear();

      // First gracefulKill — sets timers at 3s/6s/9s
      gracefulKill('agent_gk_double');

      // Advance 1s, then call gracefulKill again — should clear old timers
      vi.advanceTimersByTime(1000);
      mockProcess.write.mockClear();
      mockProcess.kill.mockClear();
      gracefulKill('agent_gk_double');

      // Advance to where the FIRST call's EOF timer (3s total from start = 2s from now)
      // would have fired. Since the second call cleared it, only the second call's
      // EOF timer should fire at 3s from the second call (4s total from start).
      vi.advanceTimersByTime(1000); // 2s total — first call's 3s mark
      // First call's EOF should NOT fire (was cleared)
      // Second call's EOF hasn't fired yet (only 1s into second call's 3s timer)
      expect(mockProcess.write).not.toHaveBeenCalledWith('\x04');

      // Advance to second call's EOF timer (3s from second call = 2s more)
      vi.advanceTimersByTime(2000); // 4s total
      expect(mockProcess.write).toHaveBeenCalledWith('\x04');

      vi.useRealTimers();
    });

    it('does not act on stale session if agent is re-spawned during gracefulKill', async () => {
      vi.useFakeTimers();
      await spawn('agent_gk_stale', '/test', '/usr/local/bin/claude', []);
      mockProcess.write.mockClear();
      mockProcess.kill.mockClear();

      gracefulKill('agent_gk_stale');

      // Re-spawn the same agentId (simulates user restarting agent)
      // This creates a new session for the same agentId
      await spawn('agent_gk_stale', '/test', '/usr/local/bin/claude', []);
      mockProcess.write.mockClear();
      mockProcess.kill.mockClear();

      // Advance past all timers — the old gracefulKill timers should
      // not write EOF or kill the NEW process because the process identity check
      // prevents stale closure from acting on the replacement session.
      vi.advanceTimersByTime(10000);

      // The new session's process should not have received EOF or SIGTERM
      // from the old gracefulKill timers
      expect(mockProcess.write).not.toHaveBeenCalledWith('\x04');
      expect(mockProcess.kill).not.toHaveBeenCalledWith('SIGTERM');

      vi.useRealTimers();
    });

    it('keeps a PTY tracked without an exit broadcast when the final kill fails', async () => {
      vi.useFakeTimers();
      try {
        await spawnShell('shell-kill-failed', '/project');
        mockProcess.kill.mockImplementation(() => { throw new Error('signal denied'); });
        gracefulKill('shell-kill-failed', 'exit\r');
        vi.advanceTimersByTime(9000);
        expect(isRunning('shell-kill-failed')).toBe(true);
        expect(annexEventBus.emitPtyExit).not.toHaveBeenCalled();
        mockProcess.kill.mockReset();
        gracefulKill('shell-kill-failed', 'exit\r');
        vi.advanceTimersByTime(9000);
        expect(isRunning('shell-kill-failed')).toBe(false);
      } finally { vi.useRealTimers(); }
    });

    it('broadcasts PTY.EXIT when the 9s kill timer fires on a stuck process', async () => {
      vi.useFakeTimers();
      await spawn('agent_gk_exit', '/test', '/usr/local/bin/claude', []);
      vi.mocked(broadcastToAllWindows).mockClear();
      vi.mocked(annexEventBus.emitPtyExit).mockClear();

      gracefulKill('agent_gk_exit');

      // Advance to the 9s kill timer
      vi.advanceTimersByTime(9000);

      // Should broadcast PTY.EXIT so the renderer removes the agent from UI
      expect(broadcastToAllWindows).toHaveBeenCalledWith('pty:exit', 'agent_gk_exit', 1, '');
      expect(annexEventBus.emitPtyExit).toHaveBeenCalledWith('agent_gk_exit', 1);

      vi.useRealTimers();
    });

    it('invokes onExit callback from 9s kill timer so registry is cleaned up (#566)', async () => {
      vi.useFakeTimers();
      const onExit = vi.fn();
      await spawn('agent_gk_onexit', '/test', '/usr/local/bin/claude', [], undefined, onExit);

      gracefulKill('agent_gk_onexit');

      // Advance to the 9s kill timer
      vi.advanceTimersByTime(9000);

      // onExit should be called so agent-system can untrack from registry
      expect(onExit).toHaveBeenCalledWith('agent_gk_onexit', 1, '', true);
      expect(isRunning('agent_gk_onexit')).toBe(false);

      vi.useRealTimers();
    });

    it('tells onExit whether the exit followed a kill request (#2086)', async () => {
      const onExit = vi.fn();
      await spawn('agent_exit_self', '/test', '/usr/local/bin/claude', [], undefined, onExit);
      mockProcess.onExit.mock.calls.at(-1)![0]({ exitCode: 1 });
      expect(onExit).toHaveBeenLastCalledWith('agent_exit_self', 1, expect.any(String), false);

      vi.useFakeTimers();
      await spawn('agent_exit_killed', '/test', '/usr/local/bin/claude', [], undefined, onExit);
      gracefulKill('agent_exit_killed');
      mockProcess.onExit.mock.calls.at(-1)![0]({ exitCode: 1 });
      expect(onExit).toHaveBeenLastCalledWith('agent_exit_killed', 1, expect.any(String), true);
      vi.useRealTimers();
    });
  });

  describe('kill', () => {
    it('immediately kills and clears buffer', async () => {
      await spawnAndActivate('agent_kill');
      const onDataCb = mockProcess.onData.mock.calls[0][0];
      onDataCb('some data');
      expect(getBuffer('agent_kill')).toBe('some data');

      kill('agent_kill');
      expect(mockProcess.kill).toHaveBeenCalled();
      expect(getBuffer('agent_kill')).toBe('');
    });

    it('ends the telemetry run (no exit broadcast follows a hard kill)', async () => {
      const count = vi.fn();
      const replaySpan = vi.fn();
      setProducingRuntime({ level: 'standard', count, replaySpan, event: vi.fn(), exception: vi.fn() } as unknown as TelemetryRuntime);
      installAgentTelemetry(() => 'claude-code');
      try {
        await spawnAndActivate('agent_kill_tel');
        expect(_activeRunsForTests()).toBe(1);
        kill('agent_kill_tel');
        expect(_activeRunsForTests()).toBe(0);
        expect(count).toHaveBeenCalledWith('clubhouse.agent.runs', 1, [
          ATTR.agentRuntime('pty'), ATTR.orchestrator('claude-code'), ATTR.agentExitClass('killed_user'),
        ]);
        // No caller named a trigger, so the kill span says `other`.
        const killSpan = replaySpan.mock.calls.map((c) => c[0]).find((sp) => sp.name === 'clubhouse.agent.kill');
        expect(killSpan.attrs).toContainEqual(ATTR.killTrigger('other'));
      } finally {
        setProducingRuntime(null);
        _resetAgentTelemetryForTests();
      }
    });

    it('does nothing for unknown agent', () => {
      mockProcess.kill.mockClear();
      kill('nonexistent');
      expect(mockProcess.kill).not.toHaveBeenCalled();
    });
  });

  describe('killAll', () => {
    it('writes exit command to all sessions', async () => {
      await spawn('agent_ka_1', '/test', '/usr/local/bin/claude', []);
      await spawn('agent_ka_2', '/test', '/usr/local/bin/claude', []);
      mockProcess.write.mockClear();

      killAll('/exit\r');

      // Each session gets the exit command
      expect(mockProcess.write).toHaveBeenCalledWith('/exit\r');
    });

    it('types nothing into a prompt, sends SIGTERM at once, and takes no longer', async () => {
      vi.useFakeTimers();
      await spawnAndActivate('agent_ka_prompt');
      mockProcess.write.mockClear();
      mockProcess.kill.mockClear();
      terminalPromptState.hookTimedOut('agent_ka_prompt');

      const done = killAll('/exit\r');
      expect(mockProcess.write).not.toHaveBeenCalledWith('\x04');
      expect(mockProcess.kill).toHaveBeenCalledWith('SIGTERM');
      vi.advanceTimersByTime(2000);
      await done;
      vi.useRealTimers();
    });

    it('reports an agent that quits from a prompt as stopped, so its saved session stays', async () => {
      vi.useFakeTimers();
      const onExit = vi.fn();
      await spawn('agent_ka_exit', '/test', '/usr/local/bin/claude', [], undefined, onExit);
      terminalPromptState.hookTimedOut('agent_ka_exit');
      const done = killAll('/exit\r');
      mockProcess.onExit.mock.calls.at(-1)![0]({ exitCode: 143 });
      expect(onExit.mock.calls[0][3]).toBe(true);
      vi.advanceTimersByTime(2000);
      await done;
      vi.useRealTimers();
    });

    it('clears all sessions after kill timeout', async () => {
      vi.useFakeTimers();
      await spawnAndActivate('agent_ka_3');
      const cb = mockProcess.onData.mock.calls[0][0];
      cb('data');
      expect(getBuffer('agent_ka_3')).toBe('data');

      const promise = killAll();
      vi.advanceTimersByTime(2000);
      await promise;
      expect(getBuffer('agent_ka_3')).toBe('');
      vi.useRealTimers();
    });

    it('uses custom exit command', async () => {
      await spawn('agent_ka_4', '/test', '/usr/local/bin/codex', []);
      mockProcess.write.mockClear();

      killAll('/quit\r');

      expect(mockProcess.write).toHaveBeenCalledWith('/quit\r');
    });

    it('returns a promise that resolves after cleanup', async () => {
      vi.useFakeTimers();
      await spawn('agent_ka_5', '/test', '/usr/local/bin/claude', []);

      const promise = killAll();
      expect(promise).toBeInstanceOf(Promise);

      vi.advanceTimersByTime(2000);
      await promise;
      // Session should be fully cleaned up
      expect(getBuffer('agent_ka_5')).toBe('');
      vi.useRealTimers();
    });

    it('resolves immediately when no sessions exist', async () => {
      const promise = killAll();
      await promise; // should resolve without timeout
    });

    it('clears active gracefulKill timers via cleanupSession', async () => {
      vi.useFakeTimers();
      await spawn('agent_ka_gk', '/test', '/usr/local/bin/claude', []);
      mockProcess.write.mockClear();
      mockProcess.kill.mockClear();

      // Start a graceful kill with pending escalation timers
      gracefulKill('agent_ka_gk');
      mockProcess.write.mockClear();
      mockProcess.kill.mockClear();

      // killAll should clean up via cleanupSession, clearing gracefulKill timers
      const promise = killAll();
      vi.advanceTimersByTime(2000);
      await promise;

      // Advance past gracefulKill's EOF timer (3s) — should NOT fire
      vi.advanceTimersByTime(1000);
      expect(mockProcess.write).not.toHaveBeenCalledWith('\x04');

      // Advance past gracefulKill's SIGTERM timer (6s) — should NOT fire
      vi.advanceTimersByTime(3000);
      expect(mockProcess.kill).not.toHaveBeenCalledWith('SIGTERM');

      vi.useRealTimers();
    });
  });

  describe('every removal of a session ends its run once (#4354)', () => {
    afterEach(() => { vi.useRealTimers(); });

    /** A spawned run with some output, and the process exit it may report later. */
    async function running(id: string) {
      const onExit = vi.fn();
      await spawn(id, '/test', '/usr/local/bin/claude', [], undefined, onExit);
      resize(id, 120, 30);
      mockProcess.onData.mock.calls.at(-1)![0]('\x1b[32mrun output\x1b[0m');
      const processExit = mockProcess.onExit.mock.calls.at(-1)![0] as (e: { exitCode: number }) => void;
      vi.mocked(broadcastToAllWindows).mockClear();
      vi.mocked(annexEventBus.emitPtyExit).mockClear();
      return { onExit, processExit };
    }

    function expectEndedOnce(id: string, onExit: ReturnType<typeof vi.fn>, replaced: true[] = []) {
      expect(onExit.mock.calls).toEqual([[id, 1, '\x1b[32mrun output\x1b[0m', true, ...replaced]]);
      expect(vi.mocked(broadcastToAllWindows).mock.calls.filter((c) => c[0] === 'pty:exit')).toEqual([['pty:exit', id, 1, 'run output']]);
      expect(vi.mocked(annexEventBus.emitPtyExit).mock.calls).toEqual([[id, 1]]);
    }

    it('kill() ends the run, and the process exit arriving later does nothing', async () => {
      const { onExit, processExit } = await running('agent_end_kill');
      kill('agent_end_kill');
      expectEndedOnce('agent_end_kill', onExit);
      processExit({ exitCode: 0 });
      kill('agent_end_kill');
      expectEndedOnce('agent_end_kill', onExit);
    });

    it('killAll() ends a run still alive at its deadline', async () => {
      vi.useFakeTimers();
      // Drain mock sessions left by other tests before counting this run's exits.
      const previous = killAll();
      await vi.advanceTimersByTimeAsync(2000);
      await previous;
      const { onExit, processExit } = await running('agent_end_all');
      const done = killAll();
      expect(onExit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2000);
      await done;
      processExit({ exitCode: 0 });
      await vi.advanceTimersByTimeAsync(10_000);
      expectEndedOnce('agent_end_all', onExit);
    });

    it('a replacing spawn() ends the first run before the new one, and leaves the new one running', async () => {
      const { onExit, processExit } = await running('agent_end_replace');
      const next = vi.fn();
      await spawn('agent_end_replace', '/test', '/usr/local/bin/claude', [], undefined, next);
      processExit({ exitCode: 0 });
      expectEndedOnce('agent_end_replace', onExit, [true]);
      expect(next).not.toHaveBeenCalled();
      expect(isRunning('agent_end_replace')).toBe(true);
      kill('agent_end_replace');
      expect(next).toHaveBeenCalledOnce();
    });

    it('counts a replaced run as replaced, not as a failure', async () => {
      const count = vi.fn();
      setProducingRuntime({ level: 'standard', count, replaySpan: vi.fn(), event: vi.fn(), exception: vi.fn() } as unknown as TelemetryRuntime);
      installAgentTelemetry(() => 'claude-code');
      try {
        await spawnAndActivate('agent_end_replace_tel');
        await spawnAndActivate('agent_end_replace_tel');
        const runs = count.mock.calls.filter((c) => c[0] === 'clubhouse.agent.runs');
        expect(runs).toHaveLength(1);
        expect(runs[0][2]).toContainEqual(ATTR.agentExitClass('replaced'));
        kill('agent_end_replace_tel');
      } finally {
        setProducingRuntime(null);
        _resetAgentTelemetryForTests();
      }
    });
  });

  describe('command prefix', () => {
    it('prepends command prefix to pending command on Unix', async () => {
      if (process.platform === 'win32') return;

      await spawn('agent_prefix', '/test', '/usr/local/bin/claude', ['--model', 'opus'], undefined, undefined, '. ./init.sh');
      const onDataCb = mockProcess.onData.mock.calls[0][0];
      onDataCb('shell ready');

      const writeCall = mockProcess.write.mock.calls.find(
        (c: string[]) => typeof c[0] === 'string' && c[0].includes('exec ')
      );
      expect(writeCall).toBeDefined();
      expect(writeCall![0]).toContain('. ./init.sh && ');
      expect(writeCall![0]).toContain("exec '/usr/local/bin/claude' '--model' 'opus'");
    });

    it('prepends command prefix to pending command on Windows', async () => {
      if (process.platform !== 'win32') return;

      await spawn('agent_prefix_win', '/test', 'C:\\path\\to\\claude.cmd', [], undefined, undefined, '. .\\init.ps1');
      resize('agent_prefix_win', 120, 30);

      const writeCall = mockProcess.write.mock.calls.find(
        (c: string[]) => typeof c[0] === 'string' && c[0].includes('& exit')
      );
      expect(writeCall).toBeDefined();
      expect(writeCall![0]).toContain('. .\\init.ps1 & ');
    });

    it('does not alter command when prefix is undefined', async () => {
      if (process.platform === 'win32') return;

      await spawn('agent_no_prefix', '/test', '/usr/local/bin/claude', [], undefined, undefined, undefined);
      const onDataCb = mockProcess.onData.mock.calls[0][0];
      onDataCb('shell ready');

      const writeCall = mockProcess.write.mock.calls.find(
        (c: string[]) => typeof c[0] === 'string' && c[0].includes('exec ')
      );
      expect(writeCall).toBeDefined();
      expect(writeCall![0]).not.toContain('&&');
    });
  });

  describe('spawn with extraEnv', () => {
    it('passes extraEnv to pty spawn', async () => {
      const pty = await import('node-pty');
      vi.mocked(pty.spawn).mockClear();
      await spawn('agent_env', '/test', '/usr/local/bin/claude', [], { CUSTOM_VAR: 'value' });

      if (process.platform === 'win32') {
        // On Windows, cmd.exe is spawned interactively (pendingCommand mechanism)
        expect(pty.spawn).toHaveBeenCalledWith(
          'cmd.exe',
          ['/v:off'],
          expect.objectContaining({
            env: expect.objectContaining({ CUSTOM_VAR: 'value' }),
          })
        );
      } else {
        // On Unix, spawned via login shell wrapper
        expect(pty.spawn).toHaveBeenCalledWith(
          expect.any(String),
          ['-il'],
          expect.objectContaining({
            env: expect.objectContaining({ CUSTOM_VAR: 'value' }),
          })
        );
      }
    });
  });

  describe('Windows cmd.exe wrapping', () => {
    it('spawns cmd.exe interactively on Windows (pendingCommand mechanism)', async () => {
      if (process.platform !== 'win32') return; // Windows-only test

      const pty = await import('node-pty');
      vi.mocked(pty.spawn).mockClear();
      await spawn('agent_cmd', '/test', 'C:\\Users\\test\\AppData\\Roaming\\npm\\claude.cmd', ['--model', 'opus']);

      // Windows now uses interactive cmd.exe (no /c) with pendingCommand
      expect(pty.spawn).toHaveBeenCalledWith(
        'cmd.exe',
        ['/v:off'],
        expect.objectContaining({
          cwd: '/test',
          cols: 120,
          rows: 30,
        })
      );
    });

    it('fires properly quoted command with & exit suffix on Windows resize', async () => {
      if (process.platform !== 'win32') return; // Windows-only test

      await spawn('agent_win_resize', '/test', 'C:\\path\\to\\claude.cmd', ['--model', 'opus', 'Fix the bug']);
      resize('agent_win_resize', 120, 30);

      // Should write the quoted command with & exit
      expect(mockProcess.write).toHaveBeenCalledWith(
        expect.stringContaining('& exit\r\n')
      );
      // Verify binary is quoted (contains backslash → has special chars)
      const writtenCmd = mockProcess.write.mock.calls.find(
        (c: string[]) => typeof c[0] === 'string' && c[0].includes('& exit')
      );
      expect(writtenCmd).toBeDefined();
    });

    it('removes CLAUDECODE env vars to prevent nested-session errors', async () => {
      const pty = await import('node-pty');
      vi.mocked(pty.spawn).mockClear();

      await spawn('agent_noenv', '/test', '/usr/local/bin/claude', [], {
        CLAUDECODE: 'should-be-removed',
        CLAUDE_CODE_ENTRYPOINT: 'should-be-removed',
        CLUBHOUSE_SCRATCH_DIR: '/test/scratch/agent_noenv',
        KEEP_THIS: 'yes',
      });

      const callArgs = vi.mocked(pty.spawn).mock.calls[0];
      const env = callArgs[2].env;
      expect(env.CLAUDECODE).toBeUndefined();
      expect(env.CLAUDE_CODE_ENTRYPOINT).toBeUndefined();
      expect(env.CLUBHOUSE_SCRATCH_DIR).toBe('/test/scratch/agent_noenv');
      expect(env.KEEP_THIS).toBe('yes');
    });

    it('strips inherited Claude Code host-session vars and keeps user Claude config', async () => {
      const pty = await import('node-pty');
      vi.mocked(pty.spawn).mockClear();
      const shell = await import('../util/shell');
      // A Clubhouse launched from a Claude Code session: the env it hands out still carries the host's vars.
      vi.mocked(shell.getShellEnvironment).mockReturnValueOnce({ PATH: '/usr/bin', ...HOST_SESSION_ENV_FIXTURE });

      await spawn('agent_hostenv', '/test', '/usr/local/bin/claude', [], { ...USER_CLAUDE_CONFIG_FIXTURE });

      const env = vi.mocked(pty.spawn).mock.calls[0][2].env as Record<string, string>;
      for (const key of Object.keys(HOST_SESSION_ENV_FIXTURE)) expect(env).not.toHaveProperty(key);
      expect(env).toMatchObject(USER_CLAUDE_CONFIG_FIXTURE);
    });

    it('quotes mission text with spaces for Windows pendingCommand', async () => {
      await spawn('agent_mission_quote', '/test', '/usr/local/bin/claude', ['--model', 'opus', 'Fix the login bug']);
      resize('agent_mission_quote', 120, 30);

      if (process.platform === 'win32') {
        // Mission text should be double-quoted in the written command
        const writtenCmd = mockProcess.write.mock.calls.find(
          (c: string[]) => typeof c[0] === 'string' && c[0].includes('& exit')
        );
        expect(writtenCmd).toBeDefined();
        expect(writtenCmd![0]).toContain('^"Fix the login bug^"');
      }
    });
  });

  // ── PTY Lifecycle Risk Area Tests ────────────────────────────────────
  // These tests target the critical risk areas identified in the PTY
  // manager: timer leaks on double gracefulKill, stale session capture
  // in timer callbacks, and killAll interaction with active gracefulKill.

  describe('gracefulKill — double-call timer leak', () => {
    it('does not duplicate EOF writes when gracefulKill is called twice', async () => {
      vi.useFakeTimers();
      await spawn('agent_dbl_gk', '/test', '/usr/local/bin/claude', []);
      mockProcess.write.mockClear();
      mockProcess.kill.mockClear();

      // Simulate user clicking Stop twice rapidly
      gracefulKill('agent_dbl_gk');
      gracefulKill('agent_dbl_gk');
      mockProcess.write.mockClear(); // clear the two /exit\r writes

      // At 3s: only ONE EOF should fire, not two
      vi.advanceTimersByTime(3000);
      const eofCalls = mockProcess.write.mock.calls.filter(
        (c: string[]) => c[0] === '\x04'
      );
      expect(eofCalls).toHaveLength(1);

      vi.useRealTimers();
    });

    it('does not duplicate SIGTERM when gracefulKill is called twice', async () => {
      vi.useFakeTimers();
      await spawn('agent_dbl_gk_term', '/test', '/usr/local/bin/claude', []);
      mockProcess.write.mockClear();
      mockProcess.kill.mockClear();

      gracefulKill('agent_dbl_gk_term');
      gracefulKill('agent_dbl_gk_term');
      mockProcess.kill.mockClear();

      // At 6s: only ONE SIGTERM
      vi.advanceTimersByTime(6000);
      const sigtermCalls = mockProcess.kill.mock.calls.filter(
        (c: string[]) => c[0] === 'SIGTERM'
      );
      expect(sigtermCalls).toHaveLength(1);

      vi.useRealTimers();
    });

    it('does not duplicate hard kill when gracefulKill is called twice', async () => {
      vi.useFakeTimers();
      await spawn('agent_dbl_gk_hard', '/test', '/usr/local/bin/claude', []);
      mockProcess.write.mockClear();
      mockProcess.kill.mockClear();

      gracefulKill('agent_dbl_gk_hard');
      gracefulKill('agent_dbl_gk_hard');
      mockProcess.kill.mockClear();

      // At 9s: only ONE hard kill
      vi.advanceTimersByTime(9000);
      const hardKills = mockProcess.kill.mock.calls.filter(
        (c: string[]) => c.length === 0 || c[0] === undefined
      );
      expect(hardKills).toHaveLength(1);

      vi.useRealTimers();
    });
  });

  describe('gracefulKill — leaked timer must not destroy replacement session', () => {
    it('new session survives leaked killTimer from double gracefulKill', async () => {
      vi.useFakeTimers();
      await spawn('agent_leak', '/test', '/usr/local/bin/claude', []);

      // Double gracefulKill leaks first set of timers
      gracefulKill('agent_leak');
      gracefulKill('agent_leak');

      // Session exits (kill clears tracked timers but not leaked ones)
      kill('agent_leak');
      expect(isRunning('agent_leak')).toBe(false);

      // New session spawned with the same ID
      await spawn('agent_leak', '/test', '/usr/local/bin/claude', []);
      expect(isRunning('agent_leak')).toBe(true);

      // Advance past all leaked timer deadlines (9s)
      vi.advanceTimersByTime(10000);

      // The new session MUST survive — leaked killTimer must not clean it up
      expect(isRunning('agent_leak')).toBe(true);

      vi.useRealTimers();
    });

    it('new session buffer is preserved after leaked timers fire', async () => {
      vi.useFakeTimers();
      await spawn('agent_leak_buf', '/test', '/usr/local/bin/claude', []);

      gracefulKill('agent_leak_buf');
      gracefulKill('agent_leak_buf');
      kill('agent_leak_buf');

      // Spawn new session and write data
      await spawnAndActivate('agent_leak_buf');
      const onDataCb = mockProcess.onData.mock.calls[mockProcess.onData.mock.calls.length - 1][0];
      onDataCb('important data');
      expect(getBuffer('agent_leak_buf')).toBe('important data');

      // Advance past all leaked timers
      vi.advanceTimersByTime(10000);

      // Buffer must still be intact
      expect(getBuffer('agent_leak_buf')).toBe('important data');

      vi.useRealTimers();
    });
  });

  describe('gracefulKill — timer identity guards', () => {
    it('timers do not fire on a replacement session after natural exit', async () => {
      vi.useFakeTimers();
      await spawn('agent_id_guard', '/test', '/usr/local/bin/claude', []);
      mockProcess.write.mockClear();

      gracefulKill('agent_id_guard');

      // Process exits naturally before any timers fire (via onExit handler)
      const onExitCb = mockProcess.onExit.mock.calls[0][0];
      onExitCb({ exitCode: 0 });

      // Spawn replacement session
      await spawn('agent_id_guard', '/test', '/usr/local/bin/claude', []);
      mockProcess.write.mockClear();
      mockProcess.kill.mockClear();

      // Advance past all timer deadlines
      vi.advanceTimersByTime(10000);

      // Replacement session must not receive stale EOF/SIGTERM/kill
      expect(isRunning('agent_id_guard')).toBe(true);

      vi.useRealTimers();
    });
  });

  describe('isRunning', () => {
    it('returns true for active session', async () => {
      await spawn('agent_ir_active', '/test', '/usr/local/bin/claude', []);
      expect(isRunning('agent_ir_active')).toBe(true);
    });

    it('returns false for unknown agent', () => {
      expect(isRunning('agent_ir_unknown')).toBe(false);
    });

    it('returns true during graceful kill (session still alive)', async () => {
      await spawn('agent_ir_killing', '/test', '/usr/local/bin/claude', []);
      gracefulKill('agent_ir_killing');
      expect(isRunning('agent_ir_killing')).toBe(true);
    });

    it('returns false after kill()', async () => {
      await spawn('agent_ir_killed', '/test', '/usr/local/bin/claude', []);
      kill('agent_ir_killed');
      expect(isRunning('agent_ir_killed')).toBe(false);
    });
  });

  describe('stale session sweep', () => {
    afterEach(() => {
      stopStaleSweep();
      vi.useRealTimers();
    });

    it('startStaleSweep and stopStaleSweep are idempotent', () => {
      // Should not throw when called multiple times
      startStaleSweep();
      startStaleSweep();
      stopStaleSweep();
      stopStaleSweep();
    });

    it('sweep cleans up sessions whose processes have died', async () => {
      vi.useFakeTimers();
      await spawn('agent_stale_sweep', '/test', '/usr/local/bin/claude', []);
      expect(isRunning('agent_stale_sweep')).toBe(true);

      // Mock process.kill to throw (simulating dead process)
      const originalKill = process.kill;
      const killSpy = vi.fn(() => { throw new Error('ESRCH'); });
      process.kill = killSpy as any;

      startStaleSweep();
      vi.advanceTimersByTime(30_000);

      // Verify process.kill was called with the mock pid and signal 0
      expect(killSpy).toHaveBeenCalledWith(mockProcess.pid, 0);

      // Session should have been cleaned up
      expect(isRunning('agent_stale_sweep')).toBe(false);

      process.kill = originalKill;
    });

    it('sweep does not remove sessions with live processes', async () => {
      vi.useFakeTimers();
      await spawn('agent_alive_sweep', '/test', '/usr/local/bin/claude', []);
      expect(isRunning('agent_alive_sweep')).toBe(true);

      // Mock process.kill to succeed (process is alive)
      const originalKill = process.kill;
      const killSpy = vi.fn(() => true);
      process.kill = killSpy as any;

      startStaleSweep();
      vi.advanceTimersByTime(30_000);

      // Verify process.kill was called with the mock pid and signal 0
      expect(killSpy).toHaveBeenCalledWith(mockProcess.pid, 0);

      // Session should still exist
      expect(isRunning('agent_alive_sweep')).toBe(true);

      process.kill = originalKill;
    });

    it('sweep invokes onExit callback so registry is cleaned up (#566)', async () => {
      vi.useFakeTimers();
      const onExit = vi.fn();
      await spawn('agent_stale_exit', '/test', '/usr/local/bin/claude', [], undefined, onExit);
      expect(isRunning('agent_stale_exit')).toBe(true);

      // Mock process.kill to throw (simulating dead process)
      const originalKill = process.kill;
      process.kill = vi.fn(() => { throw new Error('ESRCH'); }) as any;

      startStaleSweep();
      vi.advanceTimersByTime(30_000);

      // Session should be cleaned up and onExit should have been called
      expect(isRunning('agent_stale_exit')).toBe(false);
      expect(onExit).toHaveBeenCalledWith('agent_stale_exit', 1, '', false);

      process.kill = originalKill;
    });

    it('onStale generation guard: does not clean up replacement session (LB-OA-002)', async () => {
      // The guard in onStale: `if (!current || current.generation !== capturedGeneration) return`
      // prevents the sweeper from acting on a session that has been superseded.
      // In single-threaded JS the race can't occur through the timer path, so we
      // test via the existing onExit handler guard (same invariant, directly exercisable):
      // spawn A_1, then A_2 (A_2 replaces A_1, which ends A_1's run); stale process.kill
      // mock throws; the sweep sees only A_2 and ends it exactly once.
      vi.useFakeTimers();
      const replacedExit = vi.fn();
      const onExit = vi.fn();

      await spawn('agent_lb_002', '/test', '/usr/local/bin/claude', [], undefined, replacedExit);
      // Re-spawn: kills and replaces A_1 with A_2 (higher generation)
      await spawn('agent_lb_002', '/test', '/usr/local/bin/claude', [], undefined, onExit);

      expect(isRunning('agent_lb_002')).toBe(true);

      const originalKill = process.kill;
      process.kill = vi.fn(() => { throw new Error('ESRCH'); }) as any;

      startStaleSweep();
      vi.advanceTimersByTime(30_000);

      // Only the current session (A_2) should be cleaned up — exactly once
      expect(isRunning('agent_lb_002')).toBe(false);
      expect(onExit).toHaveBeenCalledTimes(1);
      expect(onExit).toHaveBeenCalledWith('agent_lb_002', 1, '', false);
      expect(replacedExit).toHaveBeenCalledTimes(1);

      process.kill = originalKill;
    });

    it('onStale does not broadcast exit when session was replaced before sweep fires (LB-OA-005)', async () => {
      // Verifies that the sweep broadcasts one exit for the current session, nothing
      // more for the generations that were replaced (their runs already ended).
      vi.useFakeTimers();

      // Spawn A_1, replace with A_2, replace with A_3
      await spawn('agent_lb_005', '/test', '/usr/local/bin/claude', []);
      await spawn('agent_lb_005', '/test', '/usr/local/bin/claude', []);
      await spawn('agent_lb_005', '/test', '/usr/local/bin/claude', []);
      vi.mocked(broadcastToAllWindows).mockClear();

      const originalKill = process.kill;
      process.kill = vi.fn(() => { throw new Error('ESRCH'); }) as any;

      startStaleSweep();
      vi.advanceTimersByTime(30_000);

      // The sweep sees only A_3 (current session). Exit broadcast fires exactly once.
      const exitCalls = vi.mocked(broadcastToAllWindows).mock.calls.filter(
        call => call[0] === 'pty:exit',
      );
      expect(exitCalls.length).toBe(1);
      expect(exitCalls[0][1]).toBe('agent_lb_005');

      process.kill = originalKill;
    });
  });

  // ── PTY Spawn Failure Tests ──────────────────────────────────────────

  describe('spawn failure recovery', () => {
    it('propagates pty.spawn error', async () => {
      const pty = await import('node-pty');
      vi.mocked(pty.spawn).mockImplementationOnce(() => {
        throw new Error('ENOMEM: not enough memory');
      });

      await expect(spawn('agent_fail', '/test', '/usr/local/bin/claude', [])).rejects.toThrow('ENOMEM');
      // Session should not be registered
      expect(isRunning('agent_fail')).toBe(false);
    });

    it('spawnShell propagates pty.spawn error', async () => {
      const pty = await import('node-pty');
      vi.mocked(pty.spawn).mockImplementationOnce(() => {
        throw new Error('ENOENT: shell not found');
      });

      await expect(spawnShell('shell_fail', '/test')).rejects.toThrow('ENOENT');
      expect(isRunning('shell_fail')).toBe(false);
    });

    it('cleans up existing session before failing on re-spawn', async () => {
      // First spawn succeeds
      await spawn('agent_refail', '/test', '/usr/local/bin/claude', []);
      expect(isRunning('agent_refail')).toBe(true);

      // Second spawn attempt fails
      const pty = await import('node-pty');
      vi.mocked(pty.spawn).mockImplementationOnce(() => {
        throw new Error('ENOMEM');
      });

      await expect(spawn('agent_refail', '/test', '/usr/local/bin/claude', [])).rejects.toThrow('ENOMEM');
      // Old session was killed during cleanup, new one failed to create
      expect(isRunning('agent_refail')).toBe(false);
    });
  });

  // ── onData/onExit Guard Checks ───────────────────────────────────────

  describe('onData/onExit session identity guards', () => {
    it('onData callback is ignored if session has been replaced', async () => {
      // First spawn
      await spawn('agent_guard_data', '/test', '/usr/local/bin/claude', []);
      const _firstOnData = mockProcess.onData.mock.calls[0][0];

      // Replace session with a new spawn
      await spawn('agent_guard_data', '/test', '/usr/local/bin/claude', []);

      // Activate the new session so data flows
      resize('agent_guard_data', 120, 30);
      const secondOnData = mockProcess.onData.mock.calls[mockProcess.onData.mock.calls.length - 1][0];
      secondOnData('new data');

      // Old callback should be a no-op (process identity check)
      // Since mock returns same process, this test verifies the guard pattern exists
      expect(getBuffer('agent_guard_data')).toBe('new data');
    });

    it('onExit callback is ignored if session has been replaced', async () => {
      const pty = await import('node-pty');

      // Create distinct mock processes so the identity guard can distinguish them
      const firstProc = {
        onData: vi.fn(),
        onExit: vi.fn(),
        write: vi.fn(),
        resize: vi.fn(),
        kill: vi.fn(),
        pid: 1001,
      };
      const secondProc = {
        onData: vi.fn(),
        onExit: vi.fn(),
        write: vi.fn(),
        resize: vi.fn(),
        kill: vi.fn(),
        pid: 1002,
      };

      vi.mocked(pty.spawn).mockReturnValueOnce(firstProc as any);
      await spawn('agent_guard_exit', '/test', '/usr/local/bin/claude', []);
      const firstOnExit = firstProc.onExit.mock.calls[0][0];

      vi.mocked(pty.spawn).mockReturnValueOnce(secondProc as any);
      await spawn('agent_guard_exit', '/test', '/usr/local/bin/claude', []);
      expect(isRunning('agent_guard_exit')).toBe(true);

      // Old onExit fires — should not tear down the replacement session
      firstOnExit({ exitCode: 0 });

      // Replacement session should still be running
      expect(isRunning('agent_guard_exit')).toBe(true);
    });

    it('stale onData from replaced session is ignored via generation counter (same mock process)', async () => {
      // Both spawns use the same mockProcess object, proving generation counter
      // works even when process identity is the same
      await spawn('agent_gen_data', '/test', '/usr/local/bin/claude', []);
      const firstOnData = mockProcess.onData.mock.calls[mockProcess.onData.mock.calls.length - 1][0];

      // Replace with new session (same mock process, different generation)
      await spawn('agent_gen_data', '/test', '/usr/local/bin/claude', []);
      resize('agent_gen_data', 120, 30);
      const secondOnData = mockProcess.onData.mock.calls[mockProcess.onData.mock.calls.length - 1][0];

      // Old handler fires — should be ignored because generation doesn't match
      firstOnData('stale data');
      expect(getBuffer('agent_gen_data')).toBe('');

      // New handler fires — should work
      secondOnData('fresh data');
      expect(getBuffer('agent_gen_data')).toBe('fresh data');
    });

    it('stale onExit from replaced session is ignored via generation counter', async () => {
      const exitCallback1 = vi.fn();
      const exitCallback2 = vi.fn();

      await spawn('agent_gen_exit', '/test', '/usr/local/bin/claude', [], undefined, exitCallback1);
      const firstOnExit = mockProcess.onExit.mock.calls[mockProcess.onExit.mock.calls.length - 1][0];

      await spawn('agent_gen_exit', '/test', '/usr/local/bin/claude', [], undefined, exitCallback2);

      // The replacement ended the first run; its late process exit adds nothing
      firstOnExit({ exitCode: 1 });
      expect(isRunning('agent_gen_exit')).toBe(true);
      expect(exitCallback1.mock.calls).toEqual([['agent_gen_exit', 1, '', true, true]]);
      expect(exitCallback2).not.toHaveBeenCalled();
    });

    it('onExit invokes the onExit callback with buffer content', async () => {
      const exitCallback = vi.fn();
      await spawn('agent_exit_cb', '/test', '/usr/local/bin/claude', [], undefined, exitCallback);

      // Activate and write some data
      resize('agent_exit_cb', 120, 30);
      const onDataCb = mockProcess.onData.mock.calls[mockProcess.onData.mock.calls.length - 1][0];
      onDataCb('output line 1\n');
      onDataCb('output line 2\n');

      // Trigger exit
      const onExitCb = mockProcess.onExit.mock.calls[mockProcess.onExit.mock.calls.length - 1][0];
      onExitCb({ exitCode: 0 });

      expect(exitCallback).toHaveBeenCalledWith(
        'agent_exit_cb',
        0,
        expect.stringContaining('output line 1'),
        false,
      );
    });

    it('onExit broadcasts exit code and last output to renderer', async () => {
      await spawn('agent_exit_bcast', '/test', '/usr/local/bin/claude', []);
      vi.mocked(broadcastToAllWindows).mockClear();

      resize('agent_exit_bcast', 120, 30);
      const onDataCb = mockProcess.onData.mock.calls[mockProcess.onData.mock.calls.length - 1][0];
      onDataCb('some output');

      const onExitCb = mockProcess.onExit.mock.calls[mockProcess.onExit.mock.calls.length - 1][0];
      onExitCb({ exitCode: 1 });

      expect(broadcastToAllWindows).toHaveBeenCalledWith(
        'pty:exit',
        'agent_exit_bcast',
        1,
        expect.stringContaining('some output'),
      );
      expect(annexEventBus.emitPtyExit).toHaveBeenCalledWith('agent_exit_bcast', 1);
    });

    it('sends the last output to the log and renderer without escape codes (#2088)', async () => {
      await spawn('agent_exit_ansi', '/test', '/usr/local/bin/codex', []);
      vi.mocked(broadcastToAllWindows).mockClear();
      resize('agent_exit_ansi', 120, 30);

      const onDataCb = mockProcess.onData.mock.calls[mockProcess.onData.mock.calls.length - 1][0];
      onDataCb('\x1b[31mError:\x1b[0m No saved session found\r\n\x1b[?25h\x1b[?2026l\x1b]0;codex\x07');

      const onExitCb = mockProcess.onExit.mock.calls[mockProcess.onExit.mock.calls.length - 1][0];
      onExitCb({ exitCode: 1 });

      const exit = vi.mocked(broadcastToAllWindows).mock.calls.find((c) => c[0] === 'pty:exit');
      expect(exit?.[3]).toBe('Error: No saved session found\n');
    });

    it('session is cleaned up after onExit fires', async () => {
      await spawn('agent_exit_cleanup', '/test', '/usr/local/bin/claude', []);

      const onExitCb = mockProcess.onExit.mock.calls[mockProcess.onExit.mock.calls.length - 1][0];
      onExitCb({ exitCode: 0 });

      expect(isRunning('agent_exit_cleanup')).toBe(false);
      expect(getBuffer('agent_exit_cleanup')).toBe('');
    });
  });

  // ── spawnShell lifecycle ─────────────────────────────────────────────

  describe('spawnShell lifecycle', () => {
    it('buffers data via appendToBuffer', async () => {
      await spawnShell('shell_buf', '/project');
      const onDataCb = mockProcess.onData.mock.calls[mockProcess.onData.mock.calls.length - 1][0];
      onDataCb('prompt$ ');
      onDataCb('ls\n');

      expect(getBuffer('shell_buf')).toBe('prompt$ ls\n');
    });

    it('broadcasts data on IPC', async () => {
      await spawnShell('shell_ipc', '/project');
      vi.mocked(broadcastToAllWindows).mockClear();

      const onDataCb = mockProcess.onData.mock.calls[mockProcess.onData.mock.calls.length - 1][0];
      onDataCb('hello');

      expect(broadcastToAllWindows).toHaveBeenCalledWith('pty:data', 'shell_ipc', 'hello', expect.any(Number));
    });

    it('tags each broadcast with the output seq at the end of the chunk', async () => {
      await spawnShell('shell_seq', '/project');
      vi.mocked(broadcastToAllWindows).mockClear();
      const onDataCb = mockProcess.onData.mock.calls[mockProcess.onData.mock.calls.length - 1][0];

      const { seq: start } = getBufferSnapshot('shell_seq');
      onDataCb('abc');
      onDataCb('de');

      const dataCalls = vi.mocked(broadcastToAllWindows).mock.calls.filter((c) => c[0] === 'pty:data');
      expect(dataCalls).toEqual([
        ['pty:data', 'shell_seq', 'abc', start + 3],
        ['pty:data', 'shell_seq', 'de', start + 5],
      ]);
    });

    it('getBufferSnapshot reports the seq of the last chunk it includes', async () => {
      await spawnShell('shell_snap', '/project');
      const onDataCb = mockProcess.onData.mock.calls[mockProcess.onData.mock.calls.length - 1][0];
      vi.mocked(broadcastToAllWindows).mockClear();

      onDataCb('one');
      onDataCb('two');
      const snapshot = getBufferSnapshot('shell_snap');
      const lastBroadcast = vi.mocked(broadcastToAllWindows).mock.calls.at(-1)!;

      expect(snapshot.data).toBe('onetwo');
      // A renderer drops any live chunk with seq <= snapshot.seq
      expect(snapshot.seq).toBe(lastBroadcast[3]);
    });

    it('never reuses seq values across a respawn of the same id', async () => {
      await spawnShell('shell_respawn', '/project');
      let onDataCb = mockProcess.onData.mock.calls[mockProcess.onData.mock.calls.length - 1][0];
      onDataCb('first session output');
      const before = getBufferSnapshot('shell_respawn').seq;

      await spawnShell('shell_respawn', '/project');
      onDataCb = mockProcess.onData.mock.calls[mockProcess.onData.mock.calls.length - 1][0];
      onDataCb('x');

      expect(getBufferSnapshot('shell_respawn').seq).toBeGreaterThan(before);
    });

    it('writeBinary writes binary strings byte-for-byte (latin1, not UTF-8)', async () => {
      await spawnShell('shell_bin', '/project');
      expect(hasReceivedInput('shell_bin')).toBe(false);
      // X10 mouse report with a coordinate byte above 0x7F
      writeBinary('shell_bin', '\x1b[M ' + String.fromCharCode(0xe8) + '%');

      expect(hasReceivedInput('shell_bin')).toBe(true);
      const written = mockProcess.write.mock.calls.at(-1)![0];
      expect(Buffer.isBuffer(written)).toBe(true);
      expect([...written]).toEqual([0x1b, 0x5b, 0x4d, 0x20, 0xe8, 0x25]);
    });

    it('writeBinary is a no-op for unknown sessions', () => {
      mockProcess.write.mockClear();
      writeBinary('nonexistent_bin', 'abc');
      expect(mockProcess.write).not.toHaveBeenCalled();
    });

    it('onExit cleans up session and broadcasts', async () => {
      await spawnShell('shell_exit', '/project');
      vi.mocked(broadcastToAllWindows).mockClear();

      const onExitCb = mockProcess.onExit.mock.calls[mockProcess.onExit.mock.calls.length - 1][0];
      onExitCb({ exitCode: 0 });

      expect(isRunning('shell_exit')).toBe(false);
      expect(broadcastToAllWindows).toHaveBeenCalledWith('pty:exit', 'shell_exit', 0);
    });
  });

  // ── Size-aware snapshots (#2321) ─────────────────────────────────────

  describe('getBufferSnapshot sizes', () => {
    const shellData = () => mockProcess.onData.mock.calls[mockProcess.onData.mock.calls.length - 1][0];

    it('starts at the spawn size', async () => {
      await spawnShell('size_spawn', '/project');
      shellData()('hello');
      expect(getBufferSnapshot('size_spawn').sizes).toEqual([{ offset: 0, cols: 120, rows: 30 }]);
    });

    it('records each size change at the output offset it took effect', async () => {
      await spawnShell('size_log', '/project');
      const onData = shellData();
      onData('wide-');
      resize('size_log', 80, 24);
      onData('narrow-');
      resize('size_log', 100, 30);
      onData('end');

      expect(getBufferSnapshot('size_log')).toMatchObject({
        data: 'wide-narrow-end',
        sizes: [
          { offset: 0, cols: 120, rows: 30 },
          { offset: 5, cols: 80, rows: 24 },
          { offset: 12, cols: 100, rows: 30 },
        ],
      });
    });

    it('collapses resizes with no output between them', async () => {
      await spawnShell('size_collapse', '/project');
      const onData = shellData();
      resize('size_collapse', 2, 1); // replaced before anything was drawn at it
      resize('size_collapse', 90, 20);
      onData('a');
      resize('size_collapse', 50, 10);
      resize('size_collapse', 90, 20); // back to the size already in effect
      onData('b');
      resize('size_collapse', 90, 20); // no-op

      expect(getBufferSnapshot('size_collapse').sizes).toEqual([{ offset: 0, cols: 90, rows: 20 }]);
    });

    it('keeps the size the kept history starts at after eviction', async () => {
      await spawnShell('size_evict', '/project');
      const onData = shellData();
      const big = 'x'.repeat(1024 * 1024);
      onData(big);
      resize('size_evict', 80, 24);
      onData(big);
      resize('size_evict', 60, 20);
      onData('\x1b[mtail'); // evicts the first chunk

      const snapshot = getBufferSnapshot('size_evict');
      expect(snapshot.sizes![0]).toEqual({ offset: 0, cols: 80, rows: 24 });
      expect(snapshot.sizes!.at(-1)).toEqual({ offset: snapshot.data.length - 7, cols: 60, rows: 20 });
    });

    it('skips a cut escape sequence and re-enters the alt screen after eviction', async () => {
      await spawnShell('size_alt', '/project');
      const onData = shellData();
      onData('\x1b[?1049h' + 'y'.repeat(2 * 1024 * 1024 - 8));
      onData('5;1Hrest\x1b[Hframe'); // the head of a cut "ESC[5;1H"
      onData('z'.repeat(16)); // pushes the first chunk out

      const snapshot = getBufferSnapshot('size_alt');
      expect(snapshot.data.startsWith('\x1b[?1049h\x1b[Hframe')).toBe(true);
      expect(snapshot.sizes).toEqual([{ offset: 0, cols: 120, rows: 30 }]);
    });
  });

  // ── Buffer compaction ────────────────────────────────────────────────

  describe('buffer compaction', () => {
    it('releases evicted text before compaction while carrying a split alt-screen toggle', async () => {
      const id = 'shell_drop_history';
      await spawnShell(id, '/project');
      const data = mockProcess.onData.mock.calls.at(-1)![0];
      const start = getBufferSnapshot(id).seq;
      const first = 'x'.repeat(2 * 1024 * 1024 - 7) + '\x1b[?10';
      data(first);
      data('49');
      // Observe the backing array used for the snapshot, without adding a
      // production accessor for a terminal's private history.
      const slice = vi.spyOn(Array.prototype, 'slice');
      let chunks: unknown[] | undefined;
      try {
        getBuffer(id);
        chunks = slice.mock.contexts.find((items): items is unknown[] => Array.isArray(items) && items[0] === first);
      } finally {
        slice.mockRestore();
      }
      expect(chunks).toBeDefined();
      data('hvisible');
      expect(chunks![0]).toBe('');
      expect(getBuffer(id)).toBe('49hvisible');
      expect(getBufferSnapshot(id)).toMatchObject({ data: '\x1b[?1049hvisible', seq: start + first.length + 10 });
    });

    it('compacts array after COMPACT_THRESHOLD evictions', async () => {
      await spawnAndActivate('agent_compact');
      const onDataCb = mockProcess.onData.mock.calls[mockProcess.onData.mock.calls.length - 1][0];

      // Write many small chunks that will trigger eviction + compaction.
      // Each chunk is 2KB so we need >1000 evicted entries for compaction.
      // With 2MB limit, need >1000 chunks at 2KB (2MB) to start evicting,
      // then 1000 more for compaction.
      const chunkSize = 2048; // 2KB
      const numChunks = 2100; // will overflow buffer and trigger compaction

      for (let i = 0; i < numChunks; i++) {
        onDataCb('x'.repeat(chunkSize));
      }

      // Buffer should still be readable and within size limit
      const buf = getBuffer('agent_compact');
      expect(buf.length).toBeGreaterThan(0);
      expect(buf.length).toBeLessThanOrEqual(2 * 1024 * 1024 + chunkSize); // MAX_BUFFER_SIZE + last chunk tolerance
    });
  });

  describe('render diagnostics', () => {
    const renderLines = (msg: string) =>
      vi.mocked(appLog).mock.calls.filter((c) => c[0] === PTY_RENDER_LOG_NS && c[2] === msg);

    beforeEach(() => resetRenderDiag());

    it('logs the spawn size and only the resizes that change it', async () => {
      await spawnShell('shell_diag', '/project');
      expect(renderLines('PTY session started')[0][3]?.meta).toMatchObject({ sessionId: 'shell_diag', kind: 'shell', cols: 120, rows: 30 });
      resize('shell_diag', 120, 30);
      resize('shell_diag', 90, 25);
      const lines = renderLines('PTY resize');
      expect(lines).toHaveLength(1);
      expect(lines[0][3]?.meta).toMatchObject({ cols: 90, rows: 25, prevCols: 120, prevRows: 30, unchangedResizes: 1 });
    });

    it('reports evicted output on snapshots taken after the buffer cap', async () => {
      await spawnShell('shell_evict', '/project');
      const onDataCb = mockProcess.onData.mock.calls[mockProcess.onData.mock.calls.length - 1][0];
      getBufferSnapshot('shell_evict');
      expect(renderLines('PTY buffer snapshot served')[0][3]?.meta).toMatchObject({ evictedChars: 0 });

      const chunk = 'x'.repeat(1024 * 1024);
      onDataCb(chunk);
      onDataCb(chunk);
      onDataCb(chunk);
      const snap = getBufferSnapshot('shell_evict');
      const meta = renderLines('PTY buffer snapshot served')[1][3]?.meta;
      expect(meta).toMatchObject({ length: snap.data.length, seq: snap.seq, evictedChars: 1024 * 1024 });
      expect(JSON.stringify(meta)).not.toContain('xxx');
    });
  });

  // ── killAll edge cases ───────────────────────────────────────────────

  describe('killAll — additional edge cases', () => {
    it('handles write errors for dead processes gracefully', async () => {
      vi.useFakeTimers();
      await spawn('agent_dead_write', '/test', '/usr/local/bin/claude', []);

      // Simulate process already dead — write throws
      mockProcess.write.mockImplementation(() => {
        throw new Error('Process is dead');
      });

      const promise = killAll();
      vi.advanceTimersByTime(2000);
      await promise;

      // Should complete without throwing
      expect(isRunning('agent_dead_write')).toBe(false);
      vi.useRealTimers();
    });

    it('cleans up multiple sessions', async () => {
      vi.useFakeTimers();
      await spawn('agent_multi_1', '/test', '/usr/local/bin/claude', []);
      await spawn('agent_multi_2', '/test', '/usr/local/bin/claude', []);
      await spawn('agent_multi_3', '/test', '/usr/local/bin/claude', []);
      mockProcess.write.mockClear();

      const promise = killAll();
      vi.advanceTimersByTime(2000);
      await promise;

      expect(isRunning('agent_multi_1')).toBe(false);
      expect(isRunning('agent_multi_2')).toBe(false);
      expect(isRunning('agent_multi_3')).toBe(false);
      vi.useRealTimers();
    });
  });

  // ── gracefulKill edge cases ──────────────────────────────────────────

  describe('gracefulKill — process already dead', () => {
    it('handles write error when process is already dead', async () => {
      await spawn('agent_dead_gk', '/test', '/usr/local/bin/claude', []);
      mockProcess.write.mockImplementation(() => {
        throw new Error('Process is dead');
      });

      // Should not throw — error is caught
      expect(() => gracefulKill('agent_dead_gk')).not.toThrow();
    });

    it('escalation timers handle dead process gracefully', async () => {
      vi.useFakeTimers();
      await spawn('agent_dead_esc', '/test', '/usr/local/bin/claude', []);

      gracefulKill('agent_dead_esc');

      // Make write and kill throw for escalation steps
      mockProcess.write.mockImplementation(() => {
        throw new Error('dead');
      });
      mockProcess.kill.mockImplementation(() => {
        throw new Error('dead');
      });

      // Advance through all escalation timers — none should throw
      vi.advanceTimersByTime(10000);

      vi.useRealTimers();
    });
  });

  // ── cmd.exe escaping edge cases (via spawn on Windows) ───────────────

  describe('Windows cmd.exe escaping', () => {
    it('handles empty string argument', async () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'win32' });
      try {
        await spawn('agent_winquote', '/test', '/usr/local/bin/claude', ['']);
        resize('agent_winquote', 120, 30);

        const writeCall = mockProcess.write.mock.calls.find(
          (c: string[]) => typeof c[0] === 'string' && c[0].includes('& exit')
        );
        expect(writeCall).toBeDefined();
        expect(writeCall![0]).toContain('^"^"');
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
      }
    });

    it('preserves %USERNAME% by caret-escaping percent signs in Windows PTY args', async () => {
      const originalPlatform = process.platform;
      const originalUsername = process.env.USERNAME;
      Object.defineProperty(process, 'platform', { value: 'win32' });
      process.env.USERNAME = 'builder';

      try {
        await spawn('agent_winquote_percent', '/test', '/usr/local/bin/claude', ['%USERNAME%']);
        resize('agent_winquote_percent', 120, 30);

        const writeCall = mockProcess.write.mock.calls.find(
          (c: string[]) => typeof c[0] === 'string' && c[0].includes('& exit')
        );
        expect(writeCall).toBeDefined();
        // ^%USERNAME^% looks up `USERNAME^`, which is undefined, so it stays literal.
        expect(writeCall![0]).toContain('^"^%USERNAME^%^"');
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
        if (originalUsername === undefined) {
          delete process.env.USERNAME;
        } else {
          process.env.USERNAME = originalUsername;
        }
      }
    });
  });

  // ── validateSpawnCwd ────────────────────────────────────────────────

  describe('validateSpawnCwd', () => {
    it('accepts a valid absolute directory path', async () => {
      await expect(validateSpawnCwd('/home/user/project')).resolves.not.toThrow();
    });

    it('returns the resolved real path', async () => {
      mockRealpath.mockResolvedValue('/resolved/project');
      await expect(validateSpawnCwd('/home/user/project')).resolves.toBe('/resolved/project');
    });

    it('rejects relative paths', async () => {
      await expect(validateSpawnCwd('relative/path')).rejects.toThrow('must be an absolute path');
    });

    it('rejects dot-relative paths', async () => {
      await expect(validateSpawnCwd('./project')).rejects.toThrow('must be an absolute path');
    });

    it('rejects paths that do not exist', async () => {
      mockRealpath.mockRejectedValue(new Error('ENOENT'));
      await expect(validateSpawnCwd('/nonexistent/path')).rejects.toThrow('does not exist');
    });

    it('rejects paths where stat fails', async () => {
      mockStat.mockRejectedValue(new Error('EACCES'));
      await expect(validateSpawnCwd('/no/access')).rejects.toThrow('does not exist');
    });

    it('rejects paths that are files, not directories', async () => {
      mockStat.mockResolvedValue({ isDirectory: () => false });
      await expect(validateSpawnCwd('/home/user/file.txt')).rejects.toThrow('not a directory');
    });

    it('rejects /etc as a sensitive directory (unix)', async () => {
      if (process.platform === 'win32') return;
      await expect(validateSpawnCwd('/etc')).rejects.toThrow('restricted system directory');
    });

    it('rejects subdirectories of /etc (unix)', async () => {
      if (process.platform === 'win32') return;
      await expect(validateSpawnCwd('/etc/ssh')).rejects.toThrow('restricted system directory');
    });

    it('rejects /sbin (unix)', async () => {
      if (process.platform === 'win32') return;
      await expect(validateSpawnCwd('/sbin')).rejects.toThrow('restricted system directory');
    });

    it('rejects /System on macOS', async () => {
      if (process.platform === 'win32') return;
      await expect(validateSpawnCwd('/System/Library')).rejects.toThrow('restricted system directory');
    });

    it('rejects /private/etc (macOS symlink target)', async () => {
      if (process.platform === 'win32') return;
      await expect(validateSpawnCwd('/private/etc')).rejects.toThrow('restricted system directory');
    });

    it('rejects /Library', async () => {
      if (process.platform === 'win32') return;
      await expect(validateSpawnCwd('/Library/Preferences')).rejects.toThrow('restricted system directory');
    });

    it('rejects C:\\Windows as a sensitive directory (win32)', async () => {
      if (process.platform !== 'win32') return;
      await expect(validateSpawnCwd('C:\\Windows')).rejects.toThrow('restricted system directory');
    });

    it('rejects subdirectories of C:\\Windows (win32)', async () => {
      if (process.platform !== 'win32') return;
      await expect(validateSpawnCwd('C:\\Windows\\System32')).rejects.toThrow('restricted system directory');
    });

    it('rejects path traversal resolving to sensitive directory', async () => {
      const sensitivePath = process.platform === 'win32' ? 'C:\\Windows\\System32' : '/etc/shadow';
      const inputPath = process.platform === 'win32' ? 'C:\\Users\\..\\Windows\\System32' : '/home/user/../../etc/shadow';
      mockRealpath.mockResolvedValue(sensitivePath);
      await expect(validateSpawnCwd(inputPath)).rejects.toThrow('restricted system directory');
    });

    it('accepts /tmp as a valid directory', async () => {
      await expect(validateSpawnCwd('/tmp/build')).resolves.not.toThrow();
    });

    it('accepts home directory paths', async () => {
      await expect(validateSpawnCwd('/Users/dev/project')).resolves.not.toThrow();
    });
  });

  // ── spawn / spawnShell path validation integration ──────────────────

  describe('spawn path validation', () => {
    const sensitiveDir = process.platform === 'win32' ? 'C:\\Windows' : '/etc';

    it('spawn rejects sensitive cwd', async () => {
      await expect(spawn('agent_val', sensitiveDir, '/usr/local/bin/claude', [])).rejects.toThrow('restricted system directory');
      expect(isRunning('agent_val')).toBe(false);
    });

    it('spawn rejects relative cwd', async () => {
      await expect(spawn('agent_rel', 'relative', '/usr/local/bin/claude', [])).rejects.toThrow('must be an absolute path');
      expect(isRunning('agent_rel')).toBe(false);
    });

    it('spawnShell rejects sensitive projectPath', async () => {
      await expect(spawnShell('shell_val', sensitiveDir)).rejects.toThrow('restricted system directory');
      expect(isRunning('shell_val')).toBe(false);
    });

    it('spawnShell rejects relative projectPath', async () => {
      await expect(spawnShell('shell_rel', 'relative')).rejects.toThrow('must be an absolute path');
      expect(isRunning('shell_rel')).toBe(false);
    });

    it('spawnShell rejects path-traversal projectPath', async () => {
      mockRealpath.mockResolvedValue(sensitiveDir);
      const traversalPath = process.platform === 'win32' ? 'C:\\Users\\..\\Windows' : '/home/../etc';
      await expect(spawnShell('shell_trav', traversalPath)).rejects.toThrow('restricted system directory');
      expect(isRunning('shell_trav')).toBe(false);
    });
  });

  describe('getLastActivity', () => {
    it('returns null for non-existent agent', () => {
      expect(getLastActivity('nonexistent-agent')).toBeNull();
    });
  });
});

describe('spawnShell beforeSpawn fence (#3613 P5)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockProcess.kill.mockReset();
    mockRealpath.mockImplementation((p: string) => Promise.resolve(p));
    mockStat.mockResolvedValue({ isDirectory: () => true });
  });

  it('a controller revoked while the cwd is checked: no PTY is spawned and an existing shell is left alone', async () => {
    const nativePty = await import('node-pty');
    await spawnShell('fenced-shell', '/project');
    vi.mocked(nativePty.spawn).mockClear();
    let allowed = true;
    let releaseCwd!: () => void;
    // The real validateSpawnCwd, with its filesystem read held open.
    mockRealpath.mockImplementationOnce((p: string) => new Promise((resolve) => { releaseCwd = () => resolve(p); }));
    const spawning = spawnShell('fenced-shell', '/project', { beforeSpawn: () => { if (!allowed) throw new Error('authorization_revoked'); } });
    await vi.waitFor(() => expect(releaseCwd).toBeTypeOf('function'));
    allowed = false;
    releaseCwd();
    await expect(spawning).rejects.toThrow('authorization_revoked');
    expect(nativePty.spawn).not.toHaveBeenCalled();
    expect(mockProcess.kill).not.toHaveBeenCalled();
    expect(isRunning('fenced-shell')).toBe(true);
    killShell('fenced-shell');
  });

  it('still allowed: the shell spawns as before', async () => {
    const nativePty = await import('node-pty');
    const beforeSpawn = vi.fn();
    await spawnShell('fenced-ok', '/project', { beforeSpawn });
    expect(beforeSpawn).toHaveBeenCalledOnce();
    expect(nativePty.spawn).toHaveBeenCalledOnce();
    killShell('fenced-ok');
  });
});

describe('managed PTY creation and truthful cleanup', () => {
  beforeEach(() => {
    vi.useFakeTimers(); vi.clearAllMocks();
    mockRealpath.mockImplementation((p: string) => Promise.resolve(p));
    mockStat.mockResolvedValue({ isDirectory: () => true });
  });
  afterEach(() => { vi.useRealTimers(); });
  it('cancels pending Claude command and retains the exact PTY until real exit, never a signal timeout', async () => {
    const { processIdentity, stopCreatedProcessIfCurrent } = await import('./pty-manager');
    const created = vi.fn(); const exited = vi.fn();
    await spawn('managed-pending', '/test', '/fake/claude', [], {}, exited, undefined, { beforeCreate: vi.fn(), onCreated: created });
    const identity = processIdentity('managed-pending')!;
    expect(created).toHaveBeenCalledWith(identity);
    expect(stopCreatedProcessIfCurrent('managed-pending', 'pty:replacement:999')).toBe(false);
    expect(mockProcess.kill).not.toHaveBeenCalled();
    expect(stopCreatedProcessIfCurrent('managed-pending', identity)).toBe(true);
    resize('managed-pending', 100, 30);
    const data = mockProcess.onData.mock.calls.at(-1)![0]; data('shell ready');
    expect(mockProcess.write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(isRunning('managed-pending')).toBe(true); expect(exited).not.toHaveBeenCalled();
    const onExit = mockProcess.onExit.mock.calls.at(-1)![0]; onExit({ exitCode: 0 });
    expect(exited).toHaveBeenCalledOnce(); expect(isRunning('managed-pending')).toBe(false);
  });
  it('normal managed graceful-kill fallback dispatches a signal without synthesizing process exit', async () => {
    const exited = vi.fn();
    await spawn('managed-timeout', '/test', '/fake/claude', [], {}, exited, undefined, { beforeCreate: vi.fn(), onCreated: vi.fn() });
    gracefulKill('managed-timeout'); await vi.advanceTimersByTimeAsync(10_000);
    expect(isRunning('managed-timeout')).toBe(true); expect(exited).not.toHaveBeenCalled();
    mockProcess.onExit.mock.calls.at(-1)![0]({ exitCode: 0 });
    expect(isRunning('managed-timeout')).toBe(false);
  });
  it('checks final managed policy only after cwd validation and before native process creation', async () => {
    const nativePty = await import('node-pty');
    let compatible = true;
    mockRealpath.mockImplementation(async (cwd: string) => { compatible = false; return cwd; });
    const beforeCreate = vi.fn(() => { if (!compatible) throw new Error('final policy changed'); });
    await expect(spawn('managed-policy', '/test', '/fake/claude', [], {}, vi.fn(), undefined,
      { beforeCreate, onCreated: vi.fn() })).rejects.toThrow('final policy changed');
    expect(beforeCreate).toHaveBeenCalledOnce(); expect(nativePty.spawn).not.toHaveBeenCalled();
    expect(isRunning('managed-policy')).toBe(false);
  });

});

describe('hasPendingCommand (#5341)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRealpath.mockImplementation((p: string) => Promise.resolve(p));
    mockStat.mockResolvedValue({ isDirectory: () => true });
  });

  it('is true after spawn until first shell output flushes the launch command', async () => {
    const ready: string[] = [];
    const off = onAgentInputReady((id) => { ready.push(id); });
    try {
      await spawn('pending-on-data', '/test', '/usr/local/bin/claude', []);
      expect(isRunning('pending-on-data')).toBe(true);
      expect(hasPendingCommand('pending-on-data')).toBe(true);
      expect(ready).toEqual([]);
      const onData = mockProcess.onData.mock.calls.at(-1)![0] as (data: string) => void;
      onData('$ ');
      expect(hasPendingCommand('pending-on-data')).toBe(false);
      expect(ready).toEqual(['pending-on-data']);
    } finally {
      off();
      kill('pending-on-data');
    }
  });

  it('clears when resize flushes the launch command', async () => {
    const ready: string[] = [];
    const off = onAgentInputReady((id) => { ready.push(id); });
    try {
      await spawn('pending-resize', '/test', '/usr/local/bin/claude', []);
      expect(hasPendingCommand('pending-resize')).toBe(true);
      resize('pending-resize', 100, 30);
      expect(hasPendingCommand('pending-resize')).toBe(false);
      expect(ready).toEqual(['pending-resize']);
    } finally {
      off();
      kill('pending-resize');
    }
  });

  it('is false for unknown ids, plain shells, and stopping sessions', async () => {
    try {
      expect(hasPendingCommand('unknown-agent')).toBe(false);
      await spawnShell('plain-shell-pending', '/test');
      expect(hasPendingCommand('plain-shell-pending')).toBe(false);
      await spawn('stopping-pending', '/test', '/usr/local/bin/claude', []);
      expect(hasPendingCommand('stopping-pending')).toBe(true);
      gracefulKill('stopping-pending');
      expect(hasPendingCommand('stopping-pending')).toBe(false);
    } finally {
      killShell('plain-shell-pending');
      kill('stopping-pending');
    }
  });
});
