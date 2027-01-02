/**
 * What only another computer in this machine's Annex Network may ask here: calls to agents and their receipts, held
 * messages, connections, the sets computers keep in step, hand-offs, file offers and network group projects.
 * `annex-server.ts` says who is asking, through `deps`; a route asks again after every wait.
 */
import type * as http from 'http';
import { HANDOFF_ARTIFACT_LIMITS } from '../../shared/handoff-artifacts';
import { HandoffTransferBusy } from '../../shared/handoff-transfer';
import { handoffTransferDiagnostic, tagHandoffTransferError } from '../../shared/handoff-transfer-diagnostics';
import type { AnnexPeer } from '../../shared/types';
import { tel } from '../telemetry/facade';
import * as agentCalls from './annex-agent-calls';
import type { AnnexPrincipal } from './annex-authorizer';
import type { AnnexCaller } from './annex-caller';
import { sendJson } from './annex-http';
import * as annexIdentity from './annex-identity';
import * as annexPeers from './annex-peers';
import { combinePrivateReadAssertions, sendPrivateJson } from './annex-private-read';
import { type AnnexRouteContext, isBodyTooLarge, privateRequestRefused, refuseOversizedBody } from './annex-route';
import * as annexSettings from './annex-settings';
import { CONNECTION_DIRECTIONS_PAUSED, connectionDirectionsCapabilities, validateConnectionDirectionsCapabilities } from './connection-directions-network';
import { captureFederationControllerReplicaCurrent, federationControllerCapabilities, receiveFederationController, validateFederationControllerCapabilities } from './dispatcher-federation-network';
import * as groupProjectNetwork from './group-project-network';
import type { GroupWriteAuthority } from './group-project-write-authority';
import { artifactFailure } from './handoff-artifact-errors';
import { artifactPeerOwner } from './handoff-artifact-owner';
import { loadHandoffArtifactHost, loadHandoffHost } from './handoff-route-registry';
import { linkedProjectStateCapabilities, receiveLinkedProjectState } from './linked-project-state-network';
import { logFailure } from './log-failure';
import { appLog } from './log-service';
import { trackOperation } from './main-stall-monitor';
import { readCappedBody } from './mobile-attachments';
import { projectLinksCapabilities, receiveProjectLinks } from './project-links-network';
import { errorText } from '../../shared/error-text';

export const agentCallRoutePattern = /^\/api\/v1\/network\/agent-call$/;

/** A replicated set member desktops sync over the routes below (replica-network.ts). */
interface NetworkReplicaRoute {
  capabilities(): Record<string, unknown>;
  validateCapabilities?(body: unknown): void;
  captureCurrent?(machine: string): () => boolean;
  receive(machine: string, body: unknown, current: () => boolean): Promise<Record<string, unknown>>;
  refused: string;
  logRefused: string;
  paused?: string;
  allowWhenDirectionsPaused?: boolean;
}
export const PROJECT_LINKS_ROUTE: NetworkReplicaRoute = {
  capabilities: () => projectLinksCapabilities(), receive: (machine, body, current) => receiveProjectLinks(machine, body, current),
  refused: 'project_links_refused', logRefused: 'Project link request refused',
};
export const LINKED_PROJECT_STATE_ROUTE: NetworkReplicaRoute = {
  capabilities: () => linkedProjectStateCapabilities(), receive: (machine, body, current) => receiveLinkedProjectState(machine, body, current),
  refused: 'linked_project_state_refused', logRefused: 'Linked project state request refused',
};
export const FEDERATION_CONTROLLER_ROUTE: NetworkReplicaRoute = {
  capabilities: federationControllerCapabilities, validateCapabilities: validateFederationControllerCapabilities,
  captureCurrent: captureFederationControllerReplicaCurrent,
  receive: (machine, body, current) => receiveFederationController(machine, body, current),
  refused: 'federation_controller_refused', logRefused: 'Federation controller request refused',
  allowWhenDirectionsPaused: true,
};

export const CONNECTION_DIRECTIONS_ROUTE: NetworkReplicaRoute = {
  capabilities: connectionDirectionsCapabilities, validateCapabilities: validateConnectionDirectionsCapabilities,
  captureCurrent: (machine) => agentCalls.captureConnectionDirectionsReplicaCurrent(machine),
  receive: (machine, body, current) => agentCalls.receiveConnectionDirectionsReplica(machine, body, current),
  refused: 'connection_directions_refused', logRefused: 'Connection direction request refused',
  paused: CONNECTION_DIRECTIONS_PAUSED,
};

async function readAgentCallBody(ctx: AnnexRouteContext): Promise<unknown | undefined> {
  let raw: string;
  try { raw = (await readCappedBody(ctx.req, agentCalls.AGENT_CALL_MAX_BYTES)).toString(); } catch (err) {
    // telemetry-exempt: an unreadable body is refused to the peer as too large or invalid_json.
    if (isBodyTooLarge(err)) { refuseOversizedBody(ctx.req, ctx.res); return undefined; }
    sendJson(ctx.res, 400, { error: 'invalid_json' }); return undefined;
  }
  try { return JSON.parse(raw); } catch { /* telemetry-exempt: a body that isn't JSON is refused to the peer with invalid_json. */ sendJson(ctx.res, 400, { error: 'invalid_json' }); return undefined; }
}

export interface NetworkRouteDeps {
  callerOf(ctx: AnnexRouteContext, also?: () => boolean): AnnexCaller;
  /** A number for the running Annex server, or null when it is off. */
  serverRun(): number | null;
  /** The caller may still control this computer. */
  controls(principal: AnnexPrincipal): boolean;
  /** For a request over the control connection: its link is still up. */
  requestLive(req: http.IncomingMessage): boolean;
  /** Throws once the request's pairing or its request has ended. */
  pairingFence(ctx: AnnexRouteContext): () => void;
  findPeer(fingerprint: string): AnnexPeer | undefined;
  /** Paired for this session only, as a phone may be. */
  isSessionPeer(fingerprint: string): boolean;
}

export function createNetworkRoutes(deps: NetworkRouteDeps) {
  /**
   * Another computer's agents calling this one's, and the connections between
   * them (#3064): only a computer in this machine's network (D238), never a phone
   * or a one-to-one pairing.
   */
  function agentCallPeer(ctx: AnnexRouteContext): string | null {
    const fp = ctx.mobilePrincipal;
    if (!fp || deps.isSessionPeer(fp)) return null;
    return agentCalls.isNetworkComputer(fp) ? fp : null;
  }

  /** The computer that calls, before its body is read. Null when it isn't one, which is then answered. */
  function callingComputer(ctx: AnnexRouteContext): string | null {
    if (ctx.requireMtls()) { ctx.req.resume(); return null; }
    const machine = agentCallPeer(ctx);
    if (!machine) { ctx.req.resume(); sendJson(ctx.res, 403, { error: 'not_a_computer' }); }
    return machine;
  }

  /** Whether it is still that computer calling, after a wait. If not, that is answered. */
  function stillCalling(ctx: AnnexRouteContext, machine: string): boolean {
    if (ctx.requireMtls()) return false;
    if (agentCallPeer(ctx) === machine) return true;
    sendJson(ctx.res, 403, { error: 'not_a_computer' });
    return false;
  }

  async function handleNetworkAgentReceiptRoute(ctx: AnnexRouteContext): Promise<void> {
    if (privateRequestRefused(ctx)) return;
    const machine = agentCallPeer(ctx);
    if (!machine) { sendJson(ctx.res, 403, { error: 'not_a_computer' }); return; }
    const params = new URL(ctx.url, 'https://localhost').searchParams;
    const fields = ['callId', 'callerId', 'targetId', 'sender', 'receiver', 'payloadHash'];
    if (params.size !== fields.length || fields.some((key) => params.getAll(key).length !== 1)) {
      sendJson(ctx.res, 400, { error: 'invalid_receipt' }); return;
    }
    const query = { callId: params.get('callId'), callerId: params.get('callerId'), targetId: params.get('targetId'),
      epoch: { sender: params.get('sender'), receiver: params.get('receiver') }, payloadHash: params.get('payloadHash') };
    const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, deps.callerOf(ctx, () => agentCallPeer(ctx) === machine).whileWaiting(() => new Error('delivery_receipt_request_retired')));
    ctx.assertRecoveryCurrent = current;
    try {
      current();
      const read = () => agentCalls.receiveDirectCallReceipt(machine, query) ?? agentCalls.heldMessageStatusForPeer(machine, query);
      const receipt = read();
      if (!receipt) { sendPrivateJson(ctx.res, 404, { error: 'receipt_unknown' }, current); return; }
      const publication = () => { current(); if (!read()) throw new Error('delivery_receipt_authority_retired'); };
      ctx.assertRecoveryCurrent = publication;
      sendPrivateJson(ctx.res, 200, receipt, publication);
    } catch (error) {
      if (!(error instanceof agentCalls.DirectCallReceiptStoreError)) throw error;
      sendJson(ctx.res, 503, { error: error.code });
    }
  }

  async function handleNetworkAgentCallRoute(ctx: AnnexRouteContext): Promise<void> {
    const machine = agentCallPeer(ctx);
    if (!machine) { ctx.req.resume(); sendJson(ctx.res, 403, { error: 'not_a_computer', message: 'Only a computer in this Annex Network can call agents here.' }); return; }
    const caller = deps.callerOf(ctx, () => agentCallPeer(ctx) === machine);
    const assertOperation = caller.whileTrusted(() => new Error('group_call_authorization_retired')), assertRequest = caller.whileWaiting(() => new Error('group_call_request_retired'));
    const priorPublication = ctx.assertRecoveryCurrent;
    ctx.assertRecoveryCurrent = combinePrivateReadAssertions(priorPublication, assertRequest);
    const body = await readAgentCallBody(ctx);
    if (body === undefined) return;
    // Checked again once the body is here: the peer may have been removed meanwhile.
    if (ctx.requireMtls()) return;
    const protectedEnvelope = agentCalls.guardedGroupAgentCallEnvelope(JSON.stringify(body));
    if (!protectedEnvelope) ctx.assertRecoveryCurrent = priorPublication;
    const group = !!body && typeof body === 'object' && ('group' in body || 'heldMessage' in body || 'tool' in body && body.tool === 'wake_agent');
    if (group) {
      try { assertRequest(); } catch { /* telemetry-exempt: a changed authorization is refused to the peer with authorization_revoked. */ sendJson(ctx.res, 403, { error: 'authorization_revoked', message: 'The original group call authorization changed.' }); return; }
    }
    const outcome = group ? await agentCalls.receiveAgentCall(machine, body, undefined, { key: caller.pairingKey ?? '', assertOperation, assertRequest, bindPublication: current => { ctx.assertRecoveryCurrent = combinePrivateReadAssertions(priorPublication, assertRequest, current); } })
      : await agentCalls.receiveAgentCall(machine, body);
    if (group) {
      try { assertRequest(); } catch { /* telemetry-exempt: a changed authorization is refused to the peer with authorization_revoked. */ sendJson(ctx.res, 403, { error: 'authorization_revoked', message: 'The group outcome is not confirmed under this request.' }); return; }
    }
    if (protectedEnvelope) {
      const payload = 'result' in outcome ? outcome : { error: outcome.error, message: outcome.message, ...(outcome.delivery && { delivery: outcome.delivery }) };
      sendPrivateJson(ctx.res, 'result' in outcome ? 200 : outcome.status, payload, ctx.assertRecoveryCurrent!);
    } else if ('result' in outcome) sendJson(ctx.res, 200, outcome);
    else sendJson(ctx.res, outcome.status, { error: outcome.error, message: outcome.message, ...(outcome.delivery && { delivery: outcome.delivery }) });
  }

  /** Same pinned-member REST shape as delivery negotiation; no /network socket extension. */
  async function handleReplicaNetworkRoute(ctx: AnnexRouteContext, replica: NetworkReplicaRoute, capabilities: boolean): Promise<void> {
    const machine = callingComputer(ctx);
    if (!machine) return;
    const enabled = () => replica.allowWhenDirectionsPaused === true || annexSettings.networkEnabled();
    if (!enabled()) {
      ctx.req.resume(); sendJson(ctx.res, 403, { error: replica.paused ?? 'not_a_computer' }); return;
    }
    if (capabilities && !replica.validateCapabilities) { ctx.req.resume(); sendJson(ctx.res, 200, replica.capabilities()); return; }
    const replicaCurrent = replica.captureCurrent?.(machine);
    const pin = annexPeers.getPeer(machine);
    const pairing = JSON.stringify([pin?.tlsCertificateFingerprint, pin?.pairingId]);
    const samePeer = () => agentCallPeer(ctx) === machine
      && JSON.stringify([annexPeers.getPeer(machine)?.tlsCertificateFingerprint, annexPeers.getPeer(machine)?.pairingId]) === pairing;
    const current = () => (!replicaCurrent || replicaCurrent()) && samePeer() && enabled();
    const paused = () => replica.paused && samePeer() && !enabled() ? replica.paused : undefined;
    const body = await readAgentCallBody(ctx);
    if (body === undefined || ctx.requireMtls()) return;
    if (!current()) { sendJson(ctx.res, 403, { error: paused() ?? 'not_a_computer' }); return; }
    try {
      if (capabilities) { replica.validateCapabilities?.(body); sendJson(ctx.res, 200, replica.capabilities()); }
      else {
        const result = await replica.receive(machine, body, current);
        if (!current()) { sendJson(ctx.res, 403, { error: paused() ?? 'not_a_computer' }); return; }
        sendJson(ctx.res, 200, result);
      }
    }
    catch (error) { // telemetry-exempt: do not return project identifiers or storage diagnostics
      logFailure('core:annex', replica.logRefused, error);
      const pausedError = paused();
      sendJson(ctx.res, pausedError ? 403 : current() ? 400 : 403, { error: pausedError ?? replica.refused });
    }
  }

  async function handleNetworkAgentDeliveryCapabilitiesRoute(ctx: AnnexRouteContext): Promise<void> {
    if (ctx.requireMtls()) { ctx.req.resume(); return; }
    const machine = agentCallPeer(ctx);
    ctx.req.resume();
    if (!machine) { sendJson(ctx.res, 403, { error: 'not_a_computer', message: 'Only a computer in this Annex Network can negotiate delivery here.' }); return; }
    try { sendJson(ctx.res, 200, agentCalls.agentDeliveryCapabilities()); }
    catch (err) {
      tel.exception(Object.assign(new Error('annex_delivery_capabilities_unavailable'), { stack: undefined }), { origin: 'main', handled: true });
      logFailure('core:annex', 'Durable delivery capabilities are unavailable', err);
      sendJson(ctx.res, 503, { error: 'delivery_store_unavailable' });
    }
  }

  async function handleHeldMessageRoute(ctx: AnnexRouteContext): Promise<void> {
    ctx.res.setHeader('Cache-Control', 'no-store');
    if (ctx.requireMtls()) { if (ctx.method === 'POST') ctx.req.resume(); return; }
    const machine = agentCallPeer(ctx);
    if (!machine) { if (ctx.method === 'POST') ctx.req.resume(); sendJson(ctx.res, 403, { error: 'held_message_unavailable' }); return; }
    const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, deps.callerOf(ctx, () => agentCallPeer(ctx) === machine).whileWaiting(() => new Error('held_message_request_retired')));
    ctx.assertRecoveryCurrent = current;
    try {
      current();
      let raw: unknown;
      if (ctx.method === 'GET') {
        const params = new URL(ctx.url, 'https://localhost').searchParams, fields = ['callId', 'callerId', 'targetId', 'sender', 'receiver', 'payloadHash'];
        if (params.size !== fields.length || fields.some(field => params.getAll(field).length !== 1)) { sendJson(ctx.res, 400, { error: 'invalid_held_message' }); return; }
        raw = { callId: params.get('callId'), callerId: params.get('callerId'), targetId: params.get('targetId'), payloadHash: params.get('payloadHash'), epoch: { sender: params.get('sender'), receiver: params.get('receiver') } };
      } else raw = JSON.parse((await readCappedBody(ctx.req, 4096)).toString('utf8'));
      current(); const query = agentCalls.parseHeldMessageQuery(raw);
      if (!query) { sendJson(ctx.res, 400, { error: 'invalid_held_message' }); return; }
      if (ctx.method === 'GET') {
        let publication = current;
        const allowed = await agentCalls.checkHeldMessageForPeer(machine, query, current, check => { publication = combinePrivateReadAssertions(current, check); ctx.assertRecoveryCurrent = publication; }); current();
        sendPrivateJson(ctx.res, allowed ? 200 : 403, allowed ? { version: 1, allowed: true, callId: query.callId, payloadHash: query.payloadHash } : { error: 'held_message_unavailable' }, publication);
      } else {
        const state = await agentCalls.cancelHeldMessageFromPeer(machine, query, current); current();
        const delivery = agentCalls.heldMessageReceiptForPeer(machine, query);
        sendPrivateJson(ctx.res, 200, { version: 1, state, ...(delivery && { delivery }) }, current);
      }
    } catch {
      let authorized = false; try { current(); ctx.assertRecoveryCurrent?.(); authorized = true; } catch { /* telemetry-exempt: opaque authority refusal. */ }
      sendJson(ctx.res, authorized ? 503 : 403, { error: 'held_message_unavailable' });
    }
  }

  /** A read-only question from another computer in the network. A failure says only that it failed: nothing about resources, accounts or the peer. */
  function networkProbeRoute(answer: (machine: string, body: unknown) => Promise<unknown>, unavailable: string) {
    return async (ctx: AnnexRouteContext): Promise<void> => {
      const machine = callingComputer(ctx);
      if (!machine) return;
      const body = await readAgentCallBody(ctx);
      if (body === undefined || ctx.requireMtls()) return;
      try {
        const reply = await answer(machine, body);
        if (stillCalling(ctx, machine)) sendJson(ctx.res, 200, reply);
      } catch {
        // telemetry-exempt: bounded refusal without resource/OS/account/peer details
        sendJson(ctx.res, 503, { error: unavailable });
      }
    };
  }

  async function handleNetworkHandoffsRoute(ctx: AnnexRouteContext): Promise<void> {
    const machine = callingComputer(ctx);
    if (!machine) return;
    const principal = { ...ctx.principal }, run = deps.serverRun();
    const trust = () => {
      const peer = annexPeers.getPeer(principal.fingerprint);
      return peer && JSON.stringify([annexPeers.trustOf(peer), peer.kind]);
    };
    const originalTrust = trust();
    let retired = false;
    const currentRequest = principal.via === 'reverse' ? () => {
      if (run === null || run !== deps.serverRun() || !deps.requestLive(ctx.req)
        || !deps.controls(principal) || agentCallPeer(ctx) !== machine || trust() !== originalTrust) retired = true;
      return !retired;
    } : undefined;
    const body = await readAgentCallBody(ctx);
    if (body === undefined) return;
    if (!currentRequest && !stillCalling(ctx, machine)) return;
    try {
      const { receiveNetworkHandoff } = await loadHandoffHost();
      if (currentRequest && !currentRequest()) { sendJson(ctx.res, 400, { error: 'handoff_refused' }); return; }
      if (!currentRequest && !stillCalling(ctx, machine)) return;
      const record = await receiveNetworkHandoff(machine, body, ...(currentRequest ? [currentRequest] as const : []));
      if (currentRequest || stillCalling(ctx, machine)) sendJson(ctx.res, 200, record);
    } catch { // telemetry-exempt: never return peer content, task text or storage diagnostics
      sendJson(ctx.res, 400, { error: 'handoff_refused' });
    }
  }

  /** Network group projects (#3363): catch-up, writes and change notices, between computers in the network only. */
  async function handleGroupProjectNetworkRoute(ctx: AnnexRouteContext, kind: 'sync' | 'write' | 'changed' | 'create' | 'create-capabilities' | 'roster'): Promise<void> {
    const machine = agentCallPeer(ctx);
    if (!machine) { ctx.req.resume(); sendJson(ctx.res, 403, { error: 'not_a_computer', message: 'Only a computer in this Annex Network can reach group projects here.' }); return; }
    let authority: GroupWriteAuthority | undefined;
    if (kind === 'write') {
      if (ctx.requireMtls()) { ctx.req.resume(); return; }
      const incarnation = groupProjectNetwork.groupWriteIncarnation(), identity = annexIdentity.getIdentity()?.fingerprint;
      const caller = deps.callerOf(ctx, () => agentCalls.isNetworkComputer(machine)
        && annexIdentity.getIdentity()?.fingerprint === identity && groupProjectNetwork.groupWriteIncarnation() === incarnation);
      const assertOperation = caller.whileTrusted(() => new Error('group_write_authority_retired')), request = deps.pairingFence(ctx);
      authority = { key: JSON.stringify([identity, caller.owner, incarnation]), assertOperation,
        assertRequest: () => { assertOperation(); request(); } };
    }
    const body = await readAgentCallBody(ctx);
    if (body === undefined) return;
    if (ctx.requireMtls()) return;
    try {
      authority?.assertRequest();
      if (kind === 'sync') sendJson(ctx.res, 200, await groupProjectNetwork.receiveGroupProjectSync(machine, body));
      else if (kind === 'write') {
        const result = await groupProjectNetwork.receiveGroupProjectWrites(machine, body, authority);
        authority?.assertRequest();
        sendJson(ctx.res, 200, result);
      }
      // #3547: the sender is the authenticated computer, never a field in the body.
      else if (kind === 'create') sendJson(ctx.res, 200, await groupProjectNetwork.receiveGroupProjectCreate(machine, body));
      else if (kind === 'create-capabilities') sendJson(ctx.res, 200, groupProjectNetwork.groupProjectCreateCapabilities());
      // #3548: read-only, answered for the authenticated computer; refusals all read as not found.
      else if (kind === 'roster') sendJson(ctx.res, 200, await groupProjectNetwork.receiveGroupProjectRoster(machine, body));
      else {
        groupProjectNetwork.receiveGroupProjectChanged(machine, body);
        sendJson(ctx.res, 200, { ok: true });
      }
    } catch (err) {
      if (kind === 'write' && err instanceof Error && ['group_write_authority_retired', 'pairing_request_retired'].includes(err.message)) {
        sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return;
      }
      const invalid = err instanceof Error && err.name === 'GroupProjectNetworkError';
      if (kind === 'write' && !invalid) {
        // telemetry-exempt: never log private write results or native errors; the caller must reconcile read-only.
        sendJson(ctx.res, 500, { error: 'failed', message: 'The group write outcome is unknown. Reconcile through group sync or changed reads; do not submit it again.' }); return;
      }
      if (!invalid) {
        logFailure('core:annex', 'Network group project request failed', err, { kind });
      }
      // #3548: a roster failure says only that it failed: no message, no paths.
      if (kind === 'roster') { sendJson(ctx.res, invalid ? 400 : 500, { error: invalid ? 'invalid_request' : 'failed' }); return; }
      sendJson(ctx.res, invalid ? 400 : 500, { error: invalid ? 'invalid_request' : 'failed', message: errorText(err) });
    }
  }

  /** Content responses use their own route rather than the small agent-call envelope. */
  async function handleNetworkHandoffTransferRoute(ctx: AnnexRouteContext): Promise<void> {
    const machine = callingComputer(ctx);
    if (!machine) return;
    const body = await readAgentCallBody(ctx);
    if (body === undefined || !stillCalling(ctx, machine)) return;
    try {
      const beforeRead = () => {
        if (ctx.principal?.via === 'reverse' && !deps.requestLive(ctx.req) || !deps.controls(ctx.principal) || agentCallPeer(ctx) !== machine) throw tagHandoffTransferError(new Error('authorization_revoked'), 'peer_or_link');
      };
      const { receiveHandoffTransfer } = await loadHandoffHost();
      if (!stillCalling(ctx, machine)) return;
      const reply = await receiveHandoffTransfer(machine, body, beforeRead);
      if (stillCalling(ctx, machine)) sendJson(ctx.res, 200, reply);
    } catch (error) {
      // telemetry-exempt: logged with a closed diagnostic and refused to the peer.
      const diagnostic = handoffTransferDiagnostic(error);
      appLog('core:annex', 'warn', 'Handoff transfer refused', { meta: { diagnostic, operation: (body as { op?: unknown })?.op === 'read' ? 'read' : 'manifest', via: ctx.principal.via } });
      sendJson(ctx.res, error instanceof HandoffTransferBusy ? 503 : 400, { error: 'handoff_transfer_refused', reason: diagnostic });
    }
  }

  /** Human file offers have separate storage/DTOs and never enter agent/code-handoff admission. */
  async function handleNetworkArtifactRoute(ctx: AnnexRouteContext, transfer: boolean): Promise<void> {
    if (privateRequestRefused(ctx)) return;
    const machine = agentCallPeer(ctx);
    const owner = machine && artifactPeerOwner(deps.findPeer(machine));
    if (!machine || !owner) { ctx.req.resume(); sendJson(ctx.res, 403, { error: 'artifact_refused' }); return; }
    const identity = annexIdentity.getIdentity()?.fingerprint;
    const caller = deps.callerOf(ctx, () => !!identity && annexIdentity.getIdentity()?.fingerprint === identity && agentCallPeer(ctx) === machine && artifactPeerOwner(deps.findPeer(machine)) === owner);
    const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, caller.whileWaiting(() => new Error('artifact_authorization_retired')));
    ctx.assertRecoveryCurrent = current;
    let body: unknown;
    try {
      current(); body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await readCappedBody(ctx.req, HANDOFF_ARTIFACT_LIMITS.bodyBytes))); current();
    } catch (error) {
      // telemetry-exempt: an oversized or invalid artifact body is refused to the peer with a closed code.
      if (isBodyTooLarge(error)) sendPrivateJson(ctx.res, 413, { error: 'artifact_bounds_exceeded' }, current);
      else sendPrivateJson(ctx.res, 400, { error: 'artifact_invalid' }, current);
      ctx.req.resume(); return;
    }
    try {
      const { artifactHost } = await loadHandoffArtifactHost();
      current();
      const authority = { machine, owner, current };
      if (transfer) {
        const result = await artifactHost().transfer(authority, body);
        ctx.assertRecoveryCurrent = combinePrivateReadAssertions(current, result.current);
        sendPrivateJson(ctx.res, 200, result.body, ctx.assertRecoveryCurrent);
      } else {
        const result = await artifactHost().network(authority, body); current();
        sendPrivateJson(ctx.res, 200, result, current);
      }
    } catch (error) {
      // telemetry-exempt: classified to a closed artifact code and returned to the peer; no native detail leaves the host.
      const failure = artifactFailure(error);
      // No raw native error, filename, matched value, body or private pairing owner enters diagnostics.
      sendPrivateJson(ctx.res, failure.code === 'busy' ? 503 : failure.code === 'outcome_unknown' ? 500 : 400,
        { error: `artifact_${failure.code}`, ...(failure.code === 'secret_blocked' && { findingClasses: failure.findingClasses }) }, current);
    }
  }

  async function handleNetworkConnectionsRoute(ctx: AnnexRouteContext): Promise<void> {
    const machine = agentCallPeer(ctx);
    if (!machine) { ctx.req.resume(); sendJson(ctx.res, 403, { error: 'not_a_computer', message: 'Only a computer in this Annex Network can share connections here.' }); return; }
    const publication = agentCalls.captureConnectionDirectionsPublication(machine);
    const current = () => publication.current() && (agentCalls.directionSyncPaused() || publication.membershipCurrent());
    const body = await readAgentCallBody(ctx);
    if (body === undefined) return;
    if (ctx.requireMtls()) return;
    const outcome = await trackOperation('Annex apply shared connections', () =>
      agentCalls.receiveDirections(machine, body, Date.now(), publication));
    // Answered with this machine's own share, so the sender has it even if this one can't reach it.
    if ('applied' in outcome) {
      if (!current()) { sendJson(ctx.res, 403, { error: 'pairing_changed' }); return; }
      const pausedAtAdmission = outcome.directionsPaused === true || agentCalls.directionSyncPaused();
      const shared = pausedAtAdmission ? [] : await agentCalls.shareForAnswer(machine);
      if (!current()) { sendJson(ctx.res, 403, { error: 'pairing_changed' }); return; }
      const paused = pausedAtAdmission || agentCalls.directionSyncPaused();
      const directions = paused ? [] : shared;
      sendJson(ctx.res, 200, { ...outcome, ...(paused && { directionsPaused: true }), directions, controller: agentCalls.federationControllerForShare(), epoch: publication.epoch });
    }
    else sendJson(ctx.res, outcome.status, { error: outcome.error, message: outcome.message });
  }

  return {
    agentCallPeer, handleGroupProjectNetworkRoute, handleHeldMessageRoute, handleNetworkAgentCallRoute,
    handleNetworkAgentDeliveryCapabilitiesRoute, handleNetworkAgentReceiptRoute, handleNetworkArtifactRoute,
    handleNetworkConnectionsRoute, handleNetworkHandoffTransferRoute, handleNetworkHandoffsRoute,
    handleReplicaNetworkRoute, networkProbeRoute,
  };
}
