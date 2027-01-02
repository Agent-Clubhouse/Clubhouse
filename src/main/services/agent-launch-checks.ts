/** What a start checks or prepares whichever runtime it ends in: the Dispatcher's switch, saved settings that can't be trusted, the Clubhouse MCP bridge, and a helper's access ceiling. */
import { accessFromLaunch, accessFromLegacy, legacyLaunchFor, type AccessLevel } from '../../shared/agent-access';
import { isDisposedAgent } from '../../shared/agent-helpers';
import { type ExecutionPolicy, helperExecutionPolicy } from '../../shared/execution-policy';
import type { AgentRuntimeMode } from '../../shared/chat';
import { IPC } from '../../shared/ipc-channels';
import {
  type AgentAccessLevel, type AgentLaunchAccess, effectiveHelperRequestedAccess, type HelperLaunch, isLowerAccess, launchAccessFor,
  lowerFiveLevel, providerAccessLevel, rankHelperLaunch,
} from '../../shared/orchestration-policy';
import type { DurableAgentConfig } from '../../shared/types';
import { tagError } from '../telemetry/facade';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { noteAgentAwake } from './agent-display-state';
import { forgetLastSleepReason } from './agent-runtime/last-sleep-reason';
import { agentRegistry } from './agent-registry';
import { resolveLaunchRuntimePreference } from './agent-runtime/launch-runtime-preference';
import type { SpawnAgentParams } from './agent-spawn-request';
import { publishAppEvent } from './app-event-bus';
import { isChatEnabled, type ResolvedRuntimeMode } from './chat-runtime-settings';
import { waitReady as waitMcpBridgeReady } from './clubhouse-mcp/bridge-server';
import { isDispatcherPath } from './dispatcher/dispatcher-paths';
import { dispatcherEnablement } from './dispatcher/dispatcher-settings';
import { findParent } from './helper-index';
import {
  type HeldPolicy, type OrchestratorAtGrant, orchestratorAtGrant, policyAtLevel, savedLimits, stoppedOrchestratorLimits,
  strictestPolicy,
} from './helper-granted-level';
import { logFailure } from './log-failure';
import { appLog } from './log-service';
import { ensureMcpBridge } from './mcp-bridge-starter';
import { resolveHelperLaunchSettings } from './orchestration-policy';

export const UNVERIFIED_POLICY = 'Cannot verify the saved execution policy. Open this agent’s Settings and choose Restore saved backup, or repair .clubhouse/agents.json before starting it.';

/** Logs why the saved execution settings couldn't be trusted, and returns the refusal to throw. */
export function unverifiedPolicyError(agentId: string, what: string, err: unknown): Error {
  logFailure('core:agent', what, err, { agentId }, 'error');
  return tagError(new Error(UNVERIFIED_POLICY), 'preflight_failed');
}

/** Why a helper didn't start: without the bridge it couldn't report to its parent (#2610). */
export function helperMcpError(err: unknown): Error {
  const detail = err instanceof Error ? err.message : String(err);
  return tagError(new Error(`This helper needs Clubhouse MCP to report to its orchestrator, and it couldn't be set up: ${detail}`), 'preflight_failed');
}

/**
 * The bridge always runs; this retries one that failed to start at app start.
 * A helper can't start without it (#2610).
 */
export async function prepareMcpBridge(config: DurableAgentConfig | null | undefined): Promise<void> {
  ensureMcpBridge();
  if (!config?.parentAgentId) return;
  await waitMcpBridgeReady().catch((err: unknown) => { throw helperMcpError(err); });
}

/** How far a helper may go on this start, and what to remember of it. */
export interface HelperCeiling {
  ceiling: AgentAccessLevel;
  ceilingAccess: AccessLevel;
  grant?: OrchestratorAtGrant;
  heldPolicy?: ExecutionPolicy;
}

/** The policy an orchestrator that is a helper would start with now; nothing if its own would be refused. */
function wouldStartWith(own: ExecutionPolicy | undefined, inherited: ExecutionPolicy | undefined, ceiling: AccessLevel): ExecutionPolicy | undefined {
  try {
    return helperExecutionPolicy(own ?? {}, inherited, ceiling);
  } catch {
    // telemetry-exempt: a refused start is the answer, and that start reports it.
    return undefined;
  }
}

interface ResolvedCeiling {
  cap: Pick<HelperLaunch, 'freeAgentMode' | 'permissionMode' | 'level'>;
  ceilingAccess: AccessLevel;
  grant?: OrchestratorAtGrant;
  held: HeldPolicy;
  /** No usable limit somewhere up the chain. */
  gap: boolean;
}

/** The level a start ends up at under its ceiling, as the launch path works it out: a lowered legacy pair lowers it too. */
function startLevel(
  providerId: string,
  asked: AgentLaunchAccess,
  level: AccessLevel,
  { cap, ceilingAccess }: Pick<ResolvedCeiling, 'cap' | 'ceilingAccess'>,
): AccessLevel {
  const at = lowerFiveLevel(level, ceilingAccess);
  return isLowerAccess(cap.level, providerAccessLevel(providerId, asked))
    ? lowerFiveLevel(at, accessFromLegacy(cap.freeAgentMode, cap.permissionMode))
    : at;
}

/** What a helper's orchestrator allows it now. `below` is the helpers already walked up from. */
async function helperCeiling(
  projectPath: string,
  agentId: string,
  helper: DurableAgentConfig & { parentAgentId: string },
  providerId: string,
  below: readonly string[],
): Promise<ResolvedCeiling> {
  let grant: OrchestratorAtGrant | undefined;
  let held: HeldPolicy = {};
  let gap = false;
  try {
    const parent = await findParent(projectPath, helper);
    if (!parent) throw new Error('Orchestrator not found');
    const resolved = await resolveHelperLaunchSettings(parent.projectPath, helper.parentAgentId, {
      helperProvider: providerId,
      countsAs: async (saved, running) => {
        if (running) {
          grant = orchestratorAtGrant(saved, agentRegistry.get(helper.parentAgentId)?.launchCap ?? running, parent.projectPath);
          // A running orchestrator hands down what it runs with, whatever the level.
          held = { policy: grant.parentPolicy, granted: grant.parentPolicy, stillSaved: grant.parentPolicy };
          return running;
        }
        // A deleted orchestrator can't start again, so nothing would renew or lower its record.
        const record = isDisposedAgent(saved) ? undefined : stoppedOrchestratorLimits(agentId, saved, parent.projectPath);
        const now = savedLimits(saved, parent.projectPath);
        // With no usable record: Ask first at most, and still no looser than what is saved.
        const atMost = lowerFiveLevel('ask', now.level);
        const unrecorded = { ...legacyLaunchFor(atMost), access: atMost };
        const launch = record?.launch ?? unrecorded;
        gap = !record;
        held = { policy: record ? record.policy : now.own, granted: record?.granted };
        if (!saved.parentAgentId) {
          held.stillSaved = record && now.own;
          return launch;
        }
        // The stopped orchestrator is a helper too: what its own orchestrator allows it now holds this one.
        const walked = [...below, agentId];
        if (walked.includes(saved.parentAgentId)) {
          gap = true;
          return unrecorded;
        }
        const ownProvider = saved.orchestrator ?? providerId;
        // By the id asked for: that, not whatever a lookup returns, is what the loop check has to have seen.
        const above = await helperCeiling(parent.projectPath, helper.parentAgentId,
          { ...saved, parentAgentId: saved.parentAgentId }, ownProvider, walked);
        gap ||= above.gap;
        // Where this orchestrator would itself start now.
        const startsAt = startLevel(ownProvider, legacyLaunchFor(now.level), now.level, above);
        held = {
          policy: strictestPolicy(held.policy, policyAtLevel(above.held, startsAt)),
          granted: held.granted,
          // From what the link above has saved now, never from what was recorded from it.
          stillSaved: gap ? undefined : wouldStartWith(now.own, above.held.stillSaved, above.ceilingAccess),
        };
        const access = lowerFiveLevel(accessFromLaunch(launch), startsAt);
        return { ...legacyLaunchFor(access), access };
      },
    });
    const cap = rankHelperLaunch(resolved, effectiveHelperRequestedAccess(helper), providerId);
    // The five-level ceiling (#3000): the orchestrator's live level, lowered to the helper's effective access ceiling (#5260).
    return { cap, ceilingAccess: cap.access, grant, held, gap };
  } catch (err) {
    // telemetry-exempt: fails safe to standard and is logged; the spawn goes on.
    logFailure('core:orchestration', 'Could not resolve a helper\'s ceiling; starting it at standard', err, { agentId, orchestratorId: helper.parentAgentId });
    // Only what the level itself allows: nothing here vouches for a looser value.
    return { cap: { ...launchAccessFor('standard'), level: 'standard' }, ceilingAccess: 'ask', held: { policy: held.policy }, gap: true };
  }
}

/**
 * The launch access a helper may start with: `asked` (what the caller passed,
 * or the project's free-agent setting filled in for it), lowered to its
 * orchestrator's ceiling and the access start_helper asked for, ranked for
 * the CLI it really runs. Only ever lowers: a caller asking for less keeps it.
 *
 * Every wake goes through here, not only wake_helper: the sidebar, the
 * sleeping-agent view, the Helpers card, review, the plugin API and resume
 * pass no permission mode, so without this a helper started at Auto would
 * come back at the project's setting (possibly skip-all).
 *
 * The ceiling is the orchestrator's live level, read from the orchestrator's
 * own project, which may not be the helper's (#2513). An orchestrator that
 * isn't running counts as the level this helper was last started at under it
 * (#6894, helper-granted-level.ts), so a wake or resume keeps the helper's
 * level. With no such record it counts as Ask first at most, and no looser
 * than what is saved on it; one that can't be found or read counts as standard. A user can raise a chat helper afterwards from the
 * chat level menu (setUserLaunchAccess); a terminal (PTY) helper has no such
 * path and stays at its cap until it is restarted.
 *
 * `grant` is set when the orchestrator is running, for the caller to save with
 * the level the helper starts at. `heldPolicy` is the orchestrator's sandbox
 * and approval policy the helper starts under, running or not; for a stopped
 * one, measured against `level`, the level the caller means to start at.
 */
export async function capHelperLaunch(
  projectPath: string,
  agentId: string,
  helper: DurableAgentConfig & { parentAgentId: string },
  providerId: string,
  asked: AgentLaunchAccess,
  level?: AccessLevel,
): Promise<AgentLaunchAccess & HelperCeiling> {
  const { cap, ceilingAccess, grant, held } = await helperCeiling(projectPath, agentId, helper, providerId, []);
  const askedLevel = providerAccessLevel(providerId, asked);
  const lowered = isLowerAccess(cap.level, askedLevel);
  const heldPolicy = policyAtLevel(held, startLevel(providerId, asked, level ?? ceilingAccess, { cap, ceilingAccess }));
  const seen = { ...(grant && { grant }), ...(heldPolicy && { heldPolicy }) };
  if (!lowered) return { ...asked, ...seen, ceiling: cap.level, ceilingAccess };
  appLog('core:orchestration', 'info', 'Lowered a helper\'s launch access to its orchestrator\'s ceiling', {
    meta: { agentId, orchestratorId: helper.parentAgentId, asked: askedLevel, level: cap.level },
  });
  return { freeAgentMode: cap.freeAgentMode, permissionMode: cap.permissionMode, ...seen, ceiling: cap.level, ceilingAccess };
}

/** The agent is up: tell windows, and the app event bus (#2950). */
export function announceAwake(agentId: string): void {
  noteAgentAwake(agentId);
  // Awake: an earlier sleep's reason no longer says why it isn't running (#5506).
  forgetLastSleepReason(agentId);
  broadcastToAllWindows(IPC.AGENT.AGENT_AWOKE, agentId);
  publishAppEvent({ type: 'agent.awake', agentId });
}

/**
 * The Dispatcher starts only while it is on. Every way of starting one comes
 * through here, so a wake from a view, a phone, a tool or an update resume is
 * refused alike.
 */
export function assertDispatcherCanStart({ kind, projectPath }: SpawnAgentParams): void {
  if (kind !== 'durable' || !isDispatcherPath(projectPath)) return;
  if (dispatcherEnablement().enabled) return;
  throw tagError(new Error('The Dispatcher is turned off.'), 'preflight_failed');
}

/** The launch plan's Chat / CLI preference for a start on this CLI (#5462). */
export function runtimePreference(providerId: string, agentOverride: AgentRuntimeMode | undefined): ResolvedRuntimeMode {
  // With no CLI named yet, the plan would take the app default's saved mode and driver.
  if (!providerId) return { mode: isChatEnabled() ? agentOverride ?? 'chat' : 'terminal' };
  return resolveLaunchRuntimePreference(providerId, agentOverride);
}
