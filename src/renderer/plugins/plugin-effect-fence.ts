/** A check that runs again right before a reviewed plugin change takes effect, and refuses it if what was reviewed has changed. */


export type PluginEffectFence = (() => Promise<void>) & { refreshManifest?: () => Promise<unknown> };
export class PluginEffectFenceError extends Error { constructor() { super('Reviewed plugin authority or artifact changed'); } }
export async function checkPluginEffect(fence?: PluginEffectFence) {
  if (!fence) return;
  try { await fence(); } catch { throw new PluginEffectFenceError(); }
}
