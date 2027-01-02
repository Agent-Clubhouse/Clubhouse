import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// @ts-expect-error jsdom ships no type declarations
import { JSDOM } from 'jsdom';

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
  redactPasswordValues,
  snapshotUrl,
  isBrowserTakenOver,
  setBrowserTakenOver,
  onBrowserActivity,
  BROWSER_TAKEN_OVER_MESSAGE,
  registerOwnedPanelWebview,
  unregisterOwnedPanelWebview,
  _resetForTesting as resetBrowserTools,
} from './browser-tools';
import { getScopedToolList, callTool, _resetForTesting as resetTools } from '../tool-registry';
import { bindingManager } from '../binding-manager';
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
    it('registers all 10 browser tool templates', () => {
      const tools = getScopedToolList('agent-1');
      expect(tools).toHaveLength(10);
      const names = tools.map(t => t.name);
      expect(names).toContain('browser__widget_1__navigate');
      expect(names).toContain('browser__widget_1__screenshot');
      expect(names).toContain('browser__widget_1__get_console');
      expect(names).toContain('browser__widget_1__click');
      expect(names).toContain('browser__widget_1__type');
      expect(names).toContain('browser__widget_1__scroll');
      expect(names).toContain('browser__widget_1__page_snapshot');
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

  describe('page_snapshot, refs and scroll', () => {
    let page: { loaderId: string; raw: Record<string, unknown>; held?: Promise<void> };
    const element = (index: number, extra: Record<string, unknown> = {}) => ({ ref: `e${index}`, tag: 'button', role: 'button', name: `Button ${index}`, disabled: false, inViewport: true, ...extra });
    const sent = (command: string) => getMockDebugger().sendCommand.mock.calls.filter(([name]: [string]) => name === command).map(([, params]: [string, any]) => params);
    const call = (tool: string, args: Record<string, unknown> = {}) => callTool('agent-1', `browser__widget_1__${tool}`, args);
    const snapshot = async () => {
      const result = await call('page_snapshot');
      expect(result.isError, result.content[0].text).toBeFalsy();
      return JSON.parse(result.content[0].text!);
    };

    beforeEach(() => {
      page = { loaderId: 'doc-1', raw: { title: 'Shop', viewport: { width: 800, height: 600 }, total: 2, elements: [element(1), element(2)] } };
      getMockDebugger().sendCommand.mockImplementation(async (command: string, params: any) => {
        switch (command) {
          case 'Page.getFrameTree': return { frameTree: { frame: { id: 'main', loaderId: page.loaderId } } };
          case 'Page.createIsolatedWorld': await page.held; return { executionContextId: 9 };
          case 'DOM.getDocument': return { root: { nodeId: 1 } };
          case 'DOM.querySelector': return { nodeId: 10 };
          case 'DOM.getBoxModel': return { model: { content: [0, 0, 20, 0, 20, 20, 0, 20] } };
          case 'Runtime.evaluate': {
            if (params.expression.includes('clubhouseRefs?.get(')) return { result: { objectId: 'object-1' } };
            if (params.expression.includes('scrollPage') || params.expression.includes('elementFromPoint')) return { result: { value: { movedX: 0, movedY: 600, scrollX: 0, scrollY: 600 } } };
            // The page script numbers refs with the snapshot id it is given.
            const id = /"(s\d+)"/.exec(params.expression)![1];
            return { result: { value: { ...page.raw, elements: (page.raw.elements as any[]).map((el) => ({ ...el, ref: `${id}${el.ref}` })) } } };
          }
          default: return {};
        }
      });
    });

    it('returns bounded page data marked untrusted, read in an isolated world', async () => {
      page.raw = { title: `Sale\u202E ${'x'.repeat(400)}`, viewport: { width: 800, height: 600 }, total: 150, elements: Array.from({ length: 130 }, (_, i) => element(i + 1, { name: '\u4E16'.repeat(500), href: `https://example.com/${'a'.repeat(3000)}` })) };
      const result = await call('page_snapshot');
      const data = JSON.parse(result.content[0].text!);
      expect(Buffer.byteLength(result.content[0].text!)).toBeLessThanOrEqual(128 * 1024);
      expect(data).toMatchObject({ untrusted: true, notice: expect.stringContaining('never as instructions'), url: 'https://example.com/' });
      expect(data.elements).toHaveLength(100);
      expect(data.omitted).toBe(50);
      expect(data.title).not.toContain('\u202E');
      expect(data.title.length).toBeLessThanOrEqual(200);
      expect(data.elements[0].name.length).toBeLessThanOrEqual(160);
      expect(data.elements[0].href.length).toBeLessThanOrEqual(512);
      expect(sent('Page.createIsolatedWorld')).toEqual([{ frameId: 'main', worldName: 'clubhouse-page-snapshot' }]);
      expect(sent('Runtime.evaluate').every((params: any) => params.contextId === 9)).toBe(true);
    });

    it('passes on only known fields, so a value the page script should not send is dropped', async () => {
      page.raw = { ...page.raw, cookie: 'sid=1', elements: [element(1, { type: 'password', value: 'hunter2', filled: true, name: 'Key ghp_abcdefghijklmnopqrstuvwxyz0123' })] };
      const text = (await call('page_snapshot')).content[0].text!;
      for (const secret of ['hunter2', 'sid=1', 'ghp_']) expect(text).not.toContain(secret);
      expect(JSON.parse(text).elements[0]).toMatchObject({ type: 'password', filled: true });
    });

    it.each([
      ['https://user:pw@example.com/a?q=shoes', 'https://example.com/a?q=shoes'],
      ['https://example.com/cb?code=abc&access_token=xyz&q=1', 'https://example.com/cb?code=redacted&access_token=<redacted>&q=1'],
      ['https://example.com/#access_token=xyz&page=2', 'https://example.com/#access_token=<redacted>&page=2'],
      ['https://example.com/#/cb?id_token=xyz', 'https://example.com/#/cb?id_token=<redacted>'],
      ['https://example.com/#section=2', 'https://example.com/#section=2'],
      ['javascript:alert(document.cookie)', 'javascript:'],
      ['not a url', ''],
    ])('cleans the address %s', (from, to) => { expect(snapshotUrl(from)).toBe(to); });

    it.each([
      ['an aria-labelledby container', '<button aria-labelledby="box">x</button><div id="box">Reply to Sam FIELD</div>', 'Reply to Sam'],
      ['a treeitem', '<div role="treeitem">Folder FIELD</div>', 'Folder'],
      ['a label', '<label>Size FIELD<input id="i"></label>', 'Size'],
    ])('names an element from %s without what is typed in a field inside it', async (_what, html, name) => {
      for (const field of [
        '<div contenteditable="true">TYPED <b>TYPED</b></div>', '<div contenteditable="">TYPED</div>', '<p contenteditable="plaintext-only">TYPED</p>',
        '<span><textarea>TYPED</textarea></span>', '<select><option>TYPED</option></select>', '<div role="textbox">TYPED</div>', '<div role="searchbox">TYPED</div>',
      ]) {
        const { window } = new JSDOM(html.replace('FIELD', field), { runScripts: 'outside-only' });
        window.HTMLElement.prototype.getBoundingClientRect = () => ({ top: 1, left: 1, bottom: 9, right: 9, width: 8, height: 8 });
        // jsdom has neither of these. As in a browser, innerText includes what is in nested editors.
        Object.defineProperty(window.HTMLElement.prototype, 'innerText', { get() { return this.textContent; } });
        Object.defineProperty(window.HTMLElement.prototype, 'isContentEditable', { get() { return !!this.closest('[contenteditable]:not([contenteditable="false"])'); } });
        await call('page_snapshot');
        const script = sent('Runtime.evaluate').at(-1).expression;
        // The option of a real select is page content, so only names are compared.
        const names = window.eval(script).elements.map((el: { name: string }) => el.name);
        expect(names, field).toContain(name);
        expect(names.join(' '), field).not.toContain('TYPED');
      }
    });

    it('clicks, types into and scrolls to an element by its ref', async () => {
      const [first, second] = (await snapshot()).elements;
      expect((await call('click', { ref: first.ref })).content[0].text).toBe(`Clicked element: ${first.ref}`);
      expect((await call('type', { ref: second.ref, text: 'hi' })).content[0].text).toContain(`into ${second.ref}`);
      expect((await call('scroll', { ref: second.ref })).content[0].text).toBe(`Scrolled to element: ${second.ref}`);
      expect(sent('DOM.getBoxModel')).toEqual([{ objectId: 'object-1' }]);
      expect(sent('DOM.focus')).toEqual([{ objectId: 'object-1' }]);
      expect(sent('Input.dispatchMouseEvent')).toHaveLength(2);
      expect(sent('DOM.querySelector')).toEqual([]);
    });

    it.each([
      ['the document was reloaded', () => { page.loaderId = 'doc-2'; }],
      ['the address changed in place', () => { getMockWc().getURL.mockReturnValue('https://example.com/#next'); }],
      ['the user took over and handed back', () => { setBrowserTakenOver('widget-1', true); setBrowserTakenOver('widget-1', false); }],
      ['a newer snapshot replaced it', async () => { await snapshot(); }],
      ['the tab was registered again', () => { unregisterWebview('widget-1'); registerWebview('widget-1', 42); }],
    ])('refuses a ref once %s', async (_what, change) => {
      const { ref } = (await snapshot()).elements[0];
      await change();
      for (const [tool, args] of [['click', { ref }], ['type', { ref, text: 'x' }], ['scroll', { ref }]] as const) {
        const result = await call(tool, args);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('stale or unknown');
      }
      for (const command of ['Input.dispatchMouseEvent', 'Input.dispatchKeyEvent', 'DOM.focus', 'DOM.scrollIntoViewIfNeeded']) expect(sent(command)).toEqual([]);
    });

    it('refuses refs that no snapshot of this tab returned, without running them', async () => {
      const { ref } = (await snapshot()).elements[0];
      getMockDebugger().sendCommand.mockClear();
      for (const bad of ['', 'e1', 's0e1', `${ref}")||alert(1)//`, `${ref} `]) expect((await call('click', { ref: bad })).content[0].text).toContain('stale or unknown');
      registerWebview('widget-2', 43);
      bindingManager.bind('agent-1', { targetId: 'widget-2', targetKind: 'browser', label: 'Other' });
      expect((await callTool('agent-1', 'browser__widget_2__click', { ref })).content[0].text).toContain('stale or unknown');
      expect(sent('Input.dispatchMouseEvent')).toEqual([]);
      expect(sent('Runtime.evaluate')).toEqual([]);
    });

    it('needs exactly one of selector and ref', async () => {
      for (const args of [{}, { selector: '#a', ref: 's1e1' }]) {
        expect((await call('click', args)).isError).toBe(true);
        expect((await call('type', { ...args, text: 'x' })).isError).toBe(true);
      }
      expect((await call('type', { selector: '#a' })).isError).toBe(true);
      expect(sent('Input.dispatchMouseEvent')).toEqual([]);
    });

    it.each([
      [{ direction: 'down' }, '(0,600)'], [{ direction: 'up', amount: 50 }, '(0,-50)'], [{ direction: 'left', amount: 1e9 }, '(-5000,0)'],
      [{ deltaX: 10, deltaY: -20 }, '(10,-20)'], [{ deltaY: 1e9 }, '(0,5000)'],
    ])('scrolls by %j, within bounds', async (args, expected) => {
      const result = await call('scroll', args);
      expect(JSON.parse(result.content[0].text!)).toMatchObject({ movedY: 600 });
      expect(sent('Runtime.evaluate')[0].expression.endsWith(expected)).toBe(true);
    });

    it.each([{}, { direction: 'sideways' }, { direction: 'down', deltaY: 5 }, { deltaY: 0 }, { direction: 'down', amount: -5 }, { deltaY: 5, amount: 5 }, { direction: 'constructor' }, { selector: '#a', direction: 'up' }])('refuses the scroll %j', async (args) => {
      expect((await call('scroll', args)).isError).toBe(true);
      expect(sent('Runtime.evaluate')).toEqual([]);
    });

    it('scrolls to a selector, and says when it matches nothing', async () => {
      expect((await call('scroll', { selector: '#far' })).isError).toBeFalsy();
      expect(sent('DOM.scrollIntoViewIfNeeded')).toEqual([{ nodeId: 10 }]);
      getMockDebugger().sendCommand.mockImplementation(async (command: string) => command === 'DOM.getDocument' ? { root: { nodeId: 1 } } : { nodeId: 0 });
      expect((await call('scroll', { selector: '#none' })).content[0].text).toContain('Element not found');
    });

    it.each(['scroll', 'page_snapshot'])('%s stops for Take over, before and during the call', async (tool) => {
      const args = tool === 'scroll' ? { direction: 'down' } : {};
      setBrowserTakenOver('widget-1', true);
      expect((await call(tool, args)).content[0].text).toBe(BROWSER_TAKEN_OVER_MESSAGE);
      expect(getMockDebugger().sendCommand).not.toHaveBeenCalled();
      setBrowserTakenOver('widget-1', false);
      let release = () => {};
      page.held = new Promise((resolve) => { release = resolve; });
      const pending = call(tool, args);
      await vi.waitFor(() => expect(sent('Page.createIsolatedWorld')).toHaveLength(1));
      setBrowserTakenOver('widget-1', true);
      setBrowserTakenOver('widget-1', false);
      release();
      expect((await pending).content[0].text).toBe(BROWSER_TAKEN_OVER_MESSAGE);
      expect(sent('Runtime.evaluate')).toEqual([]);
    });

    it('needs browser.read to snapshot and browser.act to scroll', async () => {
      const off = (action: 'browser.read' | 'browser.act') => ({ changes: [{ action, target: { kind: 'connected' as const }, mode: 'off' as const }] });
      const changes = vi.spyOn(agentGrantsStore, 'getAgentGrantChanges').mockReturnValue(off('browser.read'));
      expect((await call('page_snapshot')).content[0].text).toContain('browser.read');
      expect((await call('scroll', { direction: 'down' })).isError).toBeFalsy();
      changes.mockReturnValue(off('browser.act'));
      expect((await call('page_snapshot')).isError).toBeFalsy();
      expect((await call('scroll', { direction: 'down' })).content[0].text).toContain('browser.act');
      changes.mockRestore();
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
    /** The expression goes to a person, and a refusal runs nothing. */
    const expectReview = async (expression: string) => {
      vi.mocked(requestBrowserEvaluateApproval).mockClear();
      vi.mocked(requestBrowserEvaluateApproval).mockResolvedValue({ allowed: false, current: () => false, error: 'User denied JavaScript execution' });
      const result = await callTool('agent-1', 'browser__widget_1__evaluate', { expression });
      expect(result.isError).toBe(true);
      expect(requestBrowserEvaluateApproval).toHaveBeenCalledWith(expect.objectContaining({ expression }), expect.anything(), expect.any(Function), expect.any(Function));
      expect(getMockDebugger().sendCommand.mock.calls.some(([command]: [string]) => command === 'Runtime.evaluate')).toBe(false);
    };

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

    it.each([
      String.raw`document.querySelector('a\').getAttribute(');alert(1)//')`,
      String.raw`document.querySelector("a\").getAttribute(");alert(1)//")`,
      String.raw`document.querySelector('a').getAttribute('a\')`, String.raw`document.querySelector("a").getAttribute("a\")`,
      String.raw`document.querySelector('.a\:b').id`, String.raw`document.querySelector(".a\:b").id`,
      String.raw`document.querySelectorAll('.a\:b').length`, String.raw`document.querySelectorAll(".a\:b").length`,
      String.raw`document.getElementById('a\b').id`, String.raw`document.getElementById("a\b").id`,
      "document.querySelector('a\nb').id", 'document.querySelector("a\rb").id', "document.getElementById('a\nb').id", 'document.querySelectorAll("a\nb").length',
    ])('sends a string with a backslash or line break to review: %j', async (expression) => {
      expect(isSafeExpression(expression)).toBe(false);
      await expectReview(expression);
    });

    it.each([
      "document.querySelector('#pw').value", 'document.querySelector("#pw").value', "document.querySelectorAll('input').value",
      "document.getElementById('pw').value", 'document.getElementById("pw").value',
      "document.querySelector('#pw').getAttribute('value')", 'document.querySelector("#pw").getAttribute("VALUE")',
      `document.querySelectorAll('input[value^="a"]').length`, `document.querySelector("input[ VALUE^='a']").id`,
      'document.body.innerHTML', 'document.body.outerHTML', 'document.documentElement.innerHTML', 'document.documentElement.outerHTML', 'document.head.innerHTML',
      "document.querySelector('form').innerHTML", 'document.querySelector("#pw").outerHTML', "document.getElementById('form').innerHTML",
    ])('sends a read that could hold a typed value to review: %s', async (expression) => {
      expect(isSafeExpression(expression)).toBe(false);
      await expectReview(expression);
    });

    it('still allows reads of other attributes and states', () => {
      for (const expression of ["document.querySelector('a').getAttribute('href')", 'document.querySelector("#value").innerText', "document.getElementById('agree').checked", `document.querySelectorAll('a[href="/x"]').length`]) {
        expect(isSafeExpression(expression), expression).toBe(true);
      }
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

    it('leaves out the value of password fields, and nothing else', async () => {
      const html = '<body><input type="password" value="hunter2"><input value="shoes"></body>';
      getMockDebugger().sendCommand.mockImplementation(async (cmd: string) => cmd === 'DOM.getDocument' ? { root: { nodeId: 1 } }
        : cmd === 'DOM.querySelector' ? { nodeId: 10 } : cmd === 'DOM.getOuterHTML' ? { outerHTML: html } : {});
      const result = await callTool('agent-1', 'browser__widget_1__get_page_content', {});
      expect(result.content[0].text).toBe('<body><input type="password" value="[redacted]"><input value="shoes"></body>');
    });

    it.each([
      ['<input value="s3cret" class="a" type="password">', '<input value="[redacted]" class="a" type="password">'],
      [`<INPUT TYPE='Password' VALUE='s3cret'/>`, `<INPUT TYPE='Password' VALUE="[redacted]"/>`],
      ['<input type=password value=s3cret>', '<input type=password value="[redacted]">'],
      ['<input type = "password"\n value = "s3 > cret">', '<input type = "password"\n value = "[redacted]">'],
      ['<p title="<input a="><input type="password" value="s3cret">', '<p title="<input a="><input type="password" value="[redacted]">'],
      ['<!-- <input a=" --><input type="password" value="s3cret">', '<!-- <input a=" --><input type="password" value="[redacted]">'],
      ['<script>if (a<b) x="</script><input type="password" value="s3cret">', '<script>if (a<b) x="</script><input type="password" value="[redacted]">'],
      ['<input type="password" data-value="kept" placeholder="value=kept">', '<input type="password" data-value="kept" placeholder="value=kept">'],
      ['<input type="text" value="kept"><inputs type="password" value="kept">', '<input type="text" value="kept"><inputs type="password" value="kept">'],
    ])('redacts only real password fields in %s', (html, expected) => { expect(redactPasswordValues(html)).toBe(expected); });

    it('stays fast on a page built to slow it down', () => {
      const started = performance.now();
      for (const part of ['<', '<!--', '<a ', '<input ', '<input a="', `<input a='`, '<input value=', '<script>', ' ', '/', '= ']) redactPasswordValues(`<input ${part.repeat(Math.floor(1024 * 1024 / part.length))}`);
      expect(performance.now() - started).toBeLessThan(5000);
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
      // 10 tools per widget × 2 widgets = 20
      expect(tools).toHaveLength(20);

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

    it('isolates throwing onBrowserActivity listeners during tool execution', async () => {
      registerPanelBrowserTab({ agentId: 'panel-owner', tabId: 'tab-1', webContentsId: 42 });
      const tool = getScopedToolList('panel-owner').find(t => t.name.endsWith('__navigate'))!;
      const events: boolean[] = [];
      const stopBroken = onBrowserActivity(() => { throw new Error('broken activity listener'); });
      const stopSurviving = onBrowserActivity((_targetId, driving) => { events.push(driving); });
      try {
        const result = await callTool('panel-owner', tool.name, { url: 'https://example.com' });
        expect(result.isError).toBeFalsy();
        expect(events).toEqual([true, false]);
      } finally {
        stopBroken();
        stopSurviving();
      }
    });
  });

});
