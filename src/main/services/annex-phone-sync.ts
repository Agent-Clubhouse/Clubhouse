/** What a phone can do here, and catching it up after its connection dropped. */
import { WebSocket } from 'ws';
import { AGENT_ARTIFACT_CAPS, AGENT_ARTIFACT_PRESENTED_EVENT } from '../../shared/agent-artifact-types';
import { MOBILE_PROJECT_FILES_CAPABILITY } from '../../shared/annex-files';
import { APP_UPDATE_CHANGED_EVENT, APP_UPDATE_IDLE_WAIT_MS } from '../../shared/app-update';
import { APPROVAL_FEATURES } from '../../shared/approval-features';
import { FILE_ATTACHMENTS_CAPABILITY, RICH_CHAT_CONTENT_FLAG } from '../../shared/chat';
import { HUMAN_GROUP_ROLES_CAPABILITY } from '../../shared/human-group-roles';
import { MOBILE_WS_FRAME_MAX_BYTES } from '../../shared/icon-limits';
import { MOBILE_COMMAND_TYPES, MOBILE_GRANT_ANSWERS } from '../../shared/mobile-control';
import { MOBILE_GROUP_CREATE_CAPABILITY } from '../../shared/mobile-group-create';
import { MOBILE_HANDOFF_CAPABILITY } from '../../shared/mobile-handoffs';
import { MOBILE_PAIRED_CONTROLS } from '../../shared/mobile-paired-controls';
import { RECEIVED_ARTIFACT_PREVIEW_LIMITS, RECEIVED_ARTIFACT_PREVIEW_ROUTES, ZIP_LISTING_CAPS } from '../../shared/received-artifact-previews';
import { REMOTE_APP_SETTING_DEFINITIONS } from '../../shared/remote-app-settings';
import { PROJECT_MANAGEMENT_CAPABILITY } from '../../shared/remote-project-management';
import { recordReplay } from '../telemetry/annex-telemetry';
import { MAX_STAT_PATHS } from './agent-runtime/chat-files';
import { advertisedHosts, serverPort } from './annex-advertise';
import { MOBILE_PERSISTENT_APPROVALS } from './annex-chat-bounds';
import { receivedArtifactPreviewsEnabled } from './annex-chat-content-routes';
import { MOBILE_SLASH_COMMANDS_MAX } from './annex-chat-echo';
import { MOBILE_LINK_MAX_ENTRIES } from './annex-chat-links';
import { localAnnexClientInfo } from './annex-client-info';
import { MAX_SHELLS_PER_CONNECTION, SHELL_REATTACH_GRACE_MS } from './annex-controller-shells';
import * as eventReplay from './annex-event-replay';
import { FULL_EVENT_MAX_BYTES } from './annex-full-events';
import { sendConditionalJson } from './annex-http';
import {
  canObserveAgentState, firstSnapshotWaiters, FRAME_ENVELOPE_BYTES, handOffEntityPatch, heldFrames, holdFirstFrames, issuePrivateStreamScope,
  parkedSockets, releaseFrames, safeSend, SEQ_SKIPPED_EVENT, setProgressiveSeen, type SnapshotCursor, wsProgressive,
} from './annex-live-frames';
import {
  DEFAULT_LEASE_MS, endBackgroundLease, forgetBackgroundLease, MAX_LEASE_MS, owesTier2, sessionKey, tier2Owed, validSessionId, wsLiveness,
  wsSessionIds,
} from './annex-parked-sockets';
import { readCallerOf } from './annex-peer-auth';
import { handoffControlAvailable } from './annex-phone-handoff-routes';
import { NETWORK_CAPABILITY } from './annex-phone-network';
import { isEntityPatch, PROGRESSIVE_SNAPSHOT_CAPABILITY } from './annex-progressive-snapshot';
import type { AnnexRouteContext } from './annex-route';
import * as annexSettings from './annex-settings';
import {
  sendFirstSnapshot, snapshotDirtyRevision, snapshotDirtyThroughSeq, snapshotPublishedRevision, snapshotUnpatchedRevision,
  snapshotUnpatchedThroughSeq,
} from './annex-snapshot';
import { dispatcherAgentView } from './annex-snapshot-fields';
import { controlStillAllowed, isPhoneSocket, mobileCommands, socketStillPaired, tlsServer, wsPeerFingerprints } from './annex-sockets';
import { MAX_PTY_INPUT_SIZE, shells } from './annex-terminals';
import { COMPRESSION_CAPABILITY, CONDITIONAL_GET_CAPABILITY, weakEtag } from './annex-wire';
import { isGraduatedFeatureOn } from './experimental-settings';
import { managedProviderPlatformCapability } from './managed-provider-platform';
import { MOBILE_ATTACHMENTS_CAPABILITY } from './mobile-attachments';
import { MOBILE_COMMAND_MAX_ENTRIES, MOBILE_COMMAND_TTL_MS } from './mobile-control';
import { dispatcherCapability } from './mobile-dispatcher';
import { GRANT_REQUEST_OPENED_EVENT, GRANT_REQUEST_RESOLVED_EVENT } from './mobile-grant-requests';
import { helperRoutingCapability } from './mobile-helper-routing';
import { MOBILE_PROJECT_LINKS_EVENT } from './mobile-project-links';

export const wsResumeOffers = new WeakMap<WebSocket, ResumeOffer>();

export function foregroundMobileSocket(ws: WebSocket, payload?: Record<string, unknown>): void {
  const lease = parkedSockets.get(ws);
  if (!lease || payload?.sessionId !== wsSessionIds.get(ws)) return;
  if (lease.expiresAt <= Date.now()) { endBackgroundLease(lease); return; }
  forgetBackgroundLease(lease);
  wsLiveness.get(ws)?.start();
  resumeMobileSocket(ws, mobileCommands.epoch, payload?.sinceSeq ?? lease.parkedAtSeq, { needsSnapshot: lease.needsSnapshot, snapshot: lease.snapshot });
  shells.resume(ws);
}

/**
 * An event no phone can receive: the transport closes the socket on it. Sent once live,
 * that costs a reconnect, and the new connection's first snapshot is past it. Sent on replay
 * it would be every time, for as long as the buffer keeps it, so replay across it answers
 * `replay:gap`. Clubhouse Go measured that phones ignore that frame's `lastSeq`, so what ends
 * this is the fresh cursor each connection takes below, not the gap's.
 */
export function cannotBeReplayed(event: { type: string; payload: unknown }): boolean {
  if (event.payload === null && event.type === 'chat:event') return true;
  const json = JSON.stringify(event.payload) ?? '';
  return json.length * 3 + FRAME_ENVELOPE_BYTES > MOBILE_WS_FRAME_MAX_BYTES && Buffer.byteLength(json) + FRAME_ENVELOPE_BYTES > MOBILE_WS_FRAME_MAX_BYTES;
}

/** Seqs one replay passes over with a frame each. Past this a fresh snapshot is cheaper. */
const REPLAY_SKIPS_MAX = 2_000;

/** Whether this socket was never meant to have the event, so leaving it out of its replay loses nothing. */
function withheldFrom(ws: WebSocket, event: eventReplay.BufferedEvent): boolean {
  if (event.payload !== null) return false;
  if (event.audience === 'observers') return !canObserveAgentState(ws);
  return event.audience === 'controllers' && !controlStillAllowed(ws);
}

/**
 * Answers `mobile:replay`. Every seq after the cursor gets a frame: the event, or
 * `seq:skipped` where there's nothing for this phone (an event for others, or one purged
 * when its agent exited), because a phone reads a missing seq as a loss and reconnects.
 * What the phone should have had and can't get is still a `replay:gap`.
 */
type ReplayGapReason = 'epoch_mismatch' | 'evicted' | 'unreplayable' | 'invalid_cursor';
interface ResumeOffer {
  since?: number;
  epoch: string | null;
  sessionId?: string;
  capsHash: string | null;
}

export function parseCursor(value: string | null): number | undefined {
  return value !== null && /^\d+$/.test(value) ? Number(value) : undefined;
}

export function configureMobileResume(ws: WebSocket, params: URLSearchParams): void {
  // Its frames leave out what a desktop draws, so only a phone gets them.
  if (params.get('progressive') === '1' && isPhoneSocket(ws)) {
    wsProgressive.add(ws);
    setProgressiveSeen(true);
  }
  const sessionId = params.get('sessionId');
  if (validSessionId(sessionId)) wsSessionIds.set(ws, sessionId);
  if (params.has('sinceSeq')) wsResumeOffers.set(ws, {
    since: parseCursor(params.get('sinceSeq')), epoch: params.get('epoch'),
    sessionId: wsSessionIds.get(ws), capsHash: params.get('capsHash'),
  });
}

interface ResumeContext {
  offer?: ResumeOffer;
  reattachedLease?: boolean;
  needsSnapshot?: boolean;
  snapshot?: SnapshotCursor;
}

export function replayToMobile(ws: WebSocket, requestedEpoch: unknown, since: unknown, sync?: ResumeContext): 'ok' | 'gap' | 'send_failed' {
  const epoch = mobileCommands.epoch, lastSeq = eventReplay.getLastSeq();
  const from = typeof since === 'number' && Number.isSafeInteger(since) && since >= 0 && since <= lastSeq ? since : null;
  const events = requestedEpoch === epoch && from !== null
    ? eventReplay.getEventsKeptSince(from)?.filter((event) => !withheldFrom(ws, event)) ?? null : null;
  const send = (frame: object, seq?: number, snapshotRevision?: number) => (!sync || socketStillPaired(ws))
    && safeSend(ws, JSON.stringify(frame), { duringResume: !!sync, seq, snapshotRevision });
  const gap = (reason: ReplayGapReason) => {
    send({ type: 'replay:gap', epoch, ...(sync && { reason }), oldestAvailable: eventReplay.getOldestSeq(), lastSeq });
    return 'gap' as const;
  };
  if (from === null) return gap('invalid_cursor');
  if (requestedEpoch !== epoch) return gap('epoch_mismatch');
  if (events === null) return gap('evicted');
  const revision = snapshotDirtyRevision;
  if (sync) {
    // Changes sent as patches are in the replay, for a phone that takes them.
    const progressive = wsProgressive.has(ws);
    const required = progressive ? snapshotUnpatchedRevision : revision;
    const hasSnapshot = !!sync.snapshot && sync.snapshot.revision >= required && from >= sync.snapshot.seq;
    const ambiguous = required > snapshotPublishedRevision || from <= (progressive ? snapshotUnpatchedThroughSeq : snapshotDirtyThroughSeq);
    if (sync.needsSnapshot || (ambiguous && !hasSnapshot)) return gap('unreplayable');
  }
  if (events.some(cannotBeReplayed) || lastSeq - from - events.length > REPLAY_SKIPS_MAX) return gap('unreplayable');
  const count = lastSeq - from;
  const fromSeq = count > 0 ? from + 1 : from;
  if (sync?.offer) {
    const capsEtag = weakEtag(JSON.stringify(mobileCapabilities(wsPeerFingerprints.get(ws))));
    const capsHash = sync.offer.capsHash;
    const capsMatched = capsHash === capsEtag || capsHash === capsEtag.slice(3, -1);
    if (!send({ type: 'resume:ok', payload: {
      version: 1, epoch, sessionId: sync.offer.sessionId ?? null, reattachedLease: sync.reattachedLease ?? false,
      fromSeq, toSeq: lastSeq, count, capsMatched, capsEtag, ...(!capsMatched && { capabilitiesChanged: true }),
    } })) return 'send_failed';
  }
  if (!send({ type: 'replay:start', epoch, fromSeq, toSeq: lastSeq, count })) return 'send_failed';
  let next = 0;
  for (let seq = from + 1; seq <= lastSeq; seq++) {
    const event = events[next]?.seq === seq ? events[next++] : undefined;
    const type = event?.type;
    if (type && isEntityPatch(type)) {
      if (!handOffEntityPatch(ws, type, event.payload, seq, { ...(event.tc && { tc: event.tc }), replayed: true }, !sync && !heldFrames.get(ws)?.retrying)) return 'send_failed';
      continue;
    }
    const frame = event ? { type, payload: event.payload, seq, ...(event.tc && { tc: event.tc }), replayed: true }
      : { type: SEQ_SKIPPED_EVENT, seq, replayed: true };
    if (!send(frame, seq)) return 'send_failed';
  }
  return send({ type: 'replay:end', epoch, ...(sync && { lastSeq }) }, sync ? lastSeq : undefined, sync ? revision : undefined) ? 'ok' : 'send_failed';
}

/** Hold live traffic until replay has supplied a cursor or the first snapshot replaces it. */
export function resumeMobileSocket(ws: WebSocket, epoch: unknown, since: unknown, context: ResumeContext): void {
  holdFirstFrames(ws);
  const held = heldFrames.get(ws)!;
  held.requireFreshSnapshot = true;
  let result: ReturnType<typeof replayToMobile>;
  try {
    result = replayToMobile(ws, epoch, since, context);
  } catch { // telemetry-exempt: recorded as a send failure below without frame contents
    result = 'send_failed';
  }
  recordReplay(result);
  if (result === 'gap' && socketStillPaired(ws)) {
    firstSnapshotWaiters.add(ws);
    sendFirstSnapshot(ws);
  } else if (result === 'ok') {
    // Only now is its cursor known to be a real one. The same socket coming back to the
    // foreground still gets a Tier 2 on its way, but its next connection may not have it.
    const key = sessionKey(ws);
    if (key && typeof since === 'number' && !owesTier2(ws, since)) tier2Owed.delete(key);
    releaseFrames(ws);
    issuePrivateStreamScope(ws);
  } else {
    ws.terminate();
  }
}

function mobileCapabilities(mobilePrincipal: string | undefined) {
  const { snapshotBytes, files, pathBytes, keyBytes, valueBytes, envelopeBytes, storeBytes, keys } = AGENT_ARTIFACT_CAPS;
  return {
    client: localAnnexClientInfo(),
    version: 1, epoch: mobileCommands.epoch, controlAuth: 'mtls-pinned-client',
    controlAvailable: !!mobilePrincipal, commands: MOBILE_COMMAND_TYPES,
    appSettings: { version: 1, path: '/api/v1/app/settings', writes: ['richChatContent', ...REMOTE_APP_SETTING_DEFINITIONS.map((row) => row.key)] },
    groupRoles: { version: 1, capability: HUMAN_GROUP_ROLES_CAPABILITY, path: '/api/v1/group-projects/{groupProjectId}/roles', outcomePath: '/api/v1/group-projects/{groupProjectId}/roles/operations/{operation}', localDesktopOnly: true, phoneAllowed: true, methods: ['GET', 'POST'], outcomeMethod: 'GET' },
    handoffs: { ...MOBILE_HANDOFF_CAPABILITY, enabled: handoffControlAvailable(mobilePrincipal) },
    ...MOBILE_PAIRED_CONTROLS,
    groupCreate: { version: 1, capability: MOBILE_GROUP_CREATE_CAPABILITY, command: 'group.create', submitPath: '/api/v1/mobile/commands?receiptVersion=1', outcomePath: '/api/v1/mobile/command-receipt?epoch={epoch}&commandId={commandId}', resultOnGetOnly: true, pairedDesktopOnly: true },
    commandReceipts: { version: 1, submitPath: '/api/v1/mobile/commands?receiptVersion=1', path: '/api/v1/mobile/command-receipt?epoch={epoch}&commandId={commandId}', pendingStatus: 202 },
    pairing: { sessionRevokePath: '/api/v1/mobile/pairing',
      selfRevoke: { version: 1, reviewPath: '/api/v1/mobile/pairing', method: 'DELETE', reviewTtlMs: 60_000 },
      recovery: { version: 1, path: '/api/v1/annex/pairing/recovery', method: 'POST', actions: ['show-code', 'allow-pairing'] },
    },
    richContent: { version: 1, enabled: isGraduatedFeatureOn(RICH_CHAT_CONTENT_FLAG), maximumBytes: 8 * 1024 * 1024,
      zipListing: { version: 1, caps: ZIP_LISTING_CAPS } },
    agentArtifacts: {
      version: 1, enabled: true, listPath: '/api/v1/mobile/agent-artifacts',
      manifestPath: '/api/v1/mobile/agent-artifacts/{artifactId}/versions/{version}/manifest',
      assetPath: '/api/v1/mobile/agent-artifacts/{artifactId}/versions/{version}/files/{path}',
      dataPath: '/api/v1/mobile/agent-artifacts/{artifactId}/data',
      commentsPath: '/api/v1/mobile/agent-artifacts/{artifactId}/comments',
      commentReplyPath: '/api/v1/mobile/agent-artifacts/{artifactId}/comments/{threadId}/replies',
      mentionTargetsPath: '/api/v1/mobile/agent-artifacts/mention-targets',
      wsEvent: 'agent-artifact:changed',
      presentation: {
        version: 1,
        snapshotField: 'artifactPresentations',
        event: AGENT_ARTIFACT_PRESENTED_EVENT,
      },
      caps: { snapshotBytes, files, pathBytes, keyBytes, valueBytes, envelopeBytes, storeBytes, keys },
    },
    receivedArtifacts: { version: 1, enabled: receivedArtifactPreviewsEnabled(), listPath: RECEIVED_ARTIFACT_PREVIEW_ROUTES.list,
      contentPath: RECEIVED_ARTIFACT_PREVIEW_ROUTES.content, previewStagingMaxBytes: RECEIVED_ARTIFACT_PREVIEW_LIMITS.stagingBytes },
    // Where a chat link points, and a folder's listing (#3208). Behind richContent.enabled like /content.
    chatStat: { version: 1, path: '/api/v1/mobile/agents/{agentId}/stat', maxPaths: MAX_STAT_PATHS },
    chatLinks: { version: 1, path: '/api/v1/mobile/agents/{agentId}/link?href={href}', maxEntries: MOBILE_LINK_MAX_ENTRIES, cursorParam: 'cursor' },
    // Browsing and reading a project or an agent's worktree a page or a chunk at a time (#3718): the read half of the Files route.
    projectFiles: MOBILE_PROJECT_FILES_CAPABILITY,
    attachments: MOBILE_ATTACHMENTS_CAPABILITY,
    fileAttachments: FILE_ATTACHMENTS_CAPABILITY,
    events: { transport: 'annex-websocket', replayRequest: 'mobile:replay', queueState: 'queue_state' },
    projectManagement: PROJECT_MANAGEMENT_CAPABILITY,
    managedCreate: { version: 1 },
    createOptions: { version: 1, path: '/api/v1/mobile/projects/{projectId}/create-options' },
    agentSettings: { version: 1, path: '/api/v1/mobile/agents/{agentId}/settings' },
    contextWindow: { version: 1 },
    providerControl: { version: 1, preview: 'agent.providerPreview', change: 'agent.providerChange', stoppedAcknowledgment: true, strictStart: true },
    providerControlV2: { version: 2, requestContractVersion: 2, preview: 'agent.providerPreview', change: 'agent.providerChange', selection: 'tagged_model_nullable_effort', applyStartsAgent: false, managedDelivery: 'codex_terminal_no_skills', managedPlatform: managedProviderPlatformCapability() },
    providerStartV2: { version: 2, requestContractVersion: 2, command: 'agent.start', requiredPreconditions: ['expectedProvider', 'expectedNextWake', 'expectedState'], managedDelivery: 'codex_terminal_no_skills', managedPlatform: managedProviderPlatformCapability(), creationEvidence: 'pty_created_selection' },
    // Every agent's live state in one read, for catching up after a reconnect.
    agentState: { version: 1, path: '/api/v1/mobile/agents/state', dispatcherHelpers: { version: 1 } },
    // Machine-qualified agent addresses (#3063): a command's agentId may carry the machine.
    agentAddress: { version: 1, format: '{agentId}@{machine}', snapshotField: 'machine', wrongMachineCode: 'wrong_machine' },
    // Annex Network (#3062): the machines in this phone's network, and joining through the phone.
    ...(annexSettings.networkEnabled() && { network: NETWORK_CAPABILITY }),
    helperRequests: { version: 1, snapshotField: 'helperRequests', commands: ['helper.approve', 'helper.decline'], followUps: ['recheck', 'sleep'] },
    // Ask-first calls and request_grant asks waiting on the user (#3205): any device that controls this computer (a paired
    // phone, or a desktop or phone in its Annex Network) sees and answers them as Needs you does.
    grantRequests: { version: 1, snapshotField: 'grantRequests', events: { opened: GRANT_REQUEST_OPENED_EVENT, resolved: GRANT_REQUEST_RESOLVED_EVENT },
      commands: ['grant.answer'], answers: MOBILE_GRANT_ANSWERS, reviewFeatures: APPROVAL_FEATURES },
    appUpdate: { version: 1, snapshotField: 'appUpdate', event: APP_UPDATE_CHANGED_EVENT,
      commands: ['app.update.check', 'app.update.request', 'app.update.cancel'], approvalCommand: 'grant.answer', approvalModeField: 'updateMode',
      modes: ['now', 'when_idle'], idleWaitMs: APP_UPDATE_IDLE_WAIT_MS },
    chatControls: { version: 1 },
    chatDelta: { version: 1, path: '/api/v1/mobile/agents/{agentId}/chat', afterSeqParam: 'afterSeq', sessionIdParam: 'sessionId', defaultLimit: 100, maxLimit: 2000, supportsNotModified: true },
    wsResume: { version: 1, params: ['sinceSeq', 'epoch', 'sessionId', 'capsHash'], frames: ['resume:ok', 'replay:start', 'replay:end', 'replay:gap'] },
    // Connect with `?progressive=1` for a cold snapshot in two tiers, and patches in place of most whole snapshots.
    progressiveSnapshot: PROGRESSIVE_SNAPSHOT_CAPABILITY,
    backgroundLease: { version: 1, clientFrames: ['client:backgrounding', 'client:foreground'], serverFrames: ['lease:ack'], defaultLeaseMs: DEFAULT_LEASE_MS, maxLeaseMs: MAX_LEASE_MS },
    // The composer's / menu: a live chat snapshot's `slashCommands`, updated by `commands_available` events.
    slashCommands: { version: 1, snapshotField: 'slashCommands', event: 'commands_available', maxCommands: MOBILE_SLASH_COMMANDS_MAX },
    // A paired phone has full control (#2462): persistent approvals and Free Agent Mode, as on the desktop.
    permissions: { version: 1, persistentApprovals: MOBILE_PERSISTENT_APPROVALS, freeAgentMode: true },
    // Saved Access (#3207): `access` on agent rows and settings, and in agent.create and agent.update.
    access: { version: 1 },
    // Durable agents' `orchestration` in the catalog and settings; agent.create and agent.update take it (#2228).
    orchestration: { version: 1 },
    idempotency: { scope: 'peer-and-epoch', maxEntries: MOBILE_COMMAND_MAX_ENTRIES, ttlMs: MOBILE_COMMAND_TTL_MS },
    projectState: { version: 1 },
    // Pin and Mark inactive of a project in a `projectLinks` group apply to all its copies; entries carry `linked: true`.
    linkedProjectState: { version: 1 },
    projectLinks: { version: 1, snapshotField: 'projectLinks', event: MOBILE_PROJECT_LINKS_EVENT },
    finishedQuickAgents: { version: 1 },
    // A snapshot over its limit says what it left out in `snapshotTruncated`; these fetch canvases.
    snapshotTruncation: { version: 1, canvasPaths: { project: '/api/v1/mobile/canvas/{projectId}', app: '/api/v1/mobile/canvas' } },
    // The whole of an event sent as a preview (one with `truncated`), and approving a large request after fetching it (#2731).
    fullEvents: { version: 1, path: '/api/v1/mobile/agents/{agentId}/chat/events/{seq}?sessionId={sessionId}', maximumBytes: FULL_EVENT_MAX_BYTES, approvalField: 'reviewedDigest' },
    // Connect with `?iconRefs=1` and a snapshot carries `iconRefs` in place of image bytes.
    iconRefs: { version: 1, connectParam: 'iconRefs=1', clientParam: 'client=mobile', paths: { agent: '/api/v1/icons/agent/{agentId}?v={version}', project: '/api/v1/icons/project/{projectId}?v={version}' } },
    // These GETs answer with an ETag, and take it back as `If-None-Match` for a 304 with no body.
    conditionalGet: CONDITIONAL_GET_CAPABILITY,
    // How answers and WebSocket messages may be compressed for a client that offers it.
    compression: COMPRESSION_CAPABILITY,
    // Shells at the project root or an agent's worktree, and an agent's own PTY (#2476).
    terminal: { version: 1, projectShell: true, agentShell: true, agentAttach: true,
      maxShellsPerConnection: MAX_SHELLS_PER_CONNECTION, maxInputLength: MAX_PTY_INPUT_SIZE },
    // A dropped connection's shells wait this long for `pty:reattach-shell` from the same device (#3843).
    shellReattach: { version: 1, graceSeconds: SHELL_REATTACH_GRACE_MS / 1000 },
    // The app-wide Dispatcher (#2533): the snapshot's `dispatcher`, dispatcher:changed and dispatcher.setEnabled.
    dispatcher: dispatcherCapability(dispatcherAgentView),
    // App-wide helper presets (#2671). It lists only what works now.
    helperRouting: helperRoutingCapability(),
    ...phoneRoutes(),
  };
}

export async function handleMobileCapabilitiesRoute(ctx: AnnexRouteContext): Promise<void> {
  sendConditionalJson(ctx, readCallerOf(ctx).waiting, mobileCapabilities(ctx.mobilePrincipal));
}

/**
 * Every address this desktop answers on (LAN first, then Tailscale), so a
 * paired phone can move between home Wi-Fi and Tailscale, and one paired before
 * Tailscale was set up learns it. Phones only connect over TLS and check the
 * pinned certificate at each address, so this is a hint, never trust.
 */
function phoneRoutes(): { routes?: { hosts: string[]; port: number } } {
  if (!tlsServer || !serverPort) return {};
  const hosts = advertisedHosts();
  return hosts.length > 0 ? { routes: { hosts, port: serverPort } } : {};
}
