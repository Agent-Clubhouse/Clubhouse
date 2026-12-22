/**
 * Browser Widget MCP Tools — allows agents to interact with canvas browser widgets via CDP.
 * Phase 3 implementation.
 */

import { session, webContents } from 'electron';
import { canonical } from '../../../../shared/canonical';
import { agentRegistry } from '../../agent-registry';
import { callApprovalVersion } from '../../grant-requests';
import { requestBrowserEvaluateApproval } from '../../browser-evaluate-approval';
import { callerGrants, connectionToolOff } from '../grant-check';
import { BROWSER_WEBVIEW_PARTITION } from '../../../../shared/browser-partition';
import { bindingManager } from '../binding-manager';
import { panelBrowserOwner, isReservedPanelBrowserTargetId, parsePanelBrowserTargetId } from '../../../../shared/panel-browser';
import type { McpCommandDefinition } from '../mcp-adapter';
import { mcpAdapter } from '../mcp-adapter';
import type { McpToolResult } from '../types';
import { appLog } from '../../log-service';
import { requireString, numberWithDefault, stringWithDefault } from './validation';

/**
 * Read-only expressions that are safe to auto-allow without user confirmation.
 * Only simple property accesses and side-effect-free DOM queries qualify.
 */
const SAFE_EXPRESSION_PATTERNS: RegExp[] = [
  // Simple property reads from well-known objects
  /^document\.(title|URL|referrer|readyState|characterSet|contentType|domain|lastModified)$/,
  /^document\.body\.(innerText|textContent|innerHTML|outerHTML)$/,
  /^document\.documentElement\.(innerText|textContent|innerHTML|outerHTML)$/,
  /^window\.location\.(href|hostname|pathname|protocol|search|hash|origin|port|host)$/,
  /^(window\.)?location\.(href|hostname|pathname|protocol|search|hash|origin|port|host)$/,
  /^document\.head\.innerHTML$/,
  // querySelector/querySelectorAll with a string argument (read-only DOM query)
  /^document\.querySelector(All)?\('[^']*'\)\.(innerText|textContent|innerHTML|outerHTML|value|checked|src|href|id|className|tagName|getAttribute\('[^']*'\))$/,
  /^document\.querySelector(All)?\("[^"]*"\)\.(innerText|textContent|innerHTML|outerHTML|value|checked|src|href|id|className|tagName|getAttribute\("[^"]*"\))$/,
  // Simple querySelectorAll length
  /^document\.querySelectorAll\('[^']*'\)\.length$/,
  /^document\.querySelectorAll\("[^"]*"\)\.length$/,
  // getElementById
  /^document\.getElementById\('[^']*'\)\.(innerText|textContent|innerHTML|value|checked|src|href|id|className)$/,
  /^document\.getElementById\("[^"]*"\)\.(innerText|textContent|innerHTML|value|checked|src|href|id|className)$/,
];

/** Check if an expression is read-only and safe to auto-allow. */
export function isSafeExpression(expression: string): boolean {
  const trimmed = expression.trim();
  return SAFE_EXPRESSION_PATTERNS.some(pattern => pattern.test(trimmed));
}

/** Map of widgetId → webContentsId for registered browser webviews. */
const webviewRegistry = new Map<string, number>();

/** Map of webContentsId → boolean indicating if debugger is attached. */
const attachedDebuggers = new Map<number, boolean>();
const executionContexts = new Map<number, Map<number, { uniqueId: string; frameId: string }>>();
const pendingEvaluations = new Map<string, Set<() => void>>();

export const BROWSER_TAKEN_OVER_MESSAGE = 'User has taken over this Browser tab; agent control is paused until Hand back.';
const takenOverTargets = new Set<string>();
const targetEpochs = new Map<string, object>();
const interruptedEpochs = new WeakSet<object>();
const activityListeners = new Set<(targetId: string, driving: boolean, activity: symbol) => void>();
export function onBrowserActivity(listener: (targetId: string, driving: boolean, activity: symbol) => void): () => void {
  activityListeners.add(listener);
  return () => { activityListeners.delete(listener); };
}
export function isBrowserTakenOver(targetId: string): boolean { return takenOverTargets.has(targetId); }
export function setBrowserTakenOver(targetId: string, takenOver: boolean): void {
  if (takenOver) {
    takenOverTargets.add(targetId);
    const epoch = targetEpochs.get(targetId);
    if (epoch) interruptedEpochs.add(epoch);
    targetEpochs.set(targetId, {});
    for (const invalidate of pendingEvaluations.get(targetId) ?? []) invalidate();
  } else takenOverTargets.delete(targetId);
}
function assertBrowserControl(targetId: string): void {
  if (isBrowserTakenOver(targetId)) throw new Error(BROWSER_TAKEN_OVER_MESSAGE);
}
function registerBrowserCommand(def: McpCommandDefinition): void {
  mcpAdapter.registerMcpCommand({ ...def, handler: async (targetId, agentId, args) => {
    assertAgentBoundToWidget(agentId, targetId);
    if (isBrowserTakenOver(targetId)) return errorResult(BROWSER_TAKEN_OVER_MESSAGE);
    const epoch = targetEpochs.get(targetId);
    const paused = () => isBrowserTakenOver(targetId) || (epoch !== undefined && interruptedEpochs.has(epoch));
    const activity = Symbol();
    for (const listener of activityListeners) listener(targetId, true, activity);
    try {
      const result = await def.handler(targetId, agentId, args);
      return paused() ? errorResult(BROWSER_TAKEN_OVER_MESSAGE) : result;
    } catch (err) {
      if (paused()) return errorResult(BROWSER_TAKEN_OVER_MESSAGE);
      throw err;
    } finally { for (const listener of activityListeners) listener(targetId, false, activity); }
  } });
}

/** Console log buffer per webContentsId. */
const consoleBuffers = new Map<number, Array<{ level: string; text: string; timestamp: number }>>();
const MAX_CONSOLE_ENTRIES = 500;

/**
 * Point a Browser widget's agent tools at a webContents. The renderer sends the
 * id, so only a live Browser webview guest in the Browser's own session is
 * accepted. Anything else (the app window, a popout, another session) would let
 * an agent's click or evaluate reach a privileged page (#3869).
 */
/** Widgets whose last registration was refused, and why: the tools say so instead of "not ready". */
const refusedRegistrations = new Map<string, string>();

function notReadyMessage(widgetId: string): string {
  const reason = refusedRegistrations.get(widgetId);
  return reason
    ? `Browser widget registration was refused (${reason}): the app only lets agent tools reach a Browser webview`
    : 'Browser widget not found or not ready';
}

export function registerWebview(widgetId: string, webContentsId: number): boolean {
  if (isReservedPanelBrowserTargetId(widgetId)) {
    appLog('core:security', 'warn', 'Browser webview registration refused', { meta: { widgetId, webContentsId, reason: 'reserved-panel-target' } });
    return false;
  }
  return registerValidatedWebview(widgetId, webContentsId);
}

/** Main-only owned-tab entry point; never expose through legacy canvas IPC. */
export function registerOwnedPanelWebview(targetId: string, webContentsId: number): boolean {
  if (parsePanelBrowserTargetId(targetId) === null) return false;
  return registerValidatedWebview(targetId, webContentsId);
}

function registerValidatedWebview(widgetId: string, webContentsId: number): boolean {
  const refuse = (reason: string): false => {
    // Drop any earlier registration too, so a refused id never leaves a stale target.
    unregisterRegisteredWebview(widgetId);
    refusedRegistrations.set(widgetId, reason);
    appLog('core:security', 'warn', 'Browser webview registration refused', { meta: { widgetId, webContentsId, reason } });
    return false;
  };
  if (!Number.isInteger(webContentsId)) return refuse('invalid-id');
  const wc = webContents.fromId(webContentsId);
  if (!wc || wc.isDestroyed?.()) return refuse('not-found');
  if (wc.getType() !== 'webview') return refuse('not-a-webview');
  if (wc.session !== session.fromPartition(BROWSER_WEBVIEW_PARTITION)) return refuse('wrong-session');
  refusedRegistrations.delete(widgetId);
  if (webviewRegistry.has(widgetId) && webviewRegistry.get(widgetId) !== webContentsId) unregisterRegisteredWebview(widgetId);
  webviewRegistry.set(widgetId, webContentsId);
  if (!targetEpochs.has(widgetId)) targetEpochs.set(widgetId, {});
  appLog('core:mcp', 'debug', 'Webview registered', { meta: { widgetId, webContentsId } });
  return true;
}

export function unregisterWebview(widgetId: string): void {
  if (isReservedPanelBrowserTargetId(widgetId)) return;
  unregisterRegisteredWebview(widgetId);
}

/** Main-only counterpart to owned-tab registration. */
export function unregisterOwnedPanelWebview(targetId: string): void {
  if (parsePanelBrowserTargetId(targetId) === null) return;
  unregisterRegisteredWebview(targetId);
}

function unregisterRegisteredWebview(widgetId: string): void {
  for (const invalidate of pendingEvaluations.get(widgetId) ?? []) invalidate();
  const wcId = webviewRegistry.get(widgetId);
  if (wcId !== undefined) {
    detachDebugger(wcId);
    consoleBuffers.delete(wcId);
  }
  webviewRegistry.delete(widgetId);
  refusedRegistrations.delete(widgetId);
  targetEpochs.delete(widgetId);
  takenOverTargets.delete(widgetId);
}

function getWebContents(widgetId: string): Electron.WebContents | null {
  const wcId = webviewRegistry.get(widgetId);
  if (wcId === undefined) {
    appLog('core:mcp', 'warn', 'Widget lookup failed — not in registry', {
      meta: { widgetId, registeredWidgets: Array.from(webviewRegistry.keys()) },
    });
    return null;
  }
  const wc = webContents.fromId(wcId) || null;
  if (!wc) {
    appLog('core:mcp', 'warn', 'Widget lookup failed — webContents destroyed', {
      meta: { widgetId, webContentsId: wcId },
    });
  }
  if (!wc) return null;
  const epoch = targetEpochs.get(widgetId);
  const check = () => {
    assertBrowserControl(widgetId);
    if (epoch !== targetEpochs.get(widgetId)) throw new Error('Browser control changed; retry the request');
  };
  const debuggerProxy = new Proxy(wc.debugger, { get(target, property) {
    const value = Reflect.get(target, property);
    if (typeof value !== 'function') return value;
    return (...args: unknown[]) => { if (property === 'sendCommand' || property === 'attach') check(); return Reflect.apply(value, target, args); };
  } });
  return new Proxy(wc, { get(target, property) {
    if (property === 'debugger') return debuggerProxy;
    const value = Reflect.get(target, property);
    if (typeof value !== 'function') return value;
    return (...args: unknown[]) => { if (property === 'loadURL' || property === 'capturePage') check(); return Reflect.apply(value, target, args); };
  } });
}

async function ensureDebuggerAttached(wc: Electron.WebContents): Promise<void> {
  const wcId = wc.id;
  if (attachedDebuggers.get(wcId)) return;

  try {
    wc.debugger.attach('1.3');
    attachedDebuggers.set(wcId, true);

    // Install before Runtime.enable: it announces existing execution contexts.
    executionContexts.set(wcId, new Map());
    // Listen for console messages and the exact page worlds.
    wc.debugger.on('message', (_event: unknown, method: string, params: Record<string, unknown>) => {
      const contexts = executionContexts.get(wcId);
      if (method === 'Runtime.executionContextCreated') {
        const context = params.context as { id: number; uniqueId?: string; auxData?: { isDefault?: boolean; frameId?: string } };
        if (context?.auxData?.isDefault && context.uniqueId && context.auxData.frameId) {
          contexts?.set(context.id, { uniqueId: context.uniqueId, frameId: context.auxData.frameId });
        }
      } else if (method === 'Runtime.executionContextDestroyed') {
        contexts?.delete(params.executionContextId as number);
      } else if (method === 'Runtime.executionContextsCleared') {
        contexts?.clear();
      }
      if (method === 'Runtime.consoleAPICalled') {
        const buffer = consoleBuffers.get(wcId) || [];
        const args = (params.args as Array<{ type: string; value?: unknown; description?: string }>) || [];
        const text = args.map(a => a.description || String(a.value ?? '')).join(' ');
        buffer.push({
          level: typeof params.type === 'string' ? params.type : String(params.type ?? 'unknown'),
          text,
          timestamp: Date.now(),
        });
        // Cap buffer size
        while (buffer.length > MAX_CONSOLE_ENTRIES) buffer.shift();
        consoleBuffers.set(wcId, buffer);
      }
    });

    wc.debugger.on('detach', () => {
      attachedDebuggers.delete(wcId);
      consoleBuffers.delete(wcId);
      executionContexts.delete(wcId);
    });

    wc.on('destroyed', () => {
      attachedDebuggers.delete(wcId);
      consoleBuffers.delete(wcId);
      executionContexts.delete(wcId);
    });
    await wc.debugger.sendCommand('Runtime.enable');
    await wc.debugger.sendCommand('DOM.enable');
  } catch (err) {
    try { wc.debugger.detach(); } catch {
      // telemetry-exempt: Detaching an already detached debugger is harmless cleanup.
    }
    attachedDebuggers.delete(wcId);
    executionContexts.delete(wcId);
    appLog('core:mcp', 'error', 'Failed to attach debugger', {
      meta: { webContentsId: wcId, error: err instanceof Error ? err.message : String(err) },
    });
    throw err;
  }
}

function detachDebugger(wcId: number): void {
  if (!attachedDebuggers.get(wcId)) return;
  try {
    const wc = webContents.fromId(wcId);
    if (wc) wc.debugger.detach();
  } catch {
      // telemetry-exempt: Detaching an already detached debugger is harmless cleanup.
    }
  attachedDebuggers.delete(wcId);
  executionContexts.delete(wcId);
}

function textResult(text: string): McpToolResult {
  return { content: [{ type: 'text', text }] };
}

function errorResult(text: string): McpToolResult {
  return { content: [{ type: 'text', text }], isError: true };
}

/** Verify the agent has an active binding to the target widget. */
function assertAgentBoundToWidget(agentId: string, widgetId: string): void {
  if (widgetId.startsWith('panel-browser:') && panelBrowserOwner(widgetId) !== agentId) throw new Error('Panel Browser belongs to another agent');
  const bindings = bindingManager.getBindingsForAgent(agentId);
  const hasBrowserBinding = bindings.some(
    b => b.targetKind === 'browser' && b.targetId === widgetId,
  );
  if (!hasBrowserBinding) {
    appLog('core:mcp', 'warn', 'Browser tool rejected — agent not bound to widget', {
      meta: { agentId, widgetId },
    });
    throw new Error(`Agent ${agentId} is not connected to widget ${widgetId}`);
  }
}

/** For testing: clear all internal state. */
export function _resetForTesting(): void {
  for (const callbacks of pendingEvaluations.values()) for (const invalidate of callbacks) invalidate();
  pendingEvaluations.clear();
  takenOverTargets.clear();
  targetEpochs.clear();
  executionContexts.clear();
  webviewRegistry.clear();
  refusedRegistrations.clear();
  attachedDebuggers.clear();
  consoleBuffers.clear();
}

/** Register all browser widget tool templates. */
export function registerBrowserTools(): void {
  // browser__<id>__navigate
  registerBrowserCommand({
    id: 'browser.navigate',
    category: 'browser',
    label: 'Navigate',
    mcp: { targetKind: 'browser', nameSuffix: 'navigate', grant: { actions: ['browser.act'], target: 'bound' } },
    description: 'Navigate the browser widget to a URL.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'The URL to navigate to (http/https only).' },
      },
      required: ['url'],
    },
    handler: async (targetId, agentId, args) => {
    assertAgentBoundToWidget(agentId, targetId);
    const url = requireString(args, 'url');
    if (!url || (!url.startsWith('http://') && !url.startsWith('https://'))) {
      return errorResult('URL must start with http:// or https://');
    }
    const wc = getWebContents(targetId);
    if (!wc) return errorResult(notReadyMessage(targetId));

    try {
      await wc.loadURL(url);
      return textResult(`Navigated to ${url}`);
    } catch (err) {
      // telemetry-exempt: Return the failure to the MCP caller; page details may be private.
      return errorResult(`Navigation failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    },
  });

  // browser__<id>__screenshot
  registerBrowserCommand({
    id: 'browser.screenshot',
    category: 'browser',
    label: 'Screenshot',
    mcp: { targetKind: 'browser', nameSuffix: 'screenshot', grant: { actions: ['browser.read'], target: 'bound' } },
    description: 'Take a screenshot of the browser widget.',
    inputSchema: { type: 'object', properties: {} },
    handler: async (targetId, agentId) => {
    assertAgentBoundToWidget(agentId, targetId);
    const wc = getWebContents(targetId);
    if (!wc) return errorResult(notReadyMessage(targetId));

    try {
      const image = await wc.capturePage();
      const png = image.toPNG();
      const MAX_SCREENSHOT_SIZE = 5 * 1024 * 1024; // 5MB
      if (png.length > MAX_SCREENSHOT_SIZE) {
        return errorResult(`Screenshot too large (${(png.length / 1024 / 1024).toFixed(1)}MB, max 5MB). Try reducing the page size.`);
      }
      return {
        content: [{
          type: 'image',
          data: png.toString('base64'),
          mimeType: 'image/png',
        }],
      };
    } catch (err) {
      // telemetry-exempt: Return the failure to the MCP caller; page details may be private.
      return errorResult(`Screenshot failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    },
  });

  // browser__<id>__get_console
  registerBrowserCommand({
    id: 'browser.get_console',
    category: 'browser',
    label: 'Get Console',
    mcp: { targetKind: 'browser', nameSuffix: 'get_console', grant: { actions: ['browser.read'], target: 'bound' } },
    description: 'Get recent console log messages from the browser widget.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Number of entries to return (default 50).' },
      },
    },
    handler: async (targetId, agentId, args) => {
    assertAgentBoundToWidget(agentId, targetId);
    const wc = getWebContents(targetId);
    if (!wc) return errorResult(notReadyMessage(targetId));

    await ensureDebuggerAttached(wc);
    const buffer = consoleBuffers.get(wc.id) || [];
    const limit = Math.min(Math.max(Math.floor(numberWithDefault(args, 'limit', 50)), 1), 500);
    const entries = buffer.slice(-limit);
    return textResult(JSON.stringify(entries, null, 2));
    },
  });

  // browser__<id>__click
  registerBrowserCommand({
    id: 'browser.click',
    category: 'browser',
    label: 'Click',
    mcp: { targetKind: 'browser', nameSuffix: 'click', grant: { actions: ['browser.act'], target: 'bound' } },
    description: 'Click an element in the browser widget by CSS selector.',
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS selector of the element to click.' },
      },
      required: ['selector'],
    },
    handler: async (targetId, agentId, args) => {
    assertAgentBoundToWidget(agentId, targetId);
    const selector = requireString(args, 'selector');
    const wc = getWebContents(targetId);
    if (!wc) return errorResult(notReadyMessage(targetId));

    try {
      await ensureDebuggerAttached(wc);
      const doc = await wc.debugger.sendCommand('DOM.getDocument') as { root: { nodeId: number } };
      const result = await wc.debugger.sendCommand('DOM.querySelector', {
        nodeId: doc.root.nodeId,
        selector,
      }) as { nodeId: number };

      if (!result.nodeId) return errorResult(`Element not found: ${selector}`);

      const boxModel = await wc.debugger.sendCommand('DOM.getBoxModel', { nodeId: result.nodeId }) as {
        model: { content: number[] };
      };
      const content = boxModel.model.content;
      const x = (content[0] + content[2]) / 2;
      const y = (content[1] + content[5]) / 2;

      await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });

      return textResult(`Clicked element: ${selector}`);
    } catch (err) {
      // telemetry-exempt: Return the failure to the MCP caller; page details may be private.
      return errorResult(`Click failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    },
  });

  // browser__<id>__type
  registerBrowserCommand({
    id: 'browser.type',
    category: 'browser',
    label: 'Type',
    mcp: { targetKind: 'browser', nameSuffix: 'type', grant: { actions: ['browser.act'], target: 'bound' } },
    description: 'Type text into a focused element in the browser widget.',
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS selector of the element to type into.' },
        text: { type: 'string', description: 'The text to type.' },
      },
      required: ['selector', 'text'],
    },
    handler: async (targetId, agentId, args) => {
    assertAgentBoundToWidget(agentId, targetId);
    const selector = requireString(args, 'selector');
    const text = requireString(args, 'text');
    const wc = getWebContents(targetId);
    if (!wc) return errorResult(notReadyMessage(targetId));

    try {
      await ensureDebuggerAttached(wc);

      // Focus the element
      const doc = await wc.debugger.sendCommand('DOM.getDocument') as { root: { nodeId: number } };
      const result = await wc.debugger.sendCommand('DOM.querySelector', {
        nodeId: doc.root.nodeId,
        selector,
      }) as { nodeId: number };

      if (!result.nodeId) return errorResult(`Element not found: ${selector}`);
      await wc.debugger.sendCommand('DOM.focus', { nodeId: result.nodeId });

      // Type each character
      for (const char of text) {
        await wc.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', text: char });
        await wc.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', text: char });
      }

      return textResult(`Typed "${text}" into ${selector}`);
    } catch (err) {
      // telemetry-exempt: Return the failure to the MCP caller; page details may be private.
      return errorResult(`Type failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    },
  });

  // browser__<id>__evaluate
  registerBrowserCommand({
    id: 'browser.evaluate',
    category: 'browser',
    label: 'Evaluate JavaScript',
    mcp: { targetKind: 'browser', nameSuffix: 'evaluate', grant: { actions: ['browser.act'], target: 'bound' } },
    description: 'Evaluate a JavaScript expression in the browser widget page context.',
    inputSchema: {
      type: 'object',
      properties: {
        expression: { type: 'string', description: 'The JavaScript expression to evaluate.' },
      },
      required: ['expression'],
    },
    handler: async (targetId, agentId, args) => {
    assertAgentBoundToWidget(agentId, targetId);
    const expression = requireString(args, 'expression');
    const wc = getWebContents(targetId);
    if (!wc) return errorResult(notReadyMessage(targetId));

    try {
      // Preserve the existing safe-read bypass and the caller's original grants.
      await ensureDebuggerAttached(wc);
      let uniqueContextId: string | undefined;
      if (!isSafeExpression(expression)) {
        const registration = agentRegistry.get(agentId);
        if (!registration) return errorResult('Browser caller is no longer running');
        const nonce = registration.nonce;
        const binding = bindingManager.getBindingsForAgent(agentId).find((b) => b.targetKind === 'browser' && b.targetId === targetId);
        const grants = canonical(callerGrants(agentId));
        const version = callApprovalVersion(agentId);
        const url = wc.getURL();
        const tree = await wc.debugger.sendCommand('Page.getFrameTree') as { frameTree: { frame: { id: string } } };
        const context = [...(executionContexts.get(wc.id)?.values() ?? [])].find((c) => c.frameId === tree.frameTree.frame.id);
        if (!context) return errorResult('Browser page context is unavailable. Try again when the page is ready.');
        uniqueContextId = context.uniqueId;
        const current = () => !wc.isDestroyed() && webviewRegistry.get(targetId) === wc.id
          && webContents.fromId(wc.id)?.id === wc.id && wc.getURL() === url
          && attachedDebuggers.get(wc.id) === true
          && [...(executionContexts.get(wc.id)?.values() ?? [])].some((c) => c.uniqueId === context.uniqueId)
          && agentRegistry.get(agentId) === registration && registration.nonce === nonce
          && bindingManager.getBindingsForAgent(agentId).includes(binding!) && !connectionToolOff(binding, 'evaluate')
          && canonical(callerGrants(agentId)) === grants && callApprovalVersion(agentId) === version;
        const approval = await requestBrowserEvaluateApproval({ agentId, widgetId: targetId, webContentsId: wc.id, url, uniqueContextId, expression }, {
          projectPath: registration.projectPath, agentName: binding?.agentName ?? agentId,
        }, current, (invalidate) => {
          const callbacks = pendingEvaluations.get(targetId) ?? new Set();
          callbacks.add(invalidate);
          pendingEvaluations.set(targetId, callbacks);
          const checkContext = () => { if (!current()) invalidate(); };
          const checkRuntimeContext = (_event: unknown, method: string) => {
            if (method === 'Runtime.executionContextCreated' || method === 'Runtime.executionContextDestroyed'
              || method === 'Runtime.executionContextsCleared') checkContext();
          };
          const navigationStarted = (event: Electron.Event & { isMainFrame?: boolean }, _url?: string, _isInPlace?: boolean, legacyIsMainFrame?: boolean) => {
            if ((event.isMainFrame ?? legacyIsMainFrame) === true) invalidate();
          };
          wc.on('did-start-navigation', navigationStarted);
          wc.on('destroyed', invalidate);
          wc.on('render-process-gone', invalidate);
          wc.debugger.on('detach', invalidate);
          wc.debugger.on('message', checkRuntimeContext);
          const stopBinding = bindingManager.onChange(checkContext);
          const stopCaller = agentRegistry.onAuthChange(checkContext);
          return () => {
            callbacks.delete(invalidate);
            if (!callbacks.size) pendingEvaluations.delete(targetId);
            wc.removeListener('did-start-navigation', navigationStarted);
            wc.removeListener('destroyed', invalidate);
            wc.removeListener('render-process-gone', invalidate);
            wc.debugger.removeListener('detach', invalidate);
            wc.debugger.removeListener('message', checkRuntimeContext);
            stopBinding();
            stopCaller();
          };
        });
        if (!approval.allowed) {
          appLog('core:mcp', 'warn', 'User denied browser evaluate', { meta: { agentId, targetId, expressionLength: expression.length } });
          return errorResult(approval.error ?? 'JavaScript execution was not approved');
        }
        if (!approval.current()) return errorResult('Browser request changed or expired before execution');
      }
      const result = await wc.debugger.sendCommand('Runtime.evaluate', {
        expression,
        returnByValue: true,
        ...(uniqueContextId && { uniqueContextId }),
      }) as { result: { value?: unknown; description?: string }; exceptionDetails?: unknown };

      if (result.exceptionDetails) {
        return errorResult(`Evaluation error: ${JSON.stringify(result.exceptionDetails)}`);
      }

      const value = JSON.stringify(result.result?.value ?? result.result?.description ?? null);
      // Cap result size at 1MB
      if (value.length > 1024 * 1024) {
        return errorResult('Result too large (>1MB)');
      }
      return textResult(value);
    } catch (err) {
      // telemetry-exempt: Return the failure to the MCP caller; page details may be private.
      return errorResult(`Evaluate failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    },
  });

  // browser__<id>__get_page_content
  registerBrowserCommand({
    id: 'browser.get_page_content',
    category: 'browser',
    label: 'Get Page Content',
    mcp: { targetKind: 'browser', nameSuffix: 'get_page_content', grant: { actions: ['browser.read'], target: 'bound' } },
    description: 'Get the HTML content of the page or a specific element.',
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS selector (optional, defaults to document body).' },
      },
    },
    handler: async (targetId, agentId, args) => {
    assertAgentBoundToWidget(agentId, targetId);
    const selector = stringWithDefault(args, 'selector', 'body');
    const wc = getWebContents(targetId);
    if (!wc) return errorResult(notReadyMessage(targetId));

    try {
      await ensureDebuggerAttached(wc);
      const doc = await wc.debugger.sendCommand('DOM.getDocument') as { root: { nodeId: number } };
      const result = await wc.debugger.sendCommand('DOM.querySelector', {
        nodeId: doc.root.nodeId,
        selector,
      }) as { nodeId: number };

      if (!result.nodeId) return errorResult(`Element not found: ${selector}`);

      const html = await wc.debugger.sendCommand('DOM.getOuterHTML', { nodeId: result.nodeId }) as { outerHTML: string };
      const content = html.outerHTML;

      if (content.length > 1024 * 1024) {
        return errorResult('Content too large (>1MB)');
      }
      return textResult(content);
    } catch (err) {
      // telemetry-exempt: Return the failure to the MCP caller; page details may be private.
      return errorResult(`Failed to get content: ${err instanceof Error ? err.message : String(err)}`);
    }
    },
  });

  // browser__<id>__get_accessibility_tree
  registerBrowserCommand({
    id: 'browser.get_accessibility_tree',
    category: 'browser',
    label: 'Get Accessibility Tree',
    mcp: { targetKind: 'browser', nameSuffix: 'get_accessibility_tree', grant: { actions: ['browser.read'], target: 'bound' } },
    description: 'Get the accessibility tree of the browser widget page.',
    inputSchema: {
      type: 'object',
      properties: {
        depth: { type: 'number', description: 'Maximum depth to traverse (default 5).' },
      },
    },
    handler: async (targetId, agentId, args) => {
    assertAgentBoundToWidget(agentId, targetId);
    const depth = Math.min(Math.max(Math.floor(numberWithDefault(args, 'depth', 5)), 1), 10);
    const wc = getWebContents(targetId);
    if (!wc) return errorResult(notReadyMessage(targetId));

    try {
      await ensureDebuggerAttached(wc);
      const tree = await wc.debugger.sendCommand('Accessibility.getFullAXTree', {
        depth,
      });
      const content = JSON.stringify(tree, null, 2);
      if (content.length > 1024 * 1024) {
        return errorResult('Accessibility tree too large (>1MB)');
      }
      return textResult(content);
    } catch (err) {
      // telemetry-exempt: Return the failure to the MCP caller; page details may be private.
      return errorResult(`Failed to get accessibility tree: ${err instanceof Error ? err.message : String(err)}`);
    }
    },
  });
}
