import { removeTestTempDirSync } from '../../../test/temp-dir';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { app } from 'electron';
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
import { resetAllSettingsStoresForTests } from './settings-store';
import { withSettingsSurface } from './settings-audit';
import { getSettings, readGlobalHelperCapForSettings, readGlobalHelperCapForDisplay, saveSettings } from './orchestration-settings';
let root: string;
const filename = 'orchestration-settings.json';
const put = (value: unknown) => fs.writeFileSync(path.join(root, filename), JSON.stringify(value));
const disk = () => Object.fromEntries(fs.readdirSync(root).sort().map(name => { const file = path.join(root, name); return [name, `${fs.statSync(file).mtimeMs}:${fs.readFileSync(file, 'utf8')}`]; }));
beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'helper-cap-read-'))); vi.spyOn(app, 'getPath').mockReturnValue(root); resetAllSettingsStoresForTests(); });
afterEach(() => { resetAllSettingsStoresForTests(); vi.restoreAllMocks(); removeTestTempDirSync(root); });

describe('passive configured global helper cap', () => {
  it.each([undefined, {}, { globalHelperCap: 20 }, { globalHelperCap: 1 }, { globalHelperCap: 100 }])('distinguishes defaults and saved valid boundaries: %j', raw => {
    if (raw !== undefined) put(raw);
    const before = disk(), configured = raw && 'globalHelperCap' in raw ? raw.globalHelperCap : undefined;
    expect(readGlobalHelperCapForSettings()).toEqual({ stored: configured ?? null, effective: configured ?? 20, source: configured === undefined ? 'default' : 'app', state: 'ok' });
    expect(disk()).toEqual(before);
  });
  it.each([0, -1, 101, 1.5, '20', null, { secret: 'CANARY' }])('does not promote malformed cap %j to a verified default or echo payloads', cap => {
    put({ globalHelperCap: cap, helperPresets: { private: 'CANARY' } }); const before = disk(), result = readGlobalHelperCapForSettings();
    expect(result.effective).toBeNull(); expect(result.state).toBe('unavailable'); expect(JSON.stringify(result)).not.toContain('CANARY'); expect(disk()).toEqual(before);
  });
  it.each(['syntax', 'array', 'oversized'])('does not initialize, recover or sweep temps on cold %s evidence', kind => {
    fs.writeFileSync(path.join(root, filename), kind === 'syntax' ? '{broken' : kind === 'array' ? '[]' : JSON.stringify({ padding: 'x'.repeat(256 * 1024) }));
    fs.writeFileSync(path.join(root, filename + '.bak'), '{"globalHelperCap":99}');
    const temp = path.join(root, `.${filename}.tmp-${process.pid + 100000}-1`); fs.writeFileSync(temp, 'keep'); const old = new Date(Date.now() - 3 * 86400000); fs.utimesSync(temp, old, old);
    const before = disk(); expect(readGlobalHelperCapForSettings()).toEqual({ stored: null, effective: null, source: 'uncertain', state: 'uncertain' }); expect(disk()).toEqual(before);
  });
  it('retains established cache evidence and detects changes through private receipts', () => {
    put({ globalHelperCap: 7 }); const receipts: Array<{ current(): boolean }> = [];
    expect(readGlobalHelperCapForSettings({ receipts }).effective).toBe(7); expect(receipts[0].current()).toBe(true);
    put({ globalHelperCap: 9 }); expect(receipts[0].current()).toBe(false);
    getSettings(); put({ globalHelperCap: 11 }); const before = disk();
    expect(readGlobalHelperCapForSettings()).toEqual({ stored: 9, effective: 9, source: 'app', state: 'ok' }); expect(disk()).toEqual(before);
  });
  it.each([{ next: 5, fail: false }, { next: 40, fail: false }, { next: 40, fail: true }])('withholds pending cap without changing the published-policy reader: %j', async ({ next, fail }) => {
    put({ globalHelperCap: 20 }); getSettings();
    const open = fs.promises.open.bind(fs.promises); let entered!: () => void, release!: () => void, blocked = false;
    const started = new Promise<void>(resolve => { entered = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => { if (!blocked && String(args[0]).includes('.orchestration-settings.json.tmp-')) { blocked = true; entered(); await held; if (fail) throw new Error('deliberate save fixture failure'); } return open(...args); });
    const saving = withSettingsSurface('ui', undefined, () => saveSettings({ globalHelperCap: next })).then(() => null, error => error);
    let outcome: unknown;
    try {
      await started; const before = disk();
      expect(readGlobalHelperCapForSettings()).toEqual({ stored: null, effective: null, source: 'uncertain', state: 'uncertain' });
      expect(readGlobalHelperCapForDisplay()).toMatchObject({ state: 'ok', value: Math.min(20, next) }); expect(disk()).toEqual(before);
    } finally { release(); outcome = await saving; }
    if (fail) expect(outcome).toBeInstanceOf(Error); else expect(outcome).toBeNull();
    expect(readGlobalHelperCapForSettings()).toEqual({ stored: fail ? 20 : next, effective: fail ? 20 : next, source: 'app', state: 'ok' });
  });
});
