import * as path from 'path';
import { resolveOrchestrationPolicy, type OrchestrationControl } from '../../../../shared/orchestration-policy';
import { peekCachedDurableConfig, type AgentConfigWritePrecondition } from '../../agent-config';
import { agentRegistry } from '../../agent-registry';
import { getOrchestrationPolicy, withAgentLock } from '../../orchestration-policy';
import { isDispatcherAgent } from '../dispatcher-gate';
import { isOrchestrationEnabled, orchestrationControl } from '../orchestration-gate';

export type StartGateOutcome<T> =
  | { kind: 'created'; value: T }
  /** Orchestration is off for the orchestrator now, or it stopped: no helper record was accepted. */
  | { kind: 'off' }
  /** The approval setting asks first now, and this start has no approval: no helper record was accepted. */
  | { kind: 'ask'; control: OrchestrationControl };

/** The admission fence refused the helper's first record. Thrown inside writeAgents before the record enters the cache. */
export class StartAdmissionRefused extends Error {
  constructor(readonly outcome: { kind: 'off' } | { kind: 'ask'; control: OrchestrationControl }) {
    super(outcome.kind === 'off' ? 'orchestration is off for its orchestrator.' : 'the approval setting asks first now.');
    this.name = 'StartAdmissionRefused';
  }
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string) => {
    const resolved = path.resolve(p);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return norm(a) === norm(b);
}

/**
 * Whether the start may make its first record now. Synchronous, so nothing
 * runs between this read and the record's acceptance into the agent cache.
 * It reads what the writers commit to without awaiting:
 * - the orchestration gate and the registry, which agentRegistry.untrack (a
 *   stop) and setOrchestrationPolicy / turnOffOrchestration change
 *   synchronously;
 * - the orchestrator's stored policy in the native agent cache, which
 *   setOrchestrationConfig changes in place on the cached record with no
 *   await after reading it, before the gate's own control is updated
 *   (applyGate runs after the write). When that cache isn't loaded, the
 *   gate's control stands in.
 * An approved start answers one request in the orchestrator's live project:
 * any approval setting lets it run, but only while the orchestrator is still
 * live in that project.
 */
function admissionRefusal(homePath: string, orchestratorId: string, approvedIn: string | undefined): StartAdmissionRefused | undefined {
  const dispatcher = isDispatcherAgent(orchestratorId);
  const live = agentRegistry.get(orchestratorId);
  if (!dispatcher && (!live || !isOrchestrationEnabled(orchestratorId))) return new StartAdmissionRefused({ kind: 'off' });
  if (approvedIn !== undefined && (!live || !samePath(live.projectPath, approvedIn))) return new StartAdmissionRefused({ kind: 'off' });
  const stored = peekCachedDurableConfig(homePath, orchestratorId);
  const policy = stored ? resolveOrchestrationPolicy(stored.orchestration, { helper: !!stored.parentAgentId }) : undefined;
  if (!dispatcher && policy && !policy.orchestrate) return new StartAdmissionRefused({ kind: 'off' });
  if (approvedIn !== undefined) return undefined;
  const control = policy?.control ?? orchestrationControl(orchestratorId);
  if (control !== undefined && control !== 'hands-off') return new StartAdmissionRefused({ kind: 'ask', control });
  return undefined;
}

/**
 * The fence a helper creation carries into beginDurableCreation as its
 * writePrecondition. Its first check runs inside writeAgents just before the
 * first record enters the cache, with no await in between; a refusal throws
 * there, so no record is accepted. Once admitted, later checks (worktree
 * setup, the ready commit) pass: after the record exists, an orchestrator
 * turned off settles it with its other helpers (turnOffOrchestration's
 * second pass), and a stop leaves it as any helper of a stopped agent.
 */
export function startAdmissionFence(homePath: string, orchestratorId: string, approvedIn: string | undefined): AgentConfigWritePrecondition {
  let admitted = false;
  return {
    check: () => {
      if (admitted) return;
      const refusal = admissionRefusal(homePath, orchestratorId, approvedIn);
      if (refusal) throw refusal;
      admitted = true;
    },
  };
}

/**
 * Create a helper only if the orchestrator's approval setting and
 * orchestration allow it. The decision is read again under the
 * orchestrator's policy lock (so a write in flight lands first), and the
 * lock is released before the creation starts: a slow or stalled creation
 * never holds up policy writes or turning orchestration off. A change after
 * that re-read is caught by the admission fence at the helper's first
 * record. An approved start answered an Ask first setting, so any setting
 * still lets it run; without one it runs only hands-off. Orchestration off,
 * or the orchestrator stopping, refuses either way.
 */
export async function createUnderCurrentPolicy<T>(
  homePath: string, orchestratorId: string, approvedIn: string | undefined,
  create: (fence: AgentConfigWritePrecondition) => Promise<T>,
): Promise<StartGateOutcome<T>> {
  const early = await withAgentLock(homePath, orchestratorId, async (): Promise<StartGateOutcome<T> | undefined> => {
    const current = await getOrchestrationPolicy(homePath, orchestratorId);
    if (!isDispatcherAgent(orchestratorId) && (!current?.orchestrate || !isOrchestrationEnabled(orchestratorId))) return { kind: 'off' };
    if (approvedIn === undefined && current && current.control !== 'hands-off') return { kind: 'ask', control: current.control };
    return undefined;
  });
  if (early) return early;
  try {
    return { kind: 'created', value: await create(startAdmissionFence(homePath, orchestratorId, approvedIn)) };
  } catch (err) {
    if (err instanceof StartAdmissionRefused) return err.outcome;
    throw err;
  }
}
