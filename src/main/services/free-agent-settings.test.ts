import { app } from 'electron';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import {
  accessForNewAgent, agentAccess, getDefaultAccess, getPermissionMode, getSettings, quickAgentAccess,
  readAgentAccessForDisplay, saveSettings, setDefaultAccess, withSavedAccess,
} from './free-agent-settings';
import { resetAllSettingsStoresForTests, setSettingsStoreAuditor } from './settings-store';

let dir: string;
let file: string;
const project = path.resolve('project');
const legacy = { defaultMode: 'skip-all', projectOverrides: { [project]: 'auto' } } as const;

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'access-')));
  file = path.join(dir, 'free-agent-settings.json');
  vi.spyOn(app, 'getPath').mockReturnValue(dir);
});

afterEach(() => {
  setSettingsStoreAuditor(null);
  resetAllSettingsStoresForTests();
  vi.restoreAllMocks();
  removeTestTempDirSync(dir);
});

describe('free agent settings', () => {
  it('separates the retired default from the starting access of a new agent', () => {
    expect(getPermissionMode(project)).toBe('skip-all');
    expect(getDefaultAccess()).toBe('ask');
    expect(fs.existsSync(file)).toBe(false);
  });

  it('requires a project path to select an override', async () => {
    await saveSettings({ defaultMode: 'auto', projectOverrides: { '': 'skip-all' } });
    expect(getPermissionMode('')).toBe('auto');
  });

  it('persists a new default without replacing legacy modes and records the access audit', async () => {
    const previous = { ...legacy, defaultAccess: 'auto' } as const;
    await saveSettings(previous);
    const audit = vi.fn();
    setSettingsStoreAuditor(audit);
    await setDefaultAccess('plan');
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toStrictEqual({ ...legacy, defaultAccess: 'plan' });
    expect(audit).toHaveBeenCalledWith({
      key: 'free_agent', keys: ['defaultMode', 'defaultAccess'], before: previous, after: { ...legacy, defaultAccess: 'plan' },
    });
    resetAllSettingsStoresForTests();
    expect(getDefaultAccess()).toBe('plan');
    expect(getPermissionMode(project)).toBe('auto');
  });

  it('falls back for an invalid stored level and rejects an invalid update before writing', async () => {
    const raw = JSON.stringify({ defaultAccess: 'retired' });
    fs.writeFileSync(file, raw);
    expect(getDefaultAccess()).toBe('ask');
    await expect(setDefaultAccess('bypass' as never)).rejects.toThrow('Unknown access level: bypass');
    expect(getSettings().defaultAccess).toBe('retired');
    expect(fs.readFileSync(file, 'utf8')).toBe(raw);
  });

  it('passes the commit precondition through to the store', async () => {
    await expect(setDefaultAccess('full_access', {
      prepare: async () => {},
      check: () => { throw new Error('stale'); },
    })).rejects.toThrow('stale');
    expect(getDefaultAccess()).toBe('ask');
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe('agent access selection', () => {
  it('gives explicit requests precedence and reconciles legacy toggles with the app default', async () => {
    await saveSettings({ ...legacy, defaultAccess: 'auto_edit' });
    expect(accessForNewAgent({ access: 'full_access', freeAgentMode: false })).toBe('full_access');
    expect(accessForNewAgent({ access: 'bypass' })).toBe('auto_edit');
    expect(accessForNewAgent({ freeAgentMode: false })).toBe('auto_edit');
    expect(accessForNewAgent({ freeAgentMode: true }, project)).toBe('auto');
    expect(accessForNewAgent({ freeAgentMode: true })).toBe('full_access');
    await setDefaultAccess('full_access');
    expect(accessForNewAgent({})).toBe('full_access');
    expect(accessForNewAgent({ freeAgentMode: true }, project)).toBe('full_access');
    expect(accessForNewAgent({ freeAgentMode: false })).toBe('ask');
  });

  it('migrates saved agents using their project mode, independently of the new-agent default', async () => {
    await saveSettings({ ...legacy, defaultAccess: 'plan' });
    expect(agentAccess(undefined, project)).toBe('ask');
    expect(agentAccess({ freeAgentMode: true }, project)).toBe('auto');
    expect(agentAccess({ access: 'auto', freeAgentMode: false }, project)).toBe('ask');
  });

  it('uses quick defaults when specified and otherwise inherits the parent', async () => {
    await saveSettings(legacy);
    const parent = { access: 'plan' };
    expect(quickAgentAccess(parent, project)).toBe('plan');
    expect(quickAgentAccess({ ...parent, quickAgentDefaults: { access: 'full_access' } }, project)).toBe('full_access');
    expect(quickAgentAccess({ ...parent, quickAgentDefaults: { freeAgentMode: true } }, project)).toBe('auto');
    for (const quickAgentDefaults of [{}, { access: 'bypass' }]) {
      expect(quickAgentAccess({ freeAgentMode: true, quickAgentDefaults }, project)).toBe('auto');
    }
  });

  it('fills in renderer access while preserving unrelated fields and the original record', async () => {
    await saveSettings(legacy);
    const record = { name: 'A', freeAgentMode: true, quickAgentDefaults: { freeAgentMode: false, model: 'local' } };
    expect(withSavedAccess(record, project)).toStrictEqual({
      name: 'A', freeAgentMode: true, access: 'auto',
      quickAgentDefaults: { freeAgentMode: false, access: 'ask', model: 'local' },
    });
    expect(record).not.toHaveProperty('access');
    expect(record.quickAgentDefaults).not.toHaveProperty('access');
  });

  it('leaves unset quick access alone and resolves legacy or invalid quick settings in the parent project', async () => {
    await saveSettings(legacy);
    const parent = { freeAgentMode: true };
    expect(withSavedAccess({ ...parent, quickAgentDefaults: {} }, project).quickAgentDefaults).toStrictEqual({});
    const enabled = { freeAgentMode: false, quickAgentDefaults: { freeAgentMode: true } };
    expect(withSavedAccess(enabled, project).quickAgentDefaults).toMatchObject({ access: 'auto' });
    const invalid = { ...parent, quickAgentDefaults: { access: 'retired' as never } };
    expect(withSavedAccess(invalid, project).quickAgentDefaults).toMatchObject({ access: 'auto' });
  });
});

describe('readAgentAccessForDisplay', () => {
  const agent = { field: 'Agent Access', source: 'agent', observedAt: expect.any(Number) };
  const primary = { field: 'Host legacy access default', source: 'primary', observedAt: expect.any(Number) };

  it('needs only the agent when its fields agree, even with unreadable host settings', () => {
    fs.writeFileSync(file, '{');
    expect(readAgentAccessForDisplay({ access: 'auto', freeAgentMode: true }, project)).toEqual({
      state: 'ok', value: 'auto', policySource: 'agent_access', inputs: [agent],
    });
    expect(readAgentAccessForDisplay({}, project)).toEqual({
      state: 'ok', value: 'ask', policySource: 'app_default', inputs: [agent],
    });
    expect(readAgentAccessForDisplay({ access: 'plan', freeAgentMode: false }, project)).toEqual({
      state: 'ok', value: 'plan', policySource: 'agent_access', inputs: [agent],
    });
    expect(app.getPath).not.toHaveBeenCalled();
    expect(readAgentAccessForDisplay({ freeAgentMode: true }, project)).toEqual({
      state: 'unavailable', inputs: [agent, primary],
    });
  });

  it('rejects malformed agent fields before consulting host settings', () => {
    for (const record of [{ access: 'skip-all' }, { access: null }, { freeAgentMode: 'true' }, { freeAgentMode: 0 }]) {
      expect(readAgentAccessForDisplay(record, project)).toEqual({ state: 'unavailable', inputs: [agent] });
    }
  });

  it('uses app policy for legacy on when no own project override applies, without warming the store', () => {
    const record = { access: 'plan', freeAgentMode: true };
    const appPolicy = { state: 'ok', policySource: 'app_default', inputs: [agent, primary] };
    expect(readAgentAccessForDisplay(record, project)).toEqual({ ...appPolicy, value: 'full_access' });
    fs.writeFileSync(file, JSON.stringify({ defaultMode: 'auto', projectOverrides: {} }));
    // This key is inherited from Object.prototype, never an override in the file.
    expect(readAgentAccessForDisplay(record, 'constructor')).toEqual({ ...appPolicy, value: 'auto' });
  });

  it('selects the project override from disk and then the loaded snapshot when available', () => {
    fs.writeFileSync(file, JSON.stringify(legacy));
    const record = { freeAgentMode: true };
    const selection = { state: 'ok', value: 'auto', policySource: 'project_default' };
    expect(readAgentAccessForDisplay(record, project)).toEqual({ ...selection, inputs: [agent, primary] });
    getSettings();
    fs.writeFileSync(file, '{}');
    expect(readAgentAccessForDisplay(record, project)).toEqual({
      ...selection, inputs: [agent, { ...primary, source: 'host-cache' }],
    });
  });

  it('does not present malformed overrides or unknown modes as a default', () => {
    for (const raw of [
      { projectOverrides: [] }, { projectOverrides: null }, { projectOverrides: 'auto' },
      { defaultMode: 'unknown' }, { defaultMode: 'auto', projectOverrides: { [project]: null } },
    ]) {
      fs.writeFileSync(file, JSON.stringify(raw));
      expect(readAgentAccessForDisplay({ freeAgentMode: true }, project)).toEqual({
        state: 'unavailable', inputs: [agent, primary],
      });
    }
  });
});
