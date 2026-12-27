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
import {
  GlobalHelperCapChangedError,
  getHelperAutoRules,
  saveHelperAutoRules,
  transformHelperAutoRules,
  bumpPresetsRevision,
  getAutoHelpers,
  getControllerHelperCap,
  getCopilotAuto,
  getGlobalHelperCap,
  getPresets,
  getPresetsRevision,
  getSettings,
  saveAutoHelpers,
  saveCopilotAuto,
  savePresets,
  saveSettings,
  getAutoBudgetSetting,
  getAutoBudgetRules,
  saveAutoBudgetPolicy,
  stageAutoBudgetRestriction,
  readGlobalHelperCapForDisplay,
  readAutoHelpersForDisplay,
  readGlobalHelperCapForSettings,
} from './orchestration-settings';
import type { DisplayReceipt } from './display-settings';
import { defaultAutoBudgetPolicy } from '../../shared/helper-auto-budget';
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
    await saveAutoBudgetPolicy(defaultAutoBudgetPolicy());
    expect(getPresetsRevision()).toBe(1);
    await saveSettings({ globalHelperCap: 8 });
    await saveCopilotAuto(false);
    await savePresets({});
    resetAllSettingsStoresForTests();
    expect(getAutoBudgetSetting()).toEqual(defaultAutoBudgetPolicy());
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

  it('saves valid caps at the boundaries (1 and 100) and rejects out-of-range caps without saving', async () => {
    await saveSettings({ globalHelperCap: 1 });
    expect(getGlobalHelperCap()).toBe(1);
    await saveSettings({ globalHelperCap: 100 });
    expect(getGlobalHelperCap()).toBe(100);
    resetAllSettingsStoresForTests();
    expect(getGlobalHelperCap()).toBe(100);

    await expect(saveSettings({ globalHelperCap: 0 })).rejects.toThrow(/globalHelperCap/);
    await expect(saveSettings({ globalHelperCap: 1.5 })).rejects.toThrow(/globalHelperCap/);
    await expect(saveSettings({ globalHelperCap: 101 })).rejects.toThrow(/globalHelperCap/);
    expect(getGlobalHelperCap()).toBe(100);
  });

  it('validates, persists, preserves, and restricts controllerHelperCap independently of globalHelperCap', async () => {
    expect(getControllerHelperCap()).toBe(5);
    expect(getSettings()).not.toHaveProperty('controllerHelperCap');

    fs.writeFileSync(file, JSON.stringify({ globalHelperCap: 8, controllerHelperCap: 'lots' }));
    resetAllSettingsStoresForTests();
    expect(getSettings()).not.toHaveProperty('controllerHelperCap');
    expect(getControllerHelperCap()).toBe(5);

    await expect(saveSettings({ globalHelperCap: 8, controllerHelperCap: 0 })).rejects.toThrow(/controllerHelperCap/);
    await expect(saveSettings({ globalHelperCap: 8, controllerHelperCap: 1.5 })).rejects.toThrow(/controllerHelperCap/);
    await expect(saveSettings({ globalHelperCap: 8, controllerHelperCap: 101 })).rejects.toThrow(/controllerHelperCap/);
    expect(getControllerHelperCap()).toBe(5);

    await saveSettings({ globalHelperCap: 8, controllerHelperCap: 12 });
    expect(getControllerHelperCap()).toBe(12);
    // Omitting controllerHelperCap on a subsequent globalHelperCap save preserves the saved value.
    await saveSettings({ globalHelperCap: 9 });
    resetAllSettingsStoresForTests();
    expect(getGlobalHelperCap()).toBe(9);
    expect(getControllerHelperCap()).toBe(12);

    // A pending write restricting controllerHelperCap applies immediately; raising does not loosen before commit.
    let releaseLower!: () => void;
    let heldLower = false;
    const lowerWrite = saveSettings(
      { globalHelperCap: 9, controllerHelperCap: 4 },
      { precondition: { prepare: () => (heldLower ? Promise.resolve() : new Promise<void>((r) => { heldLower = true; releaseLower = r; })), check: () => {} } },
    );
    await vi.waitFor(() => expect(releaseLower).toBeTypeOf('function'));
    expect(getControllerHelperCap()).toBe(4);
    releaseLower();
    await lowerWrite;
    expect(getControllerHelperCap()).toBe(4);

    let releaseRaise!: () => void;
    let heldRaise = false;
    const raiseWrite = saveSettings(
      { globalHelperCap: 9, controllerHelperCap: 10 },
      { precondition: { prepare: () => (heldRaise ? Promise.resolve() : new Promise<void>((r) => { heldRaise = true; releaseRaise = r; })), check: () => {} } },
    );
    await vi.waitFor(() => expect(releaseRaise).toBeTypeOf('function'));
    expect(getControllerHelperCap()).toBe(4);
    releaseRaise();
    await raiseWrite;
    expect(getControllerHelperCap()).toBe(10);
  });

  it('runs precondition.check inside writeChanges before checking expectedCap so a pairing retired after read is reported directly', async () => {
    await saveSettings({ globalHelperCap: 6 });
    let checks = 0;
    await expect(saveSettings(
      { globalHelperCap: 9 },
      { expectedCap: 99, precondition: { prepare: async () => {}, check: () => { if (++checks >= 2) throw new Error('pairing retired'); } } },
    )).rejects.toThrow('pairing retired');
    expect(getGlobalHelperCap()).toBe(6);
  });

  it('rolls back an initial failed save (ENOENT path) so failed writes never leak into memory', async () => {
    const failure = vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(new Error('initial disk failure'));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await expect(saveSettings({ globalHelperCap: 11 })).rejects.toThrow('initial disk failure');
      expect(getGlobalHelperCap()).toBe(20);
    } finally {
      failure.mockRestore();
      logged.mockRestore();
    }
  });

  it('restricts pending autoHelpers/copilotAuto disabling immediately while blocking pre-commit loosening across overlapping writes', async () => {
    expect(getAutoHelpers()).toBe(false);
    await saveAutoHelpers(true);
    expect(getAutoHelpers()).toBe(true);
    await saveSettings({ globalHelperCap: 8 });

    // Hold the first write (raising cap) and queue disabling autoHelpers and copilotAuto behind it.
    let releaseFirst!: () => void;
    let held = false;
    const first = saveSettings(
      { globalHelperCap: 15 },
      { precondition: { prepare: () => (held ? Promise.resolve() : new Promise<void>((r) => { held = true; releaseFirst = r; })), check: () => {} } },
    );
    await vi.waitFor(() => expect(releaseFirst).toBeTypeOf('function'));
    // A pending globalHelperCap write alone must not disturb autoHelpers, copilotAuto, or controllerHelperCap.
    expect(getAutoHelpers()).toBe(true);
    expect(getCopilotAuto()).toBe(true);
    expect(getControllerHelperCap()).toBe(5);

    // Re-enabling autoHelpers/copilotAuto while already true must not stage a false restriction.
    const keepAutoOn = saveAutoHelpers(true);
    const keepCopilotOn = saveCopilotAuto(true);
    expect(getAutoHelpers()).toBe(true);
    expect(getCopilotAuto()).toBe(true);

    const disableAuto = saveAutoHelpers(false);
    expect(getAutoHelpers()).toBe(false);
    expect(getCopilotAuto()).toBe(true);
    expect(getGlobalHelperCap()).toBe(8);

    const disableCopilot = saveCopilotAuto(false);
    expect(getCopilotAuto()).toBe(false);
    expect(getGlobalHelperCap()).toBe(8);

    releaseFirst();
    await Promise.all([first, keepAutoOn, keepCopilotOn, disableAuto, disableCopilot]);
    expect(getAutoHelpers()).toBe(false);
    expect(getCopilotAuto()).toBe(false);
    expect(getGlobalHelperCap()).toBe(15);

    // Turning autoHelpers/copilotAuto back ON must not loosen before commit.
    let releaseSecond!: () => void;
    let held2 = false;
    const hold = saveSettings(
      { globalHelperCap: 15 },
      { precondition: { prepare: () => (held2 ? Promise.resolve() : new Promise<void>((r) => { held2 = true; releaseSecond = r; })), check: () => {} } },
    );
    await vi.waitFor(() => expect(releaseSecond).toBeTypeOf('function'));
    const enableAuto = saveAutoHelpers(true);
    const enableCopilot = saveCopilotAuto(true);
    expect(getAutoHelpers()).toBe(false);
    expect(getCopilotAuto()).toBe(false);

    releaseSecond();
    await Promise.all([hold, enableAuto, enableCopilot]);
    expect(getAutoHelpers()).toBe(true);
    expect(getCopilotAuto()).toBe(true);
  });

  it('does not overwrite publishedSettings with optimistic store cache during overlapping ENOENT writes', async () => {
    // Missing file -> store.update -> store.save optimistically sets cachedSettings before rename resolves.
    const realRename = fs.promises.rename.bind(fs.promises);
    let releaseRename!: () => void;
    let firstRenameHit = false;
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dest) => {
      if (!firstRenameHit) {
        firstRenameHit = true;
        await new Promise<void>((r) => { releaseRename = r; });
      }
      return realRename(src, dest);
    });
    try {
      const first = saveSettings({ globalHelperCap: 30 });
      await vi.waitFor(() => expect(releaseRename).toBeTypeOf('function'));
      // Overlap a second write raising cap even higher while first is mid-rename.
      const second = saveSettings({ globalHelperCap: 40 });
      // Published cap must stay at default 20 until first commits, never jumping to optimistic 30.
      expect(getGlobalHelperCap()).toBe(20);
      releaseRename();
      await Promise.all([first, second]);
      expect(getGlobalHelperCap()).toBe(40);
    } finally {
      spy.mockRestore();
    }
  });

  it('refreshes publishedSettings when a new write starts after disk state was reloaded', async () => {
    await saveSettings({ globalHelperCap: 14 });
    fs.writeFileSync(file, JSON.stringify({ globalHelperCap: 6 }));
    resetAllSettingsStoresForTests();

    let release!: () => void;
    let held = false;
    const pending = saveSettings(
      { globalHelperCap: 12 },
      { precondition: { prepare: () => (held ? Promise.resolve() : new Promise<void>((r) => { held = true; release = r; })), check: () => {} } },
    );
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    expect(getGlobalHelperCap()).toBe(6);
    release();
    await pending;
    expect(getGlobalHelperCap()).toBe(12);
  });

  it('ignores disabled staged budget restrictions, enforces legacy 5% floor across all providers, and rejects invalid policies', async () => {
    const disabled = stageAutoBudgetRestriction({ ...defaultAutoBudgetPolicy(), enabled: false, reserves: { 'claude-code': 50, 'codex-cli': 50, 'antigravity-cli': 50 } });
    try {
      expect(getAutoBudgetRules()).toBeUndefined();
    } finally {
      disabled();
    }

    const zeroReserves = stageAutoBudgetRestriction({
      version: 1,
      enabled: true,
      reserves: { 'claude-code': 0, 'codex-cli': 0, 'antigravity-cli': 0 },
    });
    try {
      expect(getAutoBudgetRules()).toEqual({
        mode: 'reserve_only',
        reserves: { 'claude-code': 5, 'codex-cli': 5, 'antigravity-cli': 5 },
      });
    } finally {
      zeroReserves();
    }

    expect(() => stageAutoBudgetRestriction({ version: 2, enabled: true, reserves: {} } as never)).toThrow('Invalid Auto budget policy');
    await expect(saveAutoBudgetPolicy({ version: 2, enabled: true, reserves: {} } as never)).rejects.toThrow('Invalid Auto budget policy');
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

  it('does not publish a changed cell after an atomic disk replacement fails', async () => {
    await saveSettings({ globalHelperCap: 8 });
    const previous = fs.readFileSync(file, 'utf8');
    const failure = vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(new Error('synthetic disk failure'));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await expect(savePresets({ 'copilot-cli': { hard: { model: 'gpt-6.1-sol', effort: 'high' } } }))
        .rejects.toThrow('synthetic disk failure');
      expect(getPresets()).toEqual({});
      expect(getPresetsRevision()).toBe(0);
      expect(fs.readFileSync(file, 'utf8')).toBe(previous);
      expect(logged).toHaveBeenCalled();
    } finally {
      failure.mockRestore();
      logged.mockRestore();
    }
  });

  it('moves the revision on each write, and keeps them on disk', async () => {
    await savePresets(presets);
    expect(getPresets()).toEqual(presets);
    expect(getPresetsRevision()).toBe(1);
    await savePresets({});
    expect(getPresetsRevision()).toBe(2);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).helperPresetsRevision).toBe(2);
  });

  it('serializes concurrent writers without dropping committed mappings or switches', async () => {
    await Promise.all([savePresets(presets), saveAutoHelpers(true), saveCopilotAuto(false), saveSettings({ globalHelperCap: 8 })]);
    expect(getSettings()).toMatchObject({
      helperPresets: presets, autoHelpers: true, copilotAuto: false, globalHelperCap: 8, helperPresetsRevision: 3,
    });
    resetAllSettingsStoresForTests();
    expect(getSettings()).toMatchObject({
      helperPresets: presets, autoHelpers: true, copilotAuto: false, globalHelperCap: 8, helperPresetsRevision: 3,
    });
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

it('persists a rule priority, leaves an unset one out of the file, and refuses an invalid one', async () => {
  const plain = { id: 'r1', provider: 'codex-cli' as const, startMs: 1000, endMs: 2000, createdAtMs: 0, zone: 'UTC' };
  const high = { ...plain, id: 'r2', priority: 100 }, low = { ...plain, id: 'r3', priority: -100 }, zero = { ...plain, id: 'r4', priority: 0 };
  await saveHelperAutoRules([plain, high, low, zero]);
  const stored = JSON.parse(fs.readFileSync(file, 'utf8')).helperAutoRules;
  expect(stored).toEqual([plain, high, low, zero]);
  expect(Object.keys(stored[0])).not.toContain('priority');
  expect(Object.keys(stored[1])).toEqual(['id', 'provider', 'startMs', 'endMs', 'createdAtMs', 'zone', 'priority']);
  resetAllSettingsStoresForTests();
  expect(getHelperAutoRules()).toEqual([plain, high, low, zero]);
  expect(getHelperAutoRules()[0]).not.toHaveProperty('priority');
  for (const priority of [1.5, 101, -101, NaN, null, '5']) {
    await expect(saveHelperAutoRules([{ ...plain, priority } as never])).rejects.toThrow('Invalid');
  }
  expect(getHelperAutoRules()).toEqual([plain, high, low, zero]);
});

describe('writes keep every other stored field exactly as it was (#4642)', () => {
  // Legacy, unknown and exact-number literals the reader normalizes away or never reads.
  const fixture = `{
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
  "helperPresetCellGenerations": {"claude-code": {"hard": "00000001-0000-4000-8000-000000000000"}, "other-provider": {"hard": "legacy-secret"}},
  "helperAutoRules": [{"id": "legacy-rule", "provider": "retired-cli", "startMs": 1.0e3}],
  "helperAutoBudget": {"version": 99, "enabled": true, "futureReserve": 1.50}
}
`;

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

  it('applies an Action transformation against the latest rule revision and rejects a stale rule list', async () => {
    load(fixture);
    const rule = { id: 'r1', provider: 'codex-cli', startMs: 1000, endMs: 2000, createdAtMs: 0, zone: 'UTC' } as const;
    await saveHelperAutoRules([rule]);
    const move = transformHelperAutoRules((current) => current.map((entry) => ({ ...entry, endMs: 1500 })));
    const stale = saveHelperAutoRules([{ ...rule, priority: 10 }]);
    const refused = expect(stale).rejects.toThrow('Helper Auto rules changed');
    await move;
    await refused;
    expect(getHelperAutoRules()).toEqual([{ ...rule, endMs: 1500 }]);
  });

  const writes: Array<{ name: string; keys: string[]; run: () => Promise<void> }> = [
    { name: 'global helper cap', keys: ['globalHelperCap'], run: () => saveSettings({ globalHelperCap: 6 }) },
    { name: 'saveAutoHelpers', keys: ['autoHelpers', 'helperPresetsRevision'], run: () => saveAutoHelpers(true) },
    { name: 'saveCopilotAuto', keys: ['copilotAuto', 'helperPresetsRevision'], run: () => saveCopilotAuto(false) },
    { name: 'saveAutoBudgetPolicy', keys: ['helperAutoBudget', 'helperPresetsRevision'], run: () => saveAutoBudgetPolicy(defaultAutoBudgetPolicy()) },
    { name: 'bumpPresetsRevision', keys: ['helperPresetsRevision'], run: () => bumpPresetsRevision() },
    { name: 'savePresets', keys: ['helperPresets', 'helperPresetsRevision'],
      run: () => savePresets({ ...getPresets(), 'codex-cli': { easy: { model: 'gpt-6.1-terra', effort: null } } }) },
    { name: 'saveHelperAutoRules', keys: ['helperAutoRules', 'helperPresetsRevision'],
      run: () => saveHelperAutoRules([{ id: 'r1', provider: 'codex-cli', startMs: 1000, endMs: 2000, createdAtMs: 0, zone: 'UTC' }]) },
  ];

  it.each(writes)('$name changes only its own fields', async ({ keys, run }) => {
    load(fixture);
    await run();
    const after = fs.readFileSync(file, 'utf8');
    expect(after).not.toBe(fixture);
    expect(restoreFields(after, fixture, keys)).toBe(fixture);
  });

  it('keeps legacy and unread entries inside the fields a write does change', async () => {
    load(fixture);
    await savePresets({ ...getPresets(), 'codex-cli': { easy: { model: 'gpt-6.1-terra', effort: null } } });
    await saveAutoBudgetPolicy(defaultAutoBudgetPolicy());
    await saveHelperAutoRules([{ id: 'r1', provider: 'codex-cli', startMs: 1000, endMs: 2000, createdAtMs: 0, zone: 'UTC' }]);
    const after = fs.readFileSync(file, 'utf8');
    const saved = JSON.parse(after);
    expect(after).toContain('"claude-code": {"easy": {"model": "sonnet", "effort": "low", "legacyNote": "kept"}, "hard": "legacy-string"}');
    expect(after).toContain('"retired-provider": {"easy": {"model": "old"}}');
    expect(after).toContain('"helperPresetCellGenerations": {"claude-code": {"hard": "00000001-0000-4000-8000-000000000000"}, "other-provider": {"hard": "legacy-secret"}}');
    expect(saved.helperPresets['codex-cli']).toEqual({ easy: { model: 'gpt-6.1-terra', effort: null } });
    expect(saved.helperAutoRules).toEqual([{ id: 'legacy-rule', provider: 'retired-cli', startMs: 1000 }, { id: 'r1', provider: 'codex-cli', startMs: 1000, endMs: 2000, createdAtMs: 0, zone: 'UTC' }]);
    expect(after).toContain('{"id": "legacy-rule", "provider": "retired-cli", "startMs": 1.0e3}');
    expect(saved.helperAutoBudget).toMatchObject(defaultAutoBudgetPolicy());
    expect(after).toContain('"globalHelperCap": 4.0');
    expect(after).toContain('"futureField": {"nested": [1, 2.50, 1e3, -0], "flag": null}');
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

  it('adding, changing or removing a priority leaves every other saved rule byte-for-byte', async () => {
    // Saved before priorities existed, with an explicit default, with one set, and one the reader refuses.
    const legacy = '{"id": "r0", "provider": "claude-code", "startMs": 1.0e3, "endMs": 2000, "createdAtMs": -0, "zone": "UTC", "futureNote": 9007199254740993}';
    const explicitZero = '{"id": "r1", "priority": 0, "provider": "codex-cli", "startMs": 1000, "endMs": 2.0e3, "createdAtMs": 1, "zone": "UTC"}';
    const ranked = '{"id": "r2", "provider": "codex-cli", "startMs": 1000, "endMs": 2000, "createdAtMs": 2, "zone": "UTC", "priority": 5.0}';
    const refused = '{"id": "r3", "provider": "codex-cli", "startMs": 1000, "endMs": 2000, "createdAtMs": 3, "zone": "UTC", "priority": 1.5}';
    const untouched = `${legacy}, ${explicitZero}, ${ranked}, ${refused}`;
    load(`{\n  "helperAutoRules": [${untouched}, {"id":"r4","provider":"codex-cli","startMs":1000,"endMs":2000,"createdAtMs":4,"zone":"UTC"}],\n  "helperPresetsRevision": 1\n}\n`);
    const [r0, r1, r2, r4] = getHelperAutoRules();
    expect([r0, r1, r2, r4].map((r) => [r.id, r.priority])).toEqual([['r0', undefined], ['r1', 0], ['r2', 5], ['r4', undefined]]);
    const read = () => fs.readFileSync(file, 'utf8');
    const savedR4 = () => JSON.parse(read()).helperAutoRules.find((r: { id: string }) => r.id === 'r4');

    // Give r4 a priority, change it, then clear it: the four rules before it never move.
    for (const priority of [9, -9]) {
      await saveHelperAutoRules([r0, r1, r2, { ...r4, priority }]);
      expect(read()).toContain(`[${untouched}`);
      expect(savedR4()).toEqual({ ...r4, priority });
    }
    await saveHelperAutoRules([r0, r1, r2, r4]);
    expect(read()).toContain(`[${untouched}`);
    expect(savedR4()).toEqual(r4);
    expect(savedR4()).not.toHaveProperty('priority');

    // A new rule and a removed one leave the rest alone too, the refused entry included.
    await saveHelperAutoRules([r0, r1, r2, { id: 'r5', provider: 'antigravity-cli', startMs: 1, endMs: 2, createdAtMs: 5, zone: 'UTC', priority: 1 }]);
    expect(read()).toContain(`[${untouched}`);
    expect(read()).not.toContain('"r4"');
    await saveHelperAutoRules([r0, r2]);
    for (const text of [legacy, ranked, refused]) expect(read()).toContain(text);
    expect(JSON.parse(read()).helperAutoRules.map((r: { id: string }) => r.id)).toEqual(['r0', 'r2', 'r3']);
    resetAllSettingsStoresForTests();
    expect(getHelperAutoRules()).toEqual([r0, r2]);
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
    load(fixture);
    const { mtimeMs } = fs.statSync(file);
    await saveSettings({ globalHelperCap: 4 });
    expect(fs.readFileSync(file, 'utf8')).toBe(fixture);
    expect(fs.statSync(file).mtimeMs).toBe(mtimeMs);
  });

  it('still saves over a missing or unreadable file and rethrows post-read ENOENT', async () => {
    await saveSettings({ globalHelperCap: 6 });
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).globalHelperCap).toBe(6);

    load('{ not json');
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try { await saveAutoHelpers(true); } finally { warned.mockRestore(); }
    resetAllSettingsStoresForTests();
    expect(getSettings()).toMatchObject({ globalHelperCap: 20, autoHelpers: true });

    // An ENOENT thrown ONLY after the settings file was read must propagate rather than falling back to store.update.
    const enoent = Object.assign(new Error('missing dependency'), { code: 'ENOENT' });
    let checks = 0;
    await expect(saveSettings(
      { globalHelperCap: 11 },
      { precondition: { prepare: async () => {}, check: () => { if (++checks === 2) throw enoent; } } },
    )).rejects.toBe(enoent);
    expect(getGlobalHelperCap()).toBe(20);
  });

  it('backs up and replaces valid non-object JSON (such as an array) as unreadable', async () => {
    fs.writeFileSync(file, '[1, 2, 3]');
    resetAllSettingsStoresForTests();
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try { await saveSettings({ globalHelperCap: 9 }); } finally { warned.mockRestore(); }
    expect(fs.readFileSync(`${file}.unreadable`, 'utf8')).toBe('[1, 2, 3]');
    resetAllSettingsStoresForTests();
    expect(getGlobalHelperCap()).toBe(9);
  });

  it('preserves multiline rule separators between adjacent kept rules, joins across removals, and handles empty or non-array rules', async () => {
    const r0 = { id: 'r0', provider: 'claude-code' as const, startMs: 1000, endMs: 2000, createdAtMs: 0, zone: 'UTC' };
    const r1 = { id: 'r1', provider: 'codex-cli' as const, startMs: 3000, endMs: 4000, createdAtMs: 1, zone: 'UTC' };
    const r2 = { id: 'r2', provider: 'antigravity-cli' as const, startMs: 5000, endMs: 6000, createdAtMs: 2, zone: 'UTC' };
    const r3 = { id: 'r3', provider: 'codex-cli' as const, startMs: 7000, endMs: 8000, createdAtMs: 3, zone: 'UTC' };

    const s0 = JSON.stringify(r0);
    const s1 = JSON.stringify(r1);
    const s2 = JSON.stringify(r2);
    const s3 = JSON.stringify(r3);
    load(`{\n  "helperAutoRules": [\n    ${s0},\n    ${s1},\n    ${s2},\n    ${s3}\n  ],\n  "helperPresetsRevision": 1\n}\n`);

    // Remove r2 (index 2): r0 and r1 remain adjacent (keeping exact `,\n    ` separator), while r3 follows r1 with `, `.
    await saveHelperAutoRules([r0, r1, r3]);
    const afterRemoveMiddle = fs.readFileSync(file, 'utf8');
    expect(afterRemoveMiddle).toContain(`${s0},\n    ${s1}, ${s3}`);
    expect(afterRemoveMiddle).not.toContain('"r2"');
    expect(JSON.parse(afterRemoveMiddle).helperAutoRules).toEqual([r0, r1, r3]);

    // Empty array on disk -> appending a rule produces valid JSON without a leading comma.
    load(`{\n  "helperAutoRules": [],\n  "helperPresetsRevision": 1\n}\n`);
    await saveHelperAutoRules([r0]);
    const afterEmpty = fs.readFileSync(file, 'utf8');
    expect(JSON.parse(afterEmpty).helperAutoRules).toEqual([r0]);

    // Non-array helperAutoRules on disk falls back to replacing the property cleanly while keeping sibling fields.
    load(`{\n  "legacyKeep": 42,\n  "helperAutoRules": "not-an-array",\n  "helperPresetsRevision": 1\n}\n`);
    await saveHelperAutoRules([r1]);
    const afterNonArray = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(afterNonArray.legacyKeep).toBe(42);
    expect(afterNonArray.helperAutoRules).toEqual([r1]);
  });

  it('patches a provider preset cleanly when disk holds an unrecognized object that normalized away', async () => {
    load(`{"helperPresets": {"claude-code": {"bad": 1}}}`);
    expect(getPresets()).toEqual({});
    await savePresets({ 'claude-code': { easy: { model: 'sonnet', effort: 'low' } } });
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(saved.helperPresets['claude-code']).toEqual({ bad: 1, easy: { model: 'sonnet', effort: 'low' } });
  });
});

describe('display and settings read projections', () => {
  it('reads defaults on missing file, primary on cold read, host-cache on warm read, and tracks receipts', async () => {
    const receipts: DisplayReceipt[] = [];
    expect(readGlobalHelperCapForDisplay({ receipts })).toMatchObject({ state: 'ok', value: 20, inputs: [expect.objectContaining({ source: 'primary' })] });
    expect(readAutoHelpersForDisplay({ receipts })).toMatchObject({ state: 'ok', value: false, inputs: [expect.objectContaining({ source: 'primary' })] });
    expect(readGlobalHelperCapForSettings({ receipts })).toEqual({ stored: null, effective: 20, source: 'default', state: 'ok' });
    expect(receipts).toHaveLength(3);

    fs.writeFileSync(file, JSON.stringify({ globalHelperCap: 12, autoHelpers: true }));
    resetAllSettingsStoresForTests();
    // Cold read before getSettings() comes from primary disk.
    expect(readGlobalHelperCapForDisplay()).toMatchObject({ state: 'ok', value: 12, inputs: [expect.objectContaining({ source: 'primary' })] });
    expect(readAutoHelpersForDisplay()).toMatchObject({ state: 'ok', value: true, inputs: [expect.objectContaining({ source: 'primary' })] });
    expect(readGlobalHelperCapForSettings()).toEqual({ stored: 12, effective: 12, source: 'app', state: 'ok' });

    // Warm read after getSettings() uses the host-cache display snapshot.
    expect(getGlobalHelperCap()).toBe(12);
    expect(readGlobalHelperCapForDisplay()).toMatchObject({ state: 'ok', value: 12, inputs: [expect.objectContaining({ source: 'host-cache' })] });
  });

  it('reports invalid stored values and corrupt files as unavailable/uncertain', () => {
    fs.writeFileSync(file, JSON.stringify({ globalHelperCap: 150, autoHelpers: 'yes' }));
    resetAllSettingsStoresForTests();
    expect(readGlobalHelperCapForDisplay()).toMatchObject({ state: 'unavailable' });
    expect(readAutoHelpersForDisplay()).toMatchObject({ state: 'unavailable' });
    expect(readGlobalHelperCapForSettings()).toEqual({ stored: 150, effective: null, source: 'app', state: 'unavailable' });

    fs.writeFileSync(file, JSON.stringify({ globalHelperCap: 'lots' }));
    resetAllSettingsStoresForTests();
    expect(readGlobalHelperCapForSettings()).toEqual({ stored: null, effective: null, source: 'app', state: 'unavailable' });

    fs.writeFileSync(file, '{ broken json');
    resetAllSettingsStoresForTests();
    expect(readGlobalHelperCapForDisplay()).toMatchObject({ state: 'unavailable' });
    expect(readAutoHelpersForDisplay()).toMatchObject({ state: 'unavailable' });
    expect(readGlobalHelperCapForSettings()).toEqual({ stored: null, effective: null, source: 'uncertain', state: 'uncertain' });
  });

  it('uses published policy with restrictions for display during pending writes and marks settings read uncertain', async () => {
    await saveSettings({ globalHelperCap: 10 });
    await saveAutoHelpers(true);

    let release!: () => void;
    let held = false;
    const pending = saveSettings(
      { globalHelperCap: 4 },
      { precondition: { prepare: () => (held ? Promise.resolve() : new Promise<void>((r) => { held = true; release = r; })), check: () => {} } },
    );
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    // With exactly 1 pending write, display reads published policy + restriction while settings reads uncertain.
    expect(readGlobalHelperCapForDisplay()).toMatchObject({
      state: 'ok',
      value: 4,
      inputs: [expect.objectContaining({ source: 'host-cache' })],
    });
    expect(readGlobalHelperCapForSettings()).toEqual({ stored: null, effective: null, source: 'uncertain', state: 'uncertain' });

    const pendingAutoOff = saveAutoHelpers(false);
    expect(readAutoHelpersForDisplay()).toMatchObject({
      state: 'ok',
      value: false,
      inputs: [expect.objectContaining({ source: 'host-cache' })],
    });

    release();
    await Promise.all([pending, pendingAutoOff]);
    expect(readGlobalHelperCapForSettings()).toEqual({ stored: 4, effective: 4, source: 'app', state: 'ok' });
  });
});
