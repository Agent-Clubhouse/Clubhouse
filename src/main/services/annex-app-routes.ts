/** Routes about this computer as a whole: its status, settings, Actions a person runs, marketplace, whether it is available, links between projects, and handoff rules. */
import type { RemoteMarketplaceIntent } from '../../shared/annex-marketplace';
import { lazyService } from '../util/lazy-service';
import { AnnexActionsError } from './annex-actions';
import { HelperSettingsError } from './annex-helper-settings';
import { sendJson } from './annex-http';
import { MarketplaceRefusal } from './annex-marketplace';
import { annexMarketplace } from './annex-marketplace-host';
import { callerOf, readJsonBody } from './annex-peer-auth';
import * as annexPeers from './annex-peers';
import { type AnnexRouteContext, isBodyTooLarge, privateRequestRefused } from './annex-route';
import { agentCallPeer } from './annex-route-sets';
import { controllerSurface, findPairedPeer } from './annex-sockets';
import { HostAvailabilityError } from './host-availability';
import { readCappedBody } from './mobile-attachments';
import { patchRemoteAppSettings, readRemoteAppSettings, RemoteAppSettingsError, remoteAppSettingsFence, remoteAppSettingsReply } from './remote-app-settings';
import { HandoffPolicyError } from './remote-handoff-policy';
import { remoteHandoffPolicy } from './remote-handoff-policy-host';
import { dispatchHandoffPolicyRoute } from './remote-handoff-policy-routes';
import { RelationshipError, RemoteRelationships } from './remote-relationships';
import { HostRelationshipDependencies } from './remote-relationships-host';
import { dispatchRelationshipRoute, type RelationshipRouteRequest } from './remote-relationships-routes';
import { withSettingsSurface } from './settings-audit';
import { readStartupStatus } from './startup-status';

const relationshipOperations = new RemoteRelationships(new HostRelationshipDependencies());
/** Includes sockets still waiting for a TLS handshake, HTTP headers, or a WebSocket upgrade. */
export const incomingSockets = new Set<import('stream').Duplex>();
/**
 * Underlying sockets executing a PATCH /api/v1/app/settings request (e.g., annex.on=false
 * or annex.reset) that may call stop() before the 409 committed reply is written.
 */
export const appSettingsShutdownGraceSockets = new Map<import('stream').Duplex, { count: number; deferred: boolean }>();

function resolveTrackedSocket(socket: import('stream').Duplex | null | undefined): import('stream').Duplex | null {
  if (!socket) return null;
  if (incomingSockets.has(socket)) return socket;
  const parent = (socket as { _parent?: import('stream').Duplex })._parent;
  if (parent && incomingSockets.has(parent)) return parent;
  return null;
}

export async function handleAnnexStatusRoute(ctx: AnnexRouteContext): Promise<void> {
  if (ctx.requireMtls()) return;
  if (!agentCallPeer(ctx)) { sendJson(ctx.res, 403, { error: 'not_a_computer' }); return; }
  const query = new URL(ctx.url, 'http://annex').searchParams;
  if ([...query.keys()].some((key) => key !== 'debug') || (query.has('debug') && query.get('debug') !== '1')) {
    sendJson(ctx.res, 400, { error: 'invalid_arguments' }); return;
  }
  const { getAnnexStatus } = await import('./annex-status');
  if (ctx.requireMtls()) return;
  if (!agentCallPeer(ctx)) { sendJson(ctx.res, 403, { error: 'not_a_computer' }); return; }
  sendJson(ctx.res, 200, getAnnexStatus({ debug: query.get('debug') === '1' }));
}

const loadActionsHost = lazyService(() => import('./annex-actions-host'));

/** Dedicated human Actions surface, independent of cross-host Action targets and the mobile command allowlist. */
export async function handleHumanActionsRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (privateRequestRefused(ctx)) return;
  const caller = callerOf(ctx), { owner } = caller, current = caller.whileTrusted(() => new AnnexActionsError('action_authorization_revoked'));
  try {
    current();
    let raw: unknown;
    if (ctx.method === 'POST') {
      try { raw = JSON.parse((await readCappedBody(ctx.req, 512 * 1024)).toString('utf8')); }
      catch (err) { sendJson(ctx.res, isBodyTooLarge(err) ? 413 : 400, { error: 'invalid_action_intent' }); return; /* telemetry-exempt: a malformed or oversized body is answered to the caller */ }
      current();
    }
    let host = loadActionsHost();
    if (host instanceof Promise) {
      host = await host;
      current();
    }
    const { annexActions } = host;
    let result: unknown;
    if (ctx.method === 'POST') result = await annexActions.submit(owner, raw, current);
    else if (ctx.url === '/api/v1/actions/admission') result = annexActions.admission(owner, current);
    else if (ctx.url.startsWith('/api/v1/actions/history/')) result = annexActions.history(decodeURIComponent(match[1]), current);
    else if (match[1]) result = annexActions.status(owner, decodeURIComponent(match[1]), current);
    else result = await annexActions.catalog(current);
    current();
    if (Buffer.byteLength(JSON.stringify(result)) > 3 * 1024 * 1024) throw new AnnexActionsError('actions_response_too_large');
    sendJson(ctx.res, 200, result);
  } catch (err) {
    // telemetry-exempt: answered to the caller as a typed actions error code.
    const code = err instanceof AnnexActionsError ? err.code : 'actions_unavailable';
    sendJson(ctx.res, code === 'action_authorization_revoked' ? 403 : code === 'action_outcome_unknown' ? 404 : code === 'action_intent_conflict' ? 409 : 400, { error: code });
  }
}

/** Marketplace operations are accepted once under the original paired human-surface authority.
 * Ending the submission HTTP response is not cancellation; callers query the accepted outcome. */
export async function handleMarketplaceRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (ctx.requireMtls()) { ctx.req.resume(); return; }
  const caller = callerOf(ctx), { owner } = caller, current = caller.whileTrusted(() => new MarketplaceRefusal('marketplace_authorization_revoked'));
  try {
    current();
    if (ctx.method === 'GET') {
      const result = match[1] ? annexMarketplace.status(owner, decodeURIComponent(match[1])) : await annexMarketplace.catalog(owner, current);
      current(); sendJson(ctx.res, 200, result); return;
    }
    let body: unknown;
    try { body = JSON.parse((await readCappedBody(ctx.req, 4096)).toString('utf8')); }
    catch { sendJson(ctx.res, 400, { error: 'invalid_marketplace_intent' }); return; /* telemetry-exempt: a malformed body is answered to the caller */ }
    if (ctx.requireMtls()) return;
    current();
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(k => k !== 'operation' && k !== 'review')) throw new MarketplaceRefusal('invalid_marketplace_intent');
    const result = await annexMarketplace.submit(owner, body as RemoteMarketplaceIntent, current);
    current(); sendJson(ctx.res, 202, result);
  } catch (error) {
    // telemetry-exempt: answered to the caller as a typed marketplace error code.
    const code = error instanceof MarketplaceRefusal ? error.code : 'marketplace_host_unavailable';
    sendJson(ctx.res, code === 'marketplace_authorization_revoked' ? 403 : code === 'marketplace_outcome_unknown' ? 404 : code.includes('stale') || code.includes('expired') || code.includes('conflict') ? 409 : 400, { error: code });
  }
}

export async function handleAppSettingsRoute(ctx: AnnexRouteContext): Promise<void> {
  if (privateRequestRefused(ctx)) return;
  const trust = () => { const peer = findPairedPeer(ctx.principal.fingerprint); return peer ? JSON.stringify(annexPeers.trustOf(peer)) : null; };
  const check = remoteAppSettingsFence(trust, callerOf(ctx).waiting);
  if (ctx.method === 'GET') { check(); sendJson(ctx.res, 200, readRemoteAppSettings()); return; }
  readJsonBody(ctx, async (body) => {
    const reqSocket = ctx.req.socket;
    const trackedSocket = resolveTrackedSocket(reqSocket);
    if (trackedSocket) {
      const existing = appSettingsShutdownGraceSockets.get(trackedSocket);
      if (existing) existing.count++;
      else appSettingsShutdownGraceSockets.set(trackedSocket, { count: 1, deferred: false });
    }
    const answer = (status: number, reply: unknown): void => {
      if (ctx.res.headersSent || ctx.res.destroyed) return;
      if (trackedSocket && appSettingsShutdownGraceSockets.get(trackedSocket)?.deferred) ctx.res.setHeader('Connection', 'close');
      if (!ctx.res.writableEnded) sendJson(ctx.res, status, reply);
    };
    try {
      const peer = findPairedPeer(ctx.principal.fingerprint);
      const result = await withSettingsSurface(peer ? controllerSurface(peer) : 'annex_desktop', ctx.principal.fingerprint,
        () => patchRemoteAppSettings(body, check));
      const reply = remoteAppSettingsReply(result, check);
      answer(reply.status, reply.body);
    } catch (error) {
      // telemetry-exempt: answered to the caller as a typed settings error code.
      const code = error instanceof RemoteAppSettingsError ? error.code : 'settings_write_failed';
      answer(code === 'authorization_changed' ? 403 : code === 'settings_changed' || code === 'settings_unreadable' || code === 'setting_unavailable' ? 409 : code === 'invalid_settings' ? 400 : 500, { error: code });
    } finally {
      if (trackedSocket) {
        const grace = appSettingsShutdownGraceSockets.get(trackedSocket);
        if (grace) {
          grace.count--;
          const last = grace.count <= 0;
          if (last) appSettingsShutdownGraceSockets.delete(trackedSocket);
          if (grace.deferred && last) {
            const finishClose = () => {
              if (reqSocket && !reqSocket.destroyed) reqSocket.end();
              else if (!trackedSocket.destroyed) trackedSocket.end();
            };
            if (ctx.res.destroyed || ctx.res.writableFinished) finishClose();
            else ctx.res.once('finish', finishClose);
          }
        }
      }
    }
  });
}

/** Only the selected host's three existing helper defaults; no generic app/orchestration writer. */
export async function handleHumanHelperSettingsRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (privateRequestRefused(ctx)) return;
  const caller = callerOf(ctx), { principal, owner } = caller, current = caller.whileTrusted(() => new HelperSettingsError('helper_settings_authorization_revoked'));
  try {
    current(); const { annexHelperSettings } = await import('./annex-helper-settings-host');
    let result: unknown;
    if (ctx.method === 'POST') {
      let raw: unknown;
      try { raw = JSON.parse((await readCappedBody(ctx.req, 4096)).toString('utf8')); }
      catch (err) { sendJson(ctx.res, isBodyTooLarge(err) ? 413 : 400, { error: 'invalid_helper_settings_intent' }); return; /* telemetry-exempt: a malformed or oversized body is answered to the caller */ }
      current();
      const peer = findPairedPeer(principal.fingerprint)!;
      result = await withSettingsSurface(controllerSurface(peer), undefined, () => annexHelperSettings.submit(owner, raw, current));
    } else if (ctx.url === '/api/v1/helper-settings/admission') result = annexHelperSettings.admission(owner, current);
    else if (match[1]) result = annexHelperSettings.status(owner, decodeURIComponent(match[1]), current);
    else result = await annexHelperSettings.read(current);
    current();
    if (Buffer.byteLength(JSON.stringify(result)) > 256 * 1024) throw new HelperSettingsError('helper_settings_response_too_large');
    sendJson(ctx.res, 200, result);
  } catch (err) {
    // telemetry-exempt: answered to the caller as a typed helper-settings error code.
    const code = err instanceof HelperSettingsError ? err.code : 'helper_settings_unavailable';
    sendJson(ctx.res, code === 'helper_settings_authorization_revoked' ? 403 : code === 'helper_settings_outcome_unknown' ? 404 : code === 'helper_settings_intent_conflict' ? 409 : 400, { error: code });
  }
}

const HOST_AVAILABILITY_STATUS: Record<HostAvailabilityError['code'], number> = {
  invalid_availability_change: 400,
  availability_authorization_changed: 403,
  availability_changed: 409,
  availability_unreadable: 409,
  availability_outcome_unknown: 409,
  availability_unsupported: 422,
};
export async function handleHostAvailabilityRoute(ctx: AnnexRouteContext): Promise<void> {
  if (privateRequestRefused(ctx)) return;
  const caller = callerOf(ctx), { principal } = caller, current = caller.whileWaiting(() => new HostAvailabilityError('availability_authorization_changed'));
  const refuse = (error: unknown) => {
    if (ctx.res.destroyed || ctx.res.writableEnded) return;
    if (error instanceof HostAvailabilityError) sendJson(ctx.res, HOST_AVAILABILITY_STATUS[error.code], { error: error.code });
    else sendJson(ctx.res, 500, { error: 'availability_unconfirmed' });
  };
  try {
    current();
    const host = await import('./host-availability-host');
    current();
    if (ctx.method === 'GET') { const view = host.hostAvailability.read(); current(); sendJson(ctx.res, 200, view); return; }
    readJsonBody(ctx, async body => {
      try {
        current();
        const peer = findPairedPeer(principal.fingerprint)!;
        const result = await withSettingsSurface(controllerSurface(peer), principal.fingerprint, () => host.changeHostAvailability(body, current));
        current();
        sendJson(ctx.res, 200, result);
      } catch (error) { refuse(error); /* telemetry-exempt: refuse() answers the caller with a typed error */ }
    });
  } catch (error) { refuse(error); /* telemetry-exempt: refuse() answers the caller with a typed error */ }
}

/** The person's selected-host controls, using the original effective pairing through the actual writer. */
export async function handleRelationshipsRoute(ctx: AnnexRouteContext, operation: RelationshipRouteRequest['operation'], match: RegExpMatchArray): Promise<void> {
  if (privateRequestRefused(ctx)) return;
  const caller = callerOf(ctx), { owner } = caller, current = caller.whileWaiting(() => new RelationshipError('relationship_authorization_revoked', 403));
  try {
    current();
    const result = await dispatchRelationshipRoute(relationshipOperations, {
      operation, query: new URL(ctx.url, 'https://annex.invalid').searchParams,
      ...(operation === 'status' && { id: decodeURIComponent(match[1]) }),
      readBody: limit => readCappedBody(ctx.req, limit),
    }, () => ({ owner, current }));
    current();
    if (Buffer.byteLength(JSON.stringify(result.body)) > 2 * 1024 * 1024) throw new RelationshipError('relationship_response_too_large', 413);
    sendJson(ctx.res, result.status, result.body);
  } catch (error) {
    // telemetry-exempt: explicit bounded public refusal; retired pairing never receives private results.
    if (ctx.res.destroyed || ctx.res.writableEnded) return;
    const code = error instanceof RelationshipError ? error.code : 'invalid_relationship_request';
    sendJson(ctx.res, error instanceof RelationshipError ? error.status : 400, { error: code });
  }
}

export async function handleHandoffPolicyRoute(ctx: AnnexRouteContext, kind: 'read' | 'submit' | 'status', match: RegExpMatchArray): Promise<void> {
  if (privateRequestRefused(ctx)) return;
  const caller = callerOf(ctx), { owner } = caller, current = caller.whileWaiting(() => new HandoffPolicyError('handoff_policy_authorization_changed', 403));
  const result = await dispatchHandoffPolicyRoute(remoteHandoffPolicy, {
    kind, ...(kind === 'read' && { projectId: decodeURIComponent(match[1]) }),
    ...(kind === 'status' && { intent: { epoch: match[1], id: match[2] } }),
    readBody: limit => readCappedBody(ctx.req, limit),
  }, () => ({ owner, current }));
  try {
    current();
    if (Buffer.byteLength(JSON.stringify(result.body)) > 128 * 1024) throw new HandoffPolicyError('handoff_policy_response_too_large', 413);
    sendJson(ctx.res, result.status, result.body);
  } catch (error) {
    // telemetry-exempt: retired original authority withholds private results.
    if (!ctx.res.destroyed && !ctx.res.writableEnded) sendJson(ctx.res, error instanceof HandoffPolicyError ? error.status : 400, { error: error instanceof HandoffPolicyError ? error.code : 'invalid_handoff_policy' });
  }
}

export async function handleStartupStatusRoute(ctx: AnnexRouteContext): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  ctx.req.resume();
  if (ctx.requireMtls()) return;
  const current = callerOf(ctx).waiting;
  const encoded = JSON.stringify(readStartupStatus());
  if (!current()) { sendJson(ctx.res, 403, { error: 'startup_status_unauthorized' }); return; }
  ctx.res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(encoded) });
  ctx.res.end(encoded);
}
