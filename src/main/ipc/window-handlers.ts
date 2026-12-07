import { BrowserWindow, ipcMain } from 'electron';
import { popoutOpened } from '../telemetry/feature-events';
import { IPC } from '../../shared/ipc-channels';
import { getSettings as getThemeSettings } from '../services/theme-service';
import { getThemeColorsForTitleBar } from '../title-bar-colors';
import { appLog } from '../services/log-service';
import { applyWindowSecurityGuards } from '../window-security-guards';
import { withHostListener, withHostSender, withHostValidatedArgs, stringArg, numberArg, objectArg } from './validation';
import { newChromeEnabled, titleBarOptions } from '../window-chrome';
import { NEW_CHROME_ARG } from '../../shared/chrome-flag';
import { windowsPtyLaunchArgs } from '../util/windows-pty';
import type { CanvasPopoutReveal, CanvasPopoutRevealResult } from '../../shared/canvas-index-types';
import { isCanvasTargetView } from '../../shared/canvas-persistence';

declare const MAIN_WINDOW_WEBPACK_ENTRY: string;
declare const MAIN_WINDOW_PRELOAD_WEBPACK_ENTRY: string;

export interface PopoutParams {
  type: 'agent' | 'canvas';
  agentId?: string;
  canvasId?: string;
  projectId?: string;
  title?: string;
}

interface PopoutEntry {
  window: BrowserWindow;
  params: PopoutParams;
}

interface AgentStateSnapshot {
  agents: Record<string, unknown>;
  agentDetailedStatus: Record<string, unknown>;
  agentIcons: Record<string, string>;
}

interface CanvasStateSnapshot {
  canvasId: string;
  name: string;
  views: unknown[];
  viewport: { panX: number; panY: number; zoom: number };
  nextZIndex: number;
  zoomedViewId: string | null;
}

const EMPTY_AGENT_STATE: AgentStateSnapshot = { agents: {}, agentDetailedStatus: {}, agentIcons: {} };

/** Reduced timeout for relay round-trips (was 5s). */
const RELAY_TIMEOUT_MS = 1500;

const popoutWindows = new Map<number, PopoutEntry>();
const pendingCanvasReveals = new Map<string, {
  request: CanvasPopoutReveal;
  owner: Electron.WebContents;
  destination: BrowserWindow;
  finish: (result: CanvasPopoutRevealResult) => void;
}>();

// ── State caches ──────────────────────────────────────────────────────────
// The main renderer broadcasts state changes which we cache here.
// GET_AGENT_STATE / GET_CANVAS_STATE can serve from cache instantly instead
// of performing a round-trip relay.

let cachedAgentState: AgentStateSnapshot | null = null;

/** Canvas state keyed by canvasId. */
const cachedCanvasState = new Map<string, CanvasStateSnapshot>();

// ── Batching ──────────────────────────────────────────────────────────────
// When the cache is cold (e.g. first popout before any broadcast),
// concurrent GET requests are batched so only one relay round-trip fires.

let pendingAgentRelay: Promise<AgentStateSnapshot> | null = null;
let relayInProgress = false;

/** @internal Reset module state for testing. */
export function _resetForTesting(): void {
  for (const pending of pendingCanvasReveals.values()) {
    pending.finish({ requestId: pending.request.requestId, error: 'Canvas navigation reset.' });
  }
  popoutWindows.clear();
  cachedAgentState = null;
  cachedCanvasState.clear();
  pendingAgentRelay = null;
  relayInProgress = false;
}

function getThemeColors(): { bg: string; mantle: string; text: string } {
  try {
    const { themeId } = getThemeSettings();
    return getThemeColorsForTitleBar(themeId);
  } catch {
    return getThemeColorsForTitleBar('catppuccin-mocha');
  }
}

/** Open pop-out windows with a label for each, in the order they opened. */
export function listPopoutWindows(): Array<{ window: BrowserWindow; label: string }> {
  return [...popoutWindows.values()]
    .filter((e) => !e.window.isDestroyed())
    .map((e) => ({ window: e.window, label: e.params.title || (e.params.type === 'canvas' ? 'Canvas window' : 'Agent window') }));
}

export function findMainWindow(): BrowserWindow | undefined {
  return BrowserWindow.getAllWindows().find(
    (w) => !popoutWindows.has(w.id) && !w.isDestroyed(),
  );
}

/**
 * Relay agent state from the main renderer. Batches concurrent requests
 * so only one IPC round-trip is fired.
 */
function relayAgentState(): Promise<AgentStateSnapshot> {
  // Batch concurrent requests onto the in-flight relay first.
  if (pendingAgentRelay) return pendingAgentRelay;
  // Break circular relay chains (popout → main → popout → ...) when no relay is pending.
  if (relayInProgress) return Promise.resolve(cachedAgentState ?? EMPTY_AGENT_STATE);

  relayInProgress = true;
  pendingAgentRelay = new Promise<AgentStateSnapshot>((resolve) => {
    const mainWindow = findMainWindow();
    if (!mainWindow) {
      resolve(EMPTY_AGENT_STATE);
      return;
    }

    const requestId = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
    const channel = `${IPC.WINDOW.AGENT_STATE_RESPONSE}:${requestId}`;

    // LB-IPC-001: use ipcMain.on + explicit removeListener in both paths so the
    // same function reference is removed regardless of HMR or rapid popout cycles.
    // ipcMain.once wraps the handler internally, making removeListener unreliable.
    const handler = withHostListener((_e, state: AgentStateSnapshot) => {
      ipcMain.removeListener(channel, handler);
      clearTimeout(timeout);
      cachedAgentState = state;
      resolve(state);
    }, channel);

    const timeout = setTimeout(() => {
      ipcMain.removeListener(channel, handler);
      resolve(cachedAgentState ?? EMPTY_AGENT_STATE);
    }, RELAY_TIMEOUT_MS);

    ipcMain.on(channel as any, handler);
    mainWindow.webContents.send(IPC.WINDOW.REQUEST_AGENT_STATE, requestId);
  }).finally(() => {
    pendingAgentRelay = null;
    relayInProgress = false;
  });

  return pendingAgentRelay;
}

function broadcastToPopouts(channel: string, ...args: any[]): void {
  for (const [, entry] of popoutWindows) {
    if (!entry.window.isDestroyed()) {
      entry.window.webContents.send(channel, ...args);
    }
  }
}

/** Notify the main renderer that the set of active popouts has changed. */
function broadcastPopoutsChanged(): void {
  const mainWindow = findMainWindow();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(IPC.WINDOW.POPOUTS_CHANGED);
  }
}

export function registerWindowHandlers(): void {
  ipcMain.handle(IPC.WINDOW.CREATE_POPOUT, withHostValidatedArgs(
    [objectArg<PopoutParams>({
      validate: (v, name) => {
        if (v.type !== 'agent' && v.type !== 'canvas') throw new Error(`${name}.type must be 'agent' or 'canvas'`);
      },
    })],
    (_event, params) => {
    // One window per agent: asking again brings the open one forward (#3235).
    if (params.type === 'agent' && params.agentId) {
      for (const [id, entry] of popoutWindows) {
        if (entry.window.isDestroyed() || entry.params.type !== 'agent' || entry.params.agentId !== params.agentId) continue;
        if (entry.window.isMinimized()) entry.window.restore();
        entry.window.focus();
        return id;
      }
    }
    popoutOpened(params.type);
    const themeColors = getThemeColors();

    const additionalArguments = [
      `--popout-type=${params.type}`,
    ];
    if (params.agentId) additionalArguments.push(`--popout-agent-id=${params.agentId}`);
    if (params.canvasId) additionalArguments.push(`--popout-canvas-id=${params.canvasId}`);
    if (params.projectId) additionalArguments.push(`--popout-project-id=${params.projectId}`);
    // The popout's own title bar shows it (a canvas popout shows the canvas name).
    if (params.title) additionalArguments.push(`--popout-title=${encodeURIComponent(params.title)}`);
    // Popouts get the same layout as the main window, for their bare title bar.
    if (newChromeEnabled()) additionalArguments.push(NEW_CHROME_ARG);
    additionalArguments.push(...windowsPtyLaunchArgs());

    const win = new BrowserWindow({
      width: 800,
      height: 600,
      minWidth: 400,
      minHeight: 300,
      title: params.title || `Clubhouse — ${params.type === 'agent' ? 'Agent' : 'Canvas'}`,
      show: false,
      ...titleBarOptions(process.platform, newChromeEnabled(), themeColors),
      backgroundColor: themeColors.bg,
      webPreferences: {
        preload: MAIN_WINDOW_PRELOAD_WEBPACK_ENTRY,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        webviewTag: true,
        additionalArguments,
      },
    });

    const windowId = win.id;
    popoutWindows.set(windowId, { window: win, params });

    win.loadURL(MAIN_WINDOW_WEBPACK_ENTRY);

    // Apply the same security guards as the main window
    applyWindowSecurityGuards(win, MAIN_WINDOW_WEBPACK_ENTRY);

    win.once('ready-to-show', () => {
      win.show();
    });

    win.on('closed', () => {
      popoutWindows.delete(windowId);
      broadcastPopoutsChanged();
      appLog('core:window', 'info', 'Pop-out window closed', { meta: { windowId } });
    });

    appLog('core:window', 'info', 'Pop-out window created', {
      meta: { windowId, type: params.type, agentId: params.agentId },
    });

    broadcastPopoutsChanged();
    return windowId;
  }, IPC.WINDOW.CREATE_POPOUT));

  ipcMain.handle(IPC.WINDOW.CLOSE_POPOUT, withHostValidatedArgs(
    [numberArg({ integer: true })],
    (_event, windowId) => {
    const entry = popoutWindows.get(windowId);
    if (entry && !entry.window.isDestroyed()) {
      entry.window.close();
    }
    popoutWindows.delete(windowId);
  }, IPC.WINDOW.CLOSE_POPOUT));

  ipcMain.handle(IPC.WINDOW.LIST_POPOUTS, withHostSender(() => {
    const list: Array<{ windowId: number; params: PopoutParams }> = [];
    const staleIds: number[] = [];
    for (const [windowId, entry] of popoutWindows) {
      if (!entry.window.isDestroyed()) {
        list.push({ windowId, params: entry.params });
      } else {
        staleIds.push(windowId);
      }
    }
    // Clean up stale entries for destroyed windows
    for (const id of staleIds) {
      popoutWindows.delete(id);
    }
    return list;
  }, IPC.WINDOW.LIST_POPOUTS));

  ipcMain.handle(IPC.WINDOW.FOCUS_MAIN, withHostValidatedArgs(
    [stringArg({ optional: true }), stringArg({ optional: true, maxLength: 64 })],
    (_event, agentId, target) => {
    const mainWindow = findMainWindow();
    if (!mainWindow && target === 'connections') throw new Error('The main window is not open.');
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
      // A target is a page the main window opens for that agent: the Dispatcher's
      // settings or setup, asked for from its popout (#3235).
      if (agentId && target) {
        mainWindow.webContents.send(IPC.WINDOW.NAVIGATE_TO_AGENT, agentId, target);
      } else if (agentId) {
        mainWindow.webContents.send(IPC.WINDOW.NAVIGATE_TO_AGENT, agentId);
      }
    }
  }, IPC.WINDOW.FOCUS_MAIN));

  ipcMain.handle(IPC.WINDOW.FOCUS_POPOUT, withHostValidatedArgs(
    [numberArg({ integer: true })],
    (_event, windowId) => {
    const entry = popoutWindows.get(windowId);
    if (entry && !entry.window.isDestroyed()) {
      if (entry.window.isMinimized()) entry.window.restore();
      entry.window.focus();
    }
  }, IPC.WINDOW.FOCUS_POPOUT));

  ipcMain.handle(IPC.WINDOW.REVEAL_CANVAS_POPOUT, withHostValidatedArgs(
    [objectArg<CanvasPopoutReveal>()],
    (event, request): Promise<CanvasPopoutRevealResult> => {
      if (!BrowserWindow.fromWebContents(event.sender)) throw new Error('Canvas navigation requires an application window.');
      if (typeof request.requestId !== 'string' || !request.requestId || request.requestId.length > 128
        || !Number.isInteger(request.windowId) || typeof request.canvasId !== 'string' || !request.canvasId
        || (request.projectId !== undefined && (typeof request.projectId !== 'string' || !request.projectId))
        || typeof request.viewId !== 'string' || !request.viewId || typeof request.targetId !== 'string' || !request.targetId
        || !['group-project', 'browser', 'terminal'].includes(request.targetKind)
        || !request.snapshot || request.snapshot.canvasId !== request.canvasId
        || !Array.isArray(request.snapshot.views) || !Array.isArray(request.groupProjects)) {
        throw new Error('Canvas reveal request is incomplete.');
      }
      const entry = popoutWindows.get(request.windowId);
      if (!entry || entry.window.isDestroyed() || entry.params.type !== 'canvas'
        || entry.params.canvasId !== request.canvasId || entry.params.projectId !== request.projectId) {
        throw new Error('The owning Canvas window is no longer available. Retry Open.');
      }
      if (pendingCanvasReveals.has(request.requestId)) throw new Error('Canvas navigation request ID is already in use.');
      for (const previous of pendingCanvasReveals.values()) {
        if (previous.destination === entry.window || previous.owner === event.sender) {
          previous.finish({ requestId: previous.request.requestId, error: 'Canvas navigation was superseded.' });
        }
      }
      return new Promise((resolve) => {
        const unavailable = () => finish({ requestId: request.requestId, error: 'The Canvas window closed before its target was revealed. Retry Open.' });
        const timer = setTimeout(() => finish({
          requestId: request.requestId, error: 'The Canvas window did not reveal its target in time. Retry Open.',
        }), RELAY_TIMEOUT_MS);
        const finish = (result: CanvasPopoutRevealResult) => {
          if (!pendingCanvasReveals.delete(request.requestId)) return;
          clearTimeout(timer);
          entry.window.removeListener('closed', unavailable);
          event.sender.removeListener('destroyed', unavailable);
          if ('error' in result && !entry.window.isDestroyed()) {
            try {
              entry.window.webContents.send(IPC.WINDOW.CANCEL_CANVAS_POPOUT_REVEAL, request.requestId);
            } catch (error) {
              appLog('core:window', 'warn', 'Canvas reveal cancellation could not be delivered', {
                meta: { requestId: request.requestId, error: String(error) },
              });
            }
          }
          resolve(result);
        };
        pendingCanvasReveals.set(request.requestId, { request, owner: event.sender, destination: entry.window, finish });
        entry.window.on('closed', unavailable);
        event.sender.on('destroyed', unavailable);
        try {
          entry.window.webContents.send(IPC.WINDOW.REQUEST_CANVAS_POPOUT_REVEAL, request);
        } catch (error) {
          // telemetry-exempt: the exact delivery failure is returned to Open with retry.
          finish({ requestId: request.requestId, error: `Canvas reveal could not be delivered: ${String(error)}` });
        }
      });
    },
    IPC.WINDOW.REVEAL_CANVAS_POPOUT,
  ));
  ipcMain.on(IPC.WINDOW.CANCEL_CANVAS_POPOUT_REVEAL, withHostListener((event, requestId: unknown) => {
    if (typeof requestId !== 'string') return;
    const pending = pendingCanvasReveals.get(requestId);
    if (pending?.owner === event.sender) pending.finish({ requestId, error: 'Canvas navigation was canceled.' });
  }, IPC.WINDOW.CANCEL_CANVAS_POPOUT_REVEAL));
  ipcMain.on(IPC.WINDOW.CANVAS_POPOUT_REVEALED, withHostListener((event, result: CanvasPopoutRevealResult) => {
    if (!result || typeof result.requestId !== 'string') return;
    const pending = pendingCanvasReveals.get(result.requestId);
    if (!pending || pending.destination.webContents !== event.sender) return;
    const { request, destination } = pending;
    const current = popoutWindows.get(request.windowId);
    if (destination.isDestroyed() || current?.window !== destination || current.params.type !== 'canvas'
      || current.params.canvasId !== request.canvasId || current.params.projectId !== request.projectId) {
      pending.finish({ requestId: result.requestId, error: 'The owning Canvas window disappeared. Retry Open.' });
      return;
    }
    if ('error' in result) {
      pending.finish({ requestId: result.requestId, error: String(result.error) });
      return;
    }
    const vp = result.viewport;
    if (!vp || ![vp.panX, vp.panY, vp.zoom].every(Number.isFinite) || vp.zoom <= 0) {
      pending.finish({ requestId: result.requestId, error: 'The Canvas window returned an invalid reveal position. Retry Open.' });
      return;
    }
    const target = request.snapshot.views.find((raw) => raw && typeof raw === 'object'
      && 'id' in raw && raw.id === request.viewId);
    if (!target || typeof target !== 'object' || !('id' in target) || typeof target.id !== 'string'
      || !isCanvasTargetView({ ...target, id: target.id }, request.targetKind, request.targetId)) {
      pending.finish({ requestId: result.requestId, error: 'The requested target is no longer on this Canvas. Retry Open.' });
      return;
    }
    try {
      if (destination.isMinimized()) destination.restore();
      destination.focus();
      pending.finish(result);
    } catch (error) {
      // telemetry-exempt: Open displays the focus failure rather than claiming success.
      pending.finish({ requestId: result.requestId, error: `The Canvas window could not be focused: ${String(error)}` });
    }
  }, IPC.WINDOW.CANVAS_POPOUT_REVEALED));

  // ── Agent state sync ────────────────────────────────────────────────────
  //
  // The main renderer broadcasts AGENT_STATE_CHANGED on every store change.
  // We cache the latest snapshot and forward it to all popouts.
  // GET_AGENT_STATE serves from cache when available; otherwise it falls
  // back to a batched relay round-trip with a reduced 1.5s timeout.

  ipcMain.handle(IPC.WINDOW.GET_AGENT_STATE, withHostSender(() => {
    if (cachedAgentState) return cachedAgentState;
    return relayAgentState();
  }, IPC.WINDOW.GET_AGENT_STATE));

  // Forward relay responses from main renderer → keyed ipcMain listener
  ipcMain.on(IPC.WINDOW.AGENT_STATE_RESPONSE, withHostListener((_event, requestId: string, state: any) => {
    ipcMain.emit(`${IPC.WINDOW.AGENT_STATE_RESPONSE}:${requestId}`, _event, state);
  }, IPC.WINDOW.AGENT_STATE_RESPONSE));

  // Main renderer broadcasts agent state changes → cache + forward to popouts
  ipcMain.on(IPC.WINDOW.AGENT_STATE_CHANGED, withHostListener((_event, state: AgentStateSnapshot) => {
    cachedAgentState = state;
    broadcastToPopouts(IPC.WINDOW.AGENT_STATE_CHANGED, state);
  }, IPC.WINDOW.AGENT_STATE_CHANGED));

  // ── Plugin window title ─────────────────────────────────────────────
  ipcMain.handle(IPC.WINDOW.SET_TITLE, withHostValidatedArgs(
    [stringArg()],
    (event, title) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) {
      win.setTitle(title);
    }
  }, IPC.WINDOW.SET_TITLE));

  // ── Canvas state sync (leader/follower) ─────────────────────────────
  //
  // Same pattern as agent state: cache from CANVAS_STATE_CHANGED broadcasts,
  // serve from cache on GET_CANVAS_STATE, fall back to relay with timeout.

  ipcMain.handle(IPC.WINDOW.GET_CANVAS_STATE, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg({ optional: true })],
    (_event, canvasId, scope, projectId) => {
    const cached = cachedCanvasState.get(canvasId);
    if (cached) return cached;

    return new Promise((resolve) => {
      const mainWindow = findMainWindow();
      if (!mainWindow) {
        resolve(null);
        return;
      }

      const requestId = `canvas_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
      const channel = `${IPC.WINDOW.CANVAS_STATE_RESPONSE}:${requestId}`;

      const handler = withHostListener((_e, state: any) => {
        clearTimeout(timeout);
        if (state && state.canvasId) cachedCanvasState.set(state.canvasId, state);
        resolve(state);
      }, channel);

      const timeout = setTimeout(() => {
        ipcMain.removeListener(channel, handler);
        resolve(null);
      }, RELAY_TIMEOUT_MS);

      ipcMain.once(channel as any, handler);
      mainWindow.webContents.send(IPC.WINDOW.REQUEST_CANVAS_STATE, requestId, canvasId, scope, projectId);
    });
  }, IPC.WINDOW.GET_CANVAS_STATE));

  // Forward canvas state relay responses from the main renderer
  ipcMain.on(IPC.WINDOW.CANVAS_STATE_RESPONSE, withHostListener((_event, requestId: string, state: any) => {
    ipcMain.emit(`${IPC.WINDOW.CANVAS_STATE_RESPONSE}:${requestId}`, _event, state);
  }, IPC.WINDOW.CANVAS_STATE_RESPONSE));

  // Main renderer broadcasts canvas state changes → cache + forward to popouts + annex
  ipcMain.on(IPC.WINDOW.CANVAS_STATE_CHANGED, withHostListener((_event, state: any) => {
    if (state && state.canvasId) cachedCanvasState.set(state.canvasId, state);
    broadcastToPopouts(IPC.WINDOW.CANVAS_STATE_CHANGED, state);
    // Forward to annex controller clients
    if (state) {
      try {
        const annexServer = require('../services/annex-server');
        if (state.projectId) {
          annexServer.broadcastCanvasStateToClients(state.projectId, state);
        } else {
          // App-level (global scope) canvas — broadcast without projectId
          annexServer.broadcastAppCanvasStateToClients(state);
        }
      } catch {
        // Annex not available — ignore
      }
    }
  }, IPC.WINDOW.CANVAS_STATE_CHANGED));

  // Pop-out sends a canvas mutation → forward to main renderer
  ipcMain.on(IPC.WINDOW.CANVAS_MUTATION, withHostListener((_event, canvasId: string, scope: string, mutation: any, projectId?: string) => {
    const mainWindow = findMainWindow();
    if (mainWindow) {
      mainWindow.webContents.send(IPC.WINDOW.REQUEST_CANVAS_MUTATION, canvasId, scope, mutation, projectId);
    }
  }, IPC.WINDOW.CANVAS_MUTATION));

  // Pop-out asks the main window to reload durable agents for a project.
  // Used after a popout-initiated createDurable so the main window's agent
  // store picks up the new agent and its subsequent broadcasts include it.
  ipcMain.on(IPC.WINDOW.REQUEST_DURABLE_RELOAD, withHostListener((_event, projectId: string) => {
    const mainWindow = findMainWindow();
    if (mainWindow) {
      mainWindow.webContents.send(IPC.WINDOW.REQUEST_DURABLE_RELOAD, projectId);
    }
  }, IPC.WINDOW.REQUEST_DURABLE_RELOAD));

  // ELK layout — runs elkjs in the main process and returns positioned nodes + routed edges
  ipcMain.handle(IPC.CANVAS_CMD.ELK_LAYOUT, withHostValidatedArgs(
    [objectArg()],
    async (_event, input) => {
      const { layoutElk } = await import('../services/canvas-layout/elk-layout');
      return layoutElk(input);
    },
    IPC.CANVAS_CMD.ELK_LAYOUT,
  ));
}
