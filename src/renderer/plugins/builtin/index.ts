import type { PluginManifest, PluginModule } from '../../../shared/plugin-types';
import { DEFAULT_PLUGIN_IDS } from '../../../shared/builtin-plugin-defaults';
import { manifest as terminalManifest } from './terminal/manifest';
import * as terminalModule from './terminal/main';
import { manifest as filesManifest } from './files/manifest';
import * as filesModule from './files/main';
import { manifest as browserManifest } from './browser/manifest';
import * as browserModule from './browser/main';
import { manifest as gitManifest } from './git/manifest';
import * as gitModule from './git/main';
import { manifest as canvasManifest } from './canvas/manifest';
import * as canvasModule from './canvas/main';
import { manifest as groupProjectManifest } from './group-project/manifest';
import * as groupProjectModule from './group-project/main';
import { manifest as stickyNoteManifest } from './sticky-note/manifest';
import * as stickyNoteModule from './sticky-note/main';

export interface BuiltinPlugin {
  manifest: PluginManifest;
  module: PluginModule;
}

/** Canvas sub-plugin IDs — hidden from the plugin list unless canvas is enabled. */
export const CANVAS_SUB_PLUGIN_IDS: ReadonlySet<string> = new Set(['group-project', 'sticky-note']);

export function getBuiltinPlugins(): BuiltinPlugin[] {
  return [
    { manifest: terminalManifest, module: terminalModule },
    { manifest: filesManifest, module: filesModule },
    { manifest: browserManifest, module: browserModule },
    { manifest: gitManifest, module: gitModule },
    { manifest: canvasManifest, module: canvasModule },
    { manifest: groupProjectManifest, module: groupProjectModule },
    { manifest: stickyNoteManifest, module: stickyNoteModule },
  ];
}

/** Returns the set of builtin plugin IDs that should be auto-enabled on first install. */
export function getDefaultEnabledIds(): ReadonlySet<string> {
  return new Set(DEFAULT_PLUGIN_IDS);
}
