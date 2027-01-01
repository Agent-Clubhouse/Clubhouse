import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
// Keep first: registers the shared mocks before any other import loads.
import './__fixtures__/annex-server-mocks';
import { setupControllerSnapshotState, setupControllerSnapshotTransport } from './__fixtures__/annex-server-controller-snapshot-mocks.qa';
import http from 'http';
import https from 'https';
import fs from 'fs';

const { mockBroadcastToAllWindows } = vi.hoisted(() => ({ mockBroadcastToAllWindows: vi.fn() }));

// Suite-specific mocks; identical setup is in annex-server-controller-snapshot-mocks.qa.
// The server writes through `import * as fs`, which a spy on this file's default import never reaches:
// these shared mocks are what both see. They call the real functions unless a test says otherwise.
vi.mock('fs', async (original) => {
  const actual = await original<typeof import('fs')>();
  const writeFileSync = vi.fn(actual.writeFileSync);
  const unlinkSync = vi.fn(actual.unlinkSync);
  return { ...actual, writeFileSync, unlinkSync, default: { ...actual, writeFileSync, unlinkSync } };
});
vi.mock('./agent-config', () => {
  const listDurable = vi.fn().mockReturnValue([]);
  return {
    listDurable,
    reorderDurable: vi.fn(async () => []),
    updateDurableConfig: vi.fn(),
    peekDurableConfigsChecked: vi.fn(),
    // Only the Dispatcher helper store reads, as complete and empty: no helpers.
    peekDurableConfigsComplete: vi.fn(async (projectPath: string) => (projectPath.endsWith('dispatcher-helpers') ? { agents: [], complete: true } : undefined)),
    onAgentConfigChanged: vi.fn(() => () => {}),
    agentConfigGeneration: vi.fn(() => 0),
    getDurableConfig: vi.fn(),
    peekDurableConfigs: async (projectPath: string) => listDurable(projectPath),
    peekCachedDurableConfig: (_projectPath: string, id: string) => listDurable(_projectPath).find((config: { id: string }) => config.id === id) ?? null,
    readDurableRegistrationLease: async (projectPath: string, id: string, createdAt: string) => ({
      isCurrent: () => listDurable(projectPath).some((config: { id: string; createdAt: string; disposedAt?: string }) =>
        config.id === id && config.createdAt === createdAt && !config.disposedAt),
      close: async () => {},
    }),
    readAgentIconData: vi.fn().mockReturnValue(null),
    agentIconFilePath: vi.fn(),
    createDurable: vi.fn().mockResolvedValue({ id: 'durable_new', name: 'test-agent', color: 'indigo', createdAt: '2025-01-01' }),
    deleteForce: vi.fn().mockResolvedValue({ ok: true, message: 'Deleted the agent and its worktree' }),
    deleteUnregister: vi.fn().mockResolvedValue({ ok: true, message: 'Removed from agents list' }),
    deleteCommitAndPush: vi.fn().mockResolvedValue({ ok: true, message: 'Committed and pushed' }),
    deleteWithCleanupBranch: vi.fn().mockResolvedValue({ ok: true, message: 'Cleanup branch created' }),
    getWorktreeStatus: vi.fn().mockResolvedValue({ isValid: true, branch: 'main', uncommittedFiles: [], unpushedCommits: [], hasRemote: true }),
  };
});
vi.mock('../util/ipc-broadcast', () => ({
  onWindowBroadcast: vi.fn(() => vi.fn()),
  broadcastToAllWindows: (...args: unknown[]) => mockBroadcastToAllWindows(...args),
}));

import * as annexServer from './annex-server';
import * as annexSettings from './annex-settings';
import * as annexTls from './annex-tls';
import { TEST_CONTROLLER, authHeaders, createAnnexServerTestHarness } from './__fixtures__/annex-server-harness';
import * as annexPeers from './annex-peers';
import * as annexEventBus from './annex-event-bus';
import * as projectStore from './project-store';
import * as agentConfigModule from './agent-config';
import * as ptyManagerModule from './pty-manager';
import * as agentSystem from './agent-system';
import { agentRegistry } from './agent-registry';
import * as agentIdModule from '../../shared/agent-id';
import { generateQuickName } from '../../shared/name-generator';
import { IPC } from '../../shared/ipc-channels';
import * as _eventReplay from './annex-event-replay';
import * as permissionQueue from './annex-permission-queue';
import * as pluginStorage from './plugin-storage';
import { appLog } from './log-service';
import { registerChatRuntime, clearChatRuntimes } from './agent-runtime';
import { getSettings as getExperimentalSettings, savedSettingsUnreadable } from './experimental-settings';
import { freshSavedPairing } from './annex-pairing-incarnation';
import { AgentWorkClosedError } from './launch-gate';
import { ControlRevokedError } from './annex-control-revoked';
import * as shellIdentity from './controller-shell-identity';
import tlsLib from 'tls';

const { suiteCredentials, request, startAndPair } = createAnnexServerTestHarness({
  annexServer,
  annexSettings,
  annexTls,
});

describe('annex-server', () => {
  beforeEach(() => {
    setupControllerSnapshotState();
    vi.mocked(generateQuickName).mockReturnValue('swift-fox');
    setupControllerSnapshotTransport(suiteCredentials);
  });

  afterEach(() => {
    annexServer.stop();
    permissionQueue.reset(); // Test isolation; transport shutdown deliberately preserves live requests.
    annexServer._testing.setPinReusable(false);
  });

  describe('controller terminals (#2476)', () => {
    const project = { id: 'p', name: 'Project', path: '/project' };
    beforeEach(() => {
      clearChatRuntimes();
      annexServer._testing.shellOwners.clear();
      vi.mocked(projectStore.list).mockReturnValue([project] as any);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue([
        { id: 'durable-wt', name: 'Worktree', worktreePath: '/project/.clubhouse/agents/wt' },
        { id: 'durable-root', name: 'Rooted' },
      ] as any);
      vi.mocked(ptyManagerModule.spawnShell).mockResolvedValue(undefined);
      vi.mocked(ptyManagerModule.killShell).mockReturnValue(true);
      vi.mocked(ptyManagerModule.getShellCwd).mockReturnValue(undefined);
    });
    afterEach(() => {
      clearChatRuntimes();
      agentRegistry.untrack('quick-1');
      agentRegistry.untrack('quick-other');
    });

    async function connect(auth: 'mtls' | 'bearer' = 'mtls') {
      const { EventEmitter } = await import('events');
      const ws = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: vi.fn() });
      annexServer._testing.wsAuthTypes.set(ws as any, auth);
      if (auth === 'mtls') annexServer._testing.registerPeerSocket(ws as any, TEST_CONTROLLER.fingerprint, TEST_CONTROLLER.tlsCertificateFingerprint);
      annexServer._testing.wss!.emit('connection', ws);
      await vi.waitFor(() => expect(ws.send).toHaveBeenCalled());
      ws.send.mockClear();
      return ws;
    }

    const sent = (ws: { send: ReturnType<typeof vi.fn> }) => ws.send.mock.calls.map((c) => JSON.parse(c[0] as string));

    async function spawn(ws: Awaited<ReturnType<typeof connect>>, payload: object) {
      ws.emit('message', JSON.stringify({ type: 'pty:spawn-shell', payload }));
      await vi.waitFor(() => expect(ws.send).toHaveBeenCalled());
      const reply = sent(ws).at(-1);
      ws.send.mockClear();
      return reply;
    }

    it.each([
      ['the project root without an agent', undefined, '/project'],
      ['a durable agent\'s worktree', 'durable-wt', '/project/.clubhouse/agents/wt'],
      ['the project root for a durable agent without a worktree', 'durable-root', '/project'],
      ['a quick agent\'s working folder', 'quick-1', '/project/.clubhouse/agents/wt'],
    ])('opens %s', async (_label, agentId, cwd) => {
      agentRegistry.register('quick-1', { projectPath: '/project', cwd: '/project/.clubhouse/agents/wt', orchestrator: 'claude-code', runtime: 'pty' });
      await startAndPair();
      const ws = await connect();
      const reply = await spawn(ws, { sessionId: 's1', projectId: 'p', ...(agentId && { agentId }) });
      expect(reply).toEqual({ type: 'pty:spawn-shell:ack', payload: { sessionId: 's1', cwd } });
      expect(ptyManagerModule.spawnShell).toHaveBeenCalledWith('s1', cwd, { beforeSpawn: expect.any(Function) });
    });

    it('rejects unknown agents, agents of another project, and unknown projects', async () => {
      agentRegistry.register('quick-other', { projectPath: '/elsewhere', orchestrator: 'claude-code', runtime: 'pty' });
      await startAndPair();
      const ws = await connect();
      expect(await spawn(ws, { sessionId: 's1', projectId: 'p', agentId: 'nope' }))
        .toEqual({ type: 'error', payload: { message: 'agent_not_found', op: 'pty:spawn-shell', sessionId: 's1' } });
      expect(await spawn(ws, { sessionId: 's1', projectId: 'p', agentId: 'quick-other' }))
        .toMatchObject({ payload: { message: 'agent_not_found', sessionId: 's1' } });
      expect(await spawn(ws, { sessionId: 's1', projectId: 'missing' }))
        .toMatchObject({ payload: { message: 'project_not_found', sessionId: 's1' } });
      expect(await spawn(ws, { projectId: 'p' })).toMatchObject({ payload: { message: 'invalid_session_id', op: 'pty:spawn-shell' } });
      expect(ptyManagerModule.spawnShell).not.toHaveBeenCalled();
      expect(annexServer._testing.shellOwners.size).toBe(0);
    });

    it('refuses a shell id that is an agent\'s, a Dispatcher\'s or a helper\'s, before anything is claimed or started', async () => {
      // Which ids those are is controller-shell-identity's (its own suite, on real agent stores); this is the wiring.
      vi.mocked(shellIdentity.shellIdNamesKnownAgent).mockImplementation((id: string) => id === 'live_agent');
      vi.mocked(shellIdentity.shellIdMayNameAgent).mockImplementation(async (id: string) => id === 'live_agent' || id === 'sleeping_other_project');
      annexServer._testing.trackedQuickAgents.set('quick_tracked', { id: 'quick_tracked', projectId: 'p', status: 'running', spawnedAt: 0 } as never);
      try {
        await startAndPair();
        const ws = await connect();
        for (const sessionId of ['live_agent', 'sleeping_other_project', 'quick_tracked']) {
          expect(await spawn(ws, { sessionId, projectId: 'p' })).toEqual({ type: 'error', payload: { message: 'session_in_use', op: 'pty:spawn-shell', sessionId } });
        }
        expect(ptyManagerModule.spawnShell).not.toHaveBeenCalled();
        expect(annexServer._testing.shellOwners.size).toBe(0);
        expect(await spawn(ws, { sessionId: 's1', projectId: 'p' })).toMatchObject({ type: 'pty:spawn-shell:ack' });
      } finally { annexServer._testing.trackedQuickAgents.delete('quick_tracked'); }
    });

    it('checks the inventory again before the claim: an id that became an agent\'s meanwhile is refused unclaimed', async () => {
      vi.mocked(shellIdentity.shellIdMayNameAgent).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      await startAndPair();
      const ws = await connect();
      expect(await spawn(ws, { sessionId: 's1', projectId: 'p' })).toEqual({ type: 'error', payload: { message: 'session_in_use', op: 'pty:spawn-shell', sessionId: 's1' } });
      expect(shellIdentity.shellIdMayNameAgent).toHaveBeenCalledTimes(2);
      expect(ptyManagerModule.spawnShell).not.toHaveBeenCalled();
      expect(annexServer._testing.shellOwners.has('s1')).toBe(false);
    });

    it.each([
      ['an agent now known under the id', () => vi.mocked(shellIdentity.shellIdNamesKnownAgent).mockReturnValue(true)],
      ['a project added or removed since the full check', () => vi.mocked(projectStore.projectRegistryMutationState).mockReturnValue({ generation: 1, pending: false })],
      ['a project list write under way', () => vi.mocked(projectStore.projectRegistryMutationState).mockReturnValue({ generation: 0, pending: true })],
    ])('stops inside the spawn, before anything starts, on %s; the claim is released', async (_label, change) => {
      vi.mocked(projectStore.projectRegistryMutationState).mockReturnValue({ generation: 0, pending: false });
      const started = vi.fn();
      vi.mocked(ptyManagerModule.spawnShell).mockImplementation((async (_id: string, _cwd: string, opts?: { beforeSpawn?: () => void }) => {
        change();
        opts?.beforeSpawn?.();
        started();
      }) as never);
      try {
        await startAndPair();
        const ws = await connect();
        expect(await spawn(ws, { sessionId: 's1', projectId: 'p' })).toEqual({ type: 'error', payload: { message: 'session_in_use', op: 'pty:spawn-shell', sessionId: 's1' } });
        expect(started).not.toHaveBeenCalled();
        expect(annexServer._testing.shellOwners.has('s1')).toBe(false);
      } finally {
        vi.mocked(projectStore.projectRegistryMutationState).mockReturnValue({ generation: 0, pending: false });
      }
    });

    it('a controller\'s shell is known as one while it is owned, for local terminal input to refuse', async () => {
      const { isControllerShell } = await import('./pty-shell-sessions');
      await startAndPair();
      const ws = await connect();
      expect(isControllerShell('s1')).toBe(false);
      expect(await spawn(ws, { sessionId: 's1', projectId: 'p' })).toMatchObject({ type: 'pty:spawn-shell:ack' });
      expect(isControllerShell('s1')).toBe(true);
      expect(isControllerShell('s2')).toBe(false);
      annexServer._testing.shellOwners.delete('s1');
      expect(isControllerShell('s1')).toBe(false);
    });

    it('refuses when a terminal started under the id while the shell was starting, and leaves that terminal alone and unclaimed', async () => {
      const { isControllerShell } = await import('./pty-shell-sessions');
      vi.mocked(projectStore.projectRegistryMutationState).mockReturnValue({ generation: 0, pending: false });
      let localRunning = false;
      vi.mocked(ptyManagerModule.isRunning).mockImplementation((id) => id === 's1' && localRunning);
      const started = vi.fn();
      vi.mocked(ptyManagerModule.spawnShell).mockImplementation((async (_id: string, _cwd: string, opts?: { beforeSpawn?: () => void }) => {
        // A local terminal opens under the same id while the shell environment loads.
        localRunning = true;
        opts?.beforeSpawn?.();
        started();
      }) as never);
      try {
        await startAndPair();
        const ws = await connect();
        expect(await spawn(ws, { sessionId: 's1', projectId: 'p' })).toEqual({ type: 'error', payload: { message: 'session_in_use', op: 'pty:spawn-shell', sessionId: 's1' } });
        expect(started).not.toHaveBeenCalled();
        expect(ptyManagerModule.killShell).not.toHaveBeenCalled();
        expect(annexServer._testing.shellOwners.has('s1')).toBe(false);
        expect(isControllerShell('s1')).toBe(false);
      } finally { vi.mocked(ptyManagerModule.isRunning).mockReturnValue(false); }
    });

    it('a controller re-spawning its own shell passes no onReplace: it keeps its claim', async () => {
      vi.mocked(projectStore.projectRegistryMutationState).mockReturnValue({ generation: 0, pending: false });
      let running = false;
      vi.mocked(ptyManagerModule.isRunning).mockImplementation((id) => id === 's1' && running);
      vi.mocked(ptyManagerModule.spawnShell).mockImplementation((async (_id: string, _cwd: string, opts?: { beforeSpawn?: () => void; onReplace?: () => void }) => {
        opts?.beforeSpawn?.();
        if (running) opts?.onReplace?.();
        running = true;
      }) as never);
      try {
        await startAndPair();
        const ws = await connect();
        expect(await spawn(ws, { sessionId: 's1', projectId: 'p' })).toMatchObject({ type: 'pty:spawn-shell:ack' });
        expect(await spawn(ws, { sessionId: 's1', projectId: 'p' })).toMatchObject({ type: 'pty:spawn-shell:ack' });
        expect(vi.mocked(ptyManagerModule.spawnShell).mock.calls.map((c) => Object.keys(c[2] ?? {}))).toEqual([['beforeSpawn'], ['beforeSpawn']]);
        expect(annexServer._testing.shellOwners.get('s1')).toBe(ws);
      } finally { vi.mocked(ptyManagerModule.isRunning).mockReturnValue(false); }
    });

    it('an ordinary shell id is unaffected: the spawn\'s own check passes and the shell is owned', async () => {
      vi.mocked(projectStore.projectRegistryMutationState).mockReturnValue({ generation: 0, pending: false });
      vi.mocked(ptyManagerModule.spawnShell).mockImplementation((async (_id: string, _cwd: string, opts?: { beforeSpawn?: () => void }) => { opts?.beforeSpawn?.(); }) as never);
      await startAndPair();
      const ws = await connect();
      expect(await spawn(ws, { sessionId: 's1', projectId: 'p' })).toEqual({ type: 'pty:spawn-shell:ack', payload: { sessionId: 's1', cwd: '/project' } });
      expect(annexServer._testing.shellOwners.get('s1')).toBe(ws);
    });

    it('opens a shell in an unowned confined worktree by opaque worktreeId and rejects invalid, conflicting, or revoked requests (#4669)', async () => {
      const fsp = await import('node:fs/promises');
      const os = await import('node:os');
      const nodePath = await import('node:path');
      const { execFileSync } = await import('node:child_process');
      const { listConfinedWorktrees, redactHomePath } = await import('./annex-git-target');
      const root = await fsp.realpath(await fsp.mkdtemp(nodePath.join(os.tmpdir(), 'annex-shell-wt-')));
      const repo = nodePath.join(root, 'repo');
      const unowned = nodePath.join(root, 'unowned');
      try {
        execFileSync('git', ['init', repo], { stdio: 'ignore' });
        execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
        execFileSync('git', ['worktree', 'add', '-q', '-b', 'unowned-shell', unowned], { cwd: repo, stdio: 'ignore' });
        vi.mocked(projectStore.list).mockReturnValue([{ id: 'p', name: 'Project', path: repo }] as any);
        const listed = await listConfinedWorktrees(repo);
        expect(listed.ok).toBe(true);
        if (!listed.ok) return;
        const wt = listed.entries.find((e) => e.label === 'unowned')!;

        await startAndPair();
        const ws = await connect();

        // Rejects invalid format, unknown id, and conflict with agentId without spawning.
        expect(await spawn(ws, { sessionId: 's1', projectId: 'p', worktreeId: unowned }))
          .toEqual({ type: 'error', payload: { message: 'invalid_worktree_id', op: 'pty:spawn-shell', sessionId: 's1' } });
        expect(await spawn(ws, { sessionId: 's1', projectId: 'p', agentId: 'durable-wt', worktreeId: wt.worktreeId }))
          .toEqual({ type: 'error', payload: { message: 'git_target_conflict', op: 'pty:spawn-shell', sessionId: 's1' } });
        expect(await spawn(ws, { sessionId: 's1', projectId: 'p', worktreeId: `wt_${'0'.repeat(24)}` }))
          .toEqual({ type: 'error', payload: { message: 'worktree_not_found', op: 'pty:spawn-shell', sessionId: 's1' } });
        expect(ptyManagerModule.spawnShell).not.toHaveBeenCalled();

        // Spawns in the confined unowned worktree and acks with home-redacted cwd + worktreeId.
        const reply = await spawn(ws, { sessionId: 's1', projectId: 'p', worktreeId: wt.worktreeId });
        expect(reply).toEqual({ type: 'pty:spawn-shell:ack', payload: { sessionId: 's1', cwd: redactHomePath(unowned), worktreeId: wt.worktreeId } });
        expect(ptyManagerModule.spawnShell).toHaveBeenCalledWith('s1', unowned, { beforeSpawn: expect.any(Function) });

        // Pairing change captured before first await revokes the spawn before ptyManager.spawnShell.
        vi.mocked(ptyManagerModule.spawnShell).mockClear();
        vi.mocked(projectStore.list).mockImplementationOnce(() => {
          vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairingId: 'repaired-during-shell' } as any);
          return [{ id: 'p', name: 'Project', path: repo }] as any;
        });
        expect(await spawn(ws, { sessionId: 's2', projectId: 'p', worktreeId: wt.worktreeId }))
          .toEqual({ type: 'error', payload: { message: 'authorization_revoked', op: 'pty:spawn-shell', sessionId: 's2' } });
        expect(ptyManagerModule.spawnShell).not.toHaveBeenCalled();
      } finally {
        vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as any);
        vi.mocked(projectStore.list).mockReturnValue([{ id: 'p', name: 'Project', path: '/project' }] as any);
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it('reports a failed spawn with its session and forgets it', async () => {
      vi.mocked(ptyManagerModule.spawnShell).mockRejectedValue(new Error('cwd_invalid'));
      await startAndPair();
      const ws = await connect();
      expect(await spawn(ws, { sessionId: 's1', projectId: 'p' }))
        .toEqual({ type: 'error', payload: { message: 'cwd_invalid', op: 'pty:spawn-shell', sessionId: 's1' } });
      expect(annexServer._testing.shellOwners.size).toBe(0);
    });

    it('never spawns over an agent or another controller\'s shell', async () => {
      await startAndPair();
      const a = await connect();
      const b = await connect();
      await spawn(a, { sessionId: 's1', projectId: 'p' });
      vi.mocked(ptyManagerModule.isRunning).mockImplementation((id) => id === 's1' || id === 'agent-pty');
      expect(await spawn(b, { sessionId: 's1', projectId: 'p' })).toMatchObject({ payload: { message: 'session_in_use', sessionId: 's1' } });
      expect(await spawn(b, { sessionId: 'agent-pty', projectId: 'p' })).toMatchObject({ payload: { message: 'session_in_use' } });
      // Its own shell, a controller may replace.
      expect(await spawn(a, { sessionId: 's1', projectId: 'p' })).toMatchObject({ type: 'pty:spawn-shell:ack' });
      expect(ptyManagerModule.spawnShell).toHaveBeenCalledTimes(2);
    });

    it('answers a failed project lookup with internal_error', async () => {
      await startAndPair();
      const ws = await connect();
      vi.mocked(projectStore.list).mockRejectedValue(new Error('disk gone'));
      expect(await spawn(ws, { sessionId: 's1', projectId: 'p' }))
        .toEqual({ type: 'error', payload: { message: 'internal_error', op: 'pty:spawn-shell', sessionId: 's1' } });
      expect(appLog).toHaveBeenCalledWith('core:annex', 'error', 'pty:spawn-shell failed', expect.anything());
    });

    describe('shared handler hardening, direct path (#3613 P5 QA)', () => {
      describe('shell ownership while a spawn is starting, direct (P5 QA)', () => {
      /**
       * spawnShell as the real leaf runs it (pty-manager.test.ts pins that order against the real one):
       * its cwd check (the first call's held open), then the fence, then it replaces whatever runs under
       * the id and starts the new shell.
       */
      function shellLeaf() {
        const acted: string[] = [];
        let release!: () => void;
        let holdNext = true;
        let held: Promise<void> | undefined;
        vi.mocked(ptyManagerModule.spawnShell).mockImplementation(((id: string, _cwd: string, opts?: { beforeSpawn?: () => void }) => {
          const run = (async () => {
            if (holdNext) { holdNext = false; await new Promise<void>((resolve) => { release = resolve; }); }
            opts?.beforeSpawn?.();
            acted.push(`replace-and-spawn:${id}`);
          })();
          held ??= run;
          return run;
        }) as never);
        return {
          acted,
          release: () => release(),
          /**
           * Resolves once the held (first) spawn's own promise has settled. Its handler awaited that
           * promise at the call, before this registers, so the handler's synchronous continuation (its
           * catch or its after-spawn tail) has already run by the time this resolves.
           */
          heldSpawnSettled: () => held!.then(() => undefined, () => undefined),
        };
      }

        it('A disconnects mid-spawn and B starts the same id: A\'s spawn never replaces B\'s shell', async () => {
          await startAndPair();
          const a = await connect();
          const b = await connect();
          const leaf = shellLeaf();
          a.emit('message', JSON.stringify({ type: 'pty:spawn-shell', payload: { sessionId: 'X', projectId: 'p' } }));
          await vi.waitFor(() => expect(ptyManagerModule.spawnShell).toHaveBeenCalledTimes(1));
          a.readyState = 3;
          a.emit('close');
          b.emit('message', JSON.stringify({ type: 'pty:spawn-shell', payload: { sessionId: 'X', projectId: 'p' } }));
          await vi.waitFor(() => expect(sent(b).some((f) => f.type === 'pty:spawn-shell:ack')).toBe(true));
          leaf.release();
          await leaf.heldSpawnSettled();
          expect(leaf.acted).toEqual(['replace-and-spawn:X']);
          expect(annexServer._testing.shellOwners.get('X')).toBe(b);
          const onData = vi.mocked(annexEventBus.onPtyData).mock.calls.at(-1)![0];
          b.send.mockClear();
          onData('X', 'only for b', 1);
          expect(sent(b)).toEqual([{ type: 'pty:data', payload: { agentId: 'X', data: 'only for b', outputSeq: 1 } }]);
        });

        it('a stale spawn never acts on the same controller\'s newer claim of that id', async () => {
          await startAndPair();
          const a = await connect();
          const leaf = shellLeaf();
          a.emit('message', JSON.stringify({ type: 'pty:spawn-shell', payload: { sessionId: 'X', projectId: 'p' } }));
          await vi.waitFor(() => expect(ptyManagerModule.spawnShell).toHaveBeenCalledTimes(1));
          a.emit('message', JSON.stringify({ type: 'pty:close', payload: { sessionId: 'X' } }));
          a.emit('message', JSON.stringify({ type: 'pty:spawn-shell', payload: { sessionId: 'X', projectId: 'p' } }));
          await vi.waitFor(() => expect(sent(a).some((f) => f.type === 'pty:spawn-shell:ack')).toBe(true));
          leaf.release();
          await leaf.heldSpawnSettled();
          expect(leaf.acted).toEqual(['replace-and-spawn:X']);
          expect(annexServer._testing.shellOwners.get('X')).toBe(a);
        });
      });

      describe('revocation inside the services\' own awaits, direct (P5 QA b)', () => {
        function modelServices() {
          const acted: string[] = [];
          let releaseKill!: () => void;
          let releaseSpawn!: () => void;
          const killAwait = new Promise<void>((resolve) => { releaseKill = resolve; });
          const spawnAwait = new Promise<void>((resolve) => { releaseSpawn = resolve; });
          vi.mocked(agentSystem.killAgent).mockImplementation((async (agentId: string, _p: string, _o: unknown, _t: unknown, opts?: { beforeStop?: () => void }) => {
            await killAwait;
            opts?.beforeStop?.();
            acted.push(`gracefulKill:${agentId}`);
          }) as never);
          vi.mocked(agentSystem.spawnAgent).mockImplementation((async (params: { agentId: string; beforeCreate?: () => void }) => {
            await spawnAwait;
            params.beforeCreate?.();
            acted.push(`created:${params.agentId}`);
          }) as never);
          return { acted, releaseKill, releaseSpawn };
        }

        it('a controller removed while the stop awaits its orchestrator: nothing is stopped', async () => {
          await startAndPair();
          const ws = await connect();
          const services = modelServices();
          vi.mocked(ptyManagerModule.getShellCwd).mockImplementation((id) => (id === 'k1' ? '/project' : undefined));
          ws.emit('message', JSON.stringify({ type: 'agent:kill', payload: { agentId: 'k1' } }));
          await vi.waitFor(() => expect(agentSystem.killAgent).toHaveBeenCalled());
          vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
          services.releaseKill();
          await vi.waitFor(() => expect(sent(ws).at(-1)).toMatchObject({ type: 'error', payload: { message: 'authorization_revoked' } }));
          expect(services.acted).toEqual([]);
        });

        it('a controller removed while the spawn checks its provider: nothing is created', async () => {
          await startAndPair();
          const ws = await connect();
          const services = modelServices();
          vi.mocked(agentIdModule.generateQuickAgentId).mockReturnValue('quick-fenced-direct');
          ws.emit('message', JSON.stringify({ type: 'agent:spawn', payload: { projectId: 'p', prompt: 'hi' } }));
          await vi.waitFor(() => expect(agentSystem.spawnAgent).toHaveBeenCalled());
          vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
          services.releaseSpawn();
          await vi.waitFor(() => expect(sent(ws).at(-1)).toMatchObject({ type: 'error', payload: { message: 'spawn_failed' } }));
          expect(services.acted).toEqual([]);
          agentRegistry.untrack('quick-fenced-direct');
        });

        /**
         * Models the reorder and the canvas storage write with their own awaits (the read, the
         * write barrier and its preparation), running the caller's commit check where they do:
         * after those awaits, right before anything is accepted.
         */
        function heldCommits() {
          const committed: string[] = [];
          let releaseReorder!: () => void;
          let releaseStorage!: () => void;
          const reorderHeld = new Promise<void>((resolve) => { releaseReorder = resolve; });
          const storageHeld = new Promise<void>((resolve) => { releaseStorage = resolve; });
          vi.mocked(agentConfigModule.reorderDurable).mockImplementation((async (_path: string, ids: string[], beforeCommit?: () => void) => {
            await reorderHeld;
            beforeCommit?.();
            committed.push(`reorder:${ids.join(',')}`);
            return [];
          }) as never);
          vi.mocked(pluginStorage.writeKey).mockImplementation((async (req: { key: string }, options?: { beforeCommit?: () => void }) => {
            await storageHeld;
            options?.beforeCommit?.();
            committed.push(`write:${req.key}`);
          }) as never);
          return { committed, releaseReorder, releaseStorage };
        }
        afterEach(() => {
          vi.mocked(pluginStorage.writeKey).mockReset().mockResolvedValue(undefined);
          vi.mocked(agentConfigModule.reorderDurable).mockReset().mockResolvedValue([] as never);
        });
        const rendererSyncs = () => mockBroadcastToAllWindows.mock.calls.filter(([channel]) => channel === IPC.WINDOW.REQUEST_CANVAS_MUTATION);
        const removeCanvas = { type: 'canvas:mutation', payload: { projectId: 'p', canvasId: 'c1', mutation: { type: 'removeCanvas', canvasId: 'c1' } } };

        it('a controller removed while the reorder reads its agents: nothing is reordered', async () => {
          await startAndPair();
          const ws = await connect();
          const held = heldCommits();
          ws.emit('message', JSON.stringify({ type: 'agent:reorder', payload: { projectId: 'p', orderedIds: ['b', 'a'] } }));
          await vi.waitFor(() => expect(agentConfigModule.reorderDurable).toHaveBeenCalled());
          vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
          held.releaseReorder();
          await vi.waitFor(() => expect(sent(ws).at(-1)).toMatchObject({ type: 'error', payload: { message: 'authorization_revoked' } }));
          expect(held.committed).toEqual([]);
        });

        it('a reorder answers authorization_revoked only for the fence\'s typed refusal, never for an error that spells it', async () => {
          await startAndPair();
          const ws = await connect();
          const reorder = JSON.stringify({ type: 'agent:reorder', payload: { projectId: 'p', orderedIds: ['b', 'a'] } });
          vi.mocked(agentConfigModule.reorderDurable).mockRejectedValueOnce(new ControlRevokedError());
          ws.emit('message', reorder);
          await vi.waitFor(() => expect(sent(ws).at(-1)).toMatchObject({ type: 'error', payload: { message: 'authorization_revoked' } }));
          vi.mocked(agentConfigModule.reorderDurable).mockRejectedValueOnce(new Error('authorization_revoked'));
          ws.emit('message', reorder);
          await vi.waitFor(() => expect(sent(ws).at(-1)).toMatchObject({ type: 'error', payload: { message: 'reorder_failed' } }));
        });

        it('a controller removed while the canvas write waits for storage: nothing is written and the renderer is not synced', async () => {
          await startAndPair();
          const ws = await connect();
          const held = heldCommits();
          mockBroadcastToAllWindows.mockClear();
          ws.emit('message', JSON.stringify(removeCanvas));
          await vi.waitFor(() => expect(pluginStorage.writeKey).toHaveBeenCalled());
          expect(rendererSyncs()).toEqual([]);
          vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
          held.releaseStorage();
          await vi.waitFor(() => expect(sent(ws).at(-1)).toMatchObject({ type: 'canvas:mutation:error', payload: { message: 'authorization_revoked' } }));
          expect(held.committed).toEqual([]);
          expect(rendererSyncs()).toEqual([]);
        });

        it('a canvas mutation whose canvas list was written completes its active canvas too, and then syncs the renderer', async () => {
          await startAndPair();
          const ws = await connect();
          const committed: string[] = [];
          let releaseSecond!: () => void;
          const secondHeld = new Promise<void>((resolve) => { releaseSecond = resolve; });
          vi.mocked(pluginStorage.writeKey).mockImplementation((async (req: { key: string }, options?: { beforeCommit?: () => void }) => {
            if (req.key === 'canvas-active-id') await secondHeld;
            options?.beforeCommit?.();
            committed.push(req.key);
          }) as never);
          mockBroadcastToAllWindows.mockClear();
          ws.emit('message', JSON.stringify(removeCanvas));
          await vi.waitFor(() => expect(committed).toEqual(['canvas-instances']));
          vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
          releaseSecond();
          await vi.waitFor(() => expect(committed).toEqual(['canvas-instances', 'canvas-active-id']));
          await vi.waitFor(() => expect(rendererSyncs()).toHaveLength(1));
        });

        it('a direct controller that only disconnected: the reorder and the canvas write still complete, as before', async () => {
          await startAndPair();
          const ws = await connect();
          const held = heldCommits();
          mockBroadcastToAllWindows.mockClear();
          ws.emit('message', JSON.stringify({ type: 'agent:reorder', payload: { projectId: 'p', orderedIds: ['b', 'a'] } }));
          ws.emit('message', JSON.stringify(removeCanvas));
          await vi.waitFor(() => expect(pluginStorage.writeKey).toHaveBeenCalled());
          ws.readyState = 3;
          held.releaseReorder();
          held.releaseStorage();
          await vi.waitFor(() => expect(held.committed).toEqual(expect.arrayContaining(['reorder:b,a', 'write:canvas-instances', 'write:canvas-active-id'])));
          await vi.waitFor(() => expect(rendererSyncs()).toHaveLength(1));
        });

        it('the same certificate paired again while the stop and the spawn await: neither acts', async () => {
          await startAndPair();
          let row = freshSavedPairing({ ...TEST_CONTROLLER });
          vi.mocked(annexPeers.getPeer).mockImplementation((fp: string) => (fp === TEST_CONTROLLER.fingerprint ? row : undefined) as never);
          const ws = await connect();
          const services = modelServices();
          vi.mocked(ptyManagerModule.getShellCwd).mockImplementation((id) => (id === 'k1' ? '/project' : undefined));
          vi.mocked(agentIdModule.generateQuickAgentId).mockReturnValue('quick-fenced-repair');
          ws.emit('message', JSON.stringify({ type: 'agent:kill', payload: { agentId: 'k1' } }));
          ws.emit('message', JSON.stringify({ type: 'agent:spawn', payload: { projectId: 'p', prompt: 'hi' } }));
          await vi.waitFor(() => expect(agentSystem.killAgent).toHaveBeenCalled());
          await vi.waitFor(() => expect(agentSystem.spawnAgent).toHaveBeenCalled());
          row = freshSavedPairing({ ...TEST_CONTROLLER }); // same fingerprint, same certificate, a new saved pairing
          services.releaseKill();
          services.releaseSpawn();
          await vi.waitFor(() => expect(sent(ws).filter((f) => f.type === 'error').length).toBeGreaterThanOrEqual(2));
          expect(services.acted).toEqual([]);
          agentRegistry.untrack('quick-fenced-repair');
        });

        it('a direct controller that only disconnected: the stop and the spawn still complete, as before', async () => {
          await startAndPair();
          const ws = await connect();
          const services = modelServices();
          vi.mocked(ptyManagerModule.getShellCwd).mockImplementation((id) => (id === 'k1' ? '/project' : undefined));
          vi.mocked(agentIdModule.generateQuickAgentId).mockReturnValue('quick-after-disconnect');
          ws.emit('message', JSON.stringify({ type: 'agent:kill', payload: { agentId: 'k1' } }));
          ws.emit('message', JSON.stringify({ type: 'agent:spawn', payload: { projectId: 'p', prompt: 'hi' } }));
          await vi.waitFor(() => expect(agentSystem.killAgent).toHaveBeenCalled());
          await vi.waitFor(() => expect(agentSystem.spawnAgent).toHaveBeenCalled());
          ws.readyState = 3;
          services.releaseKill();
          services.releaseSpawn();
          await vi.waitFor(() => expect(services.acted.sort()).toEqual(['created:quick-after-disconnect', 'gracefulKill:k1']));
          agentRegistry.untrack('quick-after-disconnect');
        });
      });

      it('clipboard:image cannot paste into another controller\'s shell', async () => {
        await startAndPair();
        const a = await connect();
        const b = await connect();
        await spawn(a, { sessionId: 's1', projectId: 'p' });
        vi.mocked(ptyManagerModule.write).mockClear();
        const writeFile = vi.mocked(fs.writeFileSync).mockImplementation(() => undefined);
        try {
          b.emit('message', JSON.stringify({ type: 'clipboard:image', payload: { agentId: 's1', base64: 'iVBORw0KGgo=', mimeType: 'image/png' } }));
          expect(ptyManagerModule.write).not.toHaveBeenCalled();
          expect(writeFile).not.toHaveBeenCalled();
          expect(sent(b).at(-1)).toMatchObject({ type: 'error', payload: { message: 'session_not_found', op: 'clipboard:image' } });
        } finally { writeFile.mockRestore(); }
      });

      it('agent:kill cannot stop another controller\'s shell, and its own still stops', async () => {
        await startAndPair();
        const a = await connect();
        const b = await connect();
        await spawn(a, { sessionId: 's1', projectId: 'p' });
        vi.mocked(ptyManagerModule.getShellCwd).mockImplementation((id) => (id === 's1' ? '/project' : undefined));
        vi.mocked(agentSystem.killAgent).mockClear();
        b.emit('message', JSON.stringify({ type: 'agent:kill', payload: { agentId: 's1' } }));
        await vi.waitFor(() => expect(b.send).toHaveBeenCalled());
        b.emit('message', JSON.stringify({ type: 'agent:kill', payload: { agentId: 'no-such-agent' } }));
        await vi.waitFor(() => expect(b.send).toHaveBeenCalledTimes(2));
        // Exactly what an unknown id gets, so the answer says nothing about the shell (#3843).
        expect(b.send.mock.calls[0][0]).toBe(JSON.stringify({ type: 'error', payload: { message: 'agent_not_found' } }));
        expect(b.send.mock.calls[1][0]).toBe(b.send.mock.calls[0][0]);
        expect(agentSystem.killAgent).not.toHaveBeenCalled();
        a.emit('message', JSON.stringify({ type: 'agent:kill', payload: { agentId: 's1' } }));
        await vi.waitFor(() => expect(agentSystem.killAgent).toHaveBeenCalledTimes(1));
      });

      it('concurrent shell spawns for distinct ids stay within the cap', async () => {
        await startAndPair();
        const ws = await connect();
        vi.mocked(ptyManagerModule.spawnShell).mockClear();
        for (let i = 0; i < 10; i++) ws.emit('message', JSON.stringify({ type: 'pty:spawn-shell', payload: { sessionId: `burst-${i}`, projectId: 'p' } }));
        await vi.waitFor(() => expect(sent(ws)).toHaveLength(10));
        expect(ptyManagerModule.spawnShell).toHaveBeenCalledTimes(8);
        expect(sent(ws).filter((f) => f.payload?.message === 'too_many_shells')).toHaveLength(2);
      });

      it('lifecycle bursts are bounded per connection: the rest are answered busy', async () => {
        await startAndPair();
        const ws = await connect();
        let finish!: () => void;
        const pending = new Promise<void>((resolve) => { finish = resolve; });
        let serial = 0;
        vi.mocked(agentIdModule.generateQuickAgentId).mockImplementation(() => `direct-burst-${++serial}`);
        vi.mocked(agentSystem.spawnAgent).mockClear();
        vi.mocked(agentSystem.spawnAgent).mockImplementation(() => pending as never);
        try {
          for (let i = 0; i < 20; i++) ws.emit('message', JSON.stringify({ type: 'agent:spawn', payload: { projectId: 'p', prompt: 'hi' } }));
          await vi.waitFor(() => expect(agentSystem.spawnAgent).toHaveBeenCalledTimes(16));
          expect(sent(ws).filter((f) => f.payload?.message === 'busy')).toHaveLength(4);
        } finally {
          finish();
          for (let i = 1; i <= serial; i++) agentRegistry.untrack(`direct-burst-${i}`);
        }
      });

      it('a controller removed while its spawn looks up the project starts nothing', async () => {
        await startAndPair();
        const ws = await connect();
        let finishList!: (projects: unknown) => void;
        vi.mocked(projectStore.list).mockImplementationOnce(() => new Promise((resolve) => { finishList = resolve; }) as never);
        vi.mocked(agentSystem.spawnAgent).mockClear();
        ws.emit('message', JSON.stringify({ type: 'agent:spawn', payload: { projectId: 'p', prompt: 'hi' } }));
        vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
        finishList([project]);
        await vi.waitFor(() => expect(sent(ws).at(-1)).toMatchObject({ type: 'error', payload: { message: 'authorization_revoked' } }));
        expect(agentSystem.spawnAgent).not.toHaveBeenCalled();
      });

      it('a direct controller that only disconnected still gets its spawn, as before', async () => {
        await startAndPair();
        const ws = await connect();
        let finishList!: (projects: unknown) => void;
        vi.mocked(projectStore.list).mockImplementationOnce(() => new Promise((resolve) => { finishList = resolve; }) as never);
        vi.mocked(agentIdModule.generateQuickAgentId).mockReturnValue('quick-disconnected');
        vi.mocked(agentSystem.spawnAgent).mockClear();
        ws.emit('message', JSON.stringify({ type: 'agent:spawn', payload: { projectId: 'p', prompt: 'hi' } }));
        ws.readyState = 3;
        finishList([project]);
        await vi.waitFor(() => expect(agentSystem.spawnAgent).toHaveBeenCalledTimes(1));
        agentRegistry.untrack('quick-disconnected');
      });
    });

    it('caps shells per connection', async () => {
      await startAndPair();
      const ws = await connect();
      for (let i = 0; i < 8; i++) expect(await spawn(ws, { sessionId: `s${i}`, projectId: 'p' })).toMatchObject({ type: 'pty:spawn-shell:ack' });
      expect(await spawn(ws, { sessionId: 's8', projectId: 'p' })).toMatchObject({ payload: { message: 'too_many_shells' } });
    });

    it('sends shell output and exit only to the controller that spawned it, outside replay', async () => {
      await startAndPair();
      const a = await connect();
      const b = await connect();
      await spawn(a, { sessionId: 's1', projectId: 'p' });
      const onData = vi.mocked(annexEventBus.onPtyData).mock.calls.at(-1)![0];
      const onExit = vi.mocked(annexEventBus.onPtyExit).mock.calls.at(-1)![0];
      const before = _eventReplay.getLastSeq();

      onData('s1', 'secret', 6);
      onExit('s1', 0);

      expect(sent(a)).toEqual([
        { type: 'pty:data', payload: { agentId: 's1', data: 'secret', outputSeq: 6 } },
        { type: 'pty:exit', payload: { agentId: 's1', exitCode: 0 } },
      ]);
      expect(b.send).not.toHaveBeenCalled();
      expect(_eventReplay.getLastSeq()).toBe(before);
      expect(annexServer._testing.shellOwners.has('s1')).toBe(false);

      // Agent output is still broadcast, through replay.
      onData('agent-1', 'hello', 5);
      expect(_eventReplay.getEventsSince(before)?.map((e) => e.payload)).toEqual([{ agentId: 'agent-1', data: 'hello', outputSeq: 5 }]);
    });

    it('says a durable agent is asleep when it exits, and replay keeps that', async () => {
      await startAndPair();
      const onExit = vi.mocked(annexEventBus.onPtyExit).mock.calls.at(-1)![0];
      const before = _eventReplay.pushEvent('test:marker', null);
      // Its chat's end is dropped when it exits (clearForAgent), so the status is what a reconnecting phone replays.
      _eventReplay.pushEvent('chat:event', { agentId: 'durable-1', event: { type: 'session_ended' } });

      onExit('durable-1', 0);

      expect(_eventReplay.getEventsSince(before)?.map(({ type, payload }) => ({ type, payload }))).toEqual([
        { type: 'pty:exit', payload: { agentId: 'durable-1', exitCode: 0 } },
        { type: 'agent:status', payload: { id: 'durable-1', agentId: 'durable-1', kind: 'durable', status: 'sleeping', detailedStatus: null, lastActivityAt: expect.any(Number) } },
      ]);
    });

    it('keeps another controller\'s shell input and size private', async () => {
      await startAndPair();
      const a = await connect();
      const b = await connect();
      await spawn(a, { sessionId: 's1', projectId: 'p' });
      b.emit('message', JSON.stringify({ type: 'pty:input', payload: { agentId: 's1', data: 'rm -rf ~\r' } }));
      b.emit('message', JSON.stringify({ type: 'pty:resize', payload: { agentId: 's1', cols: 10, rows: 5 } }));
      expect(sent(b)).toEqual([
        { type: 'error', payload: { message: 'session_not_found', op: 'pty:input', agentId: 's1' } },
        { type: 'error', payload: { message: 'session_not_found', op: 'pty:resize', agentId: 's1' } },
      ]);
      a.emit('message', JSON.stringify({ type: 'pty:input', payload: { agentId: 's1', data: 'ls\r' } }));
      a.emit('message', JSON.stringify({ type: 'pty:resize', payload: { agentId: 's1', cols: 80, rows: 24 } }));
      expect(ptyManagerModule.write).toHaveBeenCalledTimes(1);
      expect(ptyManagerModule.write).toHaveBeenCalledWith('s1', 'ls\r');
      expect(ptyManagerModule.resize).toHaveBeenCalledWith('s1', 80, 24);
    });

    describe('remote terminal size limits (#4409)', () => {
      async function ownShell() {
        await startAndPair();
        const ws = await connect();
        await spawn(ws, { sessionId: 's1', projectId: 'p' });
        vi.mocked(ptyManagerModule.resize).mockClear();
        return ws;
      }
      const resize = (ws: Awaited<ReturnType<typeof connect>>, cols: unknown, rows: unknown) =>
        ws.emit('message', JSON.stringify({ type: 'pty:resize', payload: { agentId: 's1', cols, rows } }));

      it.each([
        ['the smallest size', 1, 1],
        ['the column limit', 1000, 1],
        ['the row limit', 1, 500],
        ['the column limit at the cell limit', 1000, 250],
        ['the row limit at the cell limit', 500, 500],
      ])('accepts %s (%i × %i)', async (_label, cols, rows) => {
        const ws = await ownShell();
        resize(ws, cols, rows);
        expect(ptyManagerModule.resize).toHaveBeenCalledWith('s1', cols, rows);
        expect(sent(ws)).toEqual([]);
      });

      it.each([
        ['zero columns', 0, 24],
        ['zero rows', 80, 0],
        ['negative columns', -1, 24],
        ['one column past the limit', 1001, 1],
        ['one row past the limit', 1, 501],
        ['one row past the cell limit', 1000, 251],
        ['one column past the cell limit', 501, 500],
        ['fractional columns', 80.5, 24],
        ['fractional rows', 80, 24.5],
      ])('refuses %s with invalid_size and keeps the current size', async (_label, cols, rows) => {
        const ws = await ownShell();
        resize(ws, 120, 40);
        resize(ws, cols, rows);
        expect(sent(ws)).toEqual([{ type: 'error', payload: { message: 'invalid_size', op: 'pty:resize', agentId: 's1' } }]);
        expect(vi.mocked(ptyManagerModule.resize).mock.calls).toEqual([['s1', 120, 40]]);
      });

      it('ignores NaN and infinite sizes, which JSON carries as null, as before', async () => {
        const ws = await ownShell();
        resize(ws, Number.NaN, 24);
        resize(ws, Infinity, 24);
        expect(ptyManagerModule.resize).not.toHaveBeenCalled();
        expect(sent(ws)).toEqual([]);
      });
    });

    describe('a frame whose handler throws (#4409)', () => {
      it('answers host_restarting while a restart is preparing, and logs only the type and code', async () => {
        await startAndPair();
        const ws = await connect();
        await spawn(ws, { sessionId: 's1', projectId: 'p' });
        vi.mocked(appLog).mockClear();
        vi.mocked(ptyManagerModule.write).mockImplementationOnce(() => { throw new AgentWorkClosedError(); });
        expect(() => ws.emit('message', JSON.stringify({ type: 'pty:input', payload: { agentId: 's1', data: 'secret-input\r' } }))).not.toThrow();
        // code marks it as a refused input, so a client keeps the terminal open.
        expect(sent(ws)).toEqual([{ type: 'error', payload: { message: 'host_restarting', op: 'pty:input', code: 'pty:input_refused', agentId: 's1' } }]);
        const logged = vi.mocked(appLog).mock.calls.filter((c) => c[2] === 'WebSocket frame failed');
        expect(logged).toEqual([['core:annex', 'warn', 'WebSocket frame failed', { meta: { type: 'pty:input', code: 'host_restarting' } }]]);
      });

      it('answers internal_error for any other failure, without its text', async () => {
        await startAndPair();
        const ws = await connect();
        await spawn(ws, { sessionId: 's1', projectId: 'p' });
        vi.mocked(appLog).mockClear();
        vi.mocked(ptyManagerModule.resize).mockImplementationOnce(() => { throw new Error('resize failed at /private/path'); });
        expect(() => ws.emit('message', JSON.stringify({ type: 'pty:resize', payload: { agentId: 's1', cols: 80, rows: 24 } }))).not.toThrow();
        expect(sent(ws)).toEqual([{ type: 'error', payload: { message: 'internal_error', op: 'pty:resize', agentId: 's1' } }]);
        expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('/private/path');
        // The socket keeps working.
        ws.emit('message', JSON.stringify({ type: 'pty:resize', payload: { agentId: 's1', cols: 100, rows: 30 } }));
        expect(ptyManagerModule.resize).toHaveBeenLastCalledWith('s1', 100, 30);
      });

      it('marks a failed pty:input as a refused input, and the shell keeps taking input', async () => {
        await startAndPair();
        const ws = await connect();
        await spawn(ws, { sessionId: 's1', projectId: 'p' });
        vi.mocked(ptyManagerModule.write).mockImplementationOnce(() => { throw new Error('write failed'); });
        ws.emit('message', JSON.stringify({ type: 'pty:input', payload: { agentId: 's1', data: 'a' } }));
        expect(sent(ws)).toEqual([{ type: 'error', payload: { message: 'internal_error', op: 'pty:input', code: 'pty:input_refused', agentId: 's1' } }]);
        ws.emit('message', JSON.stringify({ type: 'pty:input', payload: { agentId: 's1', data: 'b' } }));
        expect(ptyManagerModule.write).toHaveBeenLastCalledWith('s1', 'b');
      });
    });

    describe('an image paste that fails (#5602)', () => {
      const failures = [
        ['the image cannot be saved', () => { vi.mocked(fs.writeFileSync).mockImplementationOnce(() => { throw new Error('ENOSPC: /private/path'); }); }, 'internal_error'],
        ['the terminal write fails', () => { vi.mocked(ptyManagerModule.write).mockImplementationOnce(() => { throw new Error('write failed at /private/path'); }); }, 'internal_error'],
        ['a restart is preparing', () => { vi.mocked(ptyManagerModule.write).mockImplementationOnce(() => { throw new AgentWorkClosedError(); }); }, 'host_restarting'],
      ] as const;

      it.each(failures)('is answered with a fixed code when %s', async (_label, fail, code) => {
        await startAndPair();
        const ws = await connect();
        await spawn(ws, { sessionId: 's1', projectId: 'p' });
        const writeFile = vi.mocked(fs.writeFileSync).mockImplementation(() => undefined);
        try {
          fail();
          ws.emit('message', JSON.stringify({ type: 'clipboard:image', payload: { agentId: 's1', base64: 'iVBORw0KGgo=', mimeType: 'image/png' } }));
          // Exactly these fields: no error text, no path and nothing of the image.
          expect(sent(ws)).toEqual([{ type: 'error', payload: { message: code, code, op: 'clipboard:image', agentId: 's1' } }]);
        } finally { writeFile.mockRestore(); }
      });

      it('still removes the saved image later when the terminal write fails', async () => {
        await startAndPair();
        const ws = await connect();
        await spawn(ws, { sessionId: 's1', projectId: 'p' });
        const writeFile = vi.mocked(fs.writeFileSync).mockImplementation(() => undefined);
        const unlink = vi.mocked(fs.unlinkSync).mockImplementation(() => undefined);
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
          vi.mocked(ptyManagerModule.write).mockImplementationOnce(() => { throw new Error('write failed'); });
          ws.emit('message', JSON.stringify({ type: 'clipboard:image', payload: { agentId: 's1', base64: 'iVBORw0KGgo=', mimeType: 'image/png' } }));
          const saved = writeFile.mock.calls[0][0];
          // Kept for the same 30 minutes as a pasted one.
          vi.advanceTimersByTime(30 * 60 * 1000 - 1);
          expect(unlink).not.toHaveBeenCalledWith(saved);
          vi.advanceTimersByTime(1);
          expect(unlink).toHaveBeenCalledWith(saved);
        } finally { vi.useRealTimers(); unlink.mockRestore(); writeFile.mockRestore(); }
      });
    });

    describe('the /ws socket error listener (#4409)', () => {
      /** Sends an upgrade to /ws and returns the socket the server accepted (the `ws` stub writes no 101). */
      async function upgrade(port: number, query: string, onAccept?: (ws: import('events').EventEmitter & { close: (...args: unknown[]) => void }) => void) {
        const wss = annexServer._testing.wss!;
        const original = wss.handleUpgrade.bind(wss);
        let accepted: any;
        const thrown: unknown[] = [];
        vi.spyOn(wss, 'handleUpgrade').mockImplementation((req: any, socket: any, head: any, cb: any) => original(req, socket, head, (ws: any) => {
          accepted = ws;
          onAccept?.(ws);
          try { cb(ws); } catch (err) { thrown.push(err); }
        }));
        await new Promise<void>((resolve, reject) => {
          const socket = tlsLib.connect({ host: '127.0.0.1', port, rejectUnauthorized: false, ...suiteCredentials() }, () => {
            socket.write([`GET /ws${query} HTTP/1.1`, 'Host: 127.0.0.1', 'Connection: Upgrade', 'Upgrade: websocket',
              'Sec-WebSocket-Version: 13', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', '', ''].join('\r\n'));
          });
          socket.on('error', reject);
          vi.waitFor(() => expect(accepted).toBeDefined()).then(() => { socket.destroy(); resolve(); }, reject);
        });
        return { ws: accepted, thrown };
      }

      it('an unsupported snapshot offer whose close errors: no uncaught exception, one bounded log', async () => {
        const { port } = await startAndPair();
        vi.mocked(appLog).mockClear();
        const { ws, thrown } = await upgrade(port, '?snapshotMin=99&snapshotMax=99', (socket) => {
          socket.close = () => { socket.emit('error', Object.assign(new Error('write EPIPE /private/path'), { code: 'EPIPE' })); };
        });
        expect(thrown).toEqual([]);
        expect(ws.listenerCount('error')).toBe(1);
        const logged = vi.mocked(appLog).mock.calls.filter((c) => c[2] === 'Annex WebSocket error');
        expect(logged).toEqual([['core:annex', 'debug', 'Annex WebSocket error', { meta: { code: expect.any(String) } }]]);
        expect(JSON.stringify(logged)).not.toContain('/private/path');
      }, 10_000); // pairs and upgrades over a real loopback TLS socket

      it('an accepted socket has exactly one error listener', async () => {
        const { port } = await startAndPair();
        const { ws, thrown } = await upgrade(port, '');
        await vi.waitFor(() => expect(ws.listenerCount('message')).toBe(1));
        expect(thrown).toEqual([]);
        expect(ws.listenerCount('error')).toBe(1);
        expect(() => ws.emit('error', new Error('Max payload size exceeded'))).not.toThrow();
      }, 10_000); // pairs and upgrades over a real loopback TLS socket
    });

    it('writes binary input unconverted, under the same rules as text input (#4669)', async () => {
      await startAndPair();
      const a = await connect();
      const b = await connect();
      await spawn(a, { sessionId: 's1', projectId: 'p' });
      vi.mocked(ptyManagerModule.write).mockClear();
      vi.mocked(ptyManagerModule.writeBinary).mockClear();
      const send = (ws: typeof a, payload: object) => ws.emit('message', JSON.stringify({ type: 'pty:input', payload }));
      const report = `\x1b[M ${String.fromCharCode(0xe8, 0xff)}`;

      send(a, { agentId: 's1', binary: report });
      expect(vi.mocked(ptyManagerModule.writeBinary).mock.calls).toEqual([['s1', report]]);
      expect(ptyManagerModule.write).not.toHaveBeenCalled();
      vi.mocked(ptyManagerModule.writeBinary).mockClear();

      // Not one byte per character, or not a string: nothing is written, truncated or converted.
      for (const binary of ['\u0100', 'ok\u2603', 7, null]) send(a, { agentId: 's1', binary });
      send(b, { agentId: 's1', binary: report });
      send(a, { agentId: 's1', binary: 'x'.repeat(64 * 1024 + 1) });
      expect(ptyManagerModule.writeBinary).not.toHaveBeenCalled();
      expect(ptyManagerModule.write).not.toHaveBeenCalled();
      expect(sent(b)).toEqual([{ type: 'error', payload: { message: 'session_not_found', op: 'pty:input', agentId: 's1' } }]);
      expect(sent(a).at(-1)).toEqual({ type: 'error', payload: { message: 'pty:input data exceeds 64KB limit', op: 'pty:input', agentId: 's1' } });

      send(a, { agentId: 's1', data: 'text', binary: report });
      expect(vi.mocked(ptyManagerModule.write).mock.calls).toEqual([['s1', 'text']]);
      expect(ptyManagerModule.writeBinary).not.toHaveBeenCalled();
    });

    describe('paced input (#3681)', () => {
      const KIB = 1024;
      /** A paste as senders send it: frames of at most 64 KiB, each one distinct. */
      const pasteFrames = (bytes: number) => Array.from({ length: Math.ceil(bytes / (64 * KIB)) }, (_, n) => {
        const mark = `<${n}>`;
        return mark + 'p'.repeat(64 * KIB - mark.length);
      });
      async function pacedSocket() {
        await startAndPair();
        const ws = Object.assign(await connect(), { pause: vi.fn(), resume: vi.fn(), close: vi.fn() });
        await spawn(ws, { sessionId: 's1', projectId: 'p' });
        vi.mocked(ptyManagerModule.write).mockClear();
        // Only timers: the harness's own waits and sockets keep running on real time.
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        return ws;
      }
      const input = (ws: { emit: (e: string, d: string) => void }, data: string) => ws.emit('message', JSON.stringify({ type: 'pty:input', payload: { agentId: 's1', data } }));
      const typed = () => vi.mocked(ptyManagerModule.write).mock.calls.map((c) => c[1]).join('');
      afterEach(() => { vi.useRealTimers(); });

      it('delivers a 4 MiB paste intact and in order, pausing and resuming the socket, with typing after it kept in order', async () => {
        const ws = await pacedSocket();
        const frames = pasteFrames(4 * 1024 * KIB);
        for (const data of frames) input(ws, data);
        input(ws, 'echo done\r');
        expect(ws.pause).toHaveBeenCalledTimes(1);
        expect(ws.close).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(ws.resume).toHaveBeenCalledTimes(1);
        expect(typed()).toBe(frames.join('') + 'echo done\r');
        expect(sent(ws)).toEqual([]);
      });

      it('does not write a queued frame once control is lost between queueing and writing, then or later', async () => {
        const ws = await pacedSocket();
        for (const data of pasteFrames(2 * 1024 * KIB)) input(ws, data);
        const before = vi.mocked(ptyManagerModule.write).mock.calls.length;
        expect(before).toBe(16);
        // The pairing ends while frames wait; the socket hasn't closed yet.
        vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
        try {
          await vi.advanceTimersByTimeAsync(10_000);
          expect(ptyManagerModule.write).toHaveBeenCalledTimes(before);
          expect(ptyManagerModule.writeBinary).not.toHaveBeenCalled();
          expect(ws.close).toHaveBeenCalledTimes(1);
          expect(ws.close).toHaveBeenCalledWith(4401, 'peer_not_paired');
          // Still open as far as the server knows, it never writes them later either.
          await vi.advanceTimersByTimeAsync(10_000);
          expect(ptyManagerModule.write).toHaveBeenCalledTimes(before);
        } finally {
          vi.mocked(annexPeers.getPeer).mockReturnValue(TEST_CONTROLLER as any);
        }
      });

      it('drops input queued for a terminal that restarted while it waited: none of it reaches the new session', async () => {
        const ws = await pacedSocket();
        vi.mocked(ptyManagerModule.processIdentity).mockReturnValue('pty:1:100');
        try {
          for (const data of pasteFrames(2 * 1024 * KIB)) input(ws, data);
          const before = vi.mocked(ptyManagerModule.write).mock.calls.length;
          expect(before).toBe(16);
          // The agent restarts within the queue window: same id, a new process.
          vi.mocked(ptyManagerModule.processIdentity).mockReturnValue('pty:2:200');
          await vi.advanceTimersByTimeAsync(10_000);
          expect(ptyManagerModule.write).toHaveBeenCalledTimes(before);
          expect(ws.close).not.toHaveBeenCalled();
          // What is typed to the new session after the restart goes to it.
          input(ws, 'ls\r');
          expect(vi.mocked(ptyManagerModule.write).mock.calls.at(-1)).toEqual(['s1', 'ls\r']);
          expect(ptyManagerModule.write).toHaveBeenCalledTimes(before + 1);
        } finally {
          vi.mocked(ptyManagerModule.processIdentity).mockReset();
        }
      });

      it('clears its timer when the socket closes, so nothing is written after', async () => {
        const ws = await pacedSocket();
        for (const data of pasteFrames(2 * 1024 * KIB)) input(ws, data);
        const before = vi.mocked(ptyManagerModule.write).mock.calls.length;
        ws.readyState = 3;
        ws.emit('close', 1006, Buffer.from(''));
        await vi.advanceTimersByTimeAsync(10_000);
        expect(ptyManagerModule.write).toHaveBeenCalledTimes(before);
      });
    });

    it('closes a shell on pty:close and only for its owner', async () => {
      await startAndPair();
      const a = await connect();
      const b = await connect();
      await spawn(a, { sessionId: 's1', projectId: 'p' });
      b.emit('message', JSON.stringify({ type: 'pty:close', payload: { sessionId: 's1' } }));
      expect(sent(b)).toEqual([{ type: 'error', payload: { message: 'session_not_found', op: 'pty:close', sessionId: 's1' } }]);
      expect(ptyManagerModule.killShell).not.toHaveBeenCalled();
      a.emit('message', JSON.stringify({ type: 'pty:close', payload: { sessionId: 's1' } }));
      expect(sent(a)).toEqual([{ type: 'pty:close:ack', payload: { sessionId: 's1' } }]);
      expect(ptyManagerModule.killShell).toHaveBeenCalledWith('s1');
      expect(annexServer._testing.shellOwners.size).toBe(0);
    });

    it('ends a controller\'s shells when it disconnects, and only its own', async () => {
      await startAndPair();
      const a = await connect();
      const b = await connect();
      await spawn(a, { sessionId: 's1', projectId: 'p' });
      await spawn(a, { sessionId: 's2', projectId: 'p' });
      await spawn(b, { sessionId: 's3', projectId: 'p' });
      a.emit('close', 1000, Buffer.from(''));
      expect(vi.mocked(ptyManagerModule.killShell).mock.calls.map((c) => c[0]).sort()).toEqual(['s1', 's2']);
      expect([...annexServer._testing.shellOwners.keys()]).toEqual(['s3']);
    });

    it('ends a shell that started after its controller left', async () => {
      await startAndPair();
      const ws = await connect();
      let finish!: () => void;
      vi.mocked(ptyManagerModule.spawnShell).mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
      ws.emit('message', JSON.stringify({ type: 'pty:spawn-shell', payload: { sessionId: 's1', projectId: 'p' } }));
      await vi.waitFor(() => expect(ptyManagerModule.spawnShell).toHaveBeenCalled());
      ws.readyState = 3;
      ws.emit('close', 1006, Buffer.from(''));
      vi.mocked(ptyManagerModule.killShell).mockClear();
      finish();
      await vi.waitFor(() => expect(ptyManagerModule.killShell).toHaveBeenCalledWith('s1'));
      expect(annexServer._testing.shellOwners.size).toBe(0);
      expect(ws.send).not.toHaveBeenCalled();
    });

    it('attaches to a terminal-mode agent with its screen and output seq', async () => {
      vi.mocked(ptyManagerModule.isRunning).mockImplementation((id) => id === 'agent-1');
      vi.mocked(ptyManagerModule.getSerializedBufferSnapshot).mockResolvedValue({ data: 'screen', seq: 42, cols: 120, rows: 40 });
      await startAndPair();
      const ws = await connect();
      ws.emit('message', JSON.stringify({ type: 'pty:attach', payload: { agentId: 'agent-1' } }));
      await vi.waitFor(() => expect(ws.send).toHaveBeenCalled());
      expect(sent(ws)).toEqual([{ type: 'pty:attach:ack', payload: { agentId: 'agent-1', buffer: 'screen', outputSeq: 42, cols: 120, rows: 40 } }]);
      expect(ptyManagerModule.getSerializedBufferSnapshot).toHaveBeenCalledWith('agent-1', { maxEncodedBytes: expect.any(Number) });
    });

    it('refuses to attach to chat agents, stopped agents and shells', async () => {
      registerChatRuntime({ agentId: 'chat-1', kind: 'chat', isRunning: () => true } as never);
      vi.mocked(ptyManagerModule.isRunning).mockImplementation((id) => id === 'desk-shell');
      vi.mocked(ptyManagerModule.getShellCwd).mockImplementation((id) => (id === 'desk-shell' ? '/project' : undefined));
      await startAndPair();
      const ws = await connect();
      for (const agentId of ['chat-1', 'sleeping', 'desk-shell']) {
        ws.emit('message', JSON.stringify({ type: 'pty:attach', payload: { agentId } }));
      }
      await vi.waitFor(() => expect(ws.send).toHaveBeenCalledTimes(3));
      expect(sent(ws).map((m) => m.payload)).toEqual([
        { message: 'agent_not_terminal', op: 'pty:attach', agentId: 'chat-1' },
        { message: 'agent_not_running', op: 'pty:attach', agentId: 'sleeping' },
        { message: 'agent_not_running', op: 'pty:attach', agentId: 'desk-shell' },
      ]);
    });

    it('requires mTLS for every control message', async () => {
      await startAndPair();
      const ws = await connect('bearer');
      const types = ['pty:input', 'pty:resize', 'pty:spawn-shell', 'pty:reattach-shell', 'pty:close', 'pty:attach',
        'agent:spawn', 'agent:wake', 'agent:kill', 'agent:reorder', 'clipboard:image', 'canvas:mutation'];
      for (const type of types) {
        ws.emit('message', JSON.stringify({ type, payload: { sessionId: 's1', projectId: 'p', agentId: 'agent-1', data: 'x' } }));
      }
      expect(sent(ws).map((m) => m.payload.message)).toEqual(types.map(() => 'Control messages require mTLS authentication'));
      expect(ptyManagerModule.spawnShell).not.toHaveBeenCalled();
      expect(ptyManagerModule.write).not.toHaveBeenCalled();
    });

    it.each(['bearer', 'mtls'] as const)('ignores a message it does not know (%s)', async (auth) => {
      await startAndPair();
      const ws = await connect(auth);
      for (const type of ['pty:unknown', 'constructor', 'toString', '__proto__', 7, null]) ws.emit('message', JSON.stringify({ type, payload: {} }));
      expect(sent(ws)).toEqual([]);
    });

    it('advertises rich content unless the flag is saved off', async () => {
      const { port, token } = await startAndPair();
      const capabilities = async () => JSON.parse((await request(port, 'GET', '/api/v1/mobile/capabilities', undefined, authHeaders(token))).body);
      expect((await capabilities()).richContent.enabled).toBe(true);
      vi.mocked(getExperimentalSettings).mockReturnValue({ richChatContent: false } as any);
      try {
        expect((await capabilities()).richContent.enabled).toBe(false);
      } finally { vi.mocked(getExperimentalSettings).mockReturnValue({} as any); }
    });

    it('advertises no rich content while the settings file can\'t be read', async () => {
      const { port, token } = await startAndPair();
      vi.mocked(savedSettingsUnreadable).mockReturnValue(true);
      try {
        const body = JSON.parse((await request(port, 'GET', '/api/v1/mobile/capabilities', undefined, authHeaders(token))).body);
        expect(body.richContent.enabled).toBe(false);
      } finally { vi.mocked(savedSettingsUnreadable).mockReturnValue(false); }
    });

    it('advertises the terminal capability', async () => {
      const { port, token } = await startAndPair();
      const body = JSON.parse((await request(port, 'GET', '/api/v1/mobile/capabilities', undefined, authHeaders(token))).body);
      expect(body.terminal).toEqual({ version: 1, projectShell: true, agentShell: true, agentAttach: true, maxShellsPerConnection: 8, maxInputLength: 65536 });
    });

    describe('shell reattach after a dropped connection (#3843)', () => {
      const PHONE = TEST_CONTROLLER;
      const OTHER_PHONE = { ...TEST_CONTROLLER, fingerprint: 'f0:f0:f0:f0', alias: 'Other Phone', tlsCertificateFingerprint: '99:88:77:66' };
      const AUTH_PROMPT = '$ cloud-cli login\r\nOpen https://login.example.test/device?code=FAKE-1234 in a browser\r\nPaste the code here: ';
      let peers: Map<string, typeof TEST_CONTROLLER>;

      /**
       * The PTY leaf as annex-server sees it, with real process identity: each spawn is a new
       * process with a new pid, printing a synthetic login prompt and then waiting for input.
       */
      function fakeShells() {
        const procs = new Map<string, { pid: number; screen: string; seq: number; inputs: string[]; cwd: string }>();
        let nextPid = 4100;
        let holdSnapshot: Promise<void> | null = null;
        const onData = () => vi.mocked(annexEventBus.onPtyData).mock.calls.at(-1)![0];
        const onExit = () => vi.mocked(annexEventBus.onPtyExit).mock.calls.at(-1)![0];
        const print = (id: string, text: string) => {
          const p = procs.get(id)!;
          p.screen += text;
          p.seq += text.length;
          onData()(id, text, p.seq);
        };
        vi.mocked(ptyManagerModule.spawnShell).mockImplementation((async (id: string, cwd: string, opts?: { beforeSpawn?: () => void }) => {
          opts?.beforeSpawn?.();
          procs.set(id, { pid: nextPid++, screen: '', seq: 0, inputs: [], cwd });
          print(id, AUTH_PROMPT);
        }) as never);
        vi.mocked(ptyManagerModule.isRunning).mockImplementation((id) => procs.has(id));
        vi.mocked(ptyManagerModule.killShell).mockImplementation((id) => procs.delete(id));
        vi.mocked(ptyManagerModule.getShellCwd).mockImplementation((id) => procs.get(id)?.cwd);
        vi.mocked(ptyManagerModule.write).mockImplementation((id, data) => { procs.get(id)?.inputs.push(data); });
        vi.mocked(ptyManagerModule.getSerializedBufferSnapshot).mockImplementation(async (id) => {
          if (holdSnapshot) await holdSnapshot;
          const p = procs.get(id);
          return { data: p?.screen ?? '', seq: p?.seq ?? 0, cols: 120, rows: 30 };
        });
        return {
          procs,
          print,
          exit: (id: string, code: number) => { procs.delete(id); onExit()(id, code); },
          /** Holds every snapshot read until the returned release is called. */
          hold() { let release!: () => void; holdSnapshot = new Promise<void>((r) => { release = r; }); return () => { holdSnapshot = null; release(); }; },
        };
      }

      async function connectAs(peer: { fingerprint: string; tlsCertificateFingerprint: string }) {
        const { EventEmitter } = await import('events');
        const ws = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: vi.fn(), close: vi.fn(), terminate: vi.fn() });
        annexServer._testing.wsAuthTypes.set(ws as never, 'mtls');
        annexServer._testing.registerPeerSocket(ws as never, peer.fingerprint, peer.tlsCertificateFingerprint);
        annexServer._testing.wss!.emit('connection', ws);
        await vi.waitFor(() => expect(ws.send).toHaveBeenCalled());
        ws.send.mockClear();
        return ws;
      }

      type Sock = Awaited<ReturnType<typeof connectAs>>;
      const drop = (ws: Sock, code = 1006) => { ws.readyState = 3; ws.emit('close', code, Buffer.from('')); };
      const frame = (type: string, payload: object) => JSON.stringify({ type, payload });

      async function reattach(ws: Sock, payload: object) {
        ws.send.mockClear();
        ws.emit('message', frame('pty:reattach-shell', payload));
        await vi.waitFor(() => expect(ws.send).toHaveBeenCalled());
        const reply = sent(ws).at(-1);
        ws.send.mockClear();
        return reply;
      }
      it('delivers only the owner’s missed shell output on foreground', async () => {
        await startAndPair();
        peers.set(PHONE.fingerprint, freshSavedPairing({ ...PHONE }));
        const shells = fakeShells();
        const owner = await connectAs(PHONE);
        const other = await connectAs(OTHER_PHONE);
        expect(await spawn(owner, { sessionId: 'private', projectId: 'p' })).toMatchObject({ type: 'pty:spawn-shell:ack' });
        const startSeq = _eventReplay.getLastSeq();
        const sessionId = 'go-lease';
        owner.emit('message', frame('client:backgrounding', { sessionId }));
        expect(sent(owner)).toMatchObject([{ type: 'lease:ack', payload: { sessionId } }]);
        owner.send.mockClear();
        shells.print('private', 'first private chunk');
        shells.print('private', 'second private chunk');
        expect(owner.send).not.toHaveBeenCalled();
        expect(other.send).not.toHaveBeenCalled();

        owner.emit('message', frame('client:foreground', { sessionId }));
        expect(sent(owner).filter(message => message.type === 'pty:data')).toMatchObject([
          { type: 'pty:data', payload: { agentId: 'private', data: 'first private chunk' } },
          { type: 'pty:data', payload: { agentId: 'private', data: 'second private chunk', outputSeq: shells.procs.get('private')!.seq } },
        ]);
        expect(other.send).not.toHaveBeenCalled();
        expect(_eventReplay.getLastSeq()).toBe(startSeq);
      });

      it('restores a bounded private shell screen when the parked output exceeds its buffer', async () => {
        await startAndPair();
        peers.set(PHONE.fingerprint, freshSavedPairing({ ...PHONE }));
        const shells = fakeShells();
        const ws = await connectAs(PHONE);
        expect(await spawn(ws, { sessionId: 'private', projectId: 'p' })).toMatchObject({ type: 'pty:spawn-shell:ack' });
        const sessionId = 'go-lease';
        ws.emit('message', frame('client:backgrounding', { sessionId }));
        expect(sent(ws)).toMatchObject([{ type: 'lease:ack' }]);
        ws.send.mockClear();
        const large = 'x'.repeat(512 * 1024);
        shells.print('private', large);
        expect(ws.send).not.toHaveBeenCalled();
        const release = shells.hold();
        try {
          ws.emit('message', frame('client:foreground', { sessionId }));
          expect(sent(ws).filter(message => message.type.startsWith('pty:'))).toEqual([]);
          shells.print('private', 'arrived during restore');
        } finally {
          release();
        }
        await vi.waitFor(() => expect(sent(ws).at(-1)).toMatchObject({ type: 'pty:reattach-shell:ack', payload: {
          sessionId: 'private', buffer: AUTH_PROMPT + large + 'arrived during restore', outputSeq: shells.procs.get('private')!.seq,
        } }));
        expect(sent(ws).filter(message => message.type === 'pty:data')).toHaveLength(0);
        shells.print('private', 'live again');
        expect(sent(ws).at(-1)).toMatchObject({ type: 'pty:data', payload: { data: 'live again' } });
      });

      const refusal = (code: string, sessionId: string, extra: object = {}) =>
        ({ type: 'error', payload: { message: code, code, op: 'pty:reattach-shell', sessionId, ...extra } });

      // Tolerant of a build without reattach, so the fail-before run fails on behaviour, not setup.
      const reattachState = () => annexServer._testing as Partial<typeof annexServer._testing>;
      beforeEach(() => {
        reattachState().detachedShells?.clear();
        reattachState().shellTombstones?.clear();
        peers = new Map([[PHONE.fingerprint, { ...PHONE }], [OTHER_PHONE.fingerprint, { ...OTHER_PHONE }]]);
        vi.mocked(annexPeers.getPeer).mockImplementation((fp: string) => peers.get(fp) as never);
        vi.mocked(annexPeers.removePeer).mockImplementation((fp: string) => peers.delete(fp));
      });
      afterEach(() => {
        vi.useRealTimers();
        for (const d of reattachState().detachedShells?.values() ?? []) clearTimeout(d.timer);
        reattachState().detachedShells?.clear();
      });

      it('advertises shellReattach version 1 with its grace, top level, terminal unchanged', async () => {
        const { port, token } = await startAndPair();
        const body = JSON.parse((await request(port, 'GET', '/api/v1/mobile/capabilities', undefined, authHeaders(token))).body);
        expect(body.shellReattach).toEqual({ version: 1, graceSeconds: 300 });
        expect(body.terminal).toEqual({ version: 1, projectShell: true, agentShell: true, agentAttach: true, maxShellsPerConnection: 8, maxInputLength: 65536 });
      });

      it('a controller\'s shell is one for local input while attached and while detached, until its real exit', async () => {
        const { isControllerShell } = await import('./pty-shell-sessions');
        const shells = fakeShells();
        await startAndPair();
        const ws = await connectAs(PHONE);
        expect(await spawn(ws, { sessionId: 'kept', projectId: 'p' })).toMatchObject({ type: 'pty:spawn-shell:ack' });
        expect(isControllerShell('kept')).toBe(true);
        drop(ws);
        expect(annexServer._testing.shellOwners.has('kept')).toBe(false);
        expect(annexServer._testing.detachedShells.has('kept')).toBe(true);
        expect(isControllerShell('kept')).toBe(true);
        shells.exit('kept', 0);
        expect(isControllerShell('kept')).toBe(false);
        const live = await connectAs(PHONE);
        await spawn(live, { sessionId: 'live', projectId: 'p' });
        expect(isControllerShell('live')).toBe(true);
        shells.exit('live', 0);
        expect(isControllerShell('live')).toBe(false);
      });

      it('a local terminal that replaces a controller\'s shell ends its claim: the owner hears it exited, a detached one\'s device gets a tombstone', async () => {
        const { endControllerShell, isControllerShell } = await import('./pty-shell-sessions');
        fakeShells();
        await startAndPair();
        const ws = await connectAs(PHONE);
        await spawn(ws, { sessionId: 'utility_durable_x', projectId: 'p' });
        ws.send.mockClear();
        // What the local SPAWN_SHELL does at the moment it replaces the session.
        endControllerShell('utility_durable_x', 1);
        expect(isControllerShell('utility_durable_x')).toBe(false);
        expect(annexServer._testing.shellOwners.has('utility_durable_x')).toBe(false);
        expect(sent(ws)).toEqual([{ type: 'pty:exit', payload: { agentId: 'utility_durable_x', exitCode: 1 } }]);

        const parked = await connectAs(PHONE);
        await spawn(parked, { sessionId: 'utility_durable_y', projectId: 'p' });
        drop(parked);
        expect(isControllerShell('utility_durable_y')).toBe(true);
        endControllerShell('utility_durable_y', 1);
        expect(isControllerShell('utility_durable_y')).toBe(false);
        // Its device asking for it back hears it exited, not not-found.
        const back = await connectAs(PHONE);
        back.emit('message', JSON.stringify({ type: 'pty:reattach-shell', payload: { sessionId: 'utility_durable_y', cols: 80, rows: 24 } }));
        await vi.waitFor(() => expect(sent(back).some((m) => m.payload?.message === 'session_exited')).toBe(true));
      });

      it('PROOF: a login prompt survives the phone leaving for the browser; the same PID takes the pasted code', async () => {
        const shells = fakeShells();
        await startAndPair();
        const before = await connectAs(PHONE);
        expect(await spawn(before, { sessionId: 'login', projectId: 'p' })).toEqual({ type: 'pty:spawn-shell:ack', payload: { sessionId: 'login', cwd: '/project' } });
        const pid = shells.procs.get('login')!.pid;
        // The phone backgrounds to open the URL: its connection drops.
        drop(before);
        expect(ptyManagerModule.killShell).not.toHaveBeenCalled();
        expect(annexServer._testing.detachedShells.has('login')).toBe(true);
        // Output while it's away goes nowhere live: not to any socket, not to replay.
        const bystander = await connectAs(OTHER_PHONE);
        const replaySeq = _eventReplay.getLastSeq();
        shells.print('login', '\r\n(waiting...)');
        expect(bystander.send).not.toHaveBeenCalled();
        expect(_eventReplay.getLastSeq()).toBe(replaySeq);

        const after = await connectAs(PHONE);
        const ack = await reattach(after, { sessionId: 'login', cols: 80, rows: 40 });
        expect(ack).toEqual({ type: 'pty:reattach-shell:ack', payload: {
          sessionId: 'login', cwd: '/project', buffer: AUTH_PROMPT + '\r\n(waiting...)', outputSeq: shells.procs.get('login')!.seq, cols: 120, rows: 30,
        } });
        // The same process, still waiting for input, never respawned.
        expect(shells.procs.get('login')).toMatchObject({ pid, inputs: [] });
        expect(ptyManagerModule.spawnShell).toHaveBeenCalledTimes(1);
        expect(ptyManagerModule.resize).toHaveBeenCalledWith('login', 80, 40);
        // The synthetic paste reaches that process, and its output comes back to the new socket only.
        after.emit('message', frame('pty:input', { agentId: 'login', data: 'FAKE-1234\r' }));
        expect(shells.procs.get('login')).toMatchObject({ pid, inputs: ['FAKE-1234\r'] });
        shells.print('login', '\r\nLogged in.');
        expect(sent(after)).toEqual([{ type: 'pty:data', payload: { agentId: 'login', data: '\r\nLogged in.', outputSeq: shells.procs.get('login')!.seq } }]);
        expect(bystander.send).not.toHaveBeenCalled();
        expect(annexServer._testing.shellOwners.get('login')).toBe(after);
      });

      async function reattachAtSize(cols: number, rows: number) {
        fakeShells();
        await startAndPair();
        const before = await connectAs(PHONE);
        await spawn(before, { sessionId: 'sized', projectId: 'p' });
        drop(before);
        vi.mocked(ptyManagerModule.resize).mockClear();
        const after = await connectAs(PHONE);
        return reattach(after, { sessionId: 'sized', cols, rows });
      }

      it.each([
        ['the column limit at the cell limit', 1000, 250],
        ['the row limit at the cell limit', 500, 500],
      ])('resizes on reattach to %s (%i × %i)', async (_label, cols, rows) => {
        expect(await reattachAtSize(cols, rows)).toMatchObject({ type: 'pty:reattach-shell:ack' });
        expect(vi.mocked(ptyManagerModule.resize).mock.calls).toEqual([['sized', cols, rows]]);
      });

      it.each([
        ['one column past the limit', 1001, 1],
        ['one row past the limit', 1, 501],
        ['one row past the cell limit', 1000, 251],
        ['one column past the cell limit', 501, 500],
        ['the largest size once taken', 10_000, 10_000],
      ])('reattaches but ignores %s, keeping the shell\'s size (#5601)', async (_label, cols, rows) => {
        // The ack reports the size the shell has, from its snapshot.
        expect(await reattachAtSize(cols, rows)).toMatchObject({ type: 'pty:reattach-shell:ack', payload: { sessionId: 'sized', cols: 120, rows: 30 } });
        expect(ptyManagerModule.resize).not.toHaveBeenCalled();
      });

      it('answers every non-owner with one indistinguishable session_not_found', async () => {
        const shells = fakeShells();
        await startAndPair();
        const owner = await connectAs(PHONE);
        await spawn(owner, { sessionId: 'live', projectId: 'p' });
        await spawn(owner, { sessionId: 'parked', projectId: 'p' });
        const second = await connectAs(PHONE);
        await spawn(second, { sessionId: 'kept', projectId: 'p' });
        drop(owner);
        // A desktop terminal and an agent PTY: running, nobody's shell over Annex.
        shells.procs.set('desk-term', { pid: 1, screen: 'desk', seq: 4, inputs: [], cwd: '/project' });
        shells.procs.set('agent-pty', { pid: 2, screen: 'agent', seq: 5, inputs: [], cwd: '/project' });
        shells.procs.set('expired', { pid: 3, screen: '', seq: 0, inputs: [], cwd: '/project' });
        annexServer._testing.shellTombstones.set(`${PHONE.fingerprint}\nexpired`, { device: { fingerprint: PHONE.fingerprint, pin: PHONE.tlsCertificateFingerprint }, code: 'session_expired', at: Date.now() });
        shells.procs.delete('expired');

        const other = await connectAs(OTHER_PHONE);
        // The same device re-paired with a new certificate is not the same device.
        peers.set(PHONE.fingerprint, { ...PHONE, tlsCertificateFingerprint: 'NE:W0:CE:RT' });
        const repaired = await connectAs({ fingerprint: PHONE.fingerprint, tlsCertificateFingerprint: 'NE:W0:CE:RT' });
        for (const ws of [other, repaired]) {
          for (const id of ['parked', 'kept', 'desk-term', 'agent-pty', 'expired', 'never-existed']) {
            expect(await reattach(ws, { sessionId: id })).toEqual(refusal('session_not_found', id));
          }
        }
        expect(ptyManagerModule.spawnShell).toHaveBeenCalledTimes(3);
        expect(annexServer._testing.detachedShells.has('parked')).toBe(true);
        expect(annexServer._testing.shellOwners.get('kept')).toBe(second);
        expect(shells.procs.get('desk-term')!.inputs).toEqual([]);
      });

      it('never spawns: an unknown id, a lost spawn ack, an expiry and an exit are each told honestly', async () => {
        const shells = fakeShells();
        await startAndPair();
        const ws = await connectAs(PHONE);
        // A spawn whose ack never went out (the socket closed as it started) is not the phone's to reattach.
        let finish!: () => void;
        const realSpawn = vi.mocked(ptyManagerModule.spawnShell).getMockImplementation()!;
        vi.mocked(ptyManagerModule.spawnShell).mockImplementationOnce(async (...args) => { await new Promise<void>((r) => { finish = r; }); return realSpawn(...args); });
        ws.emit('message', frame('pty:spawn-shell', { sessionId: 'lost-ack', projectId: 'p' }));
        await vi.waitFor(() => expect(ptyManagerModule.spawnShell).toHaveBeenCalled());
        const a = await connectAs(PHONE);
        await spawn(a, { sessionId: 'ttl', projectId: 'p' });
        await spawn(a, { sessionId: 'exits', projectId: 'p' });
        drop(ws);
        finish();
        await vi.waitFor(() => expect(vi.mocked(ptyManagerModule.spawnShell).mock.settledResults[0]?.type).toBe('rejected'));
        expect(shells.procs.has('lost-ack')).toBe(false);
        expect(annexServer._testing.detachedShells.has('lost-ack')).toBe(false);
        // Fake Date with the timers: detachShell reads Date.now() twice (the deadline, then the delay to it),
        // so a real clock that ticks between the reads arms the timer a millisecond short of the grace.
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        drop(a);
        shells.exit('exits', 130);
        expect(annexServer._testing.detachedShells.has('exits')).toBe(false);
        vi.advanceTimersByTime(annexServer._testing.SHELL_REATTACH_GRACE_MS - 1);
        expect(shells.procs.has('ttl')).toBe(true);
        vi.advanceTimersByTime(1);
        expect(shells.procs.has('ttl')).toBe(false);
        vi.useRealTimers();

        const b = await connectAs(PHONE);
        const spawned = vi.mocked(ptyManagerModule.spawnShell).mock.calls.length;
        expect(await reattach(b, { sessionId: 'never-existed' })).toEqual(refusal('session_not_found', 'never-existed'));
        expect(await reattach(b, { sessionId: 'lost-ack' })).toEqual(refusal('session_not_found', 'lost-ack'));
        expect(await reattach(b, { sessionId: 'ttl' })).toEqual(refusal('session_expired', 'ttl'));
        expect(await reattach(b, { sessionId: 'exits' })).toEqual(refusal('session_exited', 'exits', { exitCode: 130 }));
        expect(vi.mocked(ptyManagerModule.spawnShell).mock.calls.length).toBe(spawned);
        expect(shells.procs.size).toBe(0);
      });

      it('two reattaches race: the later claim wins and the earlier is never acked', async () => {
        const shells = fakeShells();
        await startAndPair();
        const a = await connectAs(PHONE);
        await spawn(a, { sessionId: 's', projectId: 'p' });
        drop(a);
        const b = await connectAs(PHONE);
        const c = await connectAs(PHONE);
        const release = shells.hold();
        b.emit('message', frame('pty:reattach-shell', { sessionId: 's' }));
        c.emit('message', frame('pty:reattach-shell', { sessionId: 's' }));
        await vi.waitFor(() => expect(ptyManagerModule.getSerializedBufferSnapshot).toHaveBeenCalledTimes(2));
        release();
        await vi.waitFor(() => expect(b.send).toHaveBeenCalled());
        await vi.waitFor(() => expect(c.send).toHaveBeenCalled());
        expect(sent(b)).toEqual([refusal('session_in_use', 's')]);
        expect(sent(c)).toEqual([expect.objectContaining({ type: 'pty:reattach-shell:ack' })]);
        expect(annexServer._testing.shellOwners.get('s')).toBe(c);
        b.send.mockClear(); c.send.mockClear();
        shells.print('s', 'more');
        expect(b.send).not.toHaveBeenCalled();
        expect(sent(c)).toHaveLength(1);
      });

      it('a superseded socket is told, gets no output, cannot type, resize or close, and its late close kills nothing', async () => {
        const shells = fakeShells();
        await startAndPair();
        const stale = await connectAs(PHONE);
        await spawn(stale, { sessionId: 's', projectId: 'p' });
        const pid = shells.procs.get('s')!.pid;
        // The desktop hasn't seen the old connection drop yet (half-open) when the phone comes back.
        const fresh = await connectAs(PHONE);
        stale.send.mockClear();
        expect(await reattach(fresh, { sessionId: 's' })).toMatchObject({ type: 'pty:reattach-shell:ack' });
        expect(sent(stale)).toEqual([refusal('session_in_use', 's')]);
        stale.send.mockClear();
        shells.print('s', 'x');
        expect(stale.send).not.toHaveBeenCalled();
        stale.emit('message', frame('pty:input', { agentId: 's', data: 'evil\r' }));
        stale.emit('message', frame('pty:resize', { agentId: 's', cols: 1, rows: 1 }));
        stale.emit('message', frame('pty:close', { sessionId: 's' }));
        expect(sent(stale).map((f) => f.payload.message)).toEqual(['session_not_found', 'session_not_found', 'session_not_found']);
        expect(shells.procs.get('s')!.inputs).toEqual([]);
        expect(ptyManagerModule.resize).not.toHaveBeenCalledWith('s', 1, 1);
        // The stale socket finally closes: the reattached shell lives on.
        drop(stale);
        expect(shells.procs.get('s')!.pid).toBe(pid);
        expect(annexServer._testing.shellOwners.get('s')).toBe(fresh);
        expect(annexServer._testing.detachedShells.has('s')).toBe(false);
      });

      it('revocation after the claim but before the ack kills the shell and sends no ack', async () => {
        const shells = fakeShells();
        await startAndPair();
        const a = await connectAs(PHONE);
        await spawn(a, { sessionId: 's', projectId: 'p' });
        drop(a);
        const b = await connectAs(PHONE);
        const release = shells.hold();
        b.emit('message', frame('pty:reattach-shell', { sessionId: 's' }));
        await vi.waitFor(() => expect(ptyManagerModule.getSerializedBufferSnapshot).toHaveBeenCalled());
        annexServer.revokePeer(PHONE.fingerprint);
        release();
        await vi.waitFor(() => expect(sent(b).some((f) => f.type === 'error')).toBe(true));
        expect(sent(b).filter((f) => f.type === 'pty:reattach-shell:ack' || f.payload?.op === 'pty:reattach-shell')).toEqual([refusal('authorization_revoked', 's')]);
        expect(shells.procs.has('s')).toBe(false);
        expect(annexServer._testing.shellOwners.has('s')).toBe(false);
        expect(annexServer._testing.detachedShells.has('s')).toBe(false);
      });

      it('a snapshot that cannot be sent rolls back to detached, alive, and a retry succeeds', async () => {
        const shells = fakeShells();
        await startAndPair();
        const a = await connectAs(PHONE);
        await spawn(a, { sessionId: 's', projectId: 'p' });
        drop(a);
        const deadline = annexServer._testing.detachedShells.get('s')!.deadline;
        const b = await connectAs(PHONE);
        vi.mocked(ptyManagerModule.getSerializedBufferSnapshot).mockResolvedValueOnce({ data: 'x'.repeat(9 * 1024 * 1024), seq: 1 });
        expect(await reattach(b, { sessionId: 's' })).toEqual(refusal('terminal_unavailable', 's'));
        expect(annexServer._testing.detachedShells.get('s')!.deadline).toBe(deadline);
        expect(annexServer._testing.shellOwners.has('s')).toBe(false);
        vi.mocked(ptyManagerModule.getSerializedBufferSnapshot).mockRejectedValueOnce(new Error('mirror gone'));
        expect(await reattach(b, { sessionId: 's' })).toEqual(refusal('internal_error', 's'));
        expect(annexServer._testing.detachedShells.has('s')).toBe(true);
        expect(shells.procs.has('s')).toBe(true);
        expect(await reattach(b, { sessionId: 's' })).toMatchObject({ type: 'pty:reattach-shell:ack', payload: { buffer: AUTH_PROMPT } });
      });

      it('ends detached shells at once on revoke, forget, desktop disconnect, revoked close, phone close and stop', async () => {
        const shells = fakeShells();
        await startAndPair();
        const park = async (id: string) => { const ws = await connectAs(PHONE); await spawn(ws, { sessionId: id, projectId: 'p' }); drop(ws); expect(annexServer._testing.detachedShells.has(id)).toBe(true); };

        await park('by-phone-close');
        const ws = await connectAs(PHONE);
        ws.emit('message', frame('pty:close', { sessionId: 'by-phone-close' }));
        expect(sent(ws)).toEqual([{ type: 'pty:close:ack', payload: { sessionId: 'by-phone-close' } }]);
        expect(shells.procs.has('by-phone-close')).toBe(false);
        // Another device can't close it.
        await park('not-yours');
        const other = await connectAs(OTHER_PHONE);
        other.emit('message', frame('pty:close', { sessionId: 'not-yours' }));
        expect(sent(other).at(-1)!.payload.message).toBe('session_not_found');
        expect(shells.procs.has('not-yours')).toBe(true);

        annexServer.disconnectPeer(PHONE.fingerprint);
        expect(shells.procs.has('not-yours')).toBe(false);

        await park('by-forget');
        peers.delete(PHONE.fingerprint);
        annexServer.closeSocketsUnlessController(PHONE.fingerprint);
        expect(shells.procs.has('by-forget')).toBe(false);
        peers.set(PHONE.fingerprint, { ...PHONE });

        await park('by-revoke');
        const live = await connectAs(PHONE);
        await spawn(live, { sessionId: 'live-at-revoke', projectId: 'p' });
        annexServer.revokePeer(PHONE.fingerprint);
        expect(shells.procs.has('by-revoke')).toBe(false);
        expect(shells.procs.has('live-at-revoke')).toBe(false);
        peers.set(PHONE.fingerprint, { ...PHONE });

        const closedRevoked = await connectAs(PHONE);
        await spawn(closedRevoked, { sessionId: 'closed-4401', projectId: 'p' });
        drop(closedRevoked, annexServer.PEER_REVOKED_CLOSE_CODE);
        expect(shells.procs.has('closed-4401')).toBe(false);
        expect(annexServer._testing.detachedShells.has('closed-4401')).toBe(false);

        await park('by-stop');
        annexServer.stop();
        expect(shells.procs.has('by-stop')).toBe(false);
        expect(annexServer._testing.detachedShells.size).toBe(0);
      });

      it('counts detached shells in the cap, and a same-device spawn replaces a detached one', async () => {
        const shells = fakeShells();
        await startAndPair();
        const a = await connectAs(PHONE);
        for (let i = 0; i < 8; i++) await spawn(a, { sessionId: `s${i}`, projectId: 'p' });
        drop(a);
        expect(annexServer._testing.detachedShells.size).toBe(8);
        const b = await connectAs(PHONE);
        expect(await spawn(b, { sessionId: 'extra', projectId: 'p' })).toMatchObject({ payload: { message: 'too_many_shells', sessionId: 'extra' } });
        // An old phone respawns its id after reconnecting: it gets a new shell in place of the detached one.
        const oldPid = shells.procs.get('s0')!.pid;
        expect(await spawn(b, { sessionId: 's0', projectId: 'p' })).toMatchObject({ type: 'pty:spawn-shell:ack' });
        expect(shells.procs.get('s0')!.pid).not.toBe(oldPid);
        expect(annexServer._testing.detachedShells.has('s0')).toBe(false);
        // Another device's spawn over a detached id is refused, as over any shell of another controller.
        const other = await connectAs(OTHER_PHONE);
        expect(await spawn(other, { sessionId: 's1', projectId: 'p' })).toMatchObject({ payload: { message: 'session_in_use', sessionId: 's1' } });
        expect(annexServer._testing.detachedShells.has('s1')).toBe(true);
        // Input and attach can't reach a detached shell from anyone.
        b.send.mockClear();
        b.emit('message', frame('pty:input', { agentId: 's1', data: 'x' }));
        expect(sent(b)).toEqual([{ type: 'error', payload: { message: 'session_not_found', op: 'pty:input', agentId: 's1' } }]);
        expect(shells.procs.get('s1')!.inputs).toEqual([]);
      });

      it('evicts the oldest detached shell past the device cap, telling its reattach session_expired', async () => {
        const shells = fakeShells();
        await startAndPair();
        const a = await connectAs(PHONE);
        for (let i = 0; i < 8; i++) await spawn(a, { sessionId: `a${i}`, projectId: 'p' });
        const b = await connectAs(PHONE);
        // b's own count is 0 live + 0 detached while a is still connected.
        await spawn(b, { sessionId: 'b0', projectId: 'p' });
        drop(a);
        drop(b);
        expect(annexServer._testing.detachedShells.size).toBe(8);
        expect(shells.procs.has('a0')).toBe(false);
        const c = await connectAs(PHONE);
        expect(await reattach(c, { sessionId: 'a0' })).toEqual(refusal('session_expired', 'a0'));
        expect(await reattach(c, { sessionId: 'b0' })).toMatchObject({ type: 'pty:reattach-shell:ack' });
      });

      it('a busy refusal carries the code and sessionId too', async () => {
        fakeShells();
        await startAndPair();
        const ws = await connectAs(PHONE);
        const waiting: Array<() => void> = [];
        vi.mocked(projectStore.list).mockImplementation(() => new Promise((res) => { waiting.push(() => res([project] as never)); }) as never);
        const release = () => { for (const r of waiting) r(); };
        for (let i = 0; i < 16; i++) ws.emit('message', frame('pty:spawn-shell', { sessionId: `hold-${i}`, projectId: 'p' }));
        ws.send.mockClear();
        ws.emit('message', frame('pty:reattach-shell', { sessionId: 'r' }));
        expect(sent(ws)).toEqual([{ type: 'error', payload: { message: 'busy', code: 'busy', op: 'pty:reattach-shell', sessionId: 'r' } }]);
        release();
      });

      describe.each(['attached', 'detached'] as const)('REST reads of a paired device\'s %s shell (#5474)', (state) => {
        it.each(['same pairing', 'new pairing', 'different device'] as const)('fences /buffer and /shell-busy for %s', async (reader) => {
          try {
            // Saved pairings carry an incarnation even when their certificate is unchanged.
            peers.set(PHONE.fingerprint, freshSavedPairing({ ...PHONE }));
            peers.set(OTHER_PHONE.fingerprint, freshSavedPairing({ ...OTHER_PHONE }));
            const shells = fakeShells();
            vi.mocked(ptyManagerModule.unknownBufferSnapshot).mockReturnValue({ data: '', seq: 777 });
            vi.mocked(ptyManagerModule.isShellBusy).mockImplementation((id) => shells.procs.has(id));
            const { port, token } = await startAndPair();
            // REST presents PHONE; the negative device case owns the shell as OTHER_PHONE.
            const owner = await connectAs(reader === 'different device' ? OTHER_PHONE : PHONE);
            const id = 'pairing-fenced-shell';
            expect(await spawn(owner, { sessionId: id, projectId: 'p' })).toMatchObject({ type: 'pty:spawn-shell:ack' });
            if (state === 'detached') {
              drop(owner);
              expect(annexServer._testing.detachedShells.get(id)?.device.incarnation).toEqual(expect.any(String));
            } else {
              expect(annexServer._testing.shellOwners.get(id)).toBe(owner);
            }
            if (reader === 'new pairing') {
              // Replace only the saved pairing, preserving BOTH fingerprint and certificate pin.
              peers.set(PHONE.fingerprint, freshSavedPairing({ ...PHONE }));
            }
            vi.mocked(ptyManagerModule.getSerializedBufferSnapshot).mockClear();
            vi.mocked(ptyManagerModule.unknownBufferSnapshot).mockClear();
            vi.mocked(ptyManagerModule.isShellBusy).mockClear();

            const buffer = await request(port, 'GET', `/api/v1/agents/${id}/buffer`, undefined, authHeaders(token));
            const busy = await request(port, 'GET', `/api/v1/agents/${id}/shell-busy`, undefined, authHeaders(token));
            const allowed = reader === 'same pairing';
            expect(buffer).toEqual({ status: 200, body: allowed ? AUTH_PROMPT : '' });
            expect({ status: busy.status, body: JSON.parse(busy.body) }).toEqual({ status: 200, body: { busy: allowed } });
            if (allowed) {
              expect(ptyManagerModule.getSerializedBufferSnapshot).toHaveBeenCalledWith(id, expect.objectContaining({ maxEncodedBytes: expect.any(Number) }));
              expect(ptyManagerModule.unknownBufferSnapshot).not.toHaveBeenCalled();
              expect(ptyManagerModule.isShellBusy).toHaveBeenCalledWith(id);
            } else {
              expect(ptyManagerModule.getSerializedBufferSnapshot).not.toHaveBeenCalled();
              expect(ptyManagerModule.unknownBufferSnapshot).toHaveBeenCalledOnce();
              expect(ptyManagerModule.isShellBusy).not.toHaveBeenCalled();
            }
          } finally {
            // Stop before resetting the PTY leaf so detached timers and claims are cleaned too.
            annexServer.stop();
            vi.mocked(ptyManagerModule.spawnShell).mockReset();
            vi.mocked(ptyManagerModule.isRunning).mockReset();
            vi.mocked(ptyManagerModule.killShell).mockReset();
            vi.mocked(ptyManagerModule.getShellCwd).mockReset();
            vi.mocked(ptyManagerModule.write).mockReset();
            vi.mocked(ptyManagerModule.getSerializedBufferSnapshot).mockReset();
            vi.mocked(ptyManagerModule.unknownBufferSnapshot).mockReset();
            vi.mocked(ptyManagerModule.isShellBusy).mockReset();
          }
        });

        it.each(['same pairing', 'new pairing', 'new pairing after claim removal', 'different owner', 'revoked'] as const)('rechecks a held /buffer read for %s', async (change) => {
          let release: (() => void) | undefined;
          let pending: ReturnType<typeof request> | undefined;
          let restoreClaim: (() => void) | undefined;
          try {
            peers.set(PHONE.fingerprint, freshSavedPairing({ ...PHONE }));
            peers.set(OTHER_PHONE.fingerprint, freshSavedPairing({ ...OTHER_PHONE }));
            const shells = fakeShells();
            vi.mocked(ptyManagerModule.unknownBufferSnapshot).mockReturnValue({ data: '', seq: 777 });
            const { port, token } = await startAndPair();
            const owner = await connectAs(PHONE);
            const nextOwner = change === 'different owner' ? await connectAs(OTHER_PHONE) : undefined;
            const id = 'held-pairing-shell';
            expect(await spawn(owner, { sessionId: id, projectId: 'p' })).toMatchObject({ type: 'pty:spawn-shell:ack' });
            if (state === 'detached') {
              drop(owner);
              expect(annexServer._testing.detachedShells.has(id)).toBe(true);
            } else {
              expect(annexServer._testing.shellOwners.get(id)).toBe(owner);
            }
            vi.mocked(ptyManagerModule.getSerializedBufferSnapshot).mockClear();
            vi.mocked(ptyManagerModule.unknownBufferSnapshot).mockClear();
            release = shells.hold();
            pending = request(port, 'GET', `/api/v1/agents/${id}/buffer`, undefined, authHeaders(token));
            await vi.waitFor(() => expect(ptyManagerModule.getSerializedBufferSnapshot).toHaveBeenCalledWith(id, expect.objectContaining({ maxEncodedBytes: expect.any(Number) })));

            if (change === 'new pairing' || change === 'new pairing after claim removal') {
              // A new incarnation with exactly the same fingerprint AND certificate pin.
              peers.set(PHONE.fingerprint, freshSavedPairing({ ...PHONE }));
            }
            if (change === 'new pairing after claim removal' || nextOwner) {
              // Keep the queued screen available even after its old ownership claim is gone.
              const detached = annexServer._testing.detachedShells.get(id);
              if (detached) clearTimeout(detached.timer);
              annexServer._testing.detachedShells.delete(id);
              annexServer._testing.shellOwners.delete(id);
              if (nextOwner) annexServer._testing.shellOwners.set(id, nextOwner as never);
              else restoreClaim = () => { annexServer._testing.shellOwners.set(id, owner as never); };
            }
            if (change === 'revoked') peers.delete(PHONE.fingerprint);
            expect(shells.procs.get(id)?.screen).toBe(AUTH_PROMPT);
            release();
            const buffer = await pending;
            if (change === 'revoked') {
              // Explicit revocation still precedes the opaque unknown-terminal response.
              expect([401, 403]).toContain(buffer.status);
              expect(buffer.body).not.toContain(AUTH_PROMPT);
              expect(ptyManagerModule.unknownBufferSnapshot).not.toHaveBeenCalled();
            } else {
              const allowed = change === 'same pairing';
              expect(buffer).toEqual({ status: 200, body: allowed ? AUTH_PROMPT : '' });
              if (allowed) expect(ptyManagerModule.unknownBufferSnapshot).not.toHaveBeenCalled();
              else expect(ptyManagerModule.unknownBufferSnapshot).toHaveBeenCalledOnce();
            }
          } finally {
            release?.();
            if (pending) await pending.catch(() => undefined);
            // Let stop remove the reservation too, even when the test retired its public claim.
            restoreClaim?.();
            annexServer.stop();
            vi.mocked(ptyManagerModule.spawnShell).mockReset();
            vi.mocked(ptyManagerModule.isRunning).mockReset();
            vi.mocked(ptyManagerModule.killShell).mockReset();
            vi.mocked(ptyManagerModule.getShellCwd).mockReset();
            vi.mocked(ptyManagerModule.write).mockReset();
            vi.mocked(ptyManagerModule.getSerializedBufferSnapshot).mockReset();
            vi.mocked(ptyManagerModule.unknownBufferSnapshot).mockReset();
          }
        });
      });

      it('SECURITY: the buffer route serves no other device\'s shell, answering as for an unknown id (R1)', async () => {
        const shells = fakeShells();
        // An unknown id's answer as the real pty-manager gives it: nothing, at the output high water.
        const unknown = () => ({ data: '', seq: 777 });
        const realSnapshot = vi.mocked(ptyManagerModule.getSerializedBufferSnapshot).getMockImplementation()!;
        vi.mocked(ptyManagerModule.getSerializedBufferSnapshot).mockImplementation(async (id, limit) => (shells.procs.has(id) ? realSnapshot(id, limit) : unknown()));
        vi.mocked(ptyManagerModule.unknownBufferSnapshot).mockImplementation(unknown);
        const { port, token } = await startAndPair();
        const read = async (id: string) => {
          const res = await new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
            https.get({ hostname: '127.0.0.1', port, ...suiteCredentials(), rejectUnauthorized: false, agent: false, path: `/api/v1/agents/${id}/buffer`, headers: authHeaders(token) }, (r) => {
              let body = '';
              r.on('data', (c) => { body += c; });
              r.on('end', () => resolve({ status: r.statusCode!, headers: r.headers, body }));
            }).on('error', reject);
          });
          const { date: _date, ...headers } = res.headers;
          return { status: res.status, headers, body: res.body };
        };
        // Every REST request here comes from TEST_CONTROLLER (PHONE). The shells belong to OTHER_PHONE.
        const other = await connectAs(OTHER_PHONE);
        await spawn(other, { sessionId: 'other-live', projectId: 'p' });
        const leaving = await connectAs(OTHER_PHONE);
        await spawn(leaving, { sessionId: 'other-detached', projectId: 'p' });
        drop(leaving);
        shells.print('other-detached', 'secret typed while away');
        shells.procs.set('desk-term', { pid: 9, screen: 'desktop secret', seq: 14, inputs: [], cwd: '/project' });
        shells.procs.set('agent-pty', { pid: 10, screen: 'agent screen', seq: 12, inputs: [], cwd: '' });
        vi.mocked(ptyManagerModule.getShellCwd).mockImplementation((id) => (id === 'agent-pty' ? undefined : shells.procs.get(id)?.cwd));

        const expected = await read('never-existed');
        expect(expected).toMatchObject({ status: 200, body: '' });
        vi.mocked(ptyManagerModule.getSerializedBufferSnapshot).mockClear();
        for (const id of ['other-live', 'other-detached']) expect(await read(id)).toEqual(expected);
        expect(ptyManagerModule.getSerializedBufferSnapshot).not.toHaveBeenCalled();
        // An agent's terminal is still served, and so is a desktop terminal: every controller already gets its
        // output as broadcast pty:data and may type into it, and a desktop controller redraws it from here.
        expect(await read('agent-pty')).toMatchObject({ status: 200, body: 'agent screen' });
        expect(await read('desk-term')).toMatchObject({ status: 200, body: 'desktop secret' });
        // So is a device's own shell, attached or detached: a desktop controller redraws its remote terminal from it.
        const mine = await connectAs(PHONE);
        await spawn(mine, { sessionId: 'mine', projectId: 'p' });
        expect(await read('mine')).toMatchObject({ status: 200, body: AUTH_PROMPT });
        drop(mine);
        expect(await read('mine')).toMatchObject({ status: 200, body: AUTH_PROMPT });
      });

      it('reports whether a shell is running a command, to whoever may read it (#4669)', async () => {
        const shells = fakeShells();
        vi.mocked(ptyManagerModule.isShellBusy).mockImplementation((id) => shells.procs.has(id) && id !== 'idle');
        const { port, token } = await startAndPair();
        const read = async (id: string) => {
          const res = await request(port, 'GET', `/api/v1/agents/${encodeURIComponent(id)}/shell-busy`, undefined, authHeaders(token));
          return { status: res.status, body: JSON.parse(res.body) };
        };
        const mine = await connectAs(PHONE);
        await spawn(mine, { sessionId: 'plugin:terminal:running', projectId: 'p' });
        await spawn(mine, { sessionId: 'idle', projectId: 'p' });
        const other = await connectAs(OTHER_PHONE);
        await spawn(other, { sessionId: 'other-live', projectId: 'p' });
        const leaving = await connectAs(OTHER_PHONE);
        await spawn(leaving, { sessionId: 'other-detached', projectId: 'p' });
        drop(leaving);

        expect(await read('plugin:terminal:running')).toEqual({ status: 200, body: { busy: true } });
        expect(await read('idle')).toEqual({ status: 200, body: { busy: false } });
        vi.mocked(ptyManagerModule.isShellBusy).mockClear();
        // Another device's shell, attached or detached, reads as an id with no terminal.
        for (const id of ['other-live', 'other-detached']) expect(await read(id)).toEqual({ status: 200, body: { busy: false } });
        expect(ptyManagerModule.isShellBusy).not.toHaveBeenCalled();
        expect(await read('never-existed')).toEqual({ status: 200, body: { busy: false } });
        drop(mine);
        expect(await read('plugin:terminal:running')).toEqual({ status: 200, body: { busy: true } });

        peers.delete(PHONE.fingerprint);
        vi.mocked(ptyManagerModule.isShellBusy).mockClear();
        expect((await request(port, 'GET', '/api/v1/agents/idle/shell-busy', undefined, authHeaders(token))).status).not.toBe(200);
        expect(ptyManagerModule.isShellBusy).not.toHaveBeenCalled();
      });

      it('ends a detached shell on the heartbeat once its device is no longer allowed, with no revoke or close', async () => {
        const shells = fakeShells();
        await startAndPair();
        const mine = await connectAs(PHONE);
        await spawn(mine, { sessionId: 'mine', projectId: 'p' });
        const theirs = await connectAs(OTHER_PHONE);
        await spawn(theirs, { sessionId: 'theirs', projectId: 'p' });
        drop(mine);
        drop(theirs);
        annexServer._testing.endUnauthorizedDetachedShells();
        expect([...annexServer._testing.detachedShells.keys()].sort()).toEqual(['mine', 'theirs']);
        // The pairing record changes under it (here its pinned certificate), without revokePeer or a socket close.
        peers.set(PHONE.fingerprint, { ...PHONE, tlsCertificateFingerprint: 'RE:PI:NN:ED' });
        annexServer._testing.endUnauthorizedDetachedShells();
        expect(shells.procs.has('mine')).toBe(false);
        expect(annexServer._testing.detachedShells.has('mine')).toBe(false);
        expect(shells.procs.has('theirs')).toBe(true);
      });

      it('never treats two unknown pins as the same device', () => {
        const { sameDevice } = annexServer._testing;
        expect(sameDevice({ fingerprint: 'f', pin: 'p' }, { fingerprint: 'f', pin: 'p' })).toBe(true);
        expect(sameDevice({ fingerprint: 'f', pin: undefined }, { fingerprint: 'f', pin: undefined })).toBe(false);
        expect(sameDevice({ fingerprint: 'f', pin: '' }, { fingerprint: 'f', pin: '' })).toBe(false);
        expect(sameDevice({ fingerprint: 'f', pin: 'p' }, { fingerprint: 'f', pin: undefined })).toBe(false);
        expect(sameDevice({ fingerprint: '', pin: 'p' }, { fingerprint: '', pin: 'p' })).toBe(false);
        expect(sameDevice(null, null)).toBe(false);
      });

      it('a pinless socket never takes a pinless record\'s shell', async () => {
        const shells = fakeShells();
        await startAndPair();
        const a = await connectAs(PHONE);
        await spawn(a, { sessionId: 'pinless', projectId: 'p' });
        drop(a);
        // Its record says no pin: a socket with no pin must not match it.
        annexServer._testing.detachedShells.get('pinless')!.device.pin = undefined;
        const b = await connectAs(PHONE);
        annexServer._testing.wsPeerPins.delete(b as never);
        b.send.mockClear();
        b.emit('message', frame('pty:reattach-shell', { sessionId: 'pinless' }));
        for (let i = 0; i < 16; i++) await Promise.resolve();
        expect(sent(b).some((f) => f.type === 'pty:reattach-shell:ack')).toBe(false);
        expect(annexServer._testing.detachedShells.has('pinless')).toBe(true);
        expect(annexServer._testing.shellOwners.has('pinless')).toBe(false);
        expect(shells.procs.has('pinless')).toBe(true);
      });

      it('a throwing detached-shell sweep never skips a client heartbeat deadline', async () => {
        fakeShells();
        const intervals = vi.spyOn(globalThis, 'setInterval');
        try {
          await startAndPair();
          // Capture the sweep before any client is admitted. It remains a separate every().
          const sweep = intervals.mock.calls.find((c) => c[1] === annexServer._testing.SERVER_HEARTBEAT_INTERVAL_MS)![0] as () => void;
          const a = await connectAs(PHONE);
          await spawn(a, { sessionId: 'swept', projectId: 'p' });
          drop(a);
          const { EventEmitter } = await import('events');
          vi.useFakeTimers();
          const dead = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: vi.fn(), close: vi.fn(), terminate: vi.fn() });
          annexServer._testing.wsAuthTypes.set(dead as never, 'mtls');
          annexServer._testing.registerPeerSocket(dead as never, PHONE.fingerprint, PHONE.tlsCertificateFingerprint);
          annexServer._testing.wss!.emit('connection', dead);
          await vi.advanceTimersByTimeAsync(0);
          const { tel } = await import('../telemetry/facade');
          const exception = vi.spyOn(tel, 'exception');
          vi.mocked(annexPeers.getPeer).mockImplementation(() => { throw new Error('peer store unreadable'); });
          expect(() => sweep()).not.toThrow();
          expect(appLog).toHaveBeenCalledWith('core:annex', 'error', 'Ending unauthorized detached shells failed', expect.any(Object));
          expect(exception).toHaveBeenCalledWith(expect.objectContaining({ message: 'annex_detached_shell_sweep_failed', stack: undefined }), { origin: 'main', handled: true });
          vi.advanceTimersByTime(30_000);
          expect(dead.ping).toHaveBeenCalledOnce();
          expect(dead.terminate).not.toHaveBeenCalled();
          expect(() => sweep()).not.toThrow();
          vi.advanceTimersByTime(30_000);
          expect(dead.terminate).toHaveBeenCalledOnce();
        } finally { annexServer.stop(); vi.useRealTimers(); intervals.mockRestore(); }
      });

      it('caps tombstones per device: one device\'s churn never evicts another\'s', () => {
        const { addShellTombstone, shellTombstones, MAX_SHELL_TOMBSTONES_PER_DEVICE: cap } = annexServer._testing;
        const phone = { fingerprint: PHONE.fingerprint, pin: PHONE.tlsCertificateFingerprint };
        const other = { fingerprint: OTHER_PHONE.fingerprint, pin: OTHER_PHONE.tlsCertificateFingerprint };
        const now = Date.now();
        addShellTombstone('kept', { device: phone, code: 'session_expired', at: now });
        for (let i = 0; i < cap + 50; i++) addShellTombstone(`churn-${i}`, { device: other, code: 'session_expired', at: now });
        const count = (fp: string) => [...shellTombstones.values()].filter((t) => t.device.fingerprint === fp).length;
        expect(count(other.fingerprint)).toBe(cap);
        expect(shellTombstones.has(`${phone.fingerprint}\nkept`)).toBe(true);
        // The other device kept its newest.
        expect(shellTombstones.has(`${other.fingerprint}\nchurn-${cap + 49}`)).toBe(true);
        expect(shellTombstones.has(`${other.fingerprint}\nchurn-0`)).toBe(false);
        // Past their hour they go, whoever adds next.
        addShellTombstone('later', { device: other, code: 'session_expired', at: now + 60 * 60_000 });
        expect(shellTombstones.has(`${phone.fingerprint}\nkept`)).toBe(false);
      });

      it('every reattach error has message === code, a stable code and the sessionId', async () => {
        const shells = fakeShells();
        await startAndPair();
        const errors: Array<{ type: string; payload: Record<string, unknown> }> = [];
        const a = await connectAs(PHONE);
        for (let i = 0; i < 4; i++) await spawn(a, { sessionId: `s${i}`, projectId: 'p' });
        drop(a);
        const b = await connectAs(PHONE);
        errors.push(await reattach(b, { sessionId: 'x'.repeat(129) }));
        errors.push(await reattach(b, { sessionId: 'nope' }));
        annexServer._testing.shellTombstones.set(`${PHONE.fingerprint}\ngone`, { device: { fingerprint: PHONE.fingerprint, pin: PHONE.tlsCertificateFingerprint }, code: 'session_expired', at: Date.now() });
        annexServer._testing.shellTombstones.set(`${PHONE.fingerprint}\nended`, { device: { fingerprint: PHONE.fingerprint, pin: PHONE.tlsCertificateFingerprint }, code: 'session_exited', exitCode: 1, at: Date.now() });
        errors.push(await reattach(b, { sessionId: 'gone' }));
        errors.push(await reattach(b, { sessionId: 'ended' }));
        // P holds 4 live beside 4 detached; then Q's 4 detach too, and P is over the device's cap.
        const p = await connectAs(PHONE);
        for (let i = 0; i < 4; i++) expect(await spawn(p, { sessionId: `p${i}`, projectId: 'p' })).toMatchObject({ type: 'pty:spawn-shell:ack' });
        const q = await connectAs(PHONE);
        for (let i = 0; i < 4; i++) expect(await spawn(q, { sessionId: `q${i}`, projectId: 'p' })).toMatchObject({ type: 'pty:spawn-shell:ack' });
        drop(q);
        errors.push(await reattach(p, { sessionId: 's0' }));
        vi.mocked(ptyManagerModule.getSerializedBufferSnapshot).mockResolvedValueOnce({ data: 'x'.repeat(9 * 1024 * 1024), seq: 1 });
        errors.push(await reattach(b, { sessionId: 's1' }));
        vi.mocked(ptyManagerModule.getSerializedBufferSnapshot).mockRejectedValueOnce(new Error('boom'));
        errors.push(await reattach(b, { sessionId: 's1' }));
        const c = await connectAs(PHONE);
        const release = shells.hold();
        b.emit('message', frame('pty:reattach-shell', { sessionId: 's2' }));
        c.emit('message', frame('pty:reattach-shell', { sessionId: 's2' }));
        await vi.waitFor(() => expect(ptyManagerModule.getSerializedBufferSnapshot).toHaveBeenCalledTimes(4));
        b.send.mockClear();
        release();
        await vi.waitFor(() => expect(b.send).toHaveBeenCalled());
        errors.push(sent(b).at(-1));
        // Revoked after its claim (an unpaired socket's frames are refused before any handler runs).
        const releaseAgain = shells.hold();
        c.send.mockClear();
        c.emit('message', frame('pty:reattach-shell', { sessionId: 's3' }));
        await vi.waitFor(() => expect(ptyManagerModule.getSerializedBufferSnapshot).toHaveBeenCalledTimes(5));
        peers.delete(PHONE.fingerprint);
        releaseAgain();
        await vi.waitFor(() => expect(sent(c).some((f) => f.payload?.op === 'pty:reattach-shell')).toBe(true));
        errors.push(sent(c).find((f) => f.payload?.op === 'pty:reattach-shell'));

        expect(errors.map((e) => e.payload.code)).toEqual([
          'invalid_session_id', 'session_not_found', 'session_expired', 'session_exited', 'too_many_shells',
          'terminal_unavailable', 'internal_error', 'session_in_use', 'authorization_revoked',
        ]);
        for (const e of errors) {
          expect(e.type).toBe('error');
          expect(e.payload.op).toBe('pty:reattach-shell');
          expect(e.payload.message).toBe(e.payload.code);
          expect(e.payload.code).toMatch(/^[a-z_]+$/);
          expect(typeof e.payload.sessionId).toBe('string');
        }
        expect(shells.procs.has('nope')).toBe(false);
      });
    });
  });
});
