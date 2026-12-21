import { beforeEach, expect, it, vi } from 'vitest';
import { emptyPane } from '../../shared/agent-panel-mcp';
const mocks = vi.hoisted(() => ({ get: vi.fn(), auth: vi.fn() }));
vi.mock('./agent-registry', () => ({ agentRegistry: { get: mocks.get, onAuthChange: mocks.auth } }));
import { paneState, publishPaneState, commandPane, onPaneCommand } from './agent-panel-mcp-bridge';
beforeEach(() => { mocks.get.mockImplementation((id: string) => id === 'caller' || id === 'victim' ? {} : undefined); });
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
