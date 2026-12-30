import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PANEL,
  PANEL_STORAGE_KEY,
  cleanTabFallbackTitle,
  loadAgentPanels,
  panelScopeKey,
  resolveBrowserTabUrl,
  sanitizeBrowserTabTitle,
  useAgentPanelStore,
} from './agentPanelStore';
const scope = { hostId: 'host', projectId: 'project', agentId: 'agent' };
beforeEach(() => { localStorage.clear(); useAgentPanelStore.setState({ panels: {}, activeScope: null }); });
describe('agent panel preferences', () => {
  it('never restores a raw artifact UUID as a label', () => {
    const id = '3beeabae-c842-44db-bbbd-e1fe094cf2fd';
    useAgentPanelStore.getState().update(scope, { innerTabs: { artifacts: { activeTab: id, tabs: [{ id, title: id, artifactId: id }] } } });
    expect(loadAgentPanels()[panelScopeKey(scope)].innerTabs.artifacts?.tabs[0]).toMatchObject({ id, title: 'Artifact' });
  });
  it('persists and restores browser tab url separately from title while staying backward compatible', () => {
    useAgentPanelStore.getState().update(scope, {
      innerTabs: {
        browser: {
          activeTab: 'modern',
          tabs: [
            { id: 'modern', title: 'clubhouse - Google Search', url: 'https://www.google.com/search?q=clubhouse' },
            { id: 'legacy', title: 'https://example.com/legacy' },
            { id: 'blank', title: 'Browser 1' },
            { id: 'corrupt', title: 'https://bank.example/', url: 'javascript:alert(1)' },
          ],
        },
      },
    });
    const restored = loadAgentPanels()[panelScopeKey(scope)].innerTabs.browser?.tabs;
    expect(restored?.[0]).toMatchObject({ id: 'modern', title: 'clubhouse - Google Search', url: 'https://www.google.com/search?q=clubhouse' });
    expect(restored?.[1]).toMatchObject({ id: 'legacy', title: 'https://example.com/legacy' });
    expect(restored?.[1].url).toBeUndefined();
    expect(restored?.[3].url).toBe('');
    expect(resolveBrowserTabUrl(restored![0])).toBe('https://www.google.com/search?q=clubhouse');
    expect(resolveBrowserTabUrl(restored![1])).toBe('https://example.com/legacy');
    expect(resolveBrowserTabUrl(restored![2])).toBe('');
    expect(resolveBrowserTabUrl(restored![3])).toBe('');
    expect(sanitizeBrowserTabTitle('  Hello\u202E\n\t\u0007\u200BWorld  ')).toBe('Hello World');
    expect(cleanTabFallbackTitle('x'.repeat(250))).toHaveLength(200);
    expect(Array.from(sanitizeBrowserTabTitle(`${'x'.repeat(199)}🚀z`))).toHaveLength(200);
    expect(sanitizeBrowserTabTitle(`${'x'.repeat(199)}🚀z`).endsWith('🚀')).toBe(true);
  });

  it('opens a fixed surface, changes surfaces, and closes on the active rail toggle', () => {
    const store = useAgentPanelStore.getState();
    store.toggle(scope, 'browser');
    expect(loadAgentPanels()[panelScopeKey(scope)]).toMatchObject({ open: true, surface: 'browser', follow: true });
    store.toggle(scope, 'artifacts');
    expect(loadAgentPanels()[panelScopeKey(scope)]).toMatchObject({ open: true, surface: 'artifacts' });
    store.toggle(scope, 'artifacts');
    expect(loadAgentPanels()[panelScopeKey(scope)].open).toBe(false);
  });
  it('isolates identical agent ids by host AND project and persists inner tabs, width, and Follow', () => {
    const store = useAgentPanelStore.getState();
    store.update(scope, { open: true, width: 510, follow: false, innerTabs: { browser: { tabs: [{ id: 'b', title: 'Page' }], activeTab: 'b' } } });
    store.toggle({ ...scope, hostId: 'other' }, 'terminal');
    store.toggle({ ...scope, projectId: 'other' }, 'changes');
    const saved = loadAgentPanels();
    expect(Object.keys(saved)).toHaveLength(3);
    expect(saved[panelScopeKey(scope)]).toMatchObject({ width: 510, follow: false, innerTabs: { browser: { activeTab: 'b' } } });
    expect(saved[panelScopeKey({ ...scope, hostId: 'other' })].surface).toBe('terminal');
  });
  it('persists never-networked local agents separately from pinned remote hosts', () => {
    const store = useAgentPanelStore.getState();
    store.toggle({ ...scope, hostId: 'local' }, 'browser');
    store.toggle({ ...scope, hostId: 'remote:pinned' }, 'terminal');
    expect(loadAgentPanels()[panelScopeKey({ ...scope, hostId: 'local' })].surface).toBe('browser');
    expect(loadAgentPanels()[panelScopeKey({ ...scope, hostId: 'remote:pinned' })].surface).toBe('terminal');
  });
  it('ignores old titlebar/Classic state without deleting it or re-closing a saved panel', () => {
    localStorage.setItem('clubhouse_explorer_tab_order_project', '["agents","plugin:files"]');
    localStorage.setItem('clubhouse_chrome_v2', '{"tabMru":{"project":["plugin:files"]}}');
    const before = localStorage.getItem('clubhouse_chrome_v2');
    expect(loadAgentPanels()).toEqual({});
    useAgentPanelStore.getState().toggle(scope, 'files');
    expect(loadAgentPanels()[panelScopeKey(scope)].open).toBe(true);
    expect(loadAgentPanels()[panelScopeKey(scope)].open).toBe(true);
    expect(localStorage.getItem('clubhouse_chrome_v2')).toBe(before);
    expect(localStorage.getItem('clubhouse_explorer_tab_order_project')).toBe('["agents","plugin:files"]');
  });
  it('shows dots only for surfaces not showing, clearing one when it opens', () => {
    const store = useAgentPanelStore.getState();
    store.agentEdited(scope, 'edited.ts', []);
    expect(loadAgentPanels()[panelScopeKey(scope)].changed.changes).toBe(true);
    store.toggle(scope, 'changes'); store.agentEdited(scope, 'edited.ts', []);
    expect(loadAgentPanels()[panelScopeKey(scope)].changed.changes).toBe(false);
  });
  it('handles corrupt storage and invalid active tabs without deleting source data', () => {
    localStorage.setItem(PANEL_STORAGE_KEY, 'broken');
    expect(loadAgentPanels()).toEqual({});
    expect(localStorage.getItem(PANEL_STORAGE_KEY)).toBe('broken');
    localStorage.setItem(PANEL_STORAGE_KEY, JSON.stringify({ version: 1, panels: { [panelScopeKey(scope)]: { ...DEFAULT_PANEL, innerTabs: { files: { tabs: [{ id: 'a', title: 'File' }], activeTab: 'gone' } } } } }));
    expect(loadAgentPanels()[panelScopeKey(scope)].innerTabs.files?.activeTab).toBe('a');
  });
  it('reports failed persistence while retaining in-memory work', async () => {
    const report = await import('./telemetry');
    const spy = vi.spyOn(report, 'reportChromeActionFailed');
    const save = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
    try {
      useAgentPanelStore.getState().toggle(scope, 'files');
      expect(useAgentPanelStore.getState().panels[panelScopeKey(scope)].open).toBe(true);
      expect(spy).toHaveBeenCalledWith('chrome_state_save', expect.any(Error));
    } finally { save.mockRestore(); spy.mockRestore(); }
  });
  it('follows edits in new file tabs and persists Follow separately for each file', () => {
    const store = useAgentPanelStore.getState();
    store.toggle(scope, 'files');
    store.openFile(scope, 'first.ts');
    store.setFileFollow(scope, false);
    store.agentEdited(scope, 'second.ts', [{ startLine: 4, endLine: 6 }]);
    const files = useAgentPanelStore.getState().panels[panelScopeKey(scope)];
    expect(files.innerTabs.files?.activeTab).toBe('second.ts');
    expect(files.innerTabs.files?.tabs[1]).toMatchObject({ follow: true, changed: false, changedLines: [{ startLine: 4, endLine: 6 }] });
    store.agentEdited(scope, 'first.ts', [{ startLine: 1, endLine: 1 }]);
    expect(useAgentPanelStore.getState().panels[panelScopeKey(scope)].innerTabs.files?.activeTab).toBe('second.ts');
    expect(loadAgentPanels()[panelScopeKey(scope)].innerTabs.files?.tabs[0]).toMatchObject({ follow: false, changed: true });
  });
  it('records hidden edits without changing the active surface or file, then clears dots on view', () => {
    const store = useAgentPanelStore.getState();
    store.openFile(scope, 'first.ts');
    store.toggle(scope, 'browser');
    store.agentEdited(scope, 'second.ts', []);
    expect(useAgentPanelStore.getState().panels[panelScopeKey(scope)]).toMatchObject({ surface: 'browser', changed: { files: true, changes: true },
      innerTabs: { files: { activeTab: 'first.ts', tabs: [{ id: 'first.ts' }, { id: 'second.ts', changed: true }] } } });
    store.toggle(scope, 'changes');
    expect(useAgentPanelStore.getState().panels[panelScopeKey(scope)].changed.changes).toBe(false);
    store.toggle(scope, 'files'); store.openFile(scope, 'second.ts');
    expect(useAgentPanelStore.getState().panels[panelScopeKey(scope)].innerTabs.files?.tabs[1].changed).toBe(false);
  });
  it('persists Changes scopes and never shares file state across host or project', () => {
    const store = useAgentPanelStore.getState();
    store.update(scope, { changesScope: 'turn' });
    store.openFile(scope, 'a.ts'); store.setFileFollow(scope, false);
    store.agentEdited({ ...scope, hostId: 'elsewhere' }, 'a.ts', []);
    store.agentEdited({ ...scope, projectId: 'elsewhere' }, 'a.ts', []);
    expect(loadAgentPanels()[panelScopeKey(scope)].changesScope).toBe('turn');
    expect(loadAgentPanels()[panelScopeKey({ ...scope, hostId: 'elsewhere' })].innerTabs.files?.tabs[0].follow).toBe(true);
    expect(loadAgentPanels()[panelScopeKey({ ...scope, projectId: 'elsewhere' })].innerTabs.files?.tabs[0].follow).toBe(true);
  });
});

describe('persisted plugin surface validation', () => {
  it.each([
    'plugin:__proto__', 'plugin:constructor', 'plugin:prototype',
    'plugin:my-plugin\n', 'plugin:my-plugin\r', 'plugin:my plugin', 'plugin:my\tplugin', 'plugin:my\nplugin', 'plugin:my\u0000plugin',
    'plugin:', 'plugin', 'plugin:app:my-plugin', 'plugin:../my-plugin',
    'plugin:MyPlugin', 'plugin:my_plugin', `plugin:${'a'.repeat(129)}`,
  ])('falls back safely for %j without deleting saved data', surface => {
    const stored = JSON.stringify({ version: 1, panels: { [panelScopeKey(scope)]: { ...DEFAULT_PANEL, open: true, surface } } });
    localStorage.setItem(PANEL_STORAGE_KEY, stored);
    expect(loadAgentPanels()[panelScopeKey(scope)]).toMatchObject({ open: true, surface: 'files' });
    expect(localStorage.getItem(PANEL_STORAGE_KEY)).toBe(stored);
  });

  it.each(['my-plugin', 'a'.repeat(128)])('persists and restores bounded manifest ID %s', id => {
    useAgentPanelStore.getState().toggle(scope, `plugin:${id}`);
    expect(loadAgentPanels()[panelScopeKey(scope)]).toMatchObject({ open: true, surface: `plugin:${id}` });
  });
});

describe('first Terminal and Browser tab', () => {
  const local = { ...scope, hostId: 'local' };
  const tabs = (surface: 'terminal' | 'browser') => useAgentPanelStore.getState().panels[panelScopeKey(local)]?.innerTabs[surface]?.tabs;
  it.each([['terminal', 'Terminal 1'], ['browser', 'Browser 1']] as const)('creates one %s tab when the panel opens, not while closed', (surface, title) => {
    const store = useAgentPanelStore.getState();
    store.update(local, { surface, changed: { [surface]: true } });
    expect(tabs(surface)).toBeUndefined();
    store.toggle(local);
    expect(tabs(surface)?.map(tab => tab.title)).toEqual([title]);
    store.toggle(local);
    store.toggle(local, surface);
    expect(tabs(surface)).toHaveLength(1);
  });
  it('does not create a tab when the toggle closes the panel', () => {
    const store = useAgentPanelStore.getState();
    store.update(local, { open: true, surface: 'terminal' });
    store.toggle(local, 'terminal');
    expect(tabs('terminal')).toBeUndefined();
  });
  it.each([['terminal', 'Terminal'], ['browser', 'Browser']] as const)('never repeats a %s title after an earlier tab closes', (surface, label) => {
    const store = useAgentPanelStore.getState();
    store.addTab(local, surface);
    store.addTab(local, surface);
    store.update(local, { innerTabs: { [surface]: { tabs: tabs(surface)!.slice(1), activeTab: tabs(surface)![1].id } } });
    store.addTab(local, surface);
    store.addTab(local, surface);
    expect(tabs(surface)?.map(tab => tab.title)).toEqual([`${label} 2`, `${label} 1`, `${label} 3`]);
  });
  it('does not create a browser tab for a remote agent', () => {
    useAgentPanelStore.getState().toggle(scope, 'browser');
    expect(useAgentPanelStore.getState().panels[panelScopeKey(scope)].innerTabs.browser).toBeUndefined();
  });
});

describe('legacy surface transitions', () => {
  it('isolates malformed storage keys from valid selections and leaves the source intact', () => {
    const stored = JSON.stringify({ version: 1, panels: {
      invalid: {}, [panelScopeKey(scope)]: { ...DEFAULT_PANEL, open: true, surface: 'plugin:notes', width: 555 },
    } });
    localStorage.setItem(PANEL_STORAGE_KEY, stored);
    expect(loadAgentPanels()[panelScopeKey(scope)]).toMatchObject({ surface: 'plugin:notes', open: true, width: 555 });
    expect(localStorage.getItem(PANEL_STORAGE_KEY)).toBe(stored);
  });

  it('rejects malformed runtime shortcuts and only clears the background flag on user toggle', () => {
    const store = useAgentPanelStore.getState();
    store.update(scope, { backgroundOpen: true, follow: false, surface: 'plugin:notes', changed: { browser: true } });
    store.toggle(scope, 'plugin:app:notes');
    expect(useAgentPanelStore.getState().panels[panelScopeKey(scope)]).toMatchObject({ surface: 'plugin:notes', open: false, backgroundOpen: true });
    store.toggle(scope);
    expect(useAgentPanelStore.getState().panels[panelScopeKey(scope)]).toMatchObject({
      surface: 'plugin:notes', open: true, follow: false, backgroundOpen: false, changed: { browser: true },
    });
    store.update(scope, { surface: 'plugin:constructor' });
    expect(loadAgentPanels()[panelScopeKey(scope)]).toMatchObject({ surface: 'files', open: true, follow: false, changed: { browser: true } });
  });
});
