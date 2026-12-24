/**
 * The routes of the reviewed, single-submit host operations (HOST-15), all behind the same authority, pairing and
 * lifetime fences. A feature supplies how a request addresses its operations; the shared engine owns admission,
 * single use and GET-only recovery. `annex-server.ts` says who is asking, through `deps`.
 */
import { IPC } from '../../shared/ipc-channels';
import { AGENT_HELPER_TEMPLATE_LIMITS } from '../../shared/remote-agent-helper-template';
import { AGENT_ICON_ERROR_PREFIX, AGENT_ICON_LIMITS } from '../../shared/remote-agent-icon';
import { AGENT_INSTRUCTIONS } from '../../shared/remote-agent-instructions';
import { LAUNCH_CATALOG_PREFIX, LAUNCH_CATALOG_LIMITS } from '../../shared/remote-agent-launch-catalog';
import { AGENT_PERMISSIONS } from '../../shared/remote-agent-permissions';
import { AGENT_PROVIDER_MCP } from '../../shared/remote-agent-provider-mcp';
import { AGENT_PROVIDER_SKILLS } from '../../shared/remote-agent-provider-skills';
import { CHECKPOINT_ERROR_PREFIX, CHECKPOINT_LIMITS } from '../../shared/remote-checkpoint-operation';
import { FOLDER_SETTING_ERROR_PREFIX, FOLDER_SETTING_LIMITS } from '../../shared/remote-folder-setting';
import { GROUP_BOARD_ERROR_PREFIX, GROUP_BOARD_LIMITS } from '../../shared/remote-group-board';
import { GROUP_DELETE_PREFIX, GROUP_DELETE_LIMITS } from '../../shared/remote-group-delete';
import { GROUP_SCOPE_ERROR_PREFIX, GROUP_SCOPE_LIMITS, decodeGroupScopeQuery } from '../../shared/remote-group-scope';
import { GROUP_SCOPE_APPLY_PREFIX, GROUP_SCOPE_APPLY_LIMITS } from '../../shared/remote-group-scope-apply';
import { HOST_OPERATION_LIMITS, hostOperationRoutes, type HostOperationAction } from '../../shared/remote-host-operation';
import { MANAGED_MCPS_PREFIX, MANAGED_MCP_CONTROL_BYTES } from '../../shared/remote-managed-mcps';
import { MANAGED_PARTS_PREFIX, MANAGED_PARTS_LIMITS } from '../../shared/remote-managed-parts';
import { MANAGED_SKILLS_PREFIX, MANAGED_SKILL_CONTROL_BYTES } from '../../shared/remote-managed-payloads';
import { MANAGED_SETUP_PREFIX, MANAGED_SETUP_LIMITS } from '../../shared/remote-managed-setup';
import { MANAGED_TEMPLATES_PREFIX, MANAGED_TEMPLATES_BYTES } from '../../shared/remote-managed-templates';
import type { AnnexPeer } from '../../shared/types';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { annexAgentHelperTemplates } from './annex-agent-helper-template-host';
import { createAnnexAgentIcons } from './annex-agent-icon-host';
import { createAnnexAgentInstructions } from './annex-agent-instructions-host';
import { createAnnexAgentLaunchCatalog } from './annex-agent-launch-catalog-host';
import { createAnnexAgentPermissions } from './annex-agent-permissions-host';
import { createAnnexAgentProviderMcp } from './annex-agent-provider-mcp-host';
import { createAnnexAgentProviderSkills } from './annex-agent-provider-skills-host';
import type { AnnexCaller } from './annex-caller';
import { createAnnexCheckpoints } from './annex-checkpoint-host';
import { createAnnexFolderSettings } from './annex-folder-setting-host';
import { createAnnexGroupBoard } from './annex-group-board-host';
import { createAnnexGroupDelete } from './annex-group-delete-host';
import { createAnnexGroupScopeApply } from './annex-group-scope-apply-host';
import { createAnnexGroupScope } from './annex-group-scope-host';
import { HostOperationError } from './annex-host-operations';
import { sendJson, sendJsonAndDrain } from './annex-http';
import { createAnnexManagedParts } from './annex-managed-parts-host';
import { createAnnexManagedMcps, createAnnexManagedSkills, type AnnexManagedPayloads } from './annex-managed-payload-host';
import { dispatchManagedPayloadStagingRoute, MCP_STAGE, SKILL_STAGE, type ManagedPayloadStage, type ManagedPayloadStageAction } from './annex-managed-payload-staging-routes';
import { createAnnexManagedSetup } from './annex-managed-setup-host';
import { createAnnexManagedTemplates } from './annex-managed-templates-host';
import { combinePrivateReadAssertions, sendPrivateJson } from './annex-private-read';
import { type AnnexHttpRoute, type AnnexRouteContext, isBodyTooLarge, privateRequestRefused } from './annex-route';
import { ManagedPayloadStaging } from './managed-payload-staging';
import { readCappedBody } from './mobile-attachments';
import { withSettingsSurface } from './settings-audit';

interface HostOperationFeature {
  prefix: string;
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
const ownedFeature = <Target>(limits: { prefix: string; bytes: number; responseBytes?: number }, target: (match: RegExpMatchArray) => Target, reviewKeys: string[],
  host: { operations: HostOperationFeature['operations']; read(target: Target, owner: string, current: () => void): Promise<unknown> }): HostOperationFeature => ({
  prefix: limits.prefix, reviewBytes: limits.bytes, responseBytes: limits.responseBytes ?? limits.bytes, operations: host.operations,
  read: (match, current, owner) => host.read(target(match), owner ?? '', current),
  review: (match, raw) => ({ ...bodyRecord(raw, reviewKeys), target: target(match) }),
});
/** A feature about one agent, whose view is the same for everyone who may ask. */
const agentFeature = (limits: { prefix: string; bytes: number; responseBytes: number }, reviewKeys: string[],
  host: { operations: HostOperationFeature['operations']; read(target: ReturnType<typeof agentTarget>, current: () => void): Promise<unknown> }): HostOperationFeature =>
  ownedFeature(limits, agentTarget, reviewKeys, { operations: host.operations, read: (target, _owner, current) => host.read(target, current) });
/** A feature that can only be viewed: a review, submit or status refuses if anything reaches it. */
const viewOnlyFeature = (prefix: string, responseBytes: number, read: HostOperationFeature['read']): HostOperationFeature => {
  const refuse = (): never => { throw new HostOperationError('not_supported'); };
  return { prefix, reviewBytes: 0, responseBytes, operations: { admit: async () => refuse(), submit: async () => refuse(), status: refuse }, read, review: refuse };
};
const scopeOf = (match: RegExpMatchArray) => {
  const scope = match[2]?.startsWith('?') ? decodeGroupScopeQuery(match[2].slice(1)) : null;
  if (!scope) throw new HostOperationError('invalid');
  return scope;
};
const hostOperationStatus = (code: string): number => /_authorization_revoked$/.test(code) ? 403
  : /_(outcome_unknown|target_unavailable)$/.test(code) ? 404 : /_busy$/.test(code) ? 429 : /_too_large$/.test(code) ? 413
    : /_(invalid|invalid_image|unsupported_image)$/.test(code) ? 400 : /_(unavailable|storage_unavailable)$/.test(code) ? 503 : 409;

type HostOperationKind = 'managed-mcps' | 'managed-skills' | 'agent-launch-catalog' | 'managed-templates' | 'managed-parts' | 'managed-setup' | 'agent-helper-template' | 'agent-icon' | 'folder-settings' | 'checkpoint' | 'agent-instructions' | 'agent-provider-skills' | 'agent-provider-mcp' | 'agent-permissions' | 'group-board' | 'group-scope' | 'group-scope-apply' | 'group-delete';
/** The matched route: which kind it belongs to and what it does. Set where the route is registered, never read from the URL. */
interface HostOperationMatch {
  kind: HostOperationKind;
  action: HostOperationAction;
  /**
   * Main-only. The original paired requester receives the body only while its publication
   * assertion holds. No bulk response or completed transport replay retains these bytes.
   */
  privateRead?: true;
}
const HOST_OPERATION_ACTIONS: readonly HostOperationAction[] = ['view', 'review', 'submit', 'status'];

export interface HostOperationRouteDeps {
  callerOf(ctx: AnnexRouteContext): AnnexCaller;
  findPeer(fingerprint: string): AnnexPeer | undefined;
  surfaceOf(peer: AnnexPeer): Parameters<typeof withSettingsSurface>[0];
  /** Phones catch up with what an operation changed. */
  refreshSnapshot(): void;
}

/** Makes the host behind each kind, once, and the handlers the route table names. */
export function createHostOperationRoutes(deps: HostOperationRouteDeps) {
  const checkpoints = createAnnexCheckpoints(() => deps.refreshSnapshot());
  const agentIcons = createAnnexAgentIcons((target) => {
    deps.refreshSnapshot();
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
  const groupBoard = createAnnexGroupBoard({}, { onSettled: receipt => { if (receipt.applied !== false) deps.refreshSnapshot(); } });
  const groupScope = createAnnexGroupScope();
  const groupDelete = createAnnexGroupDelete({}, { onSettled: receipt => { if (receipt.applied !== false) deps.refreshSnapshot(); } });
  const groupScopeApply = createAnnexGroupScopeApply({}, { onSettled: receipt => { if (receipt.applied !== false) deps.refreshSnapshot(); } });
  const HOST_OPERATION_FEATURES: Record<HostOperationKind, HostOperationFeature> = {
    checkpoint: agentFeature({ prefix: CHECKPOINT_ERROR_PREFIX, bytes: CHECKPOINT_LIMITS.bodyBytes, responseBytes: CHECKPOINT_LIMITS.responseBytes }, ['revision', 'action', 'force'], checkpoints),
    // One ordinary managed agent's future-helper choice: no other setting, and no template is applied to it.
    'agent-helper-template': agentFeature({ prefix: 'agent_helper_template', bytes: AGENT_HELPER_TEMPLATE_LIMITS.bodyBytes, responseBytes: AGENT_HELPER_TEMPLATE_LIMITS.responseBytes }, ['revision', 'expected', 'value'],
      { operations: annexAgentHelperTemplates, read: (target, current) => annexAgentHelperTemplates.read(target, current) }),
    'agent-icon': agentFeature({ prefix: AGENT_ICON_ERROR_PREFIX, bytes: AGENT_ICON_LIMITS.bodyBytes, responseBytes: HOST_OPERATION_LIMITS.responseBytes }, ['revision', 'action', 'image'], agentIcons),
    'folder-settings': {
      prefix: FOLDER_SETTING_ERROR_PREFIX, reviewBytes: FOLDER_SETTING_LIMITS.bodyBytes, responseBytes: FOLDER_SETTING_LIMITS.responseBytes,
      operations: folderSettings.operations,
      read: (_match, current) => folderSettings.read(current),
      review: (_match, raw) => bodyRecord(raw, ['target', 'revision', 'expected', 'value']),
    },
    'agent-instructions': ownedFeature(AGENT_INSTRUCTIONS, agentTarget, ['revision', 'content'], agentInstructions),
    'managed-parts': ownedFeature({ prefix: MANAGED_PARTS_PREFIX, bytes: MANAGED_PARTS_LIMITS.encodedBytes }, partTarget, ['revision', 'action', 'draft'], managedParts),
    'managed-skills': ownedFeature({ prefix: MANAGED_SKILLS_PREFIX, bytes: MANAGED_SKILL_CONTROL_BYTES, responseBytes: 2 * 1024 * 1024 }, partTarget, ['revision', 'action', 'stage'], managedSkills),
    'managed-mcps': ownedFeature({ prefix: MANAGED_MCPS_PREFIX, bytes: MANAGED_MCP_CONTROL_BYTES, responseBytes: 2 * 1024 * 1024 }, partTarget, ['revision', 'action', 'stage'], managedMcps),
    'managed-templates': ownedFeature({ prefix: MANAGED_TEMPLATES_PREFIX, bytes: MANAGED_TEMPLATES_BYTES }, templateTarget, ['revision', 'action', 'draft', 'consumers'], managedTemplates),
    'managed-setup': ownedFeature({ prefix: MANAGED_SETUP_PREFIX, bytes: MANAGED_SETUP_LIMITS.encodedBytes }, agentTarget, ['revision', 'setup'], managedSetup),
    'agent-provider-skills': {
      prefix: AGENT_PROVIDER_SKILLS.prefix, reviewBytes: AGENT_PROVIDER_SKILLS.bytes, responseBytes: AGENT_PROVIDER_SKILLS.bytes,
      operations: agentProviderSkills.operations,
      read: (match, current, owner) => {
        const target = agentTarget(match);
        return match[3] === undefined ? agentProviderSkills.inventory(target, owner ?? '', current)
          : agentProviderSkills.read({ ...target, name: decodeURIComponent(match[3]) }, owner ?? '', current);
      },
      review: (match, raw) => ({ ...bodyRecord(raw, ['revision', 'content']), target: { projectId: decodeURIComponent(match[1]), agentId: decodeURIComponent(match[2]), name: decodeURIComponent(match[3]) } }),
    },
    'agent-launch-catalog': viewOnlyFeature(LAUNCH_CATALOG_PREFIX, LAUNCH_CATALOG_LIMITS.encodedBytes, (match, current) => agentLaunchCatalog.read(agentTarget(match), current)),
    'agent-provider-mcp': ownedFeature(AGENT_PROVIDER_MCP, agentTarget, ['revision', 'content'], agentProviderMcp),
    'agent-permissions': ownedFeature(AGENT_PERMISSIONS, agentTarget, ['revision', 'content'], agentPermissions),
    'group-board': ownedFeature({ prefix: GROUP_BOARD_ERROR_PREFIX, bytes: GROUP_BOARD_LIMITS.bodyBytes, responseBytes: GROUP_BOARD_LIMITS.responseBytes }, groupTarget, ['revision', 'action', 'maxPerTopic', 'maxTotal'], groupBoard),
    'group-delete': {
      prefix: GROUP_DELETE_PREFIX, reviewBytes: GROUP_DELETE_LIMITS.bodyBytes, responseBytes: GROUP_DELETE_LIMITS.responseBytes,
      operations: groupDelete.operations,
      read: (match, current, owner, asker) => groupDelete.read(groupTarget(match), owner ?? '', asker ?? '', current),
      review: (match, raw) => ({ ...bodyRecord(raw, ['revision']), target: groupTarget(match) }),
    },
    'group-scope-apply': {
      prefix: GROUP_SCOPE_APPLY_PREFIX, reviewBytes: GROUP_SCOPE_APPLY_LIMITS.bodyBytes, responseBytes: GROUP_SCOPE_APPLY_LIMITS.responseBytes,
      operations: groupScopeApply.operations,
      read: (match, current, owner, asker) => {
        const scope = scopeOf(match);
        return groupScopeApply.read(groupTarget(match), scope, owner ?? '', asker ?? '', current);
      },
      review: (match, raw) => ({ ...bodyRecord(raw, ['revision', 'scope']), target: groupTarget(match) }),
    },
    'group-scope': viewOnlyFeature(GROUP_SCOPE_ERROR_PREFIX, GROUP_SCOPE_LIMITS.responseBytes, (match, current, owner, asker) => {
      const scope = scopeOf(match);
      let groupProjectId: string;
      try { groupProjectId = decodeURIComponent(match[1]); } catch { throw new HostOperationError('invalid'); }
      return groupScope.read({ groupProjectId }, scope, owner ?? '', asker ?? '', current);
    }),
  };

  async function handleHostOperationRoute(ctx: AnnexRouteContext, match: RegExpMatchArray, route: HostOperationMatch): Promise<void> {
    if (privateRequestRefused(ctx)) return;
    const feature = HOST_OPERATION_FEATURES[route.kind];
    if (!feature || !HOST_OPERATION_ACTIONS.includes(route.action)) { ctx.req.resume(); sendJson(ctx.res, 404, { error: 'not_found' }); return; }
    const caller = deps.callerOf(ctx), { principal, owner } = caller, current = caller.whileWaiting(() => new HostOperationError(`${feature.prefix}_authorization_revoked`));
    try {
      current(); let result: unknown;
      const operationRoute = route.action === 'submit' || route.action === 'status';
      if (route.action === 'status') result = feature.operations.status(owner, decodeURIComponent(match[1]), current);
      else if (route.action === 'view') result = await feature.read(match, current, owner, principal.fingerprint);
      else {
        let raw: unknown;
        try { raw = JSON.parse((await readCappedBody(ctx.req, operationRoute ? 4096 : feature.reviewBytes)).toString('utf8')); }
        catch (error) {
          if (isBodyTooLarge(error)) sendJsonAndDrain(ctx.req, ctx.res, 413, { error: `${feature.prefix}_too_large` });
          else sendJson(ctx.res, 400, { error: `${feature.prefix}_invalid` });
          return;
        }
        current();
        if (operationRoute) {
          const peer = deps.findPeer(principal.fingerprint);
          if (!peer) throw new HostOperationError(`${feature.prefix}_authorization_revoked`);
          result = await withSettingsSurface(deps.surfaceOf(peer), principal.fingerprint,
            () => feature.operations.submit(owner, raw, current, ctx.trackOperation));
          caller.outliveAnswer();
        } else {
          result = await feature.operations.admit(owner, feature.review(match, raw), current);
        }
      }
      current();
      if (route.privateRead) {
        const answer = result as { data?: unknown; assertRecoveryCurrent?: () => void } | null;
        if (!answer || typeof answer.assertRecoveryCurrent !== 'function') throw new HostOperationError(`${feature.prefix}_authorization_revoked`);
        ctx.assertRecoveryCurrent = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, current, answer.assertRecoveryCurrent);
        result = answer.data;
      }
      if (Buffer.byteLength(JSON.stringify(result)) > feature.responseBytes) throw new HostOperationError(`${feature.prefix}_unavailable`);
      if (route.privateRead) sendPrivateJson(ctx.res, 200, result, ctx.assertRecoveryCurrent!);
      else sendJson(ctx.res, operationRoute && ctx.method === 'POST' ? 202 : 200, result);
    } catch (error) {
      const raw = error instanceof HostOperationError ? error.code : '';
      const code = raw.startsWith(`${feature.prefix}_`) ? raw : raw ? `${feature.prefix}_${raw}` : `${feature.prefix}_unavailable`;
      if (code === 'managed_templates_connection_read_update_required') { sendJsonAndDrain(ctx.req, ctx.res, 400, { error: code, message: 'Update Clubhouse on the other computer to change who can view connections.' }); return; }
      if (ctx.method === 'POST') sendJsonAndDrain(ctx.req, ctx.res, hostOperationStatus(code), { error: code });
      else sendJson(ctx.res, hostOperationStatus(code), { error: code });
    }
  }

  /**
   * The handler of one host-operation route-table row. The row says which kind it belongs to and what it does, so the
   * handler never infers either from the URL: a project or agent id named "operations" is only ever a view or a review.
   * A new kind adds rows to the table with this, and nothing else changes.
   */
  const hostOperationRoute = (kind: HostOperationKind, action: HostOperationAction, options: { privateRead?: true } = {}) =>
    Object.assign((ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => handleHostOperationRoute(ctx, match, { kind, action, ...options }),
      options.privateRead ? { privateRead: true as const } : {});

  /** The rows of a kind that has all four routes in their usual places. Only its views and reviews carry private data. */
  const hostOperationRows = (kind: HostOperationKind, views: string[], options: { privateRead?: true } = {}): AnnexHttpRoute[] =>
    hostOperationRoutes(kind, views).map(({ method, pattern, action }) =>
      ({ method, pattern, handler: hostOperationRoute(kind, action, action === 'view' || action === 'review' ? options : {}) }));

  /** Private ephemeral chunks share the original paired human owner, never a native submit route. */
  const managedPayloadStageRoute = ({ prefix, oversize }: ManagedPayloadStage, host: AnnexManagedPayloads) => (action: ManagedPayloadStageAction) => Object.assign(async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
    if (privateRequestRefused(ctx)) return;
    const caller = deps.callerOf(ctx), { owner } = caller, current = caller.whileWaiting(() => new HostOperationError(`${prefix}_authorization_revoked`));
    try {
      const answer = await dispatchManagedPayloadStagingRoute({ prefix, oversize }, host, {
        action, target: { projectId: decodeURIComponent(match[1]), agentId: decodeURIComponent(match[2]), ...(match[3] && { partId: decodeURIComponent(match[3]) }) },
        ...(match[4] && { session: decodeURIComponent(match[4]) }), ...(match[5] && { offset: match[5] }), readBody: limit => readCappedBody(ctx.req, limit),
      }, owner, current);
      current(); ctx.assertRecoveryCurrent = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, current, answer.assertRecoveryCurrent);
      if (Buffer.byteLength(JSON.stringify(answer.data)) > MANAGED_SKILL_CONTROL_BYTES) throw new HostOperationError(`${prefix}_unavailable`);
      sendPrivateJson(ctx.res, 200, answer.data, ctx.assertRecoveryCurrent);
    } catch (error) {
      // telemetry-exempt: only bounded refusals; never publish native paths, payloads or requester metadata.
      const code = error instanceof HostOperationError && error.code.startsWith(`${prefix}_`) ? error.code : `${prefix}_${isBodyTooLarge(error) ? oversize ?? 'too_large' : 'unavailable'}`;
      if (ctx.method === 'POST') sendJsonAndDrain(ctx.req, ctx.res, hostOperationStatus(code), { error: code });
      else sendJson(ctx.res, hostOperationStatus(code), { error: code });
    }
  }, { privateRead: true as const });
  const managedSkillStageRoute = managedPayloadStageRoute(SKILL_STAGE, managedSkills), managedMcpStageRoute = managedPayloadStageRoute(MCP_STAGE, managedMcps);
  return { hostOperationRoute, hostOperationRows, managedSkillStageRoute, managedMcpStageRoute };
}
