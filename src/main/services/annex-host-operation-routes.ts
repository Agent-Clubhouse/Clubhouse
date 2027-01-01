/**
 * The routes of the reviewed, single-submit host operations (HOST-15), all behind the same authority, pairing and
 * lifetime fences. A feature supplies how a request addresses its operations; the shared engine owns admission,
 * single use and GET-only recovery. `annex-server.ts` says who is asking, through `deps`.
 */
import { AGENT_ICON_ERROR_PREFIX } from '../../shared/remote-agent-icon';
import { AGENT_INSTRUCTIONS } from '../../shared/remote-agent-instructions';
import { LAUNCH_CATALOG_PREFIX } from '../../shared/remote-agent-launch-catalog';
import { AGENT_PERMISSIONS } from '../../shared/remote-agent-permissions';
import { AGENT_PROVIDER_MCP } from '../../shared/remote-agent-provider-mcp';
import { AGENT_PROVIDER_SKILLS } from '../../shared/remote-agent-provider-skills';
import { CHECKPOINT_ERROR_PREFIX } from '../../shared/remote-checkpoint-operation';
import { FOLDER_SETTING_ERROR_PREFIX } from '../../shared/remote-folder-setting';
import { GROUP_BOARD_ERROR_PREFIX } from '../../shared/remote-group-board';
import { GROUP_DELETE_PREFIX } from '../../shared/remote-group-delete';
import { GROUP_SCOPE_ERROR_PREFIX } from '../../shared/remote-group-scope';
import { GROUP_SCOPE_APPLY_PREFIX } from '../../shared/remote-group-scope-apply';
import { hostOperationRoutes, type HostOperationAction } from '../../shared/remote-host-operation';
import { MANAGED_MCPS_PREFIX } from '../../shared/remote-managed-mcps';
import { MANAGED_PARTS_PREFIX } from '../../shared/remote-managed-parts';
import { MANAGED_SKILLS_PREFIX, MANAGED_SKILL_CONTROL_BYTES } from '../../shared/remote-managed-payloads';
import { MANAGED_SETUP_PREFIX } from '../../shared/remote-managed-setup';
import { MANAGED_TEMPLATES_PREFIX } from '../../shared/remote-managed-templates';
import type { AnnexPeer } from '../../shared/types';
import { lazyService } from '../util/lazy-service';
import type { AnnexCaller } from './annex-caller';
import { HostOperationError } from './annex-host-operations';
import { sendJson, sendJsonAndDrain } from './annex-http';
import { dispatchManagedPayloadStagingRoute, MCP_STAGE, SKILL_STAGE, type ManagedPayloadStage, type ManagedPayloadStageAction } from './annex-managed-payload-staging-routes';
import { combinePrivateReadAssertions, sendPrivateJson } from './annex-private-read';
import { type AnnexHttpRoute, type AnnexRouteContext, isBodyTooLarge, privateRequestRefused } from './annex-route';
import { readCappedBody } from './mobile-attachments';
import { withSettingsSurface } from './settings-audit';

const hostOperationStatus = (code: string): number => /_authorization_revoked$/.test(code) ? 403
  : /_(outcome_unknown|target_unavailable)$/.test(code) ? 404 : /_busy$/.test(code) ? 429 : /_too_large$/.test(code) ? 413
    : /_(invalid|invalid_image|unsupported_image)$/.test(code) ? 400 : /_(unavailable|storage_unavailable)$/.test(code) ? 503 : 409;

// A refused request or a failed chunk load still gets the operation's own error code.
const ERROR_PREFIX = {
  checkpoint: CHECKPOINT_ERROR_PREFIX,
  'agent-helper-template': 'agent_helper_template',
  'agent-icon': AGENT_ICON_ERROR_PREFIX,
  'folder-settings': FOLDER_SETTING_ERROR_PREFIX,
  'agent-instructions': AGENT_INSTRUCTIONS.prefix,
  'managed-parts': MANAGED_PARTS_PREFIX,
  'managed-skills': MANAGED_SKILLS_PREFIX,
  'managed-mcps': MANAGED_MCPS_PREFIX,
  'managed-templates': MANAGED_TEMPLATES_PREFIX,
  'managed-setup': MANAGED_SETUP_PREFIX,
  'agent-provider-skills': AGENT_PROVIDER_SKILLS.prefix,
  'agent-launch-catalog': LAUNCH_CATALOG_PREFIX,
  'agent-provider-mcp': AGENT_PROVIDER_MCP.prefix,
  'agent-permissions': AGENT_PERMISSIONS.prefix,
  'group-board': GROUP_BOARD_ERROR_PREFIX,
  'group-delete': GROUP_DELETE_PREFIX,
  'group-scope-apply': GROUP_SCOPE_APPLY_PREFIX,
  'group-scope': GROUP_SCOPE_ERROR_PREFIX,
} as const;
export type HostOperationKind = keyof typeof ERROR_PREFIX;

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
  // Capture each caller before waiting. Staging and submit must always use the same hosts.
  const load = lazyService(async () => {
    const { createHostOperationFeatures } = await import(/* webpackChunkName: "annex-host-operations" */ './annex-host-operation-features');
    return createHostOperationFeatures(() => deps.refreshSnapshot());
  });

  async function handleHostOperationRoute(ctx: AnnexRouteContext, match: RegExpMatchArray, route: HostOperationMatch): Promise<void> {
    if (privateRequestRefused(ctx)) return;
    const prefix = ERROR_PREFIX[route.kind];
    if (typeof prefix !== 'string' || !HOST_OPERATION_ACTIONS.includes(route.action)) { ctx.req.resume(); sendJson(ctx.res, 404, { error: 'not_found' }); return; }
    const caller = deps.callerOf(ctx), { principal, owner } = caller, current = caller.whileWaiting(() => new HostOperationError(`${prefix}_authorization_revoked`));
    try {
      current();
      let hosts = load();
      if (hosts instanceof Promise) {
        hosts = await hosts;
        current();
      }
      const feature = hosts.features[route.kind];
      let result: unknown;
      const operationRoute = route.action === 'submit' || route.action === 'status';
      if (route.action === 'status') result = feature.operations.status(owner, decodeURIComponent(match[1]), current);
      else if (route.action === 'view') result = await feature.read(match, current, owner, principal.fingerprint);
      else {
        let raw: unknown;
        try { raw = JSON.parse((await readCappedBody(ctx.req, operationRoute ? 4096 : feature.reviewBytes)).toString('utf8')); }
        catch (error) {
          // telemetry-exempt: a malformed or oversized body is answered to the caller.
          if (isBodyTooLarge(error)) sendJsonAndDrain(ctx.req, ctx.res, 413, { error: `${prefix}_too_large` });
          else sendJson(ctx.res, 400, { error: `${prefix}_invalid` });
          return;
        }
        current();
        if (operationRoute) {
          const peer = deps.findPeer(principal.fingerprint);
          if (!peer) throw new HostOperationError(`${prefix}_authorization_revoked`);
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
        if (!answer || typeof answer.assertRecoveryCurrent !== 'function') throw new HostOperationError(`${prefix}_authorization_revoked`);
        ctx.assertRecoveryCurrent = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, current, answer.assertRecoveryCurrent);
        result = answer.data;
      }
      if (Buffer.byteLength(JSON.stringify(result)) > feature.responseBytes) throw new HostOperationError(`${prefix}_unavailable`);
      if (route.privateRead) sendPrivateJson(ctx.res, 200, result, ctx.assertRecoveryCurrent!);
      else sendJson(ctx.res, operationRoute && ctx.method === 'POST' ? 202 : 200, result);
    } catch (error) {
      // telemetry-exempt: answered to the caller as a typed host-operation error code.
      const raw = error instanceof HostOperationError ? error.code : '';
      const code = raw.startsWith(`${prefix}_`) ? raw : raw ? `${prefix}_${raw}` : `${prefix}_unavailable`;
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
  const managedPayloadStageRoute = ({ prefix, oversize }: ManagedPayloadStage, kind: 'managedSkills' | 'managedMcps') => (action: ManagedPayloadStageAction) => Object.assign(async (ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> => {
    if (privateRequestRefused(ctx)) return;
    const caller = deps.callerOf(ctx), { owner } = caller, current = caller.whileWaiting(() => new HostOperationError(`${prefix}_authorization_revoked`));
    try {
      current();
      let hosts = load();
      if (hosts instanceof Promise) {
        hosts = await hosts;
        current();
      }
      const answer = await dispatchManagedPayloadStagingRoute({ prefix, oversize }, hosts[kind], {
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
  const managedSkillStageRoute = managedPayloadStageRoute(SKILL_STAGE, 'managedSkills'), managedMcpStageRoute = managedPayloadStageRoute(MCP_STAGE, 'managedMcps');
  return { hostOperationRoute, hostOperationRows, managedSkillStageRoute, managedMcpStageRoute };
}
