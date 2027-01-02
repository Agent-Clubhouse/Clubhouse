import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WELCOME_TOUR_VERSION, type WelcomeTourState } from '../../../shared/welcome-tour';
import { useChromeStore } from '../../chrome/chromeStore';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import { useProjectStore } from '../../stores/projectStore';
import { useUIStore } from '../../stores/uiStore';
import {
  openWelcomeTour,
  startWelcomeTourIfDue,
  useWelcomeTourStore,
} from './welcomeTourStore';

const INITIAL_TOUR_STATE = {
  open: false,
  variant: 'new' as const,
  hasProjects: false,
  smartRouting: false,
  smartRoutingClis: [] as string[],
  position: { step: 0, scene: 0 },
  saved: null as WelcomeTourState | null,
};

function resetAllStores(): void {
  useWelcomeTourStore.setState(INITIAL_TOUR_STATE);
  useProjectStore.setState({ projects: [], projectsError: null, activeProjectId: null });
  useUIStore.setState({
    explorerTab: 'agents',
    previousExplorerTab: null,
    dispatcherOpen: false,
    activeHostId: null,
  });
  useChromeStore.setState({ newAgent: null, newAgentBusy: false, newAgentKnownIds: null });
  useOrchestratorStore.setState({
    allOrchestrators: [],
    enabled: ['claude-code'],
    availability: {},
  });
  localStorage.clear();
}

let savedWrites: WelcomeTourState[];
let storedResponse: { state: WelcomeTourState; unreadable: boolean; earlierRun?: boolean };

function seedStored(
  state: Partial<WelcomeTourState> = {},
  options: { unreadable?: boolean; earlierRun?: boolean } = {},
): void {
  storedResponse = {
    state: { seenVersion: 0, variant: null, variantVersion: 0, ...state },
    unreadable: options.unreadable ?? false,
    ...(options.earlierRun !== undefined && { earlierRun: options.earlierRun }),
  };
}

beforeEach(() => {
  resetAllStores();
  savedWrites = [];
  seedStored();
  Object.assign(window.clubhouse.app, {
    getWelcomeTour: vi.fn(async () => storedResponse),
    saveWelcomeTour: vi.fn(async (next: WelcomeTourState) => {
      savedWrites.push(next);
      return next;
    }),
    getUpdateSettings: vi.fn(async () => ({ autoUpdate: false, lastSeenVersion: null })),
    getVersion: vi.fn(async () => '1.0.0'),
    getOrchestrationSettings: vi.fn(async () => ({ globalHelperCap: 3, copilotAuto: true })),
    getOrchestratorSettings: vi.fn(async () => ({ enabled: ['claude-code'] })),
  });
  window.clubhouse.agent.getOrchestrators = vi.fn(async () => []);
});

afterEach(() => {
  resetAllStores();
});

describe('useWelcomeTourStore actions', () => {
  it('opens the tour at step 0 scene 0 and persists the decided audience once', async () => {
    useWelcomeTourStore.getState().openTour({
      variant: 'new',
      hasProjects: false,
      smartRouting: true,
      smartRoutingClis: ['claude-code', 'codex-cli'],
    });

    expect(useWelcomeTourStore.getState()).toMatchObject({
      open: true,
      variant: 'new',
      hasProjects: false,
      smartRouting: true,
      smartRoutingClis: ['claude-code', 'codex-cli'],
      position: { step: 0, scene: 0 },
    });

    await vi.waitFor(() => {
      expect(useWelcomeTourStore.getState().saved).toEqual({
        seenVersion: 0,
        variant: 'new',
        variantVersion: WELCOME_TOUR_VERSION,
      });
    });
    expect(savedWrites).toHaveLength(1);

    // Reopening with the same variant & version does not write again.
    useWelcomeTourStore.getState().openTour({
      variant: 'new',
      hasProjects: false,
      smartRouting: false,
    });
    await Promise.resolve();
    expect(useWelcomeTourStore.getState().smartRoutingClis).toEqual([]);
    expect(savedWrites).toHaveLength(1);
  });

  it('re-persists when variant changes or saved variantVersion is outdated, preserving seenVersion', async () => {
    useWelcomeTourStore.setState({
      saved: { seenVersion: WELCOME_TOUR_VERSION, variant: 'new', variantVersion: 0 },
    });

    useWelcomeTourStore.getState().openTour({
      variant: 'upgrade',
      hasProjects: true,
      smartRouting: false,
    });

    await vi.waitFor(() => {
      expect(savedWrites).toEqual([
        { seenVersion: WELCOME_TOUR_VERSION, variant: 'upgrade', variantVersion: WELCOME_TOUR_VERSION },
      ]);
    });
  });

  it('stays open and does not throw when saveWelcomeTour rejects', async () => {
    window.clubhouse.app.saveWelcomeTour = vi.fn(async () => {
      throw new Error('disk full');
    });

    useWelcomeTourStore.getState().openTour({
      variant: 'new',
      hasProjects: false,
      smartRouting: false,
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(useWelcomeTourStore.getState().open).toBe(true);
    expect(useWelcomeTourStore.getState().saved).toBeNull();
  });

  it('closes the tour and marks the current version seen, and is a no-op when already closed', async () => {
    // Closing when already closed does not persist.
    useWelcomeTourStore.getState().closeTour('skip');
    await Promise.resolve();
    expect(savedWrites).toEqual([]);

    useWelcomeTourStore.setState({
      open: true,
      variant: 'upgrade',
      hasProjects: true,
      saved: { seenVersion: 0, variant: 'upgrade', variantVersion: WELCOME_TOUR_VERSION },
      position: { step: 1, scene: 2 },
    });

    useWelcomeTourStore.getState().closeTour('skip');
    expect(useWelcomeTourStore.getState().open).toBe(false);
    await vi.waitFor(() => {
      expect(savedWrites).toEqual([
        { seenVersion: WELCOME_TOUR_VERSION, variant: 'upgrade', variantVersion: WELCOME_TOUR_VERSION },
      ]);
    });

    // Closing a reopened tour whose version was already seen does not write again.
    useWelcomeTourStore.setState({ open: true });
    useWelcomeTourStore.getState().closeTour('navigate');
    await Promise.resolve();
    expect(useWelcomeTourStore.getState().open).toBe(false);
    expect(savedWrites).toHaveLength(1);
  });

  it('navigates forward with next(), closes as done past the final scene, and steps back with back()', async () => {
    useWelcomeTourStore.setState({
      open: true,
      variant: 'new',
      hasProjects: false,
      smartRouting: true,
      position: { step: 0, scene: 0 },
      saved: { seenVersion: 0, variant: 'new', variantVersion: WELCOME_TOUR_VERSION },
    });

    // Step 0 (welcome) has 1 scene -> step 1 (managed) scene 0
    useWelcomeTourStore.getState().next();
    expect(useWelcomeTourStore.getState().position).toEqual({ step: 1, scene: 0 });

    // Back from step 1 scene 0 goes to step 0 scene 0; back at start is a no-op.
    useWelcomeTourStore.getState().back();
    expect(useWelcomeTourStore.getState().position).toEqual({ step: 0, scene: 0 });
    useWelcomeTourStore.getState().back();
    expect(useWelcomeTourStore.getState().position).toEqual({ step: 0, scene: 0 });

    // Step 2 (dispatcher) back -> step 1 (managed) last scene (index 3 for 'new').
    useWelcomeTourStore.getState().goToStep(2);
    expect(useWelcomeTourStore.getState().position).toEqual({ step: 2, scene: 0 });
    useWelcomeTourStore.getState().back();
    expect(useWelcomeTourStore.getState().position).toEqual({ step: 1, scene: 3 });

    // Jump to last step (start = index 5 for new with no projects), next closes as done.
    useWelcomeTourStore.getState().goToStep(5);
    expect(useWelcomeTourStore.getState().position).toEqual({ step: 5, scene: 0 });
    useWelcomeTourStore.getState().next();
    expect(useWelcomeTourStore.getState().open).toBe(false);
    await vi.waitFor(() => {
      expect(savedWrites.at(-1)?.seenVersion).toBe(WELCOME_TOUR_VERSION);
    });
  });

  it('clamps goToStep and goToScene within bounds of the active tour shape', () => {
    useWelcomeTourStore.setState({
      open: true,
      variant: 'upgrade',
      hasProjects: true,
      smartRouting: true,
      position: { step: 0, scene: 0 },
    });

    // Upgrade has 5 steps (0..4).
    useWelcomeTourStore.getState().goToStep(-5);
    expect(useWelcomeTourStore.getState().position).toEqual({ step: 0, scene: 0 });

    useWelcomeTourStore.getState().goToStep(99);
    expect(useWelcomeTourStore.getState().position).toEqual({ step: 4, scene: 0 });

    // Step 3 (helpers) with smartRouting: true has 2 scenes (0..1).
    useWelcomeTourStore.getState().goToStep(3);
    useWelcomeTourStore.getState().goToScene(5);
    expect(useWelcomeTourStore.getState().position).toEqual({ step: 3, scene: 1 });
    useWelcomeTourStore.getState().goToScene(-2);
    expect(useWelcomeTourStore.getState().position).toEqual({ step: 3, scene: 0 });

    // With smartRouting: false, step 3 has only 1 scene (0).
    useWelcomeTourStore.setState({ smartRouting: false });
    useWelcomeTourStore.getState().goToScene(1);
    expect(useWelcomeTourStore.getState().position).toEqual({ step: 3, scene: 0 });
  });
});

describe('startWelcomeTourIfDue', () => {
  it('returns false without reading IPC when the project list has a load error', async () => {
    useProjectStore.setState({ projectsError: 'EACCES' });

    await expect(startWelcomeTourIfDue()).resolves.toBe(false);
    expect(window.clubhouse.app.getWelcomeTour).not.toHaveBeenCalled();
    expect(useWelcomeTourStore.getState().open).toBe(false);
  });

  it('returns false when this tour version was already seen', async () => {
    seedStored({ seenVersion: WELCOME_TOUR_VERSION, variant: 'new', variantVersion: WELCOME_TOUR_VERSION });

    await expect(startWelcomeTourIfDue()).resolves.toBe(false);
    expect(useWelcomeTourStore.getState().open).toBe(false);
    expect(useWelcomeTourStore.getState().saved?.seenVersion).toBe(WELCOME_TOUR_VERSION);
  });

  it('opens the new tour on a fresh install and enables smartRouting when two eligible CLIs are ready', async () => {
    useOrchestratorStore.setState({
      allOrchestrators: [
        { id: 'claude-code', displayName: 'Claude Code' },
        { id: 'codex-cli', displayName: 'Codex' },
      ] as never,
      enabled: ['claude-code', 'codex-cli'],
      availability: { 'claude-code': { available: true }, 'codex-cli': { available: true } },
    });

    await expect(startWelcomeTourIfDue()).resolves.toBe(true);
    expect(useWelcomeTourStore.getState()).toMatchObject({
      open: true,
      variant: 'new',
      hasProjects: false,
      smartRouting: true,
      smartRoutingClis: ['claude-code', 'codex-cli'],
    });
  });

  it('opens the upgrade tour for earlier versions, earlier runs, unreadable state, or unreadable update settings', async () => {
    // Earlier version recorded
    window.clubhouse.app.getUpdateSettings = vi.fn(async () => ({ autoUpdate: false, lastSeenVersion: '0.42.0' })) as never;
    await expect(startWelcomeTourIfDue()).resolves.toBe(true);
    expect(useWelcomeTourStore.getState().variant).toBe('upgrade');

    // Non-string malformed lastSeenVersion counts as unreadable -> upgrade
    resetAllStores();
    window.clubhouse.app.getUpdateSettings = vi.fn(async () => ({ autoUpdate: false, lastSeenVersion: 42 })) as never;
    await expect(startWelcomeTourIfDue()).resolves.toBe(true);
    expect(useWelcomeTourStore.getState().variant).toBe('upgrade');

    // getUpdateSettings rejection counts as unreadable -> upgrade
    resetAllStores();
    window.clubhouse.app.getUpdateSettings = vi.fn(async () => { throw new Error('corrupt'); });
    await expect(startWelcomeTourIfDue()).resolves.toBe(true);
    expect(useWelcomeTourStore.getState().variant).toBe('upgrade');

    // earlierRun flag with no projects -> upgrade with hasProjects: false
    resetAllStores();
    seedStored({}, { earlierRun: true });
    window.clubhouse.app.getUpdateSettings = vi.fn(async () => ({ autoUpdate: false, lastSeenVersion: null })) as never;
    await expect(startWelcomeTourIfDue()).resolves.toBe(true);
    expect(useWelcomeTourStore.getState()).toMatchObject({ variant: 'upgrade', hasProjects: false });

    // unreadable tour file -> upgrade
    resetAllStores();
    seedStored({ variant: 'new', variantVersion: 0 }, { unreadable: true });
    await expect(startWelcomeTourIfDue()).resolves.toBe(true);
    expect(useWelcomeTourStore.getState().variant).toBe('upgrade');
  });

  it('resumes the previously decided variant when relaunched mid-tour', async () => {
    seedStored({ seenVersion: 0, variant: 'new', variantVersion: WELCOME_TOUR_VERSION });
    useProjectStore.setState({ projects: [{ id: 'p1', name: 'Repo', path: '/tmp/repo' }] as never });

    await expect(startWelcomeTourIfDue()).resolves.toBe(true);
    expect(useWelcomeTourStore.getState()).toMatchObject({
      open: true,
      variant: 'new',
      hasProjects: true,
    });
  });

  it.each([
    ['newAgent open', () => { useChromeStore.setState({ newAgent: { kind: 'durable', seq: 1 } }); }],
    ['dispatcherOpen', () => { useUIStore.setState({ dispatcherOpen: true }); }],
    ['settings tab', () => { useUIStore.setState({ explorerTab: 'settings' }); }],
    ['help tab', () => { useUIStore.setState({ explorerTab: 'help' }); }],
    ['plugin app tab', () => { useUIStore.setState({ explorerTab: 'plugin:app:canvas' }); }],
  ])('defers launch when the pane is already in use (%s)', async (_label, setupPane) => {
    setupPane();

    await expect(startWelcomeTourIfDue()).resolves.toBe(false);
    expect(useWelcomeTourStore.getState().open).toBe(false);
    expect(savedWrites).toEqual([]);
  });

  it('resolves false without throwing when an unexpected launch read fails', async () => {
    window.clubhouse.app.getVersion = vi.fn(async () => {
      throw new Error('ipc closed');
    });

    await expect(startWelcomeTourIfDue()).resolves.toBe(false);
    expect(useWelcomeTourStore.getState().open).toBe(false);
  });
});

describe('openWelcomeTour', () => {
  it('reads saved state when null, clears settings/dispatcher/newAgent, and opens with saved audience', async () => {
    seedStored({ seenVersion: WELCOME_TOUR_VERSION, variant: 'new', variantVersion: WELCOME_TOUR_VERSION });
    useProjectStore.setState({ projects: [{ id: 'p1', name: 'App', path: '/tmp/app' }] as never });
    useUIStore.setState({ explorerTab: 'settings', previousExplorerTab: 'agents', dispatcherOpen: true });
    useChromeStore.setState({ newAgent: { kind: 'quick', seq: 2 } });

    await openWelcomeTour();

    expect(window.clubhouse.app.getWelcomeTour).toHaveBeenCalledTimes(1);
    expect(useChromeStore.getState().newAgent).toBeNull();
    expect(useUIStore.getState().dispatcherOpen).toBe(false);
    expect(useUIStore.getState().explorerTab).toBe('agents');
    expect(useWelcomeTourStore.getState()).toMatchObject({
      open: true,
      variant: 'new',
      hasProjects: true,
      position: { step: 0, scene: 0 },
    });
  });

  it('reuses cached saved state without re-reading IPC and clears help or plugin app tabs', async () => {
    useWelcomeTourStore.setState({
      saved: { seenVersion: WELCOME_TOUR_VERSION, variant: 'upgrade', variantVersion: WELCOME_TOUR_VERSION },
      position: { step: 2, scene: 0 },
    });
    useUIStore.setState({ explorerTab: 'help', previousExplorerTab: 'agents' });

    await openWelcomeTour();

    expect(window.clubhouse.app.getWelcomeTour).not.toHaveBeenCalled();
    expect(useUIStore.getState().explorerTab).toBe('agents');
    expect(useWelcomeTourStore.getState()).toMatchObject({
      open: true,
      variant: 'upgrade',
      position: { step: 0, scene: 0 },
    });

    // Also clears plugin:app:* tabs to agents.
    useUIStore.setState({ explorerTab: 'plugin:app:canvas' });
    await openWelcomeTour();
    expect(useUIStore.getState().explorerTab).toBe('agents');
  });

  it('infers variant from project count when saved state has no decided variant', async () => {
    seedStored({ seenVersion: 0, variant: null, variantVersion: 0 });
    useProjectStore.setState({ projects: [{ id: 'p1', name: 'App', path: '/tmp/app' }] as never });

    await openWelcomeTour();
    expect(useWelcomeTourStore.getState()).toMatchObject({
      open: true,
      variant: 'upgrade',
      hasProjects: true,
    });
  });
});
