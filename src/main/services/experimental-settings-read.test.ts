import { removeTestTempDirSync } from '../../../test/temp-dir';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { app } from 'electron';
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
import { resetAllSettingsStoresForTests } from './settings-store';
import { withSettingsSurface } from './settings-audit';
import { getSettings, readChatFlagForSettings, readGraduatedFlagForDisplay, saveSettings, setStoredFlag } from './experimental-settings';
let root: string;
const filename = 'experimental-settings.json';
const put = (value: unknown) => fs.writeFileSync(path.join(root, filename), JSON.stringify(value));
const disk = () => Object.fromEntries(fs.readdirSync(root).sort().map(name => { const file = path.join(root, name); return [name, `${fs.statSync(file).mtimeMs}:${fs.readFileSync(file, 'utf8')}`]; }));
beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'chat-flag-read-'))); vi.spyOn(app, 'getPath').mockReturnValue(root); resetAllSettingsStoresForTests(); });
afterEach(() => { resetAllSettingsStoresForTests(); vi.restoreAllMocks(); removeTestTempDirSync(root); });

describe('passive configured Chat gate', () => {
  it.each([undefined, {}, { chat: true }, { chat: false }])('distinguishes graduated default and explicit booleans: %j', raw => {
    if (raw !== undefined) put(raw);
    const before = disk(), saved = raw && 'chat' in raw ? raw.chat : undefined;
    expect(readChatFlagForSettings()).toEqual({ stored: saved ?? null, effective: saved ?? true, source: saved === undefined ? 'default' : 'app', state: 'ok' });
    expect(disk()).toEqual(before);
  });
  it.each([0, 1, 'false', null, { secret: 'CANARY' }])('does not echo or coerce malformed Chat flag %j', chat => {
    put({ chat, unrelated: 'CANARY' }); const before = disk();
    expect(readChatFlagForSettings()).toEqual({ stored: null, effective: null, source: 'app', state: 'unavailable' }); expect(disk()).toEqual(before);
  });
  it.each(['syntax', 'array', 'oversized'])('does not initialize, migrate, recover or sweep cold %s evidence', kind => {
    fs.writeFileSync(path.join(root, filename), kind === 'syntax' ? '{broken' : kind === 'array' ? '[]' : JSON.stringify({ padding: 'x'.repeat(256 * 1024) }));
    fs.writeFileSync(path.join(root, filename + '.bak'), '{"chat":false}');
    const temp = path.join(root, `.${filename}.tmp-${process.pid + 100000}-1`); fs.writeFileSync(temp, 'keep'); const old = new Date(Date.now() - 3 * 86400000); fs.utimesSync(temp, old, old);
    const before = disk(); expect(readChatFlagForSettings()).toEqual({ stored: null, effective: null, source: 'uncertain', state: 'uncertain' }); expect(disk()).toEqual(before);
  });
  it('keeps retired flags intact and detects changes using private receipts', () => {
    put({ chat: false, structuredMode: true, copilotLegacyAcp: true }); const before = disk(), receipts: Array<{ current(): boolean }> = [];
    expect(readChatFlagForSettings({ receipts }).effective).toBe(false); expect(receipts[0].current()).toBe(true); expect(disk()).toEqual(before);
    put({ chat: true }); expect(receipts[0].current()).toBe(false);
    getSettings(); put({ chat: false }); expect(readChatFlagForSettings().effective).toBe(true);
    fs.writeFileSync(path.join(root, filename), '{broken'); expect(readChatFlagForSettings().effective).toBeNull();
  });
  it.each([false, true])('withholds pending-save evidence and observes completion/failure (fail=%s)', async fail => {
    put({ chat: false }); getSettings();
    const open = fs.promises.open.bind(fs.promises); let entered!: () => void, release!: () => void, blocked = false;
    const started = new Promise<void>(resolve => { entered = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => { if (!blocked && String(args[0]).includes('.experimental-settings.json.tmp-')) { blocked = true; entered(); await held; if (fail) throw new Error('deliberate save fixture failure'); } return open(...args); });
    const saving = withSettingsSurface('ui', undefined, () => saveSettings({ chat: true })).then(() => null, error => error);
    let outcome: unknown;
    try {
      await started; const before = disk();
      expect(readChatFlagForSettings()).toEqual({ stored: null, effective: null, source: 'uncertain', state: 'uncertain' });
      expect(readGraduatedFlagForDisplay('chat')).toMatchObject({ state: 'ok', value: true }); expect(disk()).toEqual(before);
    } finally { release(); outcome = await saving; }
    if (fail) expect(outcome).toBeInstanceOf(Error); else expect(outcome).toBeNull();
    expect(readChatFlagForSettings()).toEqual({ stored: !fail, effective: !fail, source: 'app', state: 'ok' });
  });

  it('persists a duplicate flag request after the pending write fails', async () => {
    put({ chat: false });
    const open = fs.promises.open.bind(fs.promises);
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    const failure = new Error('deliberate first save failure');
    let writes = 0;
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      if (String(args[0]).includes('.experimental-settings.json.tmp-') && ++writes === 1) {
        entered();
        await held;
        throw failure;
      }
      return open(...args);
    });

    const first = expect(setStoredFlag('chat', true)).rejects.toBe(failure);
    await started;
    const retry = setStoredFlag('chat', true);
    release();
    await Promise.all([first, retry]);

    expect(getSettings().chat).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(root, filename), 'utf-8')).chat).toBe(true);
    await setStoredFlag('chat', true);
    expect(writes).toBe(2);
  });
});
