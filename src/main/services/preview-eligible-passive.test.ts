import { removeTestTempDirSync } from '../../../test/temp-dir';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
const fixture = vi.hoisted(() => ({ root: '', packaged: true, version: '1.0.0' }));
vi.mock('electron', () => ({ app: { getPath: () => fixture.root, getVersion: () => fixture.version, get isPackaged() { return fixture.packaged; } } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
import { isPreviewEligible, readPreviewEligibility } from './preview-eligible';
import * as updates from './update-settings';
import { resetAllSettingsStoresForTests } from './settings-store';
import * as experimental from './experimental-settings';
import { getTelemetrySettings, readLegacyExportGate } from '../telemetry/settings';
import { persist } from '../telemetry/persist';
const file = () => path.join(fixture.root, 'update-settings.json');
const put = (value: unknown) => fs.writeFileSync(file(), JSON.stringify(value));
const disk = () => Object.fromEntries(fs.readdirSync(fixture.root).sort().map(name => {
  const target = path.join(fixture.root, name), stat = fs.statSync(target, { bigint: true });
  return [name, { inode: String(stat.ino), modified: String(stat.mtimeNs), bytes: fs.readFileSync(target).toString('base64') }];
}));
beforeEach(() => {
  fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'passive-preview-')); fixture.packaged = true; fixture.version = '1.0.0';
  resetAllSettingsStoresForTests();
});
afterEach(() => { resetAllSettingsStoresForTests(); vi.restoreAllMocks(); removeTestTempDirSync(fixture.root); });

describe('passive Preview eligibility (#4277)', () => {
  it.each([{}, { previewChannel: false }, { previewChannel: true }])('keeps a readable cold preference compatible with the local reader: %j', raw => {
    put(raw); const before = disk(), answer = isPreviewEligible();
    expect(disk()).toEqual(before);
    expect(answer).toBe(updates.getSettings().previewChannel);
  });

  it.each([
    [undefined, undefined, false], [{}, {}, false],
    [{ previewChannel: false }, { previewChannel: true }, false],
    [{ previewChannel: true }, { previewChannel: false }, true],
    [{ previewChannel: true }, undefined, true],
  ])('keeps warm local-cache answers for readable/missing primary drift: %j -> %j', (initial, next, expected) => {
    if (initial !== undefined) put(initial);
    const local = updates.getSettings().previewChannel;
    if (next !== undefined) put(next); else if (fs.existsSync(file())) fs.unlinkSync(file());
    const before = disk(); expect(isPreviewEligible()).toBe(local); expect(isPreviewEligible()).toBe(expected); expect(disk()).toEqual(before);
  });

  it.each(['corrupt', 'missing', 'backup-only', 'invalid-opt-in'] as const)('does not load, recover, sweep or write cold %s evidence, including indirect gates', kind => {
    if (kind === 'corrupt') fs.writeFileSync(file(), '{broken');
    if (kind === 'invalid-opt-in') put({ previewChannel: 'yes' });
    if (kind === 'backup-only') fs.writeFileSync(file() + '.bak', '{"previewChannel":true}');
    fs.writeFileSync(path.join(fixture.root, 'experimental-settings.json'), '{"goobers":true,"copilotLegacyAcp":true,"telemetry":true}');
    const temp = path.join(fixture.root, `.update-settings.json.tmp-${process.pid + 100000}-1`);
    fs.writeFileSync(temp, 'keep'); const old = new Date(Date.now() - 3 * 86400000); fs.utimesSync(temp, old, old);
    const before = disk(), local = vi.spyOn(updates, 'getSettings'), recovery = vi.spyOn(persist, 'recovery');
    expect(readPreviewEligibility()).toBeUndefined(); expect(isPreviewEligible()).toBe(false);
    expect(experimental.getSettings().goobers).toBeUndefined();
    expect(readLegacyExportGate().previewEligible).toBe(false); getTelemetrySettings();
    expect(local).not.toHaveBeenCalled(); expect(recovery).not.toHaveBeenCalled(); expect(disk()).toEqual(before);
  });

  it('keeps readable large bookkeeping compatible without exporting it or changing the file', () => {
    put({ previewChannel: true, lastCheckError: 'x'.repeat(128 * 1024) }); const before = disk();
    expect(isPreviewEligible()).toBe(true); expect(disk()).toEqual(before);
    expect(isPreviewEligible()).toBe(updates.getSettings().previewChannel);
  });

  it('does not warm the ordinary cache from a passive answer', () => {
    put({ previewChannel: false }); expect(isPreviewEligible()).toBe(false);
    put({ previewChannel: true }); expect(updates.getSettings().previewChannel).toBe(true);
  });

  it.each([
    [true, '1.0.0', false, false], [true, '1.0.0', true, true],
    [true, '1.0.0-beta.1', false, true], [true, '1.0.0-beta.1', true, true],
    [false, '1.0.0', false, true], [false, '1.0.0', true, true],
  ] as const)('keeps warm build/channel compatibility: packaged=%s version=%s opt-in=%s', (packaged, version, previewChannel, expected) => {
    fixture.packaged = packaged; fixture.version = version;
    put({ previewChannel }); updates.getSettings(); const before = disk();
    expect(isPreviewEligible()).toBe(expected); expect(disk()).toEqual(before);
  });

  it('never trusts a now unreadable source, even after an eligible warm cache', () => {
    put({ previewChannel: true }); updates.getSettings(); fs.writeFileSync(file(), '{broken'); const before = disk();
    expect(readPreviewEligibility()).toBeUndefined(); expect(isPreviewEligible()).toBe(false); expect(disk()).toEqual(before);
  });

  it('keeps local unreadable-file preservation and explicit saves intact', async () => {
    fs.writeFileSync(file(), '{broken'); vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(isPreviewEligible()).toBe(false); expect(fs.existsSync(file() + '.unreadable')).toBe(false);
    const local = updates.getSettings(); expect(local.previewChannel).toBe(false);
    expect(fs.readFileSync(file() + '.unreadable', 'utf8')).toBe('{broken');
    await updates.saveSettings({ ...local, previewChannel: true });
    expect(JSON.parse(fs.readFileSync(file(), 'utf8')).previewChannel).toBe(true); expect(isPreviewEligible()).toBe(true);
  });
});
