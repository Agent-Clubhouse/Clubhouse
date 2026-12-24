/** What ties a helper to its orchestrator: the start it was given, its hand-off, and moving it to another one. */
import * as path from 'path';
import { isDisposedAgent, parentLinkError } from '../../shared/agent-helpers';
import type { HelperContextStatus, HelperRouting } from '../../shared/helper-routing';
import type { HelperRequestedAccess } from '../../shared/orchestration-policy';
import type { ScribeRun } from '../../shared/scribe';
import { DurableAgentConfig, HELPER_HANDOFF_HOWS, HelperHandoff, HelperHandoffHow, OrchestratorId } from '../../shared/types';
import { cloneAgent, readAgentsEntry, writeAgents } from './agent-config-store';
import { execGitFileAsync } from './agent-git';
import { isSameProject } from './agent-ids';
import { LANDING_COMMIT_PATTERN, SHA_PATTERN } from './agent-loss-checks';
import { forgetCliState, setOrDrop } from './agent-record-update';
import { asAgentActivity, noteProviderSelection } from './agent-transition';
import { pathExists } from './fs-utils';

/** Parameters for atomically reassigning a helper's managing orchestrator (#5888). */
export interface TransferHelperParentParams {
  expectedParentId: string;
  newParentId: string;
  /** The new manager's project path; stored as `parentProjectPath` only when it differs from the helper's project. */
  newParentProjectPath: string;
  /** Optional predicate run under `withAgentActivity` right before committing; return a refusal reason to abort. */
  guard?: (agent: Readonly<DurableAgentConfig>) => string | null;
}

/**
 * Atomically reassign a helper's managing orchestrator (`parentAgentId` and
 * `parentProjectPath`) without touching its worktree, branch, session or files
 * (#5888). Serialized under `withAgentActivity` so concurrent config edits,
 * wakes or disposals cannot interleave.
 */
async function transferHelperParentGuardedInner(
  projectPath: string,
  helperId: string,
  params: TransferHelperParentParams,
): Promise<DurableAgentConfig> {
  const { expectedParentId, newParentId, newParentProjectPath, guard } = params;
  const sameProject = await isSameProject(projectPath, newParentProjectPath);
  const { agents, agentsById } = await readAgentsEntry(projectPath);
  const agent = agentsById.get(helperId);
  if (!agent) throw new Error('Helper not found');
  if (isDisposedAgent(agent)) throw new Error('A disposed helper cannot be transferred');
  if (!agent.parentAgentId) throw new Error('Only helper agents can be transferred');
  if (agent.scribe === true) throw new Error('A Scribe helper cannot be transferred');
  if (agent.controllerHelper === true) throw new Error('A Dispatcher controller helper cannot be transferred');
  if (agent.parentAgentId !== expectedParentId) {
    throw new Error('Helper ownership changed while preparing the transfer');
  }
  if (agent.creation?.state === 'creating') {
    throw new Error('A helper that is still being created cannot be transferred');
  }
  if (agent.creation?.state === 'failed') {
    throw new Error('A helper that failed to create cannot be transferred');
  }
  if (newParentId === helperId) {
    throw new Error('A helper cannot be its own parent');
  }
  if (sameProject) {
    const error = parentLinkError(agents, helperId, newParentId);
    if (error) throw new Error(error);
    if (isDisposedAgent(agentsById.get(newParentId))) {
      throw new Error('A disposed agent cannot manage helpers');
    }
  }
  if (guard) {
    const refusal = guard(agent);
    if (refusal) throw new Error(refusal);
  }
  agent.parentAgentId = newParentId;
  if (sameProject) delete agent.parentProjectPath;
  else agent.parentProjectPath = newParentProjectPath;
  await writeAgents(projectPath, agents);
  return cloneAgent(agent);
}

/**
 * Record how a helper's parent took its work (#2229, #5883). Only a live helper
 * of `parentAgentId` can be handed off. Automatically captures the helper
 * worktree's current HEAD SHA when readable and stores an optional validated
 * `landingCommit` hint. The hand-off record alone is never disposal proof.
 * Returns the stored record. Never disposes.
 */
export async function setHelperHandoff(
  projectPath: string,
  helperId: string,
  parentAgentId: string,
  handoff: { how: HelperHandoffHow; note: string; landingCommit?: string },
): Promise<HelperHandoff> {
  if (!HELPER_HANDOFF_HOWS.includes(handoff.how)) throw new Error(`Unknown handoff: ${String(handoff.how)}`);
  let landingCommit: string | undefined;
  if (handoff.landingCommit !== undefined) {
    const trimmed = handoff.landingCommit.trim();
    if (!LANDING_COMMIT_PATTERN.test(trimmed)) {
      throw new Error('Invalid landingCommit: must be a 7-64 character hex commit SHA');
    }
    landingCommit = trimmed.toLowerCase();
  }
  const { agents, agentsById } = await readAgentsEntry(projectPath);
  const helper = agentsById.get(helperId);
  if (!helper || helper.parentAgentId !== parentAgentId) throw new Error('Not a helper of this agent');
  if (isDisposedAgent(helper)) throw new Error(`${helper.name} was already deleted`);
  let headSha: string | undefined;
  const wt = helper.worktreePath;
  if (wt && await pathExists(path.join(wt, '.git'))) {
    try {
      const sha = (await execGitFileAsync(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], wt)).trim();
      if (SHA_PATTERN.test(sha)) headSha = sha.toLowerCase();
    } catch {
      // telemetry-exempt: HEAD SHA capture at hand-off is advisory and must never fail hand_off
    }
  }
  const record: HelperHandoff = {
    how: handoff.how,
    note: handoff.note,
    at: new Date().toISOString(),
    ...(headSha ? { headSha } : {}),
    ...(landingCommit ? { landingCommit } : {}),
  };
  helper.handoff = record;
  await writeAgents(projectPath, agents);
  return record;
}

/** Serialized precondition checked under withAgentActivity before setHelperStartFields writes (#5260). */
export interface HelperStartFieldsGuard {
  /** Require `agent.parentAgentId === parentAgentId` and not disposed; otherwise skip the mutation. */
  parentAgentId?: string;
  /** Require `agent.pendingTask ?? null` to equal this exact value before mutating. */
  expectedPendingTask?: string | null;
  /** Require an additional predicate against the live record under withAgentActivity. */
  match?: (agent: Readonly<DurableAgentConfig>) => boolean;
}

/** What start_helper keeps on a helper (#2227). null clears a field; undefined leaves it. */
export interface HelperStartFields {
  pendingTask?: string | null;
  requestedAccess?: HelperRequestedAccess | null;
  /** What became of a context choice at the start, recorded on the helper's `routing`. */
  routingContext?: HelperContextStatus;
  /** A Scribe's changed watch list, brief or end time. */
  scribeRun?: ScribeRun;
  /**
   * Auto re-routing on wake: switches an Auto helper's CLI/model/effort and
   * saves the new routing decision while keeping its worktree, branch and identity.
   * When the CLI changes, clears the previous CLI's resume session id and context choice.
   */
  reroute?: {
    orchestrator: OrchestratorId;
    model: string | null;
    effort: string | null;
    routing: HelperRouting;
  };
  /** Optional serialized precondition checked under withAgentActivity before writing (#5260). */
  guard?: HelperStartFieldsGuard;
}

/**
 * Record or clear the start_helper fields of a helper (#2227): the task it
 * has yet to receive and the access start asked for. A person's explicit Access
 * edit in updateDurableConfig also keeps requestedAccess in sync (#5260). A
 * missing agent or failed guard is a no-op returning false.
 */
async function setHelperStartFieldsInner(projectPath: string, agentId: string, fields: HelperStartFields): Promise<boolean> {
  const { agents, agentsById } = await readAgentsEntry(projectPath);
  const existing = agentsById.get(agentId);
  if (!existing) return false;
  const { guard } = fields;
  if (guard?.parentAgentId !== undefined && (existing.parentAgentId !== guard.parentAgentId || isDisposedAgent(existing))) return false;
  if (guard?.expectedPendingTask !== undefined && (existing.pendingTask ?? null) !== guard.expectedPendingTask) return false;
  if (guard?.match && !guard.match(existing)) return false;
  const agent = fields.reroute ? cloneAgent(existing) : existing;
  const nextAgents = fields.reroute ? agents.map((entry) => (entry === existing ? agent : entry)) : agents;
  const before = `${agent.pendingTask ?? ''}\0${agent.requestedAccess ?? ''}\0${agent.routing?.context.status ?? ''}`;
  if (fields.scribeRun) agent.scribeRun = structuredClone(fields.scribeRun);
  if (fields.pendingTask !== undefined) setOrDrop(agent, 'pendingTask', fields.pendingTask);
  if (fields.requestedAccess !== undefined) setOrDrop(agent, 'requestedAccess', fields.requestedAccess);
  let reroutedCli: OrchestratorId | undefined;
  if (fields.reroute) {
    const { orchestrator, model, effort, routing } = fields.reroute;
    if (orchestrator !== agent.orchestrator) {
      forgetCliState(agent, agent.orchestrator);
      agent.orchestrator = orchestrator;
      reroutedCli = orchestrator;
    }
    setOrDrop(agent, 'model', model !== 'default' && model);
    setOrDrop(agent, 'effort', effort);
    agent.routing = structuredClone(routing);
  }
  if (fields.routingContext && agent.routing) agent.routing = { ...agent.routing, context: { status: fields.routingContext } };
  if (!fields.reroute && !fields.scribeRun && `${agent.pendingTask ?? ''}\0${agent.requestedAccess ?? ''}\0${agent.routing?.context.status ?? ''}` === before) return true;
  await writeAgents(projectPath, nextAgents);
  if (reroutedCli) noteProviderSelection(agentId, reroutedCli);
  return true;
}
export const setHelperStartFields = asAgentActivity(setHelperStartFieldsInner);
export const transferHelperParent = asAgentActivity(transferHelperParentGuardedInner);
