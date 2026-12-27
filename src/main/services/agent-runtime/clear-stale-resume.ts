import { getDurableConfig, updateSessionId } from '../agent-config';
import { appLog } from '../log-service';
import { broadcastToAllWindows } from '../../util/ipc-broadcast';
import { IPC } from '../../../shared/ipc-channels';

/** Why a resume is given up on: the CLI said the session is gone, or the CLI quit right away. */
export type StaleResumeReason = 'not_found' | 'exited_early';

const NOTICE: Record<StaleResumeReason, string> = {
  not_found: "Couldn't resume the previous session because it no longer exists. The next wake starts a new session.",
  exited_early: "Couldn't resume the previous session. The next wake starts a new session; the old one is still listed under Sessions.",
};

/**
 * Clear the agent's resume id after resuming `failedSessionId` failed, and
 * tell the user. Leaves the config alone when the id has moved on since
 * (another run saved a newer one). The session history entry is kept.
 * Returns whether it cleared anything.
 */
export async function clearStaleResume(
  projectPath: string,
  agentId: string,
  failedSessionId: string,
  reason: StaleResumeReason,
): Promise<boolean> {
  const config = await getDurableConfig(projectPath, agentId);
  if (!config || config.lastSessionId !== failedSessionId) return false;
  await updateSessionId(projectPath, agentId, null);
  appLog('core:agent', 'warn', 'Cleared resume id after a failed resume', {
    meta: { agentId, sessionId: failedSessionId, reason },
  });
  broadcastToAllWindows(IPC.CHAT.RUNTIME_NOTICE, agentId, {
    level: 'warn',
    code: reason === 'not_found' ? 'resume_session_missing' : 'resume_failed',
    message: NOTICE[reason],
  });
  return true;
}
