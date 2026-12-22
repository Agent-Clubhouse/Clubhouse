import { installContentContextMenu } from './content-context-menu';
import { installFileDropGuard } from './file-drop-guard';
import { IPC } from '../shared/ipc-channels';
import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { settingsChannels } from '../shared/settings-definitions';
import { pty } from './pty';
import { project } from './project';
import { agent } from './agent';
import { git } from './git';
import { agentSettings } from './agentSettings';
import { managedAgents } from './managedAgents';
import { mcpInstall } from './mcp-install-entry';
import { legacyDefaults } from './legacyDefaults';
import { file } from './file';
import { plugin } from './plugin';
import { marketplace } from './marketplace';
import { log } from './log';
import { process as processApi } from './process';
import { app } from './app';
import { annex } from './annex';
import { annexClient } from './annexClient';
import { window } from './window';
import { groupProject } from './groupProject';
import { agentPanel } from './agentPanel';
import { panelBrowser } from './panelBrowser';
import { mcpBinding } from './mcpBinding';
import { canvas } from './canvas';
import { hookServer } from './hookServer';
import { goobers } from './goobers';
import { voice } from './voice';
import { voiceRemote } from './voice-remote';
import { voiceGroup } from './voice-group';
import { telemetrySettings } from './telemetrySettings';
import { feedback } from './feedback';
import { telemetry } from './telemetry';
import { NEW_CHROME_ARG } from '../shared/chrome-flag';
import {
  PLUGIN_ISOLATED_PORT_CHANNEL,
  PLUGIN_ISOLATED_RUNTIME_ARG,
  PLUGIN_ISOLATION_PROBE_ARG,
  PLUGIN_ISOLATION_PROBE_PORT_CHANNEL,
} from '../shared/plugin-protocol-url';
import { parseWindowsPtyArg } from '../shared/windows-pty';
import { chat } from './chat';
import { dispatcher } from './dispatcher';
import { actions } from './actions';
import { scribe } from './scribe';
import { htmlPreview } from './html-preview';
import { agentArtifact } from './agentArtifact';

export const api = {
  agentArtifact,
  platform: process.platform as 'darwin' | 'win32' | 'linux',
  /** Main starts every window with the new chrome layout, so this is always true in the app (#3983). */
  newChromeLayout: process.argv.includes(NEW_CHROME_ARG),
  /** Windows only: the local pty backend, for xterm's `windowsPty` option. */
  windowsPty: parseWindowsPtyArg(process.argv),
  getPathForFile: (file: File) => webUtils.getPathForFile(file),
  /**
   * Generic settings bridge — routes get/save by definition key.
   * Eliminates per-setting preload boilerplate: no new methods needed
   * when adding a setting via createManagedSettings().
   */
  settings: {
    get: (key: string): Promise<unknown> => {
      const ch = settingsChannels(key);
      return ipcRenderer.invoke(ch.get);
    },
    save: (key: string, value: unknown, ...extraArgs: unknown[]): Promise<void> => {
      const ch = settingsChannels(key);
      return ipcRenderer.invoke(ch.save, value, ...extraArgs);
    },
  },
  ...pty,
  ...project,
  ...agent,
  ...git,
  ...agentSettings,
  ...managedAgents,
  mcpInstall,
  ...legacyDefaults,
  ...file,
  ...plugin,
  ...marketplace,
  ...log,
  ...processApi,
  ...app,
  ...annex,
  ...annexClient,
  ...window,
  ...groupProject,
  ...mcpBinding,
  ...panelBrowser,
  ...agentPanel,
  ...canvas,
  ...hookServer,
  ...goobers,
  ...voice,
  ...voiceRemote,
  ...voiceGroup,
  ...telemetrySettings,
  ...feedback,
  ...telemetry,
  ...chat,
  ...dispatcher,
  ...actions,
  ...scribe,
  htmlPreview,
};

export type ClubhouseAPI = typeof api;

// Embedded preview documents never receive the app bridge or privileged listeners.
if (process.isMainFrame) {
  contextBridge.exposeInMainWorld('clubhouse', api);

  // A file dropped where no surface takes it must not navigate the app window.
  if (typeof globalThis.document !== 'undefined') {
    installFileDropGuard(globalThis.document);
  }

  // Only the app's top frame installs the native content-menu fallback.
  if (typeof globalThis.window !== 'undefined' && globalThis.window.top === globalThis.window) {
    installContentContextMenu(globalThis.window, (context) => ipcRenderer.invoke(IPC.APP.CONTENT_CONTEXT_MENU, context));

    // E2E-only one-shot MessagePort relay for the plugin isolation spike (#4939).
    // Completely dormant unless main passed PLUGIN_ISOLATION_PROBE_ARG.
    if (process.argv.includes(PLUGIN_ISOLATION_PROBE_ARG)) {
      ipcRenderer.on(PLUGIN_ISOLATION_PROBE_PORT_CHANNEL, (event, payload) => {
        const port = event.ports?.[0];
        if (!port) return;
        globalThis.window.postMessage({ type: PLUGIN_ISOLATION_PROBE_PORT_CHANNEL, payload }, '*', [port]);
      });
    }

    // One-shot MessagePort relay for the isolated plugin runtime host (#4939 step 4).
    // Completely dormant in production unless main passed PLUGIN_ISOLATED_RUNTIME_ARG.
    if (process.argv.includes(PLUGIN_ISOLATED_RUNTIME_ARG)) {
      ipcRenderer.on(PLUGIN_ISOLATED_PORT_CHANNEL, (event, payload) => {
        const port = event.ports?.[0];
        if (!port) return;
        globalThis.window.postMessage({ type: PLUGIN_ISOLATED_PORT_CHANNEL, payload }, '*', [port]);
      });
    }
  }
}
