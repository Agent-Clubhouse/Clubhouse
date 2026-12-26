import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as http from 'http';
import { WebSocket } from 'ws';
import { ANNEX_BUFFER_HEADERS } from '../../shared/annex-pty';
import type { AnnexPrincipal } from './annex-authorizer';
import type { AnnexRouteContext } from './annex-route';
import { PEER_REVOKED_CLOSE_CODE } from './annex-reverse-io';
import { AgentWorkClosedError } from './launch-gate';

const mocks = vi.hoisted(() => {
  const parkedSockets = new WeakMap<WebSocket, unknown>();
  const wsPeerFingerprints = new WeakMap<WebSocket, string>();
  const trackedQuickAgents = new Set<string>();
  const agentRegistryMap = new Map<string, { projectPath: string; cwd?: string }>();
  const state = {
    wss: {} as unknown,
    pairingCurrent: true,
    controlAllowed: true,
    deviceAllowed: true,
    stillPaired: true,
    incarnations: new Map<string, string>(),
    devices: new WeakMap<WebSocket, { fingerprint: string; pin: string | undefined; incarnation?: string } | null>(),
    registryMutation: { pending: false, generation: 1 },
  };
  return {
    state,
    parkedSockets,
    wsPeerFingerprints,
    trackedQuickAgents,
    agentRegistryMap,
    listDurable: vi.fn<() => Promise<Array<{ id: string; worktreePath?: string }>>>(),
    findMobileAgent: vi.fn<(id: string) => Promise<unknown>>(),
    findProjectById: vi.fn<(id: string) => Promise<{ id: string; path: string } | undefined>>(),
    liveChatSessionId: vi.fn<(id: string) => string | undefined>(),
    getAgentExecutionMode: vi.fn<(id: string) => string>(),
    readBoundedPtyBuffer: vi.fn<(id: string, frameType: string) => Promise<{ data: string; seq: number; cols?: number; rows?: number; scrollbackLines?: number } | null>>(),
    resolveConfinedWorktreeById: vi.fn(),
    redactHomePath: vi.fn((p: string) => p.replace(/^\/Users\/[^/]+/, '~')),
    safeSend: vi.fn<(ws: WebSocket, data: string) => boolean>(),
    refuseIfAccessEnded: vi.fn<(ctx: AnnexRouteContext) => boolean>(),
    shellIdNamesKnownAgent: vi.fn<(id: string) => boolean>(),
    shellIdMayNameAgent: vi.fn<(id: string) => Promise<boolean>>(),
    appLog: vi.fn(),
    activeDispatcher: vi.fn<(id: string) => unknown>(),
    dispatcherShellProject: vi.fn<(id: unknown) => { id: string; path: string } | undefined>(),
    isDispatcherProjectId: vi.fn<(id: string) => boolean>(),
    dispatcherHelperIdentity: vi.fn<(liveSession?: (agentId: string) => string | undefined) => Promise<{ ids: Set<string>; sessionIds: Set<string> }>>(),
    isKnownHelperId: vi.fn<(id: string) => boolean>(),
    pty: {
      isRunning: vi.fn<(id: string) => boolean>(),
      spawnShell: vi.fn<(id: string, cwd: string, opts?: { beforeSpawn?: () => void }) => Promise<void>>(),
      killShell: vi.fn<(id: string) => void>(),
      getShellCwd: vi.fn<(id: string) => string | undefined>(),
      isShellBusy: vi.fn<(id: string) => boolean>(),
      unknownBufferSnapshot: vi.fn(() => ({ data: '', seq: 0 })),
      processIdentity: vi.fn<(id: string) => string | undefined>(),
      write: vi.fn<(id: string, data: string) => void>(),
      writeBinary: vi.fn<(id: string, data: string) => void>(),
      resize: vi.fn(),
    },
    humanPairingsCapture: vi.fn((_fp: string) => ({ current: () => state.pairingCurrent })),
  };
});

vi.mock('./agent-config', () => ({ listDurable: mocks.listDurable }));
vi.mock('./agent-registry', () => ({ agentRegistry: { get: (id: string) => mocks.agentRegistryMap.get(id) } }));
vi.mock('./annex-agent-lookup', () => ({
  findMobileAgent: mocks.findMobileAgent,
  findProjectById: mocks.findProjectById,
  liveChatSessionId: mocks.liveChatSessionId,
}));
vi.mock('./annex-agent-status', () => ({ getAgentExecutionMode: mocks.getAgentExecutionMode }));
vi.mock('./annex-frame-limits', () => ({ readBoundedPtyBuffer: mocks.readBoundedPtyBuffer }));
vi.mock('./annex-git-target', () => {
  class GitTargetError extends Error {
    constructor(public readonly status: number, message: string) { super(message); }
  }
  return {
    GitTargetError,
    redactHomePath: mocks.redactHomePath,
    resolveConfinedWorktreeById: mocks.resolveConfinedWorktreeById,
  };
});
vi.mock('./annex-live-frames', () => ({
  parkedSockets: mocks.parkedSockets,
  safeSend: mocks.safeSend,
}));
vi.mock('./annex-peer-auth', () => ({ refuseIfAccessEnded: mocks.refuseIfAccessEnded }));
vi.mock('./annex-quick-agents', () => ({ trackedQuickAgents: mocks.trackedQuickAgents }));
vi.mock('./annex-sockets', () => ({
  get wss() { return mocks.state.wss; },
  wsPeerFingerprints: mocks.wsPeerFingerprints,
  humanPairings: { capture: mocks.humanPairingsCapture },
  controlStillAllowed: () => mocks.state.controlAllowed,
  deviceOf: (ws: WebSocket) => mocks.state.devices.get(ws) ?? null,
  deviceStillAllowed: () => mocks.state.deviceAllowed,
  pairingIncarnationNow: (fp: string) => mocks.state.incarnations.get(fp) ?? '',
  socketStillPaired: (ws: WebSocket) => ws.readyState === WebSocket.OPEN && mocks.state.stillPaired,
}));
vi.mock('./controller-shell-identity', () => ({
  shellIdNamesKnownAgent: mocks.shellIdNamesKnownAgent,
  shellIdMayNameAgent: mocks.shellIdMayNameAgent,
}));
vi.mock('./log-service', () => ({ appLog: mocks.appLog }));
vi.mock('./mobile-dispatcher', () => ({
  activeDispatcher: mocks.activeDispatcher,
  dispatcherShellProject: mocks.dispatcherShellProject,
  isDispatcherProjectId: mocks.isDispatcherProjectId,
}));
vi.mock('./mobile-dispatcher-helpers', () => ({
  dispatcherHelperIdentity: mocks.dispatcherHelperIdentity,
  isKnownHelperId: mocks.isKnownHelperId,
}));
vi.mock('./project-store', () => ({
  projectRegistryMutationState: () => ({ ...mocks.state.registryMutation }),
}));
vi.mock('./pty-manager', () => mocks.pty);

import { GitTargetError } from './annex-git-target';
import { MAX_SHELLS_PER_CONNECTION, MAX_SHELL_SESSION_ID_LENGTH, TERMINAL_UNAVAILABLE } from './annex-controller-shells';
import {
  closePtyInputPacer,
  handleAgentBufferRoute,
  handleAttachWs,
  handleCloseShellWs,
  handleShellBusyRoute,
  handleSpawnShellWs,
  MAX_PTY_INPUT_SIZE,
  ptyInputPacerFor,
  refusedAsDispatcherHelper,
  resolveShellCwd,
  sendPtyError,
  sendWsError,
  shells,
  terminalReadableBy,
  withLifecycleSlot,
} from './annex-terminals';

type FakeWs = WebSocket & {
  pause: ReturnType<typeof vi.fn<() => void>>;
  resume: ReturnType<typeof vi.fn<() => void>>;
  close: ReturnType<typeof vi.fn<(code?: number, data?: string | Buffer) => void>>;
};

function setReadyState(ws: FakeWs, state: number): void {
  (ws as unknown as { readyState: number }).readyState = state;
}

function makeWs(device: { fingerprint: string; pin: string; incarnation?: string } | null = { fingerprint: 'fp-1', pin: 'pin-1', incarnation: 'inc-1' }): FakeWs {
  const wsObj = {
    readyState: WebSocket.OPEN as number,
    send: vi.fn(),
    pause: vi.fn<() => void>(),
    resume: vi.fn<() => void>(),
    close: vi.fn<(code?: number, data?: string | Buffer) => void>(),
  };
  wsObj.close.mockImplementation(() => { wsObj.readyState = WebSocket.CLOSED; });
  const ws = wsObj as unknown as FakeWs;
  if (device) {
    mocks.state.devices.set(ws, device);
    mocks.wsPeerFingerprints.set(ws, device.fingerprint);
    if (device.incarnation) mocks.state.incarnations.set(device.fingerprint, device.incarnation);
  }
  return ws;
}

interface FakeRes {
  status: number;
  headers: Record<string, unknown>;
  body: string;
  writeHead: ReturnType<typeof vi.fn>;
  end: ReturnType<typeof vi.fn>;
}

function makeRouteCtx(principal?: AnnexPrincipal): { ctx: AnnexRouteContext; res: FakeRes } {
  const res: FakeRes = {
    status: 0,
    headers: {},
    body: '',
    writeHead: vi.fn((status: number, headers?: Record<string, unknown>) => {
      res.status = status;
      res.headers = headers ?? {};
    }),
    end: vi.fn((body?: string) => {
      res.body = body ?? '';
    }),
  };
  const ctx = {
    req: { socket: { remoteAddress: '127.0.0.1' } } as unknown as http.IncomingMessage,
    res: res as unknown as http.ServerResponse,
    url: '/api/v1/agents/a/buffer',
    method: 'GET',
    requireMtls: () => false,
    principal: principal as AnnexPrincipal,
    reauthorize: () => ({ ok: true as const, principal: principal as AnnexPrincipal }),
  } as unknown as AnnexRouteContext;
  return { ctx, res };
}

const frameCursors = new WeakMap<WebSocket, number>();

function sentFrames(ws: WebSocket): Array<{ type: string; payload: Record<string, unknown> }> {
  return mocks.safeSend.mock.calls
    .filter(([target]) => target === ws)
    .map(([, data]) => JSON.parse(data) as { type: string; payload: Record<string, unknown> });
}

function drainFrames(ws: WebSocket): Array<{ type: string; payload: Record<string, unknown> }> {
  const all = sentFrames(ws);
  const start = frameCursors.get(ws) ?? 0;
  frameCursors.set(ws, all.length);
  return all.slice(start);
}

const VALID_WT_ID = 'wt_0123456789abcdef01234567';

beforeEach(() => {
  mocks.state.wss = {};
  mocks.state.pairingCurrent = true;
  mocks.state.controlAllowed = true;
  mocks.state.deviceAllowed = true;
  mocks.state.stillPaired = true;
  mocks.state.incarnations.clear();
  mocks.state.registryMutation = { pending: false, generation: 1 };
  mocks.trackedQuickAgents.clear();
  mocks.agentRegistryMap.clear();

  mocks.listDurable.mockResolvedValue([]);
  mocks.findMobileAgent.mockResolvedValue(null);
  mocks.findProjectById.mockResolvedValue({ id: 'proj-1', path: '/Users/dev/project' });
  mocks.getAgentExecutionMode.mockReturnValue('pty');
  mocks.readBoundedPtyBuffer.mockResolvedValue({ data: 'hello', seq: 7, cols: 80, rows: 24 });
  mocks.resolveConfinedWorktreeById.mockResolvedValue('/Users/dev/project-wt');
  mocks.redactHomePath.mockImplementation((p: string) => p.replace(/^\/Users\/[^/]+/, '~'));
  mocks.safeSend.mockReturnValue(true);
  mocks.refuseIfAccessEnded.mockReturnValue(false);
  mocks.shellIdNamesKnownAgent.mockReturnValue(false);
  mocks.shellIdMayNameAgent.mockResolvedValue(false);
  mocks.activeDispatcher.mockReturnValue(undefined);
  mocks.dispatcherShellProject.mockReturnValue(undefined);
  mocks.isDispatcherProjectId.mockReturnValue(false);
  mocks.dispatcherHelperIdentity.mockResolvedValue({ ids: new Set(), sessionIds: new Set() });
  mocks.isKnownHelperId.mockReturnValue(false);
  mocks.humanPairingsCapture.mockImplementation(() => ({ current: () => mocks.state.pairingCurrent }));

  mocks.pty.isRunning.mockReturnValue(false);
  mocks.pty.spawnShell.mockImplementation(async (_id, _cwd, opts) => { opts?.beforeSpawn?.(); });
  mocks.pty.killShell.mockImplementation(() => {});
  mocks.pty.getShellCwd.mockReturnValue(undefined);
  mocks.pty.isShellBusy.mockReturnValue(false);
  mocks.pty.unknownBufferSnapshot.mockReturnValue({ data: '', seq: 0 });
  mocks.pty.processIdentity.mockReturnValue('proc-1');
  mocks.pty.write.mockImplementation(() => {});
  mocks.pty.writeBinary.mockImplementation(() => {});
});

afterEach(() => {
  shells.endAll();
  vi.useRealTimers();
});

describe('resolveShellCwd', () => {
  it('resolves project path, durable worktreePath/fallback, quick agent cwd/fallback, and null for mismatched or missing agents', async () => {
    const project = { path: '/repo/proj' };
    expect(await resolveShellCwd(project)).toBe('/repo/proj');

    mocks.listDurable.mockResolvedValue([
      { id: 'dur-wt', worktreePath: '/repo/proj/.wt/dur-wt' },
      { id: 'dur-main' },
    ]);
    expect(await resolveShellCwd(project, 'dur-wt')).toBe('/repo/proj/.wt/dur-wt');
    expect(await resolveShellCwd(project, 'dur-main')).toBe('/repo/proj');

    mocks.agentRegistryMap.set('quick-cwd', { projectPath: '/repo/proj', cwd: '/repo/proj/sub' });
    mocks.agentRegistryMap.set('quick-nocwd', { projectPath: '/repo/proj' });
    mocks.agentRegistryMap.set('quick-other', { projectPath: '/repo/other', cwd: '/repo/other' });

    expect(await resolveShellCwd(project, 'quick-cwd')).toBe('/repo/proj/sub');
    expect(await resolveShellCwd(project, 'quick-nocwd')).toBe('/repo/proj');
    expect(await resolveShellCwd(project, 'quick-other')).toBeNull();
    expect(await resolveShellCwd(project, 'missing')).toBeNull();
  });
});

describe('sendWsError, sendPtyError, and withLifecycleSlot', () => {
  it('formats ws and pty error frames with optional code omitted when undefined', () => {
    const ws = makeWs();
    sendWsError(ws, 'bad_frame');
    sendPtyError(ws, 'pty:input', 'denied', { agentId: 'a1' });
    sendPtyError(ws, 'pty:input', 'full', { sessionId: 's1' }, 'pty:input_refused');

    expect(sentFrames(ws)).toEqual([
      { type: 'error', payload: { message: 'bad_frame' } },
      { type: 'error', payload: { message: 'denied', op: 'pty:input', agentId: 'a1' } },
      { type: 'error', payload: { message: 'full', op: 'pty:input', code: 'pty:input_refused', sessionId: 's1' } },
    ]);
  });

  it('caps concurrent lifecycle frames at 16 per socket and releases slots on resolve, reject, or sync throw', async () => {
    const ws = makeWs();
    const otherWs = makeWs({ fingerprint: 'fp-2', pin: 'pin-2', incarnation: 'inc-2' });
    const resolvers: Array<() => void> = [];

    for (let i = 0; i < 16; i++) {
      withLifecycleSlot(ws, 'pty:spawn-shell', () => new Promise<void>((r) => { resolvers.push(r); }), { sessionId: `s-${i}` });
    }
    // 17th is immediately refused as busy; another socket is unaffected.
    const refusedWork = vi.fn(async () => {});
    withLifecycleSlot(ws, 'pty:spawn-shell', refusedWork, { sessionId: 's-overflow' });
    expect(refusedWork).not.toHaveBeenCalled();
    expect(sentFrames(ws)).toEqual([
      { type: 'error', payload: { message: 'busy', op: 'pty:spawn-shell', sessionId: 's-overflow' } },
    ]);

    const otherWork = vi.fn(async () => {});
    withLifecycleSlot(otherWs, 'pty:spawn-shell', otherWork);
    expect(otherWork).toHaveBeenCalledTimes(1);

    // Release one slot -> 15 still running, so only 1 more fits and a 2nd additional is still refused as busy.
    resolvers.shift()!();
    await Promise.resolve();
    await Promise.resolve();

    let extraResolve!: () => void;
    const extraWork = vi.fn(() => new Promise<void>((r) => { extraResolve = r; }));
    withLifecycleSlot(ws, 'pty:spawn-shell', extraWork);
    expect(extraWork).toHaveBeenCalledTimes(1);

    const stillFullWork = vi.fn(async () => {});
    withLifecycleSlot(ws, 'pty:spawn-shell', stillFullWork, { sessionId: 'still-busy' });
    expect(stillFullWork).not.toHaveBeenCalled();
    expect(sentFrames(ws).at(-1)).toEqual({
      type: 'error',
      payload: { message: 'busy', op: 'pty:spawn-shell', sessionId: 'still-busy' },
    });

    // Release extra slot -> sync throw and async reject must both free their slots.
    extraResolve();
    await Promise.resolve();
    await Promise.resolve();

    withLifecycleSlot(ws, 'pty:spawn-shell', () => { throw new Error('sync-boom'); });
    await Promise.resolve();
    await Promise.resolve();

    const rejectWork = vi.fn(() => Promise.reject(new Error('async-boom')));
    withLifecycleSlot(ws, 'pty:spawn-shell', rejectWork);
    expect(rejectWork).toHaveBeenCalledTimes(1);

    // Drain every remaining slot, then verify all 16 slots are free again (none leaked at count=1).
    for (const r of resolvers) r();
    await Promise.resolve();
    await Promise.resolve();

    const freshResolvers: Array<() => void> = [];
    for (let i = 0; i < 16; i++) {
      withLifecycleSlot(ws, 'pty:spawn-shell', () => new Promise<void>((r) => { freshResolvers.push(r); }));
    }
    expect(freshResolvers).toHaveLength(16);
    for (const r of freshResolvers) r();
    await Promise.resolve();
    await Promise.resolve();
  });

  it('wires shells.disconnected to detach running shells only while wss is running', () => {
    const ws = makeWs();
    mocks.pty.isRunning.mockReturnValue(true);
    shells.claim('s-detach', ws);
    shells.disconnected(ws, false);
    expect(shells.detached.has('s-detach')).toBe(true);
    expect(mocks.pty.killShell).not.toHaveBeenCalled();

    // When wss is null (Annex stopping), disconnecting kills instead of detaching.
    mocks.state.wss = null;
    shells.claim('s-kill', ws);
    shells.disconnected(ws, false);
    expect(shells.detached.has('s-kill')).toBe(false);
    expect(mocks.pty.killShell).toHaveBeenCalledWith('s-kill');
  });
});

describe('handleSpawnShellWs', () => {
  it('rejects invalid sessionId values and accepts max-length sessionId', async () => {
    const ws = makeWs();
    await handleSpawnShellWs(ws, { sessionId: '' });
    await handleSpawnShellWs(ws, { sessionId: 123 });
    await handleSpawnShellWs(ws, { sessionId: 'a'.repeat(MAX_SHELL_SESSION_ID_LENGTH + 1) });
    expect(sentFrames(ws)).toEqual([
      { type: 'error', payload: { message: 'invalid_session_id', op: 'pty:spawn-shell' } },
      { type: 'error', payload: { message: 'invalid_session_id', op: 'pty:spawn-shell' } },
      { type: 'error', payload: { message: 'invalid_session_id', op: 'pty:spawn-shell' } },
    ]);

    const maxId = 'x'.repeat(MAX_SHELL_SESSION_ID_LENGTH);
    await handleSpawnShellWs(ws, { sessionId: maxId, projectId: 'proj-1' });
    expect(sentFrames(ws).at(-1)).toEqual({
      type: 'pty:spawn-shell:ack',
      payload: { sessionId: maxId, cwd: '/Users/dev/project' },
    });
  });

  it('refuses sessionId colliding with quick agents, active dispatcher, known agent (without calling async inventory), or async agent inventory before project lookup', async () => {
    const ws = makeWs();

    mocks.trackedQuickAgents.add('q-1');
    await handleSpawnShellWs(ws, { sessionId: 'q-1', projectId: 'proj-1' });
    mocks.trackedQuickAgents.clear();
    expect(drainFrames(ws)).toEqual([
      { type: 'error', payload: { message: 'session_in_use', op: 'pty:spawn-shell', sessionId: 'q-1' } },
    ]);

    mocks.activeDispatcher.mockReturnValueOnce({ id: 'd-1' });
    await handleSpawnShellWs(ws, { sessionId: 'd-1', projectId: 'proj-1' });
    expect(drainFrames(ws)).toEqual([
      { type: 'error', payload: { message: 'session_in_use', op: 'pty:spawn-shell', sessionId: 'd-1' } },
    ]);

    mocks.shellIdNamesKnownAgent.mockReturnValueOnce(true);
    await handleSpawnShellWs(ws, { sessionId: 'k-1', projectId: 'proj-1' });
    expect(drainFrames(ws)).toEqual([
      { type: 'error', payload: { message: 'session_in_use', op: 'pty:spawn-shell', sessionId: 'k-1' } },
    ]);

    // Synchronous collisions must short-circuit before calling async shellIdMayNameAgent.
    expect(mocks.shellIdMayNameAgent).not.toHaveBeenCalled();

    mocks.shellIdMayNameAgent.mockResolvedValueOnce(true);
    await handleSpawnShellWs(ws, { sessionId: 'm-1', projectId: 'proj-1' });
    expect(drainFrames(ws)).toEqual([
      { type: 'error', payload: { message: 'session_in_use', op: 'pty:spawn-shell', sessionId: 'm-1' } },
    ]);
    expect(mocks.findProjectById).not.toHaveBeenCalled();
  });

  it('ignores empty/non-string agentId, skips pairing capture without peer fingerprint, and skips findProjectById for non-string projectId', async () => {
    const wsNoFp = makeWs(null);
    await handleSpawnShellWs(wsNoFp, { sessionId: 'no-fp', projectId: 'proj-1', agentId: '' });
    expect(mocks.humanPairingsCapture).not.toHaveBeenCalled();
    expect(mocks.listDurable).not.toHaveBeenCalled();
    expect(sentFrames(wsNoFp).at(-1)).toEqual({
      type: 'pty:spawn-shell:ack',
      payload: { sessionId: 'no-fp', cwd: '/Users/dev/project' },
    });

    // Non-string agentId does not conflict with worktreeId, and non-string projectId skips findProjectById.
    const ws = makeWs();
    mocks.findProjectById.mockClear();
    mocks.dispatcherShellProject.mockReturnValueOnce({ id: 'disp', path: '/Users/dev/project' });
    await handleSpawnShellWs(ws, { sessionId: 'wt-nonstring', projectId: 42, agentId: 99, worktreeId: VALID_WT_ID });
    expect(mocks.findProjectById).not.toHaveBeenCalled();
    expect(sentFrames(ws).at(-1)?.type).toBe('pty:spawn-shell:ack');

    // Non-string projectId without dispatcherShellProject refuses project_not_found without calling findProjectById.
    await handleSpawnShellWs(ws, { sessionId: 'bad-proj', projectId: 123 });
    expect(mocks.findProjectById).not.toHaveBeenCalled();
    expect(sentFrames(ws).at(-1)?.payload.message).toBe('project_not_found');
  });

  it('validates worktreeId conflicts, format, dispatcher project, resolution errors, and project path changes', async () => {
    const ws = makeWs();

    await handleSpawnShellWs(ws, { sessionId: 's1', projectId: 'proj-1', agentId: 'a1', worktreeId: VALID_WT_ID });
    await handleSpawnShellWs(ws, { sessionId: 's2', projectId: 'proj-1', worktreeId: 'not-valid' });
    mocks.isDispatcherProjectId.mockReturnValueOnce(true);
    await handleSpawnShellWs(ws, { sessionId: 's3', projectId: 'disp-proj', worktreeId: VALID_WT_ID });

    mocks.resolveConfinedWorktreeById.mockRejectedValueOnce(new GitTargetError(400, 'worktree_outside_repo'));
    await handleSpawnShellWs(ws, { sessionId: 's4', projectId: 'proj-1', worktreeId: VALID_WT_ID });

    mocks.resolveConfinedWorktreeById.mockRejectedValueOnce(new Error('unexpected-io'));
    await handleSpawnShellWs(ws, { sessionId: 's5', projectId: 'proj-1', worktreeId: VALID_WT_ID });

    // Project path changed during worktree resolution -> git_target_changed.
    mocks.findProjectById
      .mockResolvedValueOnce({ id: 'proj-1', path: '/Users/dev/project' })
      .mockResolvedValueOnce({ id: 'proj-1', path: '/Users/dev/moved' });
    await handleSpawnShellWs(ws, { sessionId: 's6', projectId: 'proj-1', worktreeId: VALID_WT_ID });

    // Happy worktree spawn redacts home path and echoes worktreeId.
    await handleSpawnShellWs(ws, { sessionId: 's7', projectId: 'proj-1', worktreeId: VALID_WT_ID });

    expect(sentFrames(ws)).toEqual([
      { type: 'error', payload: { message: 'git_target_conflict', op: 'pty:spawn-shell', sessionId: 's1' } },
      { type: 'error', payload: { message: 'invalid_worktree_id', op: 'pty:spawn-shell', sessionId: 's2' } },
      { type: 'error', payload: { message: 'not_git_repo', op: 'pty:spawn-shell', sessionId: 's3' } },
      { type: 'error', payload: { message: 'worktree_outside_repo', op: 'pty:spawn-shell', sessionId: 's4' } },
      { type: 'error', payload: { message: 'git_worktree_unavailable', op: 'pty:spawn-shell', sessionId: 's5' } },
      { type: 'error', payload: { message: 'git_target_changed', op: 'pty:spawn-shell', sessionId: 's6' } },
      { type: 'pty:spawn-shell:ack', payload: { sessionId: 's7', cwd: '~/project-wt', worktreeId: VALID_WT_ID } },
    ]);
    expect(mocks.resolveConfinedWorktreeById).toHaveBeenCalledWith(
      '/Users/dev/project',
      VALID_WT_ID,
      { carryPrefix: true, requireExistingPrefix: true },
    );
    expect(mocks.appLog).toHaveBeenCalledWith('core:annex', 'warn', 'Remote worktree shell resolution failed', expect.anything());
  });

  it('enforces ownership, live non-shell PTY collision, detached self-replacement, and per-connection shell caps before project lookup', async () => {
    const ws1 = makeWs({ fingerprint: 'fp-1', pin: 'pin-1', incarnation: 'inc-1' });
    const ws2 = makeWs({ fingerprint: 'fp-2', pin: 'pin-2', incarnation: 'inc-2' });

    shells.claim('owned-by-1', ws1);
    await handleSpawnShellWs(ws2, { sessionId: 'owned-by-1', projectId: 'proj-1' });
    expect(sentFrames(ws2).at(-1)?.payload.message).toBe('session_in_use');
    expect(mocks.findProjectById).not.toHaveBeenCalled();

    // Desktop PTY running under id with no shell owner -> session_in_use before project lookup.
    mocks.pty.isRunning.mockImplementation((id) => id === 'desktop-pty');
    await handleSpawnShellWs(ws2, { sessionId: 'desktop-pty', projectId: 'proj-1' });
    expect(sentFrames(ws2).at(-1)?.payload.message).toBe('session_in_use');
    expect(mocks.findProjectById).not.toHaveBeenCalled();

    // Fill ws1 to MAX_SHELLS_PER_CONNECTION.
    for (let i = 1; i < MAX_SHELLS_PER_CONNECTION; i++) shells.claim(`s-${i}`, ws1);
    await handleSpawnShellWs(ws1, { sessionId: 'over-cap', projectId: 'proj-1' });
    expect(sentFrames(ws1).at(-1)?.payload.message).toBe('too_many_shells');
    expect(mocks.findProjectById).not.toHaveBeenCalled();

    // Replacing its own owned shell succeeds even when at capacity.
    await handleSpawnShellWs(ws1, { sessionId: 'owned-by-1', projectId: 'proj-1' });
    expect(sentFrames(ws1).at(-1)?.type).toBe('pty:spawn-shell:ack');

    // Spawning over its own device's detached shell ends the detached one (forgetDetached) and succeeds.
    shells.endAll();
    mocks.pty.isRunning.mockImplementation((id) => id === 'detached-own');
    shells.claim('detached-own', ws1);
    shells.disconnected(ws1, false);
    expect(shells.detached.has('detached-own')).toBe(true);
    mocks.pty.killShell.mockImplementation(() => { mocks.pty.isRunning.mockReturnValue(false); });
    await handleSpawnShellWs(ws1, { sessionId: 'detached-own', projectId: 'proj-1' });
    expect(mocks.pty.killShell).toHaveBeenCalledWith('detached-own');
    expect(shells.detached.has('detached-own')).toBe(false);
    expect(sentFrames(ws1).at(-1)?.type).toBe('pty:spawn-shell:ack');
  });

  it('captures pairing synchronously before the first await and fences authorization revocation across every await and inside beforeSpawn', async () => {
    const ws = makeWs();

    // 0. Pairing MUST be captured synchronously at entry before the first await (shellIdMayNameAgent):
    // removing wsPeerFingerprints during shellIdMayNameAgent while retiring the captured pairing must still refuse!
    mocks.humanPairingsCapture.mockClear();
    mocks.shellIdMayNameAgent.mockImplementationOnce(async () => {
      expect(mocks.humanPairingsCapture).toHaveBeenCalledTimes(1);
      mocks.wsPeerFingerprints.delete(ws);
      mocks.state.pairingCurrent = false;
      return false;
    });
    await handleSpawnShellWs(ws, { sessionId: 'rev-pre-capture', projectId: 'proj-1' });
    expect(drainFrames(ws)).toEqual([
      { type: 'error', payload: { message: 'authorization_revoked', op: 'pty:spawn-shell', sessionId: 'rev-pre-capture' } },
    ]);
    expect(mocks.listDurable).not.toHaveBeenCalled();
    mocks.wsPeerFingerprints.set(ws, 'fp-1');
    mocks.state.pairingCurrent = true;

    // 1. Revoked via pairing replacement during findProjectById -> stops before resolveShellCwd.
    mocks.findProjectById.mockImplementationOnce(async () => {
      mocks.state.pairingCurrent = false;
      return { id: 'proj-1', path: '/Users/dev/project' };
    });
    await handleSpawnShellWs(ws, { sessionId: 'rev-1', projectId: 'proj-1', agentId: 'a1' });
    expect(drainFrames(ws)).toEqual([
      { type: 'error', payload: { message: 'authorization_revoked', op: 'pty:spawn-shell', sessionId: 'rev-1' } },
    ]);
    expect(mocks.listDurable).not.toHaveBeenCalled();
    mocks.state.pairingCurrent = true;

    // 2. Revoked during rejecting resolveConfinedWorktreeById -> authorization_revoked overrides GitTargetError.
    mocks.resolveConfinedWorktreeById.mockImplementationOnce(async () => {
      mocks.state.controlAllowed = false;
      throw new GitTargetError(400, 'worktree_outside_repo');
    });
    await handleSpawnShellWs(ws, { sessionId: 'rev-wt-err', projectId: 'proj-1', worktreeId: VALID_WT_ID });
    expect(drainFrames(ws)).toEqual([
      { type: 'error', payload: { message: 'authorization_revoked', op: 'pty:spawn-shell', sessionId: 'rev-wt-err' } },
    ]);
    mocks.state.controlAllowed = true;

    // 3. Revoked during successful resolveConfinedWorktreeById -> stops before second findProjectById.
    mocks.findProjectById.mockClear();
    mocks.resolveConfinedWorktreeById.mockImplementationOnce(async () => {
      mocks.state.controlAllowed = false;
      return '/Users/dev/project-wt';
    });
    await handleSpawnShellWs(ws, { sessionId: 'rev-wt-ok', projectId: 'proj-1', worktreeId: VALID_WT_ID });
    expect(drainFrames(ws)).toEqual([
      { type: 'error', payload: { message: 'authorization_revoked', op: 'pty:spawn-shell', sessionId: 'rev-wt-ok' } },
    ]);
    expect(mocks.findProjectById).toHaveBeenCalledTimes(1);
    mocks.state.controlAllowed = true;

    // 4. Revoked during second findProjectById (worktree recheck) -> emits NEW authorization_revoked frame (not silent return or git_target_changed).
    mocks.findProjectById
      .mockResolvedValueOnce({ id: 'proj-1', path: '/Users/dev/project' })
      .mockImplementationOnce(async () => {
        mocks.state.controlAllowed = false;
        return undefined;
      });
    await handleSpawnShellWs(ws, { sessionId: 'rev-wt-recheck', projectId: 'proj-1', worktreeId: VALID_WT_ID });
    expect(drainFrames(ws)).toEqual([
      { type: 'error', payload: { message: 'authorization_revoked', op: 'pty:spawn-shell', sessionId: 'rev-wt-recheck' } },
    ]);
    mocks.state.controlAllowed = true;

    // 5. Revoked during resolveShellCwd when agent is missing -> authorization_revoked takes precedence over agent_not_found.
    mocks.listDurable.mockImplementationOnce(async () => {
      mocks.state.controlAllowed = false;
      return [];
    });
    await handleSpawnShellWs(ws, { sessionId: 'rev-2', projectId: 'proj-1', agentId: 'missing' });
    expect(drainFrames(ws)).toEqual([
      { type: 'error', payload: { message: 'authorization_revoked', op: 'pty:spawn-shell', sessionId: 'rev-2' } },
    ]);
    mocks.state.controlAllowed = true;

    // 6. Revoked during post-await shellIdMayNameAgent -> stops before spawnShell.
    mocks.pty.spawnShell.mockClear();
    mocks.shellIdMayNameAgent
      .mockResolvedValueOnce(false)
      .mockImplementationOnce(async () => {
        mocks.state.controlAllowed = false;
        return false;
      });
    await handleSpawnShellWs(ws, { sessionId: 'rev-post-inv', projectId: 'proj-1' });
    expect(drainFrames(ws)).toEqual([
      { type: 'error', payload: { message: 'authorization_revoked', op: 'pty:spawn-shell', sessionId: 'rev-post-inv' } },
    ]);
    expect(mocks.pty.spawnShell).not.toHaveBeenCalled();
    mocks.state.controlAllowed = true;

    // 7. Revoked inside beforeSpawn -> releases claim and refuses authorization_revoked.
    mocks.pty.spawnShell.mockImplementationOnce(async (_id, _cwd, opts) => {
      mocks.state.controlAllowed = false;
      opts?.beforeSpawn?.();
    });
    await handleSpawnShellWs(ws, { sessionId: 'rev-3', projectId: 'proj-1' });
    expect(drainFrames(ws)).toEqual([
      { type: 'error', payload: { message: 'authorization_revoked', op: 'pty:spawn-shell', sessionId: 'rev-3' } },
    ]);
    expect(shells.has('rev-3')).toBe(false);
    mocks.state.controlAllowed = true;
  });

  it('fences post-await TOCTOU races (agent id taken, foreign claim, racing PTY, shell cap filled)', async () => {
    const ws1 = makeWs({ fingerprint: 'fp-1', pin: 'pin-1', incarnation: 'inc-1' });
    const ws2 = makeWs({ fingerprint: 'fp-2', pin: 'pin-2', incarnation: 'inc-2' });

    // Agent took id during await (via namesAgentNow).
    mocks.findProjectById.mockImplementationOnce(async () => {
      mocks.trackedQuickAgents.add('toctou-agent-sync');
      return { id: 'proj-1', path: '/Users/dev/project' };
    });
    await handleSpawnShellWs(ws1, { sessionId: 'toctou-agent-sync', projectId: 'proj-1' });
    expect(sentFrames(ws1).at(-1)?.payload.message).toBe('session_in_use');
    expect(mocks.pty.spawnShell).not.toHaveBeenCalled();
    mocks.trackedQuickAgents.clear();

    // Agent took id during await (via async shellIdMayNameAgent only).
    mocks.shellIdMayNameAgent.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await handleSpawnShellWs(ws1, { sessionId: 'toctou-agent-async', projectId: 'proj-1' });
    expect(sentFrames(ws1).at(-1)?.payload.message).toBe('session_in_use');
    expect(mocks.pty.spawnShell).not.toHaveBeenCalled();

    // Another socket claimed sessionId during await (while PTY not running yet).
    mocks.findProjectById.mockImplementationOnce(async () => {
      shells.claim('toctou-owner', ws2);
      return { id: 'proj-1', path: '/Users/dev/project' };
    });
    await handleSpawnShellWs(ws1, { sessionId: 'toctou-owner', projectId: 'proj-1' });
    expect(sentFrames(ws1).at(-1)?.payload.message).toBe('session_in_use');
    expect(mocks.pty.spawnShell).not.toHaveBeenCalled();

    // Unowned local PTY started during await.
    mocks.findProjectById.mockImplementationOnce(async () => {
      mocks.pty.isRunning.mockReturnValue(true);
      return { id: 'proj-1', path: '/Users/dev/project' };
    });
    await handleSpawnShellWs(ws1, { sessionId: 'toctou-pty', projectId: 'proj-1' });
    expect(sentFrames(ws1).at(-1)?.payload.message).toBe('session_in_use');
    expect(mocks.pty.spawnShell).not.toHaveBeenCalled();
    mocks.pty.isRunning.mockReturnValue(false);

    // Concurrent spawns filled ws1's shell cap during await.
    mocks.findProjectById.mockImplementationOnce(async () => {
      for (let i = 0; i < MAX_SHELLS_PER_CONNECTION; i++) shells.claim(`fill-${i}`, ws1);
      return { id: 'proj-1', path: '/Users/dev/project' };
    });
    await handleSpawnShellWs(ws1, { sessionId: 'toctou-cap', projectId: 'proj-1' });
    expect(sentFrames(ws1).at(-1)?.payload.message).toBe('too_many_shells');
    expect(mocks.pty.spawnShell).not.toHaveBeenCalled();
  });

  it('guards beforeSpawn against closed sockets, superseded claims, registry pending/generation/agent races, and preserves live/superseded claims on catch', async () => {
    const ws = makeWs();
    const ws2 = makeWs({ fingerprint: 'fp-2', pin: 'pin-2', incarnation: 'inc-2' });

    // 1. Socket closed before beforeSpawn -> session_not_owned.
    mocks.pty.spawnShell.mockImplementationOnce(async (_id, _cwd, opts) => {
      setReadyState(ws, WebSocket.CLOSED);
      opts?.beforeSpawn?.();
    });
    await handleSpawnShellWs(ws, { sessionId: 'race-closed', projectId: 'proj-1' });
    expect(drainFrames(ws)).toEqual([
      { type: 'error', payload: { message: 'session_not_owned', op: 'pty:spawn-shell', sessionId: 'race-closed' } },
    ]);
    expect(shells.has('race-closed')).toBe(false);
    setReadyState(ws, WebSocket.OPEN);

    // 2. Claim superseded by another socket while ws is still OPEN -> session_not_owned and preserves ws2's claim.
    mocks.pty.spawnShell.mockImplementationOnce(async (id, _cwd, opts) => {
      shells.claim(id, ws2);
      opts?.beforeSpawn?.();
    });
    await handleSpawnShellWs(ws, { sessionId: 'race-superseded', projectId: 'proj-1' });
    expect(drainFrames(ws)).toEqual([
      { type: 'error', payload: { message: 'session_not_owned', op: 'pty:spawn-shell', sessionId: 'race-superseded' } },
    ]);
    expect(shells.owners.get('race-superseded')).toBe(ws2);

    // 2b. Claim superseded by the SAME socket under a newer claim -> rejects stale spawn and preserves the newer claim!
    let newerClaim!: object;
    mocks.pty.spawnShell.mockImplementationOnce(async (id, _cwd, opts) => {
      newerClaim = shells.claim(id, ws);
      opts?.beforeSpawn?.();
    });
    await handleSpawnShellWs(ws, { sessionId: 'race-same-ws-reclaim', projectId: 'proj-1' });
    expect(drainFrames(ws)).toEqual([
      { type: 'error', payload: { message: 'session_not_owned', op: 'pty:spawn-shell', sessionId: 'race-same-ws-reclaim' } },
    ]);
    expect(shells.isHeldUnder('race-same-ws-reclaim', ws, newerClaim)).toBe(true);

    // 3. Project registry generation changed between check and beforeSpawn.
    mocks.pty.spawnShell.mockImplementationOnce(async (_id, _cwd, opts) => {
      mocks.state.registryMutation.generation += 1;
      opts?.beforeSpawn?.();
    });
    await handleSpawnShellWs(ws, { sessionId: 'race-gen', projectId: 'proj-1' });
    expect(drainFrames(ws)).toEqual([
      { type: 'error', payload: { message: 'session_in_use', op: 'pty:spawn-shell', sessionId: 'race-gen' } },
    ]);
    expect(shells.has('race-gen')).toBe(false);

    // 4. Project registry mutation pending inside beforeSpawn.
    mocks.pty.spawnShell.mockImplementationOnce(async (_id, _cwd, opts) => {
      mocks.state.registryMutation.pending = true;
      opts?.beforeSpawn?.();
    });
    await handleSpawnShellWs(ws, { sessionId: 'race-pending', projectId: 'proj-1' });
    expect(drainFrames(ws)).toEqual([
      { type: 'error', payload: { message: 'session_in_use', op: 'pty:spawn-shell', sessionId: 'race-pending' } },
    ]);
    mocks.state.registryMutation.pending = false;

    // 5. Agent id appeared in memory inside beforeSpawn.
    mocks.pty.spawnShell.mockImplementationOnce(async (_id, _cwd, opts) => {
      mocks.trackedQuickAgents.add('race-agent-mem');
      opts?.beforeSpawn?.();
    });
    await handleSpawnShellWs(ws, { sessionId: 'race-agent-mem', projectId: 'proj-1' });
    expect(drainFrames(ws)).toEqual([
      { type: 'error', payload: { message: 'session_in_use', op: 'pty:spawn-shell', sessionId: 'race-agent-mem' } },
    ]);
    mocks.trackedQuickAgents.clear();

    // 6. Local PTY started while spawn awaited -> beforeSpawn releases claim itself even while PTY stays running.
    mocks.pty.spawnShell.mockImplementationOnce(async (_id, _cwd, opts) => {
      mocks.pty.isRunning.mockReturnValue(true);
      opts?.beforeSpawn?.();
    });
    await handleSpawnShellWs(ws, { sessionId: 'race-pty', projectId: 'proj-1' });
    expect(drainFrames(ws)).toEqual([
      { type: 'error', payload: { message: 'session_in_use', op: 'pty:spawn-shell', sessionId: 'race-pty' } },
    ]);
    expect(shells.has('race-pty')).toBe(false);
    expect(mocks.pty.killShell).not.toHaveBeenCalled();

    // 7. Replacing own already-running shell fails -> keeps ws's claim because PTY is still running!
    shells.claim('keep-running', ws);
    mocks.pty.spawnShell.mockRejectedValueOnce(new Error('restart_failed'));
    await handleSpawnShellWs(ws, { sessionId: 'keep-running', projectId: 'proj-1' });
    expect(drainFrames(ws)).toEqual([
      { type: 'error', payload: { message: 'restart_failed', op: 'pty:spawn-shell', sessionId: 'keep-running' } },
    ]);
    expect(shells.owners.get('keep-running')).toBe(ws);
    mocks.pty.isRunning.mockReturnValue(false);

    // 8. Non-Error rejection -> spawn_failed.
    mocks.pty.spawnShell.mockRejectedValueOnce('raw-failure');
    await handleSpawnShellWs(ws, { sessionId: 'non-err', projectId: 'proj-1' });
    expect(drainFrames(ws)).toEqual([
      { type: 'error', payload: { message: 'spawn_failed', op: 'pty:spawn-shell', sessionId: 'non-err' } },
    ]);
  });

  it('cleans up or undetaches an orphaned shell on disconnect during spawn, without touching another socket that took over', async () => {
    const ws = makeWs();
    const ws2 = makeWs({ fingerprint: 'fp-2', pin: 'pin-2', incarnation: 'inc-2' });

    // Case 1: ws closes while spawnShell runs and still owns it -> released and killed.
    mocks.pty.spawnShell.mockImplementationOnce(async (_id, _cwd, opts) => {
      opts?.beforeSpawn?.();
      setReadyState(ws, WebSocket.CLOSED);
    });
    await handleSpawnShellWs(ws, { sessionId: 'orphan-1', projectId: 'proj-1' });
    expect(shells.has('orphan-1')).toBe(false);
    expect(mocks.pty.killShell).toHaveBeenCalledWith('orphan-1');
    expect(sentFrames(ws)).toEqual([]);

    // Case 2: ws close handler already detached it (owners has undefined, detached has it) -> undetached AND killed.
    setReadyState(ws, WebSocket.OPEN);
    mocks.pty.killShell.mockClear();
    mocks.pty.spawnShell.mockImplementationOnce(async (id, _cwd, opts) => {
      opts?.beforeSpawn?.();
      mocks.pty.isRunning.mockReturnValue(true);
      shells.disconnected(ws, false);
      expect(shells.detached.has(id)).toBe(true);
      setReadyState(ws, WebSocket.CLOSED);
    });
    await handleSpawnShellWs(ws, { sessionId: 'orphan-detached', projectId: 'proj-1' });
    expect(shells.detached.has('orphan-detached')).toBe(false);
    expect(mocks.pty.killShell).toHaveBeenCalledWith('orphan-detached');
    mocks.pty.isRunning.mockReturnValue(false);

    // Case 3: another socket ws2 took ownership during spawn -> ws disconnect must NOT kill or release ws2's shell.
    setReadyState(ws, WebSocket.OPEN);
    mocks.pty.killShell.mockClear();
    mocks.pty.spawnShell.mockImplementationOnce(async (id, _cwd, opts) => {
      opts?.beforeSpawn?.();
      shells.claim(id, ws2);
      setReadyState(ws, WebSocket.CLOSED);
    });
    await handleSpawnShellWs(ws, { sessionId: 'taken-over', projectId: 'proj-1' });
    expect(shells.owners.get('taken-over')).toBe(ws2);
    expect(mocks.pty.killShell).not.toHaveBeenCalled();
  });

  it('uses dispatcherShellProject when present and reports project_not_found or agent_not_found otherwise', async () => {
    const ws = makeWs();
    mocks.dispatcherShellProject.mockReturnValueOnce({ id: 'disp', path: '/Users/dev/dispatcher' });
    await handleSpawnShellWs(ws, { sessionId: 'disp-shell', projectId: 'disp' });
    expect(sentFrames(ws).at(-1)).toEqual({
      type: 'pty:spawn-shell:ack',
      payload: { sessionId: 'disp-shell', cwd: '/Users/dev/dispatcher' },
    });

    mocks.findProjectById.mockResolvedValueOnce(undefined);
    await handleSpawnShellWs(ws, { sessionId: 'no-proj', projectId: 'missing' });
    expect(sentFrames(ws).at(-1)?.payload.message).toBe('project_not_found');

    await handleSpawnShellWs(ws, { sessionId: 'no-agent', projectId: 'proj-1', agentId: 'ghost' });
    expect(sentFrames(ws).at(-1)?.payload.message).toBe('agent_not_found');
  });
});

describe('handleCloseShellWs & handleAttachWs', () => {
  it('closes owned shells and refuses non-string or foreign session ids', () => {
    const ws1 = makeWs({ fingerprint: 'fp-1', pin: 'pin-1', incarnation: 'inc-1' });
    const ws2 = makeWs({ fingerprint: 'fp-2', pin: 'pin-2', incarnation: 'inc-2' });
    shells.claim('s-own', ws1);

    handleCloseShellWs(ws1, {});
    handleCloseShellWs(ws1, { sessionId: 42 });
    handleCloseShellWs(ws2, { sessionId: 's-own' });
    handleCloseShellWs(ws1, { sessionId: 's-own' });

    expect(sentFrames(ws1)).toEqual([
      { type: 'error', payload: { message: 'session_not_found', op: 'pty:close' } },
      { type: 'error', payload: { message: 'session_not_found', op: 'pty:close' } },
      { type: 'pty:close:ack', payload: { sessionId: 's-own' } },
    ]);
    expect(sentFrames(ws2)).toEqual([
      { type: 'error', payload: { message: 'session_not_found', op: 'pty:close', sessionId: 's-own' } },
    ]);
    expect(mocks.pty.killShell).toHaveBeenCalledWith('s-own');
  });

  it('attaches to running terminal-mode agents, blocks non-pty/stopped/shell targets, and handles unavailable buffers', async () => {
    const ws = makeWs();

    await handleAttachWs(ws, {});
    await handleAttachWs(ws, { agentId: '' });
    await handleAttachWs(ws, { agentId: 123 });
    mocks.getAgentExecutionMode.mockReturnValueOnce('chat');
    await handleAttachWs(ws, { agentId: 'chat-agent' });

    // Stopped agent.
    mocks.pty.isRunning.mockReturnValueOnce(false);
    await handleAttachWs(ws, { agentId: 'stopped-agent' });

    // Running shell (getShellCwd defined) is private and refused as agent_not_running.
    mocks.pty.isRunning.mockReturnValueOnce(true);
    mocks.pty.getShellCwd.mockReturnValueOnce('/tmp');
    await handleAttachWs(ws, { agentId: 'desktop-shell' });

    // Buffer unavailable.
    mocks.pty.isRunning.mockReturnValueOnce(true);
    mocks.readBoundedPtyBuffer.mockResolvedValueOnce(null);
    await handleAttachWs(ws, { agentId: 'huge-agent' });

    // Happy attach with scrollbackLines and geometry.
    mocks.pty.isRunning.mockReturnValueOnce(true);
    mocks.readBoundedPtyBuffer.mockResolvedValueOnce({ data: 'prompt$ ', seq: 12, cols: 120, rows: 40, scrollbackLines: 500 });
    await handleAttachWs(ws, { agentId: 'live-agent' });

    // Happy attach without optional cols/rows/scrollbackLines.
    mocks.pty.isRunning.mockReturnValueOnce(true);
    mocks.readBoundedPtyBuffer.mockResolvedValueOnce({ data: 'bare', seq: 1 });
    await handleAttachWs(ws, { agentId: 'bare-agent' });

    expect(sentFrames(ws)).toEqual([
      { type: 'error', payload: { message: 'agent_not_found', op: 'pty:attach' } },
      { type: 'error', payload: { message: 'agent_not_found', op: 'pty:attach' } },
      { type: 'error', payload: { message: 'agent_not_found', op: 'pty:attach' } },
      { type: 'error', payload: { message: 'agent_not_terminal', op: 'pty:attach', agentId: 'chat-agent' } },
      { type: 'error', payload: { message: 'agent_not_running', op: 'pty:attach', agentId: 'stopped-agent' } },
      { type: 'error', payload: { message: 'agent_not_running', op: 'pty:attach', agentId: 'desktop-shell' } },
      { type: 'error', payload: { message: TERMINAL_UNAVAILABLE, op: 'pty:attach', agentId: 'huge-agent' } },
      { type: 'pty:attach:ack', payload: { agentId: 'live-agent', buffer: 'prompt$ ', outputSeq: 12, cols: 120, rows: 40, scrollbackLines: 500 } },
      { type: 'pty:attach:ack', payload: { agentId: 'bare-agent', buffer: 'bare', outputSeq: 1 } },
    ]);
  });
});

describe('Dispatcher helper refusal & REST terminal routes', () => {
  const principal1: AnnexPrincipal = { fingerprint: 'fp-1', pin: 'pin-1', role: 'controller' } as AnnexPrincipal;
  const principal2: AnnexPrincipal = { fingerprint: 'fp-2', pin: 'pin-2', role: 'controller' } as AnnexPrincipal;

  it('refusedAsDispatcherHelper passes liveChatSessionId to resolve helper sessionIds, blocks helper agentIds/sessionIds, and fails closed on unreadable store unless known non-helper terminal', async () => {
    mocks.dispatcherHelperIdentity.mockResolvedValueOnce({ ids: new Set(['helper-1']), sessionIds: new Set(['sess-1']) });
    const r1 = makeRouteCtx(principal1);
    expect(await refusedAsDispatcherHelper(r1.ctx.res, 'helper-1', null, r1.ctx)).toBe(true);
    expect(r1.res.status).toBe(404);
    expect(mocks.dispatcherHelperIdentity).toHaveBeenLastCalledWith(mocks.liveChatSessionId);

    // Derive sessionIds through the liveChatSessionId callback passed into dispatcherHelperIdentity.
    mocks.liveChatSessionId.mockImplementation((id) => (id === 'helper-live' ? 'live-sess-42' : undefined));
    mocks.dispatcherHelperIdentity.mockImplementationOnce(async (getLiveSession) => {
      const resolved = getLiveSession?.('helper-live');
      return { ids: new Set(), sessionIds: new Set(resolved ? [resolved] : []) };
    });
    const r2 = makeRouteCtx(principal1);
    expect(await refusedAsDispatcherHelper(r2.ctx.res, 'other', { sessionId: 'live-sess-42' }, r2.ctx)).toBe(true);
    expect(r2.res.status).toBe(404);
    expect(mocks.liveChatSessionId).toHaveBeenCalledWith('helper-live');

    // If access already ended, do not send 404.
    mocks.dispatcherHelperIdentity.mockResolvedValueOnce({ ids: new Set(['helper-1']), sessionIds: new Set() });
    mocks.refuseIfAccessEnded.mockReturnValueOnce(true);
    const rRevoked = makeRouteCtx(principal1);
    expect(await refusedAsDispatcherHelper(rRevoked.ctx.res, 'helper-1', null, rRevoked.ctx)).toBe(true);
    expect(rRevoked.res.status).toBe(0);

    // Unreadable identity + non-null target fails closed even for known agent.
    mocks.dispatcherHelperIdentity.mockRejectedValueOnce(new Error('disk-io'));
    mocks.trackedQuickAgents.add('q-1');
    const rNonTerm = makeRouteCtx(principal1);
    expect(await refusedAsDispatcherHelper(rNonTerm.ctx.res, 'q-1', { sessionId: 'x' }, rNonTerm.ctx)).toBe(true);
    expect(rNonTerm.res.status).toBe(404);

    // Unreadable identity + terminal route (null target) allows tracked quick agent and mobile agent, but fails closed on unknown, erroring lookup, or known helper id.
    mocks.dispatcherHelperIdentity.mockRejectedValueOnce(new Error('disk-io'));
    const rAllowed = makeRouteCtx(principal1);
    expect(await refusedAsDispatcherHelper(rAllowed.ctx.res, 'q-1', null, rAllowed.ctx)).toBe(false);
    expect(rAllowed.res.status).toBe(0);

    mocks.dispatcherHelperIdentity.mockRejectedValueOnce(new Error('disk-io'));
    mocks.findMobileAgent.mockResolvedValueOnce({ id: 'mob-1' });
    const rMobAllowed = makeRouteCtx(principal1);
    expect(await refusedAsDispatcherHelper(rMobAllowed.ctx.res, 'mob-1', null, rMobAllowed.ctx)).toBe(false);
    expect(rMobAllowed.res.status).toBe(0);

    mocks.dispatcherHelperIdentity.mockRejectedValueOnce(new Error('disk-io'));
    mocks.findMobileAgent.mockResolvedValueOnce(null);
    const rUnknown = makeRouteCtx(principal1);
    expect(await refusedAsDispatcherHelper(rUnknown.ctx.res, 'unknown-term', null, rUnknown.ctx)).toBe(true);
    expect(rUnknown.res.status).toBe(404);

    mocks.dispatcherHelperIdentity.mockRejectedValueOnce(new Error('disk-io'));
    mocks.findMobileAgent.mockRejectedValueOnce(new Error('lookup-boom'));
    const rLookupErr = makeRouteCtx(principal1);
    expect(await refusedAsDispatcherHelper(rLookupErr.ctx.res, 'err-term', null, rLookupErr.ctx)).toBe(true);
    expect(rLookupErr.res.status).toBe(404);

    mocks.dispatcherHelperIdentity.mockRejectedValueOnce(new Error('disk-io'));
    mocks.isKnownHelperId.mockReturnValueOnce(true);
    const rSpoofed = makeRouteCtx(principal1);
    expect(await refusedAsDispatcherHelper(rSpoofed.ctx.res, 'q-1', null, rSpoofed.ctx)).toBe(true);
    expect(rSpoofed.res.status).toBe(404);
  });

  it('terminalReadableBy restricts controller shells to their owning device and incarnation while leaving non-shells readable', () => {
    const ws1 = makeWs({ fingerprint: 'fp-1', pin: 'pin-1', incarnation: 'inc-1' });
    shells.claim('s-priv', ws1);

    expect(terminalReadableBy('regular-agent', undefined)).toBe(true);
    expect(terminalReadableBy('s-priv', undefined)).toBe(false);
    expect(terminalReadableBy('s-priv', principal1)).toBe(true);
    expect(terminalReadableBy('s-priv', principal2)).toBe(false);

    // Incarnation mismatch blocks even the same fingerprint+pin.
    mocks.state.incarnations.set('fp-1', 'inc-new');
    expect(terminalReadableBy('s-priv', principal1)).toBe(false);
  });

  it('handleShellBusyRoute returns busy state only for readable terminals, blocks helpers/revoked access, and hides foreign shells', async () => {
    const ws1 = makeWs({ fingerprint: 'fp-1', pin: 'pin-1', incarnation: 'inc-1' });
    shells.claim('s%201', ws1);
    mocks.pty.isShellBusy.mockReturnValue(true);

    // Dispatcher helper is refused with 404 before reading busy state.
    mocks.dispatcherHelperIdentity.mockResolvedValueOnce({ ids: new Set(['helper-busy']), sessionIds: new Set() });
    const helperRes = makeRouteCtx(principal1);
    await handleShellBusyRoute(helperRes.ctx, ['ignored', 'helper-busy']);
    expect(helperRes.res.status).toBe(404);
    expect(mocks.pty.isShellBusy).not.toHaveBeenCalled();

    // Ended access returns immediately without 200.
    mocks.refuseIfAccessEnded.mockReturnValueOnce(true);
    const revokedRes = makeRouteCtx(principal1);
    await handleShellBusyRoute(revokedRes.ctx, ['ignored', 's%25201']);
    expect(revokedRes.res.status).toBe(0);
    expect(mocks.pty.isShellBusy).not.toHaveBeenCalled();

    const own = makeRouteCtx(principal1);
    await handleShellBusyRoute(own.ctx, ['ignored', 's%25201']);
    expect(own.res.status).toBe(200);
    expect(JSON.parse(own.res.body)).toEqual({ busy: true });

    mocks.pty.isShellBusy.mockClear();
    const foreign = makeRouteCtx(principal2);
    await handleShellBusyRoute(foreign.ctx, ['ignored', 's%25201']);
    expect(foreign.res.status).toBe(200);
    expect(JSON.parse(foreign.res.body)).toEqual({ busy: false });
    expect(mocks.pty.isShellBusy).not.toHaveBeenCalled();
  });

  it('handleAgentBufferRoute enforces helper/auth fences, conceals foreign/retired/reclaimed shells, handles missing principal, and returns 503 when unavailable', async () => {
    const ws1 = makeWs({ fingerprint: 'fp-1', pin: 'pin-1', incarnation: 'inc-1' });
    const ws2 = makeWs({ fingerprint: 'fp-2', pin: 'pin-2', incarnation: 'inc-2' });
    shells.claim('shell-a', ws1);

    // Helper refused before reading buffer.
    mocks.dispatcherHelperIdentity.mockResolvedValueOnce({ ids: new Set(['helper-buf']), sessionIds: new Set() });
    const helperRes = makeRouteCtx(principal1);
    await handleAgentBufferRoute(helperRes.ctx, ['ignored', 'helper-buf']);
    expect(helperRes.res.status).toBe(404);
    expect(mocks.readBoundedPtyBuffer).not.toHaveBeenCalled();

    // Access ended before read -> returns early without reading buffer.
    mocks.refuseIfAccessEnded.mockReturnValueOnce(true);
    const preRevoked = makeRouteCtx(principal1);
    await handleAgentBufferRoute(preRevoked.ctx, ['ignored', 'shell-a']);
    expect(preRevoked.res.status).toBe(0);
    expect(mocks.readBoundedPtyBuffer).not.toHaveBeenCalled();

    // Access ended AFTER read -> returns early without writing 200.
    mocks.refuseIfAccessEnded.mockReturnValueOnce(false).mockReturnValueOnce(true);
    const postRevoked = makeRouteCtx(principal1);
    await handleAgentBufferRoute(postRevoked.ctx, ['ignored', 'shell-a']);
    expect(postRevoked.res.status).toBe(0);

    // Regular agent readable even when ctx.principal is undefined (no crash reading fingerprint).
    mocks.readBoundedPtyBuffer.mockResolvedValueOnce({ data: 'anon', seq: 3 });
    const noPrincipal = makeRouteCtx(undefined);
    await handleAgentBufferRoute(noPrincipal.ctx, ['ignored', 'regular-agent']);
    expect(noPrincipal.res.status).toBe(200);
    expect(noPrincipal.res.body).toBe('anon');

    // Own shell: full buffer + byte-accurate Content-Length + headers.
    const utf8Text = 'hello 🚀';
    mocks.readBoundedPtyBuffer.mockResolvedValueOnce({ data: utf8Text, seq: 42, cols: 100, rows: 30, scrollbackLines: 250 });
    const own = makeRouteCtx(principal1);
    await handleAgentBufferRoute(own.ctx, ['ignored', 'shell-a']);
    expect(own.res.status).toBe(200);
    expect(own.res.body).toBe(utf8Text);
    expect(own.res.headers).toEqual({
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': Buffer.byteLength(utf8Text),
      [ANNEX_BUFFER_HEADERS.seq]: '42',
      [ANNEX_BUFFER_HEADERS.cols]: '100',
      [ANNEX_BUFFER_HEADERS.rows]: '30',
      [ANNEX_BUFFER_HEADERS.scrollbackLines]: '250',
    });

    // Foreign shell: answered identically to unknown terminal without reading buffer.
    mocks.readBoundedPtyBuffer.mockClear();
    const foreign = makeRouteCtx(principal2);
    await handleAgentBufferRoute(foreign.ctx, ['ignored', 'shell-a']);
    expect(mocks.readBoundedPtyBuffer).not.toHaveBeenCalled();
    expect(foreign.res.status).toBe(200);
    expect(foreign.res.body).toBe('');
    expect(foreign.res.headers[ANNEX_BUFFER_HEADERS.seq]).toBe('0');

    // Shell claim ended AND pairing incarnation retired during read -> screen still withheld (isControllerShell was true).
    mocks.readBoundedPtyBuffer.mockImplementationOnce(async () => {
      shells.release('shell-a');
      mocks.state.incarnations.set('fp-1', 'inc-retired');
      return { data: 'secret-screen', seq: 99 };
    });
    const retired = makeRouteCtx(principal1);
    await handleAgentBufferRoute(retired.ctx, ['ignored', 'shell-a']);
    expect(retired.res.status).toBe(200);
    expect(retired.res.body).toBe('');
    expect(retired.res.headers[ANNEX_BUFFER_HEADERS.seq]).toBe('0');

    // Non-shell claimed by another device during read (same incarnation for principal1, but !terminalReadableBy) -> screen withheld.
    mocks.state.incarnations.set('fp-1', 'inc-1');
    mocks.readBoundedPtyBuffer.mockImplementationOnce(async () => {
      shells.claim('newly-claimed', ws2);
      return { data: 'stolen-screen', seq: 100 };
    });
    const reclaimed = makeRouteCtx(principal1);
    await handleAgentBufferRoute(reclaimed.ctx, ['ignored', 'newly-claimed']);
    expect(reclaimed.res.status).toBe(200);
    expect(reclaimed.res.body).toBe('');
    expect(reclaimed.res.headers[ANNEX_BUFFER_HEADERS.seq]).toBe('0');

    // Unavailable snapshot -> 503.
    mocks.readBoundedPtyBuffer.mockResolvedValueOnce(null);
    const unavail = makeRouteCtx(principal1);
    await handleAgentBufferRoute(unavail.ctx, ['ignored', 'regular-agent']);
    expect(unavail.res.status).toBe(503);
    expect(JSON.parse(unavail.res.body)).toEqual({ error: TERMINAL_UNAVAILABLE });
  });
});

describe('PTY input pacer fencing and teardown', () => {
  it('exposes MAX_PTY_INPUT_SIZE as 64 KiB and routes text/binary writes while enforcing auth, shell ownership, process identity, and error handling', () => {
    expect(MAX_PTY_INPUT_SIZE).toBe(64 * 1024);

    const ws1 = makeWs({ fingerprint: 'fp-1', pin: 'pin-1', incarnation: 'inc-1' });
    const ws2 = makeWs({ fingerprint: 'fp-2', pin: 'pin-2', incarnation: 'inc-2' });
    const pacer = ptyInputPacerFor(ws1);
    expect(ptyInputPacerFor(ws1)).toBe(pacer);

    // Normal text and binary writes.
    pacer.submit({ agentId: 'a1', data: 'ls\n', binary: false, identity: 'proc-1' });
    pacer.submit({ agentId: 'a1', data: '\x03', binary: true, identity: 'proc-1' });
    expect(mocks.pty.write).toHaveBeenCalledWith('a1', 'ls\n');
    expect(mocks.pty.writeBinary).toHaveBeenCalledWith('a1', '\x03');

    // Mismatched process identity -> dropped silently.
    mocks.pty.write.mockClear();
    pacer.submit({ agentId: 'a1', data: 'stale', binary: false, identity: 'old-proc' });
    expect(mocks.pty.write).not.toHaveBeenCalled();

    // Another controller's shell -> sends session_not_found without writing.
    shells.claim('foreign-shell', ws2);
    pacer.submit({ agentId: 'foreign-shell', data: 'hi', binary: false, identity: 'proc-1' });
    expect(mocks.pty.write).not.toHaveBeenCalled();
    expect(sentFrames(ws1).at(-1)).toEqual({
      type: 'error',
      payload: { message: 'session_not_found', op: 'pty:input', agentId: 'foreign-shell' },
    });

    // AgentWorkClosedError vs generic error during write.
    mocks.pty.write.mockImplementationOnce(() => { throw new AgentWorkClosedError(); });
    pacer.submit({ agentId: 'a1', data: 'x', binary: false, identity: 'proc-1' });
    expect(sentFrames(ws1).at(-1)).toEqual({
      type: 'error',
      payload: { message: 'host_restarting', op: 'pty:input', code: 'pty:input_refused', agentId: 'a1' },
    });

    mocks.pty.write.mockImplementationOnce(() => { throw new Error('boom'); });
    pacer.submit({ agentId: 'a1', data: 'y', binary: false, identity: 'proc-1' });
    expect(sentFrames(ws1).at(-1)).toEqual({
      type: 'error',
      payload: { message: 'internal_error', op: 'pty:input', code: 'pty:input_refused', agentId: 'a1' },
    });

    // Closed socket drops input quietly without writing or re-closing the socket.
    const closedWs = makeWs();
    setReadyState(closedWs, WebSocket.CLOSED);
    const closedPacer = ptyInputPacerFor(closedWs);
    mocks.pty.write.mockClear();
    closedPacer.submit({ agentId: 'a1', data: 'ignored', binary: false, identity: 'proc-1' });
    expect(mocks.pty.write).not.toHaveBeenCalled();
    expect(closedWs.close).not.toHaveBeenCalled();
    closePtyInputPacer(closedWs);

    // Open socket whose pairing ended (stillPaired === false) while controlAllowed is still true
    // MUST still drop input, close the pacer, and close the socket with PEER_REVOKED_CLOSE_CODE.
    const unpairedWs = makeWs();
    const unpairedPacer = ptyInputPacerFor(unpairedWs);
    mocks.pty.write.mockClear();
    mocks.state.stillPaired = false;
    mocks.state.controlAllowed = true;
    unpairedPacer.submit({ agentId: 'a1', data: 'unpaired-input', binary: false, identity: 'proc-1' });
    expect(mocks.pty.write).not.toHaveBeenCalled();
    expect(unpairedPacer.closed).toBe(true);
    expect(unpairedWs.close).toHaveBeenCalledWith(PEER_REVOKED_CLOSE_CODE, 'peer_not_paired');
    mocks.state.stillPaired = true;
    closePtyInputPacer(unpairedWs);

    // Losing control authorization closes pacer and closes socket with PEER_REVOKED_CLOSE_CODE.
    mocks.state.controlAllowed = false;
    pacer.submit({ agentId: 'a1', data: 'after-revoke', binary: false, identity: 'proc-1' });
    expect(pacer.closed).toBe(true);
    expect(ws1.close).toHaveBeenCalledWith(PEER_REVOKED_CLOSE_CODE, 'peer_not_paired');
    // Calling ptyInputPacerFor after close creates a fresh pacer.
    const nextPacer = ptyInputPacerFor(ws1);
    expect(nextPacer).not.toBe(pacer);
    closePtyInputPacer(ws1);
  });

  it('pauses, refuses past cap, resumes, logs summary, and drops queued input on closePtyInputPacer', () => {
    vi.useFakeTimers();
    const ws = makeWs();
    const pacer = ptyInputPacerFor(ws);

    // Exhaust initial 1 MiB burst.
    const chunk64k = 'a'.repeat(64 * 1024);
    for (let i = 0; i < 16; i++) {
      pacer.submit({ agentId: 'a1', data: chunk64k, binary: false, identity: 'proc-1' });
    }
    expect(mocks.pty.write).toHaveBeenCalledTimes(16);

    // Queue past highWater (1 MiB) and past cap (4 MiB).
    for (let i = 0; i < 65; i++) {
      pacer.submit({ agentId: 'a1', data: chunk64k, binary: false, identity: 'proc-1' });
    }
    expect(ws.pause).toHaveBeenCalledTimes(1);
    expect(sentFrames(ws).at(-1)).toEqual({
      type: 'error',
      payload: { message: 'pty:input paced queue is full', op: 'pty:input', code: 'pty:input_refused', agentId: 'a1' },
    });

    // Closing the pacer drops queued frames and resumes the socket without writing anything more.
    mocks.pty.write.mockClear();
    closePtyInputPacer(ws);
    expect(ws.resume).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(10_000);
    expect(mocks.pty.write).not.toHaveBeenCalled();
  });
});
