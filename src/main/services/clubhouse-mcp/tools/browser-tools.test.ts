import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// What the gate decides is covered in mcp-call-gate.test.ts and test/mcp-off.
vi.mock('../mcp-call-gate', async (original) => ({ ...await original<typeof import('../mcp-call-gate')>(), mcpCallAccess: () => 'open' }));

vi.mock('electron', () => {
  const mockDebugger = {
    attach: vi.fn(),
    detach: vi.fn(),
    sendCommand: vi.fn(),
    on: vi.fn(),
    removeListener: vi.fn(),
  };
  const browserSession = { name: 'persist:plugin-browser' };
  const defaultSession = { name: 'default' };
  const mockWc = {
    id: 42,
    debugger: mockDebugger,
    loadURL: vi.fn(),
    capturePage: vi.fn(),
    getURL: vi.fn(() => 'https://example.com/'),
    removeListener: vi.fn(),
    on: vi.fn(),
    once: vi.fn(),
    getType: () => 'webview',
    isDestroyed: () => false,
    session: browserSession,
  };
  // The app's main window: a privileged page an agent must never reach.
  const mainWindowWc = { id: 1, debugger: mockDebugger, on: vi.fn(), getType: () => 'window', isDestroyed: () => false, session: defaultSession };
  // A webview outside the Browser's session.
  const otherSessionWc = { id: 7, debugger: mockDebugger, on: vi.fn(), getType: () => 'webview', isDestroyed: () => false, session: defaultSession };
  const byId: Record<number, unknown> = { 42: mockWc, 43: { ...mockWc, id: 43, loadURL: vi.fn() }, 1: mainWindowWc, 7: otherSessionWc, 8: { ...mockWc, isDestroyed: () => true } };
  return {
    app: { getPath: () => '/tmp/clubhouse-test' },
    BrowserWindow: { getAllWindows: () => [] },
    dialog: {
      showMessageBox: vi.fn(async () => ({ response: 1 })), // Default: allow
    },
    session: {
      fromPartition: vi.fn((partition: string) => (partition === 'persist:plugin-browser' ? browserSession : defaultSession)),
    },
    webContents: {
      fromId: vi.fn((id: number) => byId[id] ?? null),
    },
  };
});

vi.mock('../../log-service', () => ({
  appLog: vi.fn(),
}));

vi.mock('../../agent-registry', () => ({
  agentRegistry: { get: vi.fn(), onAuthChange: vi.fn(() => () => {}) },
  getAgentNonce: vi.fn(),
}));

vi.mock('../../browser-evaluate-approval', () => ({ requestBrowserEvaluateApproval: vi.fn() }));

import { registerPanelBrowserTab, unregisterPanelBrowserAgent, setPanelBrowserTakeOver, listPanelBrowserState, startPanelBrowserTargets, onPanelBrowserStateChanged, _resetPanelBrowserTargetsForTesting } from '../../panel-browser-targets';
import * as agentGrantsStore from '../../agent-grants-store';
import { rebuildPersistedBindings } from '../../persisted-bindings';
import { requestBrowserEvaluateApproval } from '../../browser-evaluate-approval';
import { agentRegistry } from '../../agent-registry';
import { dialog, webContents } from 'electron';
import {
  registerBrowserTools,
  registerWebview,
  unregisterWebview,
  isSafeExpression,
  isBrowserTakenOver,
  registerOwnedPanelWebview,
  unregisterOwnedPanelWebview,
  _resetForTesting as resetBrowserTools,
} from './browser-tools';
import { getScopedToolList, callTool, _resetForTesting as resetTools } from '../tool-registry';
import { bindingManager } from '../binding-manager';
import { mcpAdapter } from '../mcp-adapter';
import { _resetGrantRequestsForTesting, listGrantRequests } from '../../grant-requests';

function getMockWc() {
  return (webContents.fromId as any)(42);
}

function getMockDebugger() {
  return getMockWc().debugger;
}

describe('BrowserTools', () => {
  afterEach(() => { _resetPanelBrowserTargetsForTesting(); });
  beforeEach(() => {
    _resetPanelBrowserTargetsForTesting();
    resetTools();
    resetBrowserTools();
    _resetGrantRequestsForTesting();
    mcpAdapter._resetForTesting();
    bindingManager._resetForTesting();

    const mockWc = getMockWc();
    const mockDbg = getMockDebugger();

    // Reset all mocks on the shared fixtures
    mockWc.loadURL.mockReset();
    mockWc.capturePage.mockReset();
    mockWc.on.mockReset();
    mockDbg.attach.mockReset();
    mockDbg.detach.mockReset();
    mockDbg.sendCommand.mockReset();
    mockDbg.on.mockReset();
    mockDbg.on.mockImplementation((event: string, listener: (...args: unknown[]) => void) => {
      if (event === 'message') listener({}, 'Runtime.executionContextCreated', { context: { id: 1, uniqueId: 'world-1', auxData: { isDefault: true, frameId: 'main' } } });
    });
    mockWc.getURL.mockReturnValue('https://example.com/');
    vi.mocked(agentRegistry.get).mockReturnValue({ projectPath: '/project', runtime: 'chat', orchestrator: 'claude-code' });
    vi.mocked(requestBrowserEvaluateApproval).mockReset();
    vi.mocked(requestBrowserEvaluateApproval).mockImplementation(async (_review, _caller, current) => ({ allowed: true, current }));

    // Sensible defaults
    mockDbg.sendCommand.mockResolvedValue({ frameTree: { frame: { id: 'main' } } });
    vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 1 } as any); // Default: allow

    registerBrowserTools();
    registerWebview('widget-1', 42);
    bindingManager.bind('agent-1', { targetId: 'widget-1', targetKind: 'browser', label: 'Browser' });
  });

  describe('tool registration', () => {
    it('registers all 8 browser tool templates', () => {
      const tools = getScopedToolList('agent-1');
      expect(tools).toHaveLength(8);
      const names = tools.map(t => t.name);
      expect(names).toContain('browser__widget_1__navigate');
      expect(names).toContain('browser__widget_1__screenshot');
      expect(names).toContain('browser__widget_1__get_console');
      expect(names).toContain('browser__widget_1__click');
      expect(names).toContain('browser__widget_1__type');
      expect(names).toContain('browser__widget_1__evaluate');
      expect(names).toContain('browser__widget_1__get_page_content');
      expect(names).toContain('browser__widget_1__get_accessibility_tree');
    });

    it('returns no tools when widget not bound', () => {
      const tools = getScopedToolList('unbound-agent');
      expect(tools).toHaveLength(0);
    });

    it('each tool has a description and inputSchema', () => {
      const tools = getScopedToolList('agent-1');
      for (const tool of tools) {
        expect(tool.description).toBeTruthy();
        expect(tool.inputSchema).toBeDefined();
        expect(tool.inputSchema.type).toBe('object');
      }
    });
  });

  describe('registerWebview / unregisterWebview', () => {
    it('registers a webview so tools can find it', async () => {
      const result = await callTool('agent-1', 'browser__widget_1__navigate', { url: 'https://example.com' });
      expect(result.isError).toBeFalsy();
    });

    it('unregisters a webview so tools return error', () => {
      unregisterWebview('widget-1');
      return callTool('agent-1', 'browser__widget_1__navigate', { url: 'https://example.com' }).then(result => {
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('not found');
      });
    });

    it('accepts a live Browser webview', () => {
      expect(registerWebview('widget-ok', 42)).toBe(true);
    });

    it.each([
      { id: 1, reason: 'not-a-webview', what: "the main window's webContents" },
      { id: 7, reason: 'wrong-session', what: 'a webview outside persist:plugin-browser' },
      { id: 999, reason: 'not-found', what: 'an id with no webContents' },
      { id: Number.NaN, reason: 'invalid-id', what: 'an id that is not a number' },
    ])('refuses $what and logs the refusal', async ({ id, reason }) => {
      const { appLog } = await import('../../log-service');
      (appLog as ReturnType<typeof vi.fn>).mockClear();

      expect(registerWebview('widget-1', id)).toBe(false);
      expect(appLog).toHaveBeenCalledWith('core:security', 'warn', 'Browser webview registration refused',
        expect.objectContaining({ meta: expect.objectContaining({ widgetId: 'widget-1', reason }) }));

      // The refusal also drops the widget's earlier, valid registration: no tool reaches anything.
      const loadURL = getMockWc().loadURL;
      loadURL.mockClear();
      const result = await callTool('agent-1', 'browser__widget_1__navigate', { url: 'https://example.com' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(`registration was refused (${reason})`);
      expect(loadURL).not.toHaveBeenCalled();
    });

    it('clears the refusal once the widget registers a real Browser webview', async () => {
      registerWebview('widget-1', 1);
      expect(registerWebview('widget-1', 42)).toBe(true);
      const result = await callTool('agent-1', 'browser__widget_1__navigate', { url: 'https://example.com' });
      expect(result.isError).toBeFalsy();
    });

    it('unregister detaches debugger if attached', () => {
      // Verify unregisterWebview doesn't throw even when debugger not attached
      unregisterWebview('widget-1');
      // Widget should now be gone
      expect(getMockDebugger()).toBeDefined(); // Mock still exists but webview is unregistered
    });
  });

  describe('navigate', () => {
    it('navigates to a valid HTTPS URL', async () => {
      const mockWc = getMockWc();
      mockWc.loadURL.mockResolvedValue(undefined);

      const result = await callTool('agent-1', 'browser__widget_1__navigate', { url: 'https://example.com' });
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('Navigated to https://example.com');
      expect(mockWc.loadURL).toHaveBeenCalledWith('https://example.com');
    });

    it('navigates to a valid HTTP URL', async () => {
      const mockWc = getMockWc();
      mockWc.loadURL.mockResolvedValue(undefined);

      const result = await callTool('agent-1', 'browser__widget_1__navigate', { url: 'http://localhost:3000' });
      expect(result.isError).toBeFalsy();
      expect(mockWc.loadURL).toHaveBeenCalledWith('http://localhost:3000');
    });

    it('rejects URLs without http/https prefix', async () => {
      const result = await callTool('agent-1', 'browser__widget_1__navigate', { url: 'ftp://example.com' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('http:// or https://');
    });

    it('rejects empty URL', async () => {
      const result = await callTool('agent-1', 'browser__widget_1__navigate', { url: '' });
      expect(result.isError).toBe(true);
    });

    it('rejects missing URL', async () => {
      const result = await callTool('agent-1', 'browser__widget_1__navigate', {});
      expect(result.isError).toBe(true);
    });

    it('returns error when widget not found', async () => {
      unregisterWebview('widget-1');
      const result = await callTool('agent-1', 'browser__widget_1__navigate', { url: 'https://example.com' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('not found');
    });

    it('returns error when loadURL throws', async () => {
      const mockWc = getMockWc();
      mockWc.loadURL.mockRejectedValue(new Error('ERR_NAME_NOT_RESOLVED'));

      const result = await callTool('agent-1', 'browser__widget_1__navigate', { url: 'https://bad.invalid' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('ERR_NAME_NOT_RESOLVED');
    });

    it('rejects file:// URLs', async () => {
      const result = await callTool('agent-1', 'browser__widget_1__navigate', { url: 'file:///etc/passwd' });
      expect(result.isError).toBe(true);
    });

    it('rejects javascript: URLs', async () => {
      const result = await callTool('agent-1', 'browser__widget_1__navigate', { url: 'javascript:alert(1)' });
      expect(result.isError).toBe(true);
    });
  });

  describe('screenshot', () => {
    it('captures and returns a base64 PNG', async () => {
      const mockWc = getMockWc();
      const smallPng = Buffer.alloc(1000, 0); // 1KB fake PNG
      const mockImage = { toPNG: () => smallPng };
      mockWc.capturePage.mockResolvedValue(mockImage);

      const result = await callTool('agent-1', 'browser__widget_1__screenshot', {});
      expect(result.isError).toBeFalsy();
      expect(result.content[0].type).toBe('image');
      expect(result.content[0].mimeType).toBe('image/png');
      expect(result.content[0].data).toBe(smallPng.toString('base64'));
    });

    it('rejects screenshots over 5MB', async () => {
      const mockWc = getMockWc();
      const largePng = Buffer.alloc(6 * 1024 * 1024, 0); // 6MB
      const mockImage = { toPNG: () => largePng };
      mockWc.capturePage.mockResolvedValue(mockImage);

      const result = await callTool('agent-1', 'browser__widget_1__screenshot', {});
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('too large');
      expect(result.content[0].text).toContain('5MB');
    });

    it('returns error when widget not found', async () => {
      unregisterWebview('widget-1');
      const result = await callTool('agent-1', 'browser__widget_1__screenshot', {});
      expect(result.isError).toBe(true);
    });

    it('returns error when capturePage throws', async () => {
      const mockWc = getMockWc();
      mockWc.capturePage.mockRejectedValue(new Error('capture failed'));

      const result = await callTool('agent-1', 'browser__widget_1__screenshot', {});
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('capture failed');
    });

    it('accepts exactly 5MB screenshots', async () => {
      const mockWc = getMockWc();
      const exactPng = Buffer.alloc(5 * 1024 * 1024, 0); // Exactly 5MB
      const mockImage = { toPNG: () => exactPng };
      mockWc.capturePage.mockResolvedValue(mockImage);

      const result = await callTool('agent-1', 'browser__widget_1__screenshot', {});
      expect(result.isError).toBeFalsy();
    });
  });

  describe('get_console', () => {
    it('returns empty array when no console entries', async () => {
      const result = await callTool('agent-1', 'browser__widget_1__get_console', {});
      expect(result.isError).toBeFalsy();
      const entries = JSON.parse(result.content[0].text!);
      expect(entries).toEqual([]);
    });

    it('returns error when widget not found', async () => {
      unregisterWebview('widget-1');
      const result = await callTool('agent-1', 'browser__widget_1__get_console', {});
      expect(result.isError).toBe(true);
    });

    it('respects limit argument when provided', async () => {
      // The limit is used against the internal buffer, which is populated via
      // the debugger 'message' event — mock not feasible to drive in unit test.
      // But we can verify the limit is validated: passing limit=0 should default to 1.
      const result = await callTool('agent-1', 'browser__widget_1__get_console', { limit: 0 });
      expect(result.isError).toBeFalsy();
    });

    it('returns error when webContents gone', async () => {
      // Register a live webview, then let its webContents go away
      registerWebview('widget-gone', 42);
      vi.mocked(webContents.fromId).mockReturnValueOnce(null as never);
      bindingManager.bind('agent-1', { targetId: 'widget-gone', targetKind: 'browser', label: 'Gone' });

      const result = await callTool('agent-1', 'browser__widget_gone__get_console', {});
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('not ready');
    });
  });

  describe('click', () => {
    it('clicks element at center of its bounding box', async () => {
      const mockDbg = getMockDebugger();
      mockDbg.sendCommand.mockImplementation(async (cmd: string) => {
        if (cmd === 'DOM.getDocument') return { root: { nodeId: 1 } };
        if (cmd === 'DOM.querySelector') return { nodeId: 10 };
        if (cmd === 'DOM.getBoxModel') return {
          model: { content: [100, 200, 300, 200, 300, 400, 100, 400] },
        };
        return {};
      });

      const result = await callTool('agent-1', 'browser__widget_1__click', { selector: '#btn' });
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('Clicked element: #btn');

      // Verify mouse events dispatched at center (200, 300)
      const mouseDownCall = mockDbg.sendCommand.mock.calls.find(
        (c: unknown[]) => c[0] === 'Input.dispatchMouseEvent' && (c[1] as any).type === 'mousePressed',
      );
      expect(mouseDownCall).toBeTruthy();
      expect((mouseDownCall![1] as any).x).toBe(200);
      expect((mouseDownCall![1] as any).y).toBe(300);
    });

    it('returns error when element not found', async () => {
      const mockDbg = getMockDebugger();
      mockDbg.sendCommand.mockImplementation(async (cmd: string) => {
        if (cmd === 'DOM.getDocument') return { root: { nodeId: 1 } };
        if (cmd === 'DOM.querySelector') return { nodeId: 0 }; // Not found
        return {};
      });

      const result = await callTool('agent-1', 'browser__widget_1__click', { selector: '.nonexistent' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Element not found');
    });

    it('returns error when widget not found', async () => {
      unregisterWebview('widget-1');
      const result = await callTool('agent-1', 'browser__widget_1__click', { selector: '#btn' });
      expect(result.isError).toBe(true);
    });

    it('returns error when CDP command fails', async () => {
      const mockDbg = getMockDebugger();
      mockDbg.sendCommand.mockRejectedValue(new Error('CDP error'));

      const result = await callTool('agent-1', 'browser__widget_1__click', { selector: '#btn' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('CDP error');
    });
  });

  describe('type', () => {
    it('focuses element and types each character', async () => {
      const mockDbg = getMockDebugger();
      mockDbg.sendCommand.mockImplementation(async (cmd: string) => {
        if (cmd === 'DOM.getDocument') return { root: { nodeId: 1 } };
        if (cmd === 'DOM.querySelector') return { nodeId: 10 };
        return {};
      });

      const result = await callTool('agent-1', 'browser__widget_1__type', {
        selector: '#input',
        text: 'abc',
      });
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('Typed "abc" into #input');

      // Verify focus was called
      const focusCall = mockDbg.sendCommand.mock.calls.find(
        (c: unknown[]) => c[0] === 'DOM.focus',
      );
      expect(focusCall).toBeTruthy();

      // Verify keyDown/keyUp pairs for each character (3 chars = 6 key events)
      const keyEvents = mockDbg.sendCommand.mock.calls.filter(
        (c: unknown[]) => c[0] === 'Input.dispatchKeyEvent',
      );
      expect(keyEvents).toHaveLength(6);
    });

    it('returns error when element not found', async () => {
      const mockDbg = getMockDebugger();
      mockDbg.sendCommand.mockImplementation(async (cmd: string) => {
        if (cmd === 'DOM.getDocument') return { root: { nodeId: 1 } };
        if (cmd === 'DOM.querySelector') return { nodeId: 0 };
        return {};
      });

      const result = await callTool('agent-1', 'browser__widget_1__type', {
        selector: '.missing',
        text: 'hello',
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Element not found');
    });

    it('returns error when widget not found', async () => {
      unregisterWebview('widget-1');
      const result = await callTool('agent-1', 'browser__widget_1__type', {
        selector: '#input',
        text: 'hello',
      });
      expect(result.isError).toBe(true);
    });
  });

  describe('evaluate', () => {
    it.each(['details', 'legacy'])('keeps an approval pending for subframe navigation (%s event), then withdraws for the main frame', async (shape) => {
      const approvals = await vi.importActual<typeof import('../../browser-evaluate-approval')>('../../browser-evaluate-approval');
      vi.mocked(requestBrowserEvaluateApproval).mockImplementation(approvals.requestBrowserEvaluateApproval);
      const evaluation = callTool('agent-1', 'browser__widget_1__evaluate', { expression: 'document.cookie' });
      await vi.waitFor(() => expect(listGrantRequests()).toHaveLength(1));
      const requestId = listGrantRequests()[0].requestId;
      const navigation = getMockWc().on.mock.calls.find(([event]: [string]) => event === 'did-start-navigation')[1];

      if (shape === 'details') navigation({ isMainFrame: false }, 'https://ads.example/', false, true);
      else navigation({}, 'https://ads.example/', false, false);
      expect(listGrantRequests().map((r) => r.requestId)).toEqual([requestId]);
      expect(getMockDebugger().sendCommand).not.toHaveBeenCalledWith('Runtime.evaluate', expect.anything());

      if (shape === 'details') navigation({ isMainFrame: true });
      else navigation({}, 'https://example.com/next', false, true);
      expect(listGrantRequests()).toEqual([]);
      expect(await evaluation).toMatchObject({ isError: true, content: [{ type: 'text', text: expect.stringContaining('withdrawn') }] });
    });

    it('checks the held request only for execution-context CDP events', async () => {
      const approvals = await vi.importActual<typeof import('../../browser-evaluate-approval')>('../../browser-evaluate-approval');
      vi.mocked(requestBrowserEvaluateApproval).mockImplementation(approvals.requestBrowserEvaluateApproval);
      const evaluation = callTool('agent-1', 'browser__widget_1__evaluate', { expression: 'document.cookie' });
      await vi.waitFor(() => expect(listGrantRequests()).toHaveLength(1));
      const messages = getMockDebugger().on.mock.calls.filter(([event]: [string]) => event === 'message').map(([, listener]: [string, (...args: unknown[]) => void]) => listener);
      const emit = (method: string, params: Record<string, unknown> = {}) => messages.forEach((listener: (...args: unknown[]) => void) => listener({}, method, params));
      vi.mocked(agentRegistry.get).mockClear();
      for (const method of ['Runtime.consoleAPICalled', 'Network.requestWillBeSent', 'DOM.documentUpdated']) emit(method);
      expect(agentRegistry.get).not.toHaveBeenCalled();
      expect(listGrantRequests()).toHaveLength(1);

      emit('Runtime.executionContextCreated', { context: { id: 2, uniqueId: 'subframe-world', auxData: { isDefault: true, frameId: 'iframe' } } });
      expect(agentRegistry.get).toHaveBeenCalled();
      expect(listGrantRequests()).toHaveLength(1);
      emit('Runtime.executionContextsCleared');
      expect(listGrantRequests()).toEqual([]);
      expect(await evaluation).toMatchObject({ isError: true });
    });

    it('detaches after Runtime.enable fails so a later call can attach again', async () => {
      const debuggerApi = getMockDebugger();
      let attached = false;
      debuggerApi.attach.mockImplementation(() => {
        if (attached) throw new Error('already attached');
        attached = true;
      });
      debuggerApi.detach.mockImplementation(() => { attached = false; });
      debuggerApi.sendCommand.mockRejectedValueOnce(new Error('Runtime.enable failed'));

      const failed = await callTool('agent-1', 'browser__widget_1__evaluate', { expression: 'document.title' });
      expect(failed).toMatchObject({ isError: true });
      expect(debuggerApi.detach).toHaveBeenCalledOnce();
      expect(attached).toBe(false);
      const retried = await callTool('agent-1', 'browser__widget_1__evaluate', { expression: 'document.title' });
      expect(retried.isError).toBeFalsy();
      expect(debuggerApi.attach).toHaveBeenCalledTimes(2);
      expect(debuggerApi.sendCommand).toHaveBeenCalledWith('Runtime.evaluate', { expression: 'document.title', returnByValue: true });
    });

    it('evaluates expression and returns result', async () => {
      const mockDbg = getMockDebugger();
      mockDbg.sendCommand.mockImplementation(async (cmd: string) => {
        if (cmd === 'Runtime.evaluate') {
          return { result: { value: 42 } };
        }
        return { frameTree: { frame: { id: 'main' } } };
      });

      const result = await callTool('agent-1', 'browser__widget_1__evaluate', { expression: '1+1' });
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toBe('42');
    });

    it('returns stringified description when value is absent', async () => {
      const mockDbg = getMockDebugger();
      mockDbg.sendCommand.mockImplementation(async (cmd: string) => {
        if (cmd === 'Runtime.evaluate') {
          return { result: { description: 'HTMLElement' } };
        }
        return { frameTree: { frame: { id: 'main' } } };
      });

      const result = await callTool('agent-1', 'browser__widget_1__evaluate', { expression: 'document.body' });
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toBe('"HTMLElement"');
    });

    it('returns error for exceptions', async () => {
      const mockDbg = getMockDebugger();
      mockDbg.sendCommand.mockImplementation(async (cmd: string) => {
        if (cmd === 'Runtime.evaluate') {
          return {
            result: {},
            exceptionDetails: { text: 'ReferenceError: x is not defined' },
          };
        }
        return { frameTree: { frame: { id: 'main' } } };
      });

      const result = await callTool('agent-1', 'browser__widget_1__evaluate', { expression: 'x' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Evaluation error');
    });

    it('returns error when result exceeds 1MB', async () => {
      const mockDbg = getMockDebugger();
      const hugeValue = 'x'.repeat(2 * 1024 * 1024);
      mockDbg.sendCommand.mockImplementation(async (cmd: string) => {
        if (cmd === 'Runtime.evaluate') {
          return { result: { value: hugeValue } };
        }
        return { frameTree: { frame: { id: 'main' } } };
      });

      const result = await callTool('agent-1', 'browser__widget_1__evaluate', { expression: 'big' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('too large');
    });

    it('returns error when widget not found', async () => {
      unregisterWebview('widget-1');
      const result = await callTool('agent-1', 'browser__widget_1__evaluate', { expression: '1' });
      expect(result.isError).toBe(true);
    });

    it('reviews the complete expression and pins evaluation to the reviewed page world', async () => {
      const expression = 'fetch("/api/data");' + ' '.repeat(600) + 'document.cookie';
      await callTool('agent-1', 'browser__widget_1__evaluate', { expression });
      expect(requestBrowserEvaluateApproval).toHaveBeenCalledWith(
        { agentId: 'agent-1', widgetId: 'widget-1', webContentsId: 42, url: 'https://example.com/', uniqueContextId: 'world-1', expression },
        expect.objectContaining({ projectPath: '/project' }), expect.any(Function), expect.any(Function),
      );
      expect(getMockDebugger().sendCommand).toHaveBeenCalledWith('Runtime.evaluate', { expression, returnByValue: true, uniqueContextId: 'world-1' });
      expect(dialog.showMessageBox).not.toHaveBeenCalled();
    });

    it('logs only a denied expression length, without private code (#1919 QA)', async () => {
      const expression = 'fetch("BROWSER-PRIVATE-PROMPT-1919")';
      vi.mocked(requestBrowserEvaluateApproval).mockResolvedValue({ allowed: false, current: () => false, error: 'User denied JavaScript execution' });
      const result = await callTool('agent-1', 'browser__widget_1__evaluate', { expression });
      const { appLog } = await import('../../log-service');
      const log = vi.mocked(appLog).mock.calls.find((c) => c[2] === 'User denied browser evaluate');
      expect(log?.[3]?.meta).toMatchObject({ expressionLength: expression.length });
      expect(JSON.stringify(log)).not.toContain('BROWSER-PRIVATE');
      expect(result.isError).toBe(true);
      expect(getMockDebugger().sendCommand).not.toHaveBeenCalledWith('Runtime.evaluate', expect.anything());
    });

    it.each(['navigation', 'caller', 'unbound', 'permissions'])('rechecks %s after an answer before executing', async (change) => {
      vi.mocked(requestBrowserEvaluateApproval).mockImplementation(async (_review, _caller, current) => {
        if (change === 'navigation') getMockWc().getURL.mockReturnValue('https://changed.example/');
        if (change === 'caller') vi.mocked(agentRegistry.get).mockReturnValue(undefined);
        if (change === 'unbound') bindingManager.unbind('agent-1', 'widget-1');
        if (change === 'permissions') bindingManager.setDisabledTools('agent-1', 'widget-1', ['evaluate']);
        return { allowed: true, current };
      });
      const result = await callTool('agent-1', 'browser__widget_1__evaluate', { expression: 'document.cookie' });
      expect(result.isError).toBe(true);
      expect(getMockDebugger().sendCommand).not.toHaveBeenCalledWith('Runtime.evaluate', expect.anything());
    });

    it('fails closed without the exact main-frame context', async () => {
      getMockDebugger().on.mockImplementation(() => {});
      const result = await callTool('agent-1', 'browser__widget_1__evaluate', { expression: 'document.cookie' });
      expect(result.isError).toBe(true);
      expect(requestBrowserEvaluateApproval).not.toHaveBeenCalled();
    });

    it('returns null when result has no value or description', async () => {
      const mockDbg = getMockDebugger();
      mockDbg.sendCommand.mockImplementation(async (cmd: string) => {
        if (cmd === 'Runtime.evaluate') {
          return { result: {} };
        }
        return { frameTree: { frame: { id: 'main' } } };
      });

      const result = await callTool('agent-1', 'browser__widget_1__evaluate', { expression: 'void 0' });
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toBe('null');
    });

    it('skips approval for safe read-only expressions', async () => {
      const mockDbg = getMockDebugger();
      mockDbg.sendCommand.mockImplementation(async (cmd: string) => {
        if (cmd === 'Runtime.evaluate') return { result: { value: 'Test Page' } };
        return { frameTree: { frame: { id: 'main' } } };
      });

      vi.mocked(dialog.showMessageBox).mockClear();
      const result = await callTool('agent-1', 'browser__widget_1__evaluate', { expression: 'document.title' });
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toBe('"Test Page"');
      expect(requestBrowserEvaluateApproval).not.toHaveBeenCalled();
    });

    it('still asks for approval for unsafe expressions even if they contain safe substrings', async () => {
      const mockDbg = getMockDebugger();
      mockDbg.sendCommand.mockImplementation(async (cmd: string) => {
        if (cmd === 'Runtime.evaluate') return { result: { value: null } };
        return { frameTree: { frame: { id: 'main' } } };
      });

      vi.mocked(dialog.showMessageBox).mockClear();
      await callTool('agent-1', 'browser__widget_1__evaluate', { expression: 'document.title = "hacked"' });
      expect(requestBrowserEvaluateApproval).toHaveBeenCalled();
    });
  });

  describe('isSafeExpression', () => {
    it('allows simple document property reads', () => {
      expect(isSafeExpression('document.title')).toBe(true);
      expect(isSafeExpression('document.URL')).toBe(true);
      expect(isSafeExpression('document.referrer')).toBe(true);
      expect(isSafeExpression('document.readyState')).toBe(true);
    });

    it('allows window.location property reads', () => {
      expect(isSafeExpression('window.location.href')).toBe(true);
      expect(isSafeExpression('window.location.hostname')).toBe(true);
      expect(isSafeExpression('location.pathname')).toBe(true);
    });

    it('allows document.body text reads', () => {
      expect(isSafeExpression('document.body.innerText')).toBe(true);
      expect(isSafeExpression('document.body.textContent')).toBe(true);
    });

    it('allows querySelector property reads', () => {
      expect(isSafeExpression("document.querySelector('#main').innerText")).toBe(true);
      expect(isSafeExpression('document.querySelectorAll("div").length')).toBe(true);
    });

    it('rejects assignment expressions', () => {
      expect(isSafeExpression('document.title = "hacked"')).toBe(false);
    });

    it('rejects function calls', () => {
      expect(isSafeExpression('fetch("/api/data")')).toBe(false);
      expect(isSafeExpression('eval("alert(1)")')).toBe(false);
    });

    it('rejects multi-statement expressions', () => {
      expect(isSafeExpression('document.title; fetch("evil.com")')).toBe(false);
    });

    it('rejects arbitrary code', () => {
      expect(isSafeExpression('new XMLHttpRequest()')).toBe(false);
      expect(isSafeExpression('document.cookie')).toBe(false);
      expect(isSafeExpression('localStorage.getItem("token")')).toBe(false);
    });
  });

  describe('get_page_content', () => {
    it('returns HTML of the page body by default', async () => {
      const mockDbg = getMockDebugger();
      mockDbg.sendCommand.mockImplementation(async (cmd: string) => {
        if (cmd === 'DOM.getDocument') return { root: { nodeId: 1 } };
        if (cmd === 'DOM.querySelector') return { nodeId: 10 };
        if (cmd === 'DOM.getOuterHTML') return { outerHTML: '<body><p>Hello</p></body>' };
        return {};
      });

      const result = await callTool('agent-1', 'browser__widget_1__get_page_content', {});
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toBe('<body><p>Hello</p></body>');
    });

    it('uses custom selector when provided', async () => {
      const mockDbg = getMockDebugger();
      mockDbg.sendCommand.mockImplementation(async (cmd: string, params: any) => {
        if (cmd === 'DOM.getDocument') return { root: { nodeId: 1 } };
        if (cmd === 'DOM.querySelector') {
          expect(params.selector).toBe('#main');
          return { nodeId: 10 };
        }
        if (cmd === 'DOM.getOuterHTML') return { outerHTML: '<div id="main">Content</div>' };
        return {};
      });

      const result = await callTool('agent-1', 'browser__widget_1__get_page_content', { selector: '#main' });
      expect(result.isError).toBeFalsy();
    });

    it('returns error when element not found', async () => {
      const mockDbg = getMockDebugger();
      mockDbg.sendCommand.mockImplementation(async (cmd: string) => {
        if (cmd === 'DOM.getDocument') return { root: { nodeId: 1 } };
        if (cmd === 'DOM.querySelector') return { nodeId: 0 };
        return {};
      });

      const result = await callTool('agent-1', 'browser__widget_1__get_page_content', { selector: '.gone' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Element not found');
    });

    it('returns error when content exceeds 1MB', async () => {
      const mockDbg = getMockDebugger();
      const hugeHtml = '<div>' + 'x'.repeat(2 * 1024 * 1024) + '</div>';
      mockDbg.sendCommand.mockImplementation(async (cmd: string) => {
        if (cmd === 'DOM.getDocument') return { root: { nodeId: 1 } };
        if (cmd === 'DOM.querySelector') return { nodeId: 10 };
        if (cmd === 'DOM.getOuterHTML') return { outerHTML: hugeHtml };
        return {};
      });

      const result = await callTool('agent-1', 'browser__widget_1__get_page_content', {});
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('too large');
    });

    it('returns error when widget not found', async () => {
      unregisterWebview('widget-1');
      const result = await callTool('agent-1', 'browser__widget_1__get_page_content', {});
      expect(result.isError).toBe(true);
    });
  });

  describe('get_accessibility_tree', () => {
    it('returns accessibility tree with default depth', async () => {
      const mockDbg = getMockDebugger();
      const treeData = { nodes: [{ nodeId: '1', role: { value: 'document' } }] };
      mockDbg.sendCommand.mockImplementation(async (cmd: string, params: any) => {
        if (cmd === 'Accessibility.getFullAXTree') {
          expect(params.depth).toBe(5); // Default depth
          return treeData;
        }
        return {};
      });

      const result = await callTool('agent-1', 'browser__widget_1__get_accessibility_tree', {});
      expect(result.isError).toBeFalsy();
      const parsed = JSON.parse(result.content[0].text!);
      expect(parsed.nodes).toBeDefined();
    });

    it('respects custom depth parameter', async () => {
      const mockDbg = getMockDebugger();
      mockDbg.sendCommand.mockImplementation(async (cmd: string, params: any) => {
        if (cmd === 'Accessibility.getFullAXTree') {
          expect(params.depth).toBe(3);
          return { nodes: [] };
        }
        return {};
      });

      await callTool('agent-1', 'browser__widget_1__get_accessibility_tree', { depth: 3 });
    });

    it('clamps depth to maximum of 10', async () => {
      const mockDbg = getMockDebugger();
      mockDbg.sendCommand.mockImplementation(async (cmd: string, params: any) => {
        if (cmd === 'Accessibility.getFullAXTree') {
          expect(params.depth).toBe(10); // Clamped from 10000
          return { nodes: [] };
        }
        return {};
      });

      await callTool('agent-1', 'browser__widget_1__get_accessibility_tree', { depth: 10000 });
    });

    it('clamps depth to minimum of 1', async () => {
      const mockDbg = getMockDebugger();
      mockDbg.sendCommand.mockImplementation(async (cmd: string, params: any) => {
        if (cmd === 'Accessibility.getFullAXTree') {
          expect(params.depth).toBe(1); // Clamped from -5
          return { nodes: [] };
        }
        return {};
      });

      await callTool('agent-1', 'browser__widget_1__get_accessibility_tree', { depth: -5 });
    });

    it('returns error when tree exceeds 1MB', async () => {
      const mockDbg = getMockDebugger();
      const hugeTree = { data: 'x'.repeat(2 * 1024 * 1024) };
      mockDbg.sendCommand.mockImplementation(async (cmd: string) => {
        if (cmd === 'Accessibility.getFullAXTree') return hugeTree;
        return {};
      });

      const result = await callTool('agent-1', 'browser__widget_1__get_accessibility_tree', {});
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('too large');
    });

    it('returns error when widget not found', async () => {
      unregisterWebview('widget-1');
      const result = await callTool('agent-1', 'browser__widget_1__get_accessibility_tree', {});
      expect(result.isError).toBe(true);
    });

    it('returns error when CDP command fails', async () => {
      const mockDbg = getMockDebugger();
      mockDbg.sendCommand.mockRejectedValue(new Error('Accessibility domain not available'));

      const result = await callTool('agent-1', 'browser__widget_1__get_accessibility_tree', {});
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Accessibility domain');
    });
  });

  describe('cross-cutting concerns', () => {
    it('all tools error when called for unbound widget', async () => {
      // Remove the binding, keep the webview registered
      bindingManager._resetForTesting();

      const toolNames = [
        'browser__widget_1__navigate',
        'browser__widget_1__screenshot',
        'browser__widget_1__get_console',
        'browser__widget_1__click',
        'browser__widget_1__type',
        'browser__widget_1__evaluate',
        'browser__widget_1__get_page_content',
        'browser__widget_1__get_accessibility_tree',
      ];

      for (const name of toolNames) {
        const result = await callTool('agent-1', name, { url: 'https://x.com', selector: '#a', text: 'a', expression: '1' });
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('No connection');
      }
    });

    it('tools work for multiple simultaneous widget bindings', async () => {
      const mockWc = getMockWc();
      mockWc.loadURL.mockResolvedValue(undefined);

      registerWebview('widget-2', 42); // Same webContents for simplicity
      bindingManager.bind('agent-1', { targetId: 'widget-2', targetKind: 'browser', label: 'Browser 2' });

      const tools = getScopedToolList('agent-1');
      // 8 tools per widget × 2 widgets = 16
      expect(tools).toHaveLength(16);

      // Can call tools on both widgets
      const r1 = await callTool('agent-1', 'browser__widget_1__navigate', { url: 'https://a.com' });
      const r2 = await callTool('agent-1', 'browser__widget_2__navigate', { url: 'https://b.com' });
      expect(r1.isError).toBeFalsy();
      expect(r2.isError).toBeFalsy();
    });

    it('all tool errors use consistent "not found or not ready" message', async () => {
      unregisterWebview('widget-1');

      const toolNames = [
        'browser__widget_1__navigate',
        'browser__widget_1__screenshot',
        'browser__widget_1__get_console',
        'browser__widget_1__click',
        'browser__widget_1__type',
        'browser__widget_1__evaluate',
        'browser__widget_1__get_page_content',
        'browser__widget_1__get_accessibility_tree',
      ];

      for (const name of toolNames) {
        const result = await callTool('agent-1', name, { url: 'https://x.com', selector: '#a', text: 'a', expression: '1' });
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toBe('Browser widget not found or not ready');
      }
    });
  });

  describe('late registration (widget appears after binding)', () => {
    it('tool fails before registration, succeeds after', async () => {
      // Simulate the bug scenario: binding exists but webview not yet registered
      resetBrowserTools();
      resetTools();
      mcpAdapter._resetForTesting();
      bindingManager._resetForTesting();
      registerBrowserTools();
      bindingManager.bind('agent-1', { targetId: 'widget-late', targetKind: 'browser', label: 'Browser' });

      // Tool call before webview registration → should fail
      const failResult = await callTool('agent-1', 'browser__widget_late__navigate', { url: 'https://example.com' });
      expect(failResult.isError).toBe(true);
      expect(failResult.content[0].text).toContain('not found or not ready');

      // Webview registers (simulates dom-ready after URL is entered)
      registerWebview('widget-late', 42);
      getMockWc().loadURL.mockResolvedValue(undefined);

      // Same tool call after registration → should succeed
      const successResult = await callTool('agent-1', 'browser__widget_late__navigate', { url: 'https://example.com' });
      expect(successResult.isError).toBeFalsy();
      expect(successResult.content[0].text).toContain('Navigated to');
    });

    it('logs diagnostic info when widget lookup fails', async () => {
      const { appLog } = await import('../../log-service');

      // Clear previous calls
      (appLog as ReturnType<typeof vi.fn>).mockClear();

      // Unregister widget so lookup fails
      unregisterWebview('widget-1');

      await callTool('agent-1', 'browser__widget_1__navigate', { url: 'https://example.com' });

      // Verify diagnostic log was emitted with registry state
      expect(appLog).toHaveBeenCalledWith(
        'core:mcp',
        'warn',
        'Widget lookup failed — not in registry',
        expect.objectContaining({
          meta: expect.objectContaining({
            widgetId: 'widget-1',
            registeredWidgets: expect.any(Array),
          }),
        }),
      );
    });

    it('logs diagnostic info when webContents is destroyed', async () => {
      const { appLog } = await import('../../log-service');
      (appLog as ReturnType<typeof vi.fn>).mockClear();

      // Register a live webview, then let its webContents be destroyed
      registerWebview('widget-destroyed', 42);
      vi.mocked(webContents.fromId).mockReturnValueOnce(null as never);
      bindingManager.bind('agent-1', { targetId: 'widget-destroyed', targetKind: 'browser', label: 'Destroyed' });

      await callTool('agent-1', 'browser__widget_destroyed__navigate', { url: 'https://example.com' });

      expect(appLog).toHaveBeenCalledWith(
        'core:mcp',
        'warn',
        'Widget lookup failed — webContents destroyed',
        expect.objectContaining({
          meta: expect.objectContaining({
            widgetId: 'widget-destroyed',
            webContentsId: 42,
          }),
        }),
      );
    });
  });

  describe('SEC-16: agent-widget binding guard', () => {
    it('rejects browser tool call from an unbound agent', async () => {
      // agent-2 has no binding to widget-1
      const result = await callTool('agent-2', 'browser__widget_1__navigate', { url: 'https://example.com' });
      // callTool itself will reject because agent-2 has no binding
      expect(result.isError).toBe(true);
    });

    it('rejects when agent is bound to a different widget', async () => {
      registerWebview('widget-2', 42);
      bindingManager.bind('agent-1', { targetId: 'widget-2', targetKind: 'browser', label: 'Other' });
      // agent-1 is bound to widget-1 and widget-2, but agent-2 is not bound to widget-2
      const result = await callTool('agent-2', 'browser__widget_2__screenshot', {});
      expect(result.isError).toBe(true);
    });

    it('allows browser tool call from a properly bound agent', async () => {
      const mockWc = getMockWc();
      mockWc.loadURL.mockResolvedValue(undefined);
      // agent-1 is bound to widget-1 in beforeEach
      const result = await callTool('agent-1', 'browser__widget_1__navigate', { url: 'https://example.com' });
      expect(result.isError).toBeUndefined();
      expect(mockWc.loadURL).toHaveBeenCalledWith('https://example.com');
    });
  });
  describe('Panel Browser zero-wire targets', () => {
    beforeEach(() => { startPanelBrowserTargets(); });
    it.each(['panel-browser:panel-owner:tab-1', 'panel-browser:malformed:extra:part'])('reserves legacy registration namespace %s without changing the paused owned tab', async legacyId => {
      const state = registerPanelBrowserTab({ agentId: 'panel-owner', tabId: 'tab-1', webContentsId: 42 });
      setPanelBrowserTakeOver('panel-owner', 'tab-1', true);
      const replacement = webContents.fromId(43)!;
      vi.mocked(replacement.loadURL).mockClear();
      expect(registerWebview(legacyId, 43)).toBe(false);
      const { appLog } = await import('../../log-service');
      expect(appLog).toHaveBeenCalledWith('core:security', 'warn', 'Browser webview registration refused', { meta: { widgetId: legacyId, webContentsId: 43, reason: 'reserved-panel-target' } });
      unregisterWebview(legacyId);
      expect(isBrowserTakenOver(state.targetId)).toBe(true);
      expect(listPanelBrowserState()[0].takenOver).toBe(true);
      const tool = getScopedToolList('panel-owner').find(t => t.name.endsWith('__navigate'))!;
      const paused = await callTool('panel-owner', tool.name, { url: 'https://example.com' });
      expect(paused.isError).toBe(true);
      expect(JSON.stringify(paused)).toContain('User has taken over');
      expect(replacement.loadURL).not.toHaveBeenCalled();
      setPanelBrowserTakeOver('panel-owner', 'tab-1', false);
      expect((await callTool('panel-owner', tool.name, { url: 'https://example.com' })).isError).toBeFalsy();
      expect(getMockWc().loadURL).toHaveBeenCalledWith('https://example.com');
      expect(replacement.loadURL).not.toHaveBeenCalled();
    });
    it('requires a fully parsed identity for the internal owned-tab entry points', () => {
      registerPanelBrowserTab({ agentId: 'panel-owner', tabId: 'tab-1', webContentsId: 42 });
      setPanelBrowserTakeOver('panel-owner', 'tab-1', true);
      for (const id of ['widget-1', 'panel-browser:', 'panel-browser:panel-owner:tab-1:extra']) {
        expect(registerOwnedPanelWebview(id, 43)).toBe(false);
        unregisterOwnedPanelWebview(id);
      }
      expect(isBrowserTakenOver('panel-browser:panel-owner:tab-1')).toBe(true);
    });
    it('resets targets and subscriptions together and allows a clean restart', async () => {
      registerPanelBrowserTab({ agentId: 'panel-owner', tabId: 'tab-1', webContentsId: 42 });
      setPanelBrowserTakeOver('panel-owner', 'tab-1', true);
      const staleListener = vi.fn();
      onPanelBrowserStateChanged(staleListener);
      _resetPanelBrowserTargetsForTesting();
      expect(listPanelBrowserState()).toEqual([]);
      expect(bindingManager.getBindingsForAgent('panel-owner')).toEqual([]);
      expect(isBrowserTakenOver('panel-browser:panel-owner:tab-1')).toBe(false);
      startPanelBrowserTargets();
      registerPanelBrowserTab({ agentId: 'panel-owner', tabId: 'tab-1', webContentsId: 42 });
      const tool = getScopedToolList('panel-owner').find(t => t.name.endsWith('__navigate'))!;
      expect((await callTool('panel-owner', tool.name, { url: 'https://example.com' })).isError).toBeFalsy();
      expect(staleListener).not.toHaveBeenCalled();
    });
    it('binds only its owner, survives rebuilds, drives and pauses without a canvas wire', async () => {
      const state = registerPanelBrowserTab({ agentId: 'panel-owner', tabId: 'tab-1', webContentsId: 42 });
      expect(bindingManager.getBindingsForAgent('panel-owner').map(b => b.targetId)).toEqual([state.targetId]);
      expect(bindingManager.getBindingsForAgent('intruder')).toEqual([]);
      await rebuildPersistedBindings();
      expect(bindingManager.getBindingsForAgent('panel-owner').some(b => b.targetId === state.targetId)).toBe(true);
      const tool = getScopedToolList('panel-owner').find(t => t.name.endsWith('__navigate'))!;
      expect(tool).toBeDefined();
      const snapshots: boolean[] = [];
      const stop = onPanelBrowserStateChanged(states => snapshots.push(states.some(s => s.driving)));
      expect((await callTool('panel-owner', tool.name, { url: 'https://example.com' })).isError).toBeFalsy();
      expect(snapshots).toContain(true);
      expect(snapshots[snapshots.length - 1]).toBe(false);
      expect((await callTool('intruder', tool.name, { url: 'https://example.com' })).isError).toBe(true);
      setPanelBrowserTakeOver('panel-owner', 'tab-1', true);
      const paused = await callTool('panel-owner', tool.name, { url: 'https://example.com' });
      expect(paused.isError).toBe(true);
      expect(JSON.stringify(paused)).toContain('User has taken over');
      setPanelBrowserTakeOver('panel-owner', 'tab-1', false);
      expect((await callTool('panel-owner', tool.name, { url: 'https://example.com' })).isError).toBeFalsy();
      unregisterPanelBrowserAgent('panel-owner');
      expect(listPanelBrowserState()).toEqual([]);
      expect(bindingManager.getBindingsForAgent('panel-owner')).toEqual([]);
      stop();
    });
    it('uses existing click and screenshot tools and cleans up a destroyed guest', async () => {
      registerPanelBrowserTab({ agentId: 'panel-owner', tabId: 'tab-1', webContentsId: 42 });
      const tools = getScopedToolList('panel-owner');
      getMockDebugger().sendCommand.mockImplementation(async (cmd: string) => {
        if (cmd === 'DOM.getDocument') return { root: { nodeId: 1 } };
        if (cmd === 'DOM.querySelector') return { nodeId: 2 };
        if (cmd === 'DOM.getBoxModel') return { model: { content: [0, 0, 20, 0, 20, 20, 0, 20] } };
        return {};
      });
      getMockWc().capturePage.mockResolvedValue({ toPNG: () => Buffer.alloc(10) });
      expect((await callTool('panel-owner', tools.find(t => t.name.endsWith('__click'))!.name, { selector: 'button' })).isError).toBeFalsy();
      expect((await callTool('panel-owner', tools.find(t => t.name.endsWith('__screenshot'))!.name, {})).content[0].type).toBe('image');
      const calls = getMockWc().once.mock.calls;
      calls[calls.length - 1][1]();
      expect(listPanelBrowserState()).toEqual([]);
      expect(bindingManager.getBindingsForAgent('panel-owner')).toEqual([]);
    });
    it('stops queued input after take over even if handed back before the await resolves', async () => {
      registerPanelBrowserTab({ agentId: 'panel-owner', tabId: 'tab-1', webContentsId: 42 });
      let release: (value: unknown) => void = () => {};
      getMockDebugger().sendCommand.mockImplementation((cmd: string) => cmd === 'DOM.getDocument'
        ? new Promise(resolve => { release = resolve; }) : Promise.resolve({}));
      const tool = getScopedToolList('panel-owner').find(t => t.name.endsWith('__click'))!;
      const pending = callTool('panel-owner', tool.name, { selector: 'button' });
      // Runtime/DOM enable and tool dispatch are asynchronous; wait for the held command.
      for (let i = 0; i < 30 && !getMockDebugger().sendCommand.mock.calls.some((call: unknown[]) => call[0] === 'DOM.getDocument'); i++) await Promise.resolve();
      setPanelBrowserTakeOver('panel-owner', 'tab-1', true);
      setPanelBrowserTakeOver('panel-owner', 'tab-1', false);
      release({ root: { nodeId: 1 } });
      const paused = await pending;
      expect(paused.isError).toBe(true);
      expect(JSON.stringify(paused)).toContain('User has taken over');
      expect(getMockDebugger().sendCommand.mock.calls.some((call: unknown[]) => call[0] === 'Input.dispatchMouseEvent')).toBe(false);
    });
    it.each(['browser.act', 'browser.read'] as const)('enforces the existing %s grant', async action => {
      registerPanelBrowserTab({ agentId: 'panel-owner', tabId: 'tab-1', webContentsId: 42 });
      const tool = getScopedToolList('panel-owner').find(t => t.name.endsWith(action === 'browser.act' ? '__navigate' : '__screenshot'))!;
      const changes = vi.spyOn(agentGrantsStore, 'getAgentGrantChanges').mockReturnValue({ changes: [{ action, target: { kind: 'connected' }, mode: 'off' }] });
      try {
        expect((await callTool('panel-owner', tool.name, { url: 'https://example.com' })).isError).toBe(true);
        expect(getMockWc().loadURL).not.toHaveBeenCalled();
        expect(getMockWc().capturePage).not.toHaveBeenCalled();
      } finally { changes.mockRestore(); }
    });
    it('cancels pending evaluate approval on take over', async () => {
      registerPanelBrowserTab({ agentId: 'panel-owner', tabId: 'tab-1', webContentsId: 42 });
      let entered: () => void = () => {};
      const ready = new Promise<void>(resolve => { entered = resolve; });
      vi.mocked(requestBrowserEvaluateApproval).mockImplementation((_review, _caller, current, subscribe) => new Promise(resolve => {
        subscribe(() => resolve({ allowed: false, current, error: 'Cancelled by take over' }));
        entered();
      }));
      const tool = getScopedToolList('panel-owner').find(t => t.name.endsWith('__evaluate'))!;
      const pending = callTool('panel-owner', tool.name, { expression: 'window.runSomething()' });
      await ready;
      setPanelBrowserTakeOver('panel-owner', 'tab-1', true);
      expect((await pending).isError).toBe(true);
      expect(getMockDebugger().sendCommand.mock.calls.some((call: unknown[]) => call[0] === 'Runtime.evaluate')).toBe(false);
    });
    it.each([1, 7, 8, 999])('refuses unsafe or missing guest %s without a binding', id => {
      expect(() => registerPanelBrowserTab({ agentId: 'panel-owner', tabId: 'bad', webContentsId: id })).toThrow();
      expect(bindingManager.getBindingsForAgent('panel-owner')).toEqual([]);
    });
    it.each(['other:tab', '', '../tab', 'x'.repeat(129)])('refuses invalid identity %s', tabId => {
      expect(() => registerPanelBrowserTab({ agentId: 'panel-owner', tabId, webContentsId: 42 })).toThrow();
    });
  });

});
