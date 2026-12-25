import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../mcp-call-gate', async (original) => ({ ...await original<typeof import('../mcp-call-gate')>(), mcpCallAccess: () => 'open' }));

const mocks = vi.hoisted(() => ({
  read: vi.fn(async () => ({ revision: 'r1', providers: { 'claude-code': { cells: [] } }, serverTime: 't', labels: {}, auto: {} })),
  update: vi.fn(async () => ({ revision: 'r2', providers: { 'claude-code': { cells: [{ difficulty: 'easy' }] } } })),
  /** Stands in for a person granting settings.app.write; off, the real grant check runs. */
  granted: false,
}));
vi.mock('../grant-check', async (original) => {
  const real = await original<typeof import('../grant-check')>();
  return { ...real, checkToolGrant: (...args: Parameters<typeof real.checkToolGrant>) => (mocks.granted ? { ok: true } : real.checkToolGrant(...args)) };
});

vi.mock('../../log-service', () => ({ appLog: vi.fn() }));
const decisions = vi.hoisted(() => [] as unknown[]);
vi.mock('../../grant-telemetry', async (original) => ({
  ...await original<typeof import('../../grant-telemetry')>(),
  recordGrantDecision: (d: unknown) => { decisions.push(d); },
}));
vi.mock('../../agent-config', () => ({ getDurableConfig: vi.fn(async () => ({ name: 'Dispatcher' })) }));
vi.mock('../../helper-routing', () => {
  class HelperRoutingError extends Error {
    constructor(readonly code: string, message: string, readonly settings?: { revision: string; providers: unknown }) { super(message); }
  }
  return { HelperRoutingError, readHelperRouting: mocks.read, updateHelperPresets: mocks.update };
});
vi.mock('../../dispatcher/dispatcher-settings', async (original) => ({ ...await original<typeof import('../../dispatcher/dispatcher-settings')>(), isDispatcherEnabled: () => true }));

import { agentRegistry } from '../../agent-registry';
import { HelperRoutingError } from '../../helper-routing';
import { callTool, getScopedToolList, _resetForTesting } from '../tool-registry';
import { setDispatcherAgent, _resetDispatcherGateForTesting } from '../dispatcher-gate';
import { registerHelperPresetTools } from './helper-preset-tools';
import { HELPER_AUTO_RULE_PROVIDERS } from '../../../../shared/helper-auto-rules';
import { sanitizeGeminiToolSchema } from '../gemini-tool-schema';
import { listGrantRequests, takeGrantRequest, _resetGrantRequestsForTesting } from '../../grant-requests';

const parse = (r: { content: Array<{ text?: string }> }) => JSON.parse(r.content[0].text ?? '{}');

beforeEach(() => {
  vi.clearAllMocks();
  mocks.granted = false;
  _resetForTesting();
  _resetDispatcherGateForTesting();
  for (const id of [...agentRegistry.getAllRegistrations().keys()]) agentRegistry.untrack(id);
  for (const id of ['plain', 'dispatcher']) agentRegistry.register(id, { projectPath: '/p', orchestrator: 'claude-code', runtime: 'chat' });
  setDispatcherAgent('dispatcher', true);
  _resetGrantRequestsForTesting();
  registerHelperPresetTools();
});

describe('helper presets over MCP (#2785)', () => {
  it('any agent reads them, with the revision to send back', async () => {
    const result = await callTool('plain', 'read_helper_presets', {});
    expect(result.isError).toBeFalsy();
    expect(parse(result)).toEqual({ revision: 'r1', providers: { 'claude-code': { cells: [] } } });
    expect(getScopedToolList('plain').map((t) => t.name)).toContain('read_helper_presets');
  });

  it('records the refusal and the ask in the telemetry record, never the allowed calls (#2973)', async () => {
    decisions.length = 0;
    await callTool('plain', 'set_helper_presets', { revision: 'r1', reset: {} });
    await callTool('dispatcher', 'set_helper_presets', { revision: 'r1', reset: {} });
    // Asking again while the request waits isn't another ask.
    await callTool('dispatcher', 'set_helper_presets', { revision: 'r1', reset: {} });
    await callTool('plain', 'read_helper_presets', {});
    expect(decisions).toEqual([
      expect.objectContaining({ agentId: 'plain', toolName: 'set_helper_presets', decision: 'refused', reason: 'no_grant', actions: ['settings.app.write'], targetKind: 'app' }),
      expect.objectContaining({ agentId: 'dispatcher', decision: 'asked', reason: 'ask_first', actions: ['settings.app.write'] }),
    ]);
  });

  it('an agent without the app settings permission is refused, and isn\'t offered the tool', async () => {
    const result = await callTool('plain', 'set_helper_presets', { revision: 'r1', reset: {} });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('settings.app.write');
    expect(getScopedToolList('plain').map((t) => t.name)).not.toContain('set_helper_presets');
    expect(listGrantRequests()).toEqual([]);
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('the Dispatcher\'s change waits for the user in Needs you, then goes through once (#2970)', async () => {
    expect(getScopedToolList('dispatcher').map((t) => t.name)).toContain('set_helper_presets');
    const args = { revision: 'r1', reset: {} };
    const asked = await callTool('dispatcher', 'set_helper_presets', args);
    expect(asked.isError).toBe(true);
    expect(asked.content[0].text).toContain('needs the user\'s approval');
    const [request] = listGrantRequests();
    expect(request).toMatchObject({ kind: 'call', agentId: 'dispatcher', agentName: 'Dispatcher', toolName: 'set_helper_presets', actions: ['settings.app.write'], where: 'the app' });
    expect(mocks.update).not.toHaveBeenCalled();

    // Asking again for the same call reuses the request.
    await callTool('dispatcher', 'set_helper_presets', { reset: {}, revision: 'r1' });
    expect(listGrantRequests()).toHaveLength(1);

    takeGrantRequest(request.requestId, true);
    expect(parse(await callTool('dispatcher', 'set_helper_presets', args))).toMatchObject({ ok: true });
    expect(mocks.update).toHaveBeenCalledTimes(1);
    // Once: the next call asks again.
    expect((await callTool('dispatcher', 'set_helper_presets', args)).isError).toBe(true);
    expect(mocks.update).toHaveBeenCalledTimes(1);
  });

  it('a call with bad arguments fails on them, without asking the user', async () => {
    const r = await callTool('dispatcher', 'set_helper_presets', { reset: {} });
    expect(r.content[0].text).toContain('Missing required argument: revision');
    expect(listGrantRequests()).toEqual([]);
  });

  it('shows the user every argument, and doesn\'t ask about a call too long to review', async () => {
    const cells = Array.from({ length: 3 }, (_, i) => ({ provider: 'claude-code', difficulty: 'easy', model: `m${i}`, effort: null }));
    await callTool('dispatcher', 'set_helper_presets', { revision: 'r1', cells });
    expect(JSON.parse(listGrantRequests()[0].details ?? '{}')).toEqual({ revision: 'r1', cells });

    const huge = Array.from({ length: 400 }, (_, i) => ({ provider: 'claude-code', difficulty: 'easy', model: `model-${i}`, effort: null }));
    const r = await callTool('dispatcher', 'set_helper_presets', { revision: 'r1', cells: huge });
    expect(r.content[0].text).toContain('too long for them to review');
    expect(listGrantRequests()).toHaveLength(1);
  });

  it('a declined call stays refused', async () => {
    const args = { revision: 'r1', reset: {} };
    await callTool('dispatcher', 'set_helper_presets', args);
    takeGrantRequest(listGrantRequests()[0].requestId, false);
    expect((await callTool('dispatcher', 'set_helper_presets', args)).isError).toBe(true);
    expect(mocks.update).not.toHaveBeenCalled();
  });
});

describe('set_helper_presets with the permission', () => {
  beforeEach(() => { mocks.granted = true; });
  const handler = (args: Record<string, unknown>) => callTool('dispatcher', 'set_helper_presets', args);

  it('writes through the shared service as the mcp surface', async () => {
    const cells = [{ provider: 'claude-code', difficulty: 'easy', model: 'haiku', effort: null }];
    const result = await handler({ revision: 'r1', cells });
    expect(mocks.update).toHaveBeenCalledWith({ revision: 'r1', cells }, { surface: 'mcp' });
    expect(parse(result)).toMatchObject({ ok: true, revision: 'r2' });
  });

  it('passes a Copilot cell with no effort through, and the tools describe Copilot and empty efforts (#3085)', async () => {
    const cells = [{ provider: 'copilot-cli', difficulty: 'minimum', model: 'claude-haiku-4.5', effort: null }];
    expect(parse(await handler({ revision: 'r1', cells }))).toMatchObject({ ok: true });
    expect(mocks.update).toHaveBeenCalledWith({ revision: 'r1', cells }, { surface: 'mcp' });
    const tools = getScopedToolList('dispatcher');
    const set = tools.find((t) => t.name === 'set_helper_presets')!;
    expect(set.description).toContain('claude-code, codex-cli, copilot-cli');
    expect(set.description).toContain('null when it lists none');
    expect(tools.find((t) => t.name === 'read_helper_presets')!.description).toContain('autoCandidate');
  });

  it('a stale revision changes nothing and returns the current values', async () => {
    mocks.update.mockRejectedValueOnce(new HelperRoutingError('helper_routing_stale', 'Changed since you read it.', { revision: 'r3', providers: {} } as never));
    const result = await handler({ revision: 'r1', reset: {} });
    expect(result.isError).toBe(true);
    expect(parse(result)).toMatchObject({ ok: false, code: 'helper_routing_stale', revision: 'r3' });
  });

  it('refuses a call with nothing to change, or no revision', async () => {
    expect(parse(await handler({ revision: 'r1' }))).toMatchObject({ code: 'invalid_helper_routing' });
    expect((await handler({ cells: [] })).content[0].text).toContain('Missing required argument: revision');
    expect(mocks.update).not.toHaveBeenCalled();
  });
});

describe('helper Auto rule CRUD uses the existing settings write tool', () => {
  const fields = { provider: 'codex-cli', startMs: 1000, endMs: 2000, zone: 'UTC' };
  it('offers only a read-only listing to ordinary callers and refuses stale write calls', async () => {
    expect((await callTool('plain', 'read_helper_auto_rules', {})).isError).toBeFalsy();
    const names = getScopedToolList('plain').map((tool) => tool.name);
    expect(names).toContain('read_helper_auto_rules');
    expect(names).not.toContain('set_helper_presets');
    for (const operation of ['create', 'update', 'delete']) {
      expect(names).not.toContain(`${operation}_helper_auto_rule`);
      const autoRule = operation === 'delete' ? { operation, id: 'r' } : { operation, ...(operation === 'update' && { id: 'r' }), ...fields };
      expect((await callTool('plain', 'set_helper_presets', { revision: 'r1', autoRule })).isError).toBe(true);
    }
    expect(mocks.update).not.toHaveBeenCalled();
  });
  it('asks the Dispatcher under unchanged settings.app.write and shows the concrete rule fields', async () => {
    const args = { revision: 'r1', autoRule: { operation: 'create', ...fields } };
    expect((await callTool('dispatcher', 'set_helper_presets', args)).isError).toBe(true);
    const [request] = listGrantRequests();
    expect(request.actions).toEqual(['settings.app.write']);
    expect(JSON.parse(request.details ?? '{}')).toEqual(args);
    takeGrantRequest(request.requestId, true);
    expect((await callTool('dispatcher', 'set_helper_presets', args)).isError).toBeFalsy();
    expect(mocks.update).toHaveBeenCalledWith(args, { surface: 'mcp' });
  });
  it('routes update and delete through the shared writer and rejects hidden model fields', async () => {
    mocks.granted = true;
    for (const autoRule of [{ operation: 'update', id: 'r', ...fields }, { operation: 'delete', id: 'r' }]) {
      await callTool('dispatcher', 'set_helper_presets', { revision: 'r1', autoRule });
      expect(mocks.update).toHaveBeenLastCalledWith({ revision: 'r1', autoRule }, { surface: 'mcp' });
    }
    mocks.update.mockClear();
    expect((await callTool('dispatcher', 'set_helper_presets', { revision: 'r1', autoRule: { operation: 'create', ...fields, model: 'override' } })).isError).toBe(true);
    expect(mocks.update).not.toHaveBeenCalled();
  });
  it('exposes antigravity-cli in the autoRule provider schema and supports create, update and delete', async () => {
    const setTool = getScopedToolList('dispatcher').find((tool) => tool.name === 'set_helper_presets')!;
    const providerSchema = ((setTool.inputSchema.properties as Record<string, { properties?: Record<string, { enum?: string[] }> }>).autoRule.properties?.provider);
    expect(providerSchema?.enum).toEqual([...HELPER_AUTO_RULE_PROVIDERS]);
    expect(providerSchema?.enum).toContain('antigravity-cli');

    mocks.granted = true;
    const agyFields = { provider: 'antigravity-cli', startMs: 1000, endMs: 2000, zone: 'UTC' };
    for (const autoRule of [
      { operation: 'create', ...agyFields },
      { operation: 'update', id: 'r-agy', ...agyFields },
      { operation: 'delete', id: 'r-agy' },
    ]) {
      const result = await callTool('dispatcher', 'set_helper_presets', { revision: 'r1', autoRule });
      expect(result.isError).toBeFalsy();
      expect(mocks.update).toHaveBeenLastCalledWith({ revision: 'r1', autoRule }, { surface: 'mcp' });
    }
    mocks.update.mockClear();
    for (const provider of ['auto', 'unknown-cli']) {
      const invalid = await callTool('dispatcher', 'set_helper_presets', { revision: 'r1', autoRule: { operation: 'create', ...agyFields, provider } });
      expect(invalid.isError).toBe(true);
      expect(parse(invalid)).toMatchObject({ ok: false, code: 'invalid_helper_routing' });
    }
    expect(mocks.update).not.toHaveBeenCalled();
  });
});

describe('helper Auto rule priority over MCP', () => {
  const fields = { provider: 'claude-code', startMs: 1000, endMs: 2000, zone: 'UTC' };
  const set = (autoRule: Record<string, unknown>) => callTool('dispatcher', 'set_helper_presets', { revision: 'r1', autoRule });
  beforeEach(() => { mocks.granted = true; });

  it('declares an optional whole-number priority that Gemini clients are shown unchanged', () => {
    const tools = getScopedToolList('dispatcher');
    const setTool = tools.find((tool) => tool.name === 'set_helper_presets')!;
    const autoRule = (setTool.inputSchema.properties as Record<string, { properties: Record<string, unknown>; required: string[] }>).autoRule;
    expect(autoRule.properties.priority).toEqual({ type: 'integer', minimum: -100, maximum: 100, description: expect.stringContaining('default 0') });
    expect(autoRule.required).toEqual(['operation']);
    const shown = (sanitizeGeminiToolSchema(setTool.inputSchema).properties as Record<string, { properties: Record<string, unknown> }>).autoRule;
    expect(shown.properties.priority).toEqual(autoRule.properties.priority);
    for (const description of [setTool.description, tools.find((tool) => tool.name === 'read_helper_auto_rules')!.description]) {
      expect(description).toContain('Active rules are tried in order: higher priority, then the shorter window, then the newest creation, then the greatest');
      expect(description).toContain('The first rule whose provider is eligible applies; the rest are its fallbacks, and ordinary Auto selection runs only when none is eligible.');
    }
    expect(setTool.description).toContain('whole number from -100 to 100');
  });

  it('passes a priority on create and update through to the shared writer', async () => {
    for (const priority of [-100, 0, 100]) {
      for (const autoRule of [{ operation: 'create', ...fields, priority }, { operation: 'update', id: 'r', ...fields, priority }]) {
        expect((await set(autoRule)).isError).toBeFalsy();
        expect(mocks.update).toHaveBeenLastCalledWith({ revision: 'r1', autoRule }, { surface: 'mcp' });
      }
    }
  });

  it('refuses a float, an out-of-range or non-number priority, and any priority on delete', async () => {
    for (const priority of [1.5, 101, -101, '5', null, true]) {
      for (const autoRule of [{ operation: 'create', ...fields, priority }, { operation: 'update', id: 'r', ...fields, priority }]) {
        const result = await set(autoRule);
        expect(result.isError).toBe(true);
        expect(parse(result)).toMatchObject({ ok: false, code: 'invalid_helper_routing', message: expect.stringContaining('whole number from -100 to 100') });
      }
    }
    expect((await set({ operation: 'delete', id: 'r', priority: 1 })).isError).toBe(true);
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('lists every rule with its priority, 0 for one saved without it', async () => {
    const legacy = { id: 'r1', provider: 'antigravity-cli', startMs: 1000, endMs: 9000, createdAtMs: 5, zone: 'UTC' };
    const override = { id: 'r2', provider: 'claude-code', startMs: 1000, endMs: 2000, createdAtMs: 0, zone: 'UTC', priority: 10 };
    const settings = { revision: 'r1', providers: {}, serverTime: new Date(1000).toISOString(), autoRules: { rules: [legacy, override], editable: true } };
    mocks.read.mockResolvedValueOnce(settings as never);
    expect(parse(await callTool('plain', 'read_helper_auto_rules', {})).rules).toEqual([{ ...legacy, priority: 0, status: 'Active' }, { ...override, status: 'Active' }]);
    mocks.update.mockResolvedValueOnce({ ...settings, revision: 'r2' } as never);
    expect(parse(await set({ operation: 'update', id: 'r2', ...fields, priority: 10 }))).toMatchObject({ ok: true, revision: 'r2', rules: [{ ...legacy, priority: 0 }, override] });
    mocks.update.mockRejectedValueOnce(new HelperRoutingError('helper_routing_stale', 'Changed.', { ...settings, revision: 'r3' } as never));
    expect(parse(await set({ operation: 'delete', id: 'r2' }))).toMatchObject({ ok: false, revision: 'r3', rules: [{ ...legacy, priority: 0 }, override] });
  });
});

it('rule reads report UTC status and stale edits return fresh rules', async () => {
  const rule = { id: 'r1', provider: 'codex-cli', startMs: 1000, endMs: 2000, createdAtMs: 0, zone: 'UTC' };
  mocks.read.mockResolvedValueOnce({ revision: 'r1', serverTime: new Date(1000).toISOString(), autoRules: { rules: [rule], editable: true } } as never);
  expect(parse(await callTool('plain', 'read_helper_auto_rules', {}))).toMatchObject({ revision: 'r1', rules: [{ ...rule, status: 'Active' }] });
  mocks.granted = true;
  mocks.update.mockRejectedValueOnce(new HelperRoutingError('helper_routing_stale', 'Changed.', { revision: 'r3', autoRules: { rules: [rule] } } as never));
  expect(parse(await callTool('dispatcher', 'set_helper_presets', { revision: 'r1', autoRule: { operation: 'delete', id: 'r1' } }))).toMatchObject({ ok: false, code: 'helper_routing_stale', revision: 'r3', rules: [rule] });
});
