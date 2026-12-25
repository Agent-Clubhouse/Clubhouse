/** Terminals other computers open, attach to, type into and read here. */
import * as http from 'http';
import { WebSocket } from 'ws';
import { ANNEX_BUFFER_HEADERS } from '../../shared/annex-pty';
import { isValidRemoteWorktreeId } from '../../shared/remote-worktree';
import * as agentConfig from './agent-config';
import { agentRegistry } from './agent-registry';
import { findMobileAgent, findProjectById, liveChatSessionId } from './annex-agent-lookup';
import { getAgentExecutionMode } from './annex-agent-status';
import type { AnnexPrincipal } from './annex-authorizer';
import { ControllerShells, MAX_SHELL_SESSION_ID_LENGTH, sameDevice, type ShellDevice, TERMINAL_UNAVAILABLE } from './annex-controller-shells';
import { readBoundedPtyBuffer } from './annex-frame-limits';
import { GitTargetError, redactHomePath, resolveConfinedWorktreeById } from './annex-git-target';
import { sendJson } from './annex-http';
import { parkedSockets, safeSend } from './annex-live-frames';
import { refuseIfAccessEnded } from './annex-peer-auth';
import { createPtyInputPacer, type PtyInputFrame, type PtyInputPacer } from './annex-pty-input-pacer';
import { trackedQuickAgents } from './annex-quick-agents';
import { PEER_REVOKED_CLOSE_CODE } from './annex-reverse-io';
import { type AnnexRouteContext, boundedErrorMeta } from './annex-route';
import { controlStillAllowed, deviceOf, deviceStillAllowed, humanPairings, pairingIncarnationNow, socketStillPaired, wsPeerFingerprints, wss } from './annex-sockets';
import * as controllerShellIdentity from './controller-shell-identity';
import { AgentWorkClosedError } from './launch-gate';
import { appLog } from './log-service';
import { activeDispatcher, dispatcherShellProject, isDispatcherProjectId } from './mobile-dispatcher';
import * as mobileDispatcherHelpers from './mobile-dispatcher-helpers';
import * as projectStore from './project-store';
import * as ptyManager from './pty-manager';

/** The shells controllers have open here (#2476). */
export const shells = new ControllerShells({
  deviceOf,
  deviceAllowed: deviceStillAllowed,
  controlAllowed: controlStillAllowed,
  stillPaired: socketStillPaired,
  isParked: (ws) => parkedSockets.has(ws),
  running: () => !!wss,
  readScreen: readBoundedPtyBuffer,
  send: (ws, frame) => safeSend(ws, frame),
});

/**
 * Where a controller's shell opens: the project root, or an agent's worktree
 * when it has one. A quick agent opens in the folder it runs in. Null for an agent that
 * is not in `project`.
 */
export async function resolveShellCwd(project: { path: string }, agentId?: string): Promise<string | null> {
  if (!agentId) return project.path;
  const durable = (await agentConfig.listDurable(project.path)).find((d) => d.id === agentId);
  if (durable) return durable.worktreePath || project.path;
  const registration = agentRegistry.get(agentId);
  if (registration && registration.projectPath === project.path) return registration.cwd || project.path;
  return null;
}

export function sendWsError(ws: WebSocket, message: string): void {
  safeSend(ws, JSON.stringify({ type: 'error', payload: { message } }));
}

export function sendPtyError(ws: WebSocket, op: string, message: string, target: { sessionId?: string; agentId?: string }, code?: string): void {
  safeSend(ws, JSON.stringify({ type: 'error', payload: { message, op, ...(code !== undefined && { code }), ...target } }));
}

/** Async lifecycle frames (spawn, wake, kill, shell spawn) one socket may have running at once; more are answered `busy`. */
const MAX_LIFECYCLE_IN_FLIGHT = 16;
const lifecycleInFlight = new WeakMap<WebSocket, number>();

/** Runs `work` for `ws` if it has a lifecycle slot free, holding it until the work settles. */
export function withLifecycleSlot(ws: WebSocket, op: string, work: () => Promise<unknown>, refusal: Record<string, unknown> = {}): void {
  const running = lifecycleInFlight.get(ws) ?? 0;
  if (running >= MAX_LIFECYCLE_IN_FLIGHT) {
    safeSend(ws, JSON.stringify({ type: 'error', payload: { message: 'busy', op, ...refusal } }));
    return;
  }
  lifecycleInFlight.set(ws, running + 1);
  let done: Promise<unknown>;
  try { done = work(); } catch (err) { done = Promise.reject(err); } // telemetry-exempt: settled and logged by the caller's own catch
  void done.catch((): undefined => undefined).finally(() => {
    const left = (lifecycleInFlight.get(ws) ?? 1) - 1;
    if (left > 0) lifecycleInFlight.set(ws, left);
    else lifecycleInFlight.delete(ws);
  });
}

export async function handleSpawnShellWs(ws: WebSocket, payload: Record<string, unknown>): Promise<void> {
  const op = 'pty:spawn-shell';
  // Capture pairing at entry before any await so one immutable pairing feeds every fence (#4935, #4669).
  const peerFingerprint = wsPeerFingerprints.get(ws);
  const pairing = peerFingerprint ? humanPairings.capture(peerFingerprint) : null;
  const shellAuthorized = () => controlStillAllowed(ws) && (!pairing || pairing.current());
  const sessionId = payload.sessionId;
  if (typeof sessionId !== 'string' || !sessionId || sessionId.length > MAX_SHELL_SESSION_ID_LENGTH) {
    sendPtyError(ws, op, 'invalid_session_id', {});
    return;
  }
  const refuse = (message: string) => sendPtyError(ws, op, message, { sessionId });
  const refuseIfRevoked = (): boolean => {
    if (shellAuthorized()) return false;
    refuse('authorization_revoked');
    return true;
  };
  // A shell can't take an id that is or could be an agent's, a Dispatcher's or a helper's, in any project:
  // it would answer for that id's terminal and receive what is sent to the agent (#5685). Checked
  // here, again before the claim, and inside the spawn.
  const namesAgentNow = () => trackedQuickAgents.has(sessionId) || !!activeDispatcher(sessionId)
    || controllerShellIdentity.shellIdNamesKnownAgent(sessionId);
  if (namesAgentNow() || await controllerShellIdentity.shellIdMayNameAgent(sessionId)) { refuse('session_in_use'); return; }
  const projectId = payload.projectId;
  const agentId = typeof payload.agentId === 'string' && payload.agentId ? payload.agentId : undefined;
  const rawWorktreeId = payload.worktreeId;
  if (rawWorktreeId !== undefined) {
    if (agentId !== undefined) { refuse('git_target_conflict'); return; }
    if (!isValidRemoteWorktreeId(rawWorktreeId)) { refuse('invalid_worktree_id'); return; }
    if (typeof projectId === 'string' && isDispatcherProjectId(projectId)) { refuse('not_git_repo'); return; }
  }
  const worktreeId = typeof rawWorktreeId === 'string' ? rawWorktreeId : undefined;
  // A spawn is never a reattach (#3843): over its own device's detached shell it replaces it, as over its own
  // attached one, so a phone that doesn't reattach still gets a shell. Another device's stays in use.
  shells.forgetDetached(ws, sessionId);
  const owner = shells.owners.get(sessionId);
  // Spawning over a live session kills it, so only a controller's own shell may be replaced.
  if (owner ? owner !== ws : ptyManager.isRunning(sessionId)) { refuse('session_in_use'); return; }
  if (!owner && shells.isFull(ws)) { refuse('too_many_shells'); return; }
  // The Dispatcher's folder too while it is on (#2533): a shell there, as for any agent's folder.
  const project = dispatcherShellProject(projectId) ?? (typeof projectId === 'string' ? await findProjectById(projectId) : undefined);
  if (refuseIfRevoked()) return;
  if (!project) { refuse('project_not_found'); return; }
  let cwd: string | null;
  if (worktreeId) {
    try {
      cwd = await resolveConfinedWorktreeById(project.path, worktreeId, { carryPrefix: true, requireExistingPrefix: true });
    } catch (err) {
      if (refuseIfRevoked()) return;
      if (err instanceof GitTargetError) { refuse(err.message); return; }
      appLog('core:annex', 'warn', 'Remote worktree shell resolution failed', { meta: boundedErrorMeta(err) });
      refuse('git_worktree_unavailable');
      return;
    }
    if (refuseIfRevoked()) return;
    if (typeof projectId === 'string') {
      const currentProject = await findProjectById(projectId);
      if (refuseIfRevoked()) return;
      if (!currentProject || currentProject.path !== project.path) { refuse('git_target_changed'); return; }
    }
  } else {
    cwd = await resolveShellCwd(project, agentId);
    if (!cwd) {
      if (refuseIfRevoked()) return;
      refuse('agent_not_found');
      return;
    }
  }
  // An agent may have taken the id meanwhile, or its inventory stopped being readable.
  const agentIdTaken = namesAgentNow() || await controllerShellIdentity.shellIdMayNameAgent(sessionId);
  // The checks above awaited: the controller may have lost its access meanwhile (#3613).
  if (refuseIfRevoked()) return;
  if (agentIdTaken) { refuse('session_in_use'); return; }
  // ...and a second spawn for the same id may have taken it,
  const current = shells.owners.get(sessionId);
  // Only this controller's own shell may be running under the id now; anything that starts later isn't its to replace.
  const wasRunning = ptyManager.isRunning(sessionId);
  if (current ? current !== ws : wasRunning) { refuse('session_in_use'); return; }
  // ...or others for other ids may have used up its shells: counted again now, just before it's owned.
  if (!current && shells.isFull(ws)) { refuse('too_many_shells'); return; }
  // Owned before it starts, so its first output already goes to this controller only.
  const claim = shells.claim(sessionId, ws);
  // Checked again inside the spawn, after its cwd check and just before anything under this id is
  // replaced or started (#3613). A shell is its controller's own: unlike an agent spawn, it doesn't go on
  // once the controller has left, and never once its claim is gone (closed, or the id claimed again).
  const projects = projectStore.projectRegistryMutationState();
  const beforeSpawn = () => {
    if (!shellAuthorized()) throw new Error('authorization_revoked');
    if (ws.readyState !== WebSocket.OPEN || !shells.isHeldUnder(sessionId, ws, claim)) {
      throw new Error('session_not_owned');
    }
    // What's in memory now, and no project added or removed since the full check.
    const projectsNow = projectStore.projectRegistryMutationState();
    if (namesAgentNow() || projectsNow.pending || projectsNow.generation !== projects.generation) throw new Error('session_in_use');
    // A terminal started under the id while this one waited (a local one, say) is left alone, and not claimed.
    if (!wasRunning && ptyManager.isRunning(sessionId)) {
      shells.release(sessionId);
      throw new Error('session_in_use');
    }
  };
  try {
    await ptyManager.spawnShell(sessionId, cwd, { beforeSpawn });
  } catch (err) {
    if (shells.isHeldUnder(sessionId, ws, claim) && !ptyManager.isRunning(sessionId)) {
      shells.release(sessionId);
    }
    refuse(err instanceof Error ? err.message : 'spawn_failed');
    return;
  }
  if (ws.readyState !== WebSocket.OPEN) {
    // The controller left while the shell started; its close handler ran too early to end it.
    const current = shells.owners.get(sessionId);
    if (current === undefined || current === ws) {
      shells.release(sessionId);
      // Its close handler may have detached it: never acked, it isn't the phone's to reattach.
      shells.undetach(sessionId);
      ptyManager.killShell(sessionId);
    }
    return;
  }
  const ackPayload = worktreeId
    ? { sessionId, cwd: redactHomePath(cwd), worktreeId }
    : { sessionId, cwd };
  safeSend(ws, JSON.stringify({ type: 'pty:spawn-shell:ack', payload: ackPayload }));
}

export function handleCloseShellWs(ws: WebSocket, payload: Record<string, unknown>): void {
  const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : undefined;
  if (sessionId === undefined || !shells.close(ws, sessionId)) {
    sendPtyError(ws, 'pty:close', 'session_not_found', sessionId === undefined ? {} : { sessionId });
  }
}

/** A terminal-mode agent's own PTY: its screen now; live `pty:data` follows by broadcast. */
export async function handleAttachWs(ws: WebSocket, payload: Record<string, unknown>): Promise<void> {
  const op = 'pty:attach';
  const agentId = payload.agentId;
  if (typeof agentId !== 'string' || !agentId) {
    sendPtyError(ws, op, 'agent_not_found', {});
    return;
  }
  // Shells are not agents: a desktop terminal or another controller's shell stays private.
  const refusal = getAgentExecutionMode(agentId) !== 'pty' ? 'agent_not_terminal'
    : !ptyManager.isRunning(agentId) || ptyManager.getShellCwd(agentId) !== undefined ? 'agent_not_running' : undefined;
  const snapshot = refusal ? null : await readBoundedPtyBuffer(agentId, 'pty:attach:ack');
  if (!snapshot) {
    sendPtyError(ws, op, refusal ?? TERMINAL_UNAVAILABLE, { agentId });
    return;
  }
  const { data, seq, cols, rows, scrollbackLines } = snapshot;
  safeSend(ws, JSON.stringify({ type: 'pty:attach:ack', payload: {
    agentId, buffer: data, outputSeq: seq, ...(cols !== undefined && rows !== undefined && { cols, rows }),
    ...(scrollbackLines !== undefined && { scrollbackLines }),
  } }));
}

/**
 * Answers 404 for a Dispatcher helper's id or session id and returns true (#5685).
 * Check the device's access again before that response. Only terminal reads
 * (null target) can use the fallback when ownership is unreadable.
 * Helper identity comes from main-side ownership, never the request, and is
 * checked before any lookup or reviewed-state change. Unreadable ownership refuses too.
 */
export async function refusedAsDispatcherHelper(
  res: http.ServerResponse, agentId: string, target: { sessionId?: string } | null, ctx: AnnexRouteContext,
): Promise<boolean> {
  let helper: boolean;
  try {
    const identity = await mobileDispatcherHelpers.dispatcherHelperIdentity(liveChatSessionId);
    helper = identity.ids.has(agentId) || (!!target?.sessionId && identity.sessionIds.has(target.sessionId));
  } catch (err) {
    // telemetry-exempt: refused as a helper would be; the phone sees an ordinary not-found.
    appLog('core:annex', 'warn', 'Dispatcher helper identity unreadable', { meta: boundedErrorMeta(err) });
    // A terminal route still answers for an id that is provably not a helper.
    helper = !(target === null && await knownNonHelperTerminal(agentId).catch(() => false));
  }
  if (helper && refuseIfAccessEnded(ctx)) return true;
  if (helper) sendJson(res, 404, { error: 'agent_not_found' });
  return helper;
}

/**
 * A project agent, the Dispatcher, a tracked quick agent or a shell: never a Dispatcher
 * helper, whose records live only in the helper store. Used when that store can't be read.
 */
async function knownNonHelperTerminal(id: string): Promise<boolean> {
  // A shell's id is the client's choice, so one named after a known helper proves nothing.
  if (mobileDispatcherHelpers.isKnownHelperId(id)) return false;
  return shells.has(id) || trackedQuickAgents.has(id) || !!await findMobileAgent(id);
}

/**
 * Whether `principal` may read terminal `id` over REST. A controller's shell
 * (attached or detached) is private to the device that spawned it, as on the
 * WebSocket, and that device reads its own to redraw it. Agent terminals and
 * desktop terminals stay readable: every controller already gets their output as
 * broadcast `pty:data` and may type into them, and a desktop controller redraws a
 * remote desktop terminal from this route.
 */
export function terminalReadableBy(id: string, principal: AnnexPrincipal | undefined): boolean {
  if (!shells.has(id)) return true;
  if (!principal) return false;
  const incarnation = pairingIncarnationNow(principal.fingerprint);
  const asker: ShellDevice = { fingerprint: principal.fingerprint, pin: principal.pin, ...(incarnation && { incarnation }) };
  return sameDevice(shells.deviceFor(id), asker);
}

/** Whether a terminal is running something other than its shell, to whoever may read its screen (#4669). */
export async function handleShellBusyRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  const id = decodeURIComponent(match[1]);
  if (await refusedAsDispatcherHelper(ctx.res, id, null, ctx)) return;
  if (refuseIfAccessEnded(ctx)) return;
  // Someone else's shell is answered exactly as an id with no terminal.
  sendJson(ctx.res, 200, { busy: terminalReadableBy(id, ctx.principal) && ptyManager.isShellBusy(id) });
}

export async function handleAgentBufferRoute(ctx: AnnexRouteContext, match: RegExpMatchArray): Promise<void> {
  const agentId = decodeURIComponent(match[1]);
  if (await refusedAsDispatcherHelper(ctx.res, agentId, null, ctx)) return;
  if (refuseIfAccessEnded(ctx)) return;
  const isControllerShell = shells.has(agentId);
  const startIncarnation = ctx.principal ? pairingIncarnationNow(ctx.principal.fingerprint) : '';
  const readable = terminalReadableBy(agentId, ctx.principal);
  // Someone else's shell is answered exactly as an id with no terminal: no screen, no sign it exists.
  let snapshot: Awaited<ReturnType<typeof readBoundedPtyBuffer>> = readable
    ? await readBoundedPtyBuffer(agentId, 'pty:buffer')
    : await Promise.resolve(ptyManager.unknownBufferSnapshot());
  if (refuseIfAccessEnded(ctx)) return;
  // A retired pairing's screen stays private even if its shell claim ended during the read.
  if (readable && (isControllerShell || shells.has(agentId))
    && (!ctx.principal || pairingIncarnationNow(ctx.principal.fingerprint) !== startIncarnation || !terminalReadableBy(agentId, ctx.principal))) {
    snapshot = ptyManager.unknownBufferSnapshot();
  }
  if (!snapshot) {
    sendJson(ctx.res, 503, { error: TERMINAL_UNAVAILABLE });
    return;
  }
  const { data: buffer, seq, cols, rows, scrollbackLines } = snapshot;
  ctx.res.writeHead(200, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(buffer),
    // Headers rather than a JSON body, so older controllers still read the buffer.
    [ANNEX_BUFFER_HEADERS.seq]: String(seq),
    ...(cols !== undefined && rows !== undefined && {
      [ANNEX_BUFFER_HEADERS.cols]: String(cols),
      [ANNEX_BUFFER_HEADERS.rows]: String(rows),
    }),
    ...(scrollbackLines !== undefined && { [ANNEX_BUFFER_HEADERS.scrollbackLines]: String(scrollbackLines) }),
  });
  ctx.res.end(buffer);
}

export const MAX_PTY_INPUT_SIZE = 64 * 1024; // 64KB

/**
 * Runs one frame from a paired peer (#4409), for a direct /ws socket and a reverse
 * subscription alike. If its handler throws, the frame is logged by type and a fixed
 * code (never its payload or the error text) and answered with an `error` frame:
 * `host_restarting` while a restart is preparing, `internal_error` otherwise.
 */
/** One input pacer per socket (#3681), made on its first pty:input and closed with the socket. */
const ptyInputPacers = new WeakMap<WebSocket, PtyInputPacer>();

/**
 * Writes one paced pty:input frame at its turn, making every check again
 * immediately before the write with no await in between (#4669, #3681): a frame
 * whose socket lost its pairing or control, whose shell became another
 * controller's, or whose terminal is now a different process, while it waited
 * is not written, and is never written later.
 */
function writePacedPtyInput(ws: WebSocket, frame: PtyInputFrame): void {
  try {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (!socketStillPaired(ws) || !controlStillAllowed(ws)) {
      // Nothing else it queued is written either, even before its close arrives.
      closePtyInputPacer(ws);
      ws.close(PEER_REVOKED_CLOSE_CODE, 'peer_not_paired');
      return;
    }
    if (shells.isAnothers(ws, frame.agentId)) {
      sendPtyError(ws, 'pty:input', 'session_not_found', { agentId: frame.agentId });
      return;
    }
    // Pinned to the process it was typed for, as terminal drop pins its reads: input queued
    // before the terminal restarted never reaches the new session. It is dropped quietly,
    // as input to a terminal that has ended always was.
    if (ptyManager.processIdentity(frame.agentId) !== frame.identity) return;
    if (frame.binary) ptyManager.writeBinary(frame.agentId, frame.data);
    else ptyManager.write(frame.agentId, frame.data);
  } catch (err) { // telemetry-exempt: logged by type and code, and answered to the peer, as runWsFrame does
    const code = err instanceof AgentWorkClosedError ? err.code : 'internal_error';
    appLog('core:annex', 'warn', 'WebSocket frame failed', { meta: { type: 'pty:input', code } });
    sendPtyError(ws, 'pty:input', code, { agentId: frame.agentId }, 'pty:input_refused');
  }
}

export function ptyInputPacerFor(ws: WebSocket): PtyInputPacer {
  let pacer = ptyInputPacers.get(ws);
  if (pacer && !pacer.closed) return pacer;
  pacer = createPtyInputPacer({
    write: (frame) => writePacedPtyInput(ws, frame),
    refuse: (frame) => sendPtyError(ws, 'pty:input', 'pty:input paced queue is full', { agentId: frame.agentId }, 'pty:input_refused'),
    pause: () => { (ws as { pause?: () => void }).pause?.(); },
    resume: () => { (ws as { resume?: () => void }).resume?.(); },
    paced: (summary) => appLog('core:annex', summary.paused || summary.refused > 0 ? 'info' : 'debug', 'Paced remote terminal input', { meta: summary }),
  });
  ptyInputPacers.set(ws, pacer);
  return pacer;
}

/** The socket closed: drop its waiting input and timer so nothing is written after. */
export function closePtyInputPacer(ws: WebSocket): void {
  ptyInputPacers.get(ws)?.close();
  ptyInputPacers.delete(ws);
}
