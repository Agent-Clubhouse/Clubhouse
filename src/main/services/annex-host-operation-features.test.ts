import { describe, expect, it, vi } from 'vitest';
import { IPC } from '../../shared/ipc-channels';
import { LAUNCH_CATALOG_LIMITS } from '../../shared/remote-agent-launch-catalog';
import { CHECKPOINT_LIMITS } from '../../shared/remote-checkpoint-operation';
import { MANAGED_PARTS_LIMITS } from '../../shared/remote-managed-parts';
import { createHostOperationFeatures } from './annex-host-operation-features';
import { HostOperationError } from './annex-host-operations';
import { ManagedPayloadStaging } from './managed-payload-staging';

// Stop at the individual host boundaries. Keep parsing, limits, error types and staging real.
const hosts = vi.hoisted(() => {
  function host<Args extends unknown[] = []>() {
    const api = { read: vi.fn(), inventory: vi.fn(), operations: { admit: vi.fn(), submit: vi.fn(), status: vi.fn() } };
    return { ...api, create: vi.fn((..._args: Args) => api) };
  }
  type Settlement = [object, { onSettled(receipt: { applied: boolean | null }): void }];
  return {
    checkpoint: host<[() => void]>(), helper: host(), icon: host<[(target: { agentId: string }) => void]>(),
    folder: host<[(target: object, value: unknown) => void]>(), instructions: host(), providerSkills: host(),
    setup: host(), parts: host(), templates: host(), skills: host<[undefined, object]>(), mcps: host<[undefined, object]>(),
    providerMcp: host(), permissions: host(), catalog: host(), board: host<Settlement>(), scope: host(),
    remove: host<Settlement>(), apply: host<Settlement>(), broadcast: vi.fn(),
  };
});
vi.mock('../util/ipc-broadcast', () => ({ broadcastToAllWindows: hosts.broadcast }));
vi.mock('./annex-checkpoint-host', () => ({ createAnnexCheckpoints: hosts.checkpoint.create }));
vi.mock('./annex-agent-helper-template-host', () => ({ annexAgentHelperTemplates: hosts.helper }));
vi.mock('./annex-agent-icon-host', () => ({ createAnnexAgentIcons: hosts.icon.create }));
vi.mock('./annex-folder-setting-host', () => ({ createAnnexFolderSettings: hosts.folder.create }));
vi.mock('./annex-agent-instructions-host', () => ({ createAnnexAgentInstructions: hosts.instructions.create }));
vi.mock('./annex-agent-provider-skills-host', () => ({ createAnnexAgentProviderSkills: hosts.providerSkills.create }));
vi.mock('./annex-managed-setup-host', () => ({ createAnnexManagedSetup: hosts.setup.create }));
vi.mock('./annex-managed-parts-host', () => ({ createAnnexManagedParts: hosts.parts.create }));
vi.mock('./annex-managed-templates-host', () => ({ createAnnexManagedTemplates: hosts.templates.create }));
vi.mock('./annex-managed-payload-host', () => ({
  createAnnexManagedSkills: hosts.skills.create, createAnnexManagedMcps: hosts.mcps.create,
}));
vi.mock('./annex-agent-provider-mcp-host', () => ({ createAnnexAgentProviderMcp: hosts.providerMcp.create }));
vi.mock('./annex-agent-permissions-host', () => ({ createAnnexAgentPermissions: hosts.permissions.create }));
vi.mock('./annex-agent-launch-catalog-host', () => ({ createAnnexAgentLaunchCatalog: hosts.catalog.create }));
vi.mock('./annex-group-board-host', () => ({ createAnnexGroupBoard: hosts.board.create }));
vi.mock('./annex-group-scope-host', () => ({ createAnnexGroupScope: hosts.scope.create }));
vi.mock('./annex-group-delete-host', () => ({ createAnnexGroupDelete: hosts.remove.create }));
vi.mock('./annex-group-scope-apply-host', () => ({ createAnnexGroupScopeApply: hosts.apply.create }));

const agent: [string, string, string] = ['', 'project%2D1', 'agent%5F2'];
const target = { projectId: 'project-1', agentId: 'agent_2' };
const revision = 'a'.repeat(64);
const current = vi.fn();

describe('host operation features', () => {
  it('takes checkpoint targets only from the URL and keeps the read fence', async () => {
    const { features: { checkpoint } } = createHostOperationFeatures(vi.fn());
    expect(checkpoint.reviewBytes).toBe(CHECKPOINT_LIMITS.bodyBytes);
    expect(checkpoint.responseBytes).toBe(CHECKPOINT_LIMITS.responseBytes);
    const change = { revision, action: 'revert', force: true };
    expect(checkpoint.review(agent, change)).toEqual({ ...change, target });
    expect(() => checkpoint.review(agent, { ...change, target })).toThrow(new HostOperationError('invalid'));
    await checkpoint.read(agent, current, 'owner');
    expect(hosts.checkpoint.read).toHaveBeenCalledWith(target, current);
    expect(checkpoint.operations).toBe(hosts.checkpoint.operations);
  });

  it('accepts an icon change but rejects non-records and extra fields', () => {
    const { features } = createHostOperationFeatures(vi.fn());
    const change = { revision, action: 'set', image: 'image' };
    expect(features['agent-icon'].review(agent, change)).toEqual({ ...change, target });
    const invalid: unknown[] = [null, [], 1, { ...change, unexpected: true }];
    for (const raw of invalid) {
      expect(() => features['agent-icon'].review(agent, raw)).toThrow(new HostOperationError('invalid'));
    }
  });

  it('keeps owner and optional part id on managed reads', async () => {
    const parts = createHostOperationFeatures(vi.fn()).features['managed-parts'];
    expect(parts.responseBytes).toBe(MANAGED_PARTS_LIMITS.encodedBytes);
    await parts.read([...agent, 'part%2Did'], current, 'owner');
    expect(hosts.parts.read).toHaveBeenCalledWith({ ...target, partId: 'part-id' }, 'owner', current);
    const change = { revision, action: 'create', draft: { name: 'intro', description: '', content: 'Welcome' } };
    expect(parts.review(agent, change)).toEqual({ ...change, target });
  });

  it('selects the provider inventory or a named skill', async () => {
    const skills = createHostOperationFeatures(vi.fn()).features['agent-provider-skills'];
    await skills.read(agent, current, 'owner');
    expect(hosts.providerSkills.inventory).toHaveBeenCalledWith(target, 'owner', current);
    const match: RegExpMatchArray = [...agent, 'my%2Dskill'];
    await skills.read(match, current);
    const named = { ...target, name: 'my-skill' };
    expect(hosts.providerSkills.read).toHaveBeenCalledWith(named, '', current);
    const change = { revision, content: 'body' };
    expect(skills.review(match, change)).toEqual({ ...change, target: named });
  });

  it('passes a decoded project scope and separate caller identities to the preview', async () => {
    const scope = createHostOperationFeatures(vi.fn()).features['group-scope'];
    await scope.read(['', 'group%2D1', '?level=project&reach=local&projectId=p%2Fq'], current, 'owner', 'peer');
    expect(hosts.scope.read).toHaveBeenCalledWith(
      { groupProjectId: 'group-1' }, { level: 'project', reach: 'local', projectId: 'p/q' }, 'owner', 'peer', current,
    );
    await scope.read(['', 'group', '?level=app&reach=network'], current);
    expect(hosts.scope.read).toHaveBeenLastCalledWith(
      { groupProjectId: 'group' }, { level: 'app', reach: 'network' }, '', '', current,
    );
    const invalid: RegExpMatchArray[] = [
      ['', 'group'], ['', 'group', '?level=app&reach=local&reach=network'],
      ['', 'group', '!level=app&reach=network'], ['', '%zz', '?level=app&reach=network'],
    ];
    for (const match of invalid) {
      expect(() => scope.read(match, current)).toThrow(new HostOperationError('invalid'));
    }
    expect(hosts.scope.read).toHaveBeenCalledTimes(2);
  });

  it('refuses every mutation and recovery entry point on a view-only feature', async () => {
    const catalog = createHostOperationFeatures(vi.fn()).features['agent-launch-catalog'];
    expect(catalog.reviewBytes).toBe(0);
    expect(catalog.responseBytes).toBe(LAUNCH_CATALOG_LIMITS.encodedBytes);
    await catalog.read(agent, current);
    expect(hosts.catalog.read).toHaveBeenCalledWith(target, current);
    const error = new HostOperationError('not_supported');
    expect(() => catalog.review(agent, {})).toThrow(error);
    await expect(catalog.operations.admit('owner', {}, current)).rejects.toThrow(error);
    await expect(catalog.operations.submit('owner', {}, current)).rejects.toThrow(error);
    expect(() => catalog.operations.status('owner', 'op', current)).toThrow(error);
  });

  it('routes helper-template reads without an owner and keeps the selected agent', async () => {
    const helper = createHostOperationFeatures(vi.fn()).features['agent-helper-template'];
    hosts.helper.read.mockResolvedValue({ value: 'reviewer' });
    expect(await helper.read(agent, current, 'owner')).toEqual({ value: 'reviewer' });
    expect(hosts.helper.read).toHaveBeenCalledWith(target, current);
    const change = { revision, expected: 'default', value: 'reviewer' };
    expect(helper.review(agent, change)).toEqual({ ...change, target });
  });

  it('routes owner-specific agent files to their respective hosts and refuses body targets', async () => {
    const { features } = createHostOperationFeatures(vi.fn());
    const change = { revision, content: 'text' };
    for (const [kind, host] of [
      ['agent-instructions', hosts.instructions], ['agent-provider-mcp', hosts.providerMcp], ['agent-permissions', hosts.permissions],
    ] as const) {
      const feature = features[kind];
      await feature.read(agent, current, 'owner');
      expect(host.read).toHaveBeenCalledWith(target, 'owner', current);
      expect(feature.operations).toBe(host.operations);
      expect(feature.review(agent, change)).toEqual({ ...change, target });
      expect(() => feature.review(agent, { ...change, target })).toThrow(new HostOperationError('invalid'));
    }
  });

  it('addresses template creation, push and setup independently', async () => {
    const { features } = createHostOperationFeatures(vi.fn());
    const templates = features['managed-templates'];
    await templates.read([''], current);
    expect(hosts.templates.read).toHaveBeenCalledWith({}, '', current);
    const setup = { blocks: ['intro'], skills: ['notes'], mcps: ['files'] };
    const push = { revision, action: 'push', draft: { name: 'review', description: '', setup, settings: {} }, consumers: [target] };
    expect(templates.review(['', 'template%2D1'], push)).toEqual({ ...push, target: { templateId: 'template-1' } });
    expect(features['managed-setup'].review(agent, { revision, setup })).toEqual({ revision, setup, target });
  });

  it('shares a staging budget between skills and MCPs only within one route table', () => {
    const { features, managedSkills, managedMcps } = createHostOperationFeatures(vi.fn());
    const staging = hosts.skills.create.mock.calls[0][1];
    expect(staging).toBeInstanceOf(ManagedPayloadStaging);
    expect(hosts.mcps.create.mock.calls[0][1]).toBe(staging);
    expect(managedSkills.operations).toBe(hosts.skills.operations);
    expect(managedMcps.operations).toBe(hosts.mcps.operations);
    const change = { action: 'update', revision, stage: { session: '11111111-2222-3333-4444-555555555555', digest: 'b'.repeat(64) } };
    for (const kind of ['managed-skills', 'managed-mcps'] as const) {
      expect(features[kind].responseBytes).toBe(2 * 1024 * 1024);
      expect(features[kind].review([...agent, 'part'], change)).toEqual({ ...change, target: { ...target, partId: 'part' } });
    }
    createHostOperationFeatures(vi.fn());
    expect(hosts.skills.create.mock.calls[1][1]).not.toBe(staging);
  });

  it('keeps the group, owner and asker distinct on delete and scope changes', async () => {
    const { features } = createHostOperationFeatures(vi.fn());
    const match: [string, string] = ['', 'group%2D1'];
    const group = { groupProjectId: 'group-1' };
    const scope = { level: 'app', reach: 'network' };
    const remove = features['group-delete'], apply = features['group-scope-apply'];
    await remove.read(match, current, 'owner', 'peer');
    expect(hosts.remove.read).toHaveBeenCalledWith(group, 'owner', 'peer', current);
    expect(remove.review(match, { revision })).toEqual({ target: group, revision });
    expect(() => remove.review(match, { revision, target: group })).toThrow(new HostOperationError('invalid'));
    await apply.read([...match, '?level=app&reach=network'], current, 'owner', 'peer');
    expect(hosts.apply.read).toHaveBeenCalledWith(group, scope, 'owner', 'peer', current);
    expect(apply.review(match, { revision, scope })).toEqual({ target: group, revision, scope });
    const limit = { action: 'retention', revision, maxPerTopic: 5, maxTotal: 10 };
    expect(features['group-board'].review(match, limit)).toEqual({ ...limit, target: group });
  });

  it('refreshes group snapshots after an applied or indeterminate settlement, never a refusal', () => {
    const refresh = vi.fn();
    createHostOperationFeatures(refresh);
    for (const host of [hosts.board, hosts.remove, hosts.apply]) {
      const { onSettled } = host.create.mock.calls[0][1];
      onSettled({ applied: false });
      expect(refresh).not.toHaveBeenCalled();
      onSettled({ applied: null });
      onSettled({ applied: true });
      expect(refresh).toHaveBeenCalledTimes(2);
      refresh.mockClear();
    }
  });

  it('refreshes checkpoint and icon views and broadcasts the changed icon to host windows', () => {
    const refresh = vi.fn();
    createHostOperationFeatures(refresh);
    hosts.checkpoint.create.mock.calls[0][0]();
    expect(refresh).toHaveBeenCalledOnce();
    hosts.icon.create.mock.calls[0][0](target);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(hosts.broadcast).toHaveBeenCalledExactlyOnceWith(IPC.AGENT.ICON_CHANGED, target.agentId);
  });

  it('allows a folder target in the body and synchronizes the specific plugin setting', async () => {
    const folder = createHostOperationFeatures(vi.fn()).features['folder-settings'];
    const setting = { kind: 'plugin.directory', pluginId: 'files', scope: 'app', key: 'path' };
    const change = { target: setting, revision, expected: '', value: '/files' };
    expect(folder.review([''], change)).toEqual(change);
    await folder.read([''], current, 'owner');
    expect(hosts.folder.read).toHaveBeenCalledWith(current);
    hosts.folder.create.mock.calls[0][0](setting, change.value);
    expect(hosts.broadcast).toHaveBeenCalledExactlyOnceWith(IPC.PLUGIN.SETTING_SYNCED, {
      pluginId: 'files', scope: 'app', key: 'path', value: '/files',
    });
  });
});
