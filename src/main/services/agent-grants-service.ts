/**
 * An agent's Clubhouse permissions for the settings page (#2971, part of
 * #2921): its default grants from what it is (helper, orchestrator,
 * Dispatcher), a person's changes (agent-grants-store), and the rows to show.
 * A change reaches a running agent at its next call. Only the user's own
 * surfaces call this.
 *
 * The Dispatcher is one identity over two agents (#3036): its chat's id reads
 * and changes the Dispatcher's own grants, the ones every action runs under.
 */

import { applyGrantChanges, hasConnectionRead, carriedGrants, isHelperControlRow, shaped, grantKey, grantRows, isFixedGrant, normalizeGrantChanges, withGrantChange, withoutOwnChanges, withTemplateGrants, type AgentGrantsView, type GrantChange, type TemplateGrant } from '../../shared/agent-grant-changes';
import { controlFromGrantModes, controlGrantModes, defaultGrants, type GrantCallerFacts } from '../../shared/default-grants';
import { resolveOrchestrationPolicy } from '../../shared/orchestration-policy';
import { SCRIBE_ALLOWED_ACTIONS, type Grant, type GrantAction } from '../../shared/agent-grants';
import type { DurableAgentConfig } from '../../shared/types';
import { getDurableConfig } from './agent-config';
import { setOrchestrationPolicy } from './orchestration-policy';
import { dropCallApprovalsFor } from './grant-requests';
import { readAgentGrantChangesForDisplay, getAgentGrantChanges, updateAgentGrantChanges } from './agent-grants-store';
import { isDispatcherAgentId, resolveDispatcherIdentity } from './dispatcher/dispatcher-service';
import { reachRows, type ReachRow } from '../../shared/dispatcher-card-model';
import { agentDisplayInput, type DisplayReceipt, type DisplayValue } from './display-settings';
import { isDisposedAgent } from '../../shared/agent-helpers';
import { recordGrantChange } from './grant-telemetry';

function factsOf(agentId: string, config: DurableAgentConfig) {
  const dispatcher = isDispatcherAgentId(agentId);
  const scribe = !dispatcher && config.scribe === true;
  const helper = !!config.parentAgentId;
  const policy = resolveOrchestrationPolicy(config.orchestration, { helper });
  const orchestrates = dispatcher || (!scribe && policy.orchestrate);
  const crossProject = dispatcher || (orchestrates && policy.crossProjectHelpers);
  return {
    dispatcher,
    ...(scribe && { scribe: true }),
    ...(scribe && config.scribeTargets !== undefined && { scribeTargets: config.scribeTargets }),
    dispatcherConnected: !helper && !scribe && policy.connectToDispatcher,
    helper,
    orchestrates,
    crossProject,
    control: policy.control,
  };
}

/**
 * Starting and disposing helpers belong to the orchestrator's approval setting
 * (#2970): a change to either on this page changes that setting, so the
 * Helpers card, the tools and this page always agree. Which one, or null for
 * any other row. The Dispatcher controller manages its helper grants directly
 * in agent-grants-store rather than via project orchestrator control (#4749).
 */
export function controlRow(change: Pick<GrantChange, 'action' | 'target'>, facts: { dispatcher?: boolean; orchestrates: boolean; crossProject: boolean }): 'create' | 'dispose' | null {
  if (facts.dispatcher || !facts.orchestrates) return null;
  if (change.action === 'agent.create' && change.target.kind === 'project') {
    // Starting helpers anywhere is a row only with cross-project helpers on.
    if (change.target.project === 'own' || (change.target.project === 'any' && facts.crossProject)) return 'create';
  }
  if (change.action === 'agent.dispose' && change.target.kind === 'my_helpers') return 'dispose';
  return null;
}

/** Set the approval setting from one of its rows. Refuses a pair of modes that has no setting. */
async function setControlRow(projectPath: string, agentId: string, row: 'create' | 'dispose', mode: GrantChange['mode'], current: ReturnType<typeof factsOf>['control']): Promise<void> {
  if (mode === 'off') throw new Error('To stop it starting or removing helpers, turn off Let this agent orchestrate.');
  const modes = { ...controlGrantModes(current), [row]: mode };
  const control = controlFromGrantModes(modes);
  if (controlGrantModes(control)[row] !== mode) {
    // Asking before removing helpers always asks before starting them too.
    throw new Error('Removing helpers asks first, which asks before starting them too. Set Delete agents and remove helpers to Allow first.');
  }
  // Through the Helpers page's own path: the agent lock, the audit record, and the refresh.
  const result = await setOrchestrationPolicy(projectPath, agentId, { control });
  if (!result.ok) throw new Error(result.message);
  // A change saved on this row before it followed the setting would win over it: drop it.
  await updateAgentGrantChanges(agentId, (saved) => {
    // Only the person's own: the template's layer stays as it is.
    const changes = saved?.changes.filter((c) => controlRow(c, { orchestrates: true, crossProject: true }) !== row) ?? [];
    return shaped(changes, saved?.template);
  });
}

async function configOf(projectPath: string, agentId: string): Promise<DurableAgentConfig> {
  const config = await getDurableConfig(projectPath, agentId, { forLaunch: true });
  if (!config) throw new Error('Agent not found');
  return config;
}

export function viewOf(agentId: string, config: DurableAgentConfig, projectPath: string): AgentGrantsView {
  const facts = factsOf(agentId, config);
  const saved = getAgentGrantChanges(agentId);
  return {
    rows: grantRows(defaultGrants(facts), saved, facts, readAgentGrantChangesForDisplay(agentId).state === 'ok', projectPath),
    carried: carriedGrants(saved),
    helper: facts.helper,
    dispatcher: facts.dispatcher,
    orchestrates: facts.orchestrates,
  };
}

export async function readAgentGrants(projectPath: string, agentId: string): Promise<AgentGrantsView> {
  ({ projectPath, agentId } = resolveDispatcherIdentity(projectPath, agentId));
  return viewOf(agentId, await configOf(projectPath, agentId), projectPath);
}

/**
 * An agent's grants from facts the caller already has (the Actions module's
 * agent cache, #2960), synchronously: its defaults and saved changes.
 */
export function grantsFromFacts(agentId: string, facts: GrantCallerFacts): Grant[] {
  return applyGrantChanges(defaultGrants(facts), getAgentGrantChanges(agentId), facts);
}

/** Whether an agent holds an action at all (Allow or Ask first), from its saved config, synchronously (#3344). */
export function agentHoldsAction(agentId: string, config: DurableAgentConfig, action: GrantAction): boolean {
  const facts = factsOf(agentId, config);
  const saved = getAgentGrantChanges(agentId);
  const grants = applyGrantChanges(defaultGrants(facts), saved, facts);
  return action === 'connection.read'
    ? hasConnectionRead({ caller: { kind: 'agent', agentId }, grants, saved, verified: readAgentGrantChangesForDisplay(agentId).state === 'ok', ...facts })
    : grants.some(g => g.action === action);
}

/** The grants an agent holds now, defaults and changes together. */
export async function effectiveAgentGrants(projectPath: string, agentId: string): Promise<Grant[]> {
  ({ projectPath, agentId } = resolveDispatcherIdentity(projectPath, agentId));
  const config = await configOf(projectPath, agentId);
  const facts = factsOf(agentId, config);
  return applyGrantChanges(defaultGrants(facts), getAgentGrantChanges(agentId), facts);
}

/** Same grant calculation for passive human reads; no config/store recovery or cache initialization. */
export function effectiveAgentGrantsForInspection(agentId: string, config: DurableAgentConfig): Grant[] {
  const changes = readAgentGrantChangesForDisplay(agentId);
  if (changes.state !== 'ok') throw new Error('Saved grants unavailable.');
  const facts = factsOf(agentId, config);
  return applyGrantChanges(defaultGrants(facts), changes.value, facts);
}

/**
 * Set one action on one target to Off, Ask first or Allow. A change back to
 * the default is dropped, except explicit view choices and an explicit
 * own-connection Ask first. Refused
 * for a fixed row, and for a row a wider row allows, whose own setting would
 * change nothing.
 */
export async function setAgentGrant(projectPath: string, agentId: string, change: Omit<GrantChange, 'by' | 'at'>): Promise<AgentGrantsView> {
  ({ projectPath, agentId } = resolveDispatcherIdentity(projectPath, agentId));
  const checked = normalizeGrantChanges({ changes: [{ action: change?.action, target: change?.target, mode: change?.mode }] })?.changes[0];
  if (!checked) throw new Error('Not a Clubhouse permission: an action, a target, and off, ask or allow');
  const config = await configOf(projectPath, agentId);
  const facts = factsOf(agentId, config);
  if (isFixedGrant(checked, facts)) throw new Error('This permission is always on.');
  if (facts.scribe && checked.mode !== 'off' && !SCRIBE_ALLOWED_ACTIONS.has(checked.action)) {
    throw new Error('Scribes are observe-only and can hold only agent.observe and agent.read permissions.');
  }
  // A one-time approval was given under the old setting: it doesn't outlive a change (#2970).
  dropCallApprovalsFor(agentId);
  const row = controlRow(checked, facts);
  if (row) {
    await setControlRow(projectPath, agentId, row, checked.mode, facts.control);
    recordGrantChange({ agentId, layer: 'control', mode: checked.mode, action: checked.action, target: checked.target });
    return viewOf(agentId, await configOf(projectPath, agentId), projectPath);
  }
  const defaults = defaultGrants(facts);
  const modeBefore = grantRows(defaults, getAgentGrantChanges(agentId), facts, true, projectPath).find((r) => grantKey(r) === grantKey(checked))?.mode ?? 'off';
  await updateAgentGrantChanges(agentId, (current) => {
    const row = grantRows(defaults, current, facts, true, projectPath).find((r) => grantKey(r) === grantKey(checked));
    if (row?.coveredBy) throw new Error('A wider permission for this allows it. Change that one instead.');
    return withGrantChange(current, { ...checked, by: 'user', at: new Date().toISOString() }, defaults);
  });
  if (modeBefore !== checked.mode) recordGrantChange({ agentId, layer: 'own', mode: checked.mode, action: checked.action, target: checked.target });
  return viewOf(agentId, config, projectPath);
}

/** Reset to defaults: clears the person's changes, keeping what its template sets (#2971). */
export async function resetAgentGrants(projectPath: string, agentId: string): Promise<AgentGrantsView> {
  ({ projectPath, agentId } = resolveDispatcherIdentity(projectPath, agentId));
  const config = await configOf(projectPath, agentId);
  dropCallApprovalsFor(agentId);
  const hadOwn = (getAgentGrantChanges(agentId)?.changes.length ?? 0) > 0;
  await updateAgentGrantChanges(agentId, withoutOwnChanges);
  if (hadOwn) recordGrantChange({ agentId, layer: 'own', mode: 'reset' });
  return viewOf(agentId, config, projectPath);
}

/** Limits a template's permissions to what their giver holds now. Reads only, and never waits. */
export type TemplateGrantCap = (grants: readonly TemplateGrant[]) => readonly TemplateGrant[];

/**
 * Write what a template sets (#2971): all of it when an agent is made from
 * the template, only what changed on a push (a null mode takes one away).
 * Only the user's own template edits and creation reach this; the person's
 * own changes stay over it. `cap` can only lower what is saved. It runs as
 * the list is saved, after any change already queued, so a creator's limits
 * are the ones it has then.
 */
export async function applyTemplateGrants(
  agentId: string, grants: readonly TemplateGrant[],
  precondition?: import('./settings-store').SettingsCommitPrecondition,
  cap?: TemplateGrantCap,
): Promise<void> {
  if (grants.length === 0) return;
  dropCallApprovalsFor(agentId);
  let final = grants;
  await updateAgentGrantChanges(agentId, (saved) => {
    final = cap ? cap(grants) : grants;
    return withTemplateGrants(saved, final);
  }, precondition);
  // One event per push or creation, for the rows the template layer actually took.
  const applied = final.filter((g) => !isFixedGrant(g) && !isHelperControlRow(g));
  if (applied.length > 0) recordGrantChange({ agentId, layer: 'template', mode: applied.length === 1 ? applied[0].mode ?? 'reset' : 'allow', actions: applied.map((g) => g.action) });
}

/** What an agent's template layer sets. */
export function templateLayerGrants(agentId: string): GrantChange[] {
  return getAgentGrantChanges(agentId)?.template ?? [];
}

/** What an agent carries over its defaults, for Save as template. */
export function carriedAgentGrants(agentId: string): GrantChange[] {
  return carriedGrants(getAgentGrantChanges(agentId));
}

/** Display evidence only; never used to grant/start/deliver or open a tool gate. */
export function readAgentHoldsActionForDisplay(agentId: string, config: DurableAgentConfig, action: GrantAction, options: { receipts?: DisplayReceipt[] } = {}): DisplayValue<boolean> {
  if (config.id !== agentId || isDisposedAgent(config)) return { state: 'unavailable', reason: 'invalid', inputs: [agentDisplayInput('Selected agent permission facts')] };
  const saved = readAgentGrantChangesForDisplay(agentId);
  if (saved.state !== 'ok') return saved;
  const facts = factsOf(agentId, config);
  const grants = applyGrantChanges(defaultGrants(facts), saved.value, facts);
  const value = action === 'connection.read'
    ? hasConnectionRead({ caller: { kind: 'agent', agentId }, grants, saved: saved.value, verified: true, ...facts })
    : grants.some(grant => grant.action === action);
  options.receipts?.push({ current: () => { try { const now = readAgentHoldsActionForDisplay(agentId, config, action); return now.state === 'ok' && now.value === value; } catch { return false; } } });
  return { state: 'ok', value, inputs: saved.inputs };
}

/** Only the corresponding card's fixed authority summaries, never raw records/revisions/targets. */
export function readAgentReachForDisplay(agentId: string, config: DurableAgentConfig, options: { receipts?: DisplayReceipt[] } = {}): DisplayValue<ReachRow[]> {
  if (config.id !== agentId || isDisposedAgent(config)) return { state: 'unavailable', reason: 'invalid', inputs: [agentDisplayInput('Selected agent permission facts')] };
  const saved = readAgentGrantChangesForDisplay(agentId);
  if (saved.state !== 'ok') return saved;
  const facts = factsOf(agentId, config);
  const value = reachRows({ rows: grantRows(defaultGrants(facts), saved.value, facts) });
  const signature = JSON.stringify(value);
  options.receipts?.push({ current: () => { try { const now = readAgentReachForDisplay(agentId, config); return now.state === 'ok' && JSON.stringify(now.value) === signature; } catch { return false; } } });
  return { state: 'ok', value, inputs: saved.inputs };
}
