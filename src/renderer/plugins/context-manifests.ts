import type { PluginContext, PluginManifest } from '../../shared/plugin-types';

/**
 * The manifest each running context started with. The registered one can be
 * newer, after a refresh, and may ask for more than this context was given.
 * Kept apart from the context because the plugin itself receives that object.
 */
const manifests = new WeakMap<PluginContext, PluginManifest>();

export const setContextManifest = (ctx: PluginContext, manifest: PluginManifest): void => { manifests.set(ctx, manifest); };

/** The manifest to build this context's API from. */
export const getContextManifest = (ctx: PluginContext): PluginManifest | undefined => manifests.get(ctx);
