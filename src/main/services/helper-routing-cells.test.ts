import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AUTO_LEVELS, BUILTIN_PRESETS, type PresetCell } from '../../shared/helper-routing';

vi.mock('./model-check', () => ({
  checkHelperModel: vi.fn(),
  checkHelperEffort: vi.fn(),
}));

vi.mock('./orchestration-settings', () => ({
  getPresets: vi.fn(),
}));

import { checkHelperEffort, checkHelperModel } from './model-check';
import * as orchestrationSettings from './orchestration-settings';
import {
  CLI_DEFAULT_MODEL,
  checkCell,
  errorType,
  leavesModelToCli,
  normalizeRoutedModel,
  resolveAutoLevel,
  resolveCell,
  sameCell,
} from './helper-routing-cells';

beforeEach(() => {
  vi.mocked(orchestrationSettings.getPresets).mockReturnValue({});
  vi.mocked(checkHelperModel).mockResolvedValue({ ok: true });
  vi.mocked(checkHelperEffort).mockResolvedValue({ ok: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('errorType', () => {
  it('returns the Error name for Error instances and subclasses', () => {
    expect(errorType(new Error('boom'))).toBe('Error');
    expect(errorType(new TypeError('bad type'))).toBe('TypeError');
    class CustomRoutingError extends Error {
      constructor() {
        super('custom');
        this.name = 'CustomRoutingError';
      }
    }
    expect(errorType(new CustomRoutingError())).toBe('CustomRoutingError');
  });

  it('returns unknown for non-Error values', () => {
    expect(errorType('boom')).toBe('unknown');
    expect(errorType(null)).toBe('unknown');
    expect(errorType(undefined)).toBe('unknown');
    expect(errorType({ name: 'FakeError' })).toBe('unknown');
    expect(errorType(42)).toBe('unknown');
  });
});

describe('leavesModelToCli', () => {
  it('rejects default for providers without allowsDefaultModelPreset', () => {
    expect(leavesModelToCli('claude-code', CLI_DEFAULT_MODEL)).toBe(true);
    expect(leavesModelToCli('codex-cli', CLI_DEFAULT_MODEL)).toBe(true);
    expect(leavesModelToCli('copilot-cli', CLI_DEFAULT_MODEL)).toBe(true);
    expect(leavesModelToCli('unknown-provider', CLI_DEFAULT_MODEL)).toBe(true);
  });

  it('allows default for antigravity-cli which sets allowsDefaultModelPreset', () => {
    expect(leavesModelToCli('antigravity-cli', CLI_DEFAULT_MODEL)).toBe(false);
    expect(leavesModelToCli('antigravity-cli', 'auto')).toBe(false);
  });

  it('rejects Copilot auto alias but allows auto on providers without that alias', () => {
    expect(leavesModelToCli('copilot-cli', 'auto')).toBe(true);
    expect(leavesModelToCli('claude-code', 'auto')).toBe(false);
    expect(leavesModelToCli('codex-cli', 'auto')).toBe(false);
    expect(leavesModelToCli('unknown-provider', 'auto')).toBe(false);
  });

  it('allows explicit model ids across providers', () => {
    expect(leavesModelToCli('claude-code', 'sonnet')).toBe(false);
    expect(leavesModelToCli('copilot-cli', 'claude-sonnet-5.5')).toBe(false);
  });
});

describe('checkCell', () => {
  it('marks cells that leave the model to the CLI as stale without querying model checks', async () => {
    const res = await checkCell('claude-code', { model: 'default', effort: 'low' });
    expect(res).toEqual({
      state: 'stale',
      staleReason: 'model_unavailable',
      message: 'A preset has to name a model, not leave it to the CLI.',
    });
    expect(checkHelperModel).not.toHaveBeenCalled();
    expect(checkHelperEffort).not.toHaveBeenCalled();

    const copilotAuto = await checkCell('copilot-cli', { model: 'auto', effort: null });
    expect(copilotAuto.state).toBe('stale');
    expect(copilotAuto.staleReason).toBe('model_unavailable');
  });

  it('checks antigravity-cli default model via checkHelperModel', async () => {
    const res = await checkCell('antigravity-cli', { model: 'default', effort: null });
    expect(res).toEqual({ state: 'valid' });
    expect(checkHelperModel).toHaveBeenCalledWith('antigravity-cli', 'default');
    expect(checkHelperEffort).not.toHaveBeenCalled();
  });

  it('returns stale model_unavailable when checkHelperModel fails and skips effort check', async () => {
    vi.mocked(checkHelperModel).mockResolvedValue({ ok: false, message: 'model gone' });
    const res = await checkCell('claude-code', { model: 'old-model', effort: 'high' });
    expect(res).toEqual({ state: 'stale', staleReason: 'model_unavailable', message: 'model gone' });
    expect(checkHelperEffort).not.toHaveBeenCalled();
  });

  it('returns valid or unverified when effort is null without calling checkHelperEffort', async () => {
    expect(await checkCell('claude-code', { model: 'sonnet', effort: null })).toEqual({ state: 'valid' });
    expect(checkHelperEffort).not.toHaveBeenCalled();

    vi.mocked(checkHelperModel).mockResolvedValue({ ok: true, warning: 'fallback list used' });
    expect(await checkCell('claude-code', { model: 'sonnet', effort: null })).toEqual({
      state: 'unverified',
      message: 'fallback list used',
    });
    expect(checkHelperEffort).not.toHaveBeenCalled();
  });

  it('returns stale effort_unavailable when checkHelperEffort fails', async () => {
    vi.mocked(checkHelperModel).mockResolvedValue({ ok: true, warning: 'model fallback warning' });
    vi.mocked(checkHelperEffort).mockResolvedValue({ ok: false, message: 'effort unsupported' });
    const res = await checkCell('claude-code', { model: 'sonnet', effort: 'max' });
    expect(res).toEqual({ state: 'stale', staleReason: 'effort_unavailable', message: 'effort unsupported' });
    expect(checkHelperEffort).toHaveBeenCalledWith('claude-code', 'sonnet', 'max');
  });

  it('returns valid when both model and effort succeed without warnings', async () => {
    const res = await checkCell('claude-code', { model: 'sonnet', effort: 'medium' });
    expect(res).toEqual({ state: 'valid' });
  });

  it('prefers model warning over effort warning, honors empty-string model warning via nullish coalescing, and surfaces effort warning alone', async () => {
    vi.mocked(checkHelperModel).mockResolvedValue({ ok: true, warning: 'model warning' });
    vi.mocked(checkHelperEffort).mockResolvedValue({ ok: true, warning: 'effort warning' });
    expect(await checkCell('claude-code', { model: 'sonnet', effort: 'medium' })).toEqual({
      state: 'unverified',
      message: 'model warning',
    });

    // Empty-string model.warning is non-nullish, so `??` retains '' instead of falling through to effort.warning.
    vi.mocked(checkHelperModel).mockResolvedValue({ ok: true, warning: '' });
    expect(await checkCell('claude-code', { model: 'sonnet', effort: 'medium' })).toStrictEqual({
      state: 'valid',
    });

    vi.mocked(checkHelperModel).mockResolvedValue({ ok: true });
    expect(await checkCell('claude-code', { model: 'sonnet', effort: 'medium' })).toEqual({
      state: 'unverified',
      message: 'effort warning',
    });
  });
});

describe('resolveCell', () => {
  it('resolves valid custom mapping directly with fallback none and omits warning key', async () => {
    const custom: PresetCell = { model: 'custom-model', effort: 'high' };
    vi.mocked(orchestrationSettings.getPresets).mockReturnValue({ 'claude-code': { medium: custom } });
    const res = await resolveCell('claude-code', 'medium');
    expect(res).toStrictEqual({
      resolved: { cell: custom, source: 'custom_mapping', fallback: 'none' },
      problems: [],
    });
    expect('warning' in res.resolved!).toBe(false);
  });

  it('resolves unverified custom mapping with model_unverified fallback and warning', async () => {
    const custom: PresetCell = { model: 'custom-model', effort: 'low' };
    vi.mocked(orchestrationSettings.getPresets).mockReturnValue({ 'claude-code': { easy: custom } });
    vi.mocked(checkHelperModel).mockResolvedValue({ ok: true, warning: 'list unavailable' });
    const res = await resolveCell('claude-code', 'easy');
    expect(res).toEqual({
      resolved: { cell: custom, source: 'custom_mapping', fallback: 'model_unverified', warning: 'list unavailable' },
      problems: [],
    });
  });

  it('falls back to builtin when custom difficulty choice is stale', async () => {
    const custom: PresetCell = { model: 'retired-model', effort: 'low' };
    vi.mocked(orchestrationSettings.getPresets).mockReturnValue({ 'claude-code': { easy: custom } });
    vi.mocked(checkHelperModel).mockImplementation(async (_p, model) =>
      model === 'retired-model' ? { ok: false, message: 'retired' } : { ok: true },
    );
    const res = await resolveCell('claude-code', 'easy');
    expect(res).toStrictEqual({
      resolved: { cell: BUILTIN_PRESETS['claude-code'].easy, source: 'builtin_mapping', fallback: 'builtin_preset' },
      problems: ['your saved choice (retired)'],
    });
    expect('warning' in res.resolved!).toBe(false);
  });

  it('keeps builtin_preset fallback and attaches warning when custom is stale and builtin is unverified', async () => {
    const custom: PresetCell = { model: 'retired-model', effort: 'low' };
    vi.mocked(orchestrationSettings.getPresets).mockReturnValue({ 'claude-code': { easy: custom } });
    vi.mocked(checkHelperModel).mockImplementation(async (_p, model) =>
      model === 'retired-model' ? { ok: false, message: 'gone' } : { ok: true, warning: 'fallback list' },
    );
    const res = await resolveCell('claude-code', 'easy');
    expect(res).toEqual({
      resolved: {
        cell: BUILTIN_PRESETS['claude-code'].easy,
        source: 'builtin_mapping',
        fallback: 'builtin_preset',
        warning: 'fallback list',
      },
      problems: ['your saved choice (gone)'],
    });
  });

  it('returns null and both problems when custom and builtin are both stale', async () => {
    vi.mocked(orchestrationSettings.getPresets).mockReturnValue({
      'claude-code': { hard: { model: 'retired-hard', effort: 'high' } },
    });
    vi.mocked(checkHelperModel).mockResolvedValue({ ok: false, message: 'not offered' });
    const res = await resolveCell('claude-code', 'hard');
    expect(res).toEqual({
      resolved: null,
      problems: ['your saved choice (not offered)', 'the default (not offered)'],
    });
  });

  it('resolves unset minimum and maximum by following easy and hard', async () => {
    const min = await resolveCell('claude-code', 'minimum');
    expect(min).toEqual({
      resolved: {
        cell: BUILTIN_PRESETS['claude-code'].easy,
        source: 'builtin_mapping',
        fallback: 'none',
        follows: 'easy',
      },
      problems: [],
    });

    const customHard: PresetCell = { model: 'opus-custom', effort: 'high' };
    vi.mocked(orchestrationSettings.getPresets).mockReturnValue({ 'claude-code': { hard: customHard } });
    const max = await resolveCell('claude-code', 'maximum');
    expect(max).toEqual({
      resolved: {
        cell: customHard,
        source: 'custom_mapping',
        fallback: 'none',
        follows: 'hard',
      },
      problems: [],
    });
  });

  it('uses a valid saved minimum or maximum cell directly without following its difficulty', async () => {
    const customMin: PresetCell = { model: 'custom-min-model', effort: 'medium' };
    const customEasy: PresetCell = { model: 'custom-easy-model', effort: 'low' };
    vi.mocked(orchestrationSettings.getPresets).mockReturnValue({
      'claude-code': { minimum: customMin, easy: customEasy },
    });
    const min = await resolveCell('claude-code', 'minimum');
    expect(min).toStrictEqual({
      resolved: { cell: customMin, source: 'custom_mapping', fallback: 'none' },
      problems: [],
    });
    expect('follows' in min.resolved!).toBe(false);

    const customMax: PresetCell = { model: 'custom-max-model', effort: null };
    vi.mocked(orchestrationSettings.getPresets).mockReturnValue({
      'claude-code': { maximum: customMax, hard: { model: 'custom-hard-model', effort: 'high' } },
    });
    const max = await resolveCell('claude-code', 'maximum');
    expect(max).toStrictEqual({
      resolved: { cell: customMax, source: 'custom_mapping', fallback: 'none' },
      problems: [],
    });
    expect('follows' in max.resolved!).toBe(false);
  });

  it('falls back to followed difficulty with builtin_preset when saved bound level is stale', async () => {
    vi.mocked(orchestrationSettings.getPresets).mockReturnValue({
      'claude-code': { minimum: { model: 'stale-min', effort: null } },
    });
    vi.mocked(checkHelperModel).mockImplementation(async (_p, model) =>
      model === 'stale-min' ? { ok: false, message: 'min retired' } : { ok: true },
    );
    const res = await resolveCell('claude-code', 'minimum');
    expect(res).toEqual({
      resolved: {
        cell: BUILTIN_PRESETS['claude-code'].easy,
        source: 'builtin_mapping',
        fallback: 'builtin_preset',
        follows: 'easy',
      },
      problems: ['your saved minimum (min retired)'],
    });
  });

  it('prefixes followed problems and returns null when bound level and followed difficulty both fail', async () => {
    vi.mocked(orchestrationSettings.getPresets).mockReturnValue({
      'claude-code': {
        maximum: { model: 'stale-max', effort: null },
        hard: { model: 'stale-hard', effort: null },
      },
    });
    vi.mocked(checkHelperModel).mockResolvedValue({ ok: false, message: 'unavailable' });
    const res = await resolveCell('claude-code', 'maximum');
    expect(res).toEqual({
      resolved: null,
      problems: [
        'your saved maximum (unavailable)',
        'hard: your saved choice (unavailable)',
        'hard: the default (unavailable)',
      ],
    });
  });

  it('resolves unverified builtin with model_unverified when no custom override exists', async () => {
    vi.mocked(checkHelperModel).mockResolvedValue({ ok: true, warning: 'offline list' });
    const res = await resolveCell('codex-cli', 'medium');
    expect(res).toEqual({
      resolved: {
        cell: BUILTIN_PRESETS['codex-cli'].medium,
        source: 'builtin_mapping',
        fallback: 'model_unverified',
        warning: 'offline list',
      },
      problems: [],
    });
  });
});

describe('resolveAutoLevel', () => {
  it('returns no_valid_mapping for an invalid Auto level before checking provider', async () => {
    const res = await resolveAutoLevel('unknown-provider', 'extreme' as never);
    expect(res).toEqual({
      ok: false,
      code: 'no_valid_mapping',
      message: `extreme isn't an Auto level. Use one of ${AUTO_LEVELS.join(', ')}.`,
    });
  });

  it('returns auto_not_supported for providers without presets', async () => {
    const res = await resolveAutoLevel('some-other-cli', 'easy');
    expect(res).toEqual({
      ok: false,
      code: 'auto_not_supported',
      message: 'some-other-cli has no Auto mapping.',
    });
  });

  it('returns no_valid_mapping joined with semicolons when resolveCell fails', async () => {
    vi.mocked(orchestrationSettings.getPresets).mockReturnValue({
      'claude-code': { easy: { model: 'bad', effort: null } },
    });
    vi.mocked(checkHelperModel).mockResolvedValue({ ok: false, message: 'missing' });
    const res = await resolveAutoLevel('claude-code', 'easy');
    expect(res).toEqual({
      ok: false,
      code: 'no_valid_mapping',
      message: 'No easy level for claude-code is offered now: your saved choice (missing); the default (missing)',
    });
  });

  it('returns full resolution payload including optional follows and warning only when present', async () => {
    const plain = await resolveAutoLevel('claude-code', 'medium');
    expect(plain).toEqual({
      ok: true,
      provider: 'claude-code',
      level: 'medium',
      model: BUILTIN_PRESETS['claude-code'].medium.model,
      effort: BUILTIN_PRESETS['claude-code'].medium.effort,
      source: 'builtin_mapping',
      fallback: 'none',
    });
    expect('follows' in plain).toBe(false);
    expect('warning' in plain).toBe(false);

    vi.mocked(checkHelperModel).mockResolvedValue({ ok: true, warning: 'fallback catalogue' });
    const withMeta = await resolveAutoLevel('claude-code', 'minimum');
    expect(withMeta).toEqual({
      ok: true,
      provider: 'claude-code',
      level: 'minimum',
      model: BUILTIN_PRESETS['claude-code'].easy.model,
      effort: BUILTIN_PRESETS['claude-code'].easy.effort,
      source: 'builtin_mapping',
      fallback: 'model_unverified',
      follows: 'easy',
      warning: 'fallback catalogue',
    });

    // Saved custom bound level returns custom_mapping directly without follows.
    vi.mocked(checkHelperModel).mockResolvedValue({ ok: true });
    vi.mocked(orchestrationSettings.getPresets).mockReturnValue({
      'claude-code': {
        minimum: { model: 'custom-min-model', effort: 'medium' },
        easy: { model: 'custom-easy-model', effort: 'low' },
      },
    });
    const customBound = await resolveAutoLevel('claude-code', 'minimum');
    expect(customBound).toStrictEqual({
      ok: true,
      provider: 'claude-code',
      level: 'minimum',
      model: 'custom-min-model',
      effort: 'medium',
      source: 'custom_mapping',
      fallback: 'none',
    });
    expect('follows' in customBound).toBe(false);
    expect('warning' in customBound).toBe(false);
  });
});

describe('normalizeRoutedModel', () => {
  it('returns explicit models and undefined for default, empty, null, or undefined', () => {
    expect(normalizeRoutedModel('sonnet')).toBe('sonnet');
    expect(normalizeRoutedModel('auto')).toBe('auto');
    expect(normalizeRoutedModel(CLI_DEFAULT_MODEL)).toBeUndefined();
    expect(normalizeRoutedModel('')).toBeUndefined();
    expect(normalizeRoutedModel(null)).toBeUndefined();
    expect(normalizeRoutedModel(undefined)).toBeUndefined();
  });
});

describe('sameCell', () => {
  it('compares model and normalized effort equality accurately', () => {
    expect(sameCell(undefined, undefined)).toBe(false);
    expect(sameCell({ model: 'sonnet', effort: 'low' }, undefined)).toBe(false);
    expect(sameCell(undefined, { model: 'sonnet', effort: 'low' })).toBe(false);
    expect(sameCell({ model: 'sonnet', effort: 'low' }, { model: 'sonnet', effort: 'low' })).toBe(true);
    expect(sameCell({ model: 'sonnet', effort: 'low' }, { model: 'opus', effort: 'low' })).toBe(false);
    expect(sameCell({ model: 'sonnet', effort: 'low' }, { model: 'sonnet', effort: 'high' })).toBe(false);
    expect(sameCell({ model: 'sonnet', effort: null }, { model: 'sonnet', effort: null })).toBe(true);
    expect(
      sameCell(
        { model: 'sonnet', effort: null },
        { model: 'sonnet', effort: undefined as unknown as null },
      ),
    ).toBe(true);
    expect(
      sameCell(
        { model: 'sonnet', effort: undefined as unknown as null },
        { model: 'sonnet', effort: null },
      ),
    ).toBe(true);
    expect(sameCell({ model: 'sonnet', effort: '' }, { model: 'sonnet', effort: null })).toBe(false);
    expect(sameCell({ model: 'sonnet', effort: null }, { model: 'sonnet', effort: '' })).toBe(false);
  });
});
