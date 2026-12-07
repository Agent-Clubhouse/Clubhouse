/**
 * Setup status against the real settings store: a write that fails is rolled
 * back, so choosing again writes it (#5068).
 */
import * as fs from 'fs';
import * as path from 'path';
import { app } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../experimental-settings', () => ({ getSettings: () => ({}) }));
vi.mock('../../window-chrome', () => ({ newChromeEnabled: () => true }));
vi.mock('../helper-routing', () => ({ resolveAutoLevel: vi.fn() }));
vi.mock('../headless-prompt', () => ({ runHeadlessPrompt: vi.fn() }));

import { resetAllSettingsStoresForTests } from '../settings-store';
import { _resetDispatcherSetupForTesting, getDispatcherSetup, noteDispatcherOrigin, saveDispatcherSetupStatus } from './dispatcher-setup';

const FILE = 'dispatcher-settings.json';
const file = () => path.join(app.getPath('userData'), FILE);
const saved = () => JSON.parse(fs.readFileSync(file(), 'utf-8'));

/** The next write of the settings fails as a full disk would. */
function failNextWrite(): void {
  const rename = fs.promises.rename.bind(fs.promises);
  const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
    if (path.basename(String(to)) !== FILE) return rename(from, to);
    spy.mockRestore();
    throw Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' });
  });
}

const forget = () => {
  resetAllSettingsStoresForTests();
  _resetDispatcherSetupForTesting();
  fs.rmSync(file(), { force: true });
};

beforeEach(() => {
  fs.mkdirSync(app.getPath('userData'), { recursive: true });
  forget();
  noteDispatcherOrigin(true);
});
afterEach(() => {
  vi.restoreAllMocks();
  forget();
});

describe('a failed save of the setup status (#5068)', () => {
  it('writes Set up later when it is chosen again, from pending', async () => {
    failNextWrite();
    await expect(saveDispatcherSetupStatus('later')).rejects.toThrow('ENOSPC');
    const shown = getDispatcherSetup();
    expect(await saveDispatcherSetupStatus('later')).toBe(true);
    expect(saved().setup).toEqual({ status: 'later', upgrade: true });
    expect(shown).toEqual({ status: 'pending', upgrade: true });
  });

  it('writes Hide when it is pressed again', async () => {
    await saveDispatcherSetupStatus('later');
    failNextWrite();
    await expect(saveDispatcherSetupStatus('done')).rejects.toThrow('ENOSPC');
    const shown = getDispatcherSetup();
    expect(await saveDispatcherSetupStatus('done')).toBe(true);
    expect(saved().setup).toEqual({ status: 'done', upgrade: true });
    // After the failure the offer was still there to press again, as on disk.
    expect(shown).toEqual({ status: 'later', upgrade: true });
  });
});
