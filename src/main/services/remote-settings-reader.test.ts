import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  read: vi.fn(async () => ({ targets: [{ model: 'model', source: 'agent' }] })),
  list: vi.fn(async () => ({ sections: [{ section: 'agent', keys: ['agent.cli.model'] }] })),
}));
vi.mock('./agent-config-reader', () => ({ resolveAgentConfigTarget: async () => ({ agent: { id: 'target', token: 'NEVER-SPREAD' }, project: { path: '/host/project' } }) }));
vi.mock('./settings-read-service', () => ({
  readSettings: h.read, listSettings: h.list, SettingsReadError: class extends Error { constructor(readonly code: string, message: string) { super(message); } },
}));
import { readRemoteSettings } from './remote-settings-reader';

beforeEach(() => vi.clearAllMocks());
describe('read-only remote settings scope (#3656)', () => {
  it('uses the existing settings reader as the selected agent, with no expanded scope or config spreading', async () => {
    const result = await readRemoteSettings('target', 'read_settings', { select: ['agent.cli.model'], detail: true });
    expect(h.read).toHaveBeenCalledWith({ scope: 'own', agentId: 'target', projectPath: '/host/project' }, {
      select: ['agent.cli.model'], detail: true, limit: undefined, cursor: undefined,
    });
    expect(JSON.stringify(result)).not.toContain('NEVER-SPREAD');
    await readRemoteSettings('target', 'list_settings', {});
    expect(h.list).toHaveBeenCalledWith({ scope: 'own', agentId: 'target', projectPath: '/host/project' });
  });

  it('passes version 1 to the same local discovery service and refuses unknown versions', async () => {
    await readRemoteSettings('target', 'list_settings', { schema_version: 1 });
    expect(h.list).toHaveBeenCalledWith({ scope: 'own', agentId: 'target', projectPath: '/host/project' }, 1);
    h.list.mockClear();
    for (const schema_version of [0, 2, '1', null]) await expect(readRemoteSettings('target', 'list_settings', { schema_version })).rejects.toThrow('Unsupported');
    expect(h.list).not.toHaveBeenCalled();
  });
  it.each([{ agentIds: ['other'] }, { project: '/other' }, { allAgents: true }, { allProjects: true }, { value: 'write' }, { select: [1] }, { detail: 'yes' }])('refuses scope expansion, invalid reads or write arguments: %j', async (args) => {
    await expect(readRemoteSettings('target', 'read_settings', { select: ['agent.cli.model'], ...args })).rejects.toThrow();
    expect(h.read).not.toHaveBeenCalled();
  });
});

it('forwards versioned reads through the same scoped service and rejects version/scope expansion', async () => {
  await readRemoteSettings('target', 'read_settings', { select: ['agent.cli'], schema_version: 1 });
  expect(h.read).toHaveBeenCalledWith({ scope: 'own', agentId: 'target', projectPath: '/host/project' }, expect.objectContaining({ schemaVersion: 1, select: ['agent.cli'] }));
  h.read.mockClear();
  for (const args of [{ schema_version: 2 }, { schema_version: 1, all_agents: true }]) await expect(readRemoteSettings('target', 'read_settings', { select: ['agent.cli'], ...args })).rejects.toThrow();
  expect(h.read).not.toHaveBeenCalled();
});

it('preserves unavailable idle results from the receiving service without fallback or broader reads', async () => {
  const response = { schema_version: 1, total: 1, targets: [{ target: 'agent', id: 'target', settings: {
    'agent.idle.idle_sleep': { effective: null, source: 'uncertain', semantics: { kind: 'uncertain', provider_facts: 'not-reported' } },
  } }] };
  h.read.mockResolvedValueOnce(response as never);
  expect(await readRemoteSettings('target', 'read_settings', { select: ['agent.idle'], schema_version: 1 })).toEqual(response);
  expect(h.read).toHaveBeenCalledTimes(1);
});

it('forwards selected project source-control reads with no app fallback or broader scope', async () => {
  await readRemoteSettings('target', 'read_settings', { select: ['project.defaults.source_control_provider'], schema_version: 1 });
  expect(h.read).toHaveBeenCalledWith({ scope: 'own', agentId: 'target', projectPath: '/host/project' }, expect.objectContaining({ select: ['project.defaults.source_control_provider'], schemaVersion: 1 }));
});

it('forwards only configured MCP ID selections and preserves unknown evidence without a catalog fallback', async () => {
  const response = { schema_version: 1, total: 1, targets: [{ target: 'agent', id: 'target', settings: {
    'agent.mcp.mcp_ids': { effective: null, source: 'uncertain', semantics: { kind: 'uncertain', provider_facts: 'not-reported' } },
  } }] };
  h.read.mockResolvedValueOnce(response as never);
  expect(await readRemoteSettings('target', 'read_settings', { select: ['agent.mcp'], schema_version: 1 })).toEqual(response);
  expect(h.read).toHaveBeenCalledWith({ scope: 'own', agentId: 'target', projectPath: '/host/project' }, expect.objectContaining({ select: ['agent.mcp'], schemaVersion: 1 }));
});

it('preserves null uncertain helper-cap evidence through the same scoped host service', async () => {
  const response = { schema_version: 1, total: 1, targets: [{ target: 'app', settings: {
    'app.defaults.global_helper_cap': { effective: null, source: 'uncertain', semantics: { kind: 'uncertain', provider_facts: 'not-reported' } },
  } }] };
  h.read.mockResolvedValueOnce(response as never);
  expect(await readRemoteSettings('target', 'read_settings', { select: ['app.defaults.global_helper_cap'], schema_version: 1 })).toEqual(response);
  expect(h.read).toHaveBeenCalledTimes(1);
});

it('delegates the existing Chat default gate with unchanged receiving-host scope', async () => {
  const response = { schema_version: 1, total: 1, targets: [{ target: 'app', settings: {
    'app.defaults.chat_enabled': { effective: null, source: 'uncertain', semantics: { kind: 'uncertain', provider_facts: 'not-reported' } },
  } }] };
  h.read.mockResolvedValueOnce(response as never);
  expect(await readRemoteSettings('target', 'read_settings', { select: ['app.defaults.chat_enabled'], schema_version: 1 })).toEqual(response);
  expect(h.read).toHaveBeenCalledWith({ scope: 'own', agentId: 'target', projectPath: '/host/project' }, expect.objectContaining({ select: ['app.defaults.chat_enabled'], schemaVersion: 1 }));
});
