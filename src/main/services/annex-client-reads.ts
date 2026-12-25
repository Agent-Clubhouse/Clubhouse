/** Reading a chat, or an agent's Details, on a paired computer. An answer counts only on the connection it was asked on. */
import {
  CONTROLLER_CHAT_MAX_BYTES, CONTROLLER_CHAT_PATH, type ControllerChatPage, type ControllerChatQuery, type ControllerChatSessions,
  type ControllerReadResult,
} from '../../shared/controller-chat';
import { isRemoteAgentChanges, isRemoteChangesQuery, REMOTE_CHANGES_MAX_BYTES, type RemoteAgentChanges } from '../../shared/remote-agent-changes';
import { REMOTE_DETAILS_MAX_BYTES, type RemoteAgentDetails } from '../../shared/remote-agent-details';
import { isRemoteDetailsQuery, type RemoteDetailsQuery } from '../../shared/remote-details-query';
import {
  isSelectedDispatcherDetails, isSelectedDispatcherPage, isSelectedDispatcherPageQuery, type SelectedDispatcherDetails,
  type SelectedDispatcherPageQuery,
} from '../../shared/selected-dispatcher-details';
import {
  controllerReadCurrent, type ControllerReadLease, controllerReads, controllerReadTrust, getControllerReadObservation, reverseControllerReadReady,
} from './annex-client-reach';
import { type SatelliteConnectionInternal, satelliteFor } from './annex-client-satellites';
import { captureConnection, commandClient, type HostConnection, invalidateSnapshotAdmission, type JsonAnswer, readAnswer, satelliteJson } from './annex-client-streams';
import * as annexControl from './annex-control';
import { answerIf, answerOfStatus, detailsAnswer, detailsParams } from './annex-details-answer';
import * as annexIdentity from './annex-identity';
import * as annexPeers from './annex-peers';
import { selectRequestRoute } from './annex-routes';

/** A page of a satellite chat agent's transcript, with its state, pending prompts and epoch. */
export async function requestChatPage(fingerprint: string, agentId: string, opts: { beforeSeq?: number; limit?: number; fullEventSeq?: number; sessionId?: string; permissionRequestId?: string } = {}): Promise<unknown> {
  if (opts.fullEventSeq !== undefined || opts.permissionRequestId !== undefined) {
    let route: string;
    if (opts.permissionRequestId !== undefined && typeof opts.permissionRequestId === 'string' && opts.permissionRequestId.length > 0 && opts.permissionRequestId.length <= 256) {
      route = `/api/v1/agents/${encodeURIComponent(agentId)}/permissions/${encodeURIComponent(opts.permissionRequestId)}`;
    } else {
      if (!Number.isSafeInteger(opts.fullEventSeq) || opts.fullEventSeq < 1 || typeof opts.sessionId !== 'string' || !opts.sessionId || opts.sessionId.length > 256) throw new Error('Invalid full-event query');
      route = `/api/v1/mobile/agents/${encodeURIComponent(agentId)}/chat/events/${opts.fullEventSeq}?sessionId=${encodeURIComponent(opts.sessionId)}`;
    }
    const full = await satelliteJson(fingerprint, 'GET', route, undefined, { maxResponseBytes: 32 * 1024 * 1024 });
    if (full.status !== 200) throw new Error(`The complete request is unavailable (HTTP ${full.status}).`);
    return full.body;
  }
  const query = new URLSearchParams();
  if (opts.beforeSeq !== undefined) query.set('beforeSeq', String(opts.beforeSeq));
  if (opts.limit !== undefined) query.set('limit', String(opts.limit));
  const qs = query.toString();
  const res = await satelliteJson(fingerprint, 'GET', `/api/v1/mobile/agents/${encodeURIComponent(agentId)}/chat${qs ? `?${qs}` : ''}`);
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  commandClient.rememberEpoch(fingerprint, res.body);
  return res.body;
}

const chatAnswer = <T>(res: JsonAnswer): ControllerReadResult<T> => (
  answerOfStatus(res) ?? answerIf((body): body is T => !!body && typeof body === 'object')(res.body)
);

/** Desktop controller reads use pinned TLS, but never the mobile command endpoint. */
async function directControllerChatRead<T>(sat: SatelliteConnectionInternal, path: string): Promise<ControllerReadResult<T>> {
  try {
    return chatAnswer(await satelliteJson(sat.fingerprint, 'GET', path, undefined, { maxResponseBytes: CONTROLLER_CHAT_MAX_BYTES }));
  } catch {
    // telemetry-exempt: a bounded state, never a remote error containing conversation text.
    return { status: sat.state === 'connected' ? 'error' : 'offline' };
  }
}

async function controllerChatRead<T>(machine: string, path: string): Promise<ControllerReadResult<T>> {
  const fingerprint = machine.toLowerCase();
  const sat = satelliteFor(machine);
  const route = selectRequestRoute(fingerprint, annexIdentity.getIdentity()?.fingerprint ?? '', {
    direct: sat?.state === 'connected' ? { fingerprint, host: sat.host, port: sat.mainPort, source: 'known' } : null,
    reverse: reverseControllerReadReady(fingerprint),
  });
  if (!route) return { status: 'offline' };
  if (route.via === 'direct' && sat) return directControllerChatRead<T>(sat, path);
  const lease: ControllerReadLease = {
    fingerprint, trust: controllerReadTrust(fingerprint), revision: getControllerReadObservation(fingerprint).revision,
    controller: new AbortController(),
  };
  controllerReads.add(lease);
  try {
    const res = await annexControl.request(fingerprint, { method: 'GET', path }, {
      signal: lease.controller.signal, timeoutMs: 30_000, maxResponseBytes: CONTROLLER_CHAT_MAX_BYTES,
    });
    if (!controllerReadCurrent(lease)) return { status: 'offline' };
    return chatAnswer(readAnswer(sat, res));
  } catch {
    // telemetry-exempt: a bounded state, never remote error text.
    return { status: controllerReadCurrent(lease) ? 'error' : 'offline' };
  } finally { controllerReads.delete(lease); }
}

/** A read whose answer counts only on the connection it was asked on. Older hosts have no route; never fall back to local files or a write. */
async function checkedRead<T>({ sat, current }: HostConnection, path: () => string, maxResponseBytes: number, accept: (body: unknown) => ControllerReadResult<T>,
  options: { missing?: readonly number[]; denied?: () => void } = {}): Promise<ControllerReadResult<T>> {
  try {
    const res = await satelliteJson(sat.fingerprint, 'GET', path(), undefined, { maxResponseBytes });
    if (!current()) return { status: 'offline' };
    const settled = answerOfStatus(res, options.missing);
    if (settled?.status === 'forbidden') options.denied?.();
    return settled ?? accept(res.body);
  } catch {
    // telemetry-exempt: a bounded display status; remote errors are never shown verbatim.
    return { status: current() ? 'error' : 'offline' };
  }
}

const agentRead = async <T>(machine: string, agentId: string, resource: string, maxResponseBytes: number, accept: (body: unknown) => body is T): Promise<ControllerReadResult<T>> => {
  const connection = captureConnection(machine);
  return connection ? checkedRead(connection, () => `/api/v1/agents/${encodeURIComponent(agentId)}/${resource}`, maxResponseBytes, answerIf(accept)) : { status: 'offline' };
};

export async function requestAgentChanges(machine: string, agentId: string, query: unknown): Promise<ControllerReadResult<RemoteAgentChanges>> {
  if (!isRemoteChangesQuery(query)) return { status: 'error' };
  const params = new URLSearchParams({ scope: query.scope, ...(query.offset !== undefined && { offset: String(query.offset) }), ...(query.fileKey && { fileKey: query.fileKey }) });
  return agentRead(machine, agentId, `changes?${params}`, REMOTE_CHANGES_MAX_BYTES, (body) => isRemoteAgentChanges(body, agentId, query));
}

/** Explicit selected-host role GET. Never resolves an address, caches a role or falls back to another surface.
 * A Connections or Actions page query must name the role agent its first page returned; a different role is an error. */
export async function requestDispatcherDetails(machine: string, query?: SelectedDispatcherPageQuery, expectedAgentId?: string): Promise<ControllerReadResult<SelectedDispatcherDetails>> {
  // Capture the page identity before any await, then validate the copy; no caller object can retarget the URL or response check.
  let copy: unknown;
  try { copy = query === undefined ? undefined : { ...query }; }
  catch { return { status: 'error' }; /* telemetry-exempt: an unreadable caller query is invalid, never partially used. */ }
  const expected = expectedAgentId, valid = copy === undefined ? undefined : isSelectedDispatcherPageQuery(copy) ? copy : null;
  if (valid === null || valid && (typeof expected !== 'string' || !expected)) return { status: 'error' };
  const page: Readonly<SelectedDispatcherPageQuery> | undefined = !valid ? undefined : valid.card === 'actions'
    ? Object.freeze({ card: valid.card, source: valid.source, offset: valid.offset ?? 0, ...(valid.selection !== undefined && { selection: valid.selection }) })
    : Object.freeze({ card: valid.card, source: valid.source, offset: valid.offset ?? 0, projectOffset: valid.projectOffset ?? 0 });
  const connection = captureConnection(machine);
  if (!connection) return { status: 'offline' };
  const { sat } = connection;
  const peer = annexPeers.getPeer(sat.fingerprint);
  if (!peer?.tlsCertificateFingerprint || peer.networkPending || !annexPeers.controlledFromHere(peer)) return { status: 'forbidden' };
  const receipt = sat.snapshotReceipt;
  const params = page && new URLSearchParams(Object.entries(page).map(([key, value]) => [key, String(value)]));
  return checkedRead({ sat, current: () => connection.current() && sat.snapshotReceipt === receipt }, () => `/api/v1/dispatcher/details${params ? `?${params}` : ''}`, REMOTE_DETAILS_MAX_BYTES,
    answerIf((body): body is SelectedDispatcherDetails => (page ? isSelectedDispatcherPage(body, page) && body.agentId === expected : isSelectedDispatcherDetails(body))),
    // An older host rejects any role query; its role pages are unavailable, not an error.
    { missing: page ? [409, 400] : [409], denied: () => invalidateSnapshotAdmission(sat, receipt) });
}

/** Same pinned paired-desktop read, with a bounded allowlisted Details response. */
export async function requestAgentDetails(machine: string, agentId: string, query?: RemoteDetailsQuery): Promise<ControllerReadResult<RemoteAgentDetails>> {
  // Capture the page identity once, before transport awaits, and validate that frozen copy; no caller object can retarget the response.
  let page: Readonly<RemoteDetailsQuery> | undefined;
  try { page = query === undefined ? undefined : Object.freeze({ ...query }); }
  catch { return { status: 'error' }; /* telemetry-exempt: an unreadable caller query is invalid, never partially used. */ }
  if (page !== undefined && !isRemoteDetailsQuery(page)) return { status: 'error' };
  const connection = captureConnection(machine);
  if (!connection) return { status: 'offline' };
  const { sat } = connection;
  // A late denial may revoke only the receipt it was read under, never one minted by a newer snapshot.
  const receipt = sat.snapshotReceipt;
  return checkedRead(connection, () => `/api/v1/agents/${encodeURIComponent(agentId)}/details${page ? `?${detailsParams(page)}` : ''}`, REMOTE_DETAILS_MAX_BYTES,
    detailsAnswer(agentId, page), { missing: page ? [400] : [], denied: () => invalidateSnapshotAdmission(sat, receipt) });
}

export function requestControllerChatPage(machine: string, opts: ControllerChatQuery = {}): Promise<ControllerReadResult<ControllerChatPage>> {
  const query = new URLSearchParams();
  for (const key of ['sessionId', 'beforeSeq', 'afterSeq', 'limit'] as const) {
    if (opts[key] !== undefined) query.set(key, String(opts[key]));
  }
  return controllerChatRead(machine, `${CONTROLLER_CHAT_PATH}?${query}`);
}

export function requestControllerChatSessions(machine: string): Promise<ControllerReadResult<ControllerChatSessions>> {
  return controllerChatRead(machine, `${CONTROLLER_CHAT_PATH}/sessions`);
}
