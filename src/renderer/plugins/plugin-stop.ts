/** Stopping a plugin, and forgetting the retries of a start that failed. */
import { checkPluginEffect, type PluginEffectFence, PluginEffectFenceError } from './plugin-effect-fence';
import {
  activationContextKey, activeContextKeys, activeContexts, cancelStarts, contextStarts, disposeSubscriptions, liveStarts, releaseStart, startsUnderWay,
} from './plugin-starts';
import { usePluginStore } from './plugin-store';
import { useBadgeStore } from '../stores/badgeStore';

export interface ActivationAttempt {
  projectId?: string;
  projectPath?: string;
}

interface ActivationFailure extends ActivationAttempt {
  attempts: number;
  nextEligibleAt: number;
  timer?: ReturnType<typeof setTimeout>;
}
/** Failure bookkeeping per context key. */
export const activationFailures = new Map<string, ActivationFailure>();

/** Clear failure bookkeeping after a successful activation. */
export function clearActivationFailure(pluginId: string, projectId?: string): void {
  const key = activationContextKey(pluginId, projectId);
  const record = activationFailures.get(key);
  if (record?.timer) clearTimeout(record.timer);
  activationFailures.delete(key);
}

export async function deactivatePlugin(pluginId: string, projectId?: string, fence?: PluginEffectFence): Promise<void> {
  if (fence) await checkPluginEffect(fence);
  const contextKey = activationContextKey(pluginId, projectId);
  const ctx = activeContexts.get(contextKey);

  // Cancel any pending activation retry or start for this context regardless of
  // whether a context exists — a deactivated plugin should not be revived by one.
  clearActivationFailure(pluginId, projectId);
  cancelStarts(pluginId, projectId);

  if (!ctx) return;

  // The context goes before anything is awaited, so a start that comes meanwhile
  // doesn't take it for running.
  const start = contextStarts.get(ctx);
  activeContexts.delete(contextKey);
  disposeSubscriptions(ctx);
  const now = usePluginStore.getState();
  now.bumpContextRevision();
  // One that was disabled keeps saying why.
  if (activeContextKeys(pluginId).length === 0 && now.plugins[pluginId]?.status !== 'disabled') {
    now.setPluginStatus(pluginId, 'deactivated');
  }
  if (start) await releaseStart(start);
  await checkPluginEffect(fence);
}

/**
 * Stops a plugin everywhere: app-wide and in every project, with the retries
 * and starts under way, and takes its counts off the Dock. It doesn't turn the plugin off; do that first, so
 * nothing starts it again meanwhile. The contexts stop side by side, so one
 * that hangs doesn't keep the others running. With a `fence`, throws when it fails.
 */
export async function stopPlugin(pluginId: string, fence?: PluginEffectFence): Promise<void> {
  const ofPlugin = (key: string) => key === pluginId || key.startsWith(`${pluginId}:`);
  const projectIds = new Set<string | undefined>([undefined]);
  for (const key of activeContextKeys(pluginId)) projectIds.add(activeContexts.get(key)?.projectId);
  for (const [key, { projectId }] of activationFailures) if (ofPlugin(key)) projectIds.add(projectId);
  for (const start of startsUnderWay) if (start.entry.manifest.id === pluginId) projectIds.add(start.projectId);
  const stopping = [...projectIds].map((projectId) => deactivatePlugin(pluginId, projectId, fence));
  // Without a fence every context has ended by now. Later, a new start's badges would go too.
  if (!fence) useBadgeStore.getState().clearPluginBadges(pluginId);
  const stopped = await Promise.allSettled(stopping);
  for (const each of stopped) if (each.status === 'rejected' && each.reason instanceof PluginEffectFenceError) throw each.reason;
  if (fence && liveStarts(pluginId).length === 0) useBadgeStore.getState().clearPluginBadges(pluginId);
}
