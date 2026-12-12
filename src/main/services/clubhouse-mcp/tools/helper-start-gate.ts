import * as path from 'path';
import { resolveOrchestrationPolicy, type OrchestrationControl } from '../../../../shared/orchestration-policy';
import { peekCachedDurableConfig, type AgentConfigWritePrecondition } from '../../agent-config';
import { getAgentGrantChanges, getAgentGrantRevision } from '../../agent-grants-store';
import { agentRegistry } from '../../agent-registry';
import { callApprovalVersion } from '../../grant-requests';
import { getOrchestrationPolicy, withAgentLock } from '../../orchestration-policy';
import { isDispatcherAgent } from '../dispatcher-gate';
import { callerGrants, decideGrant } from '../grant-check';
import { isOrchestrationEnabled, orchestrationControl } from '../orchestration-gate';

export type StartGateOutcome<T> =
  | { kind: 'created'; value: T }
  /** Orchestration is off for the orchestrator now, or it stopped: no helper record was accepted. */
  | { kind: 'off' }
  /** The approval setting asks first now, and this start has no approval: no helper record was accepted. */
  | { kind: 'ask'; control: OrchestrationControl }
  /** The Dispatcher's "agent.create on my helpers" is Off: no helper record was accepted. */
  | { kind: 'denied' }
  /** The Dispatcher's permissions changed after a person approved this start: no helper record was accepted. */
  | { kind: 'changed' };

type StartRefusal = Exclude<StartGateOutcome<never>, { kind: 'created' }>;

/**
 * What a person's approval of a Dispatcher start is bound to: the
 * Dispatcher's one-time-approval version (bumped on every grant change) and
 * its grant revision (new on every saved change), as they were when the
 * request was raised. Held in main with the request; never from tool input.
 */
export interface StartApprovalBinding { version: number; revision: string }
export function startApprovalBinding(agentId: string): StartApprovalBinding {
  return { version: callApprovalVersion(agentId), revision: getAgentGrantRevision(agentId) };
}

const RANK = { refuse: 0, ask: 1, allow: 2 } as const;
type RowOutcome = keyof typeof RANK;
const isHelperCreateRow = (g: { action: string; target: { kind: string } }) => g.action === 'agent.create' && g.target.kind === 'my_helpers';

/**
 * The Dispatcher's "agent.create on my helpers" (#4868), as strict as the
 * existing grant decision or its own row, whichever is stricter. Only ever
 * adds a restriction:
 * - decideGrant (evaluateGrant, unchanged) is evaluated first and a refusal
 *   there refuses here. The row never raises it.
 * - The row is then read as it shows. The Dispatcher's default
 *   "agent.create on any project" Allow also covers a helper target, and
 *   evaluateGrant takes any covering Allow, so the row's own Ask first or Off
 *   is applied here. Ask first on the row lowers an allow to ask.
 * - No row is Off only when a person's or template's saved change turned it
 *   off. With no such change (an older or legacy set of defaults without the
 *   row), the decision is decideGrant's, as before.
 * Tool-level checks (checkToolGrant on the call's project) and the host and
 * orchestration gates run as before, apart from this.
 */
export function dispatcherHelperCreate(agentId: string): RowOutcome {
  const base = decideGrant(agentId, 'agent.create', { kind: 'agent', relations: ['my_helper'] }).outcome;
  if (base === 'refuse') return 'refuse';
  const rows = callerGrants(agentId).filter(isHelperCreateRow);
  let row: RowOutcome;
  if (rows.length > 0) row = rows.some((g) => g.mode === 'allow') ? 'allow' : 'ask';
  else {
    const saved = getAgentGrantChanges(agentId);
    const savedOff = [...(saved?.changes ?? []), ...(saved?.template ?? [])].some((c) => isHelperCreateRow(c) && c.mode === 'off');
    row = savedOff ? 'refuse' : base;
  }
  return RANK[row] < RANK[base] ? row : base;
}

/**
 * The Dispatcher row's say on one start, synchronously. Off refuses. Ask
 * first needs a person's approval of this start, bound to the permissions as
 * they were when it was asked: any grant change since (a new version or
 * revision) refuses, so the agent asks again. Allow adds nothing.
 */
function dispatcherRowRefusal(agentId: string, approved: boolean, binding: StartApprovalBinding | undefined): StartRefusal | undefined {
  const row = dispatcherHelperCreate(agentId);
  if (row === 'refuse') return { kind: 'denied' };
  if (row === 'allow') return undefined;
  if (!approved) return { kind: 'ask', control: 'ask-before-start' };
  const now = startApprovalBinding(agentId);
  if (!binding || binding.version !== now.version || binding.revision !== now.revision) return { kind: 'changed' };
  return undefined;
}

/** The admission fence refused the helper's first record. Thrown inside writeAgents before the record enters the cache. */
export class StartAdmissionRefused extends Error {
  constructor(readonly outcome: StartRefusal) {
    super(`helper start refused at admission: ${outcome.kind}`);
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
function admissionRefusal(homePath: string, orchestratorId: string, approvedIn: string | undefined, binding: StartApprovalBinding | undefined): StartAdmissionRefused | undefined {
  const dispatcher = isDispatcherAgent(orchestratorId);
  if (dispatcher) {
    const row = dispatcherRowRefusal(orchestratorId, approvedIn !== undefined, binding);
    if (row) return new StartAdmissionRefused(row);
  }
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
export function startAdmissionFence(homePath: string, orchestratorId: string, approvedIn: string | undefined, binding?: StartApprovalBinding): AgentConfigWritePrecondition {
  let admitted = false;
  return {
    check: () => {
      if (admitted) return;
      const refusal = admissionRefusal(homePath, orchestratorId, approvedIn, binding);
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
 * or the orchestrator stopping, refuses either way. For the Dispatcher,
 * its own "agent.create on my helpers" row is checked at both points too.
 */
export async function createUnderCurrentPolicy<T>(
  homePath: string, orchestratorId: string, approvedIn: string | undefined, binding: StartApprovalBinding | undefined,
  create: (fence: AgentConfigWritePrecondition) => Promise<T>,
): Promise<StartGateOutcome<T>> {
  const early = await withAgentLock(homePath, orchestratorId, async (): Promise<StartGateOutcome<T> | undefined> => {
    const current = await getOrchestrationPolicy(homePath, orchestratorId);
    const dispatcher = isDispatcherAgent(orchestratorId);
    if (!dispatcher && (!current?.orchestrate || !isOrchestrationEnabled(orchestratorId))) return { kind: 'off' };
    const row = dispatcher ? dispatcherRowRefusal(orchestratorId, approvedIn !== undefined, binding) : undefined;
    if (row) return row;
    if (approvedIn === undefined && current && current.control !== 'hands-off') return { kind: 'ask', control: current.control };
    return undefined;
  });
  if (early) return early;
  try {
    return { kind: 'created', value: await create(startAdmissionFence(homePath, orchestratorId, approvedIn, binding)) };
  } catch (err) {
    if (err instanceof StartAdmissionRefused) return err.outcome;
    throw err;
  }
}
