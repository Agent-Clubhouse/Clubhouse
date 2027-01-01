/** Group projects as another computer reads and changes them. */
import { decodeDigestSince, SINCE_CHANNELS_PARAM } from '../../shared/digest-since';
import type { DigestSince } from '../../shared/group-project-types';
import { HUMAN_GROUP_ROLES_LIMITS, isHumanGroupRoleChange } from '../../shared/human-group-roles';
import { getProvider } from '../orchestrators';
import { agentRegistry } from './agent-registry';
import { getAgentRuntime } from './agent-runtime';
import { injectPtyText } from './agent-runtime/pty-input';
import { isAgentWaitingError } from './agent-runtime/terminal-input-guard';
import { answerFailure, routeGroupProject } from './annex-agent-lookup';
import { isAgentRunning } from './annex-agent-status';
import { type AnnexPrincipal, stillAuthorized } from './annex-authorizer';
import { isDesktopNetworkMember } from './annex-details-routes';
import * as annexEventBus from './annex-event-bus';
import { sendJson } from './annex-http';
import { callerOf, readCallerOf, readJsonBody } from './annex-peer-auth';
import { sendPrivateJson } from './annex-private-read';
import { reverseRequestLive } from './annex-reverse-io';
import { type AnnexRouteContext, isBodyTooLarge, privateRequestRefused, queryOf } from './annex-route';
import { authorizerDeps, controllerSurface, findPairedPeer, humanPairings } from './annex-sockets';
import { bindingManager } from './clubhouse-mcp/binding-manager';
import { deliverWithRuntime } from './deliver-with-runtime';
import { groupProjectHost } from './group-project-host';
import { postLegacyGroupMessage } from './group-project-legacy-message';
import { humanGroupRoles, HumanGroupRolesError } from './human-group-roles';
import { logFailure } from './log-failure';
import { readCappedBody } from './mobile-attachments';
import { MobileControlError } from './mobile-control';
import { withSettingsSurface } from './settings-audit';

export async function handleGroupProjectPatchRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (ctx.requireMtls()) return;
  const gpId = decodeURIComponent(match[1]);
  if (!await routeGroupProject(ctx, gpId)) return;
  readJsonBody(ctx, async ({ name, description, instructions, metadata }) => {
    const fields = Object.fromEntries(Object.entries({ name, description, instructions, metadata }).filter(([, value]) => value !== undefined));
    if (Object.keys(fields).length === 0) { sendJson(ctx.res, 400, { error: 'no_fields_to_update' }); return; }
    await answerFailure(ctx, 'update_failed', async () => {
      const updated = await groupProjectHost.update(gpId, fields, { author: { label: 'user' } });
      if (!updated) { sendJson(ctx.res, 404, { error: 'group_project_not_found' }); return; }
      annexEventBus.emitGroupProjectChanged('updated', updated);
      sendJson(ctx.res, 200, updated);
    });
  });
}

export async function handleGroupProjectBulletinProtectionRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (ctx.requireMtls()) return;
  const gpId = decodeURIComponent(match[1]);
  const topic = decodeURIComponent(match[2]);
  readJsonBody(ctx, async ({ isProtected }) => {
    if (typeof isProtected !== 'boolean') { sendJson(ctx.res, 400, { error: 'isProtected (boolean) is required' }); return; }
    await answerFailure(ctx, 'protection_failed', async () => {
      await groupProjectHost.setTopicProtected(gpId, topic, isProtected, { author: { label: 'user' } });
      sendJson(ctx.res, 200, { ok: true });
    }, 400);
  });
}

export async function handleGroupProjectGetRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  const gpId = decodeURIComponent(match[1]);
  const project = await routeGroupProject(ctx, gpId);
  if (!project) return;
  let members: Array<{ agentId: string; agentName: string; status: string }> = [];
  try {
    const allBindings = bindingManager.getAllBindings();
    members = allBindings
      .filter(b => b.targetKind === 'group-project' && b.targetId === gpId)
      .map(b => ({
        agentId: b.agentId,
        agentName: b.agentName || b.agentId,
        status: isAgentRunning(b.agentId) ? 'connected' : 'sleeping',
      }));
  } catch { /* telemetry-exempt: member status is a best-effort enrichment; the project is returned without it. */ }
  sendJson(ctx.res, 200, { ...project, members });
}

export async function handleGroupProjectDigestRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  const authorized = readCallerOf(ctx).waiting;
  const gpId = decodeURIComponent(match[1]);
  if (!await routeGroupProject(ctx, gpId)) return;
  const query = queryOf(ctx);
  let since: DigestSince | undefined;
  try {
    since = decodeDigestSince(query.get('since'), query.get(SINCE_CHANNELS_PARAM));
  } catch (err) {
    // telemetry-exempt: logged by logFailure and answered as invalid_since.
    logFailure('core:annex-server', 'Rejected bulletin digest request with invalid since', err, { gpId });
    sendJson(ctx.res, 400, { error: 'invalid_since' });
    return;
  }
  const digest = await groupProjectHost.readDigest(gpId, since);
  if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
  sendJson(ctx.res, 200, digest, ctx.req);
}

/** Messages of one topic, or of all of them when the route names none. */
export async function handleGroupProjectMessagesRoute(ctx: AnnexRouteContext, match: RegExpMatchArray, allTopics: boolean): Promise<void> {
  const authorized = readCallerOf(ctx).waiting;
  const gpId = decodeURIComponent(match[1]);
  const topic = allTopics ? undefined : decodeURIComponent(match[2]);
  if (!await routeGroupProject(ctx, gpId)) return;
  const query = queryOf(ctx);
  const since = query.get('since') || undefined;
  const limit = query.get('limit') ? parseInt(query.get('limit')!, 10) : undefined;
  const messages = topic === undefined
    ? await groupProjectHost.readAll(gpId, since, limit) : await groupProjectHost.readTopic(gpId, topic, since, limit);
  if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
  sendJson(ctx.res, 200, messages, ctx.req);
}

export async function handleGroupProjectPostMessageRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (ctx.requireMtls()) return;
  const gpId = decodeURIComponent(match[1]);
  if (!await routeGroupProject(ctx, gpId)) return;
  readJsonBody(ctx, async (body) => {
    const sender = body.sender as string;
    const topic = body.topic as string;
    const msgBody = body.body as string;
    if (!sender || !topic || !msgBody) { sendJson(ctx.res, 400, { error: 'sender, topic, and body are required' }); return; }
    if (topic === 'system') { sendJson(ctx.res, 400, { error: 'system topic is reserved' }); return; }
    await answerFailure(ctx, 'post_failed', async () => {
      // A phone or controller posts for the person (#3363's author).
      const message = await groupProjectHost.post(gpId, sender, topic, msgBody, { author: { label: 'user' } });
      if (!message.pending) annexEventBus.emitBulletinMessage(gpId, message);
      sendJson(ctx.res, 201, message);
    }, 400);
  });
}

/** Human role changes on this desktop only. Network desktops retain their existing gate;
 * a directly paired phone uses its original human pairing, never an agent or peer-selected host.
 */
export async function handleGroupProjectRolesRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (privateRequestRefused(ctx)) return;
  const peer = findPairedPeer(ctx.principal.fingerprint);
  const phone = peer?.kind === 'phone' && ctx.principal.via === 'direct';
  const caller = callerOf(ctx, () => ctx.reauthorize().ok && reverseRequestLive(ctx.req) && (phone || isDesktopNetworkMember(principal.fingerprint)));
  const { principal, owner } = caller, current = caller.whileTrusted(() => new HumanGroupRolesError('group_roles_authorization_revoked'));
  ctx.assertRecoveryCurrent = current;
  const id = decodeURIComponent(match[1]);
  try {
    current(); let data: unknown;
    if (ctx.method === 'GET') data = match[2] ? humanGroupRoles.outcome(owner, id, decodeURIComponent(match[2]), current) : await humanGroupRoles.read(owner, id, current);
    else {
      let raw: unknown;
      try { raw = JSON.parse((await readCappedBody(ctx.req, HUMAN_GROUP_ROLES_LIMITS.bodyBytes)).toString('utf8')); }
      catch (error) { current(); sendJson(ctx.res, isBodyTooLarge(error) ? 413 : 400, { error: 'group_roles_invalid' }); return; /* telemetry-exempt: a malformed or oversized body is answered to the caller */ }
      current();
      if (!isHumanGroupRoleChange(raw) || raw.groupProjectId !== id) throw new HumanGroupRolesError('group_roles_invalid');
      data = await withSettingsSurface(controllerSurface(peer!), principal.fingerprint, () => humanGroupRoles.submit(owner, raw, current, ctx.trackOperation));
    }
    current();
    sendPrivateJson(ctx.res, ctx.method === 'POST' ? 202 : 200, data, current);
  } catch (error) {
    // telemetry-exempt: answered to the caller as a typed group-roles error code.
    let code = error instanceof HumanGroupRolesError ? error.code : 'group_roles_unavailable';
    try { current(); } catch { code = 'group_roles_authorization_revoked'; /* telemetry-exempt: a revoked authorization is answered to the caller as a 403 */ }
    sendJson(ctx.res, code === 'group_roles_authorization_revoked' ? 403 : code === 'group_roles_invalid' ? 400
      : code === 'group_roles_outcome_unknown' || code === 'group_roles_target_unavailable' ? 404 : code === 'group_roles_busy' ? 429 : 409, { error: code });
  }
}

/** Restart release uses the accepted device's pin and pairing, not a live request or socket. */
export function captureRestartSender(principal: AnnexPrincipal): () => void {
  const original = { ...principal };
  const pairing = humanPairings.capture(original.fingerprint);
  return () => {
    if (!pairing.key || !pairing.current() || !stillAuthorized(original, authorizerDeps)) throw new MobileControlError('authorization_revoked', 403);
  };
}

export async function handleGroupProjectInjectRoute(ctx: AnnexRouteContext): Promise<void> {
  if (ctx.requireMtls()) return;
  const stillAllowed = captureRestartSender(ctx.principal);
  readJsonBody(ctx, async (body) => {
    const agentId = body.agentId as string;
    const message = body.message as string;
    if (!agentId || !message) { sendJson(ctx.res, 400, { error: 'agentId and message are required' }); return; }
    const reg = agentRegistry.get(agentId);
    if (!reg) { sendJson(ctx.res, 404, { error: 'agent_not_found' }); return; }
    await answerFailure(ctx, 'inject_failed', async () => {
      const runtime = getAgentRuntime(agentId);
      if (runtime?.kind === 'pty') {
        const timing = getProvider(reg.orchestrator)?.getPasteSubmitTiming() ?? { initialDelayMs: 350, retryDelayMs: 300, finalCheckDelayMs: 250, chunkSize: 512, chunkDelayMs: 30 };
        try { await injectPtyText(agentId, message, timing); }
        catch (err) {
          // telemetry-exempt: an expected refusal, answered with its reason; anything else goes to answerFailure
          if (!isAgentWaitingError(err)) throw err;
          sendJson(ctx.res, 409, { error: err.code, message: err.message });
          return;
        }
      } else if (runtime) {
        await deliverWithRuntime(runtime, message, {
          asleep: 'refuse', busy: 'send', options: { source: 'annex', stillAllowed },
        }, () => new Error(`Chat session for ${agentId} is not running`));
      }
      sendJson(ctx.res, 200, { ok: true });
    });
  });
}

/** Deletes one message, or the whole topic when the route names no message. */
export async function handleGroupProjectDeleteRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (ctx.requireMtls()) return;
  const [gpId, topic, msgId] = match.slice(1).map((part) => decodeURIComponent(part));
  const by = { author: { label: 'user' } } as const;
  await answerFailure(ctx, 'delete_failed', async () => sendJson(ctx.res, 200, {
    deleted: msgId === undefined ? await groupProjectHost.deleteTopic(gpId, topic, by) : await groupProjectHost.deleteMessage(gpId, topic, msgId, by),
  }));
}

export async function handleGroupProjectShoulderTapRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (ctx.requireMtls()) return;
  const gpId = decodeURIComponent(match[1]);
  const project = await routeGroupProject(ctx, gpId);
  if (!project) return;
  readJsonBody(ctx, async (body) => {
    const sender = (body.sender as string) || 'remote';
    const targetAgentId = (body.targetAgentId as string) || null;
    const message = body.message as string;
    if (!message) { sendJson(ctx.res, 400, { error: 'message is required' }); return; }
    await answerFailure(ctx, 'shoulder_tap_failed', async () => {
      // Deprecated route retained for older phones and supported plugin APIs.
      // Direct messages are durable inbox posts; announcements live in general.
      // Same person author as bulletin posts; OTHER_DESKTOP also rejects agent-driven plugin calls.
      const posted = await postLegacyGroupMessage(groupProjectHost, project, sender, targetAgentId, message, { label: 'user' });
      if (!posted) { sendJson(ctx.res, 404, { error: 'group_project_member_not_found' }); return; }
      if (!posted.pending) annexEventBus.emitBulletinMessage(gpId, posted);
      sendJson(ctx.res, 200, { taskId: posted.id, delivered: [], failed: [], message: posted, deprecated: true });
    });
  });
}

export async function handleGroupProjectPollingRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (ctx.requireMtls()) return;
  const gpId = decodeURIComponent(match[1]);
  readJsonBody(ctx, async (body) => {
    if (typeof body.enabled !== 'boolean') { sendJson(ctx.res, 400, { error: 'enabled (boolean) is required' }); return; }
    await answerFailure(ctx, 'set_polling_failed', async () => {
      // Deprecated compatibility route: no caller can restart a polling loop.
      if (!await groupProjectHost.get(gpId)) { sendJson(ctx.res, 404, { error: 'group_project_not_found' }); return; }
      sendJson(ctx.res, 200, { pollingEnabled: false, mode: 'notices', members: await groupProjectHost.resolveMembers(gpId), deprecated: true });
    });
  });
}
