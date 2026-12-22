/**
 * Annex server snapshot and agent status content: activity times, project pins
 * and idle state, finished quick agents, durable agent fields, icons, execution
 * mode, plugins and terminal replay metadata, with the small heartbeat, refresh
 * and safeSend checks. Split from annex-server.test.ts (#4519), whose mocks it shares.
 *
 * The shared fixture's listDurable answers synchronously, unlike the app's: its
 * cached lookups call .find and .some on the answer. durableRows type-checks the
 * rows and adapts only the return type. Mock returns still marked `as any` are as
 * they were there.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
// Keep first: registers the shared mocks before any other import loads.
import { deletePatchCommandFixture, suiteTls } from './__fixtures__/annex-server-parent-mocks';
import { app } from 'electron';
import { EventEmitter } from 'events';
import http from 'http';
import https from 'https';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { beginProviderAttempt, noteProviderRecovery } from './provider-recovery';
import { terminalPromptState } from './terminal-prompt-state';
import * as projectStateStore from './project-state-store';
import * as finishedQuickStore from './finished-quick-agents-store';
import * as annexServer from './annex-server';
import * as annexSettings from './annex-settings';
import * as annexTls from './annex-tls';
import { TEST_CONTROLLER, authHeaders, createAnnexServerTestHarness } from './__fixtures__/annex-server-harness';
import * as annexEventBus from './annex-event-bus';
import * as projectStore from './project-store';
import * as agentConfigModule from './agent-config';
import type { DurableAgentConfig } from '../../shared/types';
import * as ptyManagerModule from './pty-manager';
import * as agentSystem from './agent-system';
import * as _eventReplay from './annex-event-replay';
import * as permissionQueue from './annex-permission-queue';
import * as pluginManifestRegistry from './plugin-manifest-registry';
import * as pluginStorage from './plugin-storage';

const { suiteCredentials, request, startAndPair, waitForListeners } = createAnnexServerTestHarness({
  annexServer,
  annexSettings,
  annexTls,
});
suiteTls.credentials = suiteCredentials;

/** Checked rows for the shared fixture's synchronous listDurable. */
const durableRows = (rows: DurableAgentConfig[]) => rows as unknown as ReturnType<typeof agentConfigModule.listDurable>;

describe('annex-server', () => {
  // The app always has userData. The electron mock's folder is never created: in
  // annex-server.test.ts, these cases ran after ones that made it.
  beforeAll(() => { fs.mkdirSync(app.getPath('userData'), { recursive: true }); });

  beforeEach(() => {
    deletePatchCommandFixture.enabled = false;
  });

  afterEach(() => {
    annexServer.stop();
    permissionQueue.reset(); // Test isolation; transport shutdown deliberately preserves live requests.
    annexServer._testing.setPinReusable(false);
  });

  describe('lastActivityAt (#go-device-readiness)', () => {
    const NOW = 1_800_000_000_000;

    beforeEach(async () => {
      vi.mocked(pluginManifestRegistry.listAllManifests).mockReturnValue([]);
      const { groupProjectRegistry } = await import('./group-project-registry');
      vi.mocked(groupProjectRegistry.list).mockResolvedValue([]);
      const themeService = await import('./theme-service');
      vi.mocked(themeService.getSettings).mockReturnValue({ themeId: 'catppuccin-mocha' } as any);
      vi.mocked(projectStore.list).mockReturnValue([{ id: 'proj_1', name: 'test', path: '/tmp/test' }] as any);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue([
        { id: 'durable_1', name: 'agent-1', color: 'indigo', createdAt: '2025-01-01T00:00:00.000Z' },
      ] as any);
    });

    async function snapshotAgents() {
      const { agents, quickAgents } = await annexServer._testing.buildSnapshot();
      // The declared rows are unknown, and quickAgents isn't declared; these cases read row fields.
      return { agents: agents as Record<string, any[]>, quickAgents: quickAgents as Record<string, any[]> };
    }

    it('#3998 retains safe provider status on an already admitted durable agent', async () => {
      // Recovery survives server restarts by design. Do not seed the shared
      // durable_1 fixture used by later tests that expect no recovery history.
      const id = 'durable_provider_recovery_fixture';
      const [config] = await agentConfigModule.listDurable('/tmp/test');
      vi.mocked(agentConfigModule.listDurable).mockReturnValue(durableRows([{ ...config, id }]));
      const attempt = beginProviderAttempt(id, 'claude-code'); noteProviderRecovery(id, attempt, 'login_required');
      const agent = (await snapshotAgents()).agents.proj_1[0];
      expect(agent.id).toBe(id);
      expect(agent.providerRecovery).toMatchObject({ version: 1, attemptId: attempt, providerId: 'claude-code', state: 'login_required' });
      expect(Object.keys(agent.providerRecovery).sort()).toEqual(['attemptId', 'observedAt', 'providerId', 'state', 'version']);
    });

    it('carries terminal input state and kind in snapshots and live status without changing the legacy enum', async () => {
      vi.mocked(ptyManagerModule.isRunning).mockReturnValue(true);
      const prompt = terminalPromptState.observe('durable_1', 'codex-cli', 'Sign in with ChatGPT');
      try {
        const snapshot = await annexServer._testing.buildSnapshot() as any;
        expect(snapshot.protocolVersion).toBe(2);
        expect(snapshot.agentsMeta.durable_1.detailedStatus).toMatchObject({
          state: 'needs_permission', terminalPrompt: { state: 'waiting_input', kind: 'login', label: 'Sign in required in terminal' },
        });
        await startAndPair();
        const since = _eventReplay.pushEvent('test:marker', null);
        vi.mocked(annexEventBus.onHookEvent).mock.calls.at(-1)![0]('durable_1', {
          kind: 'notification', timestamp: prompt!.timestamp, terminalPrompt: prompt!.terminalPrompt,
        });
        const events = _eventReplay.getEventsSince(since)!;
        expect(events.find((e) => e.type === 'agent:status')?.payload).toMatchObject({
          agentId: 'durable_1', status: 'running', detailedStatus: snapshot.agentsMeta.durable_1.detailedStatus,
        });
        expect(events.find((e) => e.type === 'hook:event')?.payload).toMatchObject({ detailedStatus: snapshot.agentsMeta.durable_1.detailedStatus });
      } finally { terminalPromptState.clear('durable_1'); }
    });

    it.each([['idle', 'Idle'], ['working', 'Working']] as const)('sends a controller %s read from the screen, as a status change (#4634)', async (terminalState, message) => {
      vi.mocked(ptyManagerModule.isRunning).mockReturnValue(true);
      await startAndPair();
      const since = _eventReplay.pushEvent('test:marker', null);
      vi.mocked(annexEventBus.onHookEvent).mock.calls.at(-1)![0]('durable_1', { kind: 'notification', terminalState, timestamp: Date.now() });
      const events = _eventReplay.getEventsSince(since)!;
      expect(events.find((e) => e.type === 'agent:status')?.payload).toMatchObject({
        agentId: 'durable_1', status: 'running', detailedStatus: { state: terminalState, message },
      });
    });

    it('falls back to the creation time, then reports the latest recorded activity', async () => {
      expect((await snapshotAgents()).agents.proj_1[0].lastActivityAt).toBe(Date.parse('2025-01-01T00:00:00.000Z'));
      annexServer._testing.noteAgentActivity('durable_1', NOW);
      // An older event never moves it backwards.
      annexServer._testing.noteAgentActivity('durable_1', NOW - 5_000);
      expect((await snapshotAgents()).agents.proj_1[0].lastActivityAt).toBe(NOW);
    });

    it('records chat events, hook status changes and spawns from the event subscriptions', async () => {
      const { onAgentSpawned, onHookEvent } = annexEventBus;
      await startAndPair();
      const hookListener = vi.mocked(onHookEvent).mock.calls.at(-1)![0];
      const spawnListener = vi.mocked(onAgentSpawned).mock.calls.at(-1)![0];
      vi.spyOn(Date, 'now').mockReturnValue(NOW);
      hookListener('durable_1', { kind: 'pre_tool', toolName: 'Bash', timestamp: NOW } as any);
      expect(annexServer._testing.agentLastActivity.get('durable_1')).toBe(NOW);
      vi.mocked(Date.now).mockReturnValue(NOW + 1_000);
      spawnListener('quick_x', 'quick', 'proj_1', {} as any);
      expect(annexServer._testing.agentLastActivity.get('quick_x')).toBe(NOW + 1_000);
      vi.mocked(Date.now).mockRestore();
    });

    it('is on quick agents in the snapshot, from their spawn time', async () => {
      annexServer._testing.trackedQuickAgents.set('quick_1', {
        id: 'quick_1', name: 'swift-fox', kind: 'quick', status: 'running', prompt: 'p', model: null, orchestrator: null,
        freeAgentMode: false, parentAgentId: null, projectId: 'proj_1', spawnedAt: NOW,
      });
      try {
        expect((await snapshotAgents()).quickAgents.proj_1[0].lastActivityAt).toBe(NOW);
      } finally {
        annexServer._testing.trackedQuickAgents.delete('quick_1');
      }
    });

    it('is in the REST agents response', async () => {
      const { port, token } = await startAndPair();
      annexServer._testing.noteAgentActivity('durable_1', NOW);
      const res = await request(port, 'GET', '/api/v1/projects/proj_1/agents', undefined, authHeaders(token));
      expect(JSON.parse(res.body)[0].lastActivityAt).toBe(NOW);
    });

    it('sends a durable agent emoji, or null when it has none (#2456)', async () => {
      vi.mocked(agentConfigModule.listDurable).mockReturnValue([
        { id: 'durable_1', name: 'agent-1', color: 'indigo', emoji: '🦊', createdAt: '2025-01-01T00:00:00.000Z' },
        { id: 'durable_2', name: 'agent-2', color: 'teal', createdAt: '2025-01-01T00:00:00.000Z' },
      ] as any);
      const [withEmoji, without] = (await snapshotAgents()).agents.proj_1;
      expect(withEmoji.emoji).toBe('🦊');
      expect(without.emoji).toBeNull();
    });

    it('sends the gray colour the desktop draws quick agents with (#2456)', async () => {
      annexServer._testing.trackedQuickAgents.set('quick_1', {
        id: 'quick_1', name: 'swift-fox', kind: 'quick', status: 'running', prompt: 'p', model: null, orchestrator: null,
        freeAgentMode: false, parentAgentId: 'durable_1', projectId: 'proj_1', spawnedAt: NOW,
      });
      try {
        expect((await snapshotAgents()).quickAgents.proj_1[0].color).toBe('gray');
      } finally {
        annexServer._testing.trackedQuickAgents.delete('quick_1');
      }
    });
  });

  describe('project pins, marks and idle state (#2458)', () => {
    const DAY = 24 * 60 * 60 * 1000;
    const NOW = 1_800_000_000_000;
    const base = { version: 1 as const, epoch: 'e', commandId: 'c' };
    const setState = (projectStateStore as unknown as { setForTests: (s: object) => void }).setForTests;

    beforeEach(async () => {
      vi.mocked(pluginManifestRegistry.listAllManifests).mockReturnValue([]);
      const { groupProjectRegistry } = await import('./group-project-registry');
      vi.mocked(groupProjectRegistry.list).mockResolvedValue([]);
      const themeService = await import('./theme-service');
      vi.mocked(themeService.getSettings).mockReturnValue({ themeId: 'catppuccin-mocha' } as any);
      vi.mocked(projectStore.list).mockReturnValue([
        { id: 'p_pinned', name: 'a', path: '/a' }, { id: 'p_old', name: 'b', path: '/b' },
        { id: 'p_marked', name: 'c', path: '/c' }, { id: 'p_busy', name: 'd', path: '/d' }, { id: 'p_new', name: 'e', path: '/e' },
      ] as any);
      vi.mocked(agentConfigModule.listDurable).mockImplementation(async (projectPath: string) =>
        (projectPath === '/d' ? [{ id: 'busy_agent', name: 'busy', color: 'indigo', createdAt: '2025-01-01' }] : []) as any);
      vi.mocked(ptyManagerModule.isRunning).mockImplementation((id: string) => id === 'busy_agent');
      vi.mocked(projectStateStore.isProjectStateReady).mockReturnValue(true);
      setState({
        pinnedProjectIds: ['p_pinned'], inactiveProjectIds: ['p_marked'],
        projectActivity: { p_pinned: NOW - 30 * DAY, p_old: NOW - 8 * DAY, p_marked: NOW, p_busy: NOW - 30 * DAY },
        idleDays: 7,
      });
      vi.spyOn(Date, 'now').mockReturnValue(NOW);
    });
    afterEach(() => {
      vi.mocked(Date.now).mockRestore();
      vi.mocked(projectStateStore.isProjectStateReady).mockReturnValue(false);
      vi.mocked(ptyManagerModule.isRunning).mockReset();
    });

    it('sends each project\'s state, with idle worked out by the desktop\'s rule, and idleDays', async () => {
      const snapshot = await annexServer._testing.buildSnapshot();
      expect(snapshot.idleDays).toBe(7);
      expect(snapshot.projectState).toEqual({
        p_pinned: { lastActivityAt: NOW - 30 * DAY, pinned: true, inactive: false, idle: false },
        p_old: { lastActivityAt: NOW - 8 * DAY, pinned: false, inactive: false, idle: true },
        p_marked: { lastActivityAt: NOW, pinned: false, inactive: true, idle: true },
        // An agent running keeps it out of the idle section.
        p_busy: { lastActivityAt: NOW - 30 * DAY, pinned: false, inactive: false, idle: false },
        p_new: { lastActivityAt: null, pinned: false, inactive: false, idle: false },
      });
    });

    it('leaves the fields out until the state has moved into main', async () => {
      vi.mocked(projectStateStore.isProjectStateReady).mockReturnValue(false);
      const snapshot = await annexServer._testing.buildSnapshot() as Record<string, unknown>;
      expect(snapshot).not.toHaveProperty('projectState');
      expect(snapshot).not.toHaveProperty('idleDays');
    });

    it('pins and unpins from a phone', async () => {
      const { runMobileCommand } = annexServer._testing;
      expect(await runMobileCommand({ ...base, type: 'project.setPinned', projectId: 'p_old', pinned: true }, vi.fn(), TEST_CONTROLLER.fingerprint))
        .toEqual({ projectId: 'p_old', lastActivityAt: NOW - 8 * DAY, pinned: true, inactive: false, idle: false });
      expect(await runMobileCommand({ ...base, type: 'project.setPinned', projectId: 'p_pinned', pinned: false }, vi.fn(), TEST_CONTROLLER.fingerprint))
        .toMatchObject({ projectId: 'p_pinned', pinned: false, idle: true });
    });

    it('marks inactive and active with the desktop\'s rules', async () => {
      const { runMobileCommand } = annexServer._testing;
      expect(await runMobileCommand({ ...base, type: 'project.setInactive', projectId: 'p_new', inactive: true }, vi.fn(), TEST_CONTROLLER.fingerprint))
        .toMatchObject({ inactive: true, idle: true });
      // A pinned project can't be marked inactive.
      await expect(runMobileCommand({ ...base, type: 'project.setInactive', projectId: 'p_pinned', inactive: true }, vi.fn(), TEST_CONTROLLER.fingerprint))
        .rejects.toMatchObject({ code: 'project_pinned', statusCode: 409 });
      // Marking active is activity now, so an old project stops being idle.
      expect(await runMobileCommand({ ...base, type: 'project.setInactive', projectId: 'p_old', inactive: false }, vi.fn(), TEST_CONTROLLER.fingerprint))
        .toEqual({ projectId: 'p_old', lastActivityAt: NOW, pinned: false, inactive: false, idle: false });
    });

    it('refuses unknown projects, and changes before the state has moved into main', async () => {
      const { runMobileCommand } = annexServer._testing;
      await expect(runMobileCommand({ ...base, type: 'project.setPinned', projectId: 'missing', pinned: true }, vi.fn(), TEST_CONTROLLER.fingerprint))
        .rejects.toMatchObject({ code: 'project_not_found', statusCode: 404 });
      vi.mocked(projectStateStore.isProjectStateReady).mockReturnValue(false);
      await expect(runMobileCommand({ ...base, type: 'project.setPinned', projectId: 'p_old', pinned: true }, vi.fn(), TEST_CONTROLLER.fingerprint))
        .rejects.toMatchObject({ code: 'project_state_unavailable', statusCode: 409 });
      expect(projectStateStore.applyProjectStateChange).not.toHaveBeenCalled();
    });

    it('advertises the projectState capability and both commands', async () => {
      const { port, token } = await startAndPair();
      const capabilities = JSON.parse((await request(port, 'GET', '/api/v1/mobile/capabilities', undefined, authHeaders(token))).body);
      expect(capabilities.projectState).toEqual({ version: 1 });
      expect(capabilities.commands).toEqual(expect.arrayContaining(['project.setPinned', 'project.setInactive']));
    });
  });

  describe('finished quick agents (#2467)', () => {
    const base = { version: 1 as const, epoch: 'e', commandId: 'c' };
    const setLists = (finishedQuickStore as unknown as { setForTests: (s: object) => void }).setForTests;
    const record = (id: string, extra: object = {}) => ({
      id, projectId: 'proj_1', name: `name-${id}`, mission: `do ${id}`, summary: `did ${id}`, filesModified: ['/Users/me/secret.ts'],
      exitCode: 0, completedAt: 1000, transcriptPath: '/tmp/t.jsonl', cwd: '/Users/me/proj', stderrTail: 'boom', costUsd: 1, ...extra,
    });

    beforeEach(async () => {
      vi.mocked(pluginManifestRegistry.listAllManifests).mockReturnValue([]);
      const { groupProjectRegistry } = await import('./group-project-registry');
      vi.mocked(groupProjectRegistry.list).mockResolvedValue([]);
      const themeService = await import('./theme-service');
      vi.mocked(themeService.getSettings).mockReturnValue({ themeId: 'catppuccin-mocha' } as any);
      vi.mocked(projectStore.list).mockReturnValue([{ id: 'proj_1', name: 'a', path: '/a' }, { id: 'proj_2', name: 'b', path: '/b' }] as any);
      vi.mocked(agentConfigModule.listDurable).mockResolvedValue([]);
      vi.mocked(finishedQuickStore.isFinishedQuickAgentsReady).mockReturnValue(true);
      vi.mocked(finishedQuickStore.applyFinishedQuickAgentChange).mockClear();
      setLists({
        proj_1: [
          record('quick_new', { completedAt: 3000, parentAgentId: 'durable_1' }),
          record('quick_old', { completedAt: 2000, exitCode: 137, summary: null, cancelled: true }),
        ],
        gone_project: [record('quick_x')],
      });
    });
    afterEach(() => {
      vi.mocked(finishedQuickStore.isFinishedQuickAgentsReady).mockReturnValue(false);
      setLists({});
    });

    it('sends every project\'s list, newest first, with only the fields the list shows', async () => {
      const snapshot = await annexServer._testing.buildSnapshot();
      expect(snapshot.finishedQuickAgents).toEqual({
        proj_1: [
          { agentId: 'quick_new', name: 'name-quick_new', prompt: 'do quick_new', summary: 'did quick_new', exitCode: 0, finishedAt: 3000, parentAgentId: 'durable_1' },
          { agentId: 'quick_old', name: 'name-quick_old', prompt: 'do quick_old', summary: null, exitCode: 137, finishedAt: 2000, cancelled: true },
        ],
        // A project with nothing finished still gets its (empty) list; a removed project isn't sent.
        proj_2: [],
      });
      // No desktop paths, transcripts or stderr reach a phone.
      expect(JSON.stringify(snapshot.finishedQuickAgents)).not.toMatch(/\/Users|\/tmp|boom|costUsd/);
    });

    it('leaves the field out until the lists have moved into main', async () => {
      vi.mocked(finishedQuickStore.isFinishedQuickAgentsReady).mockReturnValue(false);
      expect(await annexServer._testing.buildSnapshot()).not.toHaveProperty('finishedQuickAgents');
    });

    it('dismisses one from a phone and returns the project\'s list', async () => {
      const { runMobileCommand } = annexServer._testing;
      expect(await runMobileCommand({ ...base, type: 'quick.dismiss', projectId: 'proj_1', agentId: 'quick_new' }, vi.fn(), TEST_CONTROLLER.fingerprint))
        .toEqual({ projectId: 'proj_1', finishedQuickAgents: [expect.objectContaining({ agentId: 'quick_old' })] });
      expect(finishedQuickStore.applyFinishedQuickAgentChange).toHaveBeenCalledWith({ type: 'dismiss', projectId: 'proj_1', agentId: 'quick_new' });
      // Dismissing one that's already gone succeeds.
      expect(await runMobileCommand({ ...base, type: 'quick.dismiss', projectId: 'proj_1', agentId: 'quick_new' }, vi.fn(), TEST_CONTROLLER.fingerprint))
        .toEqual({ projectId: 'proj_1', finishedQuickAgents: [expect.objectContaining({ agentId: 'quick_old' })] });
    });

    it('clears a project\'s list from a phone', async () => {
      const { runMobileCommand } = annexServer._testing;
      expect(await runMobileCommand({ ...base, type: 'quick.clear', projectId: 'proj_1' }, vi.fn(), TEST_CONTROLLER.fingerprint))
        .toEqual({ projectId: 'proj_1', finishedQuickAgents: [] });
      const { finishedQuickAgents } = await annexServer._testing.buildSnapshot();
      const snapshot = { finishedQuickAgents: finishedQuickAgents as Record<string, unknown[]> };
      expect(snapshot.finishedQuickAgents.proj_1).toEqual([]);
    });

    it('refuses unknown projects, and changes before the lists have moved into main', async () => {
      const { runMobileCommand } = annexServer._testing;
      await expect(runMobileCommand({ ...base, type: 'quick.clear', projectId: 'missing' }, vi.fn(), TEST_CONTROLLER.fingerprint))
        .rejects.toMatchObject({ code: 'project_not_found', statusCode: 404 });
      vi.mocked(finishedQuickStore.isFinishedQuickAgentsReady).mockReturnValue(false);
      await expect(runMobileCommand({ ...base, type: 'quick.dismiss', projectId: 'proj_1', agentId: 'quick_new' }, vi.fn(), TEST_CONTROLLER.fingerprint))
        .rejects.toMatchObject({ code: 'finished_quick_agents_unavailable', statusCode: 409 });
      expect(finishedQuickStore.applyFinishedQuickAgentChange).not.toHaveBeenCalled();
    });

    it('advertises the finishedQuickAgents capability and both commands', async () => {
      const { port, token } = await startAndPair();
      const capabilities = JSON.parse((await request(port, 'GET', '/api/v1/mobile/capabilities', undefined, authHeaders(token))).body);
      expect(capabilities.finishedQuickAgents).toEqual({ version: 1 });
      expect(capabilities.commands).toEqual(expect.arrayContaining(['quick.dismiss', 'quick.clear']));
    });
  });

  // -------------------------------------------------------------------------
  // Issue 1: DurableAgent defaults + runtime status
  // -------------------------------------------------------------------------

  describe('durable agent mapping', () => {
    it('includes status and defaults for missing fields in projects/:id/agents', async () => {
      vi.mocked(projectStore.list).mockResolvedValue([
        { id: 'proj_1', name: 'test', path: '/tmp/test' },
      ]);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue(durableRows([
        {
          id: 'durable_1',
          name: 'agent-1',
          color: 'indigo',
          createdAt: '2025-01-01',
          // Deliberately missing: model, branch, freeAgentMode
        },
      ]));

      const { port, token } = await startAndPair();

      const res = await request(port, 'GET', '/api/v1/projects/proj_1/agents', undefined, authHeaders(token));
      expect(res.status).toBe(200);
      const agents = JSON.parse(res.body);
      expect(agents).toHaveLength(1);
      expect(agents[0]).toEqual({
        id: 'durable_1',
        projectId: 'proj_1',
        name: 'agent-1',
        kind: 'durable',
        color: 'indigo',
        emoji: null,
        branch: null,
        model: null,
        orchestrator: null,
        freeAgentMode: false,
        // The saved Access level (#3207): an agent saved before it, with Free Agent Mode off, reads as Ask first.
        access: 'ask',
        icon: null,
        status: 'sleeping',
        detailedStatus: null,
        executionMode: null,
        hasSession: false,
        // No activity since the server started: when the agent was created.
        lastActivityAt: Date.parse('2025-01-01'),
        // The defaults when the agent and its persona set no orchestration policy (#2228).
        orchestration: { orchestrate: false, access: 'same', control: 'hands-off', maxHelpers: 5 },
      });
    });

    it('says whether each agent\'s CLI session history can be read, from the provider descriptor', async () => {
      vi.mocked(projectStore.list).mockResolvedValue([
        { id: 'proj_1', name: 'test', path: '/tmp/test' },
      ] as Awaited<ReturnType<typeof projectStore.list>>);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue([
        { id: 'durable_claude', name: 'c', color: 'indigo', createdAt: '2025-01-01', orchestrator: 'claude-code' },
        { id: 'durable_agy', name: 'a', color: 'indigo', createdAt: '2025-01-01', orchestrator: 'antigravity-cli' },
        { id: 'durable_unset', name: 'u', color: 'indigo', createdAt: '2025-01-01' },
        { id: 'durable_other', name: 'o', color: 'indigo', createdAt: '2025-01-01', orchestrator: 'some-plugin-cli' },
      ] as any);

      const { port, token } = await startAndPair();

      const res = await request(port, 'GET', '/api/v1/projects/proj_1/agents', undefined, authHeaders(token));
      expect(res.status).toBe(200);
      const byId = Object.fromEntries(JSON.parse(res.body).map((a: { id: string }) => [a.id, a]));
      expect(byId.durable_claude.sessionHistory).toBe('supported');
      expect(byId.durable_agy.sessionHistory).toBe('unsupported');
      // Unknown: no saved CLI, or a CLI without a built-in descriptor. Absent, never guessed.
      expect(byId.durable_unset).not.toHaveProperty('sessionHistory');
      expect(byId.durable_other).not.toHaveProperty('sessionHistory');
    });

    it('shows running status when PTY is active', async () => {
      vi.mocked(projectStore.list).mockResolvedValue([
        { id: 'proj_1', name: 'test', path: '/tmp/test' },
      ]);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue(durableRows([
        {
          id: 'durable_1',
          name: 'agent-1',
          color: 'indigo',
          createdAt: '2025-01-01',
        },
      ]));
      vi.mocked(ptyManagerModule.isRunning).mockReturnValue(true);

      const { port, token } = await startAndPair();

      const res = await request(port, 'GET', '/api/v1/projects/proj_1/agents', undefined, authHeaders(token));
      const agents = JSON.parse(res.body);
      expect(agents[0].status).toBe('running');
    });
  });

  // -------------------------------------------------------------------------
  // Issue 2: Icon endpoints
  // -------------------------------------------------------------------------

  describe('icon endpoints', () => {
    it('GET /api/v1/icons/agent/:id returns icon data', async () => {
      vi.mocked(projectStore.list).mockResolvedValue([
        { id: 'proj_1', name: 'test', path: '/tmp/test' },
      ]);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue(durableRows([
        { id: 'durable_1', name: 'a1', color: 'indigo', icon: 'durable_1.png', createdAt: '2025-01-01' },
      ]));
      // A tiny 1x1 PNG file
      const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==';
      const iconFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'annex-icon-route-')), 'durable_1.png');
      fs.writeFileSync(iconFile, Buffer.from(pngBase64, 'base64'));
      vi.mocked(agentConfigModule.agentIconFilePath).mockResolvedValue(iconFile);

      const { port, token } = await startAndPair();

      const res = await request(port, 'GET', '/api/v1/icons/agent/durable_1', undefined, authHeaders(token));
      expect(res.status).toBe(200);
    });

    it('GET /api/v1/icons/agent/:id returns 404 for missing icon', async () => {
      vi.mocked(projectStore.list).mockResolvedValue([
        { id: 'proj_1', name: 'test', path: '/tmp/test' },
      ]);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue(durableRows([
        { id: 'durable_1', name: 'a1', color: 'indigo', createdAt: '2025-01-01' },
      ]));

      const { port, token } = await startAndPair();

      const res = await request(port, 'GET', '/api/v1/icons/agent/durable_1', undefined, authHeaders(token));
      expect(res.status).toBe(404);
      expect(JSON.parse(res.body)).toEqual({ error: 'icon_not_found' });
    });

    it('GET /api/v1/icons/project/:id returns 404 for missing icon', async () => {
      vi.mocked(projectStore.list).mockResolvedValue([
        { id: 'proj_1', name: 'test', path: '/tmp/test' },
      ]);

      const { port, token } = await startAndPair();

      const res = await request(port, 'GET', '/api/v1/icons/project/proj_1', undefined, authHeaders(token));
      expect(res.status).toBe(404);
    });
  });

  // -------------------------------------------------------------------------
  // Issue 396: executionMode in agent status
  // -------------------------------------------------------------------------

  describe('execution mode', () => {
    it('includes executionMode=pty for PTY agents', async () => {
      vi.mocked(projectStore.list).mockResolvedValue([
        { id: 'proj_1', name: 'test', path: '/tmp/test' },
      ]);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue(durableRows([
        { id: 'durable_1', name: 'agent-1', color: 'indigo', createdAt: '2025-01-01' },
      ]));
      vi.mocked(ptyManagerModule.isRunning).mockReturnValue(true);

      const { port, token } = await startAndPair();

      const res = await request(port, 'GET', '/api/v1/projects/proj_1/agents', undefined, authHeaders(token));
      const agents = JSON.parse(res.body);
      expect(agents[0].status).toBe('running');
      expect(agents[0].executionMode).toBe('pty');
    });

    it('includes executionMode=headless for headless agents', async () => {
      vi.mocked(projectStore.list).mockResolvedValue([
        { id: 'proj_1', name: 'test', path: '/tmp/test' },
      ]);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue(durableRows([
        { id: 'durable_1', name: 'agent-1', color: 'indigo', createdAt: '2025-01-01' },
      ]));
      vi.mocked(agentSystem.isHeadlessAgent).mockReturnValue(true);

      const { port, token } = await startAndPair();

      const res = await request(port, 'GET', '/api/v1/projects/proj_1/agents', undefined, authHeaders(token));
      const agents = JSON.parse(res.body);
      expect(agents[0].status).toBe('running');
      expect(agents[0].executionMode).toBe('headless');
    });

    it('includes executionMode=null for sleeping agents', async () => {
      vi.mocked(projectStore.list).mockResolvedValue([
        { id: 'proj_1', name: 'test', path: '/tmp/test' },
      ]);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue(durableRows([
        { id: 'durable_1', name: 'agent-1', color: 'indigo', createdAt: '2025-01-01' },
      ]));

      const { port, token } = await startAndPair();

      const res = await request(port, 'GET', '/api/v1/projects/proj_1/agents', undefined, authHeaders(token));
      const agents = JSON.parse(res.body);
      expect(agents[0].status).toBe('sleeping');
      expect(agents[0].executionMode).toBeNull();
    });
  });

  // ---------------------------------------------------------------------------
  // Snapshot: projectId in agents (#866 fix)
  // ---------------------------------------------------------------------------

  describe('snapshot agent projectId', () => {
    it('includes projectId in durable agent snapshot objects', async () => {
      vi.mocked(projectStore.list).mockResolvedValue([
        { id: 'proj-1', name: 'My Project', path: '/my/project' },
      ]);
      vi.mocked(agentConfigModule.listDurable).mockReturnValue(durableRows([
        { id: 'agent-1', name: 'mega-camel', color: 'blue', branch: 'main', model: null, orchestrator: null, freeAgentMode: false, icon: null, createdAt: '2025-01-01' },
      ]));

      const { port, token } = await startAndPair();

      const res = await request(port, 'GET', '/api/v1/projects/proj-1/agents', undefined, authHeaders(token));
      expect(res.status).toBe(200);
      const agents = JSON.parse(res.body);
      expect(agents).toHaveLength(1);
      expect(agents[0].projectId).toBe('proj-1');
      expect(agents[0].id).toBe('agent-1');
    });
  });

  // ---------------------------------------------------------------------------
  // Snapshot: plugins included
  // ---------------------------------------------------------------------------

  describe('snapshot plugins', () => {
    it('puts a summary of each installed plugin in the snapshot, marking the ones that declare annex', async () => {
      vi.mocked(pluginManifestRegistry.listAllManifests).mockReturnValue([
        { id: 'hub', name: 'Hub', version: '1.0.0', scope: 'app', engine: { api: 0.8 }, permissions: ['annex'], contributes: { railItem: { label: 'Hub' }, help: {} } },
        { id: 'files', name: 'Files', version: '1.0.0', scope: 'project', engine: { api: 0.8 }, permissions: ['files'], contributes: { tab: { label: 'Files' }, help: {} } },
      ]);
      const { groupProjectRegistry } = await import('./group-project-registry');
      vi.mocked(groupProjectRegistry.list).mockResolvedValue([]);
      const themeService = await import('./theme-service');
      vi.mocked(themeService.getSettings).mockReturnValue({ themeId: 'catppuccin-mocha' } as never);

      const snapshot = await annexServer._testing.buildSnapshot();

      // Count and membership, not order: the snapshot contract promises none.
      expect(snapshot.plugins).toHaveLength(2);
      expect(snapshot.plugins).toEqual(expect.arrayContaining([
        { id: 'hub', name: 'Hub', version: '1.0.0', scope: 'app', contributes: { railItem: { label: 'Hub' }, help: {} }, annexEnabled: true },
        { id: 'files', name: 'Files', version: '1.0.0', scope: 'project', contributes: { tab: { label: 'Files' }, help: {} }, annexEnabled: false },
      ]));
    });
  });

  // ---------------------------------------------------------------------------
  // Snapshot: icon data URLs
  // ---------------------------------------------------------------------------

  describe('snapshot icon data', () => {
    it('readIconData and readAgentIconData are available for snapshot building', () => {
      // Verify the mock functions are set up — buildSnapshot calls these on WS connect
      vi.mocked(projectStore.readIconData).mockResolvedValue('data:image/png;base64,abc123');
      vi.mocked(agentConfigModule.readAgentIconData).mockResolvedValue('data:image/png;base64,xyz789');

      expect(typeof projectStore.readIconData).toBe('function');
      expect(typeof agentConfigModule.readAgentIconData).toBe('function');
    });
  });

  // -------------------------------------------------------------------------
  // Server-side WebSocket heartbeat
  // -------------------------------------------------------------------------

  describe('server-side heartbeat', () => {
    it('starts the heartbeat sweep when server starts', async () => {
      const { _testing } = await import('./annex-server');
      annexServer.start();
      expect(_testing.heartbeatRunning).toBe(true);
      await waitForListeners();
    });

    it('stops the heartbeat sweep on server stop', async () => {
      const { _testing } = await import('./annex-server');
      annexServer.start();
      expect(_testing.heartbeatRunning).toBe(true);
      await waitForListeners();

      annexServer.stop();
      expect(_testing.heartbeatRunning).toBe(false);
    });

    async function openHeartbeatSocket() {
      const ws = Object.assign(new EventEmitter(), {
        readyState: 1, send: vi.fn(), ping: vi.fn(), close: vi.fn(), terminate: vi.fn(),
      });
      annexServer._testing.wss!.emit('connection', ws);
      await vi.advanceTimersByTimeAsync(0);
      return ws;
    }

    it('pings each socket at 30 seconds and terminates once at 60 without a pong', async () => {
      await startAndPair();
      vi.useFakeTimers();
      try {
        const ws = await openHeartbeatSocket();
        vi.advanceTimersByTime(29_999);
        expect(ws.ping).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(ws.ping).toHaveBeenCalledOnce();
        vi.advanceTimersByTime(29_999);
        expect(ws.terminate).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(ws.terminate).toHaveBeenCalledOnce();
        vi.advanceTimersByTime(60_000);
        expect(ws.ping).toHaveBeenCalledOnce();
        expect(ws.terminate).toHaveBeenCalledOnce();
      } finally { annexServer.stop(); vi.useRealTimers(); }
    });

    it('keeps pongs independent across clients and repeated cycles', async () => {
      await startAndPair();
      vi.useFakeTimers();
      try {
        const alive = await openHeartbeatSocket();
        const dead = await openHeartbeatSocket();
        for (let cycle = 0; cycle < 3; cycle++) {
          vi.advanceTimersByTime(30_000);
          alive.emit('pong');
        }
        expect(alive.ping).toHaveBeenCalledTimes(3);
        expect(alive.terminate).not.toHaveBeenCalled();
        expect(dead.ping).toHaveBeenCalledOnce();
        expect(dead.terminate).toHaveBeenCalledOnce();
      } finally { annexServer.stop(); vi.useRealTimers(); }
    });

    it('clears every per-client handle on close and stop, even before close arrives', async () => {
      await startAndPair();
      vi.useFakeTimers();
      try {
        const closed = await openHeartbeatSocket();
        const stopped = await openHeartbeatSocket();
        vi.advanceTimersByTime(30_000);
        closed.emit('close', 1000);
        expect(annexServer._testing.wsLiveness.has(closed as never)).toBe(false);
        expect(annexServer._testing.wsLiveness.size).toBe(1);
        annexServer.stop();
        expect(annexServer._testing.wsLiveness.size).toBe(0);
        vi.advanceTimersByTime(60_000);
        expect(closed.ping).toHaveBeenCalledOnce();
        expect(stopped.ping).toHaveBeenCalledOnce();
        expect(closed.terminate).not.toHaveBeenCalled();
        expect(stopped.terminate).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      } finally { annexServer.stop(); vi.useRealTimers(); }
    });

    it('keeps the sweep, client interval and pong deadline referenced', async () => {
      const intervals = vi.spyOn(globalThis, 'setInterval');
      try {
        await startAndPair();
        const sweepIndex = intervals.mock.calls.findIndex(([, delay]) => delay === 30_000);
        expect(intervals.mock.results[sweepIndex].value.hasRef()).toBe(true);
      } finally { intervals.mockRestore(); }
      vi.useFakeTimers();
      const fakeIntervals = vi.fn(globalThis.setInterval);
      const timeouts = vi.fn(globalThis.setTimeout);
      vi.stubGlobal('setInterval', fakeIntervals);
      vi.stubGlobal('setTimeout', timeouts);
      try {
        await openHeartbeatSocket();
        vi.advanceTimersByTime(30_000);
        const intervalIndex = fakeIntervals.mock.calls.findIndex(([, delay]) => delay === 30_000);
        const timeoutIndex = timeouts.mock.calls.findIndex(([, delay]) => delay === 30_000);
        expect(fakeIntervals.mock.results[intervalIndex].value.hasRef()).toBe(true);
        expect(timeouts.mock.results[timeoutIndex].value.hasRef()).toBe(true);
      } finally {
        annexServer.stop();
        vi.unstubAllGlobals();
        vi.useRealTimers();
      }
    });

    it('terminates immediately when ping throws and leaves no liveness timer', async () => {
      await startAndPair();
      vi.useFakeTimers();
      try {
        const ws = await openHeartbeatSocket();
        ws.ping.mockImplementation((): void => { throw new Error('closing'); });
        vi.advanceTimersByTime(30_000);
        expect(ws.terminate).toHaveBeenCalledOnce();
        vi.advanceTimersByTime(60_000);
        expect(ws.terminate).toHaveBeenCalledOnce();
        expect(ws.ping).toHaveBeenCalledOnce();
      } finally { annexServer.stop(); vi.useRealTimers(); }
    });

    it('exposes correct heartbeat interval constant', async () => {
      const { _testing } = await import('./annex-server');
      expect(_testing.SERVER_HEARTBEAT_INTERVAL_MS).toBe(30_000);
    });
  });

  // -------------------------------------------------------------------------
  // broadcastSnapshotRefresh
  // -------------------------------------------------------------------------

  describe('broadcastSnapshotRefresh', () => {
    it('exports broadcastSnapshotRefresh function', () => {
      expect(typeof annexServer.broadcastSnapshotRefresh).toBe('function');
    });

    it('does not throw when called without active server', () => {
      // Should be safe to call when no WS server is running
      expect(() => annexServer.broadcastSnapshotRefresh()).not.toThrow();
    });
  });

  // -------------------------------------------------------------------------
  // Remote terminal replay metadata (#2324, #2325, #2352)
  // -------------------------------------------------------------------------

  describe('remote terminal replay metadata', () => {
    function getWithHeaders(port: number, path: string, headers: Record<string, string>) {
      return new Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
        const req = https.request({ hostname: '127.0.0.1', port, ...suiteCredentials(), rejectUnauthorized: false, agent: false, path, method: 'GET', headers }, (res) => {
          let data = '';
          res.on('data', (chunk) => { data += chunk; });
          res.on('end', () => resolve({ status: res.statusCode || 0, body: data, headers: res.headers }));
        });
        req.on('error', reject);
        req.end();
      });
    }

    it('serves the buffer body unchanged, with its seq and the PTY size in headers', async () => {
      vi.mocked(ptyManagerModule.getSerializedBufferSnapshot).mockResolvedValue({ data: 'héllo', seq: 42, cols: 80, rows: 24 });
      const { port, token } = await startAndPair();

      const res = await getWithHeaders(port, '/api/v1/agents/agent_1/buffer', authHeaders(token));
      expect(res.status).toBe(200);
      expect(res.body).toBe('héllo');
      expect(res.headers['x-clubhouse-output-seq']).toBe('42');
      expect(res.headers['x-clubhouse-pty-cols']).toBe('80');
      expect(res.headers['x-clubhouse-pty-rows']).toBe('24');
    });

    it('omits the size headers when the PTY is gone', async () => {
      vi.mocked(ptyManagerModule.getSerializedBufferSnapshot).mockResolvedValue({ data: '', seq: 7 });
      const { port, token } = await startAndPair();

      const res = await getWithHeaders(port, '/api/v1/agents/agent_1/buffer', authHeaders(token));
      expect(res.headers['x-clubhouse-output-seq']).toBe('7');
      expect(res.headers['x-clubhouse-pty-cols']).toBeUndefined();
    });

    it('sends the PTY output seq with each pty:data event', async () => {
      await startAndPair();
      const listener = vi.mocked(annexEventBus.onPtyData).mock.calls.at(-1)![0];
      const before = _eventReplay.getLastSeq();

      listener('agent_1', 'out', 99);

      const events = _eventReplay.getEventsSince(before) ?? [];
      expect(events.at(-1)?.payload).toEqual({ agentId: 'agent_1', data: 'out', outputSeq: 99 });
    });

    it('reports its platform and pty backend in the snapshot', async () => {
      vi.mocked(projectStore.list).mockResolvedValue([]);
      vi.mocked(pluginManifestRegistry.listAllManifests).mockReturnValue([]);
      const { groupProjectRegistry } = await import('./group-project-registry');
      vi.mocked(groupProjectRegistry.list).mockResolvedValue([]);
      const themeService = await import('./theme-service');
      vi.mocked(themeService.getSettings).mockReturnValue({ themeId: 'catppuccin-mocha' } as any);
      const snapshot = await annexServer._testing.buildSnapshot() as { ptyHost?: unknown };
      // This test runs on macOS/Linux/Windows CI; only Windows has a backend.
      expect(snapshot.ptyHost).toMatchObject({ platform: process.platform });
      if (process.platform === 'win32') {
        expect(snapshot.ptyHost).toMatchObject({ ptyBackend: expect.stringMatching(/^(conpty|winpty)$/) });
      } else {
        expect(snapshot.ptyHost).toEqual({ platform: process.platform, ptyBackend: null });
      }
    });
  });

  // -------------------------------------------------------------------------
  // safeSend helper protects WebSocket sends
  // That handleWsMessage replies through it is a lint rule: eslint-rules/ws-handler-safe-send.mjs.
  // -------------------------------------------------------------------------

  describe('safeSend guards all WebSocket sends', () => {
    it.each([
      ['connecting', 0, false],
      ['open', 1, true],
      ['closing', 2, false],
      ['closed', 3, false],
    ])('sends only on an open socket, and says whether it did (%s)', (_state, readyState, sends) => {
      const ws = { readyState, send: vi.fn() };
      const data = JSON.stringify({ type: 'replay:end' });
      expect(annexServer._testing.safeSendForTest(ws as never, data)).toBe(sends);
      expect(ws.send.mock.calls).toEqual(sends ? [[data]] : []);
    });
  });

  /** The sessionPaused a controller would be sent in a fresh snapshot. */
  async function snapshotSessionPaused(): Promise<boolean> {
    vi.mocked(pluginManifestRegistry.listAllManifests).mockReturnValue([]);
    const { groupProjectRegistry } = await import('./group-project-registry');
    vi.mocked(groupProjectRegistry.list).mockResolvedValue([]);
    const themeService = await import('./theme-service');
    vi.mocked(themeService.getSettings).mockReturnValue({ themeId: 'catppuccin-mocha' } as never);
    return (await annexServer._testing.buildSnapshot() as { sessionPaused: boolean }).sessionPaused;
  }

  describe('session pause state tracking', () => {
    afterEach(() => {
      annexServer._testing.resetSessionPauseOwner();
    });

    it('notifySessionPause pauses and resumes the state a later snapshot reports, and resuming clears the owner', async () => {
      expect(await snapshotSessionPaused()).toBe(false);

      annexServer.notifySessionPause(true);
      annexServer._testing.setSessionPauseOwner('fp-controller-a');
      expect(await snapshotSessionPaused()).toBe(true);

      annexServer.notifySessionPause(false);
      expect(await snapshotSessionPaused()).toBe(false);
      expect(annexServer._testing.sessionPauseOwner).toBeNull();
    });
  });

  // ── LB-OA-2026-05-01: mTLS lock release — only on last client disconnect ─
  describe('LB-OA-2026-05-01: mTLS lock persists until all controllers disconnect', () => {
    afterEach(() => {
      annexServer._testing.resetSessionPauseOwner();
    });

    it('does not release lock when a controller disconnects but another mTLS client remains', async () => {
      const { _testing } = await import('./annex-server');
      _testing.resetSessionPauseOwner();
      annexServer.notifySessionPause(true);
      _testing.setSessionPauseOwner('fp-controller-b');

      // Controller B (owner) disconnects — but Controller A is still connected
      const released = _testing.releaseMtlsLockIfLastClient(true /* hasMtlsClient */);

      // Pre-fix: else-if (isLockOwner) branch released the lock here. Post-fix: no release.
      expect(released).toBe(false);
      expect(_testing.sessionPauseOwner).toBe('fp-controller-b');
      expect(await snapshotSessionPaused()).toBe(true);

      _testing.resetSessionPauseOwner();
    });

    it('releases lock when the last mTLS controller disconnects', async () => {
      const { _testing } = await import('./annex-server');
      _testing.resetSessionPauseOwner();
      annexServer.notifySessionPause(true);
      _testing.setSessionPauseOwner('fp-controller-a');
      expect(await snapshotSessionPaused()).toBe(true);

      // Controller A disconnects — no other mTLS clients remain
      const released = _testing.releaseMtlsLockIfLastClient(false /* hasMtlsClient */);

      expect(released).toBe(true);
      expect(_testing.sessionPauseOwner).toBeNull();
      expect(await snapshotSessionPaused()).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // Mission 30: Canvas wire inclusion in snapshot
  // -------------------------------------------------------------------------

  describe('snapshot includes canvas wires', () => {
    /** The canvases of one full snapshot built over `read`. */
    async function snapshotCanvases(read: (opts: any) => unknown) {
      vi.mocked(pluginManifestRegistry.listAllManifests).mockReturnValue([]);
      const { groupProjectRegistry } = await import('./group-project-registry');
      vi.mocked(groupProjectRegistry.list).mockResolvedValue([]);
      const themeService = await import('./theme-service');
      vi.mocked(themeService.getSettings).mockReturnValue({ themeId: 'catppuccin-mocha' } as any);
      vi.mocked(pluginStorage.readKey).mockImplementation(async (opts: any) => read(opts));
      vi.mocked(projectStore.list).mockReturnValue([{ id: 'proj_1', name: 'test', path: '/tmp/test' }]);
      const { canvasState, appCanvasState } = await annexServer._testing.buildSnapshot() as Record<string, any>;
      return { project: canvasState?.proj_1, app: appCanvasState };
    }

    const canvases = [{ id: 'c1', name: 'Main', views: [] }];
    const wires = [{ agentId: 'a1', targetId: 'a2', targetKind: 'agent', label: 'Wire' }];
    const zoneWires = [{ id: 'z', sourceZoneId: 'zone-1', targetId: 'a2', targetType: 'agent' }];
    const saved = (values: Record<string, unknown>) => ({ key }: { key: string }) => values[key];

    it('sends the wires and zone wires of a project and of the app', async () => {
      const all = saved({ 'canvas-instances': canvases, 'canvas-active-id': 'c1', 'canvas-wires': wires, 'canvas-zone-wires': zoneWires });
      const sent = { canvases, activeCanvasId: 'c1', wireDefinitions: wires, zoneWireDefinitions: zoneWires };
      expect(await snapshotCanvases(all)).toEqual({ project: sent, app: sent });
    }, 10_000);

    it.each([['canvas-wires', 'zoneWireDefinitions'], ['canvas-zone-wires', 'wireDefinitions']])('still sends the canvases when %s can\'t be read', async (unreadable, other) => {
      const read = saved({ 'canvas-instances': canvases });
      const sent = await snapshotCanvases((opts) => { if (opts.key === unreadable) throw new Error('EACCES'); return read(opts); });
      expect(sent.project).toEqual({ canvases, activeCanvasId: 'c1', [other]: [] });
    });

    it('says there are none when none are saved, and nothing when what is saved is no list', async () => {
      expect((await snapshotCanvases(saved({ 'canvas-instances': canvases, 'canvas-wires': [] }))).project)
        .toEqual({ canvases, activeCanvasId: 'c1', wireDefinitions: [], zoneWireDefinitions: [] });
      const damaged = (await snapshotCanvases(saved({ 'canvas-instances': canvases, 'canvas-wires': 'x', 'canvas-zone-wires': {} }))).project;
      expect(damaged).toEqual({ canvases, activeCanvasId: 'c1' });
    }, 10_000);
  });
});
