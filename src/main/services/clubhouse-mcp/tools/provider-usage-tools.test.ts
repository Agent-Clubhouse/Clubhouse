import { beforeEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ enabled: true, read: vi.fn(), insights: vi.fn() }));
vi.mock('../../usage-insights', () => ({ readUsageInsights: state.insights }));
vi.mock('../../provider-usage', () => ({ readProviderUsage: state.read }));
vi.mock('../../dispatcher/dispatcher-settings', async (original) => ({ ...await original<typeof import('../../dispatcher/dispatcher-settings')>(), isDispatcherEnabled: () => state.enabled }));
vi.mock('../mcp-call-gate', async (original) => ({ ...await original<typeof import('../mcp-call-gate')>(), mcpCallAccess: () => 'open' }));
import { registerProviderUsageTools } from './provider-usage-tools';
import { callTool, DISPATCHER_ONLY_MESSAGE, getScopedToolList, listToolGrants, _resetForTesting } from '../tool-registry';
import { setDispatcherAgent, setDispatcherChatAgent, _resetDispatcherGateForTesting } from '../dispatcher-gate';
import { setMcpCaller } from '../mcp-call-gate';
import { PROVIDER_USAGE_MAX_BYTES } from '../../../../shared/provider-usage';

beforeEach(() => {
  vi.clearAllMocks();
  state.enabled = true;
  state.insights.mockResolvedValue({ version: 1, breakdowns: {}, advisorySignals: {} });
  state.read.mockResolvedValue({ version: 1, providers: [] });
  _resetForTesting();
  _resetDispatcherGateForTesting();
  for (const id of ['dispatcher', 'chat', 'ordinary']) setMcpCaller(id, '/fixture', {});
  setDispatcherAgent('dispatcher', true);
  setDispatcherChatAgent('chat', true);
  registerProviderUsageTools();
});

it('registers for both Dispatcher roles with the existing app-read grant, bounded description/schema, and machine only for the Dispatcher controller', () => {
  for (const id of ['dispatcher', 'chat']) {
    const tool = getScopedToolList(id).find((t) => t.name === 'read_provider_usage')!;
    expect(tool.description.length).toBeLessThanOrEqual(600);
    expect(tool.description).toContain('64 KiB');
    const expectedProperties = id === 'dispatcher'
      ? {
          days: { type: 'number', enum: [1, 7], description: expect.any(String) },
          machine: { type: 'string', description: expect.any(String) },
        }
      : { days: { type: 'number', enum: [1, 7], description: expect.any(String) } };
    expect(tool.inputSchema).toEqual({ type: 'object', properties: { ...expectedProperties, insights: expect.objectContaining({ type: 'object', additionalProperties: false }) }, additionalProperties: false });
  }
  expect(listToolGrants()).toMatchObject([{ name: 'read_provider_usage', group: ['dispatcher', 'dispatcherChat'],
    grant: { actions: ['settings.app.read'], target: 'app' }, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true } }]);
});

it('refuses non-Dispatcher and disabled/stale callers before any usage access', async () => {
  expect(getScopedToolList('ordinary').some((t) => t.name === 'read_provider_usage')).toBe(false);
  for (const id of ['ordinary', 'dispatcher', 'chat']) {
    if (id !== 'ordinary') state.enabled = false;
    const result = await callTool(id, 'read_provider_usage', {});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(DISPATCHER_ONLY_MESSAGE);
  }
  expect(state.read).not.toHaveBeenCalled();
});

it('uses the normal summary reader with a bounded 1/7 day argument and no refresh or provider options', async () => {
  expect((await callTool('chat', 'read_provider_usage', {})).isError).toBeFalsy();
  expect(state.read).toHaveBeenLastCalledWith(7);
  expect((await callTool('dispatcher', 'read_provider_usage', { days: 1 })).isError).toBeFalsy();
  expect(state.read).toHaveBeenLastCalledWith(1);
  state.read.mockClear();
  for (const args of [{ days: 2 }, { days: '7' }, { refresh: true }, { provider: 'claude-code' }]) expect((await callTool('chat', 'read_provider_usage', args)).isError).toBe(true);
  expect(state.read).not.toHaveBeenCalled();
});

it('never echoes provider failures and enforces the serialized byte bound', async () => {
  state.read.mockRejectedValueOnce(new Error('SECRET token=FAKE /private/auth.json'));
  expect((await callTool('chat', 'read_provider_usage', {})).content[0].text).toBe('{"error":"provider_usage_unavailable"}');
  state.read.mockResolvedValueOnce({ raw: 'x'.repeat(PROVIDER_USAGE_MAX_BYTES) });
  const result = await callTool('dispatcher', 'read_provider_usage', {});
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toBe('{"error":"provider_usage_unavailable"}');
});

it('returns where usage history starts and whether it is partial', async () => {
  state.read.mockResolvedValueOnce({ version: 1, since: '2026-12-16', coverageStart: '2026-12-22', partialHistory: true, providers: [] });
  const result = await callTool('dispatcher', 'read_provider_usage', {});
  expect(JSON.parse(result.content[0].text!)).toMatchObject({ since: '2026-12-16', coverageStart: '2026-12-22', partialHistory: true });
});

it('uses opt-in ledger insights with a closed query and preserves the legacy response', async () => {
  const query = { timeframe: 'ytd', provider: 'codex-cli', model: 'openai/gpt-5', projectId: 'p-1', agentId: 'a-1', sessionId: 's-1' };
  const answer = await callTool('dispatcher', 'read_provider_usage', { insights: query });
  expect(answer.isError).toBeFalsy();
  expect(state.insights).toHaveBeenCalledWith(query);
  expect(state.read).not.toHaveBeenCalled();
  for (const args of [
    { days: 7, insights: {} }, { insights: { projectId: '/private/path' } }, { insights: { timeframe: 'tomorrow' } },
    { insights: { prompt: 'private' } }, { insights: [] }, { insights: undefined },
  ]) expect((await callTool('dispatcher', 'read_provider_usage', args)).isError).toBe(true);
  expect(state.insights).toHaveBeenCalledTimes(1);
});

it('applies the same output limit to ledger insights', async () => {
  state.insights.mockResolvedValue({ raw: 'x'.repeat(PROVIDER_USAGE_MAX_BYTES) });
  const result = await callTool('dispatcher', 'read_provider_usage', { insights: { timeframe: 'all' } });
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toBe('{"error":"provider_usage_unavailable"}');
});
