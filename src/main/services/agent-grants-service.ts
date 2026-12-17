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

import { randomUUID } from 'crypto';
import { applyGrantChanges, connectionReadScope, hasConnectionRead, carriedGrants, isExplicitDefaultGrantChoice, isHelperControlRow, shaped, grantKey, grantRows, grantTargetLabel, isFixedGrant, normalizeGrantChanges, withGrantChange, withoutOwnChanges, withTemplateGrants, type AgentGrantChanges, type AgentGrantsView, type GrantChange, type GrantChangeHistoryEntry, type GrantChangeMode, type TemplateGrant } from '../../shared/agent-grant-changes';
import { controlFromGrantModes, controlGrantModes, defaultGrants, type GrantCallerFacts } from '../../shared/default-grants';
import { resolveOrchestrationPolicy } from '../../shared/orchestration-policy';
import { SCRIBE_ALLOWED_ACTIONS, widerOrSame, type Grant, type GrantAction } from '../../shared/agent-grants';
import { GRANT_REQUEST_REASON_MAX } from '../../shared/grant-requests';
import { isValidGrantHistoryEntryId } from '../../shared/remote-agent-parity';
import type { DurableAgentConfig } from '../../shared/types';
import { getDurableConfig } from './agent-config';
import { AgentNotFoundError } from './agent-errors';
import { setOrchestrationPolicy } from './orchestration-policy';
import * as grantRequests from './grant-requests';
import * as agentGrantsStore from './agent-grants-store';
import { isDispatcherAgentId, resolveDispatcherIdentity } from './dispatcher/dispatcher-service';
import { reachRows, type ReachRow } from '../../shared/dispatcher-card-model';
import { agentDisplayInput, type DisplayReceipt, type DisplayValue } from './display-settings';
import { isDisposedAgent } from '../../shared/agent-helpers';
import { recordGrantChange } from './grant-telemetry';
import { appendSettingsAudit, currentSettingsOrigin } from './settings-audit';

const MODE_RANK: Readonly<Record<GrantChangeMode, number>> = { off: 0, ask: 1, allow: 2 };

function optionalExport<T extends object, K extends keyof T>(mod: T, key: K): T[K] | undefined {
  return Object.prototype.hasOwnProperty.call(mod, key) ? mod[key] : undefined;
}

/** Thrown when a queued permission change request no longer matches the agent's current saved state. */
export class GrantChangeStaleError extends Error {
  readonly code = 'grant_change_stale';
  constructor(message = 'Permissions changed while this request was waiting. Ask again if this change is still needed.') {
    super(message);
    this.name = 'GrantChangeStaleError';
  }
}

export type GrantUndoErrorCode = 'agent_not_found' | 'grant_change_not_found' | 'grant_change_already_undone';

/** Typed error for undoAgentGrantChange failure modes (#5889). */
export class GrantUndoError extends Error {
  readonly code: GrantUndoErrorCode;
  constructor(code: GrantUndoErrorCode, message?: string) {
    const defaultMessage = code === 'agent_not_found'
      ? 'Agent not found'
      : code === 'grant_change_not_found'
        ? 'Permission change not found.'
        : 'This permission change was already undone.';
    super(message ?? defaultMessage);
    this.name = 'GrantUndoError';
    this.code = code;
  }
}

export interface SetAgentGrantOptions {
  /** Atomic TOCTOU check: expected effective mode before applying. */
  expectedBeforeMode?: GrantChangeMode;
  /** Atomic TOCTOU check: expected grant store revision before applying. */
  expectedGrantRevision?: string;
  /** Optional bounded reason recorded in permission change history. */
  reason?: string;
  by?: 'user' | 'dispatcher';
}

export interface SelfGrantChangeResult {
  view: AgentGrantsView;
  beforeMode: GrantChangeMode;
  afterMode: GrantChangeMode;
  historyEntryId: string;
}

export interface InspectedGrantRow {
  mode: GrantChangeMode;
  coveredBy?: string;
  coveredByLabel?: string;
  askedBy?: string;
  askedByLabel?: string;
  followsConnections?: boolean;
}

/** Single-source-of-truth row inspection matching setAgentGrant / applySelfGrantChange (#5889). */
export async function inspectAgentGrantRow(
  projectPath: string,
  agentId: string,
  checked: Pick<GrantChange, 'action' | 'target'>,
): Promise<InspectedGrantRow> {
  ({ projectPath, agentId } = resolveDispatcherIdentity(projectPath, agentId));
  const config = await configOf(projectPath, agentId);
  const facts = factsOf(agentId, config);
  const defaults = defaultGrants(facts);
  const saved = agentGrantsStore.getAgentGrantChanges(agentId);
  const state = inspectRowState(agentId, defaults, saved, facts, projectPath, checked);
  const rows = grantRows(defaults, saved, facts, true, projectPath);
  const key = grantKey(checked);
  const wider = (mode: 'allow' | 'ask') => rows.find((other) => other.action === checked.action && other.mode === mode
    && (other.action !== 'connection.read' || other.source === 'user' || other.source === 'dispatcher' || other.source === 'self' || other.source === 'template')
    && grantKey(other) !== key && widerOrSame(other.target, checked.target) && !widerOrSame(checked.target, other.target));
  const widerAllow = wider('allow');
  const widerAsk = wider('ask');
  return {
    ...state,
    ...(widerAllow && { coveredByLabel: grantTargetLabel(widerAllow.target) }),
    ...(widerAsk && { askedByLabel: grantTargetLabel(widerAsk.target) }),
  };
}

function inspectRowState(
  agentId: string,
  defaults: readonly Grant[],
  current: AgentGrantChanges | undefined,
  facts: ReturnType<typeof factsOf>,
  projectPath: string,
  checked: Pick<GrantChange, 'action' | 'target'>,
): { mode: GrantChangeMode; coveredBy?: string; askedBy?: string; followsConnections?: boolean } {
  const rows = grantRows(defaults, current, facts, true, projectPath);
  const key = grantKey(checked);
  const existing = rows.find((r) => grantKey(r) === key);
  const wider = (mode: 'allow' | 'ask') => rows.find((other) => other.action === checked.action && other.mode === mode
    && (other.action !== 'connection.read' || other.source === 'user' || other.source === 'dispatcher' || other.source === 'self' || other.source === 'template')
    && grantKey(other) !== key && widerOrSame(other.target, checked.target) && !widerOrSame(checked.target, other.target));
  const coveredBy = existing?.coveredBy ?? (wider('allow') ? grantKey(wider('allow')!) : undefined);
  const mode: GrantChangeMode = existing
    ? existing.mode
    : checked.action === 'connection.read'
      ? connectionReadScope({
        caller: { kind: 'agent', agentId, projectPath },
        grants: applyGrantChanges(defaults, current, facts),
        saved: current,
        verified: true,
        dispatcher: facts.dispatcher,
        scribe: facts.scribe,
      }, checked.target)
      : 'off';
  const askedBy = existing?.askedBy ?? (mode === 'off' && wider('ask') ? grantKey(wider('ask')!) : undefined);
  return { mode, coveredBy, askedBy, followsConnections: existing?.followsConnections };
}

function emitGrantAudit(
  agentId: string,
  action: GrantAction,
  targetKind: GrantChange['target']['kind'],
  before: GrantChangeMode,
  after: GrantChangeMode,
  code?: string,
): void {
  void appendSettingsAudit({
    ...currentSettingsOrigin(),
    scope: 'agent',
    targetId: agentId,
    key: `agent_grants.${action}.${targetKind}`,
    before,
    after,
    outcome: 'ok',
    ...(code && { code }),
  });
}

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
  await agentGrantsStore.updateAgentGrantChanges(agentId, (saved) => {
    // Only the person's own: the template's layer stays as it is.
    const changes = saved?.changes.filter((c) => controlRow(c, { orchestrates: true, crossProject: true }) !== row) ?? [];
    return shaped(changes, saved?.template);
  });
}

async function configOf(projectPath: string, agentId: string): Promise<DurableAgentConfig> {
  const config = await getDurableConfig(projectPath, agentId, { forLaunch: true });
  if (!config) throw new AgentNotFoundError();
  return config;
}

export function viewOf(agentId: string, config: DurableAgentConfig, projectPath: string): AgentGrantsView {
  const facts = factsOf(agentId, config);
  const saved = agentGrantsStore.getAgentGrantChanges(agentId);
  const history = optionalExport(agentGrantsStore, 'getAgentGrantHistory')?.(agentId) ?? [];
  return {
    rows: grantRows(defaultGrants(facts), saved, facts, agentGrantsStore.readAgentGrantChangesForDisplay(agentId).state === 'ok', projectPath),
    carried: carriedGrants(saved),
    ...(history.length > 0 && { history }),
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
  return applyGrantChanges(defaultGrants(facts), agentGrantsStore.getAgentGrantChanges(agentId), facts);
}

/** Whether an agent holds an action at all (Allow or Ask first), from its saved config, synchronously (#3344). */
export function agentHoldsAction(agentId: string, config: DurableAgentConfig, action: GrantAction): boolean {
  const facts = factsOf(agentId, config);
  const saved = agentGrantsStore.getAgentGrantChanges(agentId);
  const grants = applyGrantChanges(defaultGrants(facts), saved, facts);
  return action === 'connection.read'
    ? hasConnectionRead({ caller: { kind: 'agent', agentId }, grants, saved, verified: agentGrantsStore.readAgentGrantChangesForDisplay(agentId).state === 'ok', ...facts })
    : grants.some(g => g.action === action);
}

/** The grants an agent holds now, defaults and changes together. */
export async function effectiveAgentGrants(projectPath: string, agentId: string): Promise<Grant[]> {
  ({ projectPath, agentId } = resolveDispatcherIdentity(projectPath, agentId));
  const config = await configOf(projectPath, agentId);
  const facts = factsOf(agentId, config);
  return applyGrantChanges(defaultGrants(facts), agentGrantsStore.getAgentGrantChanges(agentId), facts);
}

/** Same grant calculation for passive human reads; no config/store recovery or cache initialization. */
export function effectiveAgentGrantsForInspection(agentId: string, config: DurableAgentConfig): Grant[] {
  const changes = agentGrantsStore.readAgentGrantChangesForDisplay(agentId);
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
export async function setAgentGrant(
  projectPath: string,
  agentId: string,
  change: Omit<GrantChange, 'by' | 'at'>,
  options?: SetAgentGrantOptions,
): Promise<AgentGrantsView> {
  ({ projectPath, agentId } = resolveDispatcherIdentity(projectPath, agentId));
  const checked = normalizeGrantChanges({ changes: [{ action: change?.action, target: change?.target, mode: change?.mode }] })?.changes[0];
  if (!checked) throw new Error('Not a Clubhouse permission: an action, a target, and off, ask or allow');
  const config = await configOf(projectPath, agentId);
  const facts = factsOf(agentId, config);
  if (isFixedGrant(checked, facts)) throw new Error('This permission is always on.');
  if (facts.scribe && checked.mode !== 'off' && !SCRIBE_ALLOWED_ACTIONS.has(checked.action)) {
    throw new Error('Scribes are observe-only and can hold only agent.observe and agent.read permissions.');
  }
  const row = controlRow(checked, facts);
  if (row) {
    grantRequests.dropCallApprovalsFor(agentId);
    await setControlRow(projectPath, agentId, row, checked.mode, facts.control);
    optionalExport(grantRequests, 'withdrawPendingGrantRequestsFor')?.(agentId);
    recordGrantChange({ agentId, layer: 'control', mode: checked.mode, origin: options?.by ?? 'user', action: checked.action, target: checked.target });
    return viewOf(agentId, await configOf(projectPath, agentId), projectPath);
  }
  const defaults = defaultGrants(facts);
  const origin = options?.by ?? 'user';
  const reason = typeof options?.reason === 'string' && options.reason.trim()
    ? options.reason.trim().slice(0, GRANT_REQUEST_REASON_MAX)
    : undefined;
  const at = new Date().toISOString();
  let modeBefore: GrantChangeMode = 'off';
  let beforeOwnChange: GrantChange | undefined;
  let shouldRecordHistory = false;
  // A one-time approval was given under the old setting: drop it immediately before waiting on the store write queue (#2970).
  grantRequests.dropCallApprovalsFor(agentId);
  await agentGrantsStore.updateAgentGrantChanges(
    agentId,
    (current, currentRevision) => {
      if (options?.expectedGrantRevision !== undefined && currentRevision !== options.expectedGrantRevision) {
        throw new GrantChangeStaleError();
      }
      const state = inspectRowState(agentId, defaults, current, facts, projectPath, checked);
      if (state.coveredBy) throw new Error('A wider permission for this allows it. Change that one instead.');
      if (options?.expectedBeforeMode !== undefined && state.mode !== options.expectedBeforeMode) {
        throw new GrantChangeStaleError();
      }
      modeBefore = state.mode;
      const key = grantKey(checked);
      const existingOwn = current?.changes.find((c) => grantKey(c) === key);
      beforeOwnChange = existingOwn ? structuredClone(existingOwn) : undefined;
      const explicitPin = (checked.action === 'connection.read' && state.followsConnections === true)
        || (isExplicitDefaultGrantChoice(checked) && !existingOwn);
      shouldRecordHistory = modeBefore !== checked.mode || explicitPin;
      return withGrantChange(current, { ...checked, by: origin, at }, defaults);
    },
    undefined,
    undefined,
    {
      updateHistory: (hist) => {
        if (!shouldRecordHistory) return hist;
        return [
          ...hist,
          {
            id: `gh_${randomUUID()}`,
            at,
            action: checked.action,
            target: checked.target,
            beforeMode: modeBefore,
            afterMode: checked.mode,
            by: origin,
            ...(beforeOwnChange && { beforeOwnChange }),
            ...(reason && { reason }),
          },
        ];
      },
    },
  );
  optionalExport(grantRequests, 'withdrawPendingGrantRequestsFor')?.(agentId);
  if (shouldRecordHistory) {
    emitGrantAudit(agentId, checked.action, checked.target.kind, modeBefore, checked.mode);
  }
  if (modeBefore !== checked.mode) {
    recordGrantChange({ agentId, layer: 'own', mode: checked.mode, beforeMode: modeBefore, origin, action: checked.action, target: checked.target });
  }
  return viewOf(agentId, config, projectPath);
}

/**
 * Apply an agent's own permission change under `grant.self.write = allow` (#5889).
 * Re-enforces all security invariants atomically inside the grant store write lock.
 */
export async function applySelfGrantChange(
  projectPath: string,
  agentId: string,
  change: Omit<GrantChange, 'by' | 'at'>,
  options?: { reason?: string; expectedBeforeMode?: GrantChangeMode; expectedGrantRevision?: string },
): Promise<SelfGrantChangeResult> {
  ({ projectPath, agentId } = resolveDispatcherIdentity(projectPath, agentId));
  const checked = normalizeGrantChanges({ changes: [{ action: change?.action, target: change?.target, mode: change?.mode }] })?.changes[0];
  if (!checked) throw new Error('Not a Clubhouse permission: an action, a target, and off, ask or allow');
  const config = await configOf(projectPath, agentId);
  const facts = factsOf(agentId, config);
  if (isFixedGrant(checked, facts)) throw new Error('This permission is always on.');
  if (facts.scribe) throw new Error('Scribes are observe-only and cannot change permissions.');
  if (checked.action === 'agent.grant' && checked.target.kind === 'self') {
    throw new Error('You can\'t change agent.grant on yourself.');
  }
  if (checked.action === 'project.add' && checked.target.kind === 'project' && checked.target.project === 'own') {
    throw new Error('project.add cannot target own_project.');
  }
  if ((checked.action === 'grant.self.write' || checked.action === 'grant.request') && checked.target.kind !== 'self') {
    throw new Error('grant.self.write and grant.request can only target self.');
  }
  if (!facts.dispatcher && (checked.action === 'agent.create' || checked.action === 'agent.dispose')) {
    throw new Error('Starting and removing agents follow your approval setting, which only the user changes.');
  }
  const defaults = defaultGrants(facts);
  const reason = typeof options?.reason === 'string' && options.reason.trim()
    ? options.reason.trim().slice(0, GRANT_REQUEST_REASON_MAX)
    : undefined;
  const at = new Date().toISOString();
  const historyEntryId = `gh_${randomUUID()}`;
  let modeBefore: GrantChangeMode = 'off';
  let beforeOwnChange: GrantChange | undefined;
  grantRequests.dropCallApprovalsFor(agentId);
  await agentGrantsStore.updateAgentGrantChanges(
    agentId,
    (current, currentRevision) => {
      if (options?.expectedGrantRevision !== undefined && currentRevision !== options.expectedGrantRevision) {
        throw new GrantChangeStaleError();
      }
      const state = inspectRowState(agentId, defaults, current, facts, projectPath, checked);
      if (state.coveredBy) throw new Error('A wider permission for this allows it. Change that one instead.');
      if (options?.expectedBeforeMode !== undefined && state.mode !== options.expectedBeforeMode) {
        throw new GrantChangeStaleError();
      }
      modeBefore = state.mode;
      if ((checked.action === 'grant.self.write' || checked.action === 'grant.request')
        && MODE_RANK[checked.mode] > MODE_RANK[modeBefore]) {
        throw new Error('You can\'t raise grant.self.write or grant.request through request_grant.');
      }
      if (checked.action === 'agent.dispose' && MODE_RANK[checked.mode] > MODE_RANK[modeBefore]) {
        throw new Error('Raising agent.dispose always requires human approval in Needs you.');
      }
      const key = grantKey(checked);
      const existingOwn = current?.changes.find((c) => grantKey(c) === key);
      beforeOwnChange = existingOwn ? structuredClone(existingOwn) : undefined;
      return withGrantChange(current, { ...checked, by: 'self', at }, defaults);
    },
    undefined,
    undefined,
    {
      bySelf: true,
      updateHistory: (hist) => [
        ...hist,
        {
          id: historyEntryId,
          at,
          action: checked.action,
          target: checked.target,
          beforeMode: modeBefore,
          afterMode: checked.mode,
          by: 'self',
          ...(beforeOwnChange && { beforeOwnChange }),
          ...(reason && { reason }),
        },
      ],
    },
  );
  optionalExport(grantRequests, 'withdrawPendingGrantRequestsFor')?.(agentId);
  emitGrantAudit(agentId, checked.action, checked.target.kind, modeBefore, checked.mode, 'self_change');
  recordGrantChange({ agentId, layer: 'own', mode: checked.mode, beforeMode: modeBefore, origin: 'self', action: checked.action, target: checked.target });
  return { view: viewOf(agentId, config, projectPath), beforeMode: modeBefore, afterMode: checked.mode, historyEntryId };
}

/**
 * Losslessly undo one recorded permission change (#5889). Human settings surfaces only.
 */
export async function undoAgentGrantChange(projectPath: string, agentId: string, historyEntryId: string): Promise<AgentGrantsView> {
  if (!optionalExport(agentGrantsStore, 'isPersonSettingsSurface')?.()) {
    throw new Error('Only a person can undo permission changes.');
  }
  if (!isValidGrantHistoryEntryId(historyEntryId)) {
    throw new Error('Invalid permission change id.');
  }
  ({ projectPath, agentId } = resolveDispatcherIdentity(projectPath, agentId));
  const config = await getDurableConfig(projectPath, agentId, { forLaunch: true });
  if (!config) throw new GrantUndoError('agent_not_found');
  const facts = factsOf(agentId, config);
  const defaults = defaultGrants(facts);
  const at = new Date().toISOString();
  const undoEntryId = `gh_${randomUUID()}`;
  let undoneEntry: GrantChangeHistoryEntry | undefined;
  let beforeUndoMode: GrantChangeMode = 'off';
  let afterUndoMode: GrantChangeMode = 'off';
  grantRequests.dropCallApprovalsFor(agentId);
  await agentGrantsStore.updateAgentGrantChanges(
    agentId,
    (current, _currentRevision, currentHistory) => {
      const entry = currentHistory.find((e) => e.id === historyEntryId);
      if (!entry) throw new GrantUndoError('grant_change_not_found');
      if (entry.by === 'undo') throw new GrantUndoError('grant_change_not_found', 'Undo records cannot be undone directly.');
      if (entry.undoneAt) throw new GrantUndoError('grant_change_already_undone');
      undoneEntry = entry;
      beforeUndoMode = inspectRowState(agentId, defaults, current, facts, projectPath, entry).mode;
      const key = grantKey(entry);
      const rest = (current?.changes ?? []).filter((c) => grantKey(c) !== key);
      const restoredChanges = entry.beforeOwnChange ? [...rest, structuredClone(entry.beforeOwnChange)] : rest;
      const nextSaved = shaped(restoredChanges, current?.template);
      afterUndoMode = inspectRowState(agentId, defaults, nextSaved, facts, projectPath, entry).mode;
      return nextSaved;
    },
    undefined,
    undefined,
    {
      updateHistory: (hist) => {
        if (!undoneEntry) return hist;
        const marked = hist.map((item) => (item.id === historyEntryId
          ? { ...item, undoneAt: at, undoneByEntryId: undoEntryId }
          : item));
        return [
          ...marked,
          {
            id: undoEntryId,
            at,
            action: undoneEntry.action,
            target: undoneEntry.target,
            beforeMode: beforeUndoMode,
            afterMode: afterUndoMode,
            by: 'undo',
          },
        ];
      },
    },
  );
  optionalExport(grantRequests, 'withdrawPendingGrantRequestsFor')?.(agentId);
  if (undoneEntry) {
    emitGrantAudit(agentId, undoneEntry.action, undoneEntry.target.kind, beforeUndoMode, afterUndoMode, 'undo');
    recordGrantChange({ agentId, layer: 'own', mode: afterUndoMode, beforeMode: beforeUndoMode, origin: 'undo', action: undoneEntry.action, target: undoneEntry.target });
  }
  return viewOf(agentId, config, projectPath);
}

/** Reset to defaults: clears the person's changes, keeping what its template sets (#2971). */
export async function resetAgentGrants(projectPath: string, agentId: string): Promise<AgentGrantsView> {
  ({ projectPath, agentId } = resolveDispatcherIdentity(projectPath, agentId));
  const config = await configOf(projectPath, agentId);
  grantRequests.dropCallApprovalsFor(agentId);
  const hadOwn = (agentGrantsStore.getAgentGrantChanges(agentId)?.changes.length ?? 0) > 0;
  await agentGrantsStore.updateAgentGrantChanges(agentId, withoutOwnChanges);
  optionalExport(grantRequests, 'withdrawPendingGrantRequestsFor')?.(agentId);
  if (hadOwn) {
    void appendSettingsAudit({
      ...currentSettingsOrigin(),
      scope: 'agent',
      targetId: agentId,
      key: 'agent_grants.reset',
      changed: true,
      outcome: 'ok',
    });
    recordGrantChange({ agentId, layer: 'own', mode: 'reset', origin: 'user' });
  }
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
  grantRequests.dropCallApprovalsFor(agentId);
  let final = grants;
  await agentGrantsStore.updateAgentGrantChanges(agentId, (saved) => {
    final = cap ? cap(grants) : grants;
    return withTemplateGrants(saved, final);
  }, precondition);
  // One event per push or creation, for the rows the template layer actually took.
  const applied = final.filter((g) => !isFixedGrant(g) && !isHelperControlRow(g));
  if (applied.length > 0) recordGrantChange({ agentId, layer: 'template', mode: applied.length === 1 ? applied[0].mode ?? 'reset' : 'allow', actions: applied.map((g) => g.action) });
}

/** What an agent's template layer sets. */
export function templateLayerGrants(agentId: string): GrantChange[] {
  return agentGrantsStore.getAgentGrantChanges(agentId)?.template ?? [];
}

/** What an agent carries over its defaults, for Save as template. */
export function carriedAgentGrants(agentId: string): GrantChange[] {
  return carriedGrants(agentGrantsStore.getAgentGrantChanges(agentId));
}

/** Display evidence only; never used to grant/start/deliver or open a tool gate. */
export function readAgentHoldsActionForDisplay(agentId: string, config: DurableAgentConfig, action: GrantAction, options: { receipts?: DisplayReceipt[] } = {}): DisplayValue<boolean> {
  if (config.id !== agentId || isDisposedAgent(config)) return { state: 'unavailable', reason: 'invalid', inputs: [agentDisplayInput('Selected agent permission facts')] };
  const saved = agentGrantsStore.readAgentGrantChangesForDisplay(agentId);
  if (saved.state !== 'ok') return saved;
  const facts = factsOf(agentId, config);
  const grants = applyGrantChanges(defaultGrants(facts), saved.value, facts);
  const value = action === 'connection.read'
    ? hasConnectionRead({ caller: { kind: 'agent', agentId }, grants, saved: saved.value, verified: true, ...facts })
    : grants.some(grant => grant.action === action);
  options.receipts?.push({ current: () => { try { const now = readAgentHoldsActionForDisplay(agentId, config, action); return now.state === 'ok' && now.value === value; } catch { /* telemetry-exempt: display receipt check fails closed to false */ return false; } } });
  return { state: 'ok', value, inputs: saved.inputs };
}

/** Only the corresponding card's fixed authority summaries, never raw records/revisions/targets. */
export function readAgentReachForDisplay(agentId: string, config: DurableAgentConfig, options: { receipts?: DisplayReceipt[] } = {}): DisplayValue<ReachRow[]> {
  if (config.id !== agentId || isDisposedAgent(config)) return { state: 'unavailable', reason: 'invalid', inputs: [agentDisplayInput('Selected agent permission facts')] };
  const saved = agentGrantsStore.readAgentGrantChangesForDisplay(agentId);
  if (saved.state !== 'ok') return saved;
  const facts = factsOf(agentId, config);
  const value = reachRows({ rows: grantRows(defaultGrants(facts), saved.value, facts) });
  const signature = JSON.stringify(value);
  options.receipts?.push({ current: () => { try { const now = readAgentReachForDisplay(agentId, config); return now.state === 'ok' && JSON.stringify(now.value) === signature; } catch { /* telemetry-exempt: display receipt check fails closed to false */ return false; } } });
  return { state: 'ok', value, inputs: saved.inputs };
}
