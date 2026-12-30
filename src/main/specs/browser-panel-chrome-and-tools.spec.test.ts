import * as fs from 'node:fs';
import * as path from 'node:path';
// @ts-expect-error jsdom ships no type declarations
import { JSDOM } from 'jsdom';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../services/dispatcher/dispatcher-settings', async (original) => ({
  ...await original<typeof import('../services/dispatcher/dispatcher-settings')>(),
  isDispatcherEnabled: () => true,
}));

/** A saved panel with one open Browser tab, read by the panel store as it loads. */
const savedPanel = vi.hoisted(() => {
  const scope = { hostId: 'local', projectId: 'project', agentId: 'worker' };
  const panel = { open: true, surface: 'browser', innerTabs: { browser: { tabs: [{ id: 'tab-1', title: 'Shop', url: 'https://shop.example/' }], activeTab: 'tab-1' } } };
  const stored = JSON.stringify({ version: 1, panels: { [JSON.stringify(Object.values(scope))]: panel } });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (key: string) => key === 'clubhouse_agent_panels_v1' ? stored : null, setItem: () => {}, removeItem: () => {} } });
  return { scope };
});

type Params = Record<string, unknown>;

/** One Browser guest (42) and the app's own window (1), as main sees them. */
const guest = vi.hoisted(() => {
  const session = { name: 'persist:plugin-browser' };
  const state = { url: '', loaded: [] as string[], sent: [] as Array<{ command: string; params: Params }>, answer: async (_command: string, _params: Params): Promise<unknown> => ({}) };
  const wc = {
    id: 42, session, getType: () => 'webview', isDestroyed: () => false, getURL: () => state.url,
    loadURL: async (url: string) => { state.loaded.push(url); },
    capturePage: async () => ({ toPNG: () => Buffer.alloc(4) }),
    on: () => {}, once: () => {}, removeListener: () => {},
    debugger: {
      attach: () => {}, detach: () => {}, removeListener: () => {},
      on: (event: string, listener: (...args: unknown[]) => void) => {
        if (event === 'message') listener({}, 'Runtime.executionContextCreated', { context: { id: 1, uniqueId: 'world', auxData: { isDefault: true, frameId: 'main' } } });
      },
      sendCommand: async (command: string, params: Params) => { state.sent.push({ command, params }); return state.answer(command, params); },
    },
  };
  return { session, state, wc };
});
vi.mock('electron', async (original) => ({
  ...await original<typeof import('electron')>(),
  session: { fromPartition: () => guest.session },
  webContents: { fromId: (id: number) => id === 42 ? guest.wc : id === 1 ? { ...guest.wc, id: 1, getType: () => 'window' } : null },
}));
const review = vi.hoisted(() => ({ allowed: false, asked: [] as string[] }));
vi.mock('../services/browser-evaluate-approval', () => ({
  requestBrowserEvaluateApproval: async (request: { expression: string }, _caller: unknown, current: () => boolean) => {
    review.asked.push(request.expression);
    return { allowed: review.allowed, current, ...(!review.allowed && { error: 'User denied JavaScript execution' }) };
  },
}));
const saved = vi.hoisted(() => ({ byAgent: {} as Record<string, GrantChange[]> }));
vi.mock('../services/agent-grants-store', async (original) => ({
  ...await original<typeof import('../services/agent-grants-store')>(),
  listAgentsWithGrantChanges: () => Object.keys(saved.byAgent),
  getAgentGrantChanges: (id: string) => saved.byAgent[id] && { changes: saved.byAgent[id] },
}));

import fixture from '../../../specs/fixtures/browser-panel-chrome-and-tools.json';
import type { GrantChange } from '../../shared/agent-grant-changes';
import { emptyPane, openPane, resolveBrowserTabUrl, sanitizeBrowserTabTitle, validatePaneOpen, type PaneState } from '../../shared/agent-panel-mcp';
import { normalizeBrowserUserAgent } from '../../shared/browser-user-agent';
import { AgentPanelBrowserSurface } from '../../renderer/chrome/AgentPanelBrowserSurface';
import { agentRegistry } from '../services/agent-registry';
import { bindingManager } from '../services/clubhouse-mcp/binding-manager';
import { _resetDispatcherGateForTesting, setDispatcherAgent, setDispatcherChatAgent, setDispatcherIdLookup } from '../services/clubhouse-mcp/dispatcher-gate';
import { _resetMcpCallGateForTesting, setMcpCaller } from '../services/clubhouse-mcp/mcp-call-gate';
import { callTool, getScopedToolList, _resetForTesting } from '../services/clubhouse-mcp/tool-registry';
import { registerBrowserTools, _resetForTesting as resetBrowserTools } from '../services/clubhouse-mcp/tools/browser-tools';
import { registerPanelBrowserTab, setPanelBrowserTakeOver, _resetPanelBrowserTargetsForTesting } from '../services/panel-browser-targets';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const PROJECT = '/project';
const AGENT = 'worker';
const TAB = 'tab-1';
const { chatAgentId, controllerAgentId } = fixture.ownTabsOnly;
const ALL_TOOLS = [...fixture.permissions.read, ...fixture.permissions.act].sort();

/** Arguments that each tool accepts, so a refusal is never about them. */
const ARGS: Record<string, Record<string, unknown>> = {
  click: { selector: 'button' }, type: { selector: 'input', text: 'x' }, evaluate: { expression: 'document.title' },
  navigate: { url: 'https://example.com/' }, scroll: { direction: 'down' },
};
const toolName = (targetId: string, tool: string) => `browser__${targetId.replace(/[^a-zA-Z0-9]/g, '_')}__${tool}`;
const call = (agentId: string, tool: string, args = ARGS[tool] ?? {}, targetId = `panel-browser:${agentId}:${TAB}`) => callTool(agentId, toolName(targetId, tool), args);
const listed = (agentId: string) => getScopedToolList(agentId).map((t) => t.name).filter((name) => name.startsWith('browser__')).map((name) => name.split('__')[2]).sort();
const sent = (command: string) => guest.state.sent.filter((entry) => entry.command === command);

/** Serve a page: the tools' own scripts run against it in jsdom, which has no layout of its own. */
function servePage(html: string, url = 'https://shop.example/') {
  const { window } = new JSDOM(html, { url, runScripts: 'outside-only' });
  window.HTMLElement.prototype.getBoundingClientRect = () => ({ top: 10, left: 10, bottom: 30, right: 90, width: 80, height: 20 });
  Object.defineProperty(window.HTMLElement.prototype, 'innerText', { get() { return this.textContent; } });
  Object.defineProperty(window.HTMLElement.prototype, 'isContentEditable', { get() { return !!this.closest('[contenteditable="true"]'); } });
  const page = { window, loaderId: 'document-1' };
  guest.state.url = url;
  guest.state.answer = async (command, params) => {
    switch (command) {
      case 'Page.getFrameTree': return { frameTree: { frame: { id: 'main', loaderId: page.loaderId } } };
      case 'Page.createIsolatedWorld': return { executionContextId: 7 };
      case 'DOM.getBoxModel': return { model: { content: [0, 0, 20, 0, 20, 20, 0, 20] } };
      case 'Runtime.evaluate': {
        const value = window.eval(params.expression);
        return { result: params.returnByValue ? { value: JSON.parse(JSON.stringify(value ?? null)) } : { ...(value && { objectId: 'element' }) } };
      }
      default: return {};
    }
  };
  return page;
}

describe('specs/browser-panel-chrome-and-tools.feature executable contract', () => {
  const reset = () => {
    _resetPanelBrowserTargetsForTesting();
    resetBrowserTools();
    bindingManager._resetForTesting();
    _resetForTesting();
    _resetMcpCallGateForTesting();
    _resetDispatcherGateForTesting();
    for (const id of [AGENT, chatAgentId, controllerAgentId]) agentRegistry.untrack(id);
    Object.assign(guest.state, { url: '', loaded: [], sent: [], answer: async () => ({}) });
    Object.assign(review, { allowed: false, asked: [] });
    saved.byAgent = {};
  };
  beforeEach(() => {
    reset();
    registerBrowserTools();
    for (const id of [AGENT, chatAgentId, controllerAgentId]) {
      setMcpCaller(id, PROJECT, {});
      agentRegistry.register(id, { projectPath: PROJECT, orchestrator: 'claude-code', runtime: 'chat' });
    }
    setDispatcherChatAgent(chatAgentId, true);
    setDispatcherAgent(controllerAgentId, true);
    setDispatcherIdLookup((id) => id === controllerAgentId);
  });
  afterEach(reset);

  it('matches the feature scenarios one to one, and every feature is linked in specs/INDEX.md', () => {
    const specs = path.join(REPO_ROOT, 'specs');
    const scenarios = [...fs.readFileSync(path.join(specs, 'browser-panel-chrome-and-tools.feature'), 'utf8').matchAll(/^\s*Scenario: (.+?)\r?$/gm)].map((m) => m[1]);
    expect(fixture.schemaVersion).toBe(1);
    expect([
      fixture.pageTitles.scenario, fixture.toolbar.scenario, fixture.userAgent.scenario, fixture.snapshotPrivacy.scenario, fixture.snapshotReferences.scenario,
      fixture.permissions.scenario, fixture.takeOver.scenario, fixture.ownTabsOnly.scenario, fixture.scriptApproval.scenario,
    ]).toEqual(scenarios);
    const linked = [...new Set([...fs.readFileSync(path.join(specs, 'INDEX.md'), 'utf8').matchAll(/\(([a-z0-9-]+\.feature)\)/g)].map((m) => m[1]))].sort();
    expect(linked).toEqual(fs.readdirSync(specs).filter((name) => name.endsWith('.feature')).sort());
  });

  it(fixture.pageTitles.scenario, () => {
    const { address, rawTitle, expectedTitle, spoofedAddress, tabId } = fixture.pageTitles;
    const title = sanitizeBrowserTabTitle(rawTitle);
    expect(title).toBe(expectedTitle);
    const withTab = (tabTitle: string): PaneState => ({ ...emptyPane(), innerTabs: { browser: { tabs: [{ id: tabId, title: tabTitle, url: address }], activeTab: tabId } } });
    const again = openPane(withTab(title), validatePaneOpen({ surface: 'browser', url: address }));
    expect(again.innerTabs.browser).toMatchObject({ activeTab: tabId, tabs: [{ id: tabId, title: expectedTitle, url: address }] });

    const spoofed = withTab(sanitizeBrowserTabTitle(spoofedAddress));
    expect(resolveBrowserTabUrl(spoofed.innerTabs.browser!.tabs[0])).toBe(address);
    const opened = openPane(spoofed, validatePaneOpen({ surface: 'browser', url: spoofedAddress }));
    expect(opened.innerTabs.browser!.tabs).toHaveLength(2);
    expect(opened.innerTabs.browser!.activeTab).not.toBe(tabId);
  });

  it(fixture.toolbar.scenario, () => {
    const { document } = new JSDOM(renderToStaticMarkup(createElement(AgentPanelBrowserSurface, { scope: savedPanel.scope, allowedTabIds: [TAB] }))).window;
    for (const label of fixture.toolbar.buttons) {
      const button = document.querySelector(`button[aria-label="${label}"]`);
      expect(button?.querySelector('svg'), label).toBeTruthy();
      expect(button?.textContent).toBe('');
    }
    expect(document.querySelector('input[aria-label="Address"]')).toBeTruthy();
    for (const text of fixture.toolbar.absentText) expect(document.documentElement.outerHTML).not.toContain(text);
  });

  it(fixture.userAgent.scenario, () => {
    for (const { raw, expected } of fixture.userAgent.cases) expect(normalizeBrowserUserAgent(raw)).toBe(expected);
  });

  it(fixture.snapshotPrivacy.scenario, async () => {
    const { html, address, cookie, storedValue, absent, expectedElements, maxElements, maxBytes } = fixture.snapshotPrivacy;
    const { window } = servePage(html, address);
    window.document.cookie = cookie;
    window.localStorage.setItem('auth', storedValue);
    window.sessionStorage.setItem('auth', storedValue);
    registerPanelBrowserTab({ agentId: AGENT, tabId: TAB, webContentsId: 42 });
    const result = await call(AGENT, 'page_snapshot');
    const text = result.content[0].text!;
    expect(result.isError, text).toBeFalsy();
    for (const secret of absent) expect(text).not.toContain(secret);
    const snapshot = JSON.parse(text);
    expect(snapshot).toMatchObject({ untrusted: true, title: 'Your account' });
    expect(snapshot.elements.map((el: { role: string; name: string; disabled?: boolean }) => ({ role: el.role, name: el.name, disabled: el.disabled === true }))).toEqual(expectedElements);
    expect(snapshot.elements.length).toBeLessThanOrEqual(maxElements);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(maxBytes);
  });

  it(fixture.snapshotReferences.scenario, async () => {
    const page = servePage(fixture.snapshotReferences.html);
    registerPanelBrowserTab({ agentId: AGENT, tabId: TAB, webContentsId: 42 });
    const { ref } = JSON.parse((await call(AGENT, 'page_snapshot')).content[0].text!).elements[0];
    expect((await call(AGENT, 'click', { ref })).isError).toBeFalsy();
    expect(sent('Input.dispatchMouseEvent')).toHaveLength(2);
    page.loaderId = 'document-2';
    const stale = await call(AGENT, 'click', { ref });
    expect(stale.isError).toBe(true);
    expect(stale.content[0].text).toContain(fixture.snapshotReferences.refusal);
    expect(sent('Input.dispatchMouseEvent')).toHaveLength(2);
  });

  it(fixture.permissions.scenario, async () => {
    servePage(fixture.snapshotReferences.html);
    registerPanelBrowserTab({ agentId: AGENT, tabId: TAB, webContentsId: 42 });
    expect(listed(AGENT)).toEqual(ALL_TOOLS);
    for (const [action, off, on] of [['browser.read', fixture.permissions.read, fixture.permissions.act], ['browser.act', fixture.permissions.act, fixture.permissions.read]] as const) {
      saved.byAgent = { [AGENT]: [{ action, target: { kind: 'connected' }, mode: 'off' }] };
      expect(listed(AGENT)).toEqual(on);
      for (const tool of off) expect((await call(AGENT, tool)).content[0].text).toContain(action);
      expect((await call(AGENT, action === 'browser.read' ? 'navigate' : 'page_snapshot')).isError).toBeFalsy();
    }
  });

  it(fixture.takeOver.scenario, async () => {
    servePage(fixture.snapshotReferences.html);
    registerPanelBrowserTab({ agentId: AGENT, tabId: TAB, webContentsId: 42 });
    setPanelBrowserTakeOver(AGENT, TAB, true);
    for (const tool of ALL_TOOLS) expect((await call(AGENT, tool)).content[0].text, tool).toBe(fixture.takeOver.message);
    expect(guest.state.sent).toEqual([]);
    expect(guest.state.loaded).toEqual([]);
    setPanelBrowserTakeOver(AGENT, TAB, false);
    expect((await call(AGENT, 'page_snapshot')).isError).toBeFalsy();
  });

  it(fixture.ownTabsOnly.scenario, async () => {
    const { tabId, refusedTargets, refusal } = fixture.ownTabsOnly;
    servePage(fixture.snapshotReferences.html);
    registerPanelBrowserTab({ agentId: chatAgentId, tabId, webContentsId: 42 });
    for (const targetId of refusedTargets) bindingManager.bind(chatAgentId, { targetId, targetKind: 'browser', label: 'Browser' });
    expect(listed(chatAgentId)).toEqual(ALL_TOOLS);
    expect((await call(chatAgentId, 'page_snapshot')).isError).toBeFalsy();
    for (const targetId of refusedTargets) {
      for (const tool of ALL_TOOLS) expect((await call(chatAgentId, tool, ARGS[tool] ?? {}, targetId)).content[0].text).toBe(refusal);
    }
    expect(() => registerPanelBrowserTab({ agentId: chatAgentId, tabId: 'app-window', webContentsId: 1 })).toThrow();
    saved.byAgent = { [controllerAgentId]: [{ action: 'browser.act', target: { kind: 'connected' }, mode: 'off' }] };
    expect(listed(chatAgentId)).toEqual(fixture.permissions.read);
    expect((await call(chatAgentId, 'navigate')).isError).toBe(true);
  });

  it(fixture.scriptApproval.scenario, async () => {
    const { simpleReads, reviewed, refusedAddresses } = fixture.scriptApproval;
    guest.state.url = 'https://shop.example/';
    guest.state.answer = async (command) => command === 'Page.getFrameTree' ? { frameTree: { frame: { id: 'main', loaderId: 'document-1' } } } : { result: { value: 'ok' } };
    registerPanelBrowserTab({ agentId: AGENT, tabId: TAB, webContentsId: 42 });
    for (const expression of simpleReads) expect((await call(AGENT, 'evaluate', { expression })).isError).toBeFalsy();
    expect(review.asked).toEqual([]);
    const ran = sent('Runtime.evaluate').length;
    for (const expression of reviewed) expect((await call(AGENT, 'evaluate', { expression })).content[0].text).toContain('denied');
    expect(review.asked).toEqual(reviewed);
    expect(sent('Runtime.evaluate')).toHaveLength(ran);
    review.allowed = true;
    expect((await call(AGENT, 'evaluate', { expression: reviewed[0] })).isError).toBeFalsy();
    expect(sent('Runtime.evaluate')).toHaveLength(ran + 1);
    for (const url of refusedAddresses) expect((await call(AGENT, 'navigate', { url })).isError, url).toBe(true);
    expect(guest.state.loaded).toEqual([]);
  });
});
