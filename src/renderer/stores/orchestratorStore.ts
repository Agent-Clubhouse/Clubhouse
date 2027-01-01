import { create } from 'zustand';
import type { OrchestratorInfo } from '../../shared/types';
import { beginLoad, optimisticUpdate } from './optimistic-update';

/** The only orchestrator whose hook server defaults to ON when unset. */
export const DEFAULT_HOOK_SERVER_ORCHESTRATOR = 'claude-code';

interface OrchestratorState {
  enabled: string[];
  allOrchestrators: OrchestratorInfo[];
  availability: Record<string, { available: boolean; error?: string }>;
  /** Explicit per-orchestrator hook server preferences (absent ⇒ use default). */
  hookServerEnabled: Record<string, boolean>;
  loadSettings: () => Promise<void>;
  setEnabled: (id: string, enabled: boolean) => Promise<void>;
  setHookServerEnabled: (id: string, enabled: boolean) => Promise<void>;
  checkAllAvailability: () => Promise<void>;
}

export const useOrchestratorStore = create<OrchestratorState>((set, get) => ({
  enabled: ['claude-code'],
  allOrchestrators: [],
  availability: {},
  hookServerEnabled: {},

  loadSettings: async () => {
    const applyLoaded = beginLoad(get);
    try {
      const [settings, orchestrators] = await Promise.all([
        window.clubhouse.app.getOrchestratorSettings(),
        window.clubhouse.agent.getOrchestrators(),
      ]);
      const safe = applyLoaded({
        enabled: settings?.enabled ?? ['claude-code'],
        hookServerEnabled: settings?.hookServerEnabled ?? {},
        allOrchestrators: Array.isArray(orchestrators) ? orchestrators : [],
      });
      if (safe) set(safe);
    } catch {
      // telemetry-exempt: a failed read keeps the default orchestrator settings
    }
  },

  setEnabled: async (id, enabled) => {
    const current = get().enabled;
    let next: string[];
    if (enabled) {
      next = current.includes(id) ? current : [...current, id];
    } else {
      next = current.filter((e) => e !== id);
      // Don't allow disabling all orchestrators unless the last one is not installed
      if (next.length === 0) {
        const { availability } = get();
        const lastIsUnavailable = availability[id] && !availability[id].available;
        if (!lastIsUnavailable) return;
      }
    }
    await optimisticUpdate(set, get,
      { enabled: next },
      () => window.clubhouse.app.saveOrchestratorSettings({ enabled: next }),
    );
  },

  setHookServerEnabled: async (id, enabled) => {
    const next = { ...get().hookServerEnabled, [id]: enabled };
    await optimisticUpdate(set, get,
      { hookServerEnabled: next },
      () => window.clubhouse.app.setOrchestratorHookServer(id, enabled),
    );
  },

  checkAllAvailability: async () => {
    const orchestrators = get().allOrchestrators;
    const results: Record<string, { available: boolean; error?: string }> = {};
    await Promise.all(
      orchestrators.map(async (o) => {
        try {
          const result = await window.clubhouse.agent.checkOrchestrator(undefined, o.id);
          results[o.id] = result;
        } catch {
          // telemetry-exempt: shown as unavailable (Check failed)
          results[o.id] = { available: false, error: 'Check failed' };
        }
      })
    );
    set({ availability: results });
  },
}));
