import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HELPER_ROUTING_POLICY_VERSION, type HelperAutoView, type HelperRouting } from '../../shared/helper-routing';
import { prepareAuto } from './helper-auto-options';
import { noCandidate } from './helper-decision-record';
import { resolveAutoLevel, resolveCell, type ResolvedCell } from './helper-routing-cells';
import { readHelperAuto } from './helper-routing-settings';
import { planControllerHelperStart, planHelperStart } from './helper-start-plan';
import type { AutoOption, StartPlan } from './helper-start-request';

vi.mock('./dispatcher/dispatcher-paths', () => ({ getDispatcherHelpersPath: () => '/dispatcher-helpers' }));
vi.mock('./helper-auto-options', () => ({ prepareAuto: vi.fn() }));
vi.mock('./helper-decision-record', () => ({ noCandidate: vi.fn() }));
vi.mock('./helper-routing-settings', () => ({ readHelperAuto: vi.fn() }));
vi.mock('./orchestration-settings', () => ({}));
vi.mock('./model-check', () => ({}));
vi.mock('./helper-routing-cells', async importOriginal => ({
  ...await importOriginal<typeof import('./helper-routing-cells')>(), resolveCell: vi.fn(), resolveAutoLevel: vi.fn(),
}));

const base = { projectPath: '/target', orchestratorCli: 'claude-code' };
const enabled: HelperAutoView = { effective: true, source: 'app', scopes: { app: { value: true, editable: true } } };
const mapping: ResolvedCell = {
  cell: { model: 'mapped', effort: 'medium' }, source: 'custom_mapping',
  fallback: 'model_unverified', warning: 'CLI offline',
};

beforeEach(() => {
  vi.mocked(resolveCell).mockResolvedValue({ resolved: mapping, problems: [] });
  vi.mocked(readHelperAuto).mockResolvedValue(enabled);
});

describe('named helper routing', () => {
  it('leaves an unqualified start unrecorded even with an orchestrator CLI', async () => {
    expect(await planHelperStart(base)).toEqual({ ok: true, plan: null });
  });

  it('records an effort-only request while leaving model selection to the CLI', async () => {
    expect(await planHelperStart({ ...base, effort: 'high' })).toMatchObject({ ok: true, plan: {
      provider: 'claude-code', effort: 'high', routing: {
        mode: 'explicit', reason: 'explicit_request',
        resolved: { provider: 'claude-code', effort: 'high', model: null, difficulty: null },
        source: { provider: 'orchestrator', model: 'cli_default', effort: 'request' },
      },
    } });
    expect(resolveCell).not.toHaveBeenCalled();
  });

  it('takes both preset fields and their provenance when neither is requested', async () => {
    expect(await planControllerHelperStart({ ...base, difficulty: 'medium' })).toMatchObject({ ok: true, plan: {
      model: 'mapped', effort: 'medium', routing: {
        source: { model: 'custom_mapping', effort: 'custom_mapping' },
        requested: { model: null, effort: null }, resolved: { model: 'mapped', effort: 'medium' },
      },
    } });
    expect(readHelperAuto).not.toHaveBeenCalled();
  });

  it('preserves the CLI default sentinel only in the request and never borrows preset effort', async () => {
    const requested = { provider: 'codex-cli', model: 'default', effort: null, difficulty: 'hard' };
    expect(await planHelperStart({ ...base, cli: 'codex-cli', model: 'default', difficulty: 'hard' })).toStrictEqual({
      ok: true,
      plan: {
        provider: 'codex-cli',
        routing: {
          mode: 'preset', balanced: false, policyVersion: HELPER_ROUTING_POLICY_VERSION,
          decidedAt: expect.any(String), requested, resolved: { ...requested, model: null },
          source: { provider: 'request', model: 'request', effort: 'cli_default' },
          reason: 'explicit_request', fallback: 'none', context: { status: 'none' },
        },
      },
    });
    expect(resolveCell).not.toHaveBeenCalled();
  });

  it('uses the orchestrator preset with its provenance and warning but honors explicit effort', async () => {
    const result = await planHelperStart({ ...base, difficulty: 'easy', effort: 'high' });
    expect(resolveCell).toHaveBeenCalledExactlyOnceWith('claude-code', 'easy');
    expect(result).toMatchObject({ ok: true, plan: {
      provider: 'claude-code', model: 'mapped', effort: 'high', warning: 'CLI offline',
      routing: {
        requested: { provider: null, model: null, effort: 'high', difficulty: 'easy' },
        resolved: { provider: 'claude-code', model: 'mapped', effort: 'high', difficulty: 'easy' },
        source: { provider: 'orchestrator', model: 'custom_mapping', effort: 'request' },
        reason: 'preset_on_cli', fallback: 'model_unverified',
      },
    } });
  });

  it('distinguishes unsupported providers from unavailable mappings and explains both stale choices', async () => {
    expect(await planHelperStart({ ...base, cli: 'other', difficulty: 'medium' }))
      .toMatchObject({ ok: false, code: 'auto_not_supported' });
    vi.mocked(resolveCell).mockResolvedValue({ resolved: null, problems: ['custom stale', 'builtin stale'] });
    expect(await planHelperStart({ ...base, difficulty: 'medium' })).toMatchObject({
      ok: false, code: 'no_valid_mapping', message: expect.stringContaining('custom stale; builtin stale'),
      userReason: expect.stringContaining('medium preset for claude-code'),
    });
  });
});

describe('Auto policy', () => {
  it('gives the project refusal precedence over invalid difficulty and never probes candidates', async () => {
    vi.mocked(readHelperAuto).mockResolvedValue({ ...enabled, effective: false, source: 'project', reason: 'project_off' });
    const result = await planControllerHelperStart({ ...base, cli: 'auto' });
    expect(readHelperAuto).toHaveBeenCalledExactlyOnceWith({ dispatcherController: true, projectPath: '/target' });
    expect(result).toMatchObject({ ok: false, code: 'auto_off', userReason: expect.stringContaining('project turned it off') });
    expect(prepareAuto).not.toHaveBeenCalled();
  });

  it.each(['minimum', 'maximum', undefined])('rejects %s as a public Auto difficulty', async difficulty => {
    expect(await planHelperStart({ ...base, cli: 'auto', auto: enabled, difficulty }))
      .toMatchObject({ ok: false, code: 'no_valid_mapping' });
    expect(prepareAuto).not.toHaveBeenCalled();
  });
});

function option(provider: AutoOption['provider']): AutoOption {
  const configuredCell = { model: 'ordinary', effort: null };
  return {
    provider, key: provider + ':default', configuredCell, quota: { state: 'known', asOf: null, source: 'cli_query' },
    cell: { cell: configuredCell, fallback: 'none', source: 'builtin_mapping' },
  };
}

function preparePending() {
  const pending: NonNullable<StartPlan['pendingAuto']> = {
    options: [option('codex-cli'), option('claude-code')], difficulty: 'easy', skipped: { other: 'cli_disabled' },
    cooldownCleared: { 'codex-cli': 'later_reset' }, taskProfile: 'review',
  };
  vi.mocked(prepareAuto).mockResolvedValue({ ok: true, plan: { pendingAuto: pending, routing: {} as HelperRouting } });
  return pending;
}

describe('controller levels', () => {
  it('rejects unknown levels before lookup and requires a CLI for named levels', async () => {
    expect(await planControllerHelperStart({ cli: 'auto', autoLevel: 'unknown' as never }))
      .toMatchObject({ ok: false, code: 'no_valid_mapping', message: expect.stringContaining('unknown') });
    expect(await planControllerHelperStart({ autoLevel: 'easy' }))
      .toMatchObject({ ok: false, code: 'auto_not_supported' });
    expect(readHelperAuto).not.toHaveBeenCalled();
    expect(resolveAutoLevel).not.toHaveBeenCalled();
  });

  it('preserves project policy and already prepared candidates for an ordinary Auto level', async () => {
    const pending = preparePending();
    const result = await planControllerHelperStart({ ...base, cli: 'auto', autoLevel: 'easy', taskProfile: 'review' });
    expect(readHelperAuto).toHaveBeenCalledExactlyOnceWith({ dispatcherController: true, projectPath: '/target' });
    expect(prepareAuto).toHaveBeenCalledWith(expect.objectContaining({ ...base, auto: enabled, difficulty: 'easy' }));
    expect(resolveCell).not.toHaveBeenCalled();
    expect(result).toEqual({ ok: true, plan: { routing: {}, pendingAuto: pending } });
  });

  it('inherits mapped effort and warning from an orchestrator level and propagates mapping refusal', async () => {
    vi.mocked(resolveAutoLevel).mockResolvedValueOnce({
      ok: true, provider: 'claude-code', level: 'minimum', model: 'small', effort: 'low',
      source: 'custom_mapping', fallback: 'model_unverified', warning: 'CLI offline',
    }).mockResolvedValueOnce({ ok: false, code: 'no_valid_mapping', message: 'disabled model' });
    const request = { ...base, autoLevel: 'minimum' } as const;
    expect(await planControllerHelperStart(request)).toMatchObject({ ok: true, plan: {
      model: 'small', effort: 'low', warning: 'CLI offline',
      routing: { source: { provider: 'orchestrator', effort: 'custom_mapping' }, fallback: 'model_unverified' },
    } });
    expect(await planControllerHelperStart(request)).toEqual({
      ok: false, code: 'no_valid_mapping', message: 'disabled model', userReason: 'disabled model',
    });
  });

  it('checks controller policy without a synthetic project and remaps only usable minimum cells', async () => {
    const pending = preparePending();
    vi.mocked(resolveCell).mockResolvedValueOnce({ resolved: null, problems: ['gone'] });
    const result = await planControllerHelperStart({
      cli: 'auto', autoLevel: 'minimum', difficulty: 'hard', taskProfile: 'review', requireHeadless: true,
    });
    expect(readHelperAuto).toHaveBeenCalledExactlyOnceWith({ dispatcherController: true });
    expect(prepareAuto).toHaveBeenCalledWith(expect.objectContaining({
      cli: 'auto', difficulty: 'easy', projectPath: '/dispatcher-helpers', auto: enabled, taskProfile: 'review', requireHeadless: true,
    }));
    expect(vi.mocked(resolveCell).mock.calls).toEqual([['codex-cli', 'minimum'], ['claude-code', 'minimum']]);
    expect(result).toEqual({ ok: true, plan: { routing: {}, pendingAuto: {
      ...pending, options: [{ ...option('claude-code'), cell: mapping }],
      skipped: { other: 'cli_disabled', 'codex-cli': 'no_valid_mapping' },
    } } });
  });

  it('records the base difficulty, skip reasons and cleared cooldowns if every mapping fails', async () => {
    const pending = preparePending();
    vi.mocked(resolveCell).mockResolvedValue({ resolved: null, problems: ['gone'] });
    const refusal = { ok: false, code: 'no_candidate', message: 'gone', userReason: 'gone' } as const;
    vi.mocked(noCandidate).mockReturnValue(refusal);
    expect(await planControllerHelperStart({ ...base, cli: 'auto', autoLevel: 'minimum' })).toEqual(refusal);
    expect(noCandidate).toHaveBeenCalledWith('easy', {
      other: 'cli_disabled', 'codex-cli': 'no_valid_mapping', 'claude-code': 'no_valid_mapping',
    }, [], 'claude-code', { cooldownCleared: pending.cooldownCleared });
  });

  it('uses a named maximum mapping independently of Auto permission and keeps explicit effort', async () => {
    vi.mocked(resolveAutoLevel).mockResolvedValue({
      ok: true, provider: 'codex-cli', level: 'maximum', model: 'large', effort: 'high',
      source: 'builtin_mapping', fallback: 'none',
    });
    const result = await planControllerHelperStart({ ...base, cli: 'codex-cli', autoLevel: 'maximum', effort: 'low' });
    expect(readHelperAuto).not.toHaveBeenCalled();
    expect(resolveAutoLevel).toHaveBeenCalledWith('codex-cli', 'maximum');
    expect(result).toMatchObject({ ok: true, plan: {
      provider: 'codex-cli', model: 'large', effort: 'low',
      routing: { reason: 'preset_on_cli', source: { effort: 'request' }, resolved: { difficulty: 'hard' } },
    } });
  });
});
