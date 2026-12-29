import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fixtures from '../../../specs/fixtures/storage-durability-boundaries.json';
import { clearAgentConfigCache, getBackupInfo, getDurableConfig, peekDurableConfigs, restoreFromBackup } from '../services/agent-config';
import { getSettings as getOrchestrationSettings, saveSettings as saveOrchestrationSettings } from '../services/orchestration-settings';
import { quotaHistory, quotaHistoryV2 } from '../services/quota-history';
import { addScribeNote, MAX_NOTE_CHARS, MAX_NOTES_FILE_BYTES, scribeNotesPath } from '../services/scribe/scribe-notes';
import {
  createSettingsStore,
  latestRecoveryCopy,
  peekStoredSettings,
  resetAllSettingsStoresForTests,
  setSettingsStoreAuditor,
  type SettingsStoreAuditEvent,
} from '../services/settings-store';

let userData: string;
let projectDir: string;

vi.mock('electron', () => ({
  app: { getPath: () => userData, isPackaged: false, getVersion: () => '1.0.0' },
}));
vi.mock('../services/base-dir', () => ({ getBaseDirPath: () => userData }));
vi.mock('../services/log-service', () => ({ appLog: vi.fn() }));
vi.mock('../util/ipc-broadcast', () => ({ broadcastToAllWindows: vi.fn() }));

beforeEach(() => {
  userData = fs.mkdtempSync(path.join(os.tmpdir(), 'storage-durability-spec-'));
  projectDir = fs.mkdtempSync(path.join(userData, 'project-'));
  resetAllSettingsStoresForTests();
  clearAgentConfigCache();
  setSettingsStoreAuditor(null);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  setSettingsStoreAuditor(null);
  clearAgentConfigCache();
  fs.rmSync(userData, { recursive: true, force: true });
});

describe('storage-durability-and-migration-safety.feature', () => {
  it('binds every fixture to an exact unique scenario in the feature', () => {
    const content = fs.readFileSync(new URL('../../../specs/storage-durability-and-migration-safety.feature', import.meta.url), 'utf8');
    const titles = [...content.matchAll(/^ {2}Scenario: (.+)$/gm)].map((match) => match[1]);
    const bound = Object.values(fixtures).map(({ scenario }) => scenario);
    expect(new Set(bound).size).toBe(bound.length);
    for (const title of bound) {
      expect(titles.filter((candidate) => candidate === title), title).toHaveLength(1);
    }
  });
});

it(fixtures.failedSaveRollback.scenario, async () => {
  const f = fixtures.failedSaveRollback;
  const audits: SettingsStoreAuditEvent[] = [];
  setSettingsStoreAuditor((event) => { audits.push(event); });

  const store = createSettingsStore(f.filename, f.initial, undefined, {
    rollBackFailedSaves: true,
    displaySnapshot: true,
    audit: { key: 'durability', keys: ['enabled', 'label'] },
  });
  await store.save(f.initial);
  audits.length = 0;

  const target = path.join(userData, f.filename);
  const realRename = fs.promises.rename.bind(fs.promises);
  const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
    if (to === target) throw new Error(f.errorMessage);
    return realRename(from, to);
  });

  await expect(store.save(f.attempted)).rejects.toThrow(f.errorMessage);
  expect(store.get()).toEqual(f.initial);
  expect(store.peekLoaded?.()?.value).toEqual(f.initial);
  expect(JSON.parse(fs.readFileSync(target, 'utf8'))).toEqual(f.initial);
  expect(audits).toHaveLength(0);

  spy.mockRestore();
  await store.save(f.attempted);
  resetAllSettingsStoresForTests();
  expect(store.get()).toEqual(f.attempted);
  expect(JSON.parse(fs.readFileSync(target, 'utf8'))).toEqual(f.attempted);
  expect(audits).toHaveLength(1);
});

it(fixtures.consecutiveOptimisticRollback.scenario, async () => {
  const f = fixtures.consecutiveOptimisticRollback;
  const store = createSettingsStore(f.filename, f.confirmed, undefined, {
    rollBackFailedSaves: true,
    publishPendingSave: true,
    displaySnapshot: true,
  });
  await store.save(f.confirmed);

  const target = path.join(userData, f.filename);
  const realRename = fs.promises.rename.bind(fs.promises);
  let calls = 0;
  let firstInFlight!: () => void;
  const startedFirst = new Promise<void>((resolve) => { firstInFlight = resolve; });
  let releaseFirst!: () => void;
  let releaseSecond!: () => void;
  const gateFirst = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const gateSecond = new Promise<void>((resolve) => { releaseSecond = resolve; });

  vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
    if (to !== target) return realRename(from, to);
    const n = ++calls;
    if (n === 1) { firstInFlight(); await gateFirst; throw new Error('fail 1'); }
    if (n === 2) { await gateSecond; throw new Error('fail 2'); }
    if (n === 3) return realRename(from, to);
    throw new Error('fail 4');
  });

  const first = store.save(f.firstAttempt);
  const second = store.save(f.secondAttempt);
  await startedFirst;
  expect(store.get()).toEqual(f.firstAttempt);

  releaseFirst();
  await expect(first).rejects.toThrow('fail 1');
  releaseSecond();
  await expect(second).rejects.toThrow('fail 2');
  expect(store.get()).toEqual(f.confirmed);
  expect(store.peekLoaded?.()?.value).toEqual(f.confirmed);

  const okFirst = store.save(f.firstAttempt);
  const badSecond = store.save(f.secondAttempt);
  await expect(okFirst).resolves.toBeUndefined();
  await expect(badSecond).rejects.toThrow('fail 4');
  expect(store.get()).toEqual(f.firstAttempt);
  expect(store.peekLoaded?.()?.value).toEqual(f.firstAttempt);
});

it(fixtures.concurrentSerializedUpdates.scenario, async () => {
  const f = fixtures.concurrentSerializedUpdates;
  const store = createSettingsStore(f.filename, { count: 0, entries: [] as string[] }, undefined, {
    rollBackFailedSaves: true,
  });
  await Promise.all(f.entries.map((entry) =>
    store.update((current) => ({ count: current.count + 1, entries: [...current.entries, entry] }))));

  expect(store.get()).toEqual({ count: f.entries.length, entries: f.entries });
  resetAllSettingsStoresForTests();
  expect(store.get()).toEqual({ count: f.entries.length, entries: f.entries });
});

it(fixtures.corruptAgentConfigFailClosed.scenario, async () => {
  const f = fixtures.corruptAgentConfigFailClosed;
  const dir = path.join(projectDir, '.clubhouse');
  const primary = path.join(dir, 'agents.json');
  const backup = `${primary}.bak`;
  fs.mkdirSync(dir, { recursive: true });
  const backupJson = JSON.stringify([f.agent]);
  fs.writeFileSync(backup, backupJson);

  for (const payload of f.invalidPayloads) {
    fs.writeFileSync(primary, payload.raw);
    clearAgentConfigCache(projectDir);
    await expect(getDurableConfig(projectDir, f.agent.id, { forLaunch: true }), payload.kind)
      .rejects.toThrow(f.expectedErrorPrefix);
    expect(fs.readFileSync(primary, 'utf8'), payload.kind).toBe(payload.raw);
    expect(fs.readFileSync(backup, 'utf8'), payload.kind).toBe(backupJson);
  }

  fs.unlinkSync(primary);
  clearAgentConfigCache(projectDir);
  expect(await getBackupInfo(projectDir)).toMatchObject({ recoveryRequired: true, backupAgents: [f.agent] });
  await expect(getDurableConfig(projectDir, f.agent.id, { forLaunch: true }))
    .rejects.toThrow(f.expectedErrorPrefix);
  expect(fs.existsSync(primary)).toBe(false);

  const restored = await restoreFromBackup(projectDir);
  expect(restored.restoredCount).toBe(1);
  expect(await getDurableConfig(projectDir, f.agent.id, { forLaunch: true })).toEqual(f.agent);
});

it(fixtures.unreadableRecoveryCopies.scenario, () => {
  const f = fixtures.unreadableRecoveryCopies;
  const file = path.join(userData, f.filename);
  const store = createSettingsStore(f.filename, f.defaults);

  fs.writeFileSync(file, f.firstPayload);
  expect(store.get()).toEqual(f.defaults);
  const firstCopy = latestRecoveryCopy(f.filename);
  expect(firstCopy).toBe(`${file}.unreadable`);
  expect(fs.readFileSync(firstCopy!, 'utf8')).toBe(f.firstPayload);

  resetAllSettingsStoresForTests();
  expect(store.get()).toEqual(f.defaults);
  expect(latestRecoveryCopy(f.filename)).toBe(firstCopy);

  fs.writeFileSync(file, f.secondPayload);
  resetAllSettingsStoresForTests();
  expect(store.get()).toEqual(f.defaults);
  const secondCopy = latestRecoveryCopy(f.filename);
  expect(secondCopy).toBe(`${file}.unreadable.1`);
  expect(fs.readFileSync(firstCopy!, 'utf8')).toBe(f.firstPayload);
  expect(fs.readFileSync(secondCopy!, 'utf8')).toBe(f.secondPayload);
});

it(fixtures.scribeNoteConcurrency.scenario, async () => {
  const f = fixtures.scribeNoteConcurrency;
  await Promise.all(f.notes.map((text) => addScribeNote(f.scribeId, f.title, text, userData)));
  const file = scribeNotesPath(f.scribeId, userData);
  const content = fs.readFileSync(file, 'utf8');

  expect(content.match(new RegExp(`^# ${f.title}$`, 'gm'))).toHaveLength(1);
  expect(content).toContain('\\# Forged heading one');
  expect(content).toContain('\\## Forged subheading');
  expect(content).not.toContain(f.secret);
  expect(content).toContain('[REDACTED:');

  const beforeCap = content;
  await expect(addScribeNote(f.scribeId, f.title, 'x'.repeat(MAX_NOTE_CHARS + 1), userData)).rejects.toThrow(/at most/);
  expect(fs.readFileSync(file, 'utf8')).toBe(beforeCap);

  const nearCap = `${beforeCap}${'a'.repeat(MAX_NOTES_FILE_BYTES - Buffer.byteLength(beforeCap) - 5)}`;
  fs.writeFileSync(file, nearCap, { mode: 0o600 });
  await expect(addScribeNote(f.scribeId, f.title, 'One more note that overflows the file cap', userData)).rejects.toThrow(/full/);
  expect(fs.readFileSync(file, 'utf8')).toBe(nearCap);
});

it(fixtures.schemaToleranceAndLegacyHistory.scenario, async () => {
  const f = fixtures.schemaToleranceAndLegacyHistory;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(f.now);

  const file = path.join(userData, f.filename);
  fs.writeFileSync(file, JSON.stringify({ count: 1, [f.unknownKey]: f.unknownValue }));
  const store = createSettingsStore<Record<string, unknown>>(f.filename, { count: 0, addedLater: 'default' });
  expect(store.get()).toMatchObject({ count: 1, addedLater: 'default', [f.unknownKey]: f.unknownValue });
  await store.update((current) => ({ ...current, count: 2 }));
  resetAllSettingsStoresForTests();
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ count: 2, [f.unknownKey]: f.unknownValue });

  const orchFile = path.join(userData, 'orchestration-settings.json');
  fs.writeFileSync(orchFile, JSON.stringify({ globalHelperCap: 4, [f.unknownKey]: f.unknownValue }));
  resetAllSettingsStoresForTests();
  expect(getOrchestrationSettings().globalHelperCap).toBe(4);
  await saveOrchestrationSettings({ globalHelperCap: 6 });
  expect(JSON.parse(fs.readFileSync(orchFile, 'utf8'))).toMatchObject({ globalHelperCap: 6, [f.unknownKey]: f.unknownValue });

  const resetAt = f.now + 86_400_000;
  const legacyAt = f.now - 3_600_000;
  const currentAt = f.now - 1_800_000;
  fs.writeFileSync(path.join(userData, 'usage-quota-history.json'), JSON.stringify({
    providers: {
      [f.provider]: {
        week: [
          [legacyAt, 25, resetAt],
          { at: currentAt, usedPercent: 40, resetsAt: resetAt },
          'corrupt-entry',
          [legacyAt, 25],
          { at: -5, usedPercent: 200, resetsAt: null },
        ],
      },
    },
  }));
  resetAllSettingsStoresForTests();
  expect(quotaHistoryV2(f.provider).week).toEqual([
    { at: legacyAt, usedPercent: 25, resetsAt: resetAt },
    { at: currentAt, usedPercent: 40, resetsAt: resetAt },
  ]);
  expect(quotaHistory(f.provider).week).toEqual([
    [legacyAt, 25, resetAt],
    [currentAt, 40, resetAt],
  ]);
});

it(fixtures.emptyStoreInitialization.scenario, async () => {
  const f = fixtures.emptyStoreInitialization;
  const store = createSettingsStore(f.filename, f.defaults);

  expect(await peekStoredSettings(f.filename)).toBe('missing');
  expect(await peekDurableConfigs(projectDir)).toEqual([]);
  expect(await getBackupInfo(projectDir)).toBeNull();
  expect(store.get()).toEqual(f.defaults);
  expect(fs.existsSync(path.join(userData, f.filename))).toBe(false);
  expect(latestRecoveryCopy(f.filename)).toBeUndefined();

  resetAllSettingsStoresForTests();
  clearAgentConfigCache();
  expect(store.get()).toEqual(f.defaults);
  expect(await peekStoredSettings(f.filename)).toBe('missing');
});
