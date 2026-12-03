import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig } from '../../../../shared/types';
const fixture = vi.hoisted(() => ({ mode: 'allow', running: false, beforeWrite: (() => {}) as () => void, afterWrite: (() => {}) as () => void,
  agent: {} as DurableAgentConfig, written: vi.fn() }));
vi.mock('../mcp-call-gate', async original => ({ ...await original<typeof import('../mcp-call-gate')>(), mcpCallAccess: () => 'open' }));
vi.mock('../../project-store', () => ({ peekProjects: async () => [{ id: 'p', name: 'Project', path: '/project' }], projectRegistryMutationState: () => ({ generation: 1, pending: false }) }));
vi.mock('../../agent-config-reader', () => ({ resolveAgentConfigTarget: async (ref: string, project?: string) => {
  if (ref !== 'target' || project && project !== '/project') throw new Error('Unknown target');
  return { agent: structuredClone(fixture.agent), project: { id: 'p', name: 'Project', path: '/project' } };
} }));
vi.mock('../../agent-system', () => ({ isAgentRunning: () => fixture.running }));
vi.mock('../../agent-config', () => ({
  peekDurableConfigs: async () => [fixture.agent],
  getDurableConfig: async () => fixture.agent,
  peekCachedDurableConfigs: () => ({ state: 'loaded', agents: [fixture.agent] }),
  updateDurableConfig: async (_path: string, _id: string, patch: Partial<DurableAgentConfig>, _commit: unknown, guard: any) => {
    fixture.beforeWrite();
    await guard.prepare(); guard.check(fixture.agent);
    await guard.persistence.prepare(); guard.persistence.check();
    fixture.written(patch); Object.assign(fixture.agent, patch); fixture.afterWrite();
  },
}));
vi.mock('../../agent-grants-store', () => ({ getAgentGrantChanges: () => ({ changes: [{ action: 'agent.configure', target: { kind: 'any' }, mode: fixture.mode }] }), getAgentGrantRevision: () => fixture.mode }));
import { registerAgentContextTools } from './agent-context-tools';
import { callTool, _resetForTesting } from '../tool-registry';
import { agentRegistry } from '../../agent-registry';
import { listGrantRequests, takeGrantRequest, _resetGrantRequestsForTesting } from '../../grant-requests';
import { bindingManager } from '../binding-manager';
const args = { agent: 'target', context_window: 'long_context' };
beforeEach(() => {
  fixture.mode = 'allow'; fixture.running = false; fixture.beforeWrite = () => {}; fixture.afterWrite = () => {}; fixture.written.mockClear();
  fixture.agent = { id: 'target', name: 'Target', color: 'indigo', createdAt: 'now', orchestrator: 'copilot-cli', model: 'm' };
  _resetGrantRequestsForTesting(); _resetForTesting(); bindingManager._resetForTesting(); registerAgentContextTools();
  agentRegistry.register('caller', { projectPath: '/project', runtime: 'chat', orchestrator: 'copilot-cli', nonce: 'original' });
});
afterEach(() => agentRegistry.untrack('caller'));
describe('per-agent Context grant and persistence boundary', () => {
  it('uses only the canonical writer and returns saved desired rather than activation', async () => {
    const result = await callTool('caller', 'set_agent_context_window', args);
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    expect(fixture.written).toHaveBeenCalledExactlyOnceWith({ contextWindow: 'long_context' });
    expect(JSON.parse((result.content[0] as { text: string }).text)).toMatchObject({ status: 'saved', savedDesired: 'long_context', activation: 'not_confirmed' });
  });
  it('uses the existing exact-call Ask first approval once, without a separate preview or approval path', async () => {
    fixture.mode = 'ask';
    const first = await callTool('caller', 'set_agent_context_window', args);
    expect(first.isError).toBe(true); expect(fixture.written).not.toHaveBeenCalled();
    const pending = listGrantRequests();
    expect(pending).toHaveLength(1);
    expect(pending[0].kind).toBe('call');
    expect(takeGrantRequest(pending[0].requestId, true)).not.toBeNull(); // Synthetic human answer, main-only fixture.
    const approved = await callTool('caller', 'set_agent_context_window', args);
    expect(approved.isError, JSON.stringify(approved)).not.toBe(true);
    expect(fixture.written).toHaveBeenCalledTimes(1);
    await callTool('caller', 'set_agent_context_window', args);
    expect(fixture.written).toHaveBeenCalledTimes(1);
  });
  it('keeps managed awake Settings semantics and refuses a target still being created', async () => {
    fixture.agent.managed = { version: 1, blocks: [], skills: [], mcps: [] }; fixture.running = true;
    expect((await callTool('caller', 'set_agent_context_window', args)).isError).not.toBe(true);
    fixture.written.mockClear(); fixture.agent.creation = { state: 'creating', startedAt: 'now' };
    expect((await callTool('caller', 'set_agent_context_window', args)).isError).toBe(true);
    expect(fixture.written).not.toHaveBeenCalled();
  });
  it('refuses saved Off without entering the writer', async () => {
    fixture.mode = 'off';
    expect((await callTool('caller', 'set_agent_context_window', args)).isError).toBe(true);
    expect(fixture.written).not.toHaveBeenCalled();
  });
  it.each(['caller', 'permission', 'model', 'running'])('refuses a changed %s before native commit', async change => {
    fixture.beforeWrite = () => {
      if (change === 'caller') agentRegistry.register('caller', { projectPath: '/project', runtime: 'chat', nonce: 'replacement' });
      if (change === 'permission') fixture.mode = 'off';
      if (change === 'model') fixture.agent.model = 'other';
      if (change === 'running') fixture.running = true;
    };
    expect((await callTool('caller', 'set_agent_context_window', args)).isError).toBe(true);
    expect(fixture.written).not.toHaveBeenCalled();
  });
  it('does not acknowledge an old choice when a later writer replaced it before readback', async () => {
    fixture.afterWrite = () => { fixture.agent.contextWindow = 'standard'; };
    const result = await callTool('caller', 'set_agent_context_window', args);
    expect(result.isError).toBe(true);
    expect(fixture.written).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result)).not.toContain('savedDesired');
  });
  it('takes null as a saved reset and refuses unknown fields and empty choices', async () => {
    expect((await callTool('caller', 'set_agent_context_window', { ...args, context_window: null })).isError).not.toBe(true);
    fixture.written.mockClear();
    expect((await callTool('caller', 'set_agent_context_window', { ...args, context_window: '' })).isError).toBe(true);
    expect((await callTool('caller', 'set_agent_context_window', { ...args, access: 'full_access' })).isError).toBe(true);
    expect(fixture.written).not.toHaveBeenCalled();
  });
});
