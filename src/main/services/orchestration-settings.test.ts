import { removeTestTempDirSync } from '../../../test/temp-dir';
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-orch-settings-'));

vi.mock('electron', () => ({
  app: { getPath: () => userData },
}));

import { parseTree, findNodeAtLocation } from 'jsonc-parser';
import { GlobalHelperCapChangedError, getHelperAutoRules, saveHelperAutoRules, bumpPresetsRevision, ensurePresetCellGenerations, getCopilotAuto, getGlobalHelperCap, getPresetCellGeneration, getPresets, getPresetsRevision, getSettings, saveAutoHelpers, saveCopilotAuto, savePresets, saveSettings, getAutoBudgetSetting, getAutoBudgetRules, saveAutoBudgetPolicy, stageAutoBudgetRestriction } from './orchestration-settings';
import { defaultAutoBudgetPolicy } from '../../shared/helper-auto-budget';
import { AUTO_LEVELS, PRESET_PROVIDERS } from '../../shared/helper-routing';
import { resetAllSettingsStoresForTests } from './settings-store';

const file = path.join(userData, 'orchestration-settings.json');

beforeEach(() => {
  resetAllSettingsStoresForTests();
  fs.rmSync(file, { force: true });
  for (const name of fs.readdirSync(userData)) if (name.startsWith('orchestration-settings.json.unreadable')) fs.rmSync(path.join(userData, name), { force: true });
});

afterAll(() => {
  resetAllSettingsStoresForTests();
  removeTestTempDirSync(userData);
});

it('preserves cap rollback and unrelated policy when a paired-human commit retires while queued', async () => {
  fs.writeFileSync(file, JSON.stringify({ globalHelperCap: 6, autoHelpers: true, copilotAuto: false, helperPresets: { 'codex-cli': { easy: { model: 'fixture', effort: null } } } }));
  resetAllSettingsStoresForTests(); const before = getSettings();
  let allowed = true, held = false, release!: () => void;
  const precondition = { prepare: () => held ? Promise.resolve() : new Promise<void>(resolve => { held = true; release = resolve; }), check: () => { if (!allowed) throw new Error('original pairing retired'); } };
  const pending = saveSettings({ globalHelperCap: 12 }, { expectedCap: 6, precondition });
  const rejected = expect(pending).rejects.toThrow('original pairing retired');
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  expect(getGlobalHelperCap()).toBe(6);
  allowed = false; release(); await rejected;
  expect(getSettings()).toEqual(before);
  resetAllSettingsStoresForTests(); expect(getSettings()).toEqual(before);
});
it('rejects a queued stale helper cap after the earlier guarded cap commits, without replacing unrelated fields', async () => {
  await saveSettings({ globalHelperCap: 6 });
  let held = false, release!: () => void;
  const first = saveSettings({ globalHelperCap: 5 }, { expectedCap: 6, precondition: { prepare: () => held ? Promise.resolve() : new Promise<void>(resolve => { held = true; release = resolve; }), check: () => {} } });
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  const second = saveSettings({ globalHelperCap: 8 }, { expectedCap: 6, precondition: { prepare: async () => {}, check: () => {} } });
  const rejected = second.then(
    () => { throw new Error('Expected stale helper cap to reject'); },
    (err: unknown) => err,
  );
  expect(getGlobalHelperCap()).toBe(5); release(); await first;
  const err = await rejected;
  expect(err).toBeInstanceOf(GlobalHelperCapChangedError);
  expect((err as Error).message).toBe('global_helper_cap_changed');
  expect(getGlobalHelperCap()).toBe(5); resetAllSettingsStoresForTests(); expect(getGlobalHelperCap()).toBe(5);
});

describe('orchestration settings', () => {
  it('preserves legacy absence and explicitly selected budgets through old-client cap, preset and Copilot writes', async () => {
    expect(getAutoBudgetSetting()).toBeUndefined();
    expect(getAutoBudgetRules()).toBeUndefined();
    await ensurePresetCellGenerations();
    const generation = getPresetCellGeneration('claude-code', 'hard');
    await saveAutoBudgetPolicy(defaultAutoBudgetPolicy());
    expect(getPresetsRevision()).toBe(1);
    await saveSettings({ globalHelperCap: 8 });
    await saveCopilotAuto(false);
    await savePresets({});
    resetAllSettingsStoresForTests();
    expect(getAutoBudgetSetting()).toEqual(defaultAutoBudgetPolicy());
    expect(getPresetCellGeneration('claude-code', 'hard')).toBe(generation);
    expect(getCopilotAuto()).toBe(false);
    expect(getAutoBudgetRules()).toEqual({ mode: 'reset_aware', reserves: defaultAutoBudgetPolicy().reserves });
    await saveAutoBudgetPolicy({ ...defaultAutoBudgetPolicy(), enabled: false });
    expect(getAutoBudgetRules()).toBeUndefined();
    expect(getAutoBudgetSetting()).toMatchObject({ enabled: false, reserves: defaultAutoBudgetPolicy().reserves });
  });

  it('keeps present invalid/future schemas fail-closed across unrelated writes until explicitly repaired', async () => {
    fs.writeFileSync(file, JSON.stringify({ globalHelperCap: 5, helperAutoBudget: { version: 99, enabled: true } }));
    resetAllSettingsStoresForTests();
    expect(getAutoBudgetSetting()).toBe('invalid');
    expect(getAutoBudgetRules()).toEqual({ mode: 'invalid' });
    await saveSettings({ globalHelperCap: 8 });
    resetAllSettingsStoresForTests();
    expect(getAutoBudgetSetting()).toBe('invalid');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).helperAutoBudget).toEqual({ version: 99, enabled: true });
    await saveAutoBudgetPolicy({ ...defaultAutoBudgetPolicy(), enabled: false });
    expect(getAutoBudgetRules()).toBeUndefined();
  });

  it('composes restrictive queued edits but never activates urgency or loosens admission before commit', async () => {
    const pending = stageAutoBudgetRestriction({ ...defaultAutoBudgetPolicy(), reserves: { 'claude-code': 20, 'codex-cli': 0 } });
    const later = stageAutoBudgetRestriction({ ...defaultAutoBudgetPolicy(), reserves: { 'claude-code': 10, 'codex-cli': 30 } });
    try {
      expect(getAutoBudgetSetting()).toBeUndefined();
      expect(getAutoBudgetRules()).toEqual({ mode: 'reserve_only', reserves: { 'claude-code': 20, 'codex-cli': 30, 'antigravity-cli': 10 } });
      pending();
      expect(getAutoBudgetRules()).toEqual({ mode: 'reserve_only', reserves: { 'claude-code': 10, 'codex-cli': 30, 'antigravity-cli': 10 } });
    } finally { pending(); later(); }
    expect(getAutoBudgetRules()).toBeUndefined();
    await saveAutoBudgetPolicy(defaultAutoBudgetPolicy());
    const loosening = stageAutoBudgetRestriction({ ...defaultAutoBudgetPolicy(), reserves: { 'claude-code': 0, 'codex-cli': 0 } });
    try { expect(getAutoBudgetRules()).toEqual({ mode: 'reset_aware', reserves: defaultAutoBudgetPolicy().reserves }); }
    finally { loosening(); }
  });

  it('defaults the global helper cap to 20', () => {
    expect(getSettings()).toEqual({ globalHelperCap: 20 });
    expect(getGlobalHelperCap()).toBe(20);
  });

  it('saves a valid cap', async () => {
    await saveSettings({ globalHelperCap: 8 });
    expect(getGlobalHelperCap()).toBe(8);
    resetAllSettingsStoresForTests();
    expect(getGlobalHelperCap()).toBe(8);
  });

  it('rejects an invalid cap without saving', async () => {
    await expect(saveSettings({ globalHelperCap: 0 })).rejects.toThrow(/globalHelperCap/);
    await expect(saveSettings({ globalHelperCap: 1.5 })).rejects.toThrow(/globalHelperCap/);
    expect(getGlobalHelperCap()).toBe(20);
  });

  it('falls back to the default for a bad value on disk', () => {
    fs.writeFileSync(file, JSON.stringify({ globalHelperCap: 'lots' }));
    expect(getGlobalHelperCap()).toBe(20);
  });

  it('allows Copilot by default, persists its opt-out and revision, and preserves it when other settings change', async () => {
    expect(getCopilotAuto()).toBe(true);
    fs.writeFileSync(file, JSON.stringify({ globalHelperCap: 5, autoHelpers: true }));
    resetAllSettingsStoresForTests();
    expect(getCopilotAuto()).toBe(true);
    await saveCopilotAuto(false);
    expect(getPresetsRevision()).toBe(1);
    await saveSettings({ globalHelperCap: 8, copilotAuto: true });
    await savePresets({});
    resetAllSettingsStoresForTests();
    expect(getCopilotAuto()).toBe(false);
    expect(getSettings().autoHelpers).toBe(true);
    expect(getPresetsRevision()).toBe(2);
    await saveCopilotAuto(true);
    resetAllSettingsStoresForTests();
    expect(getCopilotAuto()).toBe(true);
  });
});

describe('helper presets (#2671)', () => {
  const presets = { 'codex-cli': { easy: { model: 'gpt-6.1-terra', effort: 'low' } } };

  it('starts with none, at revision zero', () => {
    expect(getPresets()).toEqual({});
    expect(getPresetsRevision()).toBe(0);
  });

  describe('Auto calibration cell generations', () => {
    it('initializes bounded cell identities durably without changing mappings or the public revision', async () => {
      expect(getPresetCellGeneration('copilot-cli', 'hard')).toBeUndefined();
      await ensurePresetCellGenerations();
      const generation = getPresetCellGeneration('copilot-cli', 'hard');
      expect(generation).toMatch(/^[a-f0-9-]{36}$/);
      expect(getPresets()).toEqual({});
      expect(getPresetsRevision()).toBe(0);
      resetAllSettingsStoresForTests();
      expect(getPresetCellGeneration('copilot-cli', 'hard')).toBe(generation);
    });

    it('invalidates only changed effective cells and bounds that follow them, including changing back', async () => {
      await ensurePresetCellGenerations();
      const easy = getPresetCellGeneration('copilot-cli', 'easy');
      const minimum = getPresetCellGeneration('copilot-cli', 'minimum');
      const medium = getPresetCellGeneration('copilot-cli', 'medium');
      const other = getPresetCellGeneration('codex-cli', 'easy');
      await savePresets({ 'copilot-cli': { easy: { model: 'gpt-6.1-sol', effort: 'low' } } });
      const changed = getPresetCellGeneration('copilot-cli', 'easy');
      expect(changed).not.toBe(easy);
      expect(getPresetCellGeneration('copilot-cli', 'minimum')).not.toBe(minimum);
      expect(getPresetCellGeneration('copilot-cli', 'medium')).toBe(medium);
      expect(getPresetCellGeneration('codex-cli', 'easy')).toBe(other);
      await savePresets({});
      expect(getPresetCellGeneration('copilot-cli', 'easy')).not.toBe(easy);
      expect(getPresetCellGeneration('copilot-cli', 'easy')).not.toBe(changed);
      resetAllSettingsStoresForTests();
      expect(getPresetCellGeneration('copilot-cli', 'medium')).toBe(medium);
      expect(getPresetCellGeneration('codex-cli', 'easy')).toBe(other);
    });

    it('partitions same-model effort changes while unrelated switches and explicit bounds preserve their cohorts', async () => {
      const before = { 'copilot-cli': {
        hard: { model: 'gpt-6.1-sol', effort: 'high' },
        maximum: { model: 'gpt-6.1-sol', effort: 'max' },
      } };
      await savePresets(before);
      const hard = getPresetCellGeneration('copilot-cli', 'hard');
      const maximum = getPresetCellGeneration('copilot-cli', 'maximum');
      await saveAutoHelpers(true);
      await saveCopilotAuto(false);
      await saveSettings({ globalHelperCap: 8 });
      expect(getPresetCellGeneration('copilot-cli', 'hard')).toBe(hard);
      await savePresets({ 'copilot-cli': { ...before['copilot-cli'], hard: { model: 'gpt-6.1-sol', effort: 'xhigh' } } });
      expect(getPresetCellGeneration('copilot-cli', 'hard')).not.toBe(hard);
      expect(getPresetCellGeneration('copilot-cli', 'maximum')).toBe(maximum);
    });

    it('replaces missing or malformed metadata without importing arbitrary fields or requalifying legacy cohorts', async () => {
      await ensurePresetCellGenerations();
      const valid = getPresetCellGeneration('copilot-cli', 'easy');
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      raw.helperPresetCellGenerations['copilot-cli'].hard = '/arbitrary/private/path';
      raw.helperPresetCellGenerations['other-provider'] = { hard: 'secret' };
      fs.writeFileSync(file, JSON.stringify(raw));
      resetAllSettingsStoresForTests();
      expect(getPresetCellGeneration('copilot-cli', 'hard')).toBeUndefined();
      await ensurePresetCellGenerations();
      expect(getPresetCellGeneration('copilot-cli', 'easy')).toBe(valid);
      expect(getPresetCellGeneration('copilot-cli', 'hard')).toMatch(/^[a-f0-9-]{36}$/);
      expect(JSON.stringify(getSettings().helperPresetCellGenerations)).not.toMatch(/arbitrary|secret|other-provider/);
    });

    it('does not publish a changed cell or generation after an atomic disk replacement fails', async () => {
      await ensurePresetCellGenerations();
      const generation = getPresetCellGeneration('copilot-cli', 'hard');
      const previous = fs.readFileSync(file, 'utf8');
      const failure = vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(new Error('synthetic disk failure'));
      const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        await expect(savePresets({ 'copilot-cli': { hard: { model: 'gpt-6.1-sol', effort: 'high' } } }))
          .rejects.toThrow('synthetic disk failure');
        expect(getPresetCellGeneration('copilot-cli', 'hard')).toBe(generation);
        expect(getPresets()).toEqual({});
        expect(getPresetsRevision()).toBe(0);
        expect(fs.readFileSync(file, 'utf8')).toBe(previous);
        expect(logged).toHaveBeenCalled();
      } finally {
        failure.mockRestore();
        logged.mockRestore();
      }
    });
  });

  it('moves the revision on each write, and keeps them on disk', async () => {
    await savePresets(presets);
    expect(getPresets()).toEqual(presets);
    expect(getPresetsRevision()).toBe(1);
    await savePresets({});
    expect(getPresetsRevision()).toBe(2);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).helperPresetsRevision).toBe(2);
  });

  it('serializes concurrent writers without dropping committed mappings, generations or switches', async () => {
    await Promise.all([savePresets(presets), saveAutoHelpers(true), saveCopilotAuto(false), saveSettings({ globalHelperCap: 8 })]);
    expect(getSettings()).toMatchObject({
      helperPresets: presets, autoHelpers: true, copilotAuto: false, globalHelperCap: 8, helperPresetsRevision: 3,
    });
    const generation = getPresetCellGeneration('codex-cli', 'easy');
    resetAllSettingsStoresForTests();
    expect(getSettings()).toMatchObject({
      helperPresets: presets, autoHelpers: true, copilotAuto: false, globalHelperCap: 8, helperPresetsRevision: 3,
    });
    expect(getPresetCellGeneration('codex-cli', 'easy')).toBe(generation);
  });

  it('saving the cap leaves them alone', async () => {
    await savePresets(presets);
    await saveSettings({ globalHelperCap: 7 });
    expect(getGlobalHelperCap()).toBe(7);
    expect(getPresets()).toEqual(presets);
    expect(getPresetsRevision()).toBe(1);
  });

  it('a save from the page with only the cap can\'t write them', async () => {
    await savePresets(presets);
    await saveSettings({ globalHelperCap: 7, helperPresets: {}, helperPresetsRevision: 99 });
    expect(getPresets()).toEqual(presets);
    expect(getPresetsRevision()).toBe(1);
  });

  it('drops malformed stored values', () => {
    fs.writeFileSync(file, JSON.stringify({ globalHelperCap: 5, helperPresets: { 'codex-cli': { easy: { model: 'a b' }, hard: { model: 'ok', effort: 'high' } } }, helperPresetsRevision: -1 }));
    resetAllSettingsStoresForTests();
    expect(getPresets()).toEqual({ 'codex-cli': { hard: { model: 'ok', effort: 'high' } } });
    expect(getPresetsRevision()).toBe(0);
  });

  it('reads a file from before minimum and maximum unchanged, and keeps them once saved (#3044)', async () => {
    const before = { 'claude-code': { easy: { model: 'sonnet', effort: 'low' } }, 'codex-cli': { hard: { model: 'gpt-6.1-terra', effort: null } } };
    fs.writeFileSync(file, JSON.stringify({ globalHelperCap: 5, helperPresets: before, helperPresetsRevision: 4 }));
    resetAllSettingsStoresForTests();
    expect(getPresets()).toEqual(before);
    expect(getPresetsRevision()).toBe(4);
    await savePresets({ ...before, 'claude-code': { ...before['claude-code'], minimum: { model: 'haiku', effort: null }, maximum: { model: 'opus', effort: 'max' } } });
    resetAllSettingsStoresForTests();
    expect(getPresets()['claude-code']).toEqual({ easy: { model: 'sonnet', effort: 'low' }, minimum: { model: 'haiku', effort: null }, maximum: { model: 'opus', effort: 'max' } });
    expect(getPresets()['codex-cli']).toEqual(before['codex-cli']);
  });
});

it('persists provider rules and returns detached snapshots', async () => {
  const rule = { id: 'r1', provider: 'codex-cli' as const, startMs: 1000, endMs: 2000, createdAtMs: 0, zone: 'UTC' };
  await saveHelperAutoRules([rule]);
  rule.endMs = 3000;
  getHelperAutoRules()[0].endMs = 4000;
  resetAllSettingsStoresForTests();
  expect(getHelperAutoRules()).toEqual([{ ...rule, endMs: 2000 }]);
  await expect(saveHelperAutoRules([rule, rule])).rejects.toThrow('duplicate');
  await saveHelperAutoRules([]);
  expect(getHelperAutoRules()).toEqual([]);
});

describe('writes keep every other stored field exactly as it was (#4642)', () => {
  const uuid = (n: number) => `0000000${n}-0000-4000-8000-000000000000`;
  const legacyGenerations = Object.fromEntries(PRESET_PROVIDERS.filter((p) => p !== 'antigravity-cli')
    .map((p, i) => [p, Object.fromEntries(AUTO_LEVELS.map((level) => [level, uuid(i)]))]));
  // Legacy, unknown and exact-number literals the reader normalizes away or never reads.
  const fixture = (generations: string) => `{
  "globalHelperCap": 4.0,
  "legacyHelperMode": "parallel",
  "futureField": {"nested": [1, 2.50, 1e3, -0], "flag": null},
  "autoHelpers": false,
  "copilotAuto": true,
  "helperPresetsRevision": 7,
  "helperPresets": {
    "claude-code": {"easy": {"model": "sonnet", "effort": "low", "legacyNote": "kept"}, "hard": "legacy-string"},
    "retired-provider": {"easy": {"model": "old"}}
  },
  "helperPresetCellGenerations": ${generations},
  "helperAutoRules": [{"id": "legacy-rule", "provider": "retired-cli", "startMs": 1.0e3}],
  "helperAutoBudget": {"version": 99, "enabled": true, "futureReserve": 1.50}
}
`;
  const coldFixture = fixture('{"other-provider": {"hard": "legacy-secret"}}');
  const warmFixture = fixture(JSON.stringify({ ...legacyGenerations, 'other-provider': { hard: 'legacy-secret' } }));

  function load(text: string): void {
    fs.writeFileSync(file, text);
    resetAllSettingsStoresForTests();
  }

  /** Put each intended field's original bytes back; the rest of the file must then match exactly. */
  function restoreFields(after: string, before: string, keys: string[]): string {
    const spans = keys.map((key) => {
      const now = findNodeAtLocation(parseTree(after)!, [key])!, was = findNodeAtLocation(parseTree(before)!, [key])!;
      return { offset: now.offset, length: now.length, text: before.slice(was.offset, was.offset + was.length) };
    }).sort((a, b) => b.offset - a.offset);
    return spans.reduce((text, span) => text.slice(0, span.offset) + span.text + text.slice(span.offset + span.length), after);
  }

  const writes: Array<{ name: string; start: string; keys: string[]; run: () => Promise<void> }> = [
    { name: 'global helper cap', start: coldFixture, keys: ['globalHelperCap'], run: () => saveSettings({ globalHelperCap: 6 }) },
    { name: 'saveAutoHelpers', start: coldFixture, keys: ['autoHelpers', 'helperPresetsRevision'], run: () => saveAutoHelpers(true) },
    { name: 'saveCopilotAuto', start: coldFixture, keys: ['copilotAuto', 'helperPresetsRevision'], run: () => saveCopilotAuto(false) },
    { name: 'saveAutoBudgetPolicy', start: coldFixture, keys: ['helperAutoBudget', 'helperPresetsRevision'], run: () => saveAutoBudgetPolicy(defaultAutoBudgetPolicy()) },
    { name: 'bumpPresetsRevision', start: coldFixture, keys: ['helperPresetsRevision'], run: () => bumpPresetsRevision() },
    { name: 'legacy generation metadata', start: coldFixture, keys: ['helperPresetCellGenerations'], run: () => ensurePresetCellGenerations() },
    { name: 'Antigravity generation metadata', start: warmFixture, keys: ['helperPresetCellGenerations'], run: () => ensurePresetCellGenerations({ antigravityEnabled: true }) },
    { name: 'savePresets', start: coldFixture, keys: ['helperPresets', 'helperPresetsRevision', 'helperPresetCellGenerations'],
      run: () => savePresets({ ...getPresets(), 'codex-cli': { easy: { model: 'gpt-6.1-terra', effort: null } } }) },
    { name: 'saveHelperAutoRules', start: coldFixture, keys: ['helperAutoRules', 'helperPresetsRevision'],
      run: () => saveHelperAutoRules([{ id: 'r1', provider: 'codex-cli', startMs: 1000, endMs: 2000, createdAtMs: 0, zone: 'UTC' }]) },
  ];

  it.each(writes)('$name changes only its own fields', async ({ start, keys, run }) => {
    load(start);
    await run();
    const after = fs.readFileSync(file, 'utf8');
    expect(after).not.toBe(start);
    expect(restoreFields(after, start, keys)).toBe(start);
  });

  it('keeps legacy and unread entries inside the fields a write does change', async () => {
    load(coldFixture);
    await ensurePresetCellGenerations({ antigravityEnabled: true });
    await savePresets({ ...getPresets(), 'codex-cli': { easy: { model: 'gpt-6.1-terra', effort: null } } });
    await saveAutoBudgetPolicy(defaultAutoBudgetPolicy());
    await saveHelperAutoRules([{ id: 'r1', provider: 'codex-cli', startMs: 1000, endMs: 2000, createdAtMs: 0, zone: 'UTC' }]);
    const after = fs.readFileSync(file, 'utf8');
    const saved = JSON.parse(after);
    expect(after).toContain('"claude-code": {"easy": {"model": "sonnet", "effort": "low", "legacyNote": "kept"}, "hard": "legacy-string"}');
    expect(after).toContain('"retired-provider": {"easy": {"model": "old"}}');
    expect(after).toContain('"other-provider": {"hard": "legacy-secret"}');
    expect(saved.helperPresets['codex-cli']).toEqual({ easy: { model: 'gpt-6.1-terra', effort: null } });
    expect(saved.helperAutoRules).toEqual([{ id: 'legacy-rule', provider: 'retired-cli', startMs: 1000 }, { id: 'r1', provider: 'codex-cli', startMs: 1000, endMs: 2000, createdAtMs: 0, zone: 'UTC' }]);
    expect(after).toContain('{"id": "legacy-rule", "provider": "retired-cli", "startMs": 1.0e3}');
    expect(saved.helperAutoBudget).toMatchObject(defaultAutoBudgetPolicy());
    expect(after).toContain('"globalHelperCap": 4.0');
    expect(after).toContain('"futureField": {"nested": [1, 2.50, 1e3, -0], "flag": null}');
    for (const provider of PRESET_PROVIDERS) for (const level of AUTO_LEVELS) expect(getPresetCellGeneration(provider, level)).toMatch(/^[a-f0-9-]{36}$/);
    resetAllSettingsStoresForTests();
    expect(getPresets()['codex-cli']).toEqual({ easy: { model: 'gpt-6.1-terra', effort: null } });
    expect(getHelperAutoRules().map((r) => r.id)).toEqual(['r1']);
  });

  it('removing a provider\'s last recognized preset keeps its unread siblings', async () => {
    load(`{"helperPresets": {"claude-code": {"easy": {"model": "custom", "effort": null}, "hard": "legacy-string"}, "codex-cli": {"easy": {"model": "custom", "effort": null}}}}`);
    expect(getPresets()).toEqual({ 'claude-code': { easy: { model: 'custom', effort: null } }, 'codex-cli': { easy: { model: 'custom', effort: null } } });
    await savePresets({});
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).helperPresets).toEqual({ 'claude-code': { hard: 'legacy-string' } });
    resetAllSettingsStoresForTests();
    expect(getPresets()).toEqual({});
  });

  it('adding or removing a rule keeps retained entries byte-for-byte', async () => {
    const retired = '{"id": "legacy", "provider": "retired-cli", "futureId": 9007199254740993, "startMs": 1.0e3, "endMs": -0}';
    const kept = '{"id": "r0", "provider": "claude-code", "startMs": 1.0e3, "endMs": 2000, "createdAtMs": -0, "zone": "UTC", "futureNote": 9007199254740993}';
    load(`{\n  "helperAutoRules": [${retired}, ${kept}],\n  "helperPresetsRevision": 1\n}\n`);
    const r0 = getHelperAutoRules()[0];
    const r1 = { id: 'r1', provider: 'codex-cli' as const, startMs: 3000, endMs: 4000, createdAtMs: 0, zone: 'UTC' };
    await saveHelperAutoRules([r0, r1]);
    let text = fs.readFileSync(file, 'utf8');
    expect(text).toContain(`${retired}, ${kept}`);
    expect(getHelperAutoRules().map((r) => r.id)).toEqual(['r0', 'r1']);
    await saveHelperAutoRules([r1]);
    text = fs.readFileSync(file, 'utf8');
    expect(text).toContain(retired);
    expect(text).not.toContain('"r0"');
    expect(JSON.parse(text).helperAutoRules.map((r: { id: string }) => r.id)).toEqual(['legacy', 'r1']);
    resetAllSettingsStoresForTests();
    expect(getHelperAutoRules()).toEqual([r1]);
  });

  it('copies a file corrupted under a warm cache aside before replacing it', async () => {
    await saveSettings({ globalHelperCap: 6 });
    expect(getGlobalHelperCap()).toBe(6);
    fs.writeFileSync(file, '{ corrupted after load');
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try { await saveSettings({ globalHelperCap: 7 }); } finally { warned.mockRestore(); }
    expect(fs.readFileSync(`${file}.unreadable`, 'utf8')).toBe('{ corrupted after load');
    resetAllSettingsStoresForTests();
    expect(getGlobalHelperCap()).toBe(7);
  });

  it('writes nothing when a save changes no stored value', async () => {
    load(coldFixture);
    const { mtimeMs } = fs.statSync(file);
    await saveSettings({ globalHelperCap: 4 });
    expect(fs.readFileSync(file, 'utf8')).toBe(coldFixture);
    expect(fs.statSync(file).mtimeMs).toBe(mtimeMs);
  });

  it('still saves over a missing or unreadable file', async () => {
    await saveSettings({ globalHelperCap: 6 });
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).globalHelperCap).toBe(6);
    load('{ not json');
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try { await saveAutoHelpers(true); } finally { warned.mockRestore(); }
    resetAllSettingsStoresForTests();
    expect(getSettings()).toMatchObject({ globalHelperCap: 20, autoHelpers: true });
  });
});
