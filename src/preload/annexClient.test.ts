import { expect, it, vi } from 'vitest';
import { ipcRenderer } from 'electron';
import { IPC } from '../shared/ipc-channels';
import { api } from './index';

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: vi.fn() },
  ipcRenderer: { invoke: vi.fn(), send: vi.fn(), on: vi.fn(), removeListener: vi.fn() },
  webUtils: { getPathForFile: vi.fn() },
}));

const invoke = vi.mocked(ipcRenderer.invoke);
const client = api.annexClient;
const channels = IPC.ANNEX_CLIENT;
const target = { projectId: 'p', agentId: 'a' };
const proof = { revision: 'a'.repeat(64), readProof: 'b'.repeat(64) };
const instructions = '\uFEFFHuman instructions🙂';
const original = { operation: 'original', admission: 'c'.repeat(64) };

function reviewed<T, C extends { target: T }>(
  channel: string,
  read: (host: string, target: T) => Promise<unknown>,
  review: (host: string, change: C) => Promise<unknown>,
  submit: (host: string, target: T, approval: typeof original) => Promise<unknown>,
  outcome: (host: string, target: T, operation: string) => Promise<unknown>,
  change: NoInfer<C>,
  approval = original,
  refusal = 'host_refused',
  result: unknown = 'bridge-result',
) {
  it(`${channel} sends each step once per request and preserves host refusals`, async () => {
    const { target } = change;
    // Only the operation and admission may accompany the target on submit.
    const withReview = { ...approval, summary: { content: instructions }, readProof: proof.readProof };
    const steps = [
      ['read', target, () => read('host', target)],
      ['review', change, () => review('host', change)],
      ['submit', { target, ...approval }, () => submit('host', target, withReview)],
      ['status', { target, operation: approval.operation }, () => outcome('host', target, approval.operation)],
    ] as const;
    const expected = structuredClone(steps.map(([verb, payload]) => [channel, 'host', verb, payload]));
    for (const [verb, , call] of steps) {
      const error = new Error(refusal);
      invoke.mockResolvedValueOnce(result).mockRejectedValueOnce(error);
      await expect(call(), verb).resolves.toBe(result);
      await expect(call(), verb).rejects.toBe(error);
    }
    expect(invoke.mock.calls).toStrictEqual(expected.flatMap(args => [args, args]));
    expect(ipcRenderer.send).not.toHaveBeenCalled();
  });
}

reviewed('annex-client:checkpoint-operation',
  client.checkpointRead, client.checkpointReview, client.checkpointSubmit, client.checkpointOutcome,
  { target: { projectId: 'project', agentId: 'agent' }, revision: proof.revision, action: 'revert' },
  { operation: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', admission: 'a'.repeat(64) },
  'checkpoint_transport_retired', { state: 'pending', applied: null });
reviewed('annex-client:agent-instructions',
  client.agentInstructionsRead, client.agentInstructionsReview, client.agentInstructionsSubmit, client.agentInstructionsOutcome,
  { target, ...proof, content: instructions }, { ...original, operation: 'a'.repeat(36) }, 'agent_instructions_read_retired');
reviewed(channels.AGENT_ICON,
  client.agentIconRead, client.agentIconReview, client.agentIconSubmit, client.agentIconOutcome,
  { target, revision: proof.revision, action: 'remove' });
reviewed(channels.AGENT_PROVIDER_SKILLS,
  client.agentProviderSkillsRead, client.agentProviderSkillsReview, client.agentProviderSkillsSubmit, client.agentProviderSkillsOutcome,
  { target: { ...target, name: 'formatter' }, ...proof, content: 'Human text' });
reviewed(channels.AGENT_PERMISSIONS,
  client.agentPermissionsRead, client.agentPermissionsReview, client.agentPermissionsSubmit, client.agentPermissionsOutcome,
  { target, ...proof, content: '{"allow":["Read"]}' });
reviewed(channels.AGENT_PROVIDER_MCP,
  client.agentProviderMcpRead, client.agentProviderMcpReview, client.agentProviderMcpSubmit, client.agentProviderMcpOutcome,
  { target, ...proof, content: '{"mcpServers":{}}' });
reviewed(channels.MANAGED_SETUP,
  client.managedSetupRead, client.managedSetupReview, client.managedSetupSubmit, client.managedSetupOutcome,
  { target, ...proof, setup: { blocks: [], skills: [], mcps: [] } });
reviewed(channels.MANAGED_TEMPLATES,
  client.managedTemplatesRead, client.managedTemplatesReview, client.managedTemplatesSubmit, client.managedTemplatesOutcome,
  {
    target: { templateId: 'template' }, ...proof, action: 'save',
    draft: { name: 'T', description: '', setup: { blocks: [], skills: [], mcps: [] }, settings: {} },
  });
reviewed(channels.MANAGED_PARTS,
  client.managedPartsRead, client.managedPartsReview, client.managedPartsSubmit, client.managedPartsOutcome,
  {
    target: { ...target, partId: 'block' }, ...proof, action: 'update',
    draft: { name: 'Block', description: '', content: 'Human text' },
  });
reviewed(channels.MANAGED_SKILLS,
  client.managedSkillsRead, client.managedSkillsReview, client.managedSkillsSubmit, client.managedSkillsOutcome,
  {
    target: { ...target, partId: 'skill' }, ...proof, action: 'update',
    draft: { name: 'Skill', description: '', content: { skillName: 'skill', files: [{ path: 'SKILL.md', content: 'Human text' }] } },
  });
reviewed(channels.MANAGED_MCPS,
  client.managedMcpsRead, client.managedMcpsReview, client.managedMcpsSubmit, client.managedMcpsOutcome,
  {
    target: { ...target, partId: 'mcp' }, ...proof, action: 'update',
    draft: {
      name: 'Skill', description: '',
      content: { serverKey: 'human-mcp', transport: 'stdio', command: 'node', args: ['Human text'] },
    },
  });

const host = 'selected-host';
const query = { kind: 'skill' as const, offset: 25, selection: proof.revision };
it.each([
  [channels.GET_AGENT_APP_DEFAULTS, [host], () => client.getAgentAppDefaults(host)],
  [channels.GET_NOTIFICATION_SETTINGS, [host], () => client.getNotificationSettings(host)],
  [channels.GET_OTHER_APP_PREFERENCES, [host], () => client.getOtherAppPreferences(host)],
  [channels.GET_MANAGED_LIBRARY, [host, query], () => client.getManagedLibrary(host, query)],
  [channels.AGENT_LAUNCH_CATALOG, ['host', target], () => client.agentLaunchCatalogRead('host', target)],
] as const)('%s sends only the selected read arguments', async (channel, args, read) => {
  invoke.mockResolvedValueOnce('bridge-result');
  await expect(read()).resolves.toBe('bridge-result');
  expect(invoke).toHaveBeenCalledExactlyOnceWith(channel, ...args);
  expect(ipcRenderer.send).not.toHaveBeenCalled();
});
