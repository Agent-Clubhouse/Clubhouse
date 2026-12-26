import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RemoteProjectDefaults } from '../../shared/remote-project-management';
import * as settings from './agent-settings-service';
import { saveProjectUserDefaults } from './config-provenance-service';
import { readRemoteProjectDefaults, saveRemoteProjectDefaults, validateRemoteDefaultsPatch } from './project-maintenance';

vi.mock('./agent-settings-service', () => ({
  readProjectAgentDefaults: vi.fn(), readLaunchWrapper: vi.fn(), readMcpCatalog: vi.fn(),
  readDefaultMcps: vi.fn(), readWrapperCatalogSnapshot: vi.fn(),
  writeLaunchWrapper: vi.fn(), writeMcpCatalog: vi.fn(), writeDefaultMcps: vi.fn(), writeWrapperCatalogSnapshot: vi.fn(),
}));
vi.mock('./config-provenance-service', () => ({ saveProjectUserDefaults: vi.fn() }));

const project = 'receiving-project';
const baseline: RemoteProjectDefaults = {
  agentDefaults: { helperAuto: 'off' },
  wrapper: {
    binary: 'launch', separator: '--', orchestratorMap: { codex: { subcommand: 'run' } },
    refreshCommandId: 'refresh', contributingPluginId: 'tools',
  },
  catalog: [{ id: 'live', name: 'Current', description: 'New' }],
  catalogSnapshot: {
    lastSeenAt: '2025-01-01T00:00:00.000Z',
    lastSeenCatalog: [{ id: 'retired', name: 'Previous', description: 'Removed' }],
  },
  defaultMcps: ['existing'],
};

describe('readRemoteProjectDefaults', () => {
  it('uses the project readers and redacts only the wrapper environment without changing stored settings', async () => {
    const stored = { ...baseline.wrapper, env: { PRIVATE: 'local only' } };
    vi.mocked(settings.readProjectAgentDefaults).mockResolvedValue(baseline.agentDefaults);
    vi.mocked(settings.readLaunchWrapper).mockResolvedValue(stored);
    vi.mocked(settings.readMcpCatalog).mockResolvedValue(baseline.catalog);
    vi.mocked(settings.readDefaultMcps).mockResolvedValue(baseline.defaultMcps);
    vi.mocked(settings.readWrapperCatalogSnapshot).mockResolvedValue(baseline.catalogSnapshot);
    expect(await readRemoteProjectDefaults(project)).toStrictEqual(baseline);
    expect(stored.env).toEqual({ PRIVATE: 'local only' });
    expect(settings.readProjectAgentDefaults).toHaveBeenCalledExactlyOnceWith(project, { strict: true });
    expect(settings.readLaunchWrapper).toHaveBeenCalledExactlyOnceWith(project, { strict: true });
    expect(settings.readMcpCatalog).toHaveBeenCalledExactlyOnceWith(project);
    expect(settings.readDefaultMcps).toHaveBeenCalledExactlyOnceWith(project, { strict: true });
    expect(settings.readWrapperCatalogSnapshot).toHaveBeenCalledExactlyOnceWith(project);
  });

  it('represents an absent wrapper and snapshot as null', async () => {
    vi.mocked(settings.readProjectAgentDefaults).mockResolvedValue({});
    vi.mocked(settings.readMcpCatalog).mockResolvedValue([]);
    vi.mocked(settings.readDefaultMcps).mockResolvedValue([]);
    expect(await readRemoteProjectDefaults(project)).toStrictEqual({
      agentDefaults: {}, wrapper: null, catalog: [], defaultMcps: [], catalogSnapshot: null,
    });
  });

  it('propagates strict read errors', async () => {
    const error = new Error('settings unreadable');
    vi.mocked(settings.readLaunchWrapper).mockRejectedValue(error);
    await expect(readRemoteProjectDefaults(project)).rejects.toBe(error);
  });
});

describe('validateRemoteDefaultsPatch', () => {
  const validate = (patch: unknown) => validateRemoteDefaultsPatch(patch, baseline);

  it.each([{ value: null }, { value: 'text' }, { value: [] }])('rejects $value at both object levels', ({ value }) => {
    expect(() => validate(value)).toThrow('Give changed project defaults as an object.');
    expect(() => validate({ agentDefaults: value })).toThrow('Agent defaults must be an object.');
  });

  it('rejects unknown top-level keys even alongside a valid change', () => {
    expect(() => validate({ defaultMcps: [], wrapper: null })).toThrow('Unknown project default setting.');
  });

  it.each([
    { sourceControlProvider: 'github', helperAuto: 'off', commandPrefix: 'env MODE=dev' },
    { sourceControlProvider: 'azure-devops', commandPrefix: '' },
    { sourceControlProvider: null, helperAuto: null, commandPrefix: null, freeAgentMode: null },
  ])('accepts editable defaults and clears %j', agentDefaults => {
    expect(() => validate({ agentDefaults })).not.toThrow();
  });

  it.each([
    ['sourceControlProvider', 'off'], ['helperAuto', 'github'], ['commandPrefix', 12],
    ['freeAgentMode', false], ['instructions', null],
  ])('refuses an unsupported %s setting', (key, value) => {
    const agentDefaults = { commandPrefix: '', [key]: value };
    expect(() => validate({ agentDefaults })).toThrow(`The project settings page cannot edit ${key}.`);
  });

  it('applies the shell metacharacter check to command prefixes', () => {
    expect(() => validate({ agentDefaults: { commandPrefix: 'env A=1; echo' } }))
      .toThrow('commandPrefix contains disallowed shell metacharacters');
  });

  it('allows unique ids from the catalog, previous snapshot and existing defaults together', () => {
    expect(() => validate({ defaultMcps: ['retired', 'live', 'existing'] })).not.toThrow();
    expect(() => validateRemoteDefaultsPatch({ defaultMcps: ['live'] }, { ...baseline, catalogSnapshot: null })).not.toThrow();
  });

  it.each([
    { defaultMcps: null }, { defaultMcps: 'live' },
    { defaultMcps: ['live', 'missing'] }, { defaultMcps: ['existing', 'existing'] },
  ])('rejects invalid MCP selections %j', patch => {
    expect(() => validate(patch)).toThrow('Choose MCP IDs from the receiving project catalog.');
  });

  it('rejects non-string ids even if present in malformed stored defaults', () => {
    const malformed = { ...baseline, defaultMcps: [42] } as unknown as RemoteProjectDefaults;
    expect(() => validateRemoteDefaultsPatch({ defaultMcps: [42] }, malformed))
      .toThrow('Choose MCP IDs from the receiving project catalog.');
  });

  it.each(['removeWrapper', 'acknowledgeCatalog'])('requires a boolean for %s', key => {
    expect(() => validate({ [key]: 0 })).toThrow(`${key} must be a boolean.`);
  });

  it.each([{ acknowledgeCatalog: false }, { defaultMcps: [] }, { agentDefaults: {} }])(
    'refuses wrapper removal combined with %j', additional => {
      expect(() => validate({ removeWrapper: true, ...additional })).toThrow('Remove the wrapper separately from other changes.');
    },
  );
});

describe('saveRemoteProjectDefaults', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('validates the whole patch before writing anything', async () => {
    await expect(saveRemoteProjectDefaults(project, {
      agentDefaults: { helperAuto: 'off' }, defaultMcps: ['missing'], acknowledgeCatalog: true,
    }, baseline)).rejects.toThrow('Choose MCP IDs');
    for (const write of [saveProjectUserDefaults, settings.writeDefaultMcps, settings.writeWrapperCatalogSnapshot,
      settings.writeLaunchWrapper, settings.writeMcpCatalog]) {
      expect(write).not.toHaveBeenCalled();
    }
  });

  it('saves only changed defaults and acknowledges the current catalog with an ISO timestamp', async () => {
    const now = '2026-08-15T10:20:30.456Z';
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(now));
    const agentDefaults = { sourceControlProvider: 'github' };
    await saveRemoteProjectDefaults(project, { agentDefaults, defaultMcps: ['live'], acknowledgeCatalog: true }, baseline);
    expect(saveProjectUserDefaults).toHaveBeenCalledExactlyOnceWith(project, agentDefaults);
    expect(settings.writeDefaultMcps).toHaveBeenCalledExactlyOnceWith(project, ['live']);
    expect(settings.writeWrapperCatalogSnapshot).toHaveBeenCalledExactlyOnceWith(project, {
      lastSeenCatalog: baseline.catalog, lastSeenAt: now,
    });
    expect(settings.writeLaunchWrapper).not.toHaveBeenCalled();
    expect(settings.writeMcpCatalog).not.toHaveBeenCalled();
  });

  it('writes an empty MCP selection without acting on false flags', async () => {
    await saveRemoteProjectDefaults(project, { defaultMcps: [], acknowledgeCatalog: false, removeWrapper: false }, baseline);
    expect(settings.writeDefaultMcps).toHaveBeenCalledExactlyOnceWith(project, []);
    expect(saveProjectUserDefaults).not.toHaveBeenCalled();
    expect(settings.writeWrapperCatalogSnapshot).not.toHaveBeenCalled();
    expect(settings.writeLaunchWrapper).not.toHaveBeenCalled();
    expect(settings.writeMcpCatalog).not.toHaveBeenCalled();
  });

  it('clears the wrapper, catalog, MCP defaults and snapshot together', async () => {
    await saveRemoteProjectDefaults(project, { removeWrapper: true }, baseline);
    expect(settings.writeLaunchWrapper).toHaveBeenCalledExactlyOnceWith(project, undefined);
    expect(settings.writeMcpCatalog).toHaveBeenCalledExactlyOnceWith(project, []);
    expect(settings.writeDefaultMcps).toHaveBeenCalledExactlyOnceWith(project, []);
    expect(settings.writeWrapperCatalogSnapshot).toHaveBeenCalledExactlyOnceWith(project, undefined);
    expect(saveProjectUserDefaults).not.toHaveBeenCalled();
  });

  it('does not acknowledge a catalog after an earlier writer fails', async () => {
    const error = new Error('cannot save');
    vi.mocked(settings.writeDefaultMcps).mockRejectedValue(error);
    await expect(saveRemoteProjectDefaults(project, { defaultMcps: ['live'], acknowledgeCatalog: true }, baseline))
      .rejects.toBe(error);
    expect(settings.writeWrapperCatalogSnapshot).not.toHaveBeenCalled();
  });
});
