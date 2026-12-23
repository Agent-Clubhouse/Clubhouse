import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../../test/temp-dir';

const h = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', async (original) => {
  const actual = await original<typeof import('electron')>();
  return { ...actual, app: { ...actual.app, getPath: () => h.dir } };
});
vi.mock('../log-service', () => ({ appLog: vi.fn() }));

import { resetAllSettingsStoresForTests } from '../settings-store';
import { isScribeEnabled, setScribeEnabled } from './scribe-settings';

const file = () => path.join(h.dir, 'scribe-settings.json');

beforeEach(() => {
  h.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scribe-settings-'));
  resetAllSettingsStoresForTests();
});
afterEach(() => {
  resetAllSettingsStoresForTests();
  removeTestTempDirSync(h.dir);
});

it('is on until it is turned off', async () => {
  expect(isScribeEnabled()).toBe(true);
  await setScribeEnabled(false);
  expect(isScribeEnabled()).toBe(false);
  resetAllSettingsStoresForTests();
  expect(isScribeEnabled()).toBe(false);
});

it('keeps a switch saved by the first version, and writes back what it doesn\'t use', async () => {
  const saved = { enabled: false, maxStorageMb: 200, judge: { enabled: true } };
  fs.writeFileSync(file(), JSON.stringify(saved));
  expect(isScribeEnabled()).toBe(false);
  await setScribeEnabled(true);
  expect(JSON.parse(fs.readFileSync(file(), 'utf8'))).toMatchObject({ ...saved, enabled: true });
});
