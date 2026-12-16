import { beforeEach, expect, it, vi } from 'vitest';
import { applyGrantChanges } from '../../../shared/agent-grant-changes';
import { defaultGrants } from '../../../shared/default-grants';
import type { GrantMode } from '../../../shared/agent-grants';
const h = vi.hoisted(() => ({ mode: 'allow' as GrantMode, enabled: true, readOnly: false, handler: vi.fn() }));
vi.mock('../dispatcher/dispatcher-service', () => ({ getDispatcherState: () => ({ enabled: h.enabled, path: '/dispatcher', config: { id: 'dispatcher', access: 'full_access' } }) }));
vi.mock('../agent-grants-service', () => ({ grantsFromFacts: () => h.readOnly
  ? [{ action: 'connection.read', target: { kind: 'any' }, mode: 'allow' }]
  : applyGrantChanges(defaultGrants({ dispatcher: true, helper: false, orchestrates: false, crossProject: false }), { changes: [{ action: 'settings.app.read', target: { kind: 'app' }, mode: h.mode }] }) }));
vi.mock('../free-agent-settings', () => ({ agentAccess: () => 'full_access' }));
import { registerGlobalTool, preflightDispatcherTool, _resetForTesting } from './tool-registry';

beforeEach(() => {
  _resetForTesting(); h.mode = 'allow'; h.enabled = true; h.readOnly = false; h.handler.mockReset();
  registerGlobalTool('read_fixture', { description: 'Read fixture', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } }, h.handler,
    { group: 'dispatcher', grant: { actions: ['settings.app.read'], target: 'app' } });
});

it('admits a connection read with only viewing permission, and refuses connection changes', async () => {
  h.readOnly = true;
  registerGlobalTool('connection_read_fixture', { description: 'View', inputSchema: { type: 'object', properties: {} } }, h.handler,
    { group: 'connectionReads', grant: { actions: ['connection.read'], target: 'self' } });
  registerGlobalTool('connection_edit_fixture', { description: 'Change', inputSchema: { type: 'object', properties: {} } }, h.handler,
    { group: 'connections', grant: { actions: ['connection.manage'], target: 'self' } });
  expect(await preflightDispatcherTool('dispatcher', 'connection_read_fixture', {})).toBe(true);
  expect(await preflightDispatcherTool('dispatcher', 'connection_edit_fixture', {})).toBe(false);
  expect(h.handler).not.toHaveBeenCalled();
});

it.each(['allow', 'ask', 'off'] as const)('evaluates saved Dispatcher %s through the shared evaluator without running anything', async mode => {
  h.mode = mode;
  expect(await preflightDispatcherTool('dispatcher', 'read_fixture', { id: 'one' })).toBe(mode !== 'off');
  expect(h.handler).not.toHaveBeenCalled();
});

it('refuses disabled, wrong identity, absent tools and invalid schema before any handler', async () => {
  expect(await preflightDispatcherTool('other', 'read_fixture', { id: 'one' })).toBe(false);
  expect(await preflightDispatcherTool('dispatcher', 'missing', {})).toBe(false);
  expect(await preflightDispatcherTool('dispatcher', 'read_fixture', {})).toBe(false);
  expect(await preflightDispatcherTool('dispatcher', 'read_fixture', { id: 1 })).toBe(false);
  h.enabled = false;
  expect(await preflightDispatcherTool('dispatcher', 'read_fixture', { id: 'one' })).toBe(false);
  expect(h.handler).not.toHaveBeenCalled();
});
