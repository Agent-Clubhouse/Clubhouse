import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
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
import {
  getSettings,
  saveSettings,
  autoDetectDefaults,
  resolveHookServerEnabled,
  isHookServerEnabled,
  setHookServerEnabled,
  updateSettingsChecked,
  LastAvailableCliError,
  setAntigravityPreviewOptOut,
  isAntigravityHeldOff,
} from './orchestrator-settings';

describe('orchestrator-settings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetAllSettingsStoresForTests();
  });

  describe('getSettings', () => {
    it('returns defaults when no file exists', async () => {
      vi.mocked(fs.readFileSync).mockImplementation(() => { throw new Error('ENOENT'); });
      const result = getSettings();
      expect(result).toEqual({ enabled: ['claude-code'] });
    });

    it('returns saved settings from file', async () => {
      vi.mocked(fs.readFileSync).mockReturnValue(
        JSON.stringify({ enabled: ['claude-code', 'copilot'] }),
      );
      const result = getSettings();
      expect(result.enabled).toEqual(['claude-code', 'copilot']);
    });

    it('returns defaults on corrupt JSON', async () => {
      vi.mocked(fs.readFileSync).mockReturnValue('{{invalid');
      vi.mocked(fs.existsSync).mockReturnValue(true);
      const result = getSettings();
      expect(result).toEqual({ enabled: ['claude-code'] });
    });

    it('merges partial settings with defaults', async () => {
      vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ enabled: [] }));
      const result = getSettings();
      expect(result.enabled).toEqual([]);
    });

    it('handles empty enabled array', async () => {
      vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ enabled: [] }));
      const result = getSettings();
      expect(result.enabled).toEqual([]);
    });

    it('reads from the correct file path', async () => {
      vi.mocked(fs.readFileSync).mockImplementation(() => { throw new Error('ENOENT'); });
      getSettings();
      expect(vi.mocked(fs.readFileSync)).toHaveBeenCalledWith(
        path.join('/tmp/test-app', 'orchestrator-settings.json'),
        'utf-8',
      );
    });
  });

  describe('saveSettings', () => {
    it('writes settings as JSON', async () => {
      await saveSettings({ enabled: ['claude-code', 'copilot'] });
      expect(vi.mocked(fs.promises.writeFile)).toHaveBeenCalledWith(
        expect.stringContaining('orchestrator-settings.json'),
        expect.any(String),
        'utf-8',
      );
      const written = JSON.parse(vi.mocked(fs.promises.writeFile).mock.calls[0][1] as string);
      expect(written.enabled).toEqual(['claude-code', 'copilot']);
    });

    it('round-trips: saved settings can be read back', async () => {
      const settings = { enabled: ['provider-a', 'provider-b'] };
      await saveSettings(settings);
      const written = vi.mocked(fs.promises.writeFile).mock.calls[0][1] as string;
      vi.mocked(fs.readFileSync).mockReturnValue(written);
      expect(getSettings()).toEqual(settings);
    });

    it('can save empty enabled list', async () => {
      await saveSettings({ enabled: [] });
      const written = JSON.parse(vi.mocked(fs.promises.writeFile).mock.calls[0][1] as string);
      expect(written.enabled).toEqual([]);
    });
  });

  describe('hook server preferences', () => {
    describe('resolveHookServerEnabled (default resolution)', () => {
      it('defaults claude-code ON when no explicit preference', () => {
        expect(resolveHookServerEnabled({ enabled: [] }, 'claude-code')).toBe(true);
      });

      it('defaults every other orchestrator OFF when no explicit preference', () => {
        expect(resolveHookServerEnabled({ enabled: [] }, 'copilot-cli')).toBe(false);
        expect(resolveHookServerEnabled({ enabled: [] }, 'codex-cli')).toBe(false);
        expect(resolveHookServerEnabled({ enabled: [] }, 'future-orchestrator')).toBe(false);
      });

      it('honours an explicit preference over the default', () => {
        const settings = { enabled: [], hookServerEnabled: { 'claude-code': false, 'copilot-cli': true } };
        expect(resolveHookServerEnabled(settings, 'claude-code')).toBe(false);
        expect(resolveHookServerEnabled(settings, 'copilot-cli')).toBe(true);
      });
    });

    describe('isHookServerEnabled (from persisted store)', () => {
      it('reads the default when nothing is persisted', () => {
        vi.mocked(fs.readFileSync).mockImplementation(() => { throw new Error('ENOENT'); });
        expect(isHookServerEnabled('claude-code')).toBe(true);
        expect(isHookServerEnabled('copilot-cli')).toBe(false);
      });

      it('reads an explicit persisted preference', () => {
        vi.mocked(fs.readFileSync).mockReturnValue(
          JSON.stringify({ enabled: ['claude-code', 'copilot-cli'], hookServerEnabled: { 'copilot-cli': true } }),
        );
        expect(isHookServerEnabled('copilot-cli')).toBe(true);
      });
    });

    describe('setHookServerEnabled (merge, no clobber)', () => {
      it('persists a preference without clobbering enabled / other prefs', async () => {
        vi.mocked(fs.readFileSync).mockReturnValue(
          JSON.stringify({ enabled: ['claude-code', 'copilot-cli'], hookServerEnabled: { 'claude-code': true } }),
        );
        const updated = await setHookServerEnabled('copilot-cli', true);
        expect(updated.enabled).toEqual(['claude-code', 'copilot-cli']);
        expect(updated.hookServerEnabled).toEqual({ 'claude-code': true, 'copilot-cli': true });

        const written = JSON.parse(vi.mocked(fs.promises.writeFile).mock.calls[0][1] as string);
        expect(written.enabled).toEqual(['claude-code', 'copilot-cli']);
        expect(written.hookServerEnabled).toEqual({ 'claude-code': true, 'copilot-cli': true });
      });
    });

    it('saving enabled via merge does not lose a previously-saved hook preference', async () => {
      // Seed disk with a hook preference, then simulate the renderer saving just `enabled`.
      vi.mocked(fs.readFileSync).mockReturnValue(
        JSON.stringify({ enabled: ['claude-code'], hookServerEnabled: { 'copilot-cli': true } }),
      );
      // The app-handler does updateSettings((cur) => ({ ...cur, ...partial })); mirror that here.
      const { updateSettings } = await import('./orchestrator-settings');
      const updated = await updateSettings((cur) => ({ ...cur, enabled: ['claude-code', 'copilot-cli'] }));
      expect(updated.hookServerEnabled).toEqual({ 'copilot-cli': true });
      expect(updated.enabled).toEqual(['claude-code', 'copilot-cli']);
    });
  });

  describe('autoDetectDefaults', () => {
    function makeProvider(id: string, available: boolean) {
      return {
        id,
        checkAvailability: vi.fn(async () => ({ available })),
      };
    }

    it('enables all available providers on fresh install', async () => {
      // No settings file on disk
      vi.mocked(fs.existsSync).mockReturnValue(false);
      vi.mocked(fs.readFileSync).mockImplementation(() => { throw new Error('ENOENT'); });

      await autoDetectDefaults([
        makeProvider('claude-code', true),
        makeProvider('copilot-cli', true),
        makeProvider('codex-cli', false),
      ]);

      const written = JSON.parse(vi.mocked(fs.promises.writeFile).mock.calls[0][1] as string);
      expect(written.enabled).toEqual(['claude-code', 'copilot-cli']);
      expect(written.autoDetected).toBe(true);
    });

    it('enables only the single available provider on fresh install', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      vi.mocked(fs.readFileSync).mockImplementation(() => { throw new Error('ENOENT'); });

      await autoDetectDefaults([
        makeProvider('claude-code', false),
        makeProvider('copilot-cli', true),
        makeProvider('codex-cli', false),
      ]);

      const written = JSON.parse(vi.mocked(fs.promises.writeFile).mock.calls[0][1] as string);
      expect(written.enabled).toEqual(['copilot-cli']);
      expect(written.autoDetected).toBe(true);
    });

    it('never enables or probes an experimental provider, even when it is the only one available', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      vi.mocked(fs.readFileSync).mockImplementation(() => { throw new Error('ENOENT'); });
      const antigravity = makeProvider('antigravity-cli', true);

      await autoDetectDefaults([
        makeProvider('claude-code', false),
        makeProvider('copilot-cli', false),
        makeProvider('codex-cli', false),
        antigravity,
      ]);

      const written = JSON.parse(vi.mocked(fs.promises.writeFile).mock.calls[0][1] as string);
      expect(written.enabled).toEqual(['claude-code']);
      expect(antigravity.checkAvailability).not.toHaveBeenCalled();
    });

    it('enables existing providers exactly as before when Antigravity is registered too', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      vi.mocked(fs.readFileSync).mockImplementation(() => { throw new Error('ENOENT'); });

      await autoDetectDefaults([
        makeProvider('claude-code', true),
        makeProvider('copilot-cli', true),
        makeProvider('codex-cli', false),
        makeProvider('antigravity-cli', true),
      ]);

      const written = JSON.parse(vi.mocked(fs.promises.writeFile).mock.calls[0][1] as string);
      expect(written.enabled).toEqual(['claude-code', 'copilot-cli']);
    });

    it('falls back to claude-code when no providers are found', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      vi.mocked(fs.readFileSync).mockImplementation(() => { throw new Error('ENOENT'); });

      await autoDetectDefaults([
        makeProvider('claude-code', false),
        makeProvider('copilot-cli', false),
        makeProvider('codex-cli', false),
      ]);

      const written = JSON.parse(vi.mocked(fs.promises.writeFile).mock.calls[0][1] as string);
      expect(written.enabled).toEqual(['claude-code']);
      expect(written.autoDetected).toBe(true);
    });

    it('preserves existing settings file and stamps autoDetected flag', async () => {
      // Settings file exists on disk
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue(
        JSON.stringify({ enabled: ['claude-code'] }),
      );

      const providers = [
        makeProvider('claude-code', true),
        makeProvider('copilot-cli', true),
      ];
      await autoDetectDefaults(providers);

      // Should NOT have probed providers
      expect(providers[0].checkAvailability).not.toHaveBeenCalled();
      expect(providers[1].checkAvailability).not.toHaveBeenCalled();

      // Should have saved with the original enabled list plus autoDetected flag
      const written = JSON.parse(vi.mocked(fs.promises.writeFile).mock.calls[0][1] as string);
      expect(written.enabled).toEqual(['claude-code']);
      expect(written.autoDetected).toBe(true);
    });

    it('does not re-run when autoDetected is already true', async () => {
      vi.mocked(fs.readFileSync).mockReturnValue(
        JSON.stringify({ enabled: ['claude-code'], autoDetected: true }),
      );

      await autoDetectDefaults([makeProvider('copilot-cli', true)]);

      // Should not write anything
      expect(vi.mocked(fs.promises.writeFile)).not.toHaveBeenCalled();
    });

    it('handles provider checkAvailability throwing', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      vi.mocked(fs.readFileSync).mockImplementation(() => { throw new Error('ENOENT'); });

      const throwingProvider = {
        id: 'broken',
        checkAvailability: vi.fn(async () => { throw new Error('crash'); }),
      };

      await autoDetectDefaults([
        makeProvider('claude-code', true),
        throwingProvider,
      ]);

      const written = JSON.parse(vi.mocked(fs.promises.writeFile).mock.calls[0][1] as string);
      expect(written.enabled).toEqual(['claude-code']);
      expect(written.autoDetected).toBe(true);
    });
  });

  describe('updateSettingsChecked (#4140)', () => {
    const saved = (value: unknown) => vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(value));
    const installed = (...ids: string[]) => vi.fn(async (id: string) => ids.includes(id));

    it('refuses turning off the last installed CLI and saves nothing', async () => {
      saved({ enabled: ['claude-code', 'codex-cli'], hookServerEnabled: { 'claude-code': true }, autoDetected: true });
      await expect(updateSettingsChecked({ enabled: ['codex-cli'] }, installed('claude-code'))).rejects.toBeInstanceOf(LastAvailableCliError);
      await expect(updateSettingsChecked({ enabled: [] }, installed('claude-code'))).rejects.toThrow('At least one installed CLI must stay turned on.');
      expect(vi.mocked(fs.promises.writeFile)).not.toHaveBeenCalled();
      expect(getSettings()).toEqual({ enabled: ['claude-code', 'codex-cli'], hookServerEnabled: { 'claude-code': true }, autoDetected: true });
    });

    it('allows turning off a CLI that is not installed, even the only one', async () => {
      saved({ enabled: ['codex-cli'], autoDetected: true });
      await updateSettingsChecked({ enabled: [] }, installed('claude-code'));
      expect(getSettings().enabled).toEqual([]);
    });

    it('allows a change that keeps an installed CLI on, and merges sibling fields', async () => {
      saved({ enabled: ['claude-code', 'codex-cli'], hookServerEnabled: { 'claude-code': true }, autoDetected: true });
      await updateSettingsChecked({ enabled: ['codex-cli'] }, installed('codex-cli'));
      expect(getSettings()).toEqual({ enabled: ['codex-cli'], hookServerEnabled: { 'claude-code': true }, autoDetected: true });
    });

    it('treats a failed probe as not installed and skips probes when nothing is turned off', async () => {
      saved({ enabled: ['claude-code'], autoDetected: true });
      const probe = vi.fn(async () => { throw new Error('probe failed'); });
      await updateSettingsChecked({ enabled: ['claude-code', 'codex-cli'] }, probe);
      expect(probe).not.toHaveBeenCalled();
      await updateSettingsChecked({ enabled: ['codex-cli'] }, probe);
      expect(getSettings().enabled).toEqual(['codex-cli']);
    });

    it('rejects an enabled value that is not a list of ids', async () => {
      saved({ enabled: ['claude-code'], autoDetected: true });
      await expect(updateSettingsChecked({ enabled: 'claude-code' as unknown as string[] }, installed('claude-code'))).rejects.toThrow('enabled must be a list of CLI ids');
      expect(getSettings().enabled).toEqual(['claude-code']);
    });
  });

  describe('Antigravity CLI saved off in preview (v1.0)', () => {
    const saved = (value: unknown) => vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(value));
    const installed = vi.fn(async () => true);
    afterEach(() => setAntigravityPreviewOptOut(false));

    it('counts as off while held, even with its old toggle on, and changes nothing on disk', () => {
      setAntigravityPreviewOptOut(true);
      saved({ enabled: ['claude-code', 'antigravity-cli'] });
      expect(isAntigravityHeldOff()).toBe(true);
      expect(getSettings().enabled).toEqual(['claude-code']);
      expect(vi.mocked(fs.promises.writeFile)).not.toHaveBeenCalled();
    });

    it('turning it on again in Agents & CLIs records the fresh opt-in and lifts the hold', async () => {
      setAntigravityPreviewOptOut(true);
      saved({ enabled: ['claude-code', 'antigravity-cli'] });
      await updateSettingsChecked({ enabled: ['claude-code', 'antigravity-cli'] }, installed);
      expect(isAntigravityHeldOff()).toBe(false);
      expect(getSettings()).toMatchObject({ enabled: ['claude-code', 'antigravity-cli'], antigravityTurnedOnAgain: true });
    });

    it('another save while held does not lift the hold', async () => {
      setAntigravityPreviewOptOut(true);
      saved({ enabled: ['claude-code', 'antigravity-cli'] });
      await updateSettingsChecked({ enabled: ['claude-code', 'codex-cli'] }, installed);
      expect(isAntigravityHeldOff()).toBe(true);
      expect(getSettings()).not.toHaveProperty('antigravityTurnedOnAgain');
    });

    it('without a preview opt-out the toggle works as saved and no marker is written', async () => {
      saved({ enabled: ['claude-code', 'antigravity-cli'] });
      expect(isAntigravityHeldOff()).toBe(false);
      expect(getSettings().enabled).toEqual(['claude-code', 'antigravity-cli']);
      await updateSettingsChecked({ enabled: ['claude-code', 'antigravity-cli'] }, installed);
      expect(getSettings()).not.toHaveProperty('antigravityTurnedOnAgain');
    });
  });
});
