import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as os from 'os';
import * as path from 'path';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/test-app' },
}));

vi.mock('fs', async () => {
  const { atomicFsPromises } = await import('../../../test/atomic-fs-mock');
  const writeFile = vi.fn(async () => {});
  return {
    existsSync: vi.fn(() => false),
    readFileSync: vi.fn(() => { throw new Error('ENOENT'); }),
    promises: {
      ...atomicFsPromises(writeFile),
      writeFile,
    },
  };
});

import * as fs from 'fs';
import { resetAllSettingsStoresForTests } from './settings-store';
import { getSettings, saveSettings } from './annex-settings';

describe('annex-settings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetAllSettingsStoresForTests();
  });

  describe('getSettings', () => {
    it('returns defaults when no file exists', async () => {
      vi.mocked(fs.readFileSync).mockImplementation(() => { throw new Error('ENOENT'); });
      const result = getSettings();
      expect(result.enableServer).toBe(false);
      expect(result.enableClient).toBe(false);
      expect(result.deviceName).toBe(`Clubhouse on ${os.hostname()}`);
    });

    it('returns saved settings from file', async () => {
      vi.mocked(fs.readFileSync).mockReturnValue(
        JSON.stringify({ enableServer: true, enableClient: true, deviceName: 'My Device' }),
      );
      const result = getSettings();
      expect(result.enableServer).toBe(true);
      expect(result.enableClient).toBe(true);
      expect(result.deviceName).toBe('My Device');
    });

    it('returns defaults on corrupt JSON', async () => {
      vi.mocked(fs.readFileSync).mockReturnValue('{{invalid');
      vi.mocked(fs.existsSync).mockReturnValue(true);
      const result = getSettings();
      expect(result.enableServer).toBe(false);
      expect(result.enableClient).toBe(false);
      expect(result.deviceName).toBe(`Clubhouse on ${os.hostname()}`);
    });

    it('merges partial settings with defaults', async () => {
      vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ enableServer: true }));
      const result = getSettings();
      expect(result.enableServer).toBe(true);
      expect(result.enableClient).toBe(false);
      expect(result.deviceName).toBe(`Clubhouse on ${os.hostname()}`);
    });

    it('preserves custom device name when only toggles change', async () => {
      vi.mocked(fs.readFileSync).mockReturnValue(
        JSON.stringify({ deviceName: 'Custom Name' }),
      );
      const result = getSettings();
      expect(result.enableServer).toBe(false);
      expect(result.enableClient).toBe(false);
      expect(result.deviceName).toBe('Custom Name');
    });

    it('reads from the correct file path', async () => {
      vi.mocked(fs.readFileSync).mockImplementation(() => { throw new Error('ENOENT'); });
      getSettings();
      expect(vi.mocked(fs.readFileSync)).toHaveBeenCalledWith(
        path.join('/tmp/test-app', 'annex-settings.json'),
        'utf-8',
      );
    });
  });

  describe('saveSettings', () => {
    it('loads older settings with loopback off and persists each mode across a reload', async () => {
      const older = { enableServer: true, enableClient: true, deviceName: 'Existing computer', reachableAs: 'studio.local' };
      vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(older));
      expect(getSettings()).toMatchObject({ ...older, loopbackOnly: false });
      for (const loopbackOnly of [true, false]) {
        await saveSettings({ ...getSettings(), loopbackOnly });
        const written = vi.mocked(fs.promises.writeFile).mock.calls.at(-1)![1] as string;
        resetAllSettingsStoresForTests();
        vi.mocked(fs.readFileSync).mockReturnValue(written);
        expect(getSettings()).toMatchObject({ ...older, loopbackOnly });
      }
    });

    it('writes settings as JSON', async () => {
      await saveSettings({ enableServer: true, enableClient: true, deviceName: 'Test Device' });
      expect(vi.mocked(fs.promises.writeFile)).toHaveBeenCalledWith(
        expect.stringContaining('annex-settings.json'),
        expect.any(String),
        'utf-8',
      );
      const written = JSON.parse(vi.mocked(fs.promises.writeFile).mock.calls[0][1] as string);
      expect(written.enableServer).toBe(true);
      expect(written.enableClient).toBe(true);
      expect(written.deviceName).toBe('Test Device');
    });

    it('round-trips: saved settings can be read back', async () => {
      const settings = { enableServer: true, enableClient: true, deviceName: 'Round Trip Device' };
      await saveSettings(settings);
      const written = vi.mocked(fs.promises.writeFile).mock.calls[0][1] as string;
      vi.mocked(fs.readFileSync).mockReturnValue(written);
      expect(getSettings()).toEqual(settings);
    });

    it('can disable annex', async () => {
      await saveSettings({ enableServer: false, enableClient: false, deviceName: 'My Device' });
      const written = JSON.parse(vi.mocked(fs.promises.writeFile).mock.calls[0][1] as string);
      expect(written.enableServer).toBe(false);
      expect(written.enableClient).toBe(false);
    });
  });

  describe('legacy migration', () => {
    it('migrates legacy enabled: true to enableServer and enableClient', async () => {
      vi.mocked(fs.readFileSync).mockReturnValue(
        JSON.stringify({ enabled: true, deviceName: 'Legacy Device' }),
      );
      const result = getSettings();
      expect(result.enableServer).toBe(true);
      expect(result.enableClient).toBe(true);
      expect(result.enabled).toBeUndefined();
      expect(result.deviceName).toBe('Legacy Device');
    });

    it('migrates legacy enabled: false to enableServer: false and enableClient: false', async () => {
      vi.mocked(fs.readFileSync).mockReturnValue(
        JSON.stringify({ enabled: false, deviceName: 'Legacy Off' }),
      );
      const result = getSettings();
      expect(result.enableServer).toBe(false);
      expect(result.enableClient).toBe(false);
      expect(result.enabled).toBeUndefined();
    });

    it('enabled field always overrides enableServer/enableClient when present', async () => {
      // When legacy `enabled` is present, it takes precedence and is then stripped
      vi.mocked(fs.readFileSync).mockReturnValue(
        JSON.stringify({ enabled: true, enableServer: false, enableClient: true }),
      );
      const result = getSettings();
      expect(result.enableServer).toBe(true);
      expect(result.enableClient).toBe(true);
      expect(result.enabled).toBeUndefined();
    });

    it('strips enabled field on save even if passed', async () => {
      await saveSettings({ enabled: true, enableServer: true, enableClient: false, deviceName: 'Strip Test' } as any);
      const written = JSON.parse(vi.mocked(fs.promises.writeFile).mock.calls[0][1] as string);
      expect(written.enabled).toBeUndefined();
      // enabled: true overrides both to true during migration
      expect(written.enableServer).toBe(true);
      expect(written.enableClient).toBe(true);
    });

    it('can enable server without client', async () => {
      vi.mocked(fs.readFileSync).mockReturnValue(
        JSON.stringify({ enableServer: true, enableClient: false }),
      );
      const result = getSettings();
      expect(result.enableServer).toBe(true);
      expect(result.enableClient).toBe(false);
    });

    it('can enable client without server', async () => {
      vi.mocked(fs.readFileSync).mockReturnValue(
        JSON.stringify({ enableServer: false, enableClient: true }),
      );
      const result = getSettings();
      expect(result.enableServer).toBe(false);
      expect(result.enableClient).toBe(true);
    });

    it('round-trips new settings with both toggles correctly', async () => {
      const settings = { enableServer: true, enableClient: false, deviceName: 'Split Config' };
      await saveSettings(settings);
      const written = vi.mocked(fs.promises.writeFile).mock.calls[0][1] as string;
      vi.mocked(fs.readFileSync).mockReturnValue(written);
      const result = getSettings();
      expect(result.enableServer).toBe(true);
      expect(result.enableClient).toBe(false);
      expect(result.deviceName).toBe('Split Config');
    });
  });
});

describe('passive Annex status settings (#3961)', () => {
  beforeEach(() => { resetAllSettingsStoresForTests(); vi.clearAllMocks(); });
  it('does not cold-load, sweep temp files or back up unreadable settings', async () => {
    const { peekStatusSettings } = await import('./annex-settings');
    vi.mocked(fs.readFileSync).mockReturnValue('{unreadable');
    expect(peekStatusSettings()).toBeNull();
    expect(fs.readFileSync).not.toHaveBeenCalled();
    expect(fs.existsSync).not.toHaveBeenCalled();
    expect(fs.promises.writeFile).not.toHaveBeenCalled();
  });
  it('reads already-loaded settings without another filesystem operation', async () => {
    const { peekStatusSettings } = await import('./annex-settings');
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ enableServer: true, alias: 'Studio' }));
    getSettings();
    vi.clearAllMocks();
    expect(peekStatusSettings()).toMatchObject({ enableServer: true, alias: 'Studio' });
    expect(fs.readFileSync).not.toHaveBeenCalled();
    expect(fs.existsSync).not.toHaveBeenCalled();
    expect(fs.promises.writeFile).not.toHaveBeenCalled();
  });
});

describe('opt-in sharedQuotaPools setting (#5935)', () => {
  const peerA = Array(32).fill('aa').join(':');
  const peerB = Array(32).fill('bb').join(':');

  beforeEach(() => {
    resetAllSettingsStoresForTests();
    vi.clearAllMocks();
  });

  it('defaults to empty/off and never auto-merges peers', async () => {
    const { getSharedQuotaPools, sharedQuotaPeersForProvider } = await import('./annex-settings');
    vi.mocked(fs.readFileSync).mockImplementation(() => { throw new Error('ENOENT'); });
    expect(getSharedQuotaPools()).toEqual({});
    expect(sharedQuotaPeersForProvider('claude-code')).toEqual([]);
  });

  it('normalizes fingerprints, deduplicates providers, and drops invalid entries', async () => {
    const { getSharedQuotaPools, sharedQuotaPeersForProvider } = await import('./annex-settings');
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({
      enableServer: true,
      enableClient: true,
      sharedQuotaPools: {
        [peerA.toUpperCase()]: ['codex-cli', 'claude-code', 'claude-code', 'bad@email.com', '__proto__'],
        'not-a-fingerprint': ['claude-code'],
        [peerB]: [],
      },
    }));
    expect(getSharedQuotaPools()).toEqual({ [peerA]: ['claude-code', 'codex-cli'] });
    expect(sharedQuotaPeersForProvider('claude-code')).toEqual([peerA]);
    expect(sharedQuotaPeersForProvider('antigravity-cli')).toEqual([]);
  });

  it('toggles per-peer/per-provider opt-in cleanly and omits empty map on save', async () => {
    const { getSharedQuotaPools, setSharedQuotaPool, sharedQuotaPeersForProvider } = await import('./annex-settings');
    vi.mocked(fs.readFileSync).mockImplementation(() => { throw new Error('ENOENT'); });
    await setSharedQuotaPool(peerA.toUpperCase(), 'claude-code', true);
    expect(getSharedQuotaPools()).toEqual({ [peerA]: ['claude-code'] });
    expect(sharedQuotaPeersForProvider('claude-code')).toEqual([peerA]);
    await setSharedQuotaPool(peerA, 'claude-code', false);
    expect(getSharedQuotaPools()).toEqual({});
    const lastWritten = JSON.parse(vi.mocked(fs.promises.writeFile).mock.calls[vi.mocked(fs.promises.writeFile).mock.calls.length - 1][1] as string);
    expect(lastWritten.sharedQuotaPools).toBeUndefined();
    await expect(setSharedQuotaPool('invalid-fp', 'claude-code', true)).rejects.toThrow('Invalid machine fingerprint');
    await expect(setSharedQuotaPool(peerA, 'user@example.com', true)).rejects.toThrow('Invalid quota provider');
  });
});
