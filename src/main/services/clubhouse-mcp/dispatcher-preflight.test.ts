import { beforeEach, expect, it, vi } from 'vitest';
import { applyGrantChanges } from '../../../shared/agent-grant-changes';
import { defaultGrants } from '../../../shared/default-grants';
import type { AgentGrantChanges } from '../../../shared/agent-grant-changes';
import type { GrantMode } from '../../../shared/agent-grants';
const h = vi.hoisted(() => ({ mode: 'allow' as GrantMode, enabled: true, saved: undefined as AgentGrantChanges | undefined, handler: vi.fn() }));
vi.mock('../dispatcher/dispatcher-service', async (importOriginal) => ({
  ...await importOriginal<typeof import('../dispatcher/dispatcher-service')>(),
  getDispatcherState: () => ({ enabled: h.enabled, path: '/dispatcher', config: { id: 'dispatcher', access: 'full_access' } }),
}));
vi.mock('../agent-grants-service', async (importOriginal) => ({
  ...await importOriginal<typeof import('../agent-grants-service')>(),
  grantsFromFacts: () => applyGrantChanges(defaultGrants({ dispatcher: true, helper: false, orchestrates: false, crossProject: false }),
    { changes: [{ action: 'settings.app.read', target: { kind: 'app' }, mode: h.mode }, ...(h.saved?.changes ?? [])], template: h.saved?.template }),
}));
vi.mock('../free-agent-settings', async (importOriginal) => ({
  ...await importOriginal<typeof import('../free-agent-settings')>(),
  agentAccess: () => 'full_access',
}));
vi.mock('../agent-grants-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('../agent-grants-store')>(),
  getAgentGrantChanges: () => h.saved,
  readAgentGrantChangesForDisplay: () => ({ state: 'ok', value: h.saved, inputs: [] }),
  getAgentGrantRevision: () => 'fixture',
}));
import * as registrations from '../agent-registry';
import { localConnectionWakeOn } from '../connection-grants-store';
import { isDispatcherAgent } from './dispatcher-gate';
import { registerConnectionTools } from './tools/connection-tools';
import { registerGlobalTool, registerToolTemplate, preflightDispatcherTool, _resetForTesting } from './tool-registry';
import type { McpBinding } from './types';

beforeEach(() => {
  _resetForTesting(); h.mode = 'allow'; h.enabled = true; h.saved = undefined; h.handler.mockReset();
  registerGlobalTool('read_fixture', { description: 'Read fixture', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } }, h.handler,
    { group: 'dispatcher', grant: { actions: ['settings.app.read'], target: 'app' } });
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

it('preflights Wake it for a stopped Dispatcher while enforcing disabled wire tools', async () => {
  const wire: McpBinding = { agentId: 'dispatcher', targetId: 'preflight-wake-peer', targetKind: 'agent', label: 'Wake peer' };
  registerToolTemplate('agent', 'wake_agent', { description: 'Wake fixture', inputSchema: { type: 'object' } }, h.handler,
    { grant: { actions: ['agent.wake'], target: 'bound' } });

  expect(isDispatcherAgent(wire.agentId)).toBe(false);
  expect(localConnectionWakeOn(wire.agentId, wire.targetId)).toBe(false);
  expect(await preflightDispatcherTool(wire.agentId, 'wake_agent', {}, wire)).toBe(true);
  expect(await preflightDispatcherTool(wire.agentId, 'wake_agent', {}, { ...wire, disabledTools: ['wake_agent'] })).toBe(false);
  expect(h.handler).not.toHaveBeenCalled();
});

it.each([
  { view: undefined, management: 'allow', expected: true },
  { view: 'allow', management: 'off', expected: true },
  { view: 'ask', management: 'off', expected: true },
  { view: 'off', management: 'allow', expected: false },
] as const)('preflights view fallback and explicit $view with changes=$management', async ({ view, management, expected }) => {
  h.saved = { changes: [{ action: 'connection.manage', target: { kind: 'any' }, mode: management }, { action: 'connection.manage', target: { kind: 'connected' }, mode: 'off' }, ...(view ? [{ action: 'connection.read' as const, target: { kind: 'any' as const }, mode: view }] : [])] };
  registerConnectionTools();
  const handlerEntry = vi.spyOn(registrations, 'getAgentProjectPath').mockImplementation(() => { throw new Error('Preflight entered list_connections.'); });
  try {
    expect(await preflightDispatcherTool('dispatcher', 'list_connections', {})).toBe(expected);
    expect(handlerEntry).not.toHaveBeenCalled();
  } finally { handlerEntry.mockRestore(); }
});
