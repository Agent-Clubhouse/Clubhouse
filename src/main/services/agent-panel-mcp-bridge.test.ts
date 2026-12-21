import { beforeEach, expect, it, vi } from 'vitest';
import { emptyPane } from '../../shared/agent-panel-mcp';
const mocks = vi.hoisted(() => ({ get: vi.fn(), auth: vi.fn() }));
vi.mock('./agent-registry', () => ({ agentRegistry: { get: mocks.get, onAuthChange: mocks.auth } }));
import { paneState, publishPaneState, commandPane, onPaneCommand, syncPaneState } from './agent-panel-mcp-bridge';
beforeEach(() => { mocks.get.mockImplementation((id: string) => id === 'caller' || id === 'victim' ? {} : undefined); syncPaneState('caller', emptyPane()); syncPaneState('victim', emptyPane()); publishPaneState('caller', emptyPane()); publishPaneState('victim', emptyPane()); });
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
 const hydrated = syncPaneState('caller', human)!;
 expect(hydrated).toMatchObject({ open: true, follow, surface: follow ? 'browser' : 'terminal', changed: { browser: !follow } });
 expect(hydrated.innerTabs.browser?.tabs[0]).toMatchObject({ id: 'pane-browser-1', title: 'https://example.com/a' });
 expect(syncPaneState('caller', hydrated)).toBeNull();
 expect(paneState('victim')).toEqual(emptyPane());
});
it('preserves queued ordering through stale state publications, including close', () => {
 commandPane('caller', { surface: 'terminal' });
 commandPane('caller', { surface: 'browser', url: 'https://example.com/a' });
 commandPane('caller', null);
 publishPaneState('caller', emptyPane());
 expect(paneState('caller')).toMatchObject({ open: false, surface: 'browser' });
 const state = syncPaneState('caller', emptyPane())!;
 expect(state).toMatchObject({ open: false, surface: 'browser' });
 expect(state.innerTabs.terminal?.tabs).toHaveLength(1);
});
