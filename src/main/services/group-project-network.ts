import { listGrantRequests, onGrantRequestsChanged } from './grant-requests';
/**
 * Network group projects over Annex (#3363): the requests between computers.
 *
 * The host service (group-project-host.ts) keeps every store; this module only
 * carries requests. A copy catches up from its host when they connect and when
 * the host says something changed; writes made while the host was away go to
 * it, in order, on the next connect. Only computers in the Annex Network take
 * part (members, never phones), over the pinned mTLS connection.
 */
import {
  GROUP_PROJECT_CHANGED_PATH, GROUP_PROJECT_CREATE_CAPABILITIES_PATH, GROUP_PROJECT_SYNC_PATH, GROUP_PROJECT_WRITE_PATH,
  readChangedNotice, readSyncRequest, readSyncResponse, readWriteRequest, readWriteResponse, supportsDefaultTools, supportsMemberTools,
  type ChangedNotice, type QueuedWrite, type RemoteCreateAnswer, type RemoteCreateCapabilities, type SyncRequest, type SyncResponse, type WriteResponse,
} from '../../shared/group-project-network';
import type { GroupProjectNetworkRefusal } from '../../shared/group-project-types';
import { groupProjectHost } from './group-project-host';
import { groupProjectRemoteCreate } from './group-project-remote-create';
import { groupProjectRoster } from './group-project-roster';
import type { RosterAnswer } from '../../shared/group-project-roster';
import { appLog } from './log-service';
import type { GroupWriteAuthority } from './group-project-write-authority';

export interface GroupProjectNetworkTransport {
  connected(machine: string): boolean;
  post(machine: string, path: string, body: Record<string, unknown>, options?: { maxResponseBytes?: number }): Promise<{ status: number; body: unknown }>;
  onConnected(listener: (machine: string) => void): () => void;
  machineName(machine: string): string | undefined;
}

export interface StartGroupProjectNetworkOptions {
  transport: GroupProjectNetworkTransport;
  /** A computer in this machine's Annex Network. */
  isMember(machine: string): boolean;
  /** Every computer in the network now. */
  members(): string[];
  onMembershipChanged(listener: () => void): () => void;
  /** Tell an agent here that the host refused its change. */
  notifyAgent?(agentId: string, text: string): void;
  /** Remove a group project's saved Canvas cards, wires and guidance: its copy here went. */
  purgeViews?(groupProjectId: string): Promise<void>;
}

/** Changes are told in one notice per burst. */
const NOTICE_DELAY_MS = 250;

let options: StartGroupProjectNetworkOptions | null = null;
let lifecycle = 0;
const pullChains = new Map<string, Promise<void>>();

async function postJson(machine: string, path: string, body: Record<string, unknown>): Promise<unknown> {
  const response = await options!.transport.post(machine, path, body);
  if (response.status !== 200) throw new Error(`${path} answered ${response.status}.`);
  return response.body;
}

function logFailure(what: string, machine: string, err: unknown): void {
  // telemetry-exempt: network failures are retried at the next connect or notice; logged
  appLog('core:group-project', 'warn', `Network group projects: ${what} failed`, {
    meta: { machine, error: err instanceof Error ? err.message : String(err) },
  });
}

/** Catch up from a host, one request at a time per host. */
function pullFrom(machine: string, flush: boolean): Promise<void> {
  const previous = pullChains.get(machine) ?? Promise.resolve();
  const next = previous.then(async () => {
    if (!options?.transport.connected(machine) || !options.isMember(machine)) return;
    // Waiting writes first, so the copy then shows what the host made of them.
    if (flush) await groupProjectHost.flushOutbox(machine);
    else await groupProjectHost.syncFrom(machine);
  }).catch((err) => logFailure('catching up', machine, err));
  pullChains.set(machine, next);
  void next.finally(() => { if (pullChains.get(machine) === next) pullChains.delete(machine); });
  return next;
}

/** Delays between attempts to remove a dropped copy's Canvas cards; the next start tries again after that. */
const VIEW_PURGE_RETRY_MS = [1_000, 10_000, 60_000];

export function startGroupProjectNetwork(start: StartGroupProjectNetworkOptions): () => void {
  const generation = ++lifecycle;
  options = start;
  const purgeViews = async (id: string): Promise<void> => {
    if (!start.purgeViews) return;
    for (let attempt = 0; ; attempt++) {
      try {
        await start.purgeViews(id);
        await groupProjectHost.markViewsPurged(id);
        return;
      } catch (err) {
        logFailure('removing a copy\'s canvas cards', id, err);
        if (attempt >= VIEW_PURGE_RETRY_MS.length || generation !== lifecycle) return;
        await new Promise((resolve) => { const t = setTimeout(resolve, VIEW_PURGE_RETRY_MS[attempt]); t.unref?.(); });
      }
    }
  };
  // Asked of the host being written to. An older one answers 404, or leaves the field out.
  const askHost = async (machine: string, takes: (body: unknown) => boolean): Promise<boolean | null> => {
    try {
      const response = await start.transport.post(machine, GROUP_PROJECT_CREATE_CAPABILITIES_PATH, {});
      if (response.status === 404) return false;
      return response.status === 200 ? takes(response.body) : null;
    } catch (err) {
      // telemetry-exempt: logged; not known yet, so the change waits and is asked about again
      logFailure('asking a host what it takes', machine, err);
      return null;
    }
  };
  groupProjectHost.setNetworkLink({
    connected: (machine) => start.transport.connected(machine),
    isMember: (machine) => start.isMember(machine),
    machineName: (machine) => start.transport.machineName(machine),
    sync: async (machine, request: SyncRequest): Promise<SyncResponse> =>
      readSyncResponse(await postJson(machine, GROUP_PROJECT_SYNC_PATH, request as unknown as Record<string, unknown>), machine),
    sendWrites: async (machine, writes: QueuedWrite[]): Promise<WriteResponse> =>
      readWriteResponse(await postJson(machine, GROUP_PROJECT_WRITE_PATH, { v: 1, writes } as unknown as Record<string, unknown>)),
    memberToolsSupport: (machine) => askHost(machine, supportsMemberTools),
    defaultToolsSupport: (machine) => askHost(machine, supportsDefaultTools),
    notifyRefusal: (refusal: GroupProjectNetworkRefusal) => {
      if (!refusal.author.agentId || !start.notifyAgent) return;
      start.notifyAgent(refusal.author.agentId, `[Group project] Your ${refusal.op === 'post' ? 'post' : 'change'} waited for its host and was refused: ${refusal.reason}`);
    },
  });

  // Creating on another computer (#3547): sent at once or not at all, never queued.
  groupProjectRemoteCreate.setLink({
    connected: (machine) => start.transport.connected(machine),
    isMember: (machine) => start.isMember(machine),
    members: () => start.members(),
    machineName: (machine) => start.transport.machineName(machine),
    post: (machine, path, body) => start.transport.post(machine, path, body),
  });

  // The host's roster (#3548): read-only, asked for when a person looks.
  groupProjectRoster.setLink({
    connected: (machine) => start.transport.connected(machine),
    isMember: (machine) => start.isMember(machine),
    machineName: (machine) => start.transport.machineName(machine),
    post: (machine, path, body, postOptions) => start.transport.post(machine, path, body, postOptions),
  });

  // On connect: send what waited, then catch up.
  const offConnected = start.transport.onConnected((machine) => {
    if (!start.isMember(machine)) return;
    // It may have been updated, or rolled back, while away.
    groupProjectHost.forgetHostSupport(machine);
    void pullFrom(machine.toLowerCase(), true);
  });

  // As host: tell connected computers when a network group project here changes, once per burst.
  const pending = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const notify = async (): Promise<void> => {
    timer = null;
    const ids = [...pending];
    pending.clear();
    const notice: ChangedNotice = { v: 1, ids };
    for (const machine of start.members()) {
      if (!start.transport.connected(machine)) continue;
      await postJson(machine, GROUP_PROJECT_CHANGED_PATH, notice as unknown as Record<string, unknown>).catch((err) => logFailure('telling of a change', machine, err));
    }
  };
  const approvalIds = new Set(listGrantRequests().filter(request => request.toolName?.startsWith('group_project.')).map(request => request.requestId));
  const offApprovals = onGrantRequestsChanged((change) => {
    if (change.kind === 'added') {
      if (change.request.toolName?.startsWith('group_project.')) approvalIds.add(change.request.requestId);
      return;
    }
    const relevant = change.requestIds.reduce((found, id) => approvalIds.delete(id) || found, false);
    if (relevant && !timer) {
      timer = setTimeout(() => { void notify(); }, NOTICE_DELAY_MS);
      timer.unref?.();
    }
  });
  const offChanged = groupProjectHost.onChange((change) => {
    // This computer's copy went (deleted on its host, or no longer shared): so do its cards and wires.
    if (change.part === 'deleted' && change.project?.network?.role === 'replica') {
      void purgeViews(change.groupProjectId);
      return;
    }
    void (async () => {
      const project = change.project ?? await groupProjectHost.get(change.groupProjectId).catch((): null => null);
      if (!project || project.network?.role === 'replica' || (project.scope?.reach !== 'network' && change.part !== 'deleted')) return;
      pending.add(change.groupProjectId);
      if (!timer) {
        timer = setTimeout(() => { void notify(); }, NOTICE_DELAY_MS);
        timer.unref?.();
      }
    })();
  });

  // A computer that left: its group projects become read-only copies here, and its agents leave ours.
  let known = new Set(start.members().map((m) => m.toLowerCase()));
  const offMembers = start.onMembershipChanged(() => {
    const now = new Set(start.members().map((m) => m.toLowerCase()));
    for (const machine of known) {
      if (!now.has(machine)) void groupProjectHost.machineRemoved(machine).catch((err) => logFailure('removing a computer', machine, err));
    }
    known = now;
  });

  // Cards of copies dropped before a crash or a failed removal go now.
  void groupProjectHost.pendingViewPurges().then(async (ids) => { for (const id of ids) await purgeViews(id); })
    .catch((err) => logFailure('removing dropped copies\' canvas cards', '', err));

  // Catch up with every computer already connected.
  for (const machine of start.members()) {
    if (start.transport.connected(machine)) void pullFrom(machine.toLowerCase(), true);
  }

  return () => {
    if (generation !== lifecycle) return;
    lifecycle++;
    offConnected();
    offChanged();
    offApprovals();
    offMembers();
    if (timer) clearTimeout(timer);
    groupProjectHost.setNetworkLink(null);
    groupProjectRemoteCreate.setLink(null);
    groupProjectRoster.setLink(null);
    options = null;
    pullChains.clear();
  };
}

// ── Receiving (called by annex-server's routes, for an authenticated network computer) ──

export async function receiveGroupProjectSync(machine: string, raw: unknown): Promise<SyncResponse> {
  return groupProjectHost.networkSnapshot(readSyncRequest(raw));
}

export async function receiveGroupProjectWrites(machine: string, raw: unknown, authority?: GroupWriteAuthority): Promise<WriteResponse> {
  authority?.assertRequest();
  const request = readWriteRequest(raw);
  return authority ? groupProjectHost.applyRemoteWrites(machine, request, authority) : groupProjectHost.applyRemoteWrites(machine, request);
}

/** Host-owned service lifetime, captured before body I/O, never a request field. */
export function groupWriteIncarnation(): string { return `${lifecycle}:${groupProjectHost.writeAuthorityGeneration()}`; }

export function receiveGroupProjectChanged(machine: string, raw: unknown): void {
  readChangedNotice(raw);
  void pullFrom(machine.toLowerCase(), true);
}

/** A person on another computer asks to create a group project here (#3547). */
export function receiveGroupProjectCreate(machine: string, raw: unknown): Promise<RemoteCreateAnswer> {
  return groupProjectRemoteCreate.receive(machine, raw);
}

export function groupProjectCreateCapabilities(): RemoteCreateCapabilities {
  return groupProjectRemoteCreate.capabilities();
}

/** Another computer asks for a page of a group project's roster (#3548). */
export function receiveGroupProjectRoster(machine: string, raw: unknown): Promise<RosterAnswer> {
  return groupProjectRoster.receive(machine, raw);
}
