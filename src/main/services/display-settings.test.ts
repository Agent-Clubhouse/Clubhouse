import { removeTestTempDirSync } from '../../../test/temp-dir';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { app } from 'electron';
import { createSettingsStore } from './settings-store';
import { DISPLAY_SETTINGS_MAX_BYTES, readDisplaySettings } from './display-settings';
let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-display-cache-')); vi.spyOn(app, 'getPath').mockReturnValue(root); });
afterEach(() => { vi.restoreAllMocks(); removeTestTempDirSync(root); });
const filename = 'passive.json';
const primary = () => path.join(root, filename);
const disk = () => Object.fromEntries(fs.readdirSync(root).map((name) => { const file = path.join(root, name), stat = fs.statSync(file); return [name, { bytes: fs.readFileSync(file).toString('base64'), ino: stat.ino, mtimeMs: stat.mtimeMs }]; }));
function oldTemp() { const file = path.join(root, `.${filename}.tmp-${process.pid + 100000}-1`); fs.writeFileSync(file, 'leave this alone'); const old = new Date(Date.now() - 3 * 86400000); fs.utimesSync(file, old, old); }
it.each(['missing', 'empty', 'corrupt', 'array', 'large'])('cold inspection remains passive and does not populate the ordinary store cache: %s', (kind) => {
  if (kind === 'empty') fs.writeFileSync(primary(), '{}');
  if (kind === 'corrupt') fs.writeFileSync(primary(), '{broken');
  if (kind === 'array') fs.writeFileSync(primary(), '[]');
  if (kind === 'large') fs.writeFileSync(primary(), JSON.stringify({ content: 'x'.repeat(DISPLAY_SETTINGS_MAX_BYTES) }));
  oldTemp(); const migrate = vi.fn((raw) => raw), onLoad = vi.fn(); const store = createSettingsStore(filename, { enabled: true }, migrate, { onLoad, displaySnapshot: true });
  const before = disk(); expect(store.peekLoaded?.()).toBeUndefined();
  const result = readDisplaySettings(store, filename);
  expect.soft(result.state).toBe(kind === 'missing' || kind === 'empty' ? 'ok' : 'unavailable');
  if (result.state === 'ok') { expect(result.raw).toEqual({}); expect(result.missing).toBe(kind === 'missing'); }
  expect.soft(result.source).toBe('primary'); expect.soft(store.peekLoaded?.()).toBeUndefined();
  expect.soft(migrate).not.toHaveBeenCalled(); expect.soft(onLoad).not.toHaveBeenCalled(); expect.soft(disk()).toEqual(before);
});
it('preserves established host-cache provenance, explicit false and known zero without touching changed files or callbacks', () => {
  fs.writeFileSync(primary(), '{"enabled":false,"limit":0}'); const migrate = vi.fn((raw) => raw), onLoad = vi.fn();
  const store = createSettingsStore(filename, { enabled: true, limit: 10 }, migrate, { onLoad, displaySnapshot: true });
  expect(store.get()).toEqual({ enabled: false, limit: 0 }); oldTemp(); fs.writeFileSync(primary(), '{"enabled":true,"limit":20}');
  const before = disk(), result = readDisplaySettings(store, filename);
  expect(result).toMatchObject({ state: 'ok', source: 'host-cache', missing: false, raw: { enabled: false, limit: 0 } });
  expect(result.observedAt).toBeLessThanOrEqual(Date.now()); expect(migrate).toHaveBeenCalledTimes(1); expect(onLoad).toHaveBeenCalledTimes(1); expect(disk()).toEqual(before);
});
it('combines skipped identical updates with detached display provenance without overwriting a newer primary', async () => {
  fs.writeFileSync(primary(), '{"nested":{"enabled":false,"limit":0}}');
  const store = createSettingsStore(filename, { nested: { enabled: true, limit: 10 } }, undefined, { displaySnapshot: true, skipUnchangedUpdates: true });
  const live = store.get(), previous = store.peekLoaded!()!;
  // An external fixture edit is deliberately newer than the established host
  // cache. A no-op update must not re-persist its older values over that file.
  fs.writeFileSync(primary(), '{"nested":{"enabled":true,"limit":20}}'); oldTemp();
  const before = disk(), open = vi.spyOn(fs.promises, 'open'), prepare = vi.fn(async () => {}), check = vi.fn();
  const returned = await store.update((current) => current, { prepare, check });
  expect.soft(returned).toEqual(live); expect.soft(returned).not.toBe(live);
  returned.nested.enabled = true; returned.nested.limit = 999;
  expect.soft(store.get()).toEqual({ nested: { enabled: false, limit: 0 } });
  expect.soft(store.peekLoaded?.()).toEqual(previous);
  expect.soft(readDisplaySettings(store, filename)).toMatchObject({ state: 'ok', source: 'host-cache', raw: { nested: { enabled: false, limit: 0 } } });
  expect.soft(prepare).toHaveBeenCalledTimes(1); expect.soft(check).toHaveBeenCalledTimes(1);
  expect.soft(open).not.toHaveBeenCalled(); expect.soft(disk()).toEqual(before);
});
it.each(['corrupt', 'array'])('does not promote recovered/merged defaults from an already loaded %s primary into verified evidence', (kind) => {
  fs.writeFileSync(primary(), kind === 'array' ? '[]' : '{broken');
  const store = createSettingsStore(filename, { enabled: true }, undefined, { displaySnapshot: true }); expect(store.get()).toEqual({ enabled: true });
  oldTemp(); const before = disk(); expect(readDisplaySettings(store, filename)).toMatchObject({ state: 'unavailable', source: 'host-cache' }); expect(disk()).toEqual(before);
});
it('retains explicit accepted-save memory provenance and restores the prior receipt with an ordinary rollback', async () => {
  fs.writeFileSync(primary(), '{"enabled":false}'); const store = createSettingsStore(filename, { enabled: true }, undefined, { rollBackFailedSaves: true, displaySnapshot: true });
  expect(store.get()).toEqual({ enabled: false }); const previous = store.peekLoaded?.();
  let checks = 0;
  const promise = store.save({ enabled: true }, { prepare: async () => {}, check: () => { if (++checks > 1) throw new Error('deliberate refusal before write'); } });
  expect(store.peekLoaded?.()).toMatchObject({ primary: { enabled: true }, origin: 'accepted-save' });
  await expect(promise).rejects.toThrow('deliberate refusal');
  expect.soft(store.peekLoaded?.()).toEqual(previous); expect.soft(readDisplaySettings(store, filename)).toMatchObject({ state: 'ok', source: 'host-cache', raw: { enabled: false } });
  expect(fs.readFileSync(primary(), 'utf8')).toBe('{"enabled":false}');
});

it('does not retain additional raw display snapshots for stores without explicit metadata opt-in', async () => {
  fs.writeFileSync(primary(), '{"privateCredential":"not-display-metadata"}');
  const store = createSettingsStore(filename, {}); store.get(); expect(store.peekLoaded?.()).toBeUndefined();
  await store.save({ privateCredential: 'still-not-display-metadata' }); expect(store.peekLoaded?.()).toBeUndefined();
});

it.each(['value', 'primary', 'raw'] as const)('detaches nested %s objects from the live cache and every later display read', (through) => {
  fs.writeFileSync(primary(), '{"nested":{"enabled":true,"limit":0}}');
  const store = createSettingsStore(filename, { nested: { enabled: true, limit: 10 } }, undefined, { displaySnapshot: true }); store.get(); oldTemp(); const before = disk();
  const peeked = store.peekLoaded!()!; const displayed = readDisplaySettings(store, filename);
  expect(displayed.state).toBe('ok');
  const root = through === 'value' ? peeked.value : through === 'primary' ? peeked.primary : displayed.state === 'ok' ? displayed.raw : {};
  const nested = (root as { nested: { enabled: boolean; limit: number } }).nested; nested.enabled = false; nested.limit = 999;
  expect.soft(store.get()).toEqual({ nested: { enabled: true, limit: 0 } });
  expect.soft(store.peekLoaded?.()?.value).toEqual({ nested: { enabled: true, limit: 0 } });
  expect.soft(readDisplaySettings(store, filename)).toMatchObject({ state: 'ok', raw: { nested: { enabled: true, limit: 0 } } });
  expect.soft(disk()).toEqual(before);
});
it.each(['value', 'primary', 'raw'] as const)('detaches nested %s snapshots from accepted-save state and retained rollback provenance', async (through) => {
  fs.writeFileSync(primary(), '{"nested":{"enabled":true,"limit":0}}');
  const store = createSettingsStore(filename, { nested: { enabled: true, limit: 10 } }, undefined, { displaySnapshot: true, rollBackFailedSaves: true }); store.get();
  const original = store.peekLoaded!()!, originalRaw = readDisplaySettings(store, filename);
  let checks = 0;
  const saving = store.save({ nested: { enabled: false, limit: 1 } }, { prepare: async () => {}, check: () => { if (++checks > 1) throw new Error('deliberate queued refusal'); } });
  const accepted = store.peekLoaded!()!, acceptedRaw = readDisplaySettings(store, filename);
  const select = (snapshot: typeof original, displayed: typeof originalRaw) => through === 'value' ? snapshot.value : through === 'primary' ? snapshot.primary : displayed.state === 'ok' ? displayed.raw : {};
  (select(original, originalRaw) as { nested: { limit: number } }).nested.limit = 888;
  (select(accepted, acceptedRaw) as { nested: { limit: number } }).nested.limit = 999;
  expect.soft(store.get()).toEqual({ nested: { enabled: false, limit: 1 } });
  await expect(saving).rejects.toThrow('deliberate queued refusal');
  expect.soft(store.get()).toEqual({ nested: { enabled: true, limit: 0 } });
  expect.soft(readDisplaySettings(store, filename)).toMatchObject({ state: 'ok', raw: { nested: { enabled: true, limit: 0 } } });
  expect.soft(fs.readFileSync(primary(), 'utf8')).toBe('{"nested":{"enabled":true,"limit":0}}');
});
it('keeps an earlier detached value snapshot stable when ordinary code changes a nested live value', () => {
  fs.writeFileSync(primary(), '{"nested":{"enabled":true}}');
  const store = createSettingsStore(filename, { nested: { enabled: true } }, undefined, { displaySnapshot: true }); store.get();
  const previous = store.peekLoaded!()!; store.get().nested.enabled = false;
  expect(previous.value.nested.enabled).toBe(true);
});

it.each(['value', 'primary', 'raw'] as const)('detaches nested arrays through %s including retained refused-save rollback state', async (through) => {
  const initial = { rows: [{ enabled: true, names: ['original'] }] };
  fs.writeFileSync(primary(), JSON.stringify(initial));
  const store = createSettingsStore(filename, initial, undefined, { displaySnapshot: true, rollBackFailedSaves: true }); store.get();
  const previous = store.peekLoaded!()!, displayBefore = readDisplaySettings(store, filename);
  let checks = 0;
  const saving = store.save({ rows: [{ enabled: false, names: ['pending'] }] }, { prepare: async () => {}, check: () => { if (++checks > 1) throw new Error('refused queued array save'); } });
  const accepted = store.peekLoaded!()!, displayAccepted = readDisplaySettings(store, filename);
  const select = (snapshot: typeof previous, displayed: typeof displayBefore) => through === 'value' ? snapshot.value : through === 'primary' ? snapshot.primary : displayed.state === 'ok' ? displayed.raw : {};
  for (const row of [select(previous, displayBefore), select(accepted, displayAccepted)]) {
    const data = row as { rows: Array<{ enabled: boolean; names: string[] }> }; data.rows[0].enabled = true; data.rows[0].names.push('caller mutation'); data.rows.push({ enabled: true, names: ['injected row'] });
  }
  expect.soft(store.get()).toEqual({ rows: [{ enabled: false, names: ['pending'] }] });
  await expect(saving).rejects.toThrow('refused queued array save');
  expect.soft(store.get()).toEqual(initial); expect.soft(readDisplaySettings(store, filename)).toMatchObject({ state: 'ok', raw: initial });
  expect.soft(fs.readFileSync(primary(), 'utf8')).toBe(JSON.stringify(initial));
});
it('never passes the ordinary live cache or nested objects to Object.freeze from a passive peek', () => {
  fs.writeFileSync(primary(), '{"nested":{"enabled":true}}'); const store = createSettingsStore(filename, { nested: { enabled: true } }, undefined, { displaySnapshot: true }); const live = store.get();
  const freeze = vi.spyOn(Object, 'freeze'); const result = store.peekLoaded!()!; const argumentsDuringPeek = freeze.mock.calls.map(([arg]) => arg); freeze.mockRestore();
  expect(argumentsDuringPeek).not.toContain(live); expect(argumentsDuringPeek).not.toContain(live.nested); expect(Object.isFrozen(live.nested)).toBe(false);
  expect(result.value).not.toBe(live); expect(result.value.nested).not.toBe(live.nested);
});
