import { removeTestTempDirSync } from '../../../test/temp-dir';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { app } from 'electron';
import { resetAllSettingsStoresForTests } from './settings-store';
import { chatIdleSettings, readAppIdleSettings, readAgentIdleSettings } from './chat-idle-settings';

let root: string;
const filename = 'chat-idle-settings.json';
const write = (value: unknown) => fs.writeFileSync(path.join(root, filename), JSON.stringify(value));
const disk = () => Object.fromEntries(fs.readdirSync(root).map(name => { const file = path.join(root, name); return [name, `${fs.statSync(file).mtimeMs}:${fs.readFileSync(file, 'utf8')}`]; }));
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'idle-read-v1-'));
  vi.spyOn(app, 'getPath').mockReturnValue(root);
  resetAllSettingsStoresForTests();
});
afterEach(() => { vi.restoreAllMocks(); removeTestTempDirSync(root); });

describe('passive selected idle evidence', () => {
  it.each([undefined, {}, { idleTimeoutMinutes: 30 }, { idleTimeoutMinutes: 0 }, { idleTimeoutMinutes: 45.5 }])('distinguishes defaults, saved defaults, Never and finite custom values: %j', raw => {
    if (raw !== undefined) write(raw);
    const before = disk();
    const result = readAppIdleSettings();
    const configured = raw && 'idleTimeoutMinutes' in raw ? raw.idleTimeoutMinutes : undefined;
    expect(result).toEqual({ stored: configured ?? null, effective: configured ?? 30, source: configured === undefined ? 'default' : 'app', state: 'ok' });
    expect(chatIdleSettings.store.peekLoaded?.()).toBeUndefined();
    expect(disk()).toEqual(before);
  });
  it.each(['{broken', '[]', JSON.stringify({ idleTimeoutMinutes: { secret: 'CANARY' } }), JSON.stringify({ idleTimeoutMinutes: -1 })])('does not load, recover, default or expose malformed selected data: %s', raw => {
    fs.writeFileSync(path.join(root, filename), raw);
    const temp = path.join(root, `.${filename}.tmp-${process.pid + 100000}-1`);
    fs.writeFileSync(temp, 'keep'); const old = new Date(Date.now() - 3 * 86400000); fs.utimesSync(temp, old, old);
    const before = disk(), result = readAppIdleSettings();
    expect(result.effective).toBeNull();
    expect(result.state).not.toBe('ok');
    expect(JSON.stringify(result)).not.toContain('CANARY');
    expect(chatIdleSettings.store.peekLoaded?.()).toBeUndefined(); expect(disk()).toEqual(before);
  });
  it('uses established host-cache evidence consistently when primary bytes change, without another getter', () => {
    write({ idleTimeoutMinutes: 15 }); chatIdleSettings.getSettings();
    write({ idleTimeoutMinutes: 60 }); const before = disk();
    const getter = vi.spyOn(chatIdleSettings, 'getSettings');
    expect(readAppIdleSettings()).toEqual({ stored: 15, effective: 15, source: 'app', state: 'ok' });
    expect(getter).not.toHaveBeenCalled(); expect(disk()).toEqual(before);
  });
  it('keeps valid own overrides independent of an unreadable host; invalid own values never silently inherit', () => {
    const host = { stored: null, effective: null, source: 'uncertain', state: 'uncertain' } as const;
    expect(readAgentIdleSettings('never', host)).toEqual({ stored: 'never', effective: 0, source: 'agent', state: 'ok' });
    expect(readAgentIdleSettings(45.4, host)).toEqual({ stored: 45.4, effective: 45, source: 'agent', state: 'ok' });
    expect(readAgentIdleSettings('inherit', host)).toEqual({ ...host, stored: 'inherit' });
    for (const value of [0, -1, null, false, { secret: 'CANARY' }]) {
      const result = readAgentIdleSettings(value, { stored: 30, effective: 30, source: 'app', state: 'ok' });
      expect(result.state).toBe('unavailable'); expect(result.effective).toBeNull(); expect(JSON.stringify(result)).not.toContain('CANARY');
    }
  });
});
