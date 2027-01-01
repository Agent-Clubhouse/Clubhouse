/** What another computer asks about agents here: listing, creating and deleting them, their runtime, and answering their permission requests. */
import * as path from 'path';
import { isDisposedAgent } from '../../shared/agent-helpers';
import { validateAgentGitName } from '../../shared/agent-name';
import type { RuntimeMode } from '../../shared/agent-runtime-switch';
import type { HelperDeleteChoice } from '../../shared/types';
import * as agentConfig from './agent-config';
import { deleteAgent, isAgentDeleteMode } from './agent-delete';
import { readAgentRuntimeInfo, RuntimeSwitchError, switchDurableAgentRuntime } from './agent-runtime-switch';
import { getAvailableOrchestrators } from './agent-system';
import { answerFailure, findMobileAgent, findProjectById, liveChatSessionId, routeProject } from './annex-agent-lookup';
import { detailedStatusCache } from './annex-agent-status';
import { stillAuthorized } from './annex-authorizer';
import { boundToolInput } from './annex-chat-bounds';
import { FULL_EVENT_MAX_BYTES, fullEventDigest, queuedPermissionReview, rememberReviewed, wasReviewed } from './annex-full-events';
import { operationOwner, sendOperationRefusal } from './annex-git-operation-routes';
import { sendConditionalJson, sendJson, sendJsonAndDrain } from './annex-http';
import { broadcastAndBuffer } from './annex-live-frames';
import { readCallerOf, readJsonBody, refuseIfAccessEnded } from './annex-peer-auth';
import * as permissionQueue from './annex-permission-queue';
import { reverseRequestLive } from './annex-reverse-io';
import { type AnnexRouteContext, boundedErrorMeta, isBodyTooLarge } from './annex-route';
import { replyToOperation } from './annex-route-sets';
import * as annexSettings from './annex-settings';
import { broadcastAgentChange, broadcastSnapshotRefresh, fenceRemovedAgents } from './annex-snapshot';
import { catalogOrchestration, mapDurableAgent } from './annex-snapshot-fields';
import { authorizerDeps, mobileCommands, serverGeneration, tlsServer } from './annex-sockets';
import { refusedAsDispatcherHelper } from './annex-terminals';
import { bindingManager } from './clubhouse-mcp/binding-manager';
import { appLog } from './log-service';
import { readCappedBody } from './mobile-attachments';
import * as mobileDispatcherHelpers from './mobile-dispatcher-helpers';
import * as projectStore from './project-store';

/** Whether a queued request's own agent is a Dispatcher helper; unreadable ownership counts as one. */
async function isDispatcherHelperRequest(agentId: string): Promise<boolean> {
  try {
    return (await mobileDispatcherHelpers.dispatcherHelperIdentity(liveChatSessionId)).ids.has(agentId);
  } catch (err) {
    // telemetry-exempt: the allow is refused as for a helper; deny still settles it.
    appLog('core:annex', 'warn', 'Dispatcher helper identity unreadable', { meta: boundedErrorMeta(err) });
    return true;
  }
}

async function handlePermissionResponse(
  ctx: AnnexRouteContext,
  agentId: string,
  body: Record<string, unknown>,
): Promise<void> {
  const { res, mobilePrincipal: principal } = ctx;
  const decision = body.decision as string | undefined;
  const requestId = body.requestId as string | undefined;

  if (!decision || (decision !== 'allow' && decision !== 'deny')) {
    sendJson(res, 400, { error: 'invalid_decision' });
    return;
  }

  if (!requestId) {
    sendJson(res, 400, { error: 'missing_request_id' });
    return;
  }

  // A frame this came from left out most of a large input, so it can't be approved from here.
  const queued = permissionQueue.listPending().find((p) => p.requestId === requestId);
  const truncated = !!queued && !!boundToolInput(queued.toolInput).toolInputTruncated;
  // A Dispatcher helper's cut request is never allowed remotely, whatever was reviewed: its whole input isn't served (#5685).
  if (decision === 'allow' && queued && truncated) {
    const helper = await isDispatcherHelperRequest(queued.agentId);
    // Ownership reads can outlast this request's authorization, whichever identity they return.
    if (refuseIfAccessEnded(ctx)) return;
    if (helper) {
      sendJson(res, 409, { error: 'incomplete_representation' });
      return;
    }
  }
  if (decision === 'allow' && queued && truncated
    && !wasReviewed(principal, mobileCommands.epoch, queuedPermissionReview(queued), typeof body.reviewedDigest === 'string' ? body.reviewedDigest : undefined)) {
    sendJson(res, 409, { error: 'incomplete_representation' });
    return;
  }

  // The agentId comes from the request path — bind the resolution to it so a
  // client can't resolve another agent's pending request by requestId alone.
  const result = permissionQueue.resolvePermissionDetailed(requestId, decision, {
    expectedAgentId: agentId,
    source: 'annex',
  });
  if (result.status === 'rejected') {
    const httpStatus = result.reason === 'agent_mismatch' ? 403 : 404;
    sendJson(res, httpStatus, {
      error: result.reason === 'agent_mismatch' ? 'agent_mismatch' : 'request_not_found',
    });
    return;
  }

  // Broadcast confirmation
  broadcastAndBuffer('permission:response', {
    requestId,
    agentId,
    decision,
  });

  // Clear the needs_permission detailed status
  if (detailedStatusCache.get(agentId)?.state === 'needs_permission') detailedStatusCache.delete(agentId);

  sendJson(res, 200, { ok: true, requestId, decision });
}

export async function handleStatusRoute(ctx: AnnexRouteContext): Promise<void> {
  const { res } = ctx;
  const settings = annexSettings.getSettings();
  const projects = await projectStore.list();
  let agentCount = 0;
  for (const p of projects) {
    const durables = await agentConfig.listDurable(p.path);
    agentCount += durables.filter((d) => !isDisposedAgent(d) && !d.controllerHelper).length;
  }
  sendJson(res, 200, {
    version: '1',
    deviceName: settings.deviceName,
    agentCount,
    orchestratorCount: getAvailableOrchestrators().length,
  });
}

export async function handleProjectsRoute(ctx: AnnexRouteContext): Promise<void> {
  const authorized = readCallerOf(ctx).waiting;
  sendConditionalJson(ctx, authorized, await projectStore.list());
}

export async function handleProjectAgentsRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  const authorized = readCallerOf(ctx).waiting;
  const projectId = decodeURIComponent(match[1]);
  const project = await routeProject(ctx, projectId);
  if (!project) return;
  const durables = (await agentConfig.listDurable(project.path)).filter((d) => !isDisposedAgent(d) && !d.controllerHelper);
  const policies = await catalogOrchestration(project.path, durables);
  sendConditionalJson(ctx, authorized, durables.map((d) => mapDurableAgent(d, projectId, policies, project.path)));
}

/** Whole queued request, fetched over the same authenticated pinned route as its answer. */
export async function handleFullQueuedPermissionRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (ctx.requireMtls()) return;
  const principal = ctx.mobilePrincipal;
  if (!principal) { sendJson(ctx.res, 403, { error: 'client_certificate_required' }); return; }
  let agentId: string, requestId: string;
  try { agentId = decodeURIComponent(match[1]); requestId = decodeURIComponent(match[2]); }
  catch { sendJson(ctx.res, 400, { error: 'invalid_path' }); return; /* telemetry-exempt: malformed path has no request content to log. */ }
  if (await refusedAsDispatcherHelper(ctx.res, agentId, {}, ctx)) return;
  if (refuseIfAccessEnded(ctx)) return;
  const request = permissionQueue.listPending().find(item => item.requestId === requestId && item.agentId === agentId);
  if (!request) { sendJson(ctx.res, 404, { error: 'request_not_found' }); return; }
  const event = queuedPermissionReview(request);
  const body = JSON.stringify({ version: 1, request, digest: fullEventDigest(event) });
  const bytes = Buffer.byteLength(body);
  if (bytes > FULL_EVENT_MAX_BYTES) { sendJson(ctx.res, 413, { error: 'event_too_large', bytes, maximumBytes: FULL_EVENT_MAX_BYTES }); return; }
  if (!stillAuthorized(ctx.principal, authorizerDeps)) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
  rememberReviewed(principal, mobileCommands.epoch, event);
  ctx.res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': bytes, 'Cache-Control': 'no-store' });
  ctx.res.end(body);
}

export async function handlePermissionResponseRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (ctx.requireMtls()) return;
  const agentId = decodeURIComponent(match[1]);
  readJsonBody(ctx, (body) => handlePermissionResponse(ctx, agentId, body));
}

export async function handleDurableCreationRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (ctx.requireMtls()) return;
  const project = await routeProject(ctx, decodeURIComponent(match[1]));
  if (!project) return;
  readJsonBody(ctx, async (body) => {
    const name = body.name as string;
    const color = body.color as string;
    if (!name || !color) { sendJson(ctx.res, 400, { error: 'name and color are required' }); return; }
    // The name becomes a folder and a git branch on this machine (#2221).
    const nameProblem = body.useWorktree !== false ? validateAgentGitName(name, 'folder') : null;
    if (nameProblem) { sendJson(ctx.res, 400, { error: 'invalid_name', message: nameProblem }); return; }
    await answerFailure(ctx, 'create_failed', async () => {
      const config = await agentConfig.createDurable(
        project.path,
        name,
        color,
        body.model as string | undefined,
        body.useWorktree !== false,
        body.orchestrator as string | undefined,
        typeof body.freeAgentMode === 'boolean' ? body.freeAgentMode : undefined,
        body.mcpIds as string[] | undefined,
      );
      broadcastAgentChange(project.id, config.id);
      sendJson(ctx.res, 201, config);
    });
  });
}

function isGroupMember(agentId: string): boolean {
  try { return bindingManager.getAllBindings().some((b) => b.agentId === agentId && b.targetKind === 'group-project'); }
  catch { return true; /* telemetry-exempt: unknown, so the change goes out as a whole snapshot */ }
}

export async function handleDurableDeleteRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (ctx.requireMtls()) return;
  const owner = operationOwner(ctx), generation = serverGeneration, originalServer = tlsServer;
  const projectId = decodeURIComponent(match[1]);
  const agentId = decodeURIComponent(match[2]);
  const project = await findProjectById(projectId);
  if (!project) { sendJson(ctx.res, 404, { error: 'project_not_found' }); return; }
  readJsonBody(ctx, async (body) => {
    // No default: a request that names no mode must not delete anything (#4504).
    const mode = body.mode;
    if (!isAgentDeleteMode(mode)) { sendOperationRefusal(ctx, body, owner, 400, { error: 'invalid_mode' }); return; }
    // A patch is written to a file chosen on this machine, which a remote can't do.
    if (mode === 'save-patch') { sendOperationRefusal(ctx, body, owner, 400, { error: 'save_patch_needs_file' }); return; }
    const helpers = body.helpers;
    if (helpers !== undefined && helpers !== 'dispose' && helpers !== 'keep') { sendOperationRefusal(ctx, body, owner, 400, { error: 'invalid_helpers' }); return; }
    const choice = helpers as HelperDeleteChoice | undefined;
    await replyToOperation(ctx, body, owner, async (current) => {
      const projects = await projectStore.list();
      const latest = projects.find((p) => p.id === projectId);
      if (latest?.path !== project.path || serverGeneration !== generation || tlsServer !== originalServer
        || (current ? !current() : ctx.res.destroyed || operationOwner(ctx) !== owner || !reverseRequestLive(ctx.req))) {
        return { status: 409, body: { error: 'operation_target_changed' }, notDispatched: true };
      }
      const inGroup = isGroupMember(agentId);
      try {
        // The same service as the local delete (#3199): an orchestrator's helpers
        // are settled first, and it refuses the same way (a choice to make, the Dispatcher).
        const result = await deleteAgent(project.path, agentId, { mode, helpers: choice });
        // Before either kind of refresh, for a build that has already read them.
        if (result.ok) fenceRemovedAgents({ projectId, agentIds: [agentId], removed: true });
        // Helpers can be in any project, and another project can have a live agent with the same id.
        const { disposedAgents, ...helperResult } = result.helpers ?? {};
        for (const helper of disposedAgents ?? []) {
          const owner = projects.find((p) => path.resolve(p.path) === path.resolve(helper.projectPath));
          if (owner) fenceRemovedAgents({ projectId: owner.id, agentIds: [helper.agentId], removed: true });
        }
        // Without projects, only where the loaded agents show they're gone. Kept helpers are listed too.
        if (!disposedAgents && result.helpers?.helperIds) for (const { id } of projects) fenceRemovedAgents({ projectId: id, agentIds: result.helpers.helperIds });
        // Disposed helpers leave every window even when the agent itself stayed.
        // Its helpers or its place in a group go with it, and only a snapshot shows those.
        if ((result.helpers?.helperIds?.length ?? 0) > 0 || (result.ok && inGroup)) broadcastSnapshotRefresh();
        else if (result.ok) broadcastAgentChange(project.id, agentId);
        // The paths stay on this computer.
        return { status: 200, body: { ...result, ...(result.helpers && { helpers: helperResult }) } };
      } catch (err) {
        // telemetry-exempt: answered to the caller as a 500 with the error's own message.
        return { status: 500, body: { error: err instanceof Error ? err.message : 'delete_failed' } };
      }
    });
  });
}

export async function handleWorktreeStatusRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  const authorized = readCallerOf(ctx).waiting;
  const agentId = decodeURIComponent(match[2]);
  const project = await routeProject(ctx, decodeURIComponent(match[1]));
  if (!project) return;
  await answerFailure(ctx, 'status_failed', async () => {
    const status = await agentConfig.getWorktreeStatus(project.path, agentId);
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    sendJson(ctx.res, 200, { ...status, trashOnDelete: true });
  });
}

/** A paired controller uses the same runtime-only transition as this host's local UI. */
export async function handleAgentRuntimeRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (ctx.requireMtls()) { if (ctx.method === 'POST') ctx.req.resume(); return; }
  try {
    const agentId = decodeURIComponent(match[1]);
    if (!agentId || agentId.length > 240) throw new RuntimeSwitchError('invalid_agent', 'Invalid agent identity.', 400);
    let input: { mode: RuntimeMode; expectedRuntime?: RuntimeMode } | undefined;
    if (ctx.method === 'POST') {
      const raw: unknown = JSON.parse((await readCappedBody(ctx.req, 1024)).toString('utf8'));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some((key) => key !== 'mode' && key !== 'expectedRuntime')) throw new RuntimeSwitchError('invalid_runtime', 'Choose Chat or Terminal.', 400);
      input = raw as typeof input;
      if (!input || input.mode !== 'chat' && input.mode !== 'terminal' || input.expectedRuntime !== undefined && input.expectedRuntime !== 'chat' && input.expectedRuntime !== 'terminal') throw new RuntimeSwitchError('invalid_runtime', 'Choose Chat or Terminal.', 400);
    }
    const version = projectStore.projectRegistryMutationState();
    const assertCurrent = () => {
      if (!stillAuthorized(ctx.principal, authorizerDeps) || ctx.principal?.via === 'reverse' && !reverseRequestLive(ctx.req)) throw new RuntimeSwitchError('authorization_revoked', 'Control access changed. Reconnect before trying again.', 403);
      const now = projectStore.projectRegistryMutationState();
      if (now.pending || now.generation !== version.generation) throw new RuntimeSwitchError('stale_state', 'The project changed. Refresh before trying again.');
    };
    assertCurrent();
    const target = await findMobileAgent(agentId);
    assertCurrent();
    if (!target) throw new RuntimeSwitchError('agent_not_found', 'This durable agent is no longer available.', 404);
    if (!input) { sendJson(ctx.res, 200, await readAgentRuntimeInfo(target.project, agentId, assertCurrent)); return; }
    const result = await switchDurableAgentRuntime(target.project, agentId, input.mode, assertCurrent, input.expectedRuntime);
    broadcastAgentChange(target.project.id, agentId);
    sendJson(ctx.res, 200, result);
  } catch (error) {
    // telemetry-exempt: each failure is answered with a typed refusal, and the unexpected one is logged below.
    if (isBodyTooLarge(error)) { sendJsonAndDrain(ctx.req, ctx.res, 413, { error: { code: 'too_large', message: 'Runtime request is too large.' } }); return; }
    if (error instanceof RuntimeSwitchError) { sendJson(ctx.res, error.status, { error: { code: error.code, message: error.message } }); return; }
    if (error instanceof SyntaxError || error instanceof URIError) { sendJson(ctx.res, 400, { error: { code: 'invalid_runtime', message: 'Invalid runtime request.' } }); return; }
    appLog('core:annex', 'warn', 'Runtime switch request failed', { meta: { code: 'runtime_switch_failed' } });
    sendJson(ctx.res, 409, { error: { code: 'runtime_switch_failed', message: 'The runtime request failed. The agent may be stopped. Check the host before retrying.' } });
  }
}
