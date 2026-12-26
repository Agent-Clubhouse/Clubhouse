/** The reviewed operation hosts share one set of admissions, receipts and staged payloads per route table. */
import { IPC } from '../../shared/ipc-channels';
import { AGENT_HELPER_TEMPLATE_LIMITS } from '../../shared/remote-agent-helper-template';
import { AGENT_ICON_LIMITS } from '../../shared/remote-agent-icon';
import { AGENT_INSTRUCTIONS } from '../../shared/remote-agent-instructions';
import { LAUNCH_CATALOG_LIMITS } from '../../shared/remote-agent-launch-catalog';
import { AGENT_PERMISSIONS } from '../../shared/remote-agent-permissions';
import { AGENT_PROVIDER_MCP } from '../../shared/remote-agent-provider-mcp';
import { AGENT_PROVIDER_SKILLS } from '../../shared/remote-agent-provider-skills';
import { CHECKPOINT_LIMITS } from '../../shared/remote-checkpoint-operation';
import { FOLDER_SETTING_LIMITS } from '../../shared/remote-folder-setting';
import { GROUP_BOARD_LIMITS } from '../../shared/remote-group-board';
import { GROUP_DELETE_LIMITS } from '../../shared/remote-group-delete';
import { GROUP_SCOPE_LIMITS, decodeGroupScopeQuery } from '../../shared/remote-group-scope';
import { GROUP_SCOPE_APPLY_LIMITS } from '../../shared/remote-group-scope-apply';
import { HOST_OPERATION_LIMITS } from '../../shared/remote-host-operation';
import { MANAGED_MCP_CONTROL_BYTES } from '../../shared/remote-managed-mcps';
import { MANAGED_PARTS_LIMITS } from '../../shared/remote-managed-parts';
import { MANAGED_SKILL_CONTROL_BYTES } from '../../shared/remote-managed-payloads';
import { MANAGED_SETUP_LIMITS } from '../../shared/remote-managed-setup';
import { MANAGED_TEMPLATES_BYTES } from '../../shared/remote-managed-templates';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { annexAgentHelperTemplates } from './annex-agent-helper-template-host';
import { createAnnexAgentIcons } from './annex-agent-icon-host';
import { createAnnexAgentInstructions } from './annex-agent-instructions-host';
import { createAnnexAgentLaunchCatalog } from './annex-agent-launch-catalog-host';
import { createAnnexAgentPermissions } from './annex-agent-permissions-host';
import { createAnnexAgentProviderMcp } from './annex-agent-provider-mcp-host';
import { createAnnexAgentProviderSkills } from './annex-agent-provider-skills-host';
import { createAnnexCheckpoints } from './annex-checkpoint-host';
import { createAnnexFolderSettings } from './annex-folder-setting-host';
import { createAnnexGroupBoard } from './annex-group-board-host';
import { createAnnexGroupDelete } from './annex-group-delete-host';
import { createAnnexGroupScopeApply } from './annex-group-scope-apply-host';
import { createAnnexGroupScope } from './annex-group-scope-host';
import type { HostOperationKind } from './annex-host-operation-routes';
import { HostOperationError } from './annex-host-operations';
import { createAnnexManagedParts } from './annex-managed-parts-host';
import { createAnnexManagedMcps, createAnnexManagedSkills } from './annex-managed-payload-host';
import { createAnnexManagedSetup } from './annex-managed-setup-host';
import { createAnnexManagedTemplates } from './annex-managed-templates-host';
import { ManagedPayloadStaging } from './managed-payload-staging';

interface HostOperationFeature {
  reviewBytes: number;
  responseBytes: number;
  operations: {
    admit(owner: string, raw: unknown, current: () => void): Promise<unknown>;
    submit(owner: string, raw: unknown, current: () => void, track?: (work: Promise<void>) => void): Promise<unknown>;
    status(owner: string, operation: string, current: () => void): unknown;
  };
  /**
   * The read view, from the matched route. `owner` is the host-derived owner of the request (the same value admit and
   * submit take), for a kind whose view depends on who asks. A kind that does not need it ignores it.
   */
  read(match: RegExpMatchArray, current: () => void, owner?: string, asker?: string): Promise<unknown>;
  /** The review request: the body, with any target the URL carries. Refuse a body that names its own. */
  review(match: RegExpMatchArray, raw: unknown): unknown;
}
const bodyRecord = (raw: unknown, keys: string[]): Record<string, unknown> => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(k => !keys.includes(k))) throw new HostOperationError('invalid');
  return raw as Record<string, unknown>;
};
const agentTarget = (match: RegExpMatchArray) => ({ projectId: decodeURIComponent(match[1]), agentId: decodeURIComponent(match[2]) });
const partTarget = (match: RegExpMatchArray) => ({ ...agentTarget(match), ...(match[3] && { partId: decodeURIComponent(match[3]) }) });
const templateTarget = (match: RegExpMatchArray) => match[1] ? { templateId: decodeURIComponent(match[1]) } : {};
const groupTarget = (match: RegExpMatchArray) => ({ groupProjectId: decodeURIComponent(match[1]) });
/** A feature whose URL names what it is about, and whose view is its owner's. */
const ownedFeature = <Target>(limits: { bytes: number; responseBytes?: number }, target: (match: RegExpMatchArray) => Target, reviewKeys: string[],
  host: { operations: HostOperationFeature['operations']; read(target: Target, owner: string, current: () => void): Promise<unknown> }): HostOperationFeature => ({
  reviewBytes: limits.bytes, responseBytes: limits.responseBytes ?? limits.bytes, operations: host.operations,
  read: (match, current, owner) => host.read(target(match), owner ?? '', current),
  review: (match, raw) => ({ ...bodyRecord(raw, reviewKeys), target: target(match) }),
});
/** A feature about one agent, whose view is the same for everyone who may ask. */
const agentFeature = (limits: { bytes: number; responseBytes: number }, reviewKeys: string[],
  host: { operations: HostOperationFeature['operations']; read(target: ReturnType<typeof agentTarget>, current: () => void): Promise<unknown> }): HostOperationFeature =>
  ownedFeature(limits, agentTarget, reviewKeys, { operations: host.operations, read: (target, _owner, current) => host.read(target, current) });
/** A feature that can only be viewed: a review, submit or status refuses if anything reaches it. */
const viewOnlyFeature = (responseBytes: number, read: HostOperationFeature['read']): HostOperationFeature => {
  const refuse = (): never => { throw new HostOperationError('not_supported'); };
  return { reviewBytes: 0, responseBytes, operations: { admit: async () => refuse(), submit: async () => refuse(), status: refuse }, read, review: refuse };
};
const scopeOf = (match: RegExpMatchArray) => {
  const scope = match[2]?.startsWith('?') ? decodeGroupScopeQuery(match[2].slice(1)) : null;
  if (!scope) throw new HostOperationError('invalid');
  return scope;
};

export function createHostOperationFeatures(refreshSnapshot: () => void) {
  const checkpoints = createAnnexCheckpoints(refreshSnapshot);
  const agentIcons = createAnnexAgentIcons((target) => {
    refreshSnapshot();
    // Phones are refreshed above; the host's own windows hold the image by file name, which a set keeps.
    broadcastToAllWindows(IPC.AGENT.ICON_CHANGED, target.agentId);
  });
  const folderSettings = createAnnexFolderSettings((target, value) => {
    // A plugin setting lives in a window's memory. Windows catch up now; one opened later reads storage.
    broadcastToAllWindows(IPC.PLUGIN.SETTING_SYNCED, { pluginId: target.pluginId, scope: target.scope, key: target.key, value });
  });
  const agentInstructions = createAnnexAgentInstructions();
  const agentProviderSkills = createAnnexAgentProviderSkills();
  const managedSetup = createAnnexManagedSetup();
  const managedParts = createAnnexManagedParts();
  const managedTemplates = createAnnexManagedTemplates();
  const managedPayloads = new ManagedPayloadStaging();
  const managedSkills = createAnnexManagedSkills(undefined, managedPayloads);
  const managedMcps = createAnnexManagedMcps(undefined, managedPayloads);
  const agentProviderMcp = createAnnexAgentProviderMcp();
  const agentPermissions = createAnnexAgentPermissions();
  const agentLaunchCatalog = createAnnexAgentLaunchCatalog();
  // The board's own windows poll; phones catch up from a refreshed snapshot.
  const groupBoard = createAnnexGroupBoard({}, { onSettled: receipt => { if (receipt.applied !== false) refreshSnapshot(); } });
  const groupScope = createAnnexGroupScope();
  const groupDelete = createAnnexGroupDelete({}, { onSettled: receipt => { if (receipt.applied !== false) refreshSnapshot(); } });
  const groupScopeApply = createAnnexGroupScopeApply({}, { onSettled: receipt => { if (receipt.applied !== false) refreshSnapshot(); } });
  const features: Record<HostOperationKind, HostOperationFeature> = {
    checkpoint: agentFeature({ bytes: CHECKPOINT_LIMITS.bodyBytes, responseBytes: CHECKPOINT_LIMITS.responseBytes }, ['revision', 'action', 'force'], checkpoints),
    // One ordinary managed agent's future-helper choice: no other setting, and no template is applied to it.
    'agent-helper-template': agentFeature({ bytes: AGENT_HELPER_TEMPLATE_LIMITS.bodyBytes, responseBytes: AGENT_HELPER_TEMPLATE_LIMITS.responseBytes }, ['revision', 'expected', 'value'],
      { operations: annexAgentHelperTemplates, read: (target, current) => annexAgentHelperTemplates.read(target, current) }),
    'agent-icon': agentFeature({ bytes: AGENT_ICON_LIMITS.bodyBytes, responseBytes: HOST_OPERATION_LIMITS.responseBytes }, ['revision', 'action', 'image'], agentIcons),
    'folder-settings': {
      reviewBytes: FOLDER_SETTING_LIMITS.bodyBytes, responseBytes: FOLDER_SETTING_LIMITS.responseBytes,
      operations: folderSettings.operations,
      read: (_match, current) => folderSettings.read(current),
      review: (_match, raw) => bodyRecord(raw, ['target', 'revision', 'expected', 'value']),
    },
    'agent-instructions': ownedFeature(AGENT_INSTRUCTIONS, agentTarget, ['revision', 'content'], agentInstructions),
    'managed-parts': ownedFeature({ bytes: MANAGED_PARTS_LIMITS.encodedBytes }, partTarget, ['revision', 'action', 'draft'], managedParts),
    'managed-skills': ownedFeature({ bytes: MANAGED_SKILL_CONTROL_BYTES, responseBytes: 2 * 1024 * 1024 }, partTarget, ['revision', 'action', 'stage'], managedSkills),
    'managed-mcps': ownedFeature({ bytes: MANAGED_MCP_CONTROL_BYTES, responseBytes: 2 * 1024 * 1024 }, partTarget, ['revision', 'action', 'stage'], managedMcps),
    'managed-templates': ownedFeature({ bytes: MANAGED_TEMPLATES_BYTES }, templateTarget, ['revision', 'action', 'draft', 'consumers'], managedTemplates),
    'managed-setup': ownedFeature({ bytes: MANAGED_SETUP_LIMITS.encodedBytes }, agentTarget, ['revision', 'setup'], managedSetup),
    'agent-provider-skills': {
      reviewBytes: AGENT_PROVIDER_SKILLS.bytes, responseBytes: AGENT_PROVIDER_SKILLS.bytes,
      operations: agentProviderSkills.operations,
      read: (match, current, owner) => {
        const target = agentTarget(match);
        return match[3] === undefined ? agentProviderSkills.inventory(target, owner ?? '', current)
          : agentProviderSkills.read({ ...target, name: decodeURIComponent(match[3]) }, owner ?? '', current);
      },
      review: (match, raw) => ({ ...bodyRecord(raw, ['revision', 'content']), target: { projectId: decodeURIComponent(match[1]), agentId: decodeURIComponent(match[2]), name: decodeURIComponent(match[3]) } }),
    },
    'agent-launch-catalog': viewOnlyFeature(LAUNCH_CATALOG_LIMITS.encodedBytes, (match, current) => agentLaunchCatalog.read(agentTarget(match), current)),
    'agent-provider-mcp': ownedFeature(AGENT_PROVIDER_MCP, agentTarget, ['revision', 'content'], agentProviderMcp),
    'agent-permissions': ownedFeature(AGENT_PERMISSIONS, agentTarget, ['revision', 'content'], agentPermissions),
    'group-board': ownedFeature({ bytes: GROUP_BOARD_LIMITS.bodyBytes, responseBytes: GROUP_BOARD_LIMITS.responseBytes }, groupTarget, ['revision', 'action', 'maxPerTopic', 'maxTotal'], groupBoard),
    'group-delete': {
      reviewBytes: GROUP_DELETE_LIMITS.bodyBytes, responseBytes: GROUP_DELETE_LIMITS.responseBytes,
      operations: groupDelete.operations,
      read: (match, current, owner, asker) => groupDelete.read(groupTarget(match), owner ?? '', asker ?? '', current),
      review: (match, raw) => ({ ...bodyRecord(raw, ['revision']), target: groupTarget(match) }),
    },
    'group-scope-apply': {
      reviewBytes: GROUP_SCOPE_APPLY_LIMITS.bodyBytes, responseBytes: GROUP_SCOPE_APPLY_LIMITS.responseBytes,
      operations: groupScopeApply.operations,
      read: (match, current, owner, asker) => {
        const scope = scopeOf(match);
        return groupScopeApply.read(groupTarget(match), scope, owner ?? '', asker ?? '', current);
      },
      review: (match, raw) => ({ ...bodyRecord(raw, ['revision', 'scope']), target: groupTarget(match) }),
    },
    'group-scope': viewOnlyFeature(GROUP_SCOPE_LIMITS.responseBytes, (match, current, owner, asker) => {
      const scope = scopeOf(match);
      let groupProjectId: string;
      try { groupProjectId = decodeURIComponent(match[1]); } catch { throw new HostOperationError('invalid'); }
      return groupScope.read({ groupProjectId }, scope, owner ?? '', asker ?? '', current);
    }),
  };
  return { features, managedSkills, managedMcps };
}
