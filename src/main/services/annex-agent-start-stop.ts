/** Starting, waking and stopping agents for another computer over its open connection. */
import { WebSocket } from 'ws';
import { agentRegistry } from './agent-registry';
import { killAgent, spawnAgent } from './agent-system';
import { findAgentAcrossProjects, findProjectById, waitForAgentRunning } from './annex-agent-lookup';
import { isAgentRunning, noteAgentActivity } from './annex-agent-status';
import { broadcastAndBuffer, safeSend } from './annex-live-frames';
import { boundedErrorMeta } from './annex-route';
import { broadcastSnapshotRefresh } from './annex-snapshot';
import { controlFence, controlStillAllowed } from './annex-sockets';
import { sendWsError, shells } from './annex-terminals';
import { logFailure } from './log-failure';
import { appLog } from './log-service';
import * as ptyManager from './pty-manager';
import { startQuickAgent } from './quick-agent-service';

// WS-based quick agent spawn (mirrors HTTP handler)
export async function handleSpawnQuickAgentWs(
  ws: WebSocket,
  project: Awaited<ReturnType<typeof findProjectById>> & {},
  payload: Record<string, unknown>,
): Promise<void> {
  const prompt = payload.prompt as string;
  const parentAgentId = payload.parentAgentId as string | null;
  try {
    const entry = await startQuickAgent({
      project: { id: project.id, path: project.path },
      prompt,
      model: payload.model as string | undefined,
      orchestrator: (payload.orchestrator as string) || project.orchestrator || 'claude-code',
      freeAgentMode: (payload.freeAgentMode as boolean) ?? false,
      parentAgentId,
      // Checked again inside the spawn, after its own awaits and just before the runtime is created (#3613).
      beforeCreate: controlFence(ws),
    });
    safeSend(ws, JSON.stringify({ type: 'agent:spawn:ack', payload: { id: entry.id, name: entry.name, status: 'starting' } }));
  } catch (err) {
    // telemetry-exempt: the controller is told the start failed
    appLog('core:annex', 'warn', 'Annex quick agent spawn failed', { meta: boundedErrorMeta(err) });
    sendWsError(ws, 'spawn_failed');
  }
}

export async function stopAgentForAnnex(agentId: string, projectPath: string, orchestrator?: string, plainShell = false, beforeStop?: () => void): Promise<void> {
  await killAgent(agentId, projectPath, orchestrator, 'user', {
    waitForExit: true, throwOnFailure: true, ...(plainShell ? { exitCommand: 'exit\r' } : {}), ...(beforeStop && { beforeStop }),
  });
  if (isAgentRunning(agentId)) throw new Error('agent_still_running');
}

export async function handleKillAgentWs(ws: WebSocket, agentId: string): Promise<void> {
  // Another controller's shell is private: it can't be stopped from here, as it can't be typed into (#3613),
  // and it's answered after the same lookup, exactly as an unknown id, so the answer doesn't say it exists (#3843).
  const foreign = shells.isAnothers(ws, agentId);
  try {
    const info = await findAgentAcrossProjects(agentId);
    // Quick agents have no durable config; their running registration carries
    // the same project/provider identity used by the main-process stop path.
    const registration = agentRegistry.get(agentId);
    const shellCwd = ptyManager.getShellCwd(agentId);
    const projectPath = foreign ? undefined : info?.project.path || registration?.projectPath || shellCwd;
    if (!projectPath) return sendWsError(ws, 'agent_not_found');
    // The lookup awaited: the controller may have lost its access, or the shell another controller's, meanwhile.
    if (!controlStillAllowed(ws) || shells.isAnothers(ws, agentId)) return sendWsError(ws, 'authorization_revoked');
    // Checked again inside the stop, after its own awaits and just before it acts (#3613).
    await stopAgentForAnnex(agentId, projectPath, registration?.orchestrator || info?.config.orchestrator, shellCwd !== undefined, controlFence(ws));
    safeSend(ws, JSON.stringify({ type: 'agent:kill:ack', payload: { agentId } }));
  } catch (err) {
    // telemetry-exempt: logged by logFailure and sent to the controller as a ws error.
    logFailure('core:annex', 'Failed to stop remote agent', err, { agentId });
    sendWsError(ws, err instanceof Error ? err.message : 'stop_failed');
  }
}

// WS-based agent wake (mirrors HTTP handler)
export async function handleWakeAgentWs(
  ws: WebSocket,
  agentId: string,
  options: { resume?: boolean; mission?: string; model?: string },
): Promise<void> {
  const agentInfo = await findAgentAcrossProjects(agentId);
  if (!agentInfo) return sendWsError(ws, 'agent_not_found');
  // The lookup awaited: nothing wakes for a controller that lost its access meanwhile (#3613).
  if (!controlStillAllowed(ws)) return sendWsError(ws, 'authorization_revoked');
  if (isAgentRunning(agentId)) return sendWsError(ws, 'agent_already_running');

  // Guard: clean up stale registry entry from crashed spawn
  const existingRegistration = agentRegistry.get(agentId);
  if (existingRegistration) {
    appLog('core:annex', 'warn', 'Stale agent registration found during WS wake — cleaning up before respawn', {
      meta: { agentId, existingRegistration: { projectPath: existingRegistration.projectPath, runtime: existingRegistration.runtime } },
    });
    agentRegistry.untrack(agentId);
  }

  const { config, project } = agentInfo;
  const agentModel = options.model || config.model;
  const cwd = config.worktreePath || project.path;

  appLog('core:annex', 'info', 'Waking durable agent (WS)', {
    meta: {
      agentId,
      agentName: config.name,
      projectId: project.id,
      cwd,
      model: agentModel || 'default',
      orchestrator: config.orchestrator || 'default',
      resume: options.resume,
    },
  });

  try {
    await spawnAgent({
      agentId: config.id, projectPath: project.path, cwd,
      kind: 'durable', model: agentModel, mission: options.mission,
      orchestrator: config.orchestrator, freeAgentMode: config.freeAgentMode,
      resume: !!options.resume && !!config.lastSessionId,
      sessionId: options.resume ? config.lastSessionId : undefined,
      // Checked again inside the spawn, after its own awaits and just before the runtime is created (#3613).
      beforeCreate: controlFence(ws),
    });

    appLog('core:annex', 'info', 'Agent spawn completed successfully (WS)', {
      meta: { agentId, agentName: config.name },
    });

    noteAgentActivity(config.id);
    broadcastAndBuffer('agent:woken', { agentId: config.id, source: 'annex-v2' });

    // Wait for the agent to be registered as running before refreshing the
    // snapshot.  Matches the HTTP handler pattern — without this, the snapshot
    // arrives before the agent is registered, causing controllers to see
    // agents stuck in "sleeping" state.
    await waitForAgentRunning(config.id);
    broadcastSnapshotRefresh();
    safeSend(ws, JSON.stringify({ type: 'agent:wake:ack', payload: { agentId: config.id, status: 'starting' } }));
  } catch (err) {
    // telemetry-exempt: logged by logFailure and sent to the controller as a ws error.
    logFailure('core:annex', 'Failed to wake agent (WS)', err, { agentId, agentName: config.name }, 'error');
    sendWsError(ws, 'wake_failed');
  }
}
