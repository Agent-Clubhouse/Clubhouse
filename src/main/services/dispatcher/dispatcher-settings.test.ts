import { app } from 'electron';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../../test/temp-dir';
import type { DisplayReceipt } from '../display-settings';
import * as flags from '../experimental-settings';
import { resetAllSettingsStoresForTests, setSettingsStoreAuditor } from '../settings-store';
import {
  dispatcherEnablement, getSettings, isDispatcherEnabled, readDispatcherEnablementForDisplay, updateSettings,
} from './dispatcher-settings';

let dir: string;
let settings: string;
let experimental: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-settings-'));
  settings = path.join(dir, 'dispatcher-settings.json');
  experimental = path.join(dir, 'experimental-settings.json');
  vi.spyOn(app, 'getPath').mockReturnValue(dir);
  resetAllSettingsStoresForTests();
});

afterEach(() => {
  setSettingsStoreAuditor(null);
  removeTestTempDirSync(dir);
});

const switchInput = { field: 'Host Dispatcher switch', source: 'primary', observedAt: expect.any(Number) };
const flagInput = { field: 'Host dispatcher flag', source: 'primary', observedAt: expect.any(Number) };

it.each([
  { saved: true, flag: false, enabled: true, reason: null },
  { saved: false, flag: true, enabled: false, reason: 'switch_off' },
  { saved: undefined, flag: false, enabled: false, reason: 'experimental_off' },
  { saved: undefined, flag: undefined, enabled: true, reason: null },
])('resolves switch $saved and retired flag $flag for display and services', ({ saved, flag, enabled, reason }) => {
  if (saved !== undefined) fs.writeFileSync(settings, JSON.stringify({ enabled: saved }));
  if (flag !== undefined) fs.writeFileSync(experimental, JSON.stringify({ dispatcher: flag }));
  const readFlag = vi.spyOn(flags, 'readGraduatedFlagForDisplay');
  const inputs = saved === undefined ? [switchInput, flagInput] : [switchInput];
  expect(readDispatcherEnablementForDisplay()).toEqual({
    enabled: { state: 'ok', value: enabled, inputs },
    reason: { state: 'ok', value: reason, inputs },
  });
  expect(readFlag).toHaveBeenCalledTimes(saved === undefined ? 1 : 0);
  expect(dispatcherEnablement()).toEqual({ enabled, savedOn: enabled, reason });
  expect(isDispatcherEnabled()).toBe(enabled);
});

it.each(['{', '{"enabled":"false"}'])('withholds both fields for an invalid switch file %s', raw => {
  fs.writeFileSync(settings, raw);
  const readFlag = vi.spyOn(flags, 'readGraduatedFlagForDisplay');
  const unknown = { state: 'unavailable', inputs: [switchInput] };
  expect(readDispatcherEnablementForDisplay()).toEqual({ enabled: unknown, reason: unknown });
  expect(readFlag).not.toHaveBeenCalled();
  expect(fs.readdirSync(dir)).toEqual(['dispatcher-settings.json']);
});

it('fails closed on an unreadable flags file unless the switch overrides it', () => {
  fs.writeFileSync(experimental, '{');
  const unknown = { state: 'unavailable', inputs: [switchInput, flagInput] };
  expect(readDispatcherEnablementForDisplay()).toEqual({ enabled: unknown, reason: unknown });
  expect(isDispatcherEnabled()).toBe(false);
  resetAllSettingsStoresForTests();
  fs.writeFileSync(settings, '{"enabled":true}');
  expect(isDispatcherEnabled()).toBe(true);
  expect(readDispatcherEnablementForDisplay().enabled).toMatchObject({ state: 'ok', value: true });
});

it('ignores unrelated edits and observation time but rechecks values and fails closed on errors', () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100);
  const receipts: DisplayReceipt[] = [];
  fs.writeFileSync(settings, '{"enabled":true}');
  readDispatcherEnablementForDisplay({ receipts });
  expect(receipts).toHaveLength(1);
  clock.mockReturnValue(200);
  fs.writeFileSync(settings, '{"enabled":true,"behavior":"light"}');
  expect(receipts[0].current()).toBe(true);
  fs.writeFileSync(settings, '{"enabled":false}');
  expect(receipts[0].current()).toBe(false);
  vi.spyOn(app, 'getPath').mockImplementation(() => { throw new Error('host unavailable'); });
  expect(receipts[0].current()).toBe(false);
});

it('invalidates a primary receipt when an equal value starts coming from the host cache', () => {
  fs.writeFileSync(settings, '{"enabled":true}');
  const receipts: DisplayReceipt[] = [];
  readDispatcherEnablementForDisplay({ receipts });
  getSettings();
  expect(receipts[0].current()).toBe(false);
  fs.writeFileSync(settings, '{"enabled":false}');
  expect(readDispatcherEnablementForDisplay().enabled).toEqual({
    state: 'ok', value: true, inputs: [{ ...switchInput, source: 'host-cache' }],
  });
});

it('rolls back failed saves in both views and audits only the successful retry', async () => {
  const audit = vi.fn();
  setSettingsStoreAuditor(audit);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(new Error('disk full'));
  fs.writeFileSync(settings, '{"enabled":true}');
  const disable = () => updateSettings(current => ({ ...current, enabled: false }));
  await expect(disable()).rejects.toThrow('disk full');
  expect(getSettings().enabled).toBe(true);
  expect(readDispatcherEnablementForDisplay().enabled).toMatchObject({ state: 'ok', value: true });
  expect(audit).not.toHaveBeenCalled();
  await disable();
  expect(audit).toHaveBeenCalledWith({ key: 'dispatcher', before: { enabled: true }, after: { enabled: false } });
  expect(JSON.parse(fs.readFileSync(settings, 'utf8'))).toEqual({ enabled: false });
});
