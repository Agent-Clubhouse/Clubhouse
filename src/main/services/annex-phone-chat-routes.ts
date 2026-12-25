/** A chat as a phone or another computer reads it: its pages, its state and its past sessions. */
import * as path from 'path';
import { isDisposedAgent } from '../../shared/agent-helpers';
import { type ChatEvent, RICH_CHAT_CONTENT_FLAG } from '../../shared/chat';
import { chatSessionFold, pendingOf } from '../../shared/chat/session-folds';
import { recordChatPageOverflow } from '../telemetry/annex-telemetry';
import * as agentConfig from './agent-config';
import { agentRegistry } from './agent-registry';
import { getAgentRuntime } from './agent-runtime';
import { agentFolders } from './agent-runtime/chat-files';
import { agentMediaDir, listChatSessions, readChatTranscriptPage } from './agent-runtime/chat-transcript';
import { type AgentLookupEntry, findMobileAgent, isDispatcherOffForStart, routeProject } from './annex-agent-lookup';
import { getDetailedStatus, isAgentRunning, lastActivityAt } from './annex-agent-status';
import { stillAuthorized } from './annex-authorizer';
import { latestSlashCommands } from './annex-chat-echo';
import { buildChatPage } from './annex-chat-pages';
import { annexChatTail } from './annex-chat-tail';
import { readControllerChat } from './annex-controller-chat';
import { desktopDetailsAuthorized, isDesktopNetworkMember } from './annex-details-routes';
import { sendEncodedJson, sendJson } from './annex-http';
import { readCallerOf } from './annex-peer-auth';
import * as annexPeers from './annex-peers';
import * as permissionQueue from './annex-permission-queue';
import { parseCursor } from './annex-phone-sync';
import { readLocalQuickProjects, reconcileLocalQuickAgents, trackedQuickAgents } from './annex-quick-agents';
import { type AnnexRouteContext, boundedErrorMeta } from './annex-route';
import { mobileStarts } from './annex-route-sets';
import { readCanvasState } from './annex-snapshot-sources';
import { authorizerDeps, mobileCommands } from './annex-sockets';
import { etagMatches, weakEtag, withVary } from './annex-wire';
import { isGraduatedFeatureOn } from './experimental-settings';
import { appLog } from './log-service';
import { chatControls, chatControlsOf, pendingInteractions } from './mobile-control';
import { activeDispatcher, DISPATCHER_PROJECT_ID, dispatcherRecord, phoneChatEvents } from './mobile-dispatcher';
import * as mobileDispatcherHelpers from './mobile-dispatcher-helpers';
import * as projectStore from './project-store';
import { knownQuickAgents } from './quick-agent-events';
import { resolveReadOnlyQuickChatTarget } from './read-only-quick-target';
import { captureRemoteSessionHistoryBinding } from './remote-session-history-binding';

/** What a snapshot left out for size: one project's canvases, or the app's. Sent one at a time, so each stays small. */
export async function handleMobileCanvasRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  const authorized = readCallerOf(ctx).waiting;
  const projectId = match[1] ? decodeURIComponent(match[1]) : undefined;
  const project = projectId === undefined ? undefined : await routeProject(ctx, projectId);
  if (projectId !== undefined && !project) return;
  const state = await readCanvasState(project?.path);
  if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
  sendJson(ctx.res, 200, { ...(projectId !== undefined && { projectId }), state }, ctx.req);
}

/**
 * Every agent's live state in one read, for a phone catching up after a reconnect: what it missed
 * while away (a sleep, a turn's end, an answered request) never reaches it as events. Cheap: in-memory
 * runtime state and agent configs only, no transcripts.
 */
export async function handleMobileAgentStateRoute(ctx: AnnexRouteContext): Promise<void> {
  const authorized = readCallerOf(ctx).waiting;
  try {
    const state = (agentId: string) => {
      const runtime = getAgentRuntime(agentId);
      const chat = runtime?.kind === 'chat' && runtime.isRunning() ? runtime : null;
      const sessionState = chat ? chat.getState() : null;
      return {
        sessionId: chat ? chat.getSessionId?.() ?? null : null,
        sessionState,
        detailedStatus: isAgentRunning(agentId) ? getDetailedStatus(agentId) : null,
        pendingPermission: permissionQueue.listPendingForAgent(agentId).length > 0 || sessionState === 'waiting_permission',
        pendingQuestion: sessionState === 'waiting_input',
      };
    };
    const durableRow = (projectId: string, d: AgentLookupEntry['config'], more: object = {}) => ({
      agentId: d.id, projectId, kind: 'durable', ...more,
      status: isAgentRunning(d.id) ? 'running' : 'sleeping',
      hasSession: !!d.lastSessionId, lastActivityAt: lastActivityAt(d.id, d.createdAt),
      ...state(d.id),
    });
    const agents: object[] = [];
    const localRead = readLocalQuickProjects();
    const localProjects = localRead ? await localRead : [];
    const projects = await projectStore.list();
    reconcileLocalQuickAgents(localProjects.filter((local) => projects.some((project) => project.id === local.id && project.path === local.path)));
    for (const project of projects) {
      for (const d of (await agentConfig.listDurable(project.path)).filter((a) => !isDisposedAgent(a) && !a.controllerHelper)) {
        agents.push(durableRow(project.id, d));
      }
    }
    const dispatcher = activeDispatcher();
    if (dispatcher) agents.push(durableRow(DISPATCHER_PROJECT_ID, dispatcher.config, { isDispatcher: true }));
    // A running Dispatcher helper's approvals, shown as the Dispatcher asking; its chat routes stay closed (#5685).
    // The Dispatcher's name as the snapshot shows it, on or off.
    const dispatcherName = dispatcherRecord()?.name;
    for (const helper of await mobileDispatcherHelpers.runningDispatcherHelpers()) {
      const helperId = helper.id;
      const { detailedStatus, pendingPermission } = state(helperId);
      const queued = permissionQueue.listPendingForAgent(helperId);
      // No session id: a helper's sessions aren't readable from a phone.
      const pendingPermissionEvent = mobileDispatcherHelpers.oldestPermissionEvent(helperId, null, queued, helper.name);
      const agentLabel = mobileDispatcherHelpers.dispatcherHelperLabel(dispatcherName, mobileDispatcherHelpers.oldestPermissionRequest(helperId, queued), helper);
      agents.push({
        agentId: helperId, projectId: DISPATCHER_PROJECT_ID, kind: 'durable', status: 'running',
        controllerHelper: true, agentLabel,
        detailedStatus, pendingPermission, pendingQuestion: false, lastActivityAt: lastActivityAt(helperId),
        ...(pendingPermissionEvent && { pendingPermissionEvent }),
      });
    }
    for (const quick of trackedQuickAgents.values()) {
      agents.push({
        agentId: quick.id, projectId: quick.projectId, kind: 'quick', status: quick.status,
        hasSession: false, lastActivityAt: lastActivityAt(quick.id, quick.spawnedAt),
        ...state(quick.id),
      });
    }
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    sendJson(ctx.res, 200, { version: 1, epoch: mobileCommands.epoch, agents }, ctx.req);
  } catch (err) {
    // telemetry-exempt: the phone keeps its catalog status and retries on the next reconnect.
    appLog('core:annex', 'warn', 'Mobile agent state read failed', { meta: boundedErrorMeta(err) });
    sendJson(ctx.res, 500, { error: 'agent_state_failed' });
  }
}

/** A separate read surface: controller history never enters phone routes or event replay. */
export async function handleControllerChatRoute(ctx: AnnexRouteContext, sessions = false): Promise<void> {
  if (ctx.requireMtls()) return;
  const machine = ctx.principal.fingerprint;
  const authorized = () => {
    const peer = annexPeers.getPeer(machine);
    return stillAuthorized(ctx.principal, authorizerDeps) && isDesktopNetworkMember(machine) && !peer?.networkPending;
  };
  const result = await readControllerChat(machine, new URL(ctx.url, 'http://localhost').searchParams, sessions, authorized);
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (result.status === 429) ctx.res.setHeader('Retry-After', '1');
  sendJson(ctx.res, result.status, result.body);
}

/** Read a registered live durable from caches already used by the runtime. */
function cachedLiveMobileAgent(agentId: string): AgentLookupEntry | null {
  const registration = agentRegistry.get(agentId);
  if (registration?.runtime !== 'chat' || projectStore.projectRegistryMutationState().pending) return null;
  const dispatcher = activeDispatcher(agentId);
  if (dispatcher) return dispatcher;
  const project = projectStore.peekListedProject(registration.projectPath);
  const config = project && agentConfig.peekCachedDurableConfig(project.path, agentId);
  return project && config ? { project, config } : null;
}

type ChatGapReason = 'session_changed' | 'evicted' | 'out_of_range' | 'not_running';

export async function handleMobileChatRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  const epoch = mobileCommands.epoch;
  const caller = readCallerOf(ctx);
  if (!caller.waiting()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
  try {
    const agentId = decodeURIComponent(match[1]);
    const query = new URL(ctx.url, 'http://localhost').searchParams;
    const requestedSession = query.get('sessionId') ?? undefined;
    const beforeSeq = query.has('beforeSeq') ? Number(query.get('beforeSeq')) : undefined;
    const afterSeq = parseCursor(query.get('afterSeq'));
    const deltaRequested = query.has('afterSeq');
    const limit = query.has('limit') ? Number(query.get('limit')) : deltaRequested ? 500 : 2000;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 2000
      || (beforeSeq !== undefined && (!Number.isSafeInteger(beforeSeq) || beforeSeq < 1))
      || (deltaRequested && (beforeSeq !== undefined || !Number.isSafeInteger(afterSeq)))
      || (requestedSession !== undefined && (requestedSession.length === 0 || requestedSession.length > 256))) {
      sendJson(ctx.res, 400, { error: 'invalid_query' }); return;
    }

    // Direct desktop quick launches need their exact project/runtime witness.
    const admittedDesktopRead = desktopDetailsAuthorized(ctx);
    const quickRead = admittedDesktopRead && knownQuickAgents().has(agentId)
      ? await resolveReadOnlyQuickChatTarget(agentId, () => desktopDetailsAuthorized(ctx)) : null;
    const cached = deltaRequested && !quickRead ? cachedLiveMobileAgent(agentId) : null;
    const durable = quickRead ? null : cached ?? (deltaRequested && trackedQuickAgents.has(agentId) ? null : await findMobileAgent(agentId));
    const readAuthorized = () => mobileCommands.epoch === epoch && caller.waiting()
      && (!admittedDesktopRead || desktopDetailsAuthorized(ctx));
    if (!readAuthorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    if (!quickRead && (!durable || isDisposedAgent(durable.config)) && !trackedQuickAgents.has(agentId)) {
      sendJson(ctx.res, 404, { error: 'agent_not_found' }); return;
    }
    if (quickRead && (beforeSeq !== undefined || (!deltaRequested && requestedSession !== undefined && requestedSession !== quickRead.sessionId))) {
      sendJson(ctx.res, 404, { error: 'quick_session_unavailable' }); return;
    }
    const runtime = quickRead?.runtime ?? getAgentRuntime(agentId);
    const liveSessionId = runtime?.kind === 'chat' ? runtime.getSessionId?.() : undefined;
    const admittedNativeId = runtime?.kind === 'chat' ? runtime.getNativeSessionId?.() : undefined;
    const admittedDisplayId = runtime?.getDisplayRunId?.();
    const admittedRegistration = agentRegistry.get(agentId), admittedNonce = admittedRegistration?.nonce;
    const sameLiveRead = () => getAgentRuntime(agentId) === runtime && runtime?.kind === 'chat' && runtime.isRunning()
      && !['sleeping', 'error'].includes(runtime.getState()) && runtime.getSessionId?.() === liveSessionId
      && runtime.getNativeSessionId?.() === admittedNativeId && runtime.getDisplayRunId?.() === admittedDisplayId
      && agentRegistry.get(agentId) === admittedRegistration && agentRegistry.get(agentId)?.nonce === admittedNonce;
    // A delta fallback always supplies the current session. An explicit legacy
    // sessionId can still select archived history.
    const selectedSession = deltaRequested ? undefined : requestedSession;
    const live = runtime?.kind === 'chat' && runtime.isRunning()
      && (selectedSession === undefined || liveSessionId === selectedSession);
    // The desktop history receipt rereads the primary inventories. Preserve
    // that legacy read surface without issuing a new receipt for a delta page.
    const historyBinding = !deltaRequested && !quickRead && !trackedQuickAgents.has(agentId) && durable && admittedDesktopRead && live
      ? captureRemoteSessionHistoryBinding({ agent: durable.config, project: durable.project }, runtime!, readAuthorized) : undefined;
    const mayAnswer = () => {
      if (!readAuthorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return false; }
      if ((live && !sameLiveRead()) || (quickRead && !quickRead.current()) || (historyBinding && !historyBinding.current())) {
        const allowed = readAuthorized();
        sendJson(ctx.res, allowed ? 409 : 403, { error: allowed ? 'chat_read_changed' : 'authorization_revoked' });
        return false;
      }
      return true;
    };
    if (!mayAnswer()) return;
    const tail = deltaRequested && live ? annexChatTail(runtime) : undefined;
    const hot = tail?.sessionId === liveSessionId ? tail : undefined;
    const gapFor = (sessionId?: string): ChatGapReason | undefined => {
      if (afterSeq === undefined) return;
      if (requestedSession !== undefined && sessionId !== undefined && requestedSession !== sessionId) return 'session_changed';
      if (!hot) return 'not_running';
      if (afterSeq > hot.lastSeq) return 'out_of_range';
      if (afterSeq < hot.evictedThrough) return 'evicted';
    };

    const richContent = isGraduatedFeatureOn(RICH_CHAT_CONTENT_FLAG);
    let sessionId: string | undefined, lastSeq: number, contentRoots: string[];
    let eligible: ChatEvent[] = [];
    let fold = chatSessionFold();
    let current: ChatEvent[] | undefined;
    let earlier = false;
    let gapReason = gapFor(liveSessionId);
    const pageLimit = gapReason ? Math.min(limit, 100) : limit;
    const useTail = hot && (!gapReason || hot.hasEvents() || hot.evictedThrough === 0);
    if (useTail) {
      ({ sessionId, lastSeq, fold } = hot);
      earlier = hot.evictedThrough > 0;
      const projectPath = admittedRegistration?.projectPath;
      const cwd = admittedRegistration?.cwd;
      // The active registration already has the path needed for relative
      // links. Content routes independently verify any resolved file.
      contentRoots = richContent && !quickRead && projectPath && path.isAbsolute(projectPath)
        ? [...new Set([...(cwd && path.isAbsolute(cwd) ? [cwd] : []), projectPath, agentMediaDir(agentId)])] : [];
    } else {
      // The newest history (or the page before beforeSeq), plus the live folds.
      const shownOne = (e: ChatEvent) => phoneChatEvents(agentId, [e])[0] ?? null;
      const ranged = quickRead ? undefined : live && runtime.readTranscriptPage
        ? await runtime.readTranscriptPage({ beforeSeq, limit: pageLimit, shown: shownOne, whole: true })
        : live ? undefined : await readChatTranscriptPage(agentId, { sessionId: selectedSession, beforeSeq, limit: pageLimit, shown: shownOne });
      const events = quickRead ? (await runtime!.readTranscript({ passive: true, tail: 2001 })).events ?? []
        : ranged ? [] : (await runtime!.readTranscript()).events ?? [];
      if (!mayAnswer()) return;
      sessionId = selectedSession ?? (live ? liveSessionId : ranged ? (ranged.lastSeq !== undefined ? ranged.sessionId ?? undefined : undefined) : events[events.length - 1]?.sessionId);
      const rangedHere = ranged?.sessionId === sessionId ? ranged : undefined;
      current = ranged ? undefined : events.filter(e => e.sessionId === sessionId);
      fold = rangedHere?.fold ?? fold;
      const shown = current ? phoneChatEvents(agentId, current) : rangedHere?.events ?? [];
      eligible = beforeSeq === undefined || ranged ? shown : shown.filter(e => e.seq < beforeSeq);
      lastSeq = ranged ? rangedHere?.lastSeq ?? 0 : current?.[current.length - 1]?.seq ?? 0;
      // telemetry-exempt: failure to discover optional paths leaves the link roots empty.
      contentRoots = richContent && !quickRead ? await agentFolders(agentId).catch((): string[] => []) : [];
      gapReason = gapFor(sessionId);
    }

    if (!mayAnswer()) return;
    const pending = live ? current ? pendingInteractions(current) : pendingOf(fold.pending) : { pendingPermissions: [], pendingQuestions: [] };
    const state = live ? runtime.getState() : 'sleeping';
    const queue = (live ? runtime.getQueueState?.() : undefined) ?? { queuedMessageIds: [], queueStateSeq: 0, queueRemovalSupported: false };
    const queueState = useTail ? { ...queue, ...hot.queue } : queue;
    const etag = weakEtag(JSON.stringify([epoch, sessionId ?? null, lastSeq, weakEtag(JSON.stringify(pending)), queueState.queueStateSeq, state]));
    const headers = { ETag: etag, 'Cache-Control': 'private, no-cache' };
    if (!mayAnswer()) return;
    if (etagMatches(ctx.req.headers?.['if-none-match'], etag)) {
      sendEncodedJson(ctx.req, ctx.res, 304, '', { ...headers, Vary: withVary(ctx.res.getHeader?.('Vary'), 'Accept-Encoding') });
      return;
    }
    if (useTail) eligible = gapReason ? hot.recentEvents(pageLimit + 1) : hot.eventsAfter(afterSeq!, pageLimit + 1);
    const delta = afterSeq !== undefined && gapReason === undefined;
    const capabilities = live ? runtime.getCapabilities?.() ?? null : null;
    const page = buildChatPage({
      eligible, limit: pageLimit, ...pending,
      ...(deltaRequested && { paging: delta ? { delta: true } : { delta: false, earlier } }),
      metadata: {
        version: 1, epoch, agentId, sessionId: sessionId ?? null,
        ...(deltaRequested && { delta, gap: !delta, ...(gapReason && { gapReason }), afterSeq }),
        canStart: !!durable && !isAgentRunning(agentId) && !mobileStarts.isStarting(agentId) && !isDispatcherOffForStart(agentId),
        currentSessionId: runtime?.kind === 'chat' ? runtime.getSessionId?.() ?? null : null, readOnly: !live,
        displayRunId: live && admittedDesktopRead ? admittedDisplayId ?? null : null,
        ...(historyBinding && { historyBinding: historyBinding.value }),
        state, capabilities, lastSeq, contentRoots, contentAnyPath: richContent && !quickRead,
        ...queueState,
        chatControls: live ? (current ? chatControls(current, capabilities ?? undefined) : chatControlsOf(fold.controls, capabilities ?? undefined)) : null,
        slashCommands: live ? latestSlashCommands(current ?? (fold.commands ? [fold.commands] : [])) : null,
      },
    });
    if (!mayAnswer()) return;
    if (page.stage !== 'whole') recordChatPageOverflow(page.stage);
    if (page.ok === false) { sendJson(ctx.res, 503, page.failure); return; }
    sendEncodedJson(ctx.req, ctx.res, 200, page.body, headers);
  } catch (err) {
    if (!caller.waiting()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    // telemetry-exempt: do not export transcript content; caller receives a bounded error.
    appLog('core:annex', 'warn', 'Mobile chat snapshot failed', { meta: boundedErrorMeta(err) });
    sendJson(ctx.res, 500, { error: 'chat_snapshot_failed' });
  }
}

export async function handleMobileChatSessionsRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  const authorized = readCallerOf(ctx).waiting;
  try {
    const agentId = decodeURIComponent(match[1]);
    if (!await findMobileAgent(agentId) && !trackedQuickAgents.has(agentId)) {
      sendJson(ctx.res, 404, { error: 'agent_not_found' }); return;
    }
    const sessions = await listChatSessions(agentId);
    if (!authorized()) { sendJson(ctx.res, 403, { error: 'authorization_revoked' }); return; }
    sendJson(ctx.res, 200, { version: 1, epoch: mobileCommands.epoch, agentId, sessions }, ctx.req);
  } catch (err) {
    // telemetry-exempt: session storage errors are bounded in the API response.
    appLog('core:annex', 'warn', 'Mobile chat sessions read failed', { meta: boundedErrorMeta(err) });
    sendJson(ctx.res, 500, { error: 'chat_sessions_failed' });
  }
}
