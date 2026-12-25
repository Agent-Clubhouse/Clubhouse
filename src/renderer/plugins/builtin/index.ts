import type { PluginManifest, PluginModule } from '../../../shared/plugin-types';
import { DEFAULT_PLUGIN_IDS } from '../../../shared/builtin-plugin-defaults';
import { manifest as terminalManifest } from './terminal/manifest';
import { manifest as filesManifest } from './files/manifest';
import { manifest as browserManifest } from './browser/manifest';
import { manifest as gitManifest } from './git/manifest';
import { manifest as canvasManifest } from './canvas/manifest';
import { manifest as groupProjectManifest } from './group-project/manifest';
import { manifest as stickyNoteManifest } from './sticky-note/manifest';

export interface BuiltinPlugin {
  manifest: PluginManifest;
  /** Eager module when supplied directly (e.g. unit tests); production built-ins load lazily via `loadModule`. */
  module?: PluginModule;
  /** Lazy webpack chunk loader for the built-in plugin's entry module. */
  loadModule?: () => Promise<PluginModule>;
}

/** Canvas sub-plugin IDs — hidden from the plugin list unless canvas is enabled. */
export const CANVAS_SUB_PLUGIN_IDS: ReadonlySet<string> = new Set(['group-project', 'sticky-note']);

export function getBuiltinPlugins(): BuiltinPlugin[] {
  return [
    { manifest: terminalManifest, loadModule: () => import(/* webpackChunkName: "builtin-plugin-terminal" */ './terminal/main') },
    { manifest: filesManifest, loadModule: () => import(/* webpackChunkName: "builtin-plugin-files" */ './files/main') },
    { manifest: browserManifest, loadModule: () => import(/* webpackChunkName: "builtin-plugin-browser" */ './browser/main') },
    { manifest: gitManifest, loadModule: () => import(/* webpackChunkName: "builtin-plugin-git" */ './git/main') },
    { manifest: canvasManifest, loadModule: () => import(/* webpackChunkName: "builtin-plugin-canvas" */ './canvas/main') },
    { manifest: groupProjectManifest, loadModule: () => import(/* webpackChunkName: "builtin-plugin-group-project" */ './group-project/main') },
    { manifest: stickyNoteManifest, loadModule: () => import(/* webpackChunkName: "builtin-plugin-sticky-note" */ './sticky-note/main') },
  ];
}

/** Returns the set of builtin plugin IDs that should be auto-enabled on first install. */
export function getDefaultEnabledIds(): ReadonlySet<string> {
  return new Set(DEFAULT_PLUGIN_IDS);
}
