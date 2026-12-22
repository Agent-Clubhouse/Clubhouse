import { FilePreviewHost } from './components/FilePreviewHost';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { GitBanner } from './features/projects/GitBanner';
import { useProjectStore } from './stores/projectStore';
import { useAgentStore } from './stores/agentStore';
import { useUIStore } from './stores/uiStore';
import { useQuickAgentStore } from './stores/quickAgentStore';
import { usePluginStore } from './plugins/plugin-store';
import { handleProjectSwitch, getBuiltinProjectPluginIds, pluginSystemReady } from './plugins/plugin-loader';
import { rendererLog } from './plugins/renderer-logger';
import { createProjectPluginSwitchCoordinator } from './plugins/project-switch-coordinator';
import { stripRetiredPluginIds } from './plugins/retired-plugins';
import { WhatsNewDialog } from './features/app/WhatsNewDialog';
import { CommandPalette } from './features/command-palette/CommandPalette';
import { FeedbackDialogHost } from './features/feedback/FeedbackDialogHost';
import { QuickAgentDialog } from './features/agents/QuickAgentDialog';
import { QuickPrompt } from './chrome/QuickPrompt';
import { CollapsedSidebarNotices } from './features/app/AppNotices';
import { initApp } from './app-initializer';
import { initAppEventBridge } from './app-event-bridge';
import { ToastContainer } from './components/ToastContainer';
import { useToastStore } from './stores/toastStore';
import { SatelliteLockOverlay } from './features/annex/SatelliteLockOverlay';
import { useLockStore } from './stores/lockStore';
import { useRemoteProjectStore, isRemoteProjectId, parseNamespacedId } from './stores/remoteProjectStore';
import { useChromeStore } from './chrome/chromeStore';
import { ChromeTitleBar } from './chrome/ChromeTitleBar';
import { ChromeBody } from './chrome/ChromeBody';
import { RemoteProjectCloseHost } from './features/projects/RemoteProjectCloseHost';
import { installUnsavedFilesGuard } from './features/files/unsavedFilesGuard';

export function App() {
  // ── Routing state (minimal selectors for view switching) ────────────────
  const projects = useProjectStore((s) => s.projects);
  const activeProjectId = useProjectStore((s) => s.activeProjectId);

  // ── Annex lock state (individual selectors to avoid reference-inequality re-render loops) ──
  const lockLocked = useLockStore((s) => s.locked);
  const lockPaused = useLockStore((s) => s.paused);
  const lockControllerAlias = useLockStore((s) => s.controllerAlias);
  const lockControllerIcon = useLockStore((s) => s.controllerIcon);
  const lockControllerColor = useLockStore((s) => s.controllerColor);
  const lockControllerFingerprint = useLockStore((s) => s.controllerFingerprint);
  const lockTogglePause = useLockStore((s) => s.togglePause);
  const lockUnlock = useLockStore((s) => s.unlock);

  // ── Banner area height measurement (for positioning the pause floatie) ──
  const bannerObserverRef = useRef<ResizeObserver | null>(null);
  const [bannerHeight, setBannerHeight] = useState(0);
  const bannerRef = useCallback((node: HTMLDivElement | null) => {
    if (bannerObserverRef.current) {
      bannerObserverRef.current.disconnect();
      bannerObserverRef.current = null;
    }
    if (!node) {
      setBannerHeight(0);
      return;
    }
    const observer = new ResizeObserver(([entry]) => {
      setBannerHeight(entry.contentRect.height);
    });
    observer.observe(node);
    bannerObserverRef.current = observer;
  }, []);

  // Ask before a project switch or a window close drops unsaved Files edits.
  useEffect(() => installUnsavedFilesGuard(), []);

  // ── One-time initialization & event bridge ──────────────────────────────
  useEffect(() => {
    let cleanupInit: (() => void) | undefined;
    let cancelled = false;
    initApp().then((cleanup) => {
      if (cancelled) {
        cleanup();
      } else {
        cleanupInit = cleanup;
      }
    }).catch((err: unknown) => {
      rendererLog('core:startup', 'error', 'Start-up did not finish', {
        meta: { errorType: err instanceof Error ? err.name : typeof err },
      });
      useToastStore.getState().addToast('Clubhouse didn’t finish starting. Restart it to try again.', 'error');
    });
    const cleanupBridge = initAppEventBridge();
    return () => {
      cancelled = true;
      cleanupInit?.();
      cleanupBridge();
    };
  }, []);

  // Annex is now a stable feature — no need to clear stale activeHostId based on experimental flag

  // ── Reactive effects (depend on state already subscribed for routing) ───

  // Load durable agents for all projects, so every project's agents are known up front.
  // A layout effect, so a project is marked loading before it is first painted and
  // never reads as having no agents (#4460).
  useLayoutEffect(() => {
    const loadDurableAgents = useAgentStore.getState().loadDurableAgents;
    for (const p of projects) {
      loadDurableAgents(p.id, p.path).catch((err) => {
        rendererLog('core:agents', 'error', 'Failed to load durable agents', {
          projectId: p.id,
          meta: { error: err instanceof Error ? err.message : String(err) },
        });
      });
    }
  }, [projects]);

  // Load completed quick agents for all projects
  useEffect(() => {
    const loadCompleted = useQuickAgentStore.getState().loadCompleted;
    for (const p of projects) {
      loadCompleted(p.id);
    }
  }, [projects]);

  // Handle plugin lifecycle on project switches
  const [pluginSwitch] = useState(createProjectPluginSwitchCoordinator);
  const restoredProjectIdRef = useRef<string | null>(null);
  useEffect(() => {
    const prevId = restoredProjectIdRef.current;
    restoredProjectIdRef.current = activeProjectId;
    const project = projects.find((p) => p.id === activeProjectId);
    if (activeProjectId && activeProjectId !== prevId) {
      // Restore per-project navigation state, but skip if the user
      // intentionally navigated to settings (e.g. gear icon on Home dashboard)
      const { explorerTab: currentTab, canvasNavigation, canvasNavigationProjectId } = useUIStore.getState();
      const intentionalCanvas = currentTab === 'plugin:canvas' && canvasNavigation && canvasNavigationProjectId === activeProjectId;
      if (currentTab !== 'settings' && currentTab !== 'help' && !intentionalCanvas) {
        useUIStore.getState().restoreProjectView(activeProjectId);
      }
      useAgentStore.getState().restoreProjectAgent(activeProjectId);

      // The project to reopen when none is open.
      if (project) useChromeStore.getState().setLastProjectId(activeProjectId);
    }

    // Runs on every `projects` refresh too: the coordinator ignores a target it
    // already has, and picks up a project that was listed after being selected.
    const isRemote = activeProjectId !== null && isRemoteProjectId(activeProjectId);
    if (!activeProjectId || (!project && !isRemote)) {
      void pluginSwitch.request(null);
      return;
    }

    // Load project plugin config then activate
    const loadConfig = async (isSuperseded: () => boolean) => {
      if (isRemote) {
        // Remote project: use matched plugins from satellite snapshot
        const parsed = parseNamespacedId(activeProjectId);
        if (parsed) {
          const matchState = useRemoteProjectStore.getState().pluginMatchState[parsed.satelliteId] || [];
          const matchedIds = matchState
            .filter((p) => p.status === 'matched')
            .map((p) => p.id);
          // Merge built-in project-scoped plugins
          let expFlags = {};
          try { expFlags = await window.clubhouse.app.getExperimentalSettings(); } catch { /* ignore */ }
          if (isSuperseded()) return;
          const builtinIds = getBuiltinProjectPluginIds(expFlags);
          const merged = [...new Set([...matchedIds, ...builtinIds])];
          usePluginStore.getState().loadProjectPluginConfig(activeProjectId, merged);
        }
      } else {
        // Load persisted per-project plugin config. The storageRead may
        // fail (first launch, corrupt data, IPC error) — that's fine, we
        // fall back to built-in defaults so loadProjectPluginConfig MUST
        // run unconditionally.
        //
        // First load (saved is undefined): seed with built-in project IDs
        // so a fresh project gets the default plugin set.
        //
        // Subsequent loads (saved is defined): use the persisted list
        // AS-IS — do NOT re-merge built-in defaults. Re-merging would
        // silently re-enable built-ins that the user has explicitly
        // disabled at the project level (Mission 69).
        let saved: string[] | undefined;
        try {
          saved = await window.clubhouse.plugin.storageRead({
            pluginId: '_system',
            scope: 'global',
            key: `project-enabled-${activeProjectId}`,
          }) as string[] | undefined;
        } catch { /* no saved config — will use builtin defaults */ }
        if (isSuperseded()) return;
        let expFlags = {};
        try { expFlags = await window.clubhouse.app.getExperimentalSettings(); } catch { /* ignore */ }
        if (isSuperseded()) return;
        if (Array.isArray(saved)) {
          // Drop removed built-ins (e.g. the Hub) from the persisted list.
          const stripped = stripRetiredPluginIds(saved, (id) => id in usePluginStore.getState().plugins);
          if (stripped.changed) {
            saved = stripped.ids;
            window.clubhouse.plugin.storageWrite({
              pluginId: '_system',
              scope: 'global',
              key: `project-enabled-${activeProjectId}`,
              value: saved,
            }).catch(() => { /* best effort — re-stripped on next load */ });
          }
        }
        const merged = Array.isArray(saved)
          ? saved
          : getBuiltinProjectPluginIds(expFlags);
        usePluginStore.getState().loadProjectPluginConfig(activeProjectId, merged);
      }
    };

    pluginSwitch.request({
      projectId: activeProjectId,
      projectPath: isRemote ? '__remote__' : project!.path,
      // Wait for the plugin system to finish initializing before attempting
      // to load project-scoped plugins. Without this gate, a project switch
      // that fires before init completes would see an empty plugin registry
      // and silently skip community plugins.
      ready: pluginSystemReady,
      prepare: loadConfig,
      switchPlugins: handleProjectSwitch,
    }).catch((err) => {
      rendererLog('core:plugins', 'error', 'Project switch error', {
        projectId: activeProjectId,
        meta: { error: err instanceof Error ? err.message : String(err), stack: err instanceof Error ? err.stack : undefined },
      });
      useToastStore.getState().addToast(
        'Some plugins failed to load for this project. Try reloading the window.',
        'error',
      );
    });
  }, [activeProjectId, projects, pluginSwitch]);

  // ── Lock overlay action handlers ─────────────────────────────────────────
  const handleLockDisconnect = () => {
    if (lockControllerFingerprint) {
      window.clubhouse.annex.disconnectController(lockControllerFingerprint);
    }
    lockUnlock();
  };
  const handleLockPause = () => {
    const nextPaused = !lockPaused;
    lockTogglePause();
    // Notify controllers so they can show a paused state
    window.clubhouse.annex.notifyPause?.(nextPaused);
  };
  const handleLockDisableAndDisconnect = () => {
    window.clubhouse.annex.disableAndDisconnect();
    lockUnlock();
  };

  const lockOverlay = (
    <SatelliteLockOverlay
      lockState={{
        locked: lockLocked,
        paused: lockPaused,
        controllerAlias: lockControllerAlias,
        controllerIcon: lockControllerIcon,
        controllerColor: lockControllerColor,
        controllerFingerprint: lockControllerFingerprint,
      }}
      onDisconnect={handleLockDisconnect}
      onPause={handleLockPause}
      onDisableAndDisconnect={handleLockDisableAndDisconnect}
      bannerOffset={bannerHeight}
    />
  );

  return (
    <div className="h-screen w-screen overflow-hidden bg-ctp-base text-ctp-text flex flex-col">
      {lockOverlay}
      <ChromeTitleBar />
      <div ref={bannerRef}>
        {/* The notices are a card above the sidebar footer; a strip only while the sidebar is collapsed. */}
        <CollapsedSidebarNotices />
        <GitBanner />
      </div>
      <ChromeBody />
      <CommandPalette />
      <RemoteProjectCloseHost />
      <QuickPrompt />
      <QuickAgentDialog />
      <WhatsNewDialog />
      <FeedbackDialogHost />
      <FilePreviewHost />
      <ToastContainer />
    </div>
  );
}
