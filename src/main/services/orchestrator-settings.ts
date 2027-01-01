import * as fs from 'fs';
import { isExperimentalProvider } from '../../shared/providers/descriptors';
import * as path from 'path';
import { app } from 'electron';
import { createSettingsStore, type SettingsCommitPrecondition } from './settings-store';
import { serialQueue } from '../util/serial-queue';

export interface OrchestratorSettings {
  enabled: string[];
  /**
   * Per-provider opt-in/out of the hook server (permission requests, tool
   * observability).  App-level only.  An absent entry resolves to the default
   * via {@link resolveHookServerEnabled}: on for Claude Code, off for every
   * other orchestrator (until their hook integration is better tested).
   */
  hookServerEnabled?: Partial<Record<string, boolean>>;
  /** Set to true after first-run auto-detection has completed */
  autoDetected?: boolean;
  /**
   * Set when the person turns Antigravity CLI on in Agents & CLIs while it is
   * held off by an old preview opt-out (see {@link setAntigravityPreviewOptOut}).
   * Lifts the hold for good.
   */
  antigravityTurnedOnAgain?: boolean;
}

/** The only orchestrator whose hook server defaults to ON when unset. */
export const DEFAULT_HOOK_SERVER_ORCHESTRATOR = 'claude-code';

const SETTINGS_FILENAME = 'orchestrator-settings.json';

const store = createSettingsStore<OrchestratorSettings>(SETTINGS_FILENAME, {
  enabled: ['claude-code'],
}, undefined, { audit: { key: 'orchestrators' } });

const ANTIGRAVITY_CLI = 'antigravity-cli';

/**
 * A saved `antigravityProvider: false` from the removed preview switch. Since v1.0
 * Antigravity CLI is always listed, but on a host that opted out in preview it
 * counts as off, even if its old toggle is still in `enabled`, until the person
 * turns it on again in Agents & CLIs. Set once at startup (ipc/index.ts).
 */
let antigravityPreviewOptOut = false;

export function setAntigravityPreviewOptOut(optedOut: boolean): void {
  antigravityPreviewOptOut = optedOut;
}

function antigravityHeldOff(settings: OrchestratorSettings): boolean {
  return antigravityPreviewOptOut && settings.antigravityTurnedOnAgain !== true;
}

/** Antigravity CLI is held off by an old preview opt-out: it must not start. */
export function isAntigravityHeldOff(): boolean {
  return antigravityHeldOff(store.get());
}

/** The saved settings, with Antigravity CLI left out of `enabled` while it is held off. Nothing on disk changes. */
export function getSettings(): OrchestratorSettings {
  const settings = store.get();
  if (!antigravityHeldOff(settings) || !(settings.enabled ?? []).includes(ANTIGRAVITY_CLI)) return settings;
  return { ...settings, enabled: settings.enabled.filter((id) => id !== ANTIGRAVITY_CLI) };
}
export const saveSettings = store.save;
/** Read-modify-write merge so partial saves never clobber sibling fields. */
export const updateSettings = store.update;

/**
 * Resolve whether the hook server is enabled for an orchestrator, applying the
 * default when no explicit preference is stored: ON for Claude Code, OFF for
 * everything else.
 */
export function resolveHookServerEnabled(
  settings: OrchestratorSettings,
  orchestratorId: string,
): boolean {
  const explicit = settings.hookServerEnabled?.[orchestratorId];
  if (explicit !== undefined) return explicit;
  return orchestratorId === DEFAULT_HOOK_SERVER_ORCHESTRATOR;
}

/** Convenience: resolve the hook server preference from the persisted store. */
export function isHookServerEnabled(orchestratorId: string): boolean {
  return resolveHookServerEnabled(store.get(), orchestratorId);
}

/**
 * Persist the per-orchestrator hook server preference (merging into existing
 * settings) and return the updated settings object.
 */
export function setHookServerEnabled(
  orchestratorId: string,
  enabled: boolean,
  precondition?: SettingsCommitPrecondition,
): Promise<OrchestratorSettings> {
  return store.update((current) => ({
    ...current,
    hookServerEnabled: {
      ...current.hookServerEnabled,
      [orchestratorId]: enabled,
    },
  }), precondition);
}

/** Refusal when a save would turn off the last installed CLI. Nothing is saved or rewritten. */
export class LastAvailableCliError extends Error {
  constructor() { super('At least one installed CLI must stay turned on.'); this.name = 'LastAvailableCliError'; }
}

const checkedSaves = serialQueue();

/**
 * Merge a partial save over the stored settings, refusing an `enabled` list that would
 * turn off every installed CLI. The same rule as the Agents & CLIs page: turning off a CLI
 * that isn't installed is allowed, and adding CLIs always is. Checks and saves run one at a
 * time so two saves that each look safe can't together turn off every installed CLI.
 * `isAvailable` probes one CLI; an unknown CLI or a failed probe counts as not installed.
 */
export function updateSettingsChecked(
  partial: Partial<OrchestratorSettings>,
  isAvailable: (id: string) => Promise<boolean>,
  precondition?: SettingsCommitPrecondition,
): Promise<OrchestratorSettings> {
  return checkedSaves(async () => {
    precondition?.check();
    const next = partial.enabled;
    if (next !== undefined) {
      if (!Array.isArray(next) || !next.every((id) => typeof id === 'string')) throw new Error('enabled must be a list of CLI ids');
      const current = store.get().enabled ?? [];
      const removed = current.filter((id) => !next.includes(id));
      if (removed.length > 0) {
        const available = async (id: string) => {
          try { return await isAvailable(id); } catch {
            // telemetry-exempt: a failed probe means not installed, the same answer the page shows.
            return false;
          }
        };
        let keepsOne = false;
        for (const id of new Set(next)) if (await available(id)) { keepsOne = true; break; }
        if (!keepsOne) for (const id of removed) if (await available(id)) throw new LastAvailableCliError();
      }
    }
    // Turning Antigravity on while it is held off is the fresh opt-in that lifts the hold.
    const turnedOnAgain = Array.isArray(next) && next.includes(ANTIGRAVITY_CLI) && antigravityHeldOff(store.get());
    return store.update((current) => ({ ...current, ...partial, ...(turnedOnAgain ? { antigravityTurnedOnAgain: true } : {}) }), precondition);
  });
}

/**
 * One-time auto-detection of available orchestrators.
 *
 * On first run (no persisted settings file), probes all registered providers
 * and enables every CLI found on PATH.  This prevents users who only have
 * one CLI installed from spawning broken agents for CLIs they don't have.
 *
 * If a settings file already exists (the user — or a previous run — has
 * persisted preferences), their choices are preserved and only the
 * `autoDetected` flag is stamped so this logic never re-runs.
 */
export function autoDetectDefaults(
  providers: Array<{ id: string; checkAvailability: () => Promise<{ available: boolean; error?: string }> }>,
): Promise<void> {
  detection = detectDefaults(providers);
  return detection;
}

let detection: Promise<void> = Promise.resolve();

/** Resolves once first-run detection has settled, whatever it found, so a first choice of CLI can use its answer. */
export function whenDefaultsDetected(): Promise<void> {
  return detection.catch((): void => undefined);
}

async function detectDefaults(
  providers: Array<{ id: string; checkAvailability: () => Promise<{ available: boolean; error?: string }> }>,
): Promise<void> {
  const settings = store.get();
  if (settings.autoDetected) return;

  const filePath = path.join(app.getPath('userData'), SETTINGS_FILENAME);
  if (fs.existsSync(filePath)) {
    // User has saved settings before — preserve them, just stamp the flag
    await store.save({ ...settings, autoDetected: true });
    return;
  }

  // Fresh install — probe every provider except experimental ones, which a
  // person only ever turns on themselves.
  const results = await Promise.all(
    providers.filter((p) => !isExperimentalProvider(p.id)).map(async (p) => {
      try {
        const result = await p.checkAvailability();
        return { id: p.id, available: result.available };
      } catch {
        // telemetry-exempt: a provider whose probe fails is not available; detection falls back.
        return { id: p.id, available: false };
      }
    }),
  );

  const available = results.filter((r) => r.available).map((r) => r.id);
  // Fall back to claude-code if nothing was detected
  const enabled = available.length > 0 ? available : ['claude-code'];

  await store.save({ ...settings, enabled, autoDetected: true });
}
