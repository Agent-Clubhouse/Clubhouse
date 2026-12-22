import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpToolResult } from '../types';

/** What each Scribe tool passes on, whom it lets in, and how it reports a failure. */
type Handler = (agentId: string, args: Record<string, unknown>) => Promise<McpToolResult>;
interface Registered { definition: { inputSchema: { properties: Record<string, unknown>; required?: string[] } }; handler: Handler; access: unknown }

const fx = vi.hoisted(() => ({
  tools: new Map<string, unknown>(),
  store: {
    setFindingRouter: vi.fn(), findScribeByHelperAgentId: vi.fn(), getFinding: vi.fn(),
    recordEpisode: vi.fn(), emitFinding: vi.fn(), updateFinding: vi.fn(),
    search: vi.fn(), readRaw: vi.fn(), readEpisodes: vi.fn(), listFindings: vi.fn(),
  },
  runtime: { startScribe: vi.fn(), updateScribe: vi.fn(), extendScribe: vi.fn(), stopScribe: vi.fn(), listScribes: vi.fn() },
  judge: { runSynthesis: vi.fn(), runShadowComparison: vi.fn() },
  calibration: vi.fn(),
  refusal: undefined as string | undefined,
  isScribe: false,
  grants: [] as unknown[],
  log: vi.fn(),
}));

vi.mock('../tool-registry', async original => ({
  ...await original<typeof import('../tool-registry')>(),
  registerGlobalTool: (name: string, definition: unknown, handler: unknown, access: unknown) => { fx.tools.set(name, { definition, handler, access }); },
}));
vi.mock('../grant-check', async original => ({ ...await original<typeof import('../grant-check')>(), checkScribeToolsCaller: () => fx.refusal, callerGrants: () => fx.grants }));
vi.mock('../mcp-call-gate', async original => ({ ...await original<typeof import('../mcp-call-gate')>(), isMcpCallerScribe: () => fx.isScribe }));
vi.mock('../../log-service', () => ({ appLog: fx.log }));
vi.mock('../../dispatcher/dispatcher-service', async original => ({
  ...await original<typeof import('../../dispatcher/dispatcher-service')>(), getDispatcherAgentId: (): undefined => undefined, isDispatcherEnabled: () => false,
}));
vi.mock('../../scribe/scribe-store', async original => ({ ...await original<typeof import('../../scribe/scribe-store')>(), getScribeStore: () => fx.store }));
vi.mock('../../scribe/scribe-synthesis', async original => ({ ...await original<typeof import('../../scribe/scribe-synthesis')>(), getScribeCalibrationSummary: fx.calibration }));
vi.mock('../../scribe/scribe-runtime', async original => ({
  ...await original<typeof import('../../scribe/scribe-runtime')>(), getScribeRuntime: () => fx.runtime,
}));
vi.mock('../../scribe/scribe-judge', async original => ({
  ...await original<typeof import('../../scribe/scribe-judge')>(), getScribeJudgeEngine: () => fx.judge,
}));

import { registerScribeTools } from './scribe-tools';
import { ScribeDisabledError, ScribeNotAllowedError } from '../../scribe/scribe-runtime';
import {
  ScribeSynthesisBudgetError, ScribeSynthesisDisabledError, ScribeSynthesisInvalidInputError, ScribeSynthesisNotAllowedError,
} from '../../scribe/scribe-judge';
import { ScribeValidationError } from '../../scribe/scribe-types';

const tool = (name: string) => fx.tools.get(name) as Registered;
const call = async (name: string, args: Record<string, unknown> = {}) => {
  const result = await tool(name).handler('caller', args);
  return { isError: result.isError === true, body: JSON.parse(result.content[0].text!) };
};

const candidates = { candidateA: { provider: 'a', model: 'one' }, candidateB: { provider: 'b', model: 'two', effort: null as string | null } };
/** Every tool, with arguments it accepts and the call it makes. */
const TOOLS: Array<{ name: string; args: Record<string, unknown>; does: () => ReturnType<typeof vi.fn>; scoped: boolean }> = [
  { name: 'scribe_record_episode', args: { scribeId: 's1' }, does: () => fx.store.recordEpisode, scoped: true },
  { name: 'scribe_emit_finding', args: { scribeId: 's1' }, does: () => fx.store.emitFinding, scoped: true },
  { name: 'scribe_update_finding', args: { findingId: 'f1' }, does: () => fx.store.updateFinding, scoped: true },
  { name: 'scribe_search', args: {}, does: () => fx.store.search, scoped: true },
  { name: 'scribe_read_raw', args: {}, does: () => fx.store.readRaw, scoped: true },
  { name: 'scribe_read_episodes', args: {}, does: () => fx.store.readEpisodes, scoped: true },
  { name: 'scribe_list_findings', args: {}, does: () => fx.store.listFindings, scoped: true },
  { name: 'start_scribe', args: { brief: 'b', targets: [{ kind: 'all_readable' }], expiresAt: 'later' }, does: () => fx.runtime.startScribe, scoped: false },
  { name: 'update_scribe', args: { scribeId: 's1' }, does: () => fx.runtime.updateScribe, scoped: false },
  { name: 'extend_scribe', args: { scribeId: 's1' }, does: () => fx.runtime.extendScribe, scoped: false },
  { name: 'stop_scribe', args: { scribeId: 's1' }, does: () => fx.runtime.stopScribe, scoped: false },
  { name: 'list_scribes', args: {}, does: () => fx.runtime.listScribes, scoped: false },
  { name: 'scribe_calibration_summary', args: {}, does: () => fx.calibration, scoped: false },
  { name: 'scribe_run_synthesis', args: {}, does: () => fx.judge.runSynthesis, scoped: false },
  { name: 'scribe_run_shadow', args: { hypothesis: 'h', ...candidates }, does: () => fx.judge.runShadowComparison, scoped: false },
];
const SCOPED = TOOLS.filter(t => t.scoped);
const READS = SCOPED.slice(3);

beforeEach(() => {
  fx.tools.clear();
  for (const group of [fx.store, fx.runtime, fx.judge]) for (const mock of Object.values(group)) mock.mockReset().mockResolvedValue({ done: true });
  fx.calibration.mockReset().mockResolvedValue({ done: true });
  fx.runtime.listScribes.mockResolvedValue([{ id: 'a', status: 'active' }, { id: 'b', status: 'stopped' }]);
  fx.log.mockReset();
  fx.refusal = undefined; fx.isScribe = false; fx.grants = [];
  registerScribeTools();
});

describe('every Scribe tool', () => {
  it('is in this table', () => {
    expect([...fx.tools.keys()].sort()).toEqual(TOOLS.map(t => t.name).sort());
  });

  it.each(TOOLS)('$name makes its call once and answers with JSON', async ({ name, args, does }) => {
    const { isError, body } = await call(name, args);
    expect(isError).toBe(false);
    expect(body).toBeTypeOf('object');
    expect(does()).toHaveBeenCalledTimes(1);
  });

  const failures: Array<[string, () => Error, string]> = [
    ['a disabled Scribe', () => new ScribeDisabledError('why'), 'scribe_disabled'],
    ['a refused caller', () => new ScribeNotAllowedError('why'), 'not_allowed'],
    ['disabled synthesis', () => new ScribeSynthesisDisabledError('synthesis_disabled', 'why'), 'synthesis_disabled'],
    ['invalid synthesis input', () => new ScribeSynthesisInvalidInputError('why'), 'invalid_input'],
    ['a spent budget', () => new ScribeSynthesisBudgetError('budget_exceeded', 'why'), 'budget_exceeded'],
    ['refused synthesis', () => new ScribeSynthesisNotAllowedError('not_allowed', 'why'), 'not_allowed'],
  ];
  describe.each(TOOLS)('$name reports', ({ name, args, does }) => {
    it.each(failures)('%s by its code, without a log line', async (_what, make, code) => {
      does().mockRejectedValue(make());
      expect(await call(name, args)).toEqual({ isError: true, body: { error: { code, message: 'why' } } });
      expect(fx.log).not.toHaveBeenCalled();
    });

    it('a validation error with its own details', async () => {
      const error = new ScribeValidationError('why', [{ field: 'summary', message: 'is empty' }]);
      does().mockRejectedValue(error);
      expect(await call(name, args)).toEqual({ isError: true, body: JSON.parse(JSON.stringify(error.toJSON())) });
      expect(fx.log).not.toHaveBeenCalled();
    });

    it('anything else as internal, and logs the tool without the message', async () => {
      does().mockRejectedValue(new TypeError('disk is gone'));
      expect(await call(name, args)).toEqual({ isError: true, body: { error: { code: 'internal', message: 'disk is gone' } } });
      expect(fx.log).toHaveBeenCalledExactlyOnceWith('core:scribe', 'warn', `${name} failed`, { meta: { agentId: 'caller', toolName: name, errorType: 'TypeError' } });
    });
  });
});

describe('the caller of a Scribe data tool', () => {
  it.each(SCOPED)('$name does nothing for a refused caller', async ({ name, args, does }) => {
    fx.refusal = 'You may not observe.';
    expect(await call(name, args)).toEqual({ isError: true, body: { error: { code: 'not_allowed', message: 'You may not observe.' } } });
    expect(does()).not.toHaveBeenCalled();
  });

  it.each(SCOPED)('$name refuses a caller before it looks at the arguments', async ({ name }) => {
    fx.refusal = 'You may not observe.';
    expect((await call(name, { scribeId: 7, findingId: 7 })).body.error.code).toBe('not_allowed');
  });

  describe('that is a Scribe with its own record', () => {
    beforeEach(() => {
      fx.isScribe = true;
      fx.store.findScribeByHelperAgentId.mockResolvedValue({ id: 'mine' });
    });

    it.each(['scribe_record_episode', 'scribe_emit_finding'])('%s writes only to that record', async name => {
      const refused = await call(name, { scribeId: 'other' });
      expect(refused.body.error).toEqual({ code: 'not_allowed', message: expect.stringContaining('"mine"') });
      const { does } = TOOLS.find(t => t.name === name)!;
      expect(does()).not.toHaveBeenCalled();
      expect((await call(name, { scribeId: 'mine' })).isError).toBe(false);
    });

    it.each([['missing', null], ['another Scribe’s', { scribeId: 'other' }]])('scribe_update_finding refuses a %s finding', async (_what, finding) => {
      fx.store.getFinding.mockResolvedValue(finding);
      expect((await call('scribe_update_finding', { findingId: 'f1' })).body.error).toEqual({ code: 'not_allowed', message: expect.stringContaining('"mine"') });
      expect(fx.store.updateFinding).not.toHaveBeenCalled();
    });

    it('scribe_update_finding updates its own finding', async () => {
      fx.store.getFinding.mockResolvedValue({ scribeId: 'mine' });
      expect((await call('scribe_update_finding', { findingId: 'f1', status: 'closed' })).isError).toBe(false);
      expect(fx.store.updateFinding).toHaveBeenCalledWith({ findingId: 'f1', status: 'closed' }, { callerAgentId: 'caller' });
    });

    it.each(READS)('$name reads only that record, whether or not it is named', async ({ name, does }) => {
      expect((await call(name, { scribeId: 'other' })).body.error).toEqual({ code: 'invalid_input', message: expect.stringContaining('"mine"') });
      expect(does()).not.toHaveBeenCalled();
      await call(name, {});
      await call(name, { scribeId: 'mine' });
      expect(does().mock.calls.map(([filter]) => filter.scribeId)).toEqual(['mine', 'mine']);
    });

    it('reads every record once it may observe anyone, but not while that is Ask first', async () => {
      fx.grants = [{ action: 'agent.observe', target: { kind: 'any' }, mode: 'ask' }];
      expect((await call('scribe_read_raw', { scribeId: 'other' })).isError).toBe(true);
      fx.grants = [{ action: 'agent.observe', target: { kind: 'any' }, mode: 'allow' }];
      expect((await call('scribe_read_raw', { scribeId: 'other' })).isError).toBe(false);
      expect(fx.store.readRaw).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ scribeId: 'other' }));
    });
  });
});

describe('what the Scribe read tools pass on', () => {
  const filters = {
    scribeId: 's', targetAgentId: 't', machineId: 'm', projectId: 'p', provider: 'pr', model: 'mo', effort: 'e',
    fromTs: 1, toTs: 2, query: 'q', limit: 3, offset: 4, maxResponseBytes: 500,
  };
  it.each([
    ['scribe_search', { tiers: ['raw', 'findings'], status: 'open', severity: 'warning', category: 'friction', confidence: 'confirmed' }],
    ['scribe_read_raw', { afterSeq: 9 }],
    ['scribe_read_episodes', { order: 'asc' }],
    ['scribe_list_findings', { status: 'closed', severity: 'info', category: 'friction', confidence: 'hypothesis' }],
  ])('%s passes every filter its schema offers, and nothing else', async (name, own) => {
    const args = { ...filters, ...own };
    expect(Object.keys(tool(name).definition.inputSchema.properties).sort()).toEqual(Object.keys(args).sort());
    await call(name, { ...args, surprise: true });
    expect(TOOLS.find(t => t.name === name)!.does()).toHaveBeenCalledWith(args);
  });

  it.each([
    ['scribe_search', { tiers: 'raw' }, 'tiers must be an array'],
    ['scribe_search', { tiers: ['raw', 'secrets'] }, 'tiers entries must be raw, episodes, or findings'],
    ['scribe_search', { status: 'lost' }, 'status must be one of'],
    ['scribe_read_episodes', { order: 'sideways' }, 'order must be one of asc, desc'],
    ['scribe_list_findings', { severity: 'dire' }, 'severity must be one of'],
    ['list_scribes', { status: 'lost' }, 'status must be one of'],
    ['start_scribe', { brief: 'b', targets: [], expiresAt: 'later' }, 'non-empty array'],
    ['start_scribe', { brief: 'b', targets: [{ kind: 'agent' }], expiresAt: 'later' }, 'agent target requires agentId'],
    ['update_scribe', { scribeId: 's', inactivityAlerts: [{ id: 'x', kind: 'no_progress', thresholdMinutes: 0 }] }, 'positive number'],
  ])('%s refuses %j', async (name, args, message) => {
    const { body } = await call(name, args);
    expect(body.error).toEqual({ code: 'invalid_input', message: expect.stringContaining(message) });
    expect(TOOLS.find(t => t.name === name)!.does()).not.toHaveBeenCalled();
  });

  it('list_scribes counts what its status filter leaves', async () => {
    expect((await call('list_scribes', {})).body.total).toBe(2);
    expect((await call('list_scribes', { status: 'active' })).body).toEqual({ items: [{ id: 'a', status: 'active' }], total: 1 });
  });
});

describe('which evidence the Scribe summary and judge tools use', () => {
  const filters = { projectId: 'p', targetAgentId: 't', machineId: 'm', fromTs: 1, toTs: 2 };
  const EVIDENCE = [
    ['scribe_calibration_summary', {}, () => fx.calibration.mock.calls[0][0]],
    ['scribe_run_synthesis', {}, () => fx.judge.runSynthesis.mock.calls[0][0].filters],
    ['scribe_run_shadow', { hypothesis: 'h', ...candidates }, () => fx.judge.runShadowComparison.mock.calls[0][0].filters],
  ] as const;

  it.each(EVIDENCE)('%s passes every filter', async (name, required, passed) => {
    await call(name, { ...required, ...filters, scribeIds: ['a', ' ', 3, 'b'], includeHelperEvals: true, taskProfile: 'review' });
    expect(passed()).toEqual({ ...filters, scribeIds: ['a', 'b'], includeHelperEvals: true, taskProfile: 'review' });
  });

  it.each(EVIDENCE)('%s leaves out what was not asked for', async (name, required, passed) => {
    await call(name, { ...required, scribeIds: [' '], includeHelperEvals: 'yes' });
    for (const key of ['scribeIds', 'includeHelperEvals', 'taskProfile']) expect(passed()).not.toHaveProperty(key);
  });

  it.each(EVIDENCE)('%s refuses an unknown task profile', async (name, required) => {
    expect((await call(name, { ...required, taskProfile: 'napping' })).body.error.code).toBe('invalid_input');
  });

  it.each([
    ['scribe_run_synthesis', {}, () => fx.judge.runSynthesis],
    ['scribe_run_shadow', { hypothesis: 'h', ...candidates }, () => fx.judge.runShadowComparison],
  ] as const)('%s says itself who asked, and passes the budget', async (name, required, run) => {
    await call(name, { ...required, initiator: 'user', initiatedBy: 'user', callerAgentId: 'someone', preferredProvider: 'x', budget: { maxDurationMs: 10_000, maxTokens: 2_000, maxTurns: 9 } });
    const [request] = run().mock.calls[0];
    expect(request).toMatchObject({ initiator: 'mcp_agent', callerAgentId: 'caller', preferredProvider: 'x' });
    expect(request).not.toHaveProperty('initiatedBy');
    expect(request.budget).toEqual({ maxDurationMs: 10_000, maxTokens: 2_000 });
    expect((await call(name, { ...required, budget: [] })).body.error.code).toBe('invalid_input');
    expect(run()).toHaveBeenCalledTimes(1);
  });

  it('scribe_run_shadow passes both candidates and refuses an incomplete one', async () => {
    await call('scribe_run_shadow', { hypothesis: 'h', ...candidates });
    expect(fx.judge.runShadowComparison).toHaveBeenCalledWith(expect.objectContaining({ hypothesis: 'h', ...candidates }));
    for (const candidateB of [undefined, [], { provider: 'b' }] as unknown[]) {
      expect((await call('scribe_run_shadow', { hypothesis: 'h', ...candidates, candidateB })).body.error.code).toBe('invalid_input');
    }
  });
});

describe('who may use the Scribe tools', () => {
  const observe = { actions: ['agent.observe'], target: 'app' };
  const create = { actions: ['agent.create'], target: 'my_helpers', askHandledByTool: true };
  it.each([
    ...SCOPED.map(({ name }) => [name, { grant: observe }] as const),
    ...['stop_scribe', 'list_scribes', 'scribe_calibration_summary'].map(name => [name, { group: 'dispatcher', grant: observe }] as const),
    ...['start_scribe', 'update_scribe', 'extend_scribe', 'scribe_run_synthesis', 'scribe_run_shadow']
      .map(name => [name, { group: 'dispatcher', grant: [observe, create] }] as const),
  ])('%s declares its grants', (name, access) => {
    expect(tool(name).access).toEqual(access);
  });
});
