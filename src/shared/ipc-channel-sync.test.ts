/**
 * IPC Channel Sync Test — structural test verifying that every channel defined
 * in ipc-channels.ts is wired up in both handler registration (main process)
 * and preload bridge exposure (renderer process).
 *
 * This catches silent runtime failures where:
 * - A channel is defined but has no handler (renderer invokes into nothing)
 * - A channel is defined but not exposed in preload (renderer can't call it)
 * - A handler or preload references a channel that no longer exists
 *
 * Channel definitions are imported at runtime (not parsed with regex), making
 * the test resilient to formatting changes in ipc-channels.ts. Cross-file
 * wiring checks use simple string presence which is stable across formatters.
 *
 * @see https://github.com/Agent-Clubhouse/Clubhouse/issues/238
 */
import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { IPC } from './ipc-channels';

const { invoke, exposeInMainWorld, on, removeListener } = vi.hoisted(() => ({
  invoke: vi.fn(),
  exposeInMainWorld: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
}));

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld },
  ipcRenderer: { invoke, send: vi.fn(), on, removeListener },
  webUtils: { getPathForFile: vi.fn() },
}));

import { api } from '../preload/index';

const ROOT = path.resolve(__dirname, '..');

/** Read all handler files and concatenate their contents */
function readAllHandlerFiles(): string {
  const handlersDir = path.join(ROOT, 'main', 'ipc');
  const files = fs.readdirSync(handlersDir)
    .filter((f) => f.endsWith('-handlers.ts') && !f.endsWith('.test.ts'));
  return files.map((f) => fs.readFileSync(path.join(handlersDir, f), 'utf-8')).join('\n');
}

/** Read all preload bridge files and concatenate their contents */
function readAllPreloadFiles(names?: readonly string[]): string {
  const preloadDir = path.join(ROOT, 'preload');
  const files = fs.readdirSync(preloadDir)
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && (!names || names.includes(f)));
  return files.map((f) => fs.readFileSync(path.join(preloadDir, f), 'utf-8')).join('\n');
}

/**
 * Build a dotted path map from the IPC object at runtime.
 * e.g. IPC.PTY.DATA -> 'pty:data'
 *
 * This replaces the old regex-based `extractChannelMap` which parsed the
 * source text line-by-line and was fragile to formatting changes.
 */
function buildChannelMap(): Map<string, string> {
  const map = new Map<string, string>();
  for (const [group, channels] of Object.entries(IPC)) {
    for (const [key, value] of Object.entries(channels as Record<string, string>)) {
      map.set(`IPC.${group}.${key}`, value);
    }
  }
  return map;
}

// ─── Channel classification ───────────────────────────────────────────────
//
// Some channels are "event-only" — they are sent from main→renderer via
// webContents.send() and the renderer listens with ipcRenderer.on().
// These channels do NOT need an ipcMain.handle() or ipcMain.on() registration.
//
// Some channels are bidirectional (e.g. HUB_STATE_CHANGED is sent from renderer
// to main AND from main to renderer). These still need main-side handling.
//
// Channels that are renderer→main (ipcRenderer.send or ipcRenderer.invoke)
// MUST have a corresponding ipcMain.handle() or ipcMain.on().

/** Guest-only channels are handled in services/agent-artifact-sandbox.ts,
 * never app-wide main/ipc handlers. Behavior is verified in agent-artifact-sandbox.test.ts
 * and the real Electron e2e/agent-artifact-sandbox-proof.spec.ts. */
const ISOLATED_GUEST_SANDBOX_CHANNELS = new Set([
  'IPC.AGENT_ARTIFACT.DOCUMENT',
  'IPC.AGENT_ARTIFACT.DATA',
  'IPC.AGENT_ARTIFACT.DELTA',
]);

/** Renderer→main replies a main service listens for itself, not a main/ipc handler.
 * Behavior is verified against the real listener: the flush reply in canvas-flush.test.ts. */
const SERVICE_LISTENED_CHANNELS = new Set([
  'IPC.CANVAS_CMD.FLUSH_RESULT',
]);

/**
 * Channels that are ONLY used for main→renderer events.
 * The main process sends these via webContents.send() and the renderer
 * subscribes via ipcRenderer.on(). No ipcMain handler is needed.
 */
const MAIN_TO_RENDERER_ONLY_CHANNELS = new Set([
  'IPC.MCP_BINDING.AGENT_CONNECTION_CHANGED',
  'IPC.PTY.DATA',
  'IPC.PANEL_BROWSER.STATE_CHANGED',
  'IPC.PROJECT.STATE_CHANGED',
  'IPC.MANAGED.CHANGED',
  'IPC.AGENT.FINISHED_QUICK_CHANGED',
  'IPC.PTY.EXIT',
  'IPC.PTY.RESIZED',
  'IPC.AGENT.HOOK_EVENT',
  'IPC.AGENT.AGENT_WAKING',
  'IPC.AGENT.AGENT_AWOKE',
  'IPC.AGENT.AGENT_WAKE_FAILED',
  'IPC.AGENT.AGENT_MATERIALIZATION_FAILED',
  'IPC.AGENT.AGENT_SLEEPING',
  'IPC.AGENT.AGENT_SLEEP_REASON',
  'IPC.AGENT.HELPER_DISPOSE_REQUEST',
  'IPC.AGENT.HELPER_START_REQUEST',
  'IPC.AGENT.HELPER_START_REQUESTS_CLOSED',
  'IPC.APP.NOTIFICATION_CLICKED',
  'IPC.APP.AGENT_ATTENTION',
  'IPC.APP.NOTICE',
  'IPC.APP.OPEN_SETTINGS',
  'IPC.APP.OPEN_ABOUT',
  'IPC.APP.THEME_CHANGED',
  'IPC.APP.ORCHESTRATION_SETTINGS_CHANGED',

  'IPC.APP.UPDATE_STATUS_CHANGED',
  'IPC.ANNEX.STATUS_CHANGED',
  'IPC.ANNEX.AGENT_SPAWNED',
  'IPC.ANNEX.AGENT_UPDATED',
  'IPC.ANNEX.PEERS_CHANGED',
  'IPC.ANNEX.LOCK_STATE_CHANGED',
  'IPC.ANNEX_CLIENT.SATELLITES_CHANGED',
  'IPC.ANNEX_CLIENT.SATELLITE_EVENT',
  'IPC.ANNEX_CLIENT.DISCOVERED_CHANGED',
  'IPC.MARKETPLACE.PLUGIN_UPDATES_CHANGED',
  // Host work is pushed to the selected renderer; claims/replies use separate invoke channels.
  'IPC.MARKETPLACE.HOST_TASK',
  'IPC.MCP_BINDING.TOOL_ACTIVITY',
  // Canvas command bridge: REQUEST is main→renderer push, RESULT is handled in canvas-command.ts
  'IPC.CANVAS_CMD.REQUEST',
  'IPC.CANVAS_CMD.RESULT',
  // The flush request is pushed to renderers; canvas-flush.ts handles the response.
  'IPC.CANVAS_CMD.FLUSH_REQUEST',
  // Command palette bridge: REQUEST is main→renderer push, RESULT is handled in command-palette-bridge.ts
  'IPC.CMD_PALETTE.REQUEST',
  'IPC.CMD_PALETTE.RESULT',
  // Durable-agent permission queue: both are broadcast main→renderer from
  // hook-server.ts as requests are created and settled. The renderer's
  // approve/deny travels back over IPC.AGENT.RESOLVE_PENDING_PERMISSION.
  'IPC.AGENT.PERMISSION_PENDING',
  'IPC.AGENT.PERMISSION_SETTLED',
  'IPC.WINDOW.NAVIGATE_TO_AGENT',
  'IPC.WINDOW.REQUEST_AGENT_STATE',
  'IPC.WINDOW.REQUEST_HUB_STATE',
  'IPC.WINDOW.REQUEST_HUB_MUTATION',
  'IPC.FILE.WATCH_EVENT',
  'IPC.APP.DEV_SIMULATE_UPDATE_RESTART', // Dev-only: handler registered behind !app.isPackaged guard
  // Protocol activation is pushed main→renderer via webContents.send when a
  // clubhouse:// link is opened while the app is running (see protocol-service.ts).
  'IPC.APP.PROTOCOL_ACTION',
  // Telemetry enabled/level changes are broadcast main→renderer (telemetry spec §6.2).
  'IPC.TELEMETRY.STATE_CHANGED',
  // A paired computer saved a plugin directory setting; windows reload what they hold in memory.
  'IPC.PLUGIN.SETTING_SYNCED',
  // A paired computer set or removed an agent icon; windows re-read the image.
  'IPC.AGENT.ICON_CHANGED',
  // Chat → Terminal / driver fallback notices are broadcast main→renderer from chat-spawn.ts.
  'IPC.CHAT.RUNTIME_NOTICE',
  // Framebriar feedback status is broadcast main→renderer from feedback-handlers.ts.
  'IPC.FEEDBACK.STATUS_CHANGED',
  // Dispatcher state is broadcast main→renderer from dispatcher-service.ts.
  'IPC.DISPATCHER.CHANGED',
  // Actions changes and notices are broadcast main→renderer from services/actions.
  'IPC.ACTIONS.CHANGED',
  // Scribe starts, ends and notes are broadcast main→renderer from services/scribe and scribe-tools.ts.
  'IPC.SCRIBE.CHANGED',
  // Remote MCP server status is broadcast main→renderer from services/remote-mcp.
  'IPC.REMOTE_MCP.CHANGED',
]);

/**
 * Channels where the renderer sends to main AND main also broadcasts back.
 * These need main-side handling (ipcMain.on) but are also used as events.
 * Kept for documentation purposes.
 */
const _BIDIRECTIONAL_CHANNELS = new Set([
  'IPC.WINDOW.HUB_STATE_CHANGED',
]);

describe('IPC Channel Sync', () => {
  it('keeps the app preload API separate from the dedicated Agent Artifact guest bridge', () => {
    const guestKeys = ['DOCUMENT', 'DATA', 'DELTA'] as const;
    expect([...ISOLATED_GUEST_SANDBOX_CHANNELS]).toEqual(guestKeys.map(key => `IPC.AGENT_ARTIFACT.${key}`));
    expect(guestKeys.map(key => IPC.AGENT_ARTIFACT[key])).toEqual(['agent-artifact:document', 'agent-artifact:data', 'agent-artifact:delta']);
    const trustedSource = readAllPreloadFiles(['index.ts', 'agentArtifact.ts']);
    for (const key of guestKeys) {
      expect(trustedSource).not.toContain(`IPC.AGENT_ARTIFACT.${key}`);
      expect(trustedSource).not.toContain(`AGENT_ARTIFACT_IPC.${key}`);
      expect(trustedSource).not.toContain(IPC.AGENT_ARTIFACT[key]);
    }
    expect(Object.keys(api.agentArtifact).sort()).toEqual([
      'clear', 'close', 'confirm', 'consent', 'deleteSnapshots', 'drafts', 'frame', 'input', 'list', 'mentionTargets', 'observe', 'open',
      'pins', 'previewChanges', 'previewComment', 'previewDraft', 'previewReply', 'removeDraft', 'saveDraft', 'setBounds', 'status', 'storage',
    ]);
    expect(Object.values(api.agentArtifact).every(method => typeof method === 'function')).toBe(true);
    expect(api).not.toHaveProperty('agentArtifacts');
    for (const key of ['document', 'data', 'delta']) {
      expect(api.agentArtifact).not.toHaveProperty(key);
      expect(api).not.toHaveProperty(key);
    }
  });

  describe('typed project channel contract', () => {
    it('passes through the Git overview snapshot and manual refresh flag', async () => {
      const snapshot = { repository: null, pullRequests: { status: 'not_git_repo', items: [] } };
      invoke.mockResolvedValueOnce(snapshot);

      await expect(api.git.projectOverview('/tmp/project', true)).resolves.toEqual(snapshot);
      expect(invoke).toHaveBeenCalledWith(IPC.GIT.PROJECT_OVERVIEW, '/tmp/project', true);
    });

    it('preserves selected and canceled responses through the preload wrapper', async () => {
      invoke.mockResolvedValueOnce('/tmp/project').mockResolvedValueOnce(null);

      await expect(api.project.pickDirectory()).resolves.toBe('/tmp/project');
      await expect(api.project.pickDirectory()).resolves.toBeNull();

      expect(invoke).toHaveBeenNthCalledWith(1, IPC.PROJECT.PICK_DIR);
      expect(invoke).toHaveBeenNthCalledWith(2, IPC.PROJECT.PICK_DIR);
    });
  });

  it('listens for host marketplace tasks as pushes and removes the same listener', () => {
    const callback = vi.fn();
    const unsubscribe = api.marketplace.onHostTask(callback);
    expect(on).toHaveBeenCalledWith(IPC.MARKETPLACE.HOST_TASK, expect.any(Function));
    const listener = on.mock.calls[0][1];
    const task = { id: 'inert-task', operation: 'reviewed-operation', action: 'inspect' as const };
    listener({}, task);
    expect(callback).toHaveBeenCalledWith(task);
    expect(invoke).not.toHaveBeenCalled();
    unsubscribe();
    expect(removeListener).toHaveBeenCalledWith(IPC.MARKETPLACE.HOST_TASK, listener);
  });

  const channelMap = buildChannelMap();
  const allHandlersSource = readAllHandlerFiles();
  const preloadSource = readAllPreloadFiles();

  describe('all channels defined in ipc-channels.ts have a handler registered', () => {
    for (const [dottedPath, channelValue] of channelMap) {
      if (MAIN_TO_RENDERER_ONLY_CHANNELS.has(dottedPath) || ISOLATED_GUEST_SANDBOX_CHANNELS.has(dottedPath)
        || SERVICE_LISTENED_CHANNELS.has(dottedPath)) continue;

      it(`${dottedPath} ('${channelValue}') has a handler in src/main/ipc/`, () => {
        // Handler files reference channels via the IPC constant (e.g. IPC.PTY.SPAWN_SHELL)
        // or the raw channel string. Check for either.
        const shortPath = dottedPath.replace('IPC.', '');
        const hasConstRef = allHandlersSource.includes(shortPath) ||
          allHandlersSource.includes(dottedPath);
        const hasStringRef = allHandlersSource.includes(`'${channelValue}'`);
        expect(
          hasConstRef || hasStringRef,
          `Channel ${dottedPath} ('${channelValue}') is defined in ipc-channels.ts but has no handler registered in src/main/ipc/`,
        ).toBe(true);
      });
    }
  });

  /**
   * Channels that are deliberately NOT referenced in preload/index.ts.
   * These are main→renderer channels that have no preload bridge listener.
   */
  const NOT_IN_PRELOAD = new Set([
    // onHubMutation still incorrectly listens on HUB_MUTATION (renderer→main)
    // instead of REQUEST_HUB_MUTATION (main→renderer); tracked separately.
    'IPC.WINDOW.REQUEST_HUB_MUTATION',
  ]);

  describe('all channels defined in ipc-channels.ts are exposed in preload', () => {
    for (const [dottedPath, channelValue] of channelMap) {
      if (NOT_IN_PRELOAD.has(dottedPath)) continue;
      it(`${dottedPath} ('${channelValue}') is referenced in src/preload/index.ts`, () => {
        // Preload references channels via IPC.GROUP.KEY constants
        const shortPath = dottedPath.replace('IPC.', '');
        const hasConstRef = preloadSource.includes(shortPath) ||
          preloadSource.includes(dottedPath);
        const hasStringRef = preloadSource.includes(`'${channelValue}'`);
        expect(
          hasConstRef || hasStringRef,
          `Channel ${dottedPath} ('${channelValue}') is defined in ipc-channels.ts but not exposed in src/preload/index.ts`,
        ).toBe(true);
      });
    }
  });

  describe('handler files only reference channels that exist in ipc-channels.ts', () => {
    const allDottedPaths = new Set(channelMap.keys());

    it('no phantom channel references in handler files', () => {
      // Extract IPC.X.Y references from handler source — this pattern
      // matches property access identifiers which are formatting-resilient
      const ipcRefPattern = /IPC\.(\w+)\.(\w+)/g;
      let match: RegExpExecArray | null;
      const phantoms: string[] = [];

      while ((match = ipcRefPattern.exec(allHandlersSource)) !== null) {
        const ref = match[0];
        if (!allDottedPaths.has(ref)) {
          phantoms.push(ref);
        }
      }

      expect(
        phantoms,
        `Handler files reference IPC channels that don't exist in ipc-channels.ts: ${phantoms.join(', ')}`,
      ).toEqual([]);
    });
  });

  describe('preload only references channels that exist in ipc-channels.ts', () => {
    const allDottedPaths = new Set(channelMap.keys());

    it('no phantom channel references in preload', () => {
      const ipcRefPattern = /IPC\.(\w+)\.(\w+)/g;
      let match: RegExpExecArray | null;
      const phantoms: string[] = [];

      while ((match = ipcRefPattern.exec(preloadSource)) !== null) {
        const ref = match[0];
        if (!allDottedPaths.has(ref)) {
          phantoms.push(ref);
        }
      }

      expect(
        phantoms,
        `Preload references IPC channels that don't exist in ipc-channels.ts: ${phantoms.join(', ')}`,
      ).toEqual([]);
    });
  });

  describe('channel string values are unique (no duplicates)', () => {
    it('every channel string is unique', () => {
      const seen = new Map<string, string>();
      const dupes: string[] = [];

      for (const [dottedPath, value] of channelMap) {
        if (seen.has(value)) {
          dupes.push(`${value} is used by both ${seen.get(value)} and ${dottedPath}`);
        }
        seen.set(value, dottedPath);
      }

      expect(dupes, `Duplicate channel strings found: ${dupes.join('; ')}`).toEqual([]);
    });
  });

  describe('channel string values match their namespace', () => {
    it('every channel string starts with its group prefix', () => {
      const mismatches: string[] = [];
      for (const [dottedPath, value] of channelMap) {
        // Extract group from dotted path: IPC.PTY.DATA -> pty
        // Replace underscores with dashes since channel strings use dashes (e.g. ANNEX_CLIENT -> annex-client)
        const group = dottedPath.split('.')[1].toLowerCase().replace(/_/g, '-');
        const prefix = value.split(':')[0];
        if (group !== prefix) {
          mismatches.push(`${dottedPath} has value '${value}' but expected prefix '${group}:'`);
        }
      }
      expect(
        mismatches,
        `Channel string/group prefix mismatches: ${mismatches.join('; ')}`,
      ).toEqual([]);
    });
  });
});
