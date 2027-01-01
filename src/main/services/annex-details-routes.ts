/** The settings pages another computer opens for this one: an agent's, a project's, the app's, the Dispatcher's and a group project's. */
import { IPC } from '../../shared/ipc-channels';
import { isRemoteChangesQuery } from '../../shared/remote-agent-changes';
import { CONNECTIONS_PARITY_LIMITS } from '../../shared/remote-connections-parity';
import { isRemoteDetailsQuery } from '../../shared/remote-details-query';
import { DISPATCHER_PARITY_LIMITS, isSafeRemoteDispatcherId } from '../../shared/remote-dispatcher-parity';
import { GROUP_PARITY_MEMBERSHIP_BODY_MAX_BYTES } from '../../shared/remote-group-parity';
import { isSelectedDispatcherActionsQuery, isSelectedDispatcherConnectionsQuery } from '../../shared/selected-dispatcher-details';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { lazyService } from '../util/lazy-service';
import { createAnnexAgentAppDefaultsRead } from './annex-agent-app-defaults-host';
import * as agentCalls from './annex-agent-calls';
import { createAgentConfigRoutes } from './annex-agent-config-routes';
import { findProjectById } from './annex-agent-lookup';
import { broadcastThemeChanged } from './annex-app-events';
import { isRefusal } from './annex-authorizer';
import { sendJson } from './annex-http';
import { createAnnexManagedLibraryRead } from './annex-managed-library-host';
import { createAnnexNotificationSettingsRead } from './annex-notification-settings-host';
import { createAnnexOtherAppPreferencesRead } from './annex-other-app-preferences-host';
import { PROJECT_PARITY_WRITE_MAX_BYTES, TELEMETRY_PARITY_WRITE_MAX_BYTES } from './annex-parity-limits';
import type { StrictQuery } from './annex-parity-routes';
import { callerOf } from './annex-peer-auth';
import * as annexPeers from './annex-peers';
import { combinePrivateReadAssertions, sendPrivateJson } from './annex-private-read';
import { type AnnexRouteContext, privateRequestRefused } from './annex-route';
import { agentCallPeer, parityRoutes } from './annex-route-sets';
import * as annexSettings from './annex-settings';
import { broadcastAgentChange, broadcastSnapshotRefresh } from './annex-snapshot';
import { controllerSurface, findPairedPeer, mobileSessionPeers } from './annex-sockets';
import { activeDispatcher, DISPATCHER_PROJECT_ID } from './mobile-dispatcher';

export const agentConfigRoutes = createAgentConfigRoutes(parityRoutes, {
  findProject: findProjectById,
  findAgentProject: async (projectId, agentId) => projectId === DISPATCHER_PROJECT_ID ? activeDispatcher(agentId)?.project : findProjectById(projectId),
  agentChanged(project, agentId) {
    if (project.id !== DISPATCHER_PROJECT_ID) broadcastToAllWindows(IPC.WINDOW.REQUEST_DURABLE_RELOAD, project.id);
    broadcastAgentChange(project.id, agentId);
  },
});

/** A read that takes no query. */
export const NO_QUERY: StrictQuery = { required: [] };

const getAnnexAgentParity = lazyService(async () => {
  const { createDefaultAnnexAgentParityHost } = await import(/* webpackChunkName: "annex-agent-parity" */ './annex-agent-parity');
  return createDefaultAnnexAgentParityHost(() => broadcastSnapshotRefresh());
});
export const agentParityReadRoute = parityRoutes.hostReads(getAnnexAgentParity, { name: 'agent parity read' });
export const agentParityWriteRoute = parityRoutes.hostWrites(getAnnexAgentParity, { name: 'agent parity write', maxBytes: 256 * 1024 });

const getAnnexProjectParity = lazyService(async () => {
  const { createDefaultAnnexProjectParityHost } = await import(/* webpackChunkName: "annex-project-parity" */ './annex-project-parity');
  return createDefaultAnnexProjectParityHost(() => broadcastSnapshotRefresh());
});
export const projectParityReadRoute = parityRoutes.hostReads(getAnnexProjectParity, { name: 'project parity read', asCaller: true });
export const projectParityWriteRoute = parityRoutes.hostWrites(getAnnexProjectParity, { name: 'project parity write', maxBytes: PROJECT_PARITY_WRITE_MAX_BYTES, afterCommit: 'authorization_revoked_after_commit' });

/**
 * Paired-controller credential-free agent parity reads (#4013): pinned mTLS,
 * `controlsThisMachine`, `withSettingsSurface`, strict empty query, live
 * authorization checks, home/env/token redaction and UTF-8 response caps.
 */
const getAnnexAgentReadsParity = lazyService(async () => {
  const { createDefaultAnnexAgentReadsParityHost } = await import(/* webpackChunkName: "annex-agent-reads-parity" */ './annex-agent-reads-parity');
  return createDefaultAnnexAgentReadsParityHost();
});
export const agentReadsParityRoute = parityRoutes.hostReads(getAnnexAgentReadsParity, { name: 'agent reads parity', asCaller: true, noQuery: true });

const APP_PARITY_READ = { name: 'app parity read' };
const APP_PARITY_WRITE = { name: 'app parity write', maxBytes: 128 * 1024, afterCommit: 'authorization_revoked_after_commit' };
const getAnnexAppParity = lazyService(async () => {
  const { createDefaultAnnexAppParityHost } = await import(/* webpackChunkName: "annex-app-parity" */ './annex-app-parity');
  return createDefaultAnnexAppParityHost({
    broadcastSnapshotRefresh: () => broadcastSnapshotRefresh(),
    broadcastThemeChanged: () => broadcastThemeChanged(),
  });
});
export const appParityReadRoute = parityRoutes.hostReads(getAnnexAppParity, APP_PARITY_READ);
export const appParityWriteRoute = parityRoutes.hostWrites(getAnnexAppParity, APP_PARITY_WRITE);
const getAnnexSettingsParity = lazyService(async () => {
  const { createDefaultAnnexSettingsParityHost } = await import(/* webpackChunkName: "annex-settings-parity" */ './annex-settings-parity');
  return createDefaultAnnexSettingsParityHost();
});
export const annexSettingsReadRoute = parityRoutes.hostReads(getAnnexSettingsParity, APP_PARITY_READ);
export const annexSettingsWriteRoute = parityRoutes.hostWrites(getAnnexSettingsParity, APP_PARITY_WRITE);

const CONNECTIONS_BODY = { maxBytes: CONNECTIONS_PARITY_LIMITS.maxBodyBytes, tooLarge: 'body_too_large', body: 'required' } as const;
const getAnnexConnectionsParity = lazyService(async () => {
  const { createDefaultAnnexConnectionsParityHost } = await import(/* webpackChunkName: "annex-connections-parity" */ './annex-connections-parity');
  return createDefaultAnnexConnectionsParityHost();
});
export const connectionsParityReadRoute = parityRoutes.hostReads(getAnnexConnectionsParity, { name: 'connections parity read' });
export const connectionsParityPreviewRoute = parityRoutes.hostWrites(getAnnexConnectionsParity, { ...CONNECTIONS_BODY, name: 'connections parity preview', asCaller: false });
export const connectionsParityWriteRoute = parityRoutes.hostWrites(getAnnexConnectionsParity, { ...CONNECTIONS_BODY, name: 'connections parity write' });

function decodeSafeDispatcherId(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw);
    return isSafeRemoteDispatcherId(decoded) ? decoded : null;
  } catch {
    // telemetry-exempt: a malformed id is refused as null, not treated as a failure.
    return null;
  }
}

const getAnnexDispatcherParity = lazyService(async () => {
  const { createDefaultAnnexDispatcherParityHost } = await import(/* webpackChunkName: "annex-dispatcher-parity" */ './annex-dispatcher-parity');
  return createDefaultAnnexDispatcherParityHost();
});
export const dispatcherParityReadRoute = parityRoutes.hostReads(getAnnexDispatcherParity, { name: 'dispatcher parity read' });
export const dispatcherParityWriteRoute = parityRoutes.hostWrites(getAnnexDispatcherParity, { name: 'dispatcher parity write', maxBytes: DISPATCHER_PARITY_LIMITS.maxSmallBodyBytes, tooLarge: 'body_too_large' });

export const handleDispatcherAgentCardGetRoute = dispatcherParityReadRoute(async (host, authorized, match, query) => {
  const agentId = decodeSafeDispatcherId(match[1]);
  if (!agentId) return { status: 400, body: { error: 'invalid_id' } };
  if (query.size > 0) return { status: 400, body: { error: 'invalid_query' } };
  return host.readAgentCardForRemote(agentId, authorized);
}, 'dispatcher_agent_card_read_failed');

export const handleDispatcherAgentCardSaveRoute = dispatcherParityWriteRoute(async (host, body, authorized, match) => {
  const agentId = decodeSafeDispatcherId(match[1]);
  if (!agentId) return { status: 400, body: { error: 'invalid_id' } };
  return host.saveAgentCardForRemote(agentId, body, authorized);
}, 'dispatcher_agent_card_save_failed', DISPATCHER_PARITY_LIMITS.maxCardBodyBytes);

const getAnnexTelemetryParity = lazyService(async () => {
  const { createDefaultAnnexTelemetryParityHost } = await import(/* webpackChunkName: "annex-telemetry-parity" */ './annex-telemetry-parity');
  return createDefaultAnnexTelemetryParityHost(() => broadcastSnapshotRefresh());
});
export const telemetryParityReadRoute = parityRoutes.hostReads(getAnnexTelemetryParity, { name: 'telemetry parity read', asCaller: true });
export const telemetryParityWriteRoute = parityRoutes.hostWrites(getAnnexTelemetryParity, { name: 'telemetry parity write', maxBytes: TELEMETRY_PARITY_WRITE_MAX_BYTES, afterCommit: 'authorization_revoked_after_commit' });

const getAnnexGroupParity = lazyService(async () => {
  const { createDefaultAnnexGroupParityHost } = await import(/* webpackChunkName: "annex-group-parity" */ './annex-group-parity');
  return createDefaultAnnexGroupParityHost();
});
export const groupParityReadRoute = parityRoutes.hostReads(getAnnexGroupParity, { name: 'group parity read' });
export const groupParityPreviewRoute = parityRoutes.hostWrites(getAnnexGroupParity, { name: 'group parity preview', asCaller: false, maxBytes: GROUP_PARITY_MEMBERSHIP_BODY_MAX_BYTES, body: 'undefined-when-empty' });
export const groupParityWriteRoute = parityRoutes.hostWrites(getAnnexGroupParity, { name: 'group parity write', maxBytes: 128 * 1024, body: 'undefined-when-empty', afterCommit: 'group_write_outcome_unknown' });

export const handleGroupProjectOwnGrantRoute = groupParityWriteRoute(
  (host, body, authorized, match) => host.setOwnGrant(match[1], body, { label: 'user' }, authorized),
  'group_own_grant_failed',
);

/** A desktop in this machine's Annex Network: not a phone, and not a session-only pairing (#3360). */
export function isDesktopNetworkMember(fingerprint: string | undefined): boolean {
  if (!fingerprint || mobileSessionPeers.has(fingerprint) || !annexSettings.networkEnabled()) return false;
  const peer = annexPeers.getPeer(fingerprint);
  return peer?.role === 'member' && peer.kind === 'desktop';
}

/** Saved settings read without loading their store. The answer is checked against its files again as it leaves. */
function savedSettingsRoute(name: string, read: (current: () => void, query: URLSearchParams) => { data: unknown; assertRecoveryCurrent(): void } | 'invalid') {
  return Object.assign(async (ctx: AnnexRouteContext): Promise<void> => {
    if (privateRequestRefused(ctx)) return;
    const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, callerOf(ctx).whileWaiting(() => new Error(`${name}_authorization_revoked`)));
    ctx.assertRecoveryCurrent = current;
    try {
      current(); const answer = read(current, new URL(ctx.url, 'https://localhost').searchParams);
      if (answer === 'invalid') { sendPrivateJson(ctx.res, 400, { error: `${name}_invalid` }, current); return; }
      ctx.assertRecoveryCurrent = combinePrivateReadAssertions(current, answer.assertRecoveryCurrent);
      sendPrivateJson(ctx.res, 200, answer.data, ctx.assertRecoveryCurrent);
    } catch {
      // telemetry-exempt: no saved preference, file path or native error enters refusal/replay diagnostics.
      sendPrivateJson(ctx.res, 403, { error: `${name}_unavailable` }, current);
    }
  }, { privateRead: true as const });
}
const managedLibraryRead = createAnnexManagedLibraryRead();
export const handleNotificationSettingsRoute = savedSettingsRoute('notification_settings', createAnnexNotificationSettingsRead());
export const handleAgentAppDefaultsRoute = savedSettingsRoute('agent_app_defaults', createAnnexAgentAppDefaultsRead());
export const handleOtherAppPreferencesRoute = savedSettingsRoute('other_app_preferences', createAnnexOtherAppPreferencesRead());
export const handleManagedLibraryRoute = savedSettingsRoute('managed_library', (current, params) => {
  if ([...params.keys()].some(k => !['kind', 'offset', 'selection'].includes(k) || params.getAll(k).length !== 1)
    || params.has('offset') && !/^(0|[1-9][0-9]{0,3})$/.test(params.get('offset')!)) return 'invalid';
  return managedLibraryRead({ kind: params.get('kind'), ...(params.has('offset') && { offset: Number(params.get('offset')) }), ...(params.has('selection') && { selection: params.get('selection') }) }, current);
});

/** A computer in the network reads from an agent here. Kept out of mutation replay. */
type NetworkRead = { result: unknown; assertCurrent(): void } | { status: number; error: string; message: string };
type NetworkReader = (machine: string, params: URLSearchParams, current: () => void, operationCurrent: () => void) => Promise<NetworkRead> | null;
/** `outlivesRequest`: what the read leaves behind may be used after this request has ended. */
function networkReadHandler(run: NetworkReader, outlivesRequest = false) {
  return async (ctx: AnnexRouteContext): Promise<void> => {
    if (privateRequestRefused(ctx)) return;
    const machine = agentCallPeer(ctx);
    if (!machine) { sendJson(ctx.res, 403, { error: 'not_a_computer' }); return; }
    const publication = agentCalls.captureControllerPublication(machine);
    const caller = callerOf(ctx, () => publication.current() && (outlivesRequest || ctx.reauthorize().ok) && agentCallPeer(ctx) === machine);
    const retired = () => new Error('network_read_retired');
    const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, caller.whileWaiting(retired));
    ctx.assertRecoveryCurrent = current;
    try {
      const reading = run(machine, new URL(ctx.url, 'https://localhost').searchParams, current, caller.whileTrusted(retired));
      if (!reading) { sendJson(ctx.res, 400, { error: 'invalid_read' }); return; }
      const read = await reading;
      ctx.assertRecoveryCurrent = () => { current(); if ('result' in read) read.assertCurrent(); };
      ctx.assertRecoveryCurrent();
      const body = 'result' in read ? { result: read.result } : { error: read.error, message: read.message };
      if (Buffer.byteLength(JSON.stringify(body)) > agentCalls.AGENT_CALL_MAX_BYTES) { sendJson(ctx.res, 503, { error: 'read_too_large' }); return; }
      sendPrivateJson(ctx.res, 'result' in read ? 200 : read.status, body, ctx.assertRecoveryCurrent);
    } catch {
      // telemetry-exempt: retirement emits no private result or native error.
      sendJson(ctx.res, 403, { error: 'authorization_revoked' });
    }
  };
}
const networkReadRoute = (run: NetworkReader) => Object.assign(networkReadHandler(run), { privateRead: true as const });
const exactly = (params: URLSearchParams, fields: string[]): boolean => params.size === fields.length && fields.every(key => params.getAll(key).length === 1);
/** A catalog on this computer, read for one of the controller's agents. */
const catalogReader = (receive: 'receiveProjectCatalog' | 'receiveActionsCatalog'): NetworkReader => (machine, params, current, operationCurrent) => {
  const followUp = params.has('operationId') || params.has('requestId');
  if (!exactly(params, ['callerId', 'sender', 'receiver', ...(followUp ? ['operationId', 'requestId'] : [])])) return null;
  current();
  return agentCalls[receive](machine, { callerId: params.get('callerId'), epoch: { sender: params.get('sender'), receiver: params.get('receiver') },
    ...(followUp && { followUp: { operationId: params.get('operationId'), requestId: params.get('requestId') } }) }, current, operationCurrent);
};
/** What this agent may do on the controller's behalf. */
export const handleAgentActionsCatalogRoute = networkReadRoute(catalogReader('receiveActionsCatalog'));
/** Foreign MCP catalog reads use GET so cancellation cannot create a mutation replay receipt. */
export const handleAgentProjectCatalogRoute = networkReadHandler(catalogReader('receiveProjectCatalog'), true);
/** A controller's read-only tool on this computer's Dispatcher (#4011). */
export const handleDispatcherReadRoute = networkReadRoute((machine, params, current, operationCurrent) => {
  if (!exactly(params, ['callerId', 'targetId', 'tool', 'args', 'sender', 'receiver'])) return null;
  const raw = params.get('args')!;
  let args: unknown;
  try { args = Buffer.byteLength(raw, 'utf8') <= agentCalls.DISPATCHER_READ_ARGS_MAX_BYTES ? JSON.parse(raw) : undefined; } catch { return null; /* telemetry-exempt: malformed arguments are refused without echoing them. */ }
  if (args === undefined) return null;
  current();
  return agentCalls.receiveDispatcherRead(machine, { callerId: params.get('callerId'), targetId: params.get('targetId'), tool: params.get('tool'), args,
    epoch: { sender: params.get('sender'), receiver: params.get('receiver') } }, current, operationCurrent);
});

export const desktopDetailsAuthorized = (ctx: AnnexRouteContext) => {
  const peer = annexPeers.getPeer(ctx.principal.fingerprint);
  return !isRefusal(ctx.reauthorize()) && !!peer && peer.kind === 'desktop'
    && !peer.networkPending && !mobileSessionPeers.has(ctx.principal.fingerprint);
};

/** Only ordinary expanded Details has phone admission; sibling desktop reads keep their gate. */
const phoneExpandedDetailsAuthorized = (ctx: AnnexRouteContext) => {
  const peer = findPairedPeer(ctx.principal.fingerprint);
  return ctx.principal.via === 'direct' && !isRefusal(ctx.reauthorize()) && !!peer && controllerSurface(peer) === 'mobile' && !peer.networkPending;
};

/** Paired-controller display metadata; phones may read expanded Details only. */
export async function handleAgentSettingsDetailsRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  if (ctx.requireMtls()) return;
  // Same paired-controller read authority as existing agent settings; recheck after disk reads.
  const peer = findPairedPeer(ctx.principal.fingerprint);
  const phone = !!peer && controllerSurface(peer) === 'mobile';
  const caller = callerOf(ctx);
  const authorized = () => phone ? match[2] === 'details' && caller.waiting() && phoneExpandedDetailsAuthorized(ctx) : desktopDetailsAuthorized(ctx);
  if (!authorized()) { sendJson(ctx.res, 403, { error: 'desktop_controller_required' }); return; }
  let agentId: string;
  try { agentId = decodeURIComponent(match[1]); }
  catch { sendJson(ctx.res, 400, { error: 'invalid_agent_id' }); return; /* telemetry-exempt: a malformed id is answered to the caller */ }
  if (!agentId || agentId.length > 240) { sendJson(ctx.res, 400, { error: 'invalid_agent_id' }); return; }
  const params = new URL(ctx.url, 'http://localhost').searchParams;
  // The selected board takes exactly card, source, member and selection; member is never accepted for any other source.
  const boardQuery = params.get('source') === 'selected-canvas-board';
  const detailsQuery = !params.size ? undefined : boardQuery ? { card: params.get('card'), source: params.get('source'), ...(params.has('member') && { member: params.get('member') }), ...(params.has('selection') && { selection: params.get('selection') }) }
    : { card: params.get('card'), source: params.get('source'), ...(params.has('offset') && { offset: Number(params.get('offset')) }), ...(params.has('projectOffset') && { projectOffset: Number(params.get('projectOffset')) }), ...(params.has('selection') && { selection: params.get('selection') }) };
  if (match[2] === 'details' && detailsQuery !== undefined && ([...params.keys()].some((key) => !(boardQuery ? ['card', 'source', 'member', 'selection'] : ['card', 'source', 'offset', 'projectOffset', 'selection']).includes(key))
    || [...params.keys()].some((key) => params.getAll(key).length !== 1) || ['offset', 'projectOffset'].some((key) => params.has(key) && !/^(0|[1-9]\d{0,3})$/.test(params.get(key)!)) || !isRemoteDetailsQuery(detailsQuery))) {
    sendJson(ctx.res, 400, { error: 'invalid_details_query' }); return;
  }
  const changesQuery = { scope: params.get('scope'), ...(params.has('offset') && { offset: Number(params.get('offset')) }), ...(params.has('fileKey') && { fileKey: params.get('fileKey') }) };
  if (match[2] === 'changes' && ([...params.keys()].some((key) => !['scope', 'offset', 'fileKey'].includes(key))
    || [...params.keys()].some((key) => params.getAll(key).length !== 1) || params.has('offset') && !/^(0|[1-9]\d{0,4})$/.test(params.get('offset')!) || !isRemoteChangesQuery(changesQuery))) {
    sendJson(ctx.res, 400, { error: 'invalid_changes_query' }); return;
  }
  const { readRemoteAgentChanges, readRemoteAgentDetails, readRemoteAgentSettings } = await import(/* webpackChunkName: "annex-details-readers" */ './annex-details-readers');
  if (!authorized()) { sendJson(ctx.res, 403, { error: 'settings_read_refused' }); return; }
  const result = match[2] === 'changes' && isRemoteChangesQuery(changesQuery) ? await readRemoteAgentChanges(agentId, changesQuery, authorized) : match[2] === 'details'
    ? await readRemoteAgentDetails(agentId, authorized, detailsQuery && isRemoteDetailsQuery(detailsQuery) ? detailsQuery : undefined)
    : await readRemoteAgentSettings(agentId, authorized);
  if (!authorized()) { sendJson(ctx.res, 403, { error: 'settings_read_refused' }); return; }
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (result.status === 429) ctx.res.setHeader('Retry-After', '1');
  sendJson(ctx.res, result.status, result.body);
}

/** Selected role metadata only: the exact ordinary Details desktop gate, not controller-history authority. */
export async function handleSelectedDispatcherDetailsRoute(ctx: AnnexRouteContext): Promise<void> {
  if (privateRequestRefused(ctx)) return;
  const authorized = () => desktopDetailsAuthorized(ctx);
  if (!authorized()) { sendJson(ctx.res, 403, { error: 'desktop_controller_required' }); return; }
  // Selection belongs to this pinned host. No caller id, address, role or path is accepted; only a Connections
  // source page or Actions relationship page of the host-selected role, parsed as strictly as ordinary Details pages.
  const params = new URL(ctx.url, 'http://localhost').searchParams;
  const actions = params.get('card') === 'actions', allowedKeys = actions ? ['card', 'source', 'offset', 'selection'] : ['card', 'source', 'offset', 'projectOffset'];
  const query = !params.size ? undefined : actions
    ? { card: params.get('card'), source: params.get('source'), ...(params.has('offset') && { offset: Number(params.get('offset')) }), ...(params.has('selection') && { selection: params.get('selection') }) }
    : { card: params.get('card'), source: params.get('source'), ...(params.has('offset') && { offset: Number(params.get('offset')) }), ...(params.has('projectOffset') && { projectOffset: Number(params.get('projectOffset')) }) };
  const valid = query === undefined || ![...params.keys()].some((key) => !allowedKeys.includes(key) || params.getAll(key).length !== 1)
    && !['offset', 'projectOffset'].some((key) => params.has(key) && !/^(0|[1-9]\d{0,3})$/.test(params.get(key)!))
    && (actions ? isSelectedDispatcherActionsQuery(query) : isSelectedDispatcherConnectionsQuery(query));
  if (!valid) { sendJson(ctx.res, 400, { error: 'invalid_dispatcher_details_query' }); return; }
  const { readSelectedDispatcherDetails } = await import(/* webpackChunkName: "annex-details-readers" */ './annex-details-readers');
  if (!authorized()) { sendJson(ctx.res, 403, { error: 'details_read_refused' }); return; }
  const result = await readSelectedDispatcherDetails(authorized, query && (isSelectedDispatcherActionsQuery(query) || isSelectedDispatcherConnectionsQuery(query)) ? query : undefined);
  if (!authorized()) { sendJson(ctx.res, 403, { error: 'details_read_refused' }); return; }
  if (result.status === 200) {
    let current = false;
    try { current = result.receipt?.current() === true; }
    catch { /* telemetry-exempt: a final admission failure withholds all private evidence. */ }
    if (!current) { sendJson(ctx.res, 409, { error: 'dispatcher_role_changed' }); return; }
  }
  if (result.status === 429) ctx.res.setHeader('Retry-After', '1');
  sendJson(ctx.res, result.status, result.body);
}
