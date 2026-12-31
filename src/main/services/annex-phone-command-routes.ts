/** Commands from phones, and their receipts: who may send one, how often, and what each changes. */
import * as http from 'http';
import * as os from 'os';
import { isDisposedAgent } from '../../shared/agent-helpers';
import { SNAPSHOT_VERSIONS } from '../../shared/annex-snapshot-protocol';
import { summarizeUpdateRecoveryAgents, type UpdateRecovery } from '../../shared/annex-update-recovery';
import { APPROVAL_FEATURES_HEADER, approvalFeatures } from '../../shared/approval-features';
import { MOBILE_COMMAND_TYPES, needsMobileSettingsReview, type MobileAgentUpdate, type MobileCommand, type MobileResponse } from '../../shared/mobile-control';
import { findMobileAgent, findProjectById } from './annex-agent-lookup';
import { stopAgentForAnnex } from './annex-agent-start-stop';
import { isAgentRunning } from './annex-agent-status';
import { isRefusal, reauthorize, stillAuthorized } from './annex-authorizer';
import { captureRestartSender } from './annex-group-project-routes';
import { sendConditionalJson, sendJson, sendJsonAndDrain } from './annex-http';
import { callerOf, readCallerOf, readJsonBody } from './annex-peer-auth';
import { createPhoneCommands } from './annex-phone-commands';
import { createPhoneSettingsRoutes } from './annex-phone-settings-routes';
import { sendPrivateJson } from './annex-private-read';
import { localQuickTargetCheck, trackedQuickAgents } from './annex-quick-agents';
import { type AnnexRouteContext, boundedErrorMeta, isBodyTooLarge, MAX_BODY_SIZE, parseJsonBody, privateRequestRefused, refuseOversizedBody } from './annex-route';
import { mobileAttachments, mobileStarts } from './annex-route-sets';
import { broadcastAgentChange, broadcastSnapshotRefresh } from './annex-snapshot';
import { finishedQuickAgentList, projectStateEntry, thisMachine } from './annex-snapshot-fields';
import { authorizerDeps, controllerSurface, findPairedPeer, humanPairings, mobileCommands, serverGeneration, tlsServer } from './annex-sockets';
import { getAppUpdateStatus } from './app-update-request';
import { appLog } from './log-service';
import { buildCreateOptions } from './mobile-agents';
import { readCappedBody } from './mobile-attachments';
import { MobileControlError } from './mobile-control';
import { buildMobileGrantRequests, type GrantRequestPlaces } from './mobile-grant-requests';
import { manageRemoteProject } from './remote-project-management';

/** A durable agent awake, or being woken from a phone; undefined while it sleeps. */
function mobileLiveState(agentId: string): 'running' | 'starting' | undefined {
  if (mobileStarts.isStarting(agentId)) return 'starting';
  return isAgentRunning(agentId) ? 'running' : undefined;
}

/** Same authenticated controller/member REST surface for desktops and phones. */
export async function handleProjectManagementRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (ctx.requireMtls()) return;
  const authorized = readCallerOf(ctx).waiting;
  const segment = match[1];
  const projectId = segment === 'add' || segment === 'imports' ? undefined : decodeURIComponent(segment);
  const operation = segment === 'add' ? 'add' : segment === 'imports' ? (match[2] === 'cancel' ? 'cancel-import' : 'imports') : match[2] === 'reset-preview' ? 'reset-preview' : match[2] === 'reset' ? 'reset' : match[2] === 'defaults' ? (ctx.method === 'GET' ? 'defaults' : 'save-defaults') : match[2] === 'close-preview' ? 'preview' : match[2] === 'close' ? 'close' : ctx.method === 'GET' ? 'settings' : 'update';
  const run = async (body: Record<string, unknown>) => {
    try {
      const result = await manageRemoteProject(ctx.principal, operation, projectId, body, () => ctx.reauthorize().ok);
      if (!ctx.reauthorize().ok) { sendJson(ctx.res, 403, { status: 'refused', computer: os.hostname(), reason: 'authorization_revoked', message: 'This connection is no longer authorized; no operation details are available.' }); return; }
      if (operation === 'imports' && result.status === 'completed') { sendConditionalJson(ctx, authorized, result); return; }
      sendJson(ctx.res, result.status === 'needs_approval' || result.status === 'queued' ? 202 : result.status === 'refused' ? 409 : 200, result);
    } catch (err) {
      // telemetry-exempt: a write may have started; never report completion without its result.
      appLog('core:annex', 'warn', 'Remote project management operation failed', { meta: { operation, ...boundedErrorMeta(err) } });
      sendJson(ctx.res, 500, { status: 'indeterminate', computer: os.hostname(), message: 'The computer could not confirm this operation. Refresh its projects before retrying.' });
    }
  };
  if (ctx.method === 'GET') await run({}); else readJsonBody(ctx, run);
}

/** The New agent page's options for one project (#2451). */
export async function handleMobileCreateOptionsRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  const authorized = readCallerOf(ctx).waiting;
  try {
    const project = await findProjectById(decodeURIComponent(match[1]));
    if (!project) { sendJson(ctx.res, 404, { error: 'project_not_found' }); return; }
    const options = await buildCreateOptions({ id: project.id, path: project.path });
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    sendJson(ctx.res, 200, { version: 1, epoch: mobileCommands.epoch, ...options, quickSpawn: { contractVersion: 2 } }, ctx.req);
  } catch (err) {
    // telemetry-exempt: settings and catalog read errors are bounded in the API response.
    appLog('core:annex', 'warn', 'Mobile create options read failed', { meta: boundedErrorMeta(err) });
    sendJson(ctx.res, 500, { error: 'create_options_failed' });
  }
}

/** Main-only scope: never serialized or derived into the opaque read handle. */
function executionPolicyOwner(fingerprint: string, epoch: string): string {
  return JSON.stringify([fingerprint.toLowerCase(), epoch, humanPairings.capture(fingerprint).key]);
}

export const { handleMobileAgentSettingsRoute, handleMobileDispatcherSettingsRoute, handleMobileHelperRoutingRoute } = createPhoneSettingsRoutes({
  mobileCommands, readCallerOf, findMobileAgent, findProjectById, mobileLiveState, executionPolicyOwner,
});

export const runMobileCommand = createPhoneCommands({
  mobileCommands, mobileStarts, mobileAttachments, humanPairings,
  trackedQuickAgents, findProjectById, findMobileAgent, isAgentRunning,
  localQuickTargetCheck, projectStateEntry, finishedQuickAgentList, executionPolicyOwner,
  mobileLiveState, stopAgentForAnnex, broadcastSnapshotRefresh, broadcastAgentChange,
});

/**
 * Refuses a command body over the limit. It can't be parsed, so the answer has
 * no commandId and no receipt is kept.
 */
function refuseOversizedMobileCommand(req: http.IncomingMessage, res: http.ServerResponse): void {
  const response = mobileCommands.reject('too_large', 413);
  logRefusedMobileCommand(response);
  sendJsonAndDrain(req, res, response.statusCode, response.body);
}

/** Both direct and reverse reads must still belong to the same authorized pairing. */
function commandPairing(ctx: AnnexRouteContext): string | undefined {
  const auth = reauthorize(ctx.principal, authorizerDeps);
  if (isRefusal(auth)) return undefined;
  return JSON.stringify([auth.principal.pin, auth.peer.pairingId ?? auth.peer.pairedAt, auth.principal.role]);
}

/** Snapshot-independent update recovery, using the same pinned human authority and app approval placement. */
export async function handleUpdateRecoveryRoute(ctx: AnnexRouteContext): Promise<void> {
  if (privateRequestRefused(ctx)) return;
  if (!ctx.reauthorize().ok || !ctx.mobilePrincipal) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
  const machine = thisMachine().machine;
  if (!machine) { sendJson(ctx.res, 503, { error: 'identity_unavailable' }); return; }
  const places: GrantRequestPlaces = { projects: [], app: { projectId: '__app__', agentId: '__app__' }, dispatcher: null };
  const rows = buildMobileGrantRequests(places);
  const row = rows.find((r) => r.update && r.projectId === '__app__' && !r.origin);
  const payload: UpdateRecovery = {
    version: 1, epoch: mobileCommands.epoch, machine, snapshotVersions: SNAPSHOT_VERSIONS,
    update: getAppUpdateStatus(),
    approval: row?.update ? { requestId: row.requestId, version: row.update.version, ...summarizeUpdateRecoveryAgents(row.update.workingAgents), expiresAt: row.expiresAt, answers: row.answers } : null,
  };
  sendJson(ctx.res, 200, payload);
}

export async function handleMobileCommandReceiptRoute(ctx: AnnexRouteContext): Promise<void> {
  if (privateRequestRefused(ctx)) return;
  const query = new URL(ctx.req.url ?? '/', 'https://localhost').searchParams;
  if (query.getAll('epoch').length !== 1 || query.getAll('commandId').length !== 1) {
    sendJson(ctx.res, 400, { error: 'invalid_receipt' }); return;
  }
  const current = callerOf(ctx).whileWaiting(() => new Error('authorization_revoked'));
  const pairing = commandPairing(ctx);
  const response = mobileCommands.lookup(pairing ? ctx.mobilePrincipal : undefined, query.get('epoch'), query.get('commandId'), pairing, ctx.mobilePrincipal ? humanPairings.capture(ctx.mobilePrincipal).key : undefined);
  ctx.assertRecoveryCurrent = current;
  try { current(); sendPrivateJson(ctx.res, response.statusCode, response.body, current); }
  catch { // telemetry-exempt: the caller receives a bounded authorization refusal.
    sendJson(ctx.res, 403, { error: 'authorization_revoked' });
  }
}

/** Host-derived menu eligibility and turn state, with no mutation. */
export async function handleManagedRemoteRoute(ctx: AnnexRouteContext): Promise<void> {
  if (privateRequestRefused(ctx)) return;
  const pairing = commandPairing(ctx);
  const assertAuthorized = () => {
    if (!pairing || commandPairing(ctx) !== pairing || !ctx.reauthorize().ok) throw new Error('Authorization changed.');
  };
  let restartInspection = false;
  try {
    const input = JSON.parse((await readCappedBody(ctx.req, 4096)).toString());
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((k) => !['operation'].includes(k))
      || !['status', 'working', 'restart-status'].includes(input.operation)) throw new Error('Invalid managed request.');
    restartInspection = input.operation === 'restart-status';
    assertAuthorized();
    const id = decodeURIComponent(new URL(ctx.url, 'https://localhost').pathname.split('/')[4]);
    const info = await findMobileAgent(id);
    if (!info || isDisposedAgent(info.config)) throw new Error('Agent no longer exists.');
    const managed = await import('./managed-agents');
    const value = input.operation === 'restart-status'
      ? await (await import('./managed-agents/restart-status')).readRestartStatus(info.project.path, id)
      : input.operation === 'status' ? await managed.statusFor(info.project.path, id) : await managed.isAgentWorking(id);
    assertAuthorized();
    sendJson(ctx.res, 200, { ok: true, value });
  } catch (error) {
    // telemetry-exempt: the failure is returned to the paired caller.
    sendJson(ctx.res, 200, { ok: false, code: 'failed', message: restartInspection ? 'Restart status is unavailable. No lifecycle action was taken.' : error instanceof Error ? error.message : 'Managed operation failed.' });
  }
}

/** Room for 2,000 ids of 256 characters. */
const MANAGED_STATUS_BATCH_MAX_BYTES = 524_288;

/** The ids a batched status request names, or null for a body of any other shape. */
function managedStatusBatchIds(raw: string): string[] | null {
  const input: unknown = parseJsonBody(raw);
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((key) => key !== 'agentIds')) return null;
  const ids: unknown = (input as { agentIds?: unknown }).agentIds;
  if (!Array.isArray(ids) || ids.length > 2000) return null;
  return ids.every((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 256) ? ids : null;
}

/** The managed route's `status` for many agents (#5545): one answer per id, in order, behind the same checks. */
export async function handleManagedStatusBatchRoute(ctx: AnnexRouteContext): Promise<void> {
  if (privateRequestRefused(ctx)) return;
  const pairing = commandPairing(ctx);
  const assertAuthorized = () => {
    if (!pairing || commandPairing(ctx) !== pairing || !ctx.reauthorize().ok) throw new Error('Authorization changed.');
  };
  try {
    const agentIds = managedStatusBatchIds((await readCappedBody(ctx.req, MANAGED_STATUS_BATCH_MAX_BYTES)).toString());
    if (!agentIds) { sendJson(ctx.res, 400, { ok: false, code: 'failed', message: 'Invalid managed status batch request.' }); return; }
    assertAuthorized();
    const managed = await import('./managed-agents');
    const heads = managed.statusBatchHeads();
    const results = await Promise.all(agentIds.map(async (id) => {
      try {
        const info = await findMobileAgent(id);
        if (!info || isDisposedAgent(info.config)) return { ok: false as const, code: 'failed' as const, message: 'Agent no longer exists.' };
        return { ok: true as const, value: await managed.statusFor(info.project.path, id, heads) };
      } catch (error) {
        // telemetry-exempt: this agent's own answer carries the failure, as the single-agent route's does.
        return { ok: false as const, code: 'failed' as const, message: error instanceof Error ? error.message : 'Managed operation failed.' };
      }
    }));
    assertAuthorized();
    sendJson(ctx.res, 200, { ok: true, results });
  } catch (error) {
    if (isBodyTooLarge(error)) { refuseOversizedBody(ctx.req, ctx.res, MANAGED_STATUS_BATCH_MAX_BYTES); return; }
    // telemetry-exempt: the asking computer gets the failure, as from the single-agent route.
    sendJson(ctx.res, 200, { ok: false, code: 'failed', message: error instanceof Error ? error.message : 'Managed operation failed.' });
  }
}

export async function handleMobileCommandRoute(ctx: AnnexRouteContext): Promise<void> {
  ctx.res.setHeader('Cache-Control', 'no-store');
  const versions = new URL(ctx.url, 'https://localhost').searchParams.getAll('receiptVersion');
  const pairing = commandPairing(ctx);
  // Mobile requires pinned mTLS even on the legacy HTTP fallback listener.
  if (!ctx.mobilePrincipal) {
    const response = mobileCommands.reject('client_certificate_required', 403);
    sendJson(ctx.res, response.statusCode, response.body); return;
  }
  // Capture before reading the body; a renewed equal-scalar pairing is a new authority.
  const originalHumanPairing = humanPairings.capture(ctx.mobilePrincipal);
  const commandServer = tlsServer, commandGeneration = serverGeneration;
  const reply = (status: number, body: unknown) => sendJson(ctx.res, status, body);
  try {
    const input: unknown = JSON.parse((await readCappedBody(ctx.req, MAX_BODY_SIZE)).toString());
    if (!!input && typeof input === 'object' && (input as MobileCommand).type === 'group.create') ctx.res.setHeader('Cache-Control', 'no-store');
    const quickV2 = !!input && typeof input === 'object' && (input as MobileCommand).type === 'agent.spawn' && (input as { contractVersion?: unknown }).contractVersion === 2;
    const policyUpdate = !!input && typeof input === 'object' && (input as MobileCommand).type === 'agent.update' && needsMobileSettingsReview(input as MobileAgentUpdate);
    const handoff = !!input && typeof input === 'object' && typeof (input as MobileCommand).type === 'string' && (input as MobileCommand).type.startsWith('handoff.');
    const groupCreate = !!input && typeof input === 'object' && (input as MobileCommand).type === 'group.create';
    const originalLifetime = quickV2 || policyUpdate || handoff || groupCreate;
    // A peer can be revoked while its body is streaming; recheck before execution.
    const peer = findPairedPeer(ctx.mobilePrincipal);
    const principal = ctx.reauthorize().ok && pairing && commandPairing(ctx) === pairing ? ctx.mobilePrincipal : undefined;
    const epoch = mobileCommands.epoch;
    // Checked against the pairing only, not the socket: a phone dropping mid-command (no peer certificate once
    // closed) must not leave a cached refusal for its commandId.
    const assertAuthorized = () => {
      if (mobileCommands.epoch !== epoch || !principal || commandPairing(ctx) !== pairing || originalLifetime && !originalHumanPairing.current()
        || handoff && (tlsServer !== commandServer || serverGeneration !== commandGeneration || !stillAuthorized(ctx.principal, authorizerDeps) || !ctx.reauthorize().ok)) {
        throw new MobileControlError('authorization_revoked', 403);
      }
    };
    const response = await mobileCommands.execute(principal, input, (command) => runMobileCommand(command, assertAuthorized, principal!, approvalFeatures(ctx.req.headers[APPROVAL_FEATURES_HEADER]), captureRestartSender(ctx.principal)),
      peer ? controllerSurface(peer) : 'mobile', pairing, originalLifetime ? originalHumanPairing.key : undefined);
    if (principal && (commandPairing(ctx) !== pairing || mobileCommands.epoch !== epoch || originalLifetime && !originalHumanPairing.current())) {
      if (response.body.status === 'rejected' && response.body.error?.code === 'authorization_revoked') {
        const denied = mobileCommands.reject('authorization_revoked', 403, response.body.commandId);
        reply(denied.statusCode, denied.body);
      } else {
        reply(403, { error: 'authorization_changed' });
      }
      return;
    }
    if (response.body.status === 'pending' && versions.length === 0) {
      // Legacy callers understand only terminal receipts. Their transport keeps a missing outcome unknown.
      reply(504, { error: 'command_outcome_unknown', commandId: response.body.commandId, epoch }); return;
    }
    logRefusedMobileCommand(response, input);
    reply(response.statusCode, response.body);
  } catch (err) {
    if (isBodyTooLarge(err)) {
      refuseOversizedMobileCommand(ctx.req, ctx.res); return;
    }
    // telemetry-exempt: invalid JSON/body is reported to the caller and logged by code, without its content.
    const response = mobileCommands.reject('invalid_command', 400);
    logRefusedMobileCommand(response);
    reply(response.statusCode, response.body);
  }
}

/** A refusal's code, status and known command type, so a phone's failure can be told apart afterwards. Never the command's contents. */
function logRefusedMobileCommand(response: MobileResponse, input?: unknown): void {
  if (response.statusCode < 400) return;
  const type = (input as { type?: unknown } | null | undefined)?.type;
  appLog('core:annex', 'warn', 'Mobile command refused', {
    meta: { code: response.body.error?.code, status: response.statusCode, type: (MOBILE_COMMAND_TYPES as readonly unknown[]).includes(type) ? type : 'unknown' },
  });
}
