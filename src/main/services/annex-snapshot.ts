/**
 * Keeping other computers and phones up to date: when a snapshot is built, who gets it whole or in two parts,
 * and the agent and project patches sent in between.
 */
import { randomUUID } from 'crypto';
import * as path from 'path';
import { WebSocket } from 'ws';
import { snapshotErrorFramePayload } from '../../shared/annex-snapshot-protocol';
import { APP_UPDATE_CHANGED_EVENT } from '../../shared/app-update';
import type { ChatSessionState } from '../../shared/chat';
import { MOBILE_WS_FRAME_MAX_BYTES } from '../../shared/icon-limits';
import { ANNEX_PROTOCOL_VERSION, type Project } from '../../shared/types';
import { recordSnapshotBuild, recordSnapshotFailure, type SnapshotTrigger } from '../telemetry/annex-telemetry';
import * as agentConfig from './agent-config';
import { getAgentRuntime } from './agent-runtime';
import {
  captureAgentObservation, type CapturedObservation, observationDurablePath, observationEpoch, observationRevisions, ptyObservationListeners, noteObservationPushed } from './annex-agent-observation';
import * as eventReplay from './annex-event-replay';
import { noteFrameSize, reportFrameOverLimit, reportSnapshot } from './annex-frame-limits';
import {
  agentKey, broadcastAndBuffer, broadcastFrame, canObserveAgentState, firstSnapshotWaiters, hasObservationAudience, heldFrames, type HeldFrames,
  issuePrivateStreamScope, type LiveAudience, patchedAgents, phoneVisibleAgents, progressiveSeen, releaseFrames, sendWithCursor, snapshotFormOf,
  withdrawnAgents, wsProgressive, wsSnapshotCursor, setProgressiveSeen } from './annex-live-frames';
import { noteTier2Owed, type Tier1Sent, tier2Receipts, tier2Waiters, forgetAllTier2 } from './annex-parked-sockets';
import {
  AGENT_UPDATED_EVENT, agentPatch, buildTier1, buildTier2, diffProjects, NETWORK_UPDATED_EVENT, PROJECT_UPDATED_EVENT, type ProjectBaseline,
  projectBaseline, projectPatch, projectWire, TIER1_FRAME, TIER2_FRAME,
} from './annex-progressive-snapshot';
import { agentPolicies, type AssembledSources, assembleSnapshot, type BuiltSnapshot, grantsForViewer, grantViewerOf, snapshotFrame } from './annex-snapshot-assemble';
import { catalogOrchestration, type DurableConfigs, mapDurableAgent, projectStateEntry } from './annex-snapshot-fields';
import { loadedDurables, readSnapshotSourcesData, type SnapshotSources, visibleDurables, resetIconBudgetWarning } from './annex-snapshot-sources';
import { captureSocket, isPhoneSocket, mobileCommands, serverGeneration, socketStillPaired, tlsServer, wss } from './annex-sockets';
import { getAppUpdateStatus } from './app-update-request';
import { TEMPORARY_FAILURE_RETRY_MS as ICON_RETRY_MS } from './icon-images';
import { logFailure } from './log-failure';
import { appLog } from './log-service';
import { DISPATCHER_PROJECT_ID, dispatcherRecord } from './mobile-dispatcher';
import { cachedRepoKeys } from './project-repo-keys';
import { getProjectState, isProjectStateReady } from './project-state-store';
import * as projectStore from './project-store';
import type { RemoteAgentState } from './remote-agent-event-feed';
import { pendingCall } from './timing';

/**
 * A snapshot's reads get this long, then count as a failure. Everyone waiting on a
 * build waits on all of it. `snapshot_failed` is what starts a phone's 30 second grace,
 * after which it reconnects, so a phone waiting on a hung build has about 45 seconds
 * from connecting. The reads can't be cancelled: whatever they return later is ignored.
 */
export const SNAPSHOT_BUILD_TIMEOUT_MS = 15_000;
/** Reads given up on and still running. While there's one, no more start, so retries can't pile up behind a hung disk. */
const abandonedSnapshotReads = new Set<Promise<unknown>>();

/** A snapshot's disk reads. */
export async function readSnapshotSources(): Promise<SnapshotSources> {
  const startMs = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (abandonedSnapshotReads.size > 0) throw new Error('snapshot_build_stuck');
    const generation = refreshGeneration;
    const read = readSnapshotSourcesData({ revision: snapshotDirtyRevision, repoKeysChanged: broadcastSnapshotRefresh, iconsUnknown: noteSnapshotIconsUnknown });
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        // The server stopped since this began, so it says nothing about the one running now.
        if (generation === refreshGeneration) abandonedSnapshotReads.add(read);
        const done = () => { abandonedSnapshotReads.delete(read); };
        read.then(done, done);
        reject(new Error('snapshot_build_timeout'));
      }, SNAPSHOT_BUILD_TIMEOUT_MS);
      timer.unref?.();
    });
    return await Promise.race([read, timeout]);
  } catch (err) {
    recordSnapshotFailure('build_failed');
    throw err;
  } finally {
    clearTimeout(timer);
    recordSnapshotBuild(startMs);
  }
}

/** Forgets agents whose patches are all gone, both from the replay buffer and from what sockets hold. */
export function prunePatchedAgents(): void {
  if (patchedAgents.size === 0 && withdrawnAgents.size === 0) return;
  // An empty buffer has no oldest seq.
  let oldest = eventReplay.getOldestSeq() || eventReplay.getLastSeq() + 1;
  for (const ws of wss?.clients ?? []) {
    for (const { render, seq } of heldFrames.get(ws)?.frames ?? []) if (render && seq !== undefined && seq < oldest) oldest = seq;
  }
  for (const agents of [patchedAgents, withdrawnAgents]) {
    for (const [key, seq] of agents) if (seq < oldest) agents.delete(key);
  }
}
/** Agents removed during the running build, told or not: it may have read them before. */
const removedDuringBuild = new Set<string>();

/** Snapshot rows were handed to a phone. */
function noteAgentsSent(ws: WebSocket, agents: unknown): void {
  if (!isPhoneSocket(ws)) return;
  for (const [projectId, rows] of Object.entries((agents ?? {}) as Record<string, Array<{ id: string }>>)) {
    for (const row of rows) phoneVisibleAgents.add(agentKey(projectId, row.id));
  }
}

/** Takes out agents removed while this was being built, and all that is kept under their ids. */
function dropRemovedAgents({ payload, iconRefs }: BuiltSnapshot): void {
  if (removedDuringBuild.size === 0) return;
  const left = new Set<string>();
  for (const [projectId, rows] of Object.entries(payload.agents as Record<string, Array<{ id: string }>>)) {
    payload.agents[projectId] = rows.filter((row) => !removedDuringBuild.has(agentKey(projectId, row.id)));
    for (const { id } of payload.agents[projectId] as Array<{ id: string }>) left.add(id);
  }
  for (const key of removedDuringBuild) {
    const [, id] = JSON.parse(key) as [string, string];
    // Its icon can be there without its row, when the rows are newer than the icons.
    if (!left.has(id)) for (const byId of [payload.agentsMeta, payload.agentIcons, iconRefs?.agents]) if (byId) delete (byId as Record<string, unknown>)[id];
  }
}

/** The last build's icons are what the next Tier 1 lists, so a removed agent's goes from there too. */
function forgetAgentIcon(agentId: string): void {
  const refs = lastSnapshotReads?.iconSet.iconRefs?.agents;
  if (!refs?.[agentId]) return;
  const elsewhere = projectStore.peekListedProjects()?.some((project) => loadedDurables(project.path)?.some((durable) => durable.id === agentId));
  if (!elsewhere) delete refs[agentId];
}

/** What the last build read that isn't kept in memory anywhere else, for a Tier 1 built without reading. */
let lastSnapshotReads: Pick<SnapshotSources, 'policiesByProject' | 'iconSet' | 'groupProjects' | 'groupProjectActions' | 'bulletinDigests' | 'revision'> | null = null;

/** A snapshot's sources from memory alone, or null when a project or its agents haven't been read yet. */
function peekSnapshotSources(): AssembledSources | null {
  const projects = projectStore.peekListedProjects();
  if (!projects) return null;
  const durablesByProject: Record<string, DurableConfigs> = {};
  const listed = new Set([dispatcherRecord()?.id]);
  for (const project of projects) {
    const durables = loadedDurables(project.path);
    if (!durables) return null;
    durablesByProject[project.id] = durables;
    for (const { id } of durables) listed.add(id);
  }
  // The rows are newer than the last build's icons.
  const refs = lastSnapshotReads?.iconSet.iconRefs;
  const iconRefs = refs && { ...refs, agents: Object.fromEntries(Object.entries(refs.agents).filter(([id]) => listed.has(id))) };
  return {
    projects, durablesByProject,
    policiesByProject: lastSnapshotReads?.policiesByProject ?? {},
    // Replacing an image changes nothing in memory, so versions from before any such change aren't known.
    iconSet: { projectIcons: {}, agentIcons: {}, stats: { iconCount: 0, iconBytes: 0, iconsLeftOut: 0 },
      ...(lastSnapshotReads && lastSnapshotReads.revision >= snapshotUnpatchedRevision && { iconRefs }) },
    canvasState: {}, appCanvasState: null,
    groupProjects: lastSnapshotReads?.groupProjects ?? [], groupProjectActions: lastSnapshotReads?.groupProjectActions ?? [],
    bulletinDigests: lastSnapshotReads?.bulletinDigests ?? {},
    repoKeys: cachedRepoKeys(projects, Date.now(), broadcastUnscopedRefresh),
  };
}
export const wsSnapshotVersions = new WeakMap<WebSocket, number>();
export const wsApprovalFeatures = new WeakMap<WebSocket, readonly string[]>();

/** After a failed build, how long until the next. Past the end, the last one repeats. */
export const SNAPSHOT_RETRY_DELAYS_MS = [2000, 8000, 30_000, 60_000];
/**
 * How long a snapshot too large to send is taken at its word. It stays too large
 * until something changes, so this is only a backstop.
 */
export const SNAPSHOT_OVERSIZE_RETRY_MS = 5 * 60_000;
/** A change is worth a look, but only this often: a busy host could otherwise rebuild a huge snapshot nonstop. */
export const SNAPSHOT_OVERSIZE_RECHECK_MS = 30_000;

/**
 * Snapshots can't be sent right now, and when to try again. This covers the whole
 * host rather than each socket: phones reconnect every few seconds, and each new
 * socket wanting its own build is how a failure turns into constant work. Inside the
 * window nothing builds, and a phone hears `snapshot_failed` at once. When it ends,
 * one refresh runs and serves everyone waiting.
 */
let snapshotBlock: { kind: 'failed' | 'oversize'; until: number; startedAt: number } | null = null;
let snapshotFailures = 0;
const snapshotOversizeRecheck = pendingCall(refreshSnapshotNow);
const snapshotBlockEnd = pendingCall(() => {
  // A timer can fire just before the clock reaches `until`, and this retry must not hit its own gate.
  if (snapshotBlock) snapshotBlock.until = 0;
  // With no one connected there's no one to build for. The next to connect tries.
  if (firstSnapshotWaiters.size > 0 || (wss && wss.clients.size > 0)) refreshSnapshotNow();
});

/**
 * A snapshot built while an icon couldn't be read for a reason that can pass has no
 * `iconRefs`, and nothing else may change for a long time. So once the icon's retry is
 * due, one refresh tries again. Bounded: an icon that keeps failing counts as no image
 * after a few tries (icon-images.ts), and these refreshes stop after a few in a row.
 */
export const ICON_RETRY_REFRESH_MAX = 3;
/** Past the icon's retry time, so the refresh reads the file again rather than its cached failure. */
export const ICON_RETRY_REFRESH_DELAY_MS = ICON_RETRY_MS + 1_000;
let iconRetryRefreshes = 0;
const iconRetryRefresh = pendingCall(() => {
  // No one to tell: the next socket's own build reads the icons again.
  if (!wss || wss.clients.size === 0) { iconRetryRefreshes = 0; return; }
  broadcastSnapshotRefresh();
});

function noteSnapshotIconsUnknown(unknown: boolean): void {
  if (!unknown) { iconRetryRefreshes = 0; return; }
  if (iconRetryRefresh.isPending() || iconRetryRefreshes >= ICON_RETRY_REFRESH_MAX) return;
  iconRetryRefreshes++;
  iconRetryRefresh.start(ICON_RETRY_REFRESH_DELAY_MS);
}

function setSnapshotBlock(kind: 'failed' | 'oversize'): void {
  // Several builds can fail together: that's one failure, not several steps of backoff.
  if (kind === 'failed' && snapshotBlock && Date.now() < snapshotBlock.until) return;
  const delay = kind === 'oversize'
    ? SNAPSHOT_OVERSIZE_RETRY_MS
    : SNAPSHOT_RETRY_DELAYS_MS[Math.min(snapshotFailures++, SNAPSHOT_RETRY_DELAYS_MS.length - 1)];
  snapshotBlock = { kind, until: Date.now() + delay, startedAt: Date.now() };
  snapshotBlockEnd.clear();
  snapshotBlockEnd.start(delay);
}

function snapshotTooLargeForNow(): boolean {
  return snapshotBlock?.kind === 'oversize' && Date.now() < snapshotBlock.until;
}

function clearSnapshotBlock(): void {
  snapshotBlock = null;
  snapshotFailures = 0;
  snapshotBlockEnd.clear();
}

/** Tell the phone once, and keep the socket and its commands. Events stay back until a snapshot goes out. */
function firstSnapshotFailed(ws: WebSocket): void {
  const held = heldFrames.get(ws);
  if (!held || ws.readyState !== WebSocket.OPEN) return;
  try {
    if (!held.retrying) ws.send(JSON.stringify({ type: 'error', payload: snapshotErrorFramePayload('snapshot_failed') }));
  } catch (sendErr) {
    // telemetry-exempt: logged at debug; the client is likely disconnected.
    logFailure('core:annex', 'Failed to send error to client (client likely disconnected)', sendErr, {}, 'debug');
  }
  held.retrying = true;
}

/** Send a built snapshot as this socket's first, and what was held after it. False if it's too large to send. */
export function deliverFirstSnapshot(ws: WebSocket, held: HeldFrames, built: BuiltSnapshot, trigger: SnapshotTrigger, revision = snapshotDirtyRevision): boolean {
  // Its Tier 1 couldn't come from memory, so both come from this build. One too large to send gives way to the standard snapshot.
  if (wsProgressive.has(ws) && deliverTier1(ws, held, built, trigger, revision)) {
    deliverTier2(ws, tier2Waiters.get(ws), built, trigger);
    return true;
  }
  const frame = snapshotFrame({ ...built, payload: { ...built.payload, lastSeq: held.cursor } }, trigger, snapshotFormOf(ws), grantViewerOf(built, ws), wsSnapshotVersions.get(ws), wsApprovalFeatures.get(ws), ws);
  if (Buffer.byteLength(frame) > MOBILE_WS_FRAME_MAX_BYTES) return false;
  noteFrameSize(frame, 'snapshot');
  sendWithCursor(ws, frame, held.cursor, revision);
  noteAgentsSent(ws, built.payload.agents);
  releaseFrames(ws);
  issuePrivateStreamScope(ws);
  return true;
}

/** Phones whose last standard snapshot raced a change, so the follow-up is for them too. */
const refreshOwed = new WeakSet<WebSocket>();

/** Whether a refresh has anything for this socket: always, unless patches keep it current. */
function wantsRefresh(ws: WebSocket, unpatchedRevision: number): boolean {
  return !wsProgressive.has(ws) || refreshOwed.has(ws) || (wsSnapshotCursor.get(ws)?.revision ?? -1) < unpatchedRevision;
}

/** Someone connected learns of changes only from whole snapshots. */
function snapshotOnlyClientConnected(): boolean {
  return [...(wss?.clients ?? [])].some((ws) => !wsProgressive.has(ws));
}

/** Tier 1 now, from memory. When something in it hasn't been read yet, the build sends both tiers. */
function sendTier1FromMemory(ws: WebSocket): void {
  const held = heldFrames.get(ws);
  if (!held || ws.readyState !== WebSocket.OPEN) return;
  try {
    const sources = peekSnapshotSources();
    if (sources) deliverTier1(ws, held, assembleSnapshot(sources), 'connect', snapshotDirtyRevision);
  } catch (err) { // telemetry-exempt: logged, and the build sends both tiers
    logFailure('core:annex', 'Could not send a first snapshot from memory; the build sends it', err);
  }
}

/** Sends Tier 1 and what was held after it, and leaves the socket waiting on Tier 2. False if it can't be sent. */
function deliverTier1(ws: WebSocket, held: HeldFrames, built: BuiltSnapshot, trigger: SnapshotTrigger, revision: number): boolean {
  if (!socketStillPaired(ws)) { ws.terminate(); return true; }
  const snapshotId = randomUUID();
  const lastSeq = held.cursor;
  const source = { ...built.payload, ...grantsForViewer(built.payload, grantViewerOf(built, ws), wsApprovalFeatures.get(ws) ?? []) };
  const tier1 = buildTier1(source, { snapshotId, epoch: mobileCommands.epoch, lastSeq, iconRefs: built.iconRefs,
    // Hashes of boards that may have changed since could match what a phone saved.
    ...(lastSnapshotReads && lastSnapshotReads.revision >= snapshotUnpatchedRevision && { boards: lastSnapshotReads }) });
  const frame = JSON.stringify({ type: TIER1_FRAME, payload: tier1.payload });
  const bytes = Buffer.byteLength(frame);
  if (bytes > MOBILE_WS_FRAME_MAX_BYTES) return false;
  noteFrameSize(frame, TIER1_FRAME);
  sendWithCursor(ws, frame, lastSeq, revision);
  noteAgentsSent(ws, tier1.payload.activeAgents);
  tier2Waiters.set(ws, { snapshotId, lastSeq, revision, activeIds: tier1.activeIds, policies: agentPolicies(built.payload.agents, tier1.activeIds), missingIconRefs: !built.iconRefs });
  tier2Receipts.set(ws, { written: false });
  noteTier2Owed(ws);
  reportSnapshot('ok', trigger, bytes, built.payload.projects.length + tier1.activeIds.size, { iconCount: 0, iconBytes: 0, iconsLeftOut: 0 });
  releaseFrames(ws);
  issuePrivateStreamScope(ws);
  return true;
}

/** What Tier 2 gives up to fit in a frame, in order. The agents go last. */
const TIER2_OPTIONAL_FIELDS = ['bulletinDigests', 'finishedQuickAgents', 'plugins', 'groupProjectActions', 'groupProjectMembers', 'groupProjects',
  'projectLinks', 'orchestrators', 'iconRefs', 'agentsMeta', 'sleepingAgents'];

/** Completes a Tier 1, if the socket is still open and its device still paired. It always fits: no phone is left at Tier 1. */
function deliverTier2(ws: WebSocket, sent: Tier1Sent | undefined, built: BuiltSnapshot, trigger: SnapshotTrigger): void {
  if (!sent) return;
  if (ws.readyState !== WebSocket.OPEN || !wss?.clients.has(ws)) { tier2Waiters.delete(ws); return; }
  if (!socketStillPaired(ws)) { tier2Waiters.delete(ws); ws.terminate(); return; }
  const payload = buildTier2(built.payload, sent, sent.missingIconRefs ? built.iconRefs : undefined);
  const items = Object.values(payload.sleepingAgents as Record<string, unknown[]>).flat().length;
  let frame = JSON.stringify({ type: TIER2_FRAME, payload });
  let bytes = Buffer.byteLength(frame);
  const fullBytes = bytes, omitted: string[] = [];
  for (const field of TIER2_OPTIONAL_FIELDS) {
    if (bytes <= MOBILE_WS_FRAME_MAX_BYTES) break;
    if (payload[field] === undefined) continue;
    // Absent, never empty: the phone keeps what it has.
    delete payload[field];
    omitted.push(field);
    frame = JSON.stringify({ type: TIER2_FRAME, payload: { ...payload, snapshotTruncated: { version: 1, reason: 'frame_limit', omitted, bytes: fullBytes } } });
    bytes = Buffer.byteLength(frame);
  }
  if (omitted.length > 0) reportFrameOverLimit(TIER2_FRAME, 'fallback', fullBytes, bytes);
  noteFrameSize(frame, TIER2_FRAME);
  // No seq: it is as of Tier 1's, and events after that have already gone out.
  const receipt = tier2Receipts.get(ws);
  if (receipt) receipt.sentAtSeq = eventReplay.getLastSeq();
  sendWithCursor(ws, frame, undefined, undefined, (err) => { if (!err && receipt) receipt.written = true; });
  noteAgentsSent(ws, payload.sleepingAgents);
  tier2Waiters.delete(ws);
  reportSnapshot('ok', trigger, bytes, items, { iconCount: 0, iconBytes: 0, iconsLeftOut: 0 });
  // Tier 1 counts as having every change so far, so a policy it had wrong is corrected here or never.
  const policies = agentPolicies(built.payload.agents, sent.activeIds);
  for (const [projectId, rows] of Object.entries(built.payload.agents)) {
    const agentIds = (rows as Array<{ id: string }>).map((row) => row.id).filter((id) => policies.has(id) && policies.get(id) !== sent.policies.get(id));
    if (agentIds.length > 0) queueAgentPatches({ projectId, agentIds });
  }
}

/** Every Tier 2 this build can complete, with the agents as they are now rather than as they were read. */
function serveTier2Waiters(sources: SnapshotSources, dirtyRevision: number): { sendFailed: boolean } {
  const result = { sendFailed: false };
  if (tier2Waiters.size === 0) return result;
  const projects = projectStore.peekListedProjects() ?? sources.projects;
  const durablesByProject = Object.fromEntries(projects.map((project) => [project.id, loadedDurables(project.path) ?? sources.durablesByProject[project.id] ?? []]));
  const built = assembleSnapshot({ ...sources, projects, durablesByProject, localQuickProjects: undefined });
  dropRemovedAgents(built);
  for (const [ws, sent] of [...tier2Waiters]) {
    if (dirtyRevision < sent.revision) { refreshAgain = true; continue; }
    try {
      deliverTier2(ws, sent, built, 'connect');
    } catch (err) { // telemetry-exempt: logged, and counted as a failed snapshot
      result.sendFailed = true;
      recordSnapshotFailure('send_failed');
      appLog('core:annex', 'error', 'Failed to complete a first snapshot', { meta: { error: err instanceof Error ? err.message : String(err) } });
    }
  }
  return result;
}

/**
 * A socket's first snapshot, then what was held for it. Until one is sent the
 * phone has no baseline for events, so they stay back, within the limits in
 * holdFrame, while WebSocket replies still go out. HTTP isn't involved at all.
 * The socket waits on the host's one build, joining it if one is running.
 * If none can be sent it hears `snapshot_failed` once, and the socket stays open: a
 * phone has its own grace period, and closing would only bring it back sooner.
 */
export function sendFirstSnapshot(ws: WebSocket): void {
  if (wsProgressive.has(ws)) sendTier1FromMemory(ws);
  // The tiers fit on their own, so a standard snapshot too large for others doesn't hold them up.
  if (wsProgressive.has(ws) && snapshotTooLargeForNow()) startSnapshotBuild();
  else if (snapshotBlock && Date.now() < snapshotBlock.until) firstSnapshotFailed(ws);
  // The window is over but nothing has worked since, so connected phones are owed one too.
  else if (!refreshInFlight && (snapshotBlock || snapshotDirtyRevision !== snapshotPublishedRevision)) refreshSnapshotNow();
  // A change already counting down goes with this build, rather than causing a second one just after it.
  else if (refreshDebounce.isPending()) refreshSnapshotNow();
  else startSnapshotBuild();
}

export function pushAgentObservation(agentId: string, audience?: LiveAudience, turn?: ChatSessionState): void {
  if (!hasObservationAudience(audience) || !observationDurablePath(agentId)) return;
  noteObservationPushed();
  observationRevisions.set(agentId, (observationRevisions.get(agentId) ?? 0) + 1);
  void captureAgentObservation(agentId, audience, turn).then((captured): void => {
    if (captured?.current() && hasObservationAudience(captured.audience)) broadcastAndBuffer('agent:observation', { agentId, state: captured.state }, undefined, captured.audience);
    else if (hasObservationAudience()) broadcastSnapshotRefresh(); // Failed completeness must restore the receiver's poll fallback.
  }).catch((): void => { appLog('core:annex', 'warn', 'Remote observation publication failed'); if (hasObservationAudience()) broadcastSnapshotRefresh(); });
}

export async function prepareSnapshotObservations(built: BuiltSnapshot): Promise<void> {
  if (!hasObservationAudience()) return; // Phones/bearer sockets do not read observation-only runtime stores.
  const captures = await Promise.all(Object.values(built.payload.agents).flat().map(async (value): Promise<readonly [string, CapturedObservation | null] | null> => {
    const agentId = (value as { id?: string }).id;
    if (agentId) observePtyAgent(agentId);
    return agentId ? [agentId, await captureAgentObservation(agentId)] as const : null;
  }));
  built.observations = new Map();
  const server = wss, generation = serverGeneration, epoch = mobileCommands.epoch;
  for (const ws of server?.clients ?? []) {
    const states: Record<string, RemoteAgentState> = {}, checks: Array<() => boolean> = [];
    const socket = server && canObserveAgentState(ws) ? captureSocket(server, ws) : undefined;
    if (!socket) continue;
    checks.push(() => wss === server && serverGeneration === generation && mobileCommands.epoch === epoch
      && !!tlsServer && socket.same() && canObserveAgentState(ws));
    let complete = true;
    for (const entry of captures) {
      if (!entry || !entry[1]?.audience.has(ws)) { complete = false; break; }
      states[entry[0]] = entry[1].state;
      checks.push(entry[1].audience.get(ws)!);
    }
    if (complete) built.observations.set(ws, { states, current: () => checks.every(check => check()) });
  }
}

export function observePtyAgent(agentId: string): void {
  if (!hasObservationAudience() || ptyObservationListeners.has(agentId) || !observationDurablePath(agentId)) return;
  const runtime = getAgentRuntime(agentId);
  if (runtime?.kind !== 'pty') return;
  ptyObservationListeners.set(agentId, runtime.onStateChange(() => pushAgentObservation(agentId)));
}

/**
 * Broadcast a fresh snapshot to all connected WS clients.
 * Call after durable agent config changes (create, delete, rename) so
 * controllers see the update without needing to reconnect.
 */
let refreshInFlight = false;
let refreshAgain = false;
let refreshWanted = false;
const refreshFollowUp = pendingCall(refreshSnapshotNow);
/** Counting down to one build for every change asked for since it was set. */
export const refreshDebounce = pendingCall(refreshSnapshotNow);
/** Bumped by stop(), so a build still running then can't start another afterwards. */
let refreshGeneration = 0;
/** Snapshot-only changes have no wire seq. Until a fresh broadcast, a later
 * event cursor can still belong to a client that never got the changed state. */
export let snapshotDirtyRevision = 0;
export let snapshotPublishedRevision = 0;
export let snapshotDirtyThroughSeq = -1;
/** The same, counting only changes no patch carries: what a phone that takes patches needs a snapshot for. */
export let snapshotUnpatchedRevision = 0;
export let snapshotUnpatchedThroughSeq = -1;

/** After a refresh that raced a change, the next waits this long, so a storm of changes can't mean building nonstop. */
const RACED_REFRESH_DELAY_MS = 250;

/**
 * How long a change waits for others to join its snapshot. Counted from the first
 * of a burst, not the last, so steady changes can't put a snapshot off for good.
 */
export const SNAPSHOT_REFRESH_DEBOUNCE_MS = 200;

/** Frames that never change a snapshot's fields. They can come many times a build, so they can't count as a race. */
const OUTPUT_EVENT_TYPES = new Set(['pty:data', 'chat:event', 'frame:omitted']);

/** Everything in appUpdate except download progress, shared by events and snapshot race checks. */
export function appUpdateStateKey(value: ReturnType<typeof getAppUpdateStatus>): string {
  return JSON.stringify({ ...value, downloadProgress: 0 });
}

/** Did anything a snapshot shows change since this seq? If the buffer can't say, assume so. */
function snapshotStateChangedSince(seq: number, updateStateBefore: string): boolean {
  const events = eventReplay.getEventsSince(seq);
  return events === null || events.some((event) => {
    // assembleSnapshot samples appUpdate live after the reads. Progress is already
    // current and must not create a 250ms refresh loop on a slow disk (#3504).
    if (event.type === APP_UPDATE_CHANGED_EVENT) {
      return appUpdateStateKey(event.payload as ReturnType<typeof getAppUpdateStatus>) !== updateStateBefore;
    }
    // The network isn't in a snapshot.
    return event.type !== NETWORK_UPDATED_EVENT && !OUTPUT_EVENT_TYPES.has(event.type);
  });
}

/**
 * A new snapshot for every socket. One build at a time: changes during it get one
 * more, so a burst costs two builds and an older build can't arrive after a newer
 * one.
 *
 * A phone trusts a snapshot's state up to its `lastSeq`, and replay won't repair
 * what it has already seen. So if something it shows changed during the reads, the
 * snapshot says the seq from before them. A phone that has seen that change drops
 * it as a duplicate, and a follow-up carries everything. With only output in
 * between, nothing is stale, and an older cursor would have every refresh dropped
 * while an agent streams. A refresh changes no state, so it can't cause another
 * on its own: a follow-up needs a real change during the build.
 */
export function broadcastSnapshotRefresh(change?: AgentChange): void {
  if (!wss) return;
  if (change) fenceRemovedAgents(change);
  const patched = !!change && progressiveSeen;
  markSnapshotDirty(patched);
  if (patched) queueAgentPatches(change);
  if (!patched || snapshotOnlyClientConnected()) scheduleSnapshotRefresh();
}

/** The same for a callback whose caller may pass arguments of its own. */
function broadcastUnscopedRefresh(): void { broadcastSnapshotRefresh(); }

/**
 * The only agents a change touched, when an `agent:updated` for each says all of it.
 * Not for a new image, a new order or a change to groups: those are only in a snapshot.
 */
export interface AgentChange {
  agentIds: readonly string[];
  projectId?: string;
  projectPath?: string;
  /** They were removed. Without it, that's known only when the project's agents are loaded. */
  removed?: true;
}

/**
 * Keeps removed agents out of the build that's running, and out of the icons the last one
 * left. Done as the change is told: its patch waits on reads, and the build may end first.
 */
export function fenceRemovedAgents({ agentIds, projectId, projectPath, removed }: AgentChange): void {
  const refs = lastSnapshotReads?.iconSet.iconRefs?.agents;
  if (!refreshInFlight && !agentIds.some((id) => refs?.[id])) return;
  const project = projectStore.peekListedProjects()?.find((p) => (projectId !== undefined ? p.id === projectId : path.resolve(p.path) === path.resolve(projectPath ?? '')));
  const id = project?.id ?? projectId;
  if (id === undefined) return;
  const durables = removed || !project ? undefined : loadedDurables(project.path);
  if (!removed && !durables) return;
  for (const agentId of agentIds) if (!durables?.some((durable) => durable.id === agentId)) noteAgentRemoved(id, agentId);
}

function noteAgentRemoved(projectId: string, agentId: string): void {
  forgetAgentIcon(agentId);
  if (refreshInFlight) removedDuringBuild.add(agentKey(projectId, agentId));
}

/** A change to one agent in a project. The Dispatcher is in none, and has frames of its own. */
export function broadcastAgentChange(projectId: string, agentId: string): void {
  broadcastSnapshotRefresh(projectId === DISPATCHER_PROJECT_ID ? undefined : { projectId, agentIds: [agentId] });
}

function markSnapshotDirty(patched: boolean): void {
  snapshotDirtyRevision++;
  if (!patched) snapshotUnpatchedRevision = snapshotDirtyRevision;
}

/** Patches are read and sent one at a time, so an older state can't arrive after a newer one. */
let patchQueue: Promise<void> = Promise.resolve();

function queuePatches(run: (current: () => boolean) => Promise<void>): void {
  const generation = serverGeneration;
  const current = () => !!wss && generation === serverGeneration;
  patchQueue = patchQueue.then(async () => { if (current()) await run(current); }).catch((err: unknown) => {
    logFailure('core:annex', 'Could not send a change as a patch; sending a snapshot', err);
    if (current()) broadcastSnapshotRefresh();
  });
}

function queueAgentPatches({ agentIds, projectId, projectPath }: AgentChange): void {
  queuePatches(async (current) => {
    const project = (await projectStore.list()).find((p) => (projectId !== undefined ? p.id === projectId : path.resolve(p.path) === path.resolve(projectPath ?? '')));
    // A path that matches none may still be one of them, spelled another way. An id that is gone was told as removed.
    if (!project && projectId === undefined) throw new Error('project_not_listed');
    if (project) await sendAgentPatches(project, agentIds, current);
  });
}

async function sendAgentPatches(project: Project, agentIds: readonly string[] | 'all', current: () => boolean): Promise<void> {
  const read = visibleDurables(await agentConfig.listDurable(project.path));
  const policies = await catalogOrchestration(project.path, read);
  if (!current()) return;
  // As they are now: a change during the reads may already have gone out in a snapshot.
  const durables = loadedDurables(project.path) ?? read;
  for (const agentId of agentIds === 'all' ? durables.map((d) => d.id) : agentIds) {
    const durable = durables.find((d) => d.id === agentId);
    const key = agentKey(project.id, agentId);
    if (durable) removedDuringBuild.delete(key);
    else noteAgentRemoved(project.id, agentId);
    if (!durable && !phoneVisibleAgents.delete(key)) {
      // No phone was ever sent it: a hidden helper, or one gone before that. Its id isn't for phones,
      // so nothing says it's gone, and a patch that still lists it must not go out either.
      const patched = patchedAgents.get(key);
      if (patched !== undefined) withdrawnAgents.set(key, patched);
      continue;
    }
    broadcastAndBuffer(AGENT_UPDATED_EVENT, agentPatch(project.id, agentId, durable ? mapDurableAgent(durable, project.id, policies, project.path) : null));
    if (durable) patchedAgents.set(key, eventReplay.getLastSeq());
  }
  prunePatchedAgents();
}

/** The projects as phones were last told, once a phone that takes patches has had a snapshot. */
let projectsTold: ProjectBaseline | null = null;
/** A look at the projects that is queued: whether the list itself was written, not only pins or activity. */
let projectChange: { listWritten: boolean } | null = null;

const projectPatchState = (projectId: string): object | undefined => {
  if (!isProjectStateReady()) return undefined;
  // `idle` follows from the rest and the time, and running agents: a phone works it out.
  const { idle: _idle, ...state } = projectStateEntry(projectId, new Set());
  return state;
};

function currentProjectBaseline(projects: Project[]): ProjectBaseline {
  return projectBaseline(projects, projectPatchState, isProjectStateReady() ? getProjectState().idleDays : undefined);
}

/** A project was added, removed or edited, or its pin, mark or activity changed. The caller refreshes whoever patches don't reach. */
export function noteProjectChange(listWritten: boolean): void {
  const patched = progressiveSeen && !!projectsTold;
  markSnapshotDirty(patched);
  if (!patched) return;
  if (projectChange) { projectChange.listWritten ||= listWritten; return; }
  projectChange = { listWritten };
  queuePatches(sendProjectPatches);
}

async function sendProjectPatches(current: () => boolean): Promise<void> {
  const change = projectChange;
  projectChange = null;
  const listed = await projectStore.list();
  if (!current() || !projectsTold) return;
  const repoKeys = cachedRepoKeys(listed, Date.now(), broadcastUnscopedRefresh);
  const after = currentProjectBaseline(listed);
  const diff = diffProjects(projectsTold, after);
  projectsTold = after;
  // A write that shows no difference still changed something, such as an image kept under its name.
  const unseen = change?.listWritten && diff.updated.length + diff.added.length + diff.removed.length === 0;
  if (diff.needsSnapshot || unseen) { broadcastSnapshotRefresh(); return; }
  for (const projectId of diff.removed) broadcastAndBuffer(PROJECT_UPDATED_EVENT, projectPatch(projectId, null));
  const changed = new Set([...diff.updated, ...diff.added]);
  for (const project of listed) {
    if (!changed.has(project.id)) continue;
    const row = repoKeys?.[project.id] ? { ...project, repoKey: repoKeys[project.id] } : project;
    broadcastAndBuffer(PROJECT_UPDATED_EVENT, projectPatch(project.id, projectWire(row, projectPatchState(project.id))));
  }
  // A folder added as a project can already have agents.
  for (const project of listed) if (diff.added.includes(project.id)) await sendAgentPatches(project, 'all', current);
}

/** Remember catalog changes even when no socket is around to receive a refresh. */
export function noteSnapshotChange(): void {
  if (!wss) return;
  markSnapshotDirty(false);
  if (wss.clients.size) scheduleSnapshotRefresh();
}

export function scheduleSnapshotRefresh(): void {
  // A socket still without its first snapshot is waiting on this build, so it isn't put off.
  // One already running takes the change as its follow-up.
  if (firstSnapshotWaiters.size > 0 || tier2Waiters.size > 0 || refreshInFlight) { refreshSnapshotNow(); return; }
  refreshDebounce.start(SNAPSHOT_REFRESH_DEBOUNCE_MS);
}

/** The refresh itself, with nothing to wait for: a retry or a follow-up that has already had its delay. */
export function refreshSnapshotNow(): void {
  refreshDebounce.clear();
  // An explicit refresh covers the state a raced build scheduled for later.
  // Leaving that timer armed can request a redundant build during these reads.
  refreshFollowUp.clear();
  if (snapshotBlock && Date.now() < snapshotBlock.until) {
    // A failure's retry covers any change. A snapshot too large might fit now, so look, but not often.
    if (snapshotBlock.kind === 'failed') return;
    const wait = snapshotBlock.startedAt + SNAPSHOT_OVERSIZE_RECHECK_MS - Date.now();
    if (wait > 0) {
      if (refreshInFlight) refreshAgain ||= tier2Waiters.size > 0;
      else if (tier2Waiters.size > 0) startSnapshotBuild();
      snapshotOversizeRecheck.start(wait);
      return;
    }
  }
  refreshWanted = true;
  if (refreshInFlight) {
    refreshAgain = true;
    return;
  }
  startSnapshotBuild();
}

/**
 * The host's one snapshot build: reads never run side by side, however many sockets
 * connect, so what a host does is bounded by itself and not by its phones. It serves
 * every socket waiting on a first snapshot, joined at any point, each with its own
 * cursor, and connected phones too if a refresh asked. A socket that joined partway
 * may have missed a change made before it connected and after these reads, as an
 * event it won't be sent. That counts as a race, and the follow-up covers it.
 */
function startSnapshotBuild(): void {
  if (refreshInFlight) return;
  refreshInFlight = true;
  removedDuringBuild.clear(); // Every read is still to come.
  const broadcast = refreshWanted;
  refreshWanted = false;
  // Only for phones getting tiers: what it finds doesn't lift, or lengthen, the wait of the rest.
  const tiersOnly = !broadcast && snapshotTooLargeForNow();
  const cursor = eventReplay.getLastSeq();
  const updateStateBefore = appUpdateStateKey(getAppUpdateStatus());
  const generation = refreshGeneration;
  const dirtyRevision = snapshotDirtyRevision;
  const unpatchedRevision = snapshotUnpatchedRevision;
  let raced = false;
  readSnapshotSources().then(async (sources) => {
    if (generation !== refreshGeneration) return;
    lastSnapshotReads = sources;
    if (progressiveSeen) projectsTold ??= currentProjectBaseline(sources.projects);
    const built = assembleSnapshot(sources);
    dropRemovedAgents(built); // Before anything can take a Tier 1 from these reads.
    const observationBefore = observationEpoch; // Live state above already includes changes during disk reads.
    if (hasObservationAudience()) await prepareSnapshotObservations(built);
    if (generation !== refreshGeneration) return;
    dropRemovedAgents(built);
    raced = observationEpoch !== observationBefore || snapshotStateChangedSince(cursor, updateStateBefore);
    if (raced) built.payload.lastSeq = cursor;
    // Built once and encoded per form, so a phone that fetches images never gets one here.
    let oversize = false;
    let sendFailed = false;
    const publishedThrough = eventReplay.getLastSeq();
    // Before any refresh, which carries what changed since their Tier 1.
    const completed = serveTier2Waiters(sources, dirtyRevision);
    if (completed.sendFailed) sendFailed = true;
    if (broadcast) {
      // Observation leases belong to one exact socket, including reverse virtual sockets.
      for (const client of wss?.clients ?? []) {
        if (!wantsRefresh(client, unpatchedRevision)) continue;
        const form = snapshotFormOf(client), viewer = grantViewerOf(built, client);
        const version = wsSnapshotVersions.get(client) ?? ANNEX_PROTOCOL_VERSION;
        const features = wsApprovalFeatures.get(client) ?? [];
        const frame = snapshotFrame(built, 'refresh', form, viewer, version, features, client);
        if (Buffer.byteLength(frame) > MOBILE_WS_FRAME_MAX_BYTES) oversize = true;
        else if (broadcastFrame('snapshot', frame, form, socket => socket === client, undefined, built.payload.lastSeq as number, dirtyRevision,
          (socket) => noteAgentsSent(socket, built.payload.agents)) > 0) {
          sendFailed = true;
          refreshOwed.add(client);
          recordSnapshotFailure('send_failed');
        } else if (raced) refreshOwed.add(client);
        else refreshOwed.delete(client);
      }
    }
    for (const ws of [...firstSnapshotWaiters]) {
      const held = heldFrames.get(ws);
      if (!held || ws.readyState !== WebSocket.OPEN) continue;
      if (held.requireFreshSnapshot && dirtyRevision !== snapshotDirtyRevision) {
        refreshAgain = true;
        continue;
      }
      if (held.requireFreshSnapshot && !socketStillPaired(ws)) { ws.terminate(); continue; }
      try {
        if (!deliverFirstSnapshot(ws, held, built, 'connect', dirtyRevision)) oversize = true;
        else if (raced) refreshOwed.add(ws);
      } catch (err) {
        // telemetry-exempt: logged as an error and recorded as a send_failed snapshot failure.
        sendFailed = true;
        recordSnapshotFailure('send_failed');
        logFailure('core:annex', 'Failed to send snapshot on connect', err, {}, 'error');
      }
    }
    if (oversize) {
      if (!tiersOnly) setSnapshotBlock('oversize');
      for (const ws of firstSnapshotWaiters) firstSnapshotFailed(ws);
    } else if (!tiersOnly) {
      clearSnapshotBlock();
      // Cursors from before this handoff may have advanced on live events
      // without receiving the new catalog. Require a fresh baseline for them.
      if (broadcast && !sendFailed && dirtyRevision === snapshotDirtyRevision && dirtyRevision !== snapshotPublishedRevision) {
        if (unpatchedRevision > snapshotPublishedRevision) snapshotUnpatchedThroughSeq = publishedThrough;
        snapshotPublishedRevision = dirtyRevision;
        snapshotDirtyThroughSeq = publishedThrough;
      }
    }
  }).catch((err) => {
    if (generation !== refreshGeneration) return;
    const meta = { error: err instanceof Error ? err.message : String(err) };
    if (broadcast) appLog('core:annex', 'error', 'broadcastSnapshotRefresh failed', { meta });
    if (firstSnapshotWaiters.size > 0) appLog('core:annex', 'error', 'Failed to send snapshot on connect', { meta });
    setSnapshotBlock('failed');
    for (const ws of firstSnapshotWaiters) firstSnapshotFailed(ws);
  }).finally(() => {
    // The server stopped during the build: nothing left to tell, even if it has started again.
    if (generation !== refreshGeneration) return;
    refreshInFlight = false;
    if (refreshAgain) {
      refreshAgain = false;
      // Waits like any other change, unless a socket is still owed its first: changes during builds can't mean building nonstop.
      scheduleSnapshotRefresh();
    } else if (raced && (!wss?.clients.size || refreshHasReader())) {
      refreshFollowUp.start(RACED_REFRESH_DELAY_MS);
    }
  });
}

/** Whether a refresh would tell anyone something. Phones kept current by patches need none, however busy the host is. */
export function refreshHasReader(): boolean {
  return [...(wss?.clients ?? [])].some((ws) => wantsRefresh(ws, snapshotUnpatchedRevision));
}

/** Annex stopped: nothing is being built, waited for or owed, and the next start begins from nothing sent. */
export function stopSnapshots(): void {
  refreshFollowUp.clear();
  refreshDebounce.clear();
  refreshAgain = false;
  refreshWanted = false;
  refreshInFlight = false;
  firstSnapshotWaiters.clear();
  refreshGeneration++;
  snapshotDirtyRevision = snapshotPublishedRevision = 0;
  snapshotDirtyThroughSeq = -1;
  snapshotUnpatchedRevision = 0;
  snapshotUnpatchedThroughSeq = -1;
  setProgressiveSeen(false);
  forgetAllTier2();
  phoneVisibleAgents.clear();
  patchedAgents.clear();
  withdrawnAgents.clear();
  removedDuringBuild.clear();
  lastSnapshotReads = null;
  projectsTold = null;
  projectChange = null;
  abandonedSnapshotReads.clear();
  clearSnapshotBlock();
  snapshotOversizeRecheck.clear();
  iconRetryRefresh.clear();
  iconRetryRefreshes = 0;
  resetIconBudgetWarning();
}
