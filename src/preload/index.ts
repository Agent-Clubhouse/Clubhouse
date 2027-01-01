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
import { voice } from './voice';
import { voiceRemote } from './voice-remote';
import { telemetrySettings } from './telemetrySettings';
import { feedback } from './feedback';
import { telemetry } from './telemetry';
import { NEW_CHROME_ARG } from '../shared/chrome-flag';
import { parseWindowsPtyArg } from '../shared/windows-pty';
import { parseBootThemeArg, type BootThemePalette } from '../shared/boot-theme';
import { chat } from './chat';
import { dispatcher } from './dispatcher';
import { actions } from './actions';
import { scribe } from './scribe';
import { remoteMcp } from './remoteMcp';
import { htmlPreview } from './html-preview';
import { agentArtifact } from './agentArtifact';

export const api = {
  agentArtifact,
  platform: process.platform as 'darwin' | 'win32' | 'linux',
  /** Main starts every window with the new chrome layout, so this is always true in the app (#3983). */
  newChromeLayout: process.argv.includes(NEW_CHROME_ARG),
  /** Windows only: the local pty backend, for xterm's `windowsPty` option. */
  windowsPty: parseWindowsPtyArg(process.argv),
  /** A palette for the first paint, when main sent one (#2755). Read by index.html. */
  bootTheme: parseBootThemeArg(process.argv),
  currentBootTheme: (process.isMainFrame ? ipcRenderer.sendSync(IPC.APP.BOOT_THEME) : null) as BootThemePalette | null,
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
  ...voice,
  ...voiceRemote,
  ...telemetrySettings,
  ...feedback,
  ...telemetry,
  ...chat,
  ...dispatcher,
  ...actions,
  ...scribe,
  ...remoteMcp,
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
  }
}
