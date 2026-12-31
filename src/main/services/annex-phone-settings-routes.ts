/**
 * What a phone reads to show settings: an agent's, the Dispatcher's, and the helper presets. `annex-server.ts` says who
 * is asking, through `deps`; a route asks again before it sends any settings.
 */
import { isDisposedAgent } from '../../shared/agent-helpers';
import { type HelperRoutingSettings, type QuotaView } from '../../shared/helper-routing';
import type { DurableAgentConfig, Project } from '../../shared/types';
import type { AnnexCaller } from './annex-caller';
import { sendConditionalJson, sendJson } from './annex-http';
import { type AnnexRouteContext, boundedErrorMeta } from './annex-route';
import { helperRoutingRevision } from './helper-routing';
import { logFailure } from './log-failure';
import { appLog } from './log-service';
import { buildAgentDetails, buildAgentSettings, buildAgentSettingsOptions } from './mobile-agents';
import { MobileControlError } from './mobile-control';
import { DISPATCHER_PROJECT_ID, activeDispatcher, isDisabledDispatcherId, isDispatcherProjectId } from './mobile-dispatcher';
import { buildDispatcherSettings, buildForgetConfirmation } from './mobile-dispatcher-settings';
import { mobileExecutionPolicies } from './mobile-execution-policy';
import { mobileHelperRouting } from './mobile-helper-routing';
import { HELPER_ROUTING_CACHE, helperRoutingCache } from './mobile-settings-cache';

/** `refresh=true` or `refresh=false`, undefined when it isn't there, null when it's anything else or repeated. */
function readRefreshParam(url: string | undefined): boolean | undefined | null {
  const values = new URL(url ?? '', 'http://annex').searchParams.getAll('refresh');
  if (values.length === 0) return undefined;
  if (values.length > 1 || (values[0] !== 'true' && values[0] !== 'false')) return null;
  return values[0] === 'true';
}

/** Whether a reading is due again while a warm copy could still be served. */
function quotaDueSoon(quota: QuotaView | undefined): boolean {
  return quota?.refreshAfterSeconds !== undefined && quota.refreshAfterSeconds * 1000 <= HELPER_ROUTING_CACHE.staleMs;
}

/** A countdown must not be served late, so an answer with one about to end isn't kept. */
function helperRoutingDueSoon(settings: HelperRoutingSettings): boolean {
  return Object.values(settings.providers).some(({ quota }) => quotaDueSoon(quota));
}

/**
 * What a helper-routing version covers: all of it but the clock. A quota's
 * countdown counts only when it's due, or every read would be a new version.
 */
function helperRoutingVersion(body: { providers: HelperRoutingSettings['providers']; serverTime: string }): unknown {
  const settled = (quota: QuotaView): QuotaView => (quotaDueSoon(quota) ? quota : { ...quota, refreshAfterSeconds: undefined });
  return {
    ...body,
    serverTime: undefined,
    providers: Object.fromEntries(Object.entries(body.providers).map(([id, entry]) => [id, {
      ...entry,
      quota: settled(entry.quota),
      ...('pools' in entry && entry.pools && { pools: entry.pools.map((pool) => ({ ...pool, quota: settled(pool.quota) })) }),
    }])),
  };
}

export interface PhoneSettingsRouteDeps {
  mobileCommands: { readonly epoch: string };
  /** The caller of a read whose answer carries this run's `epoch`: it stops waiting when that epoch ends too. */
  readCallerOf(ctx: AnnexRouteContext): AnnexCaller;
  findMobileAgent(agentId: string): Promise<{ project: Project; config: DurableAgentConfig } | null>;
  findProjectById(projectId: string): Promise<Project | undefined>;
  mobileLiveState(agentId: string): 'running' | 'starting' | undefined;
  executionPolicyOwner(fingerprint: string, epoch: string): string;
}

export function createPhoneSettingsRoutes({
  mobileCommands, readCallerOf, findMobileAgent, findProjectById, mobileLiveState, executionPolicyOwner,
}: PhoneSettingsRouteDeps) {
  /** A durable agent's editable settings and what each can be set to (#2452). */
  async function handleMobileAgentSettingsRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
    ctx.res.setHeader('Cache-Control', 'no-store');
    const principal = ctx.mobilePrincipal, epoch = mobileCommands.epoch, caller = readCallerOf(ctx), revoked = () => new MobileControlError('authorization_revoked', 403);
    const current = caller.whileTrusted(revoked), readCurrent = caller.whileWaiting(revoked);
    try {
      readCurrent();
      const refresh = readRefreshParam(ctx.url);
      if (refresh === null) { sendJson(ctx.res, 400, { error: 'invalid_query' }); return; }
      const info = await findMobileAgent(decodeURIComponent(match[1]));
      readCurrent();
      if (!info || isDisposedAgent(info.config)) { sendJson(ctx.res, 404, { error: 'agent_not_found' }); return; }
      const selected = structuredClone(info.config), project = { id: info.project.id, path: info.project.path };
      const dispatcher = project.id === DISPATCHER_PROJECT_ID;
      const [settings, options, details] = await Promise.all([
        buildAgentSettings(project, selected, mobileLiveState(selected.id), { dispatcher, policyRead: true }),
        buildAgentSettingsOptions(project.path, { refresh: refresh === true }),
        buildAgentDetails(project, selected, { dispatcher }),
      ]);
      readCurrent();
      const { executionPolicy: policyFacts, mcpIsolationFacts, ...baseSettings } = settings;
      const reviewFacts = policyFacts ?? mcpIsolationFacts;
      let expectedState: string | undefined;
      if (reviewFacts) {
        try {
          expectedState = await mobileExecutionPolicies.issue(project, selected, reviewFacts,
            executionPolicyOwner(principal!, epoch), current, principal!.toLowerCase());
        } catch (error) {
          // Optional edit-handle admission must not disable the existing settings read.
          // telemetry-exempt: expose neither a private handle nor admission internals.
          if (error instanceof MobileControlError && error.code === 'authorization_revoked') throw error;
        }
      }
      readCurrent();
      const body = { version: 1, epoch, ...baseSettings, options, details };
      if (expectedState) {
        // A one-use handle is never kept, versioned or compressed: a whole answer each time, under the `no-store` set above.
        sendJson(ctx.res, 200, {
          ...body,
          ...(policyFacts && { executionPolicy: { ...policyFacts, expectedState } }),
          ...(mcpIsolationFacts && { mcpIsolation: { version: 1, expectedState } }),
        });
        return;
      }
      sendConditionalJson(ctx, caller.waiting, body);
    } catch (error) {
      // telemetry-exempt: config/authority failures expose neither private handles nor raw settings.
      if (!(error instanceof MobileControlError)) {
        appLog('core:annex', 'warn', 'Mobile agent settings read failed', { meta: boundedErrorMeta(error) });
      }
      sendJson(ctx.res, error instanceof MobileControlError ? error.statusCode : 500, { error: error instanceof MobileControlError ? error.code : 'agent_settings_failed' });
    }
  }

  /**
   * Settings > Dispatcher (#3206): Behavior, models, identity, personality, usage and the confirmations.
   * 404 while it is off, with Forget everything's confirmation once it exists, as the desktop offers it then (#4663).
   */
  async function handleMobileDispatcherSettingsRoute(ctx: AnnexRouteContext): Promise<void> {
    const authorized = readCallerOf(ctx).waiting;
    try {
      const settings = await buildDispatcherSettings(ctx.mobilePrincipal);
      if (!settings) {
        const forget = await buildForgetConfirmation(ctx.mobilePrincipal);
        // The confirmation is this phone's own, so it's checked again after the read, as the whole answer is.
        if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
        sendJson(ctx.res, 404, { error: 'dispatcher_off', ...(forget && { forgetEverything: forget }) });
        return;
      }
      sendConditionalJson(ctx, authorized, { version: 1, epoch: mobileCommands.epoch, ...settings });
    } catch (err) {
      // telemetry-exempt: read errors are bounded in the API response, and logged here.
      logFailure('core:annex', 'Dispatcher settings read failed', err);
      sendJson(ctx.res, 500, { error: 'dispatcher_settings_failed' });
    }
  }

  /** Helper presets, app-wide or for an agent's or project's Auto setting (#2671). No filter returns every label family too. */
  async function handleMobileHelperRoutingRoute(ctx: AnnexRouteContext): Promise<void> {
    const authorized = readCallerOf(ctx).waiting;
    try {
      const query = new URL(ctx.req.url ?? '', 'http://annex').searchParams;
      const refresh = readRefreshParam(ctx.req.url);
      if (refresh === null) { sendJson(ctx.res, 400, { error: 'invalid_query' }); return; }
      const agentId = query.get('agentId') ?? undefined;
      const projectId = query.get('projectId') ?? undefined;
      const agent = agentId ? await findMobileAgent(agentId) : undefined;
      if (agentId && !agent && !isDisabledDispatcherId(agentId)) { sendJson(ctx.res, 404, { error: 'agent_not_found' }); return; }
      const project = projectId && !isDispatcherProjectId(projectId) ? await findProjectById(projectId) : undefined;
      if (projectId && !project) { sendJson(ctx.res, 404, { error: 'project_not_found' }); return; }
      // The Dispatcher's folder has no project of its own, and it can't use presets.
      const routingProject = project ?? (agentId && activeDispatcher(agentId) ? undefined : agent?.project);
      const revision = helperRoutingRevision();
      const key = JSON.stringify([revision, routingProject?.path ?? null, agentId ?? null, agent?.project.path ?? null, agent?.config ?? null,
        !!agentId && (!!activeDispatcher(agentId) || isDisabledDispatcherId(agentId))]);
      const settings = await helperRoutingCache.get(key, () => mobileHelperRouting({ projectPath: routingProject?.path, agentId, agent, refresh }),
        { refresh: refresh === true, keep: (value) => helperRoutingRevision() === revision && !helperRoutingDueSoon(value) });
      const body = { version: 1, epoch: mobileCommands.epoch, ...settings, serverTime: new Date(Date.now()).toISOString() };
      sendConditionalJson(ctx, authorized, body, helperRoutingVersion(body));
    } catch (err) {
      // telemetry-exempt: read errors are bounded in the API response, and logged here.
      logFailure('core:annex', 'Helper presets read failed', err);
      sendJson(ctx.res, 500, { error: 'helper_routing_failed' });
    }
  }

  return { handleMobileAgentSettingsRoute, handleMobileDispatcherSettingsRoute, handleMobileHelperRoutingRoute };
}
