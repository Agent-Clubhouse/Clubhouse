import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
const fixture = vi.hoisted(() => ({ root: '', denyPath: false }));
vi.mock('fs', async original => {
  const actual = await original<typeof import('fs')>();
  return { ...actual, openSync: vi.fn(actual.openSync), readSync: vi.fn(actual.readSync) };
});
vi.mock('electron', () => ({ app: { getPath: (key: string) => { if (fixture.denyPath || key !== 'userData') throw new Error('unexpected root'); return fixture.root; } } }));
import { captureRemoteNotificationSettings } from './remote-notification-settings-source';
import { NOTIFICATION_SETTINGS_FILENAME, NOTIFICATION_SETTINGS_DEFAULTS, NOTIFICATION_SNAPSHOT_LIMITS, isRemoteNotificationSnapshot } from '../../shared/remote-notification-settings';
let root: string;
let originalRead: typeof fs.readSync;
const file = () => path.join(fixture.root, NOTIFICATION_SETTINGS_FILENAME);
beforeEach(async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  originalRead = actual.readSync;
  vi.mocked(fs.openSync).mockReset().mockImplementation(actual.openSync);
  vi.mocked(fs.readSync).mockReset().mockImplementation(actual.readSync);
  fixture.denyPath = false;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'notification-snapshot-')); fixture.root = root; });
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });

describe('fixed passive notification primary', () => {
  it('uses exact local defaults without creating a primary, directory or backup', () => {
    const source = captureRemoteNotificationSettings();
    expect(isRemoteNotificationSnapshot(source.value)).toBe(true);
    expect(source.value).toMatchObject({ state: 'available', primary: 'missing' });
    if (source.value.state !== 'available') throw new Error('fixture unavailable');
    for (const [key, value] of Object.entries(NOTIFICATION_SETTINGS_DEFAULTS)) expect(source.value.fields[key as keyof typeof NOTIFICATION_SETTINGS_DEFAULTS]).toEqual({ stored: null, effective: value, source: 'default' });
    expect(source.current()).toBe(true); expect(fs.readdirSync(root)).toEqual([]);
    fixture.root = path.join(root, 'does-not-exist');
    expect(captureRemoteNotificationSettings().value).toEqual({ version: 1, state: 'unavailable', reason: 'unreadable' });
    expect(fs.readdirSync(root)).toEqual([]);
  });
  it('reads saved/partial values without normalizing the primary or returning unrelated data', () => {
    const body = JSON.stringify({ enabled: false, playSound: false, privateKey: 'PRIVATE_SENTINEL' }); fs.writeFileSync(file(), body);
    const before = fs.statSync(file(), { bigint: true }), source = captureRemoteNotificationSettings();
    expect(source.value).toMatchObject({ fields: { enabled: { stored: false, effective: false, source: 'saved' }, permissionNeeded: { stored: null, effective: true, source: 'default' } } });
    expect(JSON.stringify(source.value)).not.toContain('PRIVATE_SENTINEL'); expect(source.current()).toBe(true);
    const after = fs.statSync(file(), { bigint: true });
    expect([after.ino, after.mtimeNs, after.ctimeNs, after.size]).toEqual([before.ino, before.mtimeNs, before.ctimeNs, before.size]);
    expect(fs.readFileSync(file(), 'utf8')).toBe(body); expect(fs.readdirSync(root)).toEqual([NOTIFICATION_SETTINGS_FILENAME]);
  });
  it.each([
    ['{ PRIVATE_BROKEN', 'invalid'], ['{"enabled":"no"}', 'invalid'], ['[]', 'invalid'],
    ['{"version":2,"enabled":false}', 'unsupported_version'], ['x'.repeat(NOTIFICATION_SNAPSHOT_LIMITS.primaryBytes + 1), 'too_large'],
  ])('reports a bounded unavailable primary without repair (%#)', (body, reason) => {
    fs.writeFileSync(file(), body);
    const source = captureRemoteNotificationSettings();
    expect(source.value).toEqual({ version: 1, state: 'unavailable', reason });
    expect(isRemoteNotificationSnapshot(source.value)).toBe(true); expect(JSON.stringify(source.value)).not.toContain('PRIVATE');
    expect(fs.readFileSync(file(), 'utf8')).toBe(body); expect(fs.readdirSync(root)).toEqual([NOTIFICATION_SETTINGS_FILENAME]);
  });
  it.each([Buffer.from('\ufeff{"enabled":false}'), Buffer.from([0xff, 0xfe])])('does not normalize malformed encoding into apparently saved values (%#)', bytes => {
    fs.writeFileSync(file(), bytes);
    expect(captureRemoteNotificationSettings().value).toEqual({ version: 1, state: 'unavailable', reason: 'invalid' });
    expect(fs.readFileSync(file())).toEqual(bytes);
  });
  it.each(['content', 'replacement', 'missing-created', 'root', 'root-replaced'])('retires the original publication witness after %s drift', kind => {
    if (kind !== 'missing-created') fs.writeFileSync(file(), '{"enabled":true}');
    const source = captureRemoteNotificationSettings(); expect(source.current()).toBe(true);
    if (kind === 'root') fixture.root = path.join(root, 'another-root');
    else if (kind === 'root-replaced') { fs.renameSync(root, `${root}-old`); fs.mkdirSync(root); }
    else if (kind === 'replacement') { fs.writeFileSync(`${file()}.new`, '{"enabled":true}'); fs.renameSync(`${file()}.new`, file()); }
    else fs.writeFileSync(file(), '{"enabled":false}');
    expect(source.current()).toBe(false);
    if (kind === 'root') fixture.root = root;
    else if (kind === 'root-replaced') { fs.rmSync(root, { recursive: true }); fs.renameSync(`${root}-old`, root); }
    else fs.writeFileSync(file(), '{"enabled":true}');
    expect(source.current()).toBe(false);
  });
  it('bounds data-root failures and never resurrects an already retired root witness', () => {
    const source = captureRemoteNotificationSettings(); expect(source.current()).toBe(true);
    fixture.denyPath = true;
    expect(source.current()).toBe(false);
    expect(captureRemoteNotificationSettings().value).toEqual({ version: 1, state: 'unavailable', reason: 'unreadable' });
    fixture.denyPath = false; expect(source.current()).toBe(false); expect(fs.readdirSync(root)).toEqual([]);
  });
  it('fails closed on a denied open without creating a fallback or exposing native errors', () => {
    fs.writeFileSync(file(), '{"enabled":true}');
    vi.mocked(fs.openSync).mockImplementationOnce(() => { throw new Error('PRIVATE_EACCES'); });
    const source = captureRemoteNotificationSettings();
    expect(source.value).toEqual({ version: 1, state: 'unavailable', reason: 'unreadable' }); expect(source.current()).toBe(false);
    expect(fs.readdirSync(root)).toEqual([NOTIFICATION_SETTINGS_FILENAME]);
  });
  it.skipIf(process.platform === 'win32')('refuses directories and symlinks instead of reading an unrelated primary', () => {
    fs.mkdirSync(file()); expect(captureRemoteNotificationSettings().value).toMatchObject({ state: 'unavailable', reason: 'unreadable' }); fs.rmdirSync(file());
    const elsewhere = path.join(root, 'elsewhere'); fs.writeFileSync(elsewhere, '{"enabled":false}');
    fs.symlinkSync(elsewhere, file());
    expect(captureRemoteNotificationSettings().value).toMatchObject({ state: 'unavailable', reason: 'unreadable' });
    expect(fs.readFileSync(elsewhere, 'utf8')).toBe('{"enabled":false}');
  });
  it('rejects content changes during a descriptor read before projecting any field', () => {
    fs.writeFileSync(file(), '{"enabled":true}');
    let changed = false;
    vi.mocked(fs.readSync).mockImplementation((...args: Parameters<typeof fs.readSync>) => {
      const result = originalRead(...args);
      if (!changed) { changed = true; fs.writeFileSync(file(), '{"enabled":false}'); }
      return result;
    });
    expect(captureRemoteNotificationSettings().value).toMatchObject({ state: 'unavailable', reason: 'unreadable' });
  });
});
