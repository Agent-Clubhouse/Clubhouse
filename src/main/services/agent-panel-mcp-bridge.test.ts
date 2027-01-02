import { beforeEach, expect, it, vi } from 'vitest';
import { emptyPane, applyPaneRequest } from '../../shared/agent-panel-mcp';
const mocks = vi.hoisted(() => ({ get: vi.fn(), auth: vi.fn() }));
vi.mock('./agent-registry', () => ({ agentRegistry: { get: mocks.get, onAuthChange: mocks.auth } }));
import { agentRegistry } from './agent-registry';
import { paneState, publishPaneState, commandPane, onPaneCommand, syncPaneState, resetAgentPanelBridgeForTesting } from './agent-panel-mcp-bridge';
beforeEach(() => {
 resetAgentPanelBridgeForTesting();
 mocks.auth.mockReturnValue(() => {});
 mocks.auth.mockClear();
 mocks.get.mockImplementation((id: string) => id === 'caller' || id === 'victim' ? {} : undefined);
 for (const id of ['caller', 'victim']) {
  const commands = syncPaneState(id, emptyPane());
  publishPaneState(id, emptyPane(), commands.length ? commands[commands.length - 1].seq : 0);
 }
});
it('isolates state and closes only the caller', () => {
 publishPaneState('victim', { ...emptyPane(), surface: 'artifacts' });
 publishPaneState('caller', { ...emptyPane(), open: true, follow: false, selection: { path: 'a', startLine: 1, endLine: 2 } });
 const listener = vi.fn();
 const stop = onPaneCommand(listener);
 expect(commandPane('caller', null)).toMatchObject({ open: false, follow: false, selection: { path: 'a' } });
 expect(paneState('victim').surface).toBe('artifacts');
 expect(listener.mock.calls[0][0].agentId).toBe('caller');
 stop();
});
it('rejects unknown authenticated identities', () => {
 expect(() => paneState('unknown')).toThrow();
 expect(() => commandPane('unknown', { surface: 'terminal' })).toThrow();
});

it.each([true, false])('replays unmounted browser commands on current Follow=%s and drains exactly once', follow => {
 commandPane('caller', { surface: 'browser', url: 'https://example.com/a' });
 const human = { ...emptyPane(), follow, surface: 'terminal' };
 const commands = syncPaneState('caller', human);
 const hydrated = commands.reduce((state, command) => applyPaneRequest(state, command.request), human);
 expect(hydrated).toMatchObject({ open: true, follow, surface: follow ? 'browser' : 'terminal', changed: { browser: !follow } });
 expect(hydrated.innerTabs.browser?.tabs[0]).toMatchObject({ id: 'pane-browser-1', title: 'https://example.com/a', url: 'https://example.com/a' });
 expect(syncPaneState('caller', human)).toEqual(commands);
 publishPaneState('caller', hydrated, commands[commands.length - 1].seq);
 expect(syncPaneState('caller', hydrated)).toEqual([]);
 expect(paneState('victim')).toEqual(emptyPane());
});
it('reuses a published browser tab matched by url without overwriting its page title (B1)', () => {
 publishPaneState('caller', {
  ...emptyPane(),
  open: true,
  surface: 'files',
  innerTabs: {
   browser: {
    activeTab: 'pane-browser-1',
    tabs: [{ id: 'pane-browser-1', title: 'Example Domain', url: 'https://example.com' }],
   },
  },
 });
 const next = commandPane('caller', { surface: 'browser', url: 'https://example.com' });
 expect(next.innerTabs.browser?.tabs).toHaveLength(1);
 expect(next.innerTabs.browser?.activeTab).toBe('pane-browser-1');
 expect(next.innerTabs.browser?.tabs[0]).toMatchObject({
  id: 'pane-browser-1',
  title: 'Example Domain',
  url: 'https://example.com',
 });
});

it('opens a fresh tab instead of matching a tab whose title spoofs another url (B2)', () => {
 publishPaneState('caller', {
  ...emptyPane(),
  open: true,
  surface: 'files',
  innerTabs: {
   browser: {
    activeTab: 'evil',
    tabs: [{ id: 'evil', title: 'https://bank.example/', url: 'https://evil.example/' }],
   },
  },
 });
 const next = commandPane('caller', { surface: 'browser', url: 'https://bank.example/' });
 expect(next.innerTabs.browser?.tabs).toHaveLength(2);
 expect(next.innerTabs.browser?.tabs[0]).toMatchObject({
  id: 'evil',
  title: 'https://bank.example/',
  url: 'https://evil.example/',
 });
 expect(next.innerTabs.browser?.activeTab).toBe('pane-browser-2');
 expect(next.innerTabs.browser?.tabs[1]).toMatchObject({
  id: 'pane-browser-2',
  title: 'https://bank.example/',
  url: 'https://bank.example/',
 });
});

it('sanitizes invalid published browser tab urls so commands cannot match spoofed titles', () => {
 publishPaneState('caller', {
  ...emptyPane(),
  open: true,
  surface: 'files',
  innerTabs: {
   browser: {
    activeTab: 'bad',
    tabs: [{ id: 'bad', title: 'https://bank.example/', url: 'javascript:alert(1)' }],
   },
  },
 });
 expect(paneState('caller').innerTabs.browser?.tabs[0].url).toBe('');
 const next = commandPane('caller', { surface: 'browser', url: 'https://bank.example/' });
 expect(next.innerTabs.browser?.tabs).toHaveLength(2);
 expect(next.innerTabs.browser?.activeTab).toBe('pane-browser-2');
});

it('preserves queued ordering through stale state publications, including close', () => {
 commandPane('caller', { surface: 'terminal' });
 commandPane('caller', { surface: 'browser', url: 'https://example.com/a' });
 commandPane('caller', null);
 publishPaneState('caller', emptyPane());
 expect(paneState('caller')).toMatchObject({ open: false, surface: 'browser' });
 const commands = syncPaneState('caller', emptyPane());
 const state = commands.reduce((current, command) => applyPaneRequest(current, command.request), emptyPane());
 expect(state).toMatchObject({ open: false, surface: 'browser' });
 expect(state.innerTabs.terminal?.tabs).toHaveLength(1);
});

it('acknowledges only the applied prefix and retains commands queued after a read', () => {
 commandPane('caller', { surface: 'terminal' });
 const first = syncPaneState('caller', emptyPane());
 commandPane('caller', { surface: 'browser', url: 'https://example.com/new' });
 const applied = applyPaneRequest(emptyPane(), first[0].request);
 publishPaneState('caller', applied, first[0].seq);
 const remaining = syncPaneState('caller', applied);
 expect(remaining).toHaveLength(1);
 expect(remaining[0].seq).toBeGreaterThan(first[0].seq);
 expect(remaining[0].request).toMatchObject({ surface: 'browser' });
 expect(() => publishPaneState('caller', applied, -1)).toThrow();
 expect(() => publishPaneState('caller', applied, Number.MAX_SAFE_INTEGER)).toThrow();
});

it('initializes auth cleanup lazily once and resets its subscription', () => {
 expect(mocks.auth).toHaveBeenCalledTimes(1);
 commandPane('caller', { surface: 'terminal' });
 syncPaneState('caller', emptyPane());
 expect(mocks.auth).toHaveBeenCalledTimes(1);
 const stop = vi.fn();
 resetAgentPanelBridgeForTesting();
 mocks.auth.mockReturnValue(stop);
 paneState('caller');
 expect(mocks.auth).toHaveBeenCalledTimes(2);
 resetAgentPanelBridgeForTesting();
 expect(stop).toHaveBeenCalledTimes(1);
});

it('permits a partial registry mock without an auth subscription and initializes once it becomes available', () => {
 resetAgentPanelBridgeForTesting();
 const original = agentRegistry.onAuthChange;
 try {
  agentRegistry.onAuthChange = undefined as unknown as typeof original;
  expect(paneState('caller')).toEqual(emptyPane());
  agentRegistry.onAuthChange = original;
  mocks.auth.mockClear();
  paneState('caller');
  paneState('caller');
  expect(mocks.auth).toHaveBeenCalledTimes(1);
 } finally {
  agentRegistry.onAuthChange = original;
  resetAgentPanelBridgeForTesting();
 }
});

it('isolates throwing pane command listeners so remaining listeners and callers proceed', () => {
 const surviving = vi.fn();
 const stopBroken = onPaneCommand(() => { throw new Error('listener failed'); });
 const stopSurviving = onPaneCommand(surviving);
 try {
  const next = commandPane('caller', { surface: 'terminal' });
  expect(next).toMatchObject({ open: true, surface: 'terminal' });
  expect(surviving).toHaveBeenCalledExactlyOnceWith({ agentId: 'caller', state: next });
 } finally {
  stopBroken();
  stopSurviving();
 }
});
