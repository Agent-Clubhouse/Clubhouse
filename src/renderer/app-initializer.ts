/**
 * App Initializer — one-time startup logic extracted from App.tsx.
 *
 * Loads settings, initializes the plugin system, sets up the update and
 * plugin-update listeners, and handles the "What's New" check.
 *
 * All store access goes through `getState()` so none of these operations
 * create Zustand subscriptions in the React render cycle.
 *
 * Call `initApp()` once on mount; invoke the returned cleanup function on
 * unmount.
 */

import { useProjectStore } from './stores/projectStore';
import { useAgentStore } from './stores/agentStore';
import { useNotificationStore } from './stores/notificationStore';
import { useThemeStore } from './stores/themeStore';
import { useOrchestratorStore } from './stores/orchestratorStore';
import { useLoggingStore } from './stores/loggingStore';
import { useHeadlessStore } from './stores/headlessStore';
import { useBadgeSettingsStore } from './stores/badgeSettingsStore';
import { initBadgeSideEffects } from './stores/badgeStore';
import { useUpdateStore } from './stores/updateStore';
import { initUpdateListener } from './stores/updateStore';
import { initPluginUpdateListener } from './stores/pluginUpdateStore';
import { useSessionSettingsStore } from './stores/sessionSettingsStore';
import { cleanupRemovedOnboardingState } from './removed-onboarding-cleanup';
import { initializePluginSystem } from './plugins/plugin-loader';
import { rendererLog } from './plugins/renderer-logger';
import { showRemovedProfilesNotice } from './profiles-removed-notice';
import { showRendererRecoveryNotice } from './renderer-recovery-notice';
import { useToastStore } from './stores/toastStore';
import { processResumeQueue } from './services/resume-queue';
import type { RestartSessionState } from '../shared/types';
import { markRendererReady } from './telemetry';
import { startWelcomeTourIfDue } from './features/welcome-tour/welcomeTourStore';

// ─── Settings Loading ───────────────────────────────────────────────────────

/**
 * A project list that can't be read says so, and start-up goes on without it:
 * plugins, listeners and resumes don't depend on it (#4474).
 */
async function loadProjectsOrSayWhy(): Promise<void> {
  try {
    await useProjectStore.getState().loadProjects();
  } catch (err) {
    rendererLog('core:project-store', 'error', 'Could not load the project list', {
      meta: { error: err instanceof Error ? err.message : String(err) },
    });
    useToastStore.getState().addToast(
      'Couldn’t read the project list. Your projects are still on disk.',
      'error',
      { label: 'Try again', onClick: () => { void loadProjectsOrSayWhy(); } },
      'project-list-unreadable',
    );
  }
}

/**
 * A settings read that fails is logged and named, and start-up goes on without
 * it (#4464). The log says which read failed and nothing from the error, whose
 * text can quote the file it came from.
 */
async function sayWhichLoadsFailed(loads: [name: string, load: Promise<unknown>][]): Promise<void> {
  const results = await Promise.allSettled(loads.map(([, load]) => load));
  const failed = loads.filter((_, i) => results[i].status === 'rejected').map(([name]) => name);
  if (failed.length === 0) return;
  for (const setting of failed) {
    rendererLog('core:startup', 'error', 'Could not load settings at start-up', { meta: { setting } });
  }
  useToastStore.getState().addToast(
    `Couldn’t load ${failed.join(', ')}. Restart Clubhouse to try again.`,
    'error',
  );
}

/**
 * Start every settings load. Startup waits for `settingsLoaded`.
 *
 * CLI availability is not part of it (#5444): the checks start as soon as the
 * CLI list is in and run alongside. `availabilityChecked` settles when they
 * finish, for the later steps that must not run ahead of them.
 */
function loadAllSettings(): { settingsLoaded: Promise<unknown>; availabilityChecked: Promise<void> } {
  // Availability requires the orchestrator list loaded by loadSettings first.
  const orchestratorsLoaded = Promise.resolve(useOrchestratorStore.getState().loadSettings());
  const availabilityChecked = orchestratorsLoaded
    .then(() => useOrchestratorStore.getState().checkAllAvailability())
    .catch((err: unknown) => {
      rendererLog('core:orchestrator', 'warn', 'CLI availability checks failed', {
        meta: { error: err instanceof Error ? err.message : String(err) },
      });
    });
  // All store loads are independent — run them in parallel.
  const settingsLoaded = Promise.all([
    loadProjectsOrSayWhy(),
    sayWhichLoadsFailed([
      ['notification settings', useNotificationStore.getState().loadSettings()],
      ['the theme', useThemeStore.getState().loadTheme()],
      ['CLI settings', orchestratorsLoaded],
      ['logging settings', useLoggingStore.getState().loadSettings()],
      ['agent mode settings', useHeadlessStore.getState().loadSettings()],
      ['badge settings', useBadgeSettingsStore.getState().loadSettings()],
      ['session settings', useSessionSettingsStore.getState().loadSettings()],
      ['update settings', useUpdateStore.getState().loadSettings()],
    ]),
  ]);
  return { settingsLoaded, availabilityChecked };
}

/** A project folder that never answers must not keep plugins from starting. */
const AGENT_LOAD_WAIT_MS = 10_000;

/**
 * Plugin views read the agent list as soon as they start, and the CLI checks
 * used to leave time for it to arrive (#5444). Wait for whichever comes first:
 * the list, the checks (start-up went on then before, so never later) or the
 * limit.
 */
async function waitForProjectAgents(availabilityChecked: Promise<void>): Promise<void> {
  const { whenDurableAgentsLoaded } = useAgentStore.getState();
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all(useProjectStore.getState().projects.map((p) => whenDurableAgentsLoaded(p.id, p.path))),
    availabilityChecked,
    new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        rendererLog('core:agents', 'warn', 'Starting plugins before every agent list loaded');
        resolve();
      }, AGENT_LOAD_WAIT_MS);
    }),
  ]);
  clearTimeout(timer);
}

// ─── Public API ─────────────────────────────────────────────────────────────

/**
 * Initialize the application: load settings, start listeners, init plugins.
 * Returns a cleanup function that tears down listeners and timers.
 */
export async function initApp(): Promise<() => void> {
  const cleanups: (() => void)[] = [];
  const initStartMs = Date.now();
  // Subscribe before the initial read. Queue startup changes until settings
  // and plugins settle so an older in-flight read cannot overwrite them.
  let themeStartupComplete = false;
  let themeChangedDuringStartup = false;
  cleanups.push(window.clubhouse.app.onThemeChanged(() => {
    if (!themeStartupComplete) {
      themeChangedDuringStartup = true;
      return;
    }
    void useThemeStore.getState().loadTheme();
  }));


  // 1. Load all settings first — stores must be populated before anything
  //    that reads from them — then every project's agents.
  const { settingsLoaded, availabilityChecked } = loadAllSettings();
  await settingsLoaded;
  await waitForProjectAgents(availabilityChecked);
  const settingsLoadedMs = Date.now();

  // 2. Initialize plugin system (must be after settings are loaded)
  try {
    await initializePluginSystem();
  } catch (err) {
    rendererLog('core:plugins', 'error', 'Failed to initialize plugin system', {
      meta: { error: err instanceof Error ? err.message : String(err), stack: err instanceof Error ? err.stack : undefined },
    });
    useToastStore.getState().addToast(
      'Failed to initialize plugin system. Some features may be unavailable.',
      'error',
    );
  }

  const pluginsReadyMs = Date.now();
  while (themeChangedDuringStartup) {
    themeChangedDuringStartup = false;
    await useThemeStore.getState().loadTheme();
  }
  themeStartupComplete = true;


  // 3. Set up badge side effects AFTER settings are loaded, so subscriptions
  //    see the correct initial state.
  initBadgeSideEffects();

  // 4. Start IPC listeners for updates and plugin updates (initAppEventBridge listens for annex status)
  cleanups.push(initUpdateListener());
  cleanups.push(initPluginUpdateListener());

  // 5. After startup (delayed): the welcome tour if it's due (#2814), and
  //    otherwise What's New. Never both at one launch: What's New keeps its
  //    record, so it shows at a later one. The tour draws CLI rows and picks
  //    its scenes from availability, so the delay starts once the checks are in.
  let whatsNewTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  void availabilityChecked.then(() => {
    if (disposed) return;
    whatsNewTimer = setTimeout(() => {
      void startWelcomeTourIfDue().then((opened) => {
        if (!opened) void useUpdateStore.getState().checkWhatsNew();
      });
    }, 1000);
  });
  cleanups.push(() => {
    disposed = true;
    clearTimeout(whatsNewTimer);
  });

  // 6. The classic onboarding modal was removed: delete its saved state.
  cleanupRemovedOnboardingState();

  // 7. Check for pending session resumes after an update restart. Resumed rows
  //    appear once the CLI checks are in (#5444).
  availabilityChecked.then(() => window.clubhouse.app.getPendingResumes()).then((state: unknown) => {
    if (state && typeof state === 'object' && 'sessions' in state) {
      const typed = state as RestartSessionState;
      if (typed.sessions.length > 0) {
        processResumeQueue(typed);
      }
    }
  }).catch((err: unknown) => {
    rendererLog('core:resume', 'error', 'Failed to check pending resumes', {
      meta: { error: err instanceof Error ? err.message : String(err) },
    });
  });

  // 7b. Provider profiles were removed (#2749): a one-time notice for anyone who had saved some.
  void showRemovedProfilesNotice();

  // 7c. Main reloaded this window after its renderer process died (#4507).
  void showRendererRecoveryNotice();

  // 8. Tell main the app is ready: the end of the startup span (spec §4.1).
  markRendererReady({ initStartMs, settingsLoadedMs, pluginsReadyMs });

  return () => {
    for (const cleanup of cleanups) {
      cleanup();
    }
  };
}
