import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CompletedQuickAgent, DurableAgentConfig, TerminalColors, ThemeColors, ThemeGradients } from '../../shared/types';
import type { AnnexTheme } from './active-theme-store';

const mocks = vi.hoisted(() => ({
  themeGetSettings: vi.fn(),
  getExperimentalSettings: vi.fn((): Record<string, boolean> => ({})),
  getActiveTheme: vi.fn(),
  bootThemePack: vi.fn(),
  resolveAnnexTheme: vi.fn(),
  getAvailableOrchestrators: vi.fn(),
  isProjectStateReady: vi.fn(),
  getProjectState: vi.fn(),
  isLinkedProject: vi.fn(),
  isFinishedQuickAgentsReady: vi.fn(),
  getFinishedQuickAgents: vi.fn(),
  resolveOrchestrationPolicies: vi.fn(),
  logFailure: vi.fn(),
  dispatcherProject: vi.fn(),
  isAgentRunning: vi.fn(),
  getDetailedStatus: vi.fn(),
  getAgentExecutionMode: vi.fn(),
  lastActivityAt: vi.fn(),
  agentDisplayState: vi.fn(),
  agentAccess: vi.fn(),
  getProviderRecovery: vi.fn(),
  providerSessionHistory: vi.fn(),
  minimalRouting: vi.fn(),
  mobileOrchestration: vi.fn(),
  mobileProjectLinks: vi.fn(),
  getIdentity: vi.fn(),
  annexGetSettings: vi.fn(),
}));

vi.mock('./experimental-settings', () => ({ getSettings: mocks.getExperimentalSettings }));
vi.mock('./theme-migration', () => ({ bootThemePack: mocks.bootThemePack }));
vi.mock('./theme-service', () => ({ getSettings: mocks.themeGetSettings }));
vi.mock('./active-theme-store', () => ({
  getActiveTheme: mocks.getActiveTheme,
  resolveAnnexTheme: mocks.resolveAnnexTheme,
}));
vi.mock('./agent-system', () => ({ getAvailableOrchestrators: mocks.getAvailableOrchestrators }));
vi.mock('./project-state-store', () => ({
  isProjectStateReady: mocks.isProjectStateReady,
  getProjectState: mocks.getProjectState,
}));
vi.mock('./linked-project-state-service', () => ({ isLinkedProject: mocks.isLinkedProject }));
vi.mock('./finished-quick-agents-store', () => ({
  isFinishedQuickAgentsReady: mocks.isFinishedQuickAgentsReady,
  getFinishedQuickAgents: mocks.getFinishedQuickAgents,
}));
vi.mock('./orchestration-policy', () => ({ resolveOrchestrationPolicies: mocks.resolveOrchestrationPolicies }));
vi.mock('./log-failure', () => ({ logFailure: mocks.logFailure }));
vi.mock('./mobile-dispatcher', () => ({
  DISPATCHER_PROJECT_ID: '__dispatcher__',
  dispatcherProject: mocks.dispatcherProject,
}));
vi.mock('./annex-agent-status', () => ({
  isAgentRunning: mocks.isAgentRunning,
  getDetailedStatus: mocks.getDetailedStatus,
  getAgentExecutionMode: mocks.getAgentExecutionMode,
  lastActivityAt: mocks.lastActivityAt,
}));
vi.mock('./agent-display-state', () => ({ agentDisplayState: mocks.agentDisplayState }));
vi.mock('./free-agent-settings', () => ({ agentAccess: mocks.agentAccess }));
vi.mock('./provider-recovery', () => ({ getProviderRecovery: mocks.getProviderRecovery }));
vi.mock('../../shared/providers/descriptors', () => ({ providerSessionHistory: mocks.providerSessionHistory }));
vi.mock('../../shared/helper-routing', () => ({ minimalRouting: mocks.minimalRouting }));
vi.mock('./mobile-agents', () => ({ mobileOrchestration: mocks.mobileOrchestration }));
vi.mock('./mobile-project-links', () => ({ mobileProjectLinks: mocks.mobileProjectLinks }));
vi.mock('./annex-identity', () => ({ getIdentity: mocks.getIdentity }));
vi.mock('./annex-settings', () => ({ getSettings: mocks.annexGetSettings }));

import { THEMES } from '../../renderer/themes';
import { PAIRED_DARK_PALETTES } from '../../shared/theme-palettes/paired-dark-palettes';
import {
  catalogOrchestration,
  dispatcherAgentView,
  finishedQuickAgentList,
  finishedQuickAgentsSnapshot,
  getOrchestratorsMap,
  getTerminalColors,
  getThemeColors,
  mapDurableAgent,
  projectStateEntry,
  projectStateSnapshot,
  snapshotProjectLinks,
  thisMachine,
} from './annex-snapshot-fields';

const sampleColors = { base: '#111111', accent: '#222222' } as unknown as ThemeColors;
const sampleTerminal = { background: '#000000', foreground: '#ffffff' } as unknown as TerminalColors;
const sampleGradients = { background: 'linear-gradient(#111, #222)' } as ThemeGradients;

function makeDurable(overrides: Partial<DurableAgentConfig> = {}): DurableAgentConfig {
  return {
    id: 'agent-1',
    name: 'Alpha',
    color: 'blue',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('annex-snapshot-fields', () => {
  beforeEach(() => {
    mocks.getExperimentalSettings.mockReturnValue({});
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-02-01T00:00:00.000Z'));

    mocks.themeGetSettings.mockReturnValue({ themeId: 'custom-theme', themeType: 'light' });
    mocks.getActiveTheme.mockReturnValue({ id: 'custom-theme', colors: sampleColors });
    mocks.resolveAnnexTheme.mockReturnValue({
      colors: sampleColors,
      terminal: sampleTerminal,
    } satisfies AnnexTheme);
    mocks.getAvailableOrchestrators.mockReturnValue([]);
    mocks.isProjectStateReady.mockReturnValue(true);
    mocks.getProjectState.mockReturnValue({
      projectActivity: {},
      pinnedProjectIds: [],
      inactiveProjectIds: [],
      idleDays: 7,
    });
    mocks.isLinkedProject.mockReturnValue(false);
    mocks.isFinishedQuickAgentsReady.mockReturnValue(true);
    mocks.getFinishedQuickAgents.mockReturnValue({});
    mocks.dispatcherProject.mockReturnValue({
      id: '__dispatcher__',
      name: 'Dispatcher',
      path: '/app/dispatcher',
    });
    mocks.isAgentRunning.mockReturnValue(false);
    mocks.getDetailedStatus.mockReturnValue({ state: 'working', message: 'Working', timestamp: 100 });
    mocks.getAgentExecutionMode.mockReturnValue('chat');
    mocks.lastActivityAt.mockReturnValue(999);
    mocks.agentDisplayState.mockReturnValue({ status: 'sleeping', at: 0 });
    mocks.agentAccess.mockReturnValue('standard');
    mocks.getProviderRecovery.mockReturnValue(null);
    mocks.providerSessionHistory.mockReturnValue(undefined);
    mocks.minimalRouting.mockReturnValue({ mode: 'preset' });
    mocks.mobileOrchestration.mockImplementation((v: unknown) => ({ projected: v }));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  describe('theme & orchestrator fields', () => {
    it('uses the current host side before renderer sync and honors gradient-off settings', () => {
      mocks.themeGetSettings.mockReturnValue({ themeId: 'nord', paired: { pairId: 'mist', side: 'dark' } });
      mocks.getExperimentalSettings.mockReturnValueOnce({ themeGradients: false });
      expect(getThemeColors()).toEqual(PAIRED_DARK_PALETTES.mist.colors);
      expect(getThemeColors()).toEqual({ ...PAIRED_DARK_PALETTES.mist.colors, gradients: PAIRED_DARK_PALETTES.mist.gradients });
      expect(mocks.resolveAnnexTheme).not.toHaveBeenCalled();
    });

    it('preserves authored emphasis and terminal colors before renderer sync', () => {
      mocks.themeGetSettings.mockReturnValue({ themeId: 'gruvbox-dark', paired: { pairId: 'harvest', side: 'dark' } });
      expect(getThemeColors().emphasis).toBe('#f1dbb7');
      expect(getTerminalColors()).toBe(PAIRED_DARK_PALETTES.harvest.terminal);
    });

    it('rechecks a provisional pack palette before sending it to paired clients', () => {
      const themeId = 'plugin:acme:dawn';
      const verified = { id: themeId, colors: sampleColors };
      mocks.themeGetSettings.mockReturnValue({ themeId, themeType: 'light' });
      mocks.getActiveTheme.mockReturnValue({ ...verified, provisional: true });
      mocks.bootThemePack.mockReturnValueOnce(verified);
      getThemeColors();
      expect(mocks.resolveAnnexTheme).toHaveBeenLastCalledWith(themeId, verified, THEMES, 'light');
      getThemeColors();
      expect(mocks.resolveAnnexTheme).toHaveBeenLastCalledWith(themeId, undefined, THEMES, 'light');
    });

    it('returns theme colors without gradients when absent and with gradients when present', () => {
      const withoutGradients = getThemeColors();
      expect(withoutGradients).toEqual(sampleColors);
      expect(withoutGradients).not.toHaveProperty('gradients');
      expect(mocks.resolveAnnexTheme).toHaveBeenCalledWith(
        'custom-theme',
        { id: 'custom-theme', colors: sampleColors },
        THEMES,
        'light',
      );

      mocks.resolveAnnexTheme.mockReturnValue({
        colors: sampleColors,
        terminal: sampleTerminal,
        gradients: sampleGradients,
      });
      expect(getThemeColors()).toEqual({ ...sampleColors, gradients: sampleGradients });
      expect(getTerminalColors()).toBe(sampleTerminal);
    });

    it('maps available orchestrators by id preserving displayName, shortName, and badge', () => {
      mocks.getAvailableOrchestrators.mockReturnValue([
        { id: 'claude-code', displayName: 'Claude Code', shortName: 'CC', badge: 'beta', extraSecret: 'ignored' },
        { id: 'codex', displayName: 'Codex', shortName: 'CX' },
      ]);
      expect(getOrchestratorsMap()).toEqual({
        'claude-code': { displayName: 'Claude Code', shortName: 'CC', badge: 'beta' },
        codex: { displayName: 'Codex', shortName: 'CX', badge: undefined },
      });
    });
  });

  describe('projectStateEntry & projectStateSnapshot', () => {
    const DAY_MS = 24 * 60 * 60 * 1000;

    it('computes pinned, inactive, idle, lastActivityAt, and linked projection per project', () => {
      const now = Date.now();
      mocks.getProjectState.mockReturnValue({
        projectActivity: { pOld: now - 8 * DAY_MS, pZero: 0 },
        pinnedProjectIds: ['pPinned'],
        inactiveProjectIds: ['pInactive'],
        idleDays: 7,
      });
      mocks.isLinkedProject.mockImplementation((id: string) => id === 'pPinned');

      // Missing activity -> lastActivityAt null, not idle, linked omitted
      const unknown = projectStateEntry('pUnknown', new Set(), now);
      expect(unknown).toEqual({ lastActivityAt: null, pinned: false, inactive: false, idle: false });
      expect(unknown).not.toHaveProperty('linked');

      // Zero timestamp preserved (not coerced to null!)
      expect(projectStateEntry('pZero', new Set(), now).lastActivityAt).toBe(0);

      // Old unpinned non-running project -> idle true (also verify default now = Date.now())
      expect(projectStateEntry('pOld', new Set())).toMatchObject({
        lastActivityAt: now - 8 * DAY_MS,
        idle: true,
      });

      // Running project -> never idle
      expect(projectStateEntry('pOld', new Set(['pOld']), now).idle).toBe(false);

      // Pinned and linked
      expect(projectStateEntry('pPinned', new Set(), now)).toEqual({
        lastActivityAt: null,
        pinned: true,
        inactive: false,
        idle: false,
        linked: true,
      });

      // Marked inactive -> idle true
      expect(projectStateEntry('pInactive', new Set(), now)).toMatchObject({
        inactive: true,
        idle: true,
      });
    });

    it('returns empty object when project state is not ready, else computes runningIds from durables and quick agents', () => {
      mocks.isProjectStateReady.mockReturnValue(false);
      expect(projectStateSnapshot(['p1'], {}, {})).toEqual({});

      mocks.isProjectStateReady.mockReturnValue(true);
      const now = Date.now();
      mocks.getProjectState.mockReturnValue({
        projectActivity: { p1: now - 10 * DAY_MS, p2: now - 10 * DAY_MS, p3: now - 10 * DAY_MS },
        pinnedProjectIds: [],
        inactiveProjectIds: [],
        idleDays: 5,
      });

      const snap = projectStateSnapshot(
        ['p1', 'p2', 'p3'],
        { p1: [{ status: 'running' }], p3: [{ status: 'sleeping' }] },
        { p2: [{ status: 'running' }] },
      );
      expect(snap).toEqual({
        idleDays: 5,
        projectState: {
          p1: { lastActivityAt: now - 10 * DAY_MS, pinned: false, inactive: false, idle: false },
          p2: { lastActivityAt: now - 10 * DAY_MS, pinned: false, inactive: false, idle: false },
          p3: { lastActivityAt: now - 10 * DAY_MS, pinned: false, inactive: false, idle: true },
        },
      });
    });
  });

  describe('finishedQuickAgentList & finishedQuickAgentsSnapshot', () => {
    it('projects only allowed fields, strips real sensitive CompletedQuickAgent fields, and returns {} when not ready', () => {
      const completed: CompletedQuickAgent = {
        id: 'q1',
        projectId: 'p1',
        name: 'Scout',
        mission: 'Check logs',
        summary: 'All clear',
        filesModified: ['src/private/token.ts'],
        exitCode: 0,
        completedAt: 1700000000000,
        parentAgentId: 'parent-1',
        cancelled: true,
        transcriptPath: '/secret/transcript.jsonl',
        stderrTail: 'sensitive stderr tail output',
        cwd: '/Users/alice/private-repo',
        baseSha: 'deadbeef1234',
        costUsd: 0.42,
        toolsUsed: ['Bash'],
      };
      const minimal: CompletedQuickAgent = {
        id: 'q2',
        projectId: 'p1',
        name: 'Runner',
        mission: 'Build',
        summary: null,
        filesModified: [],
        exitCode: 1,
        completedAt: 1700000000500,
        cancelled: false,
      };

      mocks.getFinishedQuickAgents.mockReturnValue({ p1: [completed, minimal] });

      const list = finishedQuickAgentList('p1');
      expect(list).toEqual([
        {
          agentId: 'q1',
          name: 'Scout',
          prompt: 'Check logs',
          summary: 'All clear',
          exitCode: 0,
          finishedAt: 1700000000000,
          parentAgentId: 'parent-1',
          cancelled: true,
        },
        {
          agentId: 'q2',
          name: 'Runner',
          prompt: 'Build',
          summary: null,
          exitCode: 1,
          finishedAt: 1700000000500,
        },
      ]);
      for (const omittedField of [
        'projectId',
        'transcriptPath',
        'stderrTail',
        'cwd',
        'filesModified',
        'baseSha',
        'costUsd',
        'toolsUsed',
      ]) {
        expect(list[0]).not.toHaveProperty(omittedField);
      }
      expect(list[1]).not.toHaveProperty('parentAgentId');
      expect(list[1]).not.toHaveProperty('cancelled');
      expect(finishedQuickAgentList('missing')).toEqual([]);

      mocks.isFinishedQuickAgentsReady.mockReturnValue(false);
      expect(finishedQuickAgentsSnapshot(['p1'])).toEqual({});

      mocks.isFinishedQuickAgentsReady.mockReturnValue(true);
      expect(finishedQuickAgentsSnapshot(['p1', 'p2'])).toEqual({
        finishedQuickAgents: { p1: list, p2: [] },
      });
    });
  });

  describe('catalogOrchestration', () => {
    it('returns resolved orchestration map on success and logs + returns empty Map on failure', async () => {
      const policies = new Map([['a1', { allowed: true }]]);
      mocks.resolveOrchestrationPolicies.mockResolvedValueOnce(policies);
      const durables = [makeDurable()];
      await expect(catalogOrchestration('/repo', durables)).resolves.toBe(policies);
      expect(mocks.resolveOrchestrationPolicies).toHaveBeenCalledWith('/repo', durables);

      const err = new Error('policy read error');
      mocks.resolveOrchestrationPolicies.mockRejectedValueOnce(err);
      const fallback = await catalogOrchestration('/repo', durables);
      expect(fallback).toBeInstanceOf(Map);
      expect(fallback.size).toBe(0);
      expect(mocks.logFailure).toHaveBeenCalledWith(
        'core:annex',
        'Could not resolve orchestration policies for the mobile catalog',
        err,
      );
    });
  });

  describe('mapDurableAgent & dispatcherAgentView', () => {
    it('maps sleeping agent with null/false defaults and omits absent optional fields', () => {
      const d = makeDurable({ freeAgentMode: undefined, emoji: '', branch: '', model: '', orchestrator: '', icon: '' });
      const mapped = mapDurableAgent(d, 'proj-1', new Map(), '/proj');

      expect(mapped).toEqual({
        id: 'agent-1',
        projectId: 'proj-1',
        name: 'Alpha',
        kind: 'durable',
        color: 'blue',
        emoji: null,
        branch: null,
        model: null,
        orchestrator: null,
        freeAgentMode: false,
        access: 'standard',
        icon: null,
        status: 'sleeping',
        detailedStatus: null,
        executionMode: null,
        hasSession: false,
        lastActivityAt: 999,
      });
      expect(mapped).not.toHaveProperty('lastSleep');
      expect(mapped).not.toHaveProperty('providerRecovery');
      expect(mapped).not.toHaveProperty('sessionHistory');
      expect(mapped).not.toHaveProperty('parentAgentId');
      expect(mapped).not.toHaveProperty('routing');
      expect(mapped).not.toHaveProperty('orchestration');
      expect(mocks.getDetailedStatus).not.toHaveBeenCalled();
      expect(mocks.getAgentExecutionMode).not.toHaveBeenCalled();
      expect(mocks.agentAccess).toHaveBeenCalledWith(d, '/proj');
    });

    it('maps running agent with all optional fields populated', () => {
      mocks.isAgentRunning.mockReturnValue(true);
      mocks.agentDisplayState.mockReturnValue({ status: 'running', at: 100 });
      mocks.getProviderRecovery.mockReturnValue({ kind: 'reauth' });
      mocks.providerSessionHistory.mockReturnValue({ supported: true });
      const d = makeDurable({
        emoji: '🦊',
        branch: 'feat/test',
        model: 'sonnet',
        orchestrator: 'claude-code',
        freeAgentMode: true,
        icon: 'avatar.png',
        lastSleep: { reason: 'user', at: 500 } as unknown as DurableAgentConfig['lastSleep'],
        lastSessionId: 'sess-9',
        parentAgentId: 'boss-1',
        routing: { presetId: 'p1' } as unknown as DurableAgentConfig['routing'],
      });
      const policies = new Map([['agent-1', { mode: 'full' }]]) as unknown as Awaited<ReturnType<typeof catalogOrchestration>>;

      const mapped = mapDurableAgent(d, 'proj-1', policies, '/proj');
      expect(mapped).toEqual({
        id: 'agent-1',
        projectId: 'proj-1',
        name: 'Alpha',
        kind: 'durable',
        color: 'blue',
        emoji: '🦊',
        branch: 'feat/test',
        model: 'sonnet',
        orchestrator: 'claude-code',
        freeAgentMode: true,
        access: 'standard',
        icon: 'avatar.png',
        status: 'running',
        lastSleep: { reason: 'user', at: 500 },
        detailedStatus: { state: 'working', message: 'Working', timestamp: 100 },
        executionMode: 'chat',
        providerRecovery: { kind: 'reauth' },
        hasSession: true,
        sessionHistory: { supported: true },
        lastActivityAt: 999,
        parentAgentId: 'boss-1',
        routing: { mode: 'preset' },
        orchestration: { projected: { mode: 'full' } },
      });
      expect(mocks.minimalRouting).toHaveBeenCalledWith({ presetId: 'p1' });
      expect(mocks.mobileOrchestration).toHaveBeenCalledWith({ mode: 'full' });
    });

    it('builds dispatcherAgentView with DISPATCHER_PROJECT_ID, dispatcher path, and isDispatcher: true', () => {
      const d = makeDurable({ id: 'disp-chat' });
      const view = dispatcherAgentView(d);
      expect(view.projectId).toBe('__dispatcher__');
      expect(view.isDispatcher).toBe(true);
      expect(mocks.agentAccess).toHaveBeenCalledWith(d, '/app/dispatcher');
    });
  });

  describe('snapshotProjectLinks & thisMachine', () => {
    it('returns mobileProjectLinks on success and logs + falls back to empty list on error', () => {
      const links = { projectLinks: [{ id: 'l1' }] };
      mocks.mobileProjectLinks.mockReturnValueOnce(links);
      expect(snapshotProjectLinks()).toBe(links);

      const err = new Error('corrupt links');
      mocks.mobileProjectLinks.mockImplementationOnce(() => {
        throw err;
      });
      expect(snapshotProjectLinks()).toEqual({ projectLinks: [] });
      expect(mocks.logFailure).toHaveBeenCalledWith(
        'core:annex',
        'Project links could not be published',
        err,
      );
    });

    it('returns {} without identity, else lowercased fingerprint and alias -> deviceName -> Clubhouse name fallback', () => {
      mocks.getIdentity.mockReturnValueOnce(null);
      expect(thisMachine()).toEqual({});

      mocks.getIdentity.mockReturnValue({ fingerprint: 'AA:BB:CC' });
      mocks.annexGetSettings.mockReturnValueOnce({ alias: 'Studio Mac', deviceName: 'MacBook' });
      expect(thisMachine()).toEqual({ machine: { fingerprint: 'aa:bb:cc', name: 'Studio Mac' } });

      mocks.annexGetSettings.mockReturnValueOnce({ alias: '', deviceName: 'MacBook' });
      expect(thisMachine()).toEqual({ machine: { fingerprint: 'aa:bb:cc', name: 'MacBook' } });

      mocks.annexGetSettings.mockReturnValueOnce({ alias: '', deviceName: '' });
      expect(thisMachine()).toEqual({ machine: { fingerprint: 'aa:bb:cc', name: 'Clubhouse' } });
    });
  });
});
