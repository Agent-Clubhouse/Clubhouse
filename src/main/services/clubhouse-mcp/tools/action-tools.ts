/**
 * Actions tools (#2918, #2952): create, list, change, delete, run and read
 * the history of actions over Clubhouse MCP. They take and return the same
 * model as Settings > Actions (src/shared/actions), plus a plain-words line
 * for each action, and call the same service the UI does.
 *
 * Every agent has these tools, for its own actions. The Dispatcher has them
 * too, for every action people and agents can see. Clubhouse's own actions
 * (owner 'app') never show to anyone.
 *
 * Errors are typed: `{ error: { code, message } }` with isError, using the
 * ActionError codes, so an agent can explain a refusal. An action the caller
 * may not see answers not_found, the same as one that doesn't exist.
 *
 * Permission model (#2921): each tool maps to one `action.*` permission,
 * listed in ACTION_TOOL_PERMISSIONS. Until those grants land, actionScope
 * below is the whole rule, and the one place to replace.
 */

import { canSeeAction, presentAction as present } from './action-reader';
import { callGrantIsApproved, grantApprovalContext, registerGlobalTool, getScopedToolList } from '../tool-registry';
import { checkActionsCaller, checkToolGrant, decideGrant, isGroupMember, registerActionOwnerLookup } from '../grant-check';
import { resolveArgTargets } from '../arg-targets';
import type { GrantCallTarget } from '../../../../shared/agent-grants';
import { groupProjectRegistry } from '../../group-project-registry';
import { groupProjectHost } from '../../group-project-host';
import type { McpToolDefinition, McpToolResult } from '../types';
import { isDispatcherAgent } from '../dispatcher-gate';
import { mcpCallerKind, mcpCallAccess } from '../mcp-call-gate';
import { knownAgent } from '../../app-event-sources';
import { appLog } from '../../log-service';
import * as actions from '../../actions';
import { agentRegistry } from '../../agent-registry';
import { getAgentGrantRevision } from '../../agent-grants-store';
import { forwardActionsRead, canContinueActionsRead } from '../../annex-agent-calls';
import { validProjectReadFollowUp } from '../../annex-project-read-approval';
import {
  ACTION_EVENT_KINDS,
  ACTION_STEP_KINDS,
  QUOTA_TRIGGER_PROVIDERS,
  FAILOVER_PROVIDERS,
  FAILOVER_DISPATCHER_ROLES,
  HELPER_AUTO_RULE_OPERATIONS,
  ActionError,
  MAX_ACTION_STEPS,
  MAX_DELAY_MINUTES,
  MIN_ABSENCE_MINUTES,
  MIN_COALESCE_SECONDS,
  MAX_COALESCE_SECONDS,
  MISSED_RUN_RULES,
  SCHEDULE_PRESETS,
  presetToCron,
  suggestActionName,
  DEFAULT_PRESET_FIELDS,
  type Action,
  type ActionErrorCode,
  type ActionOwner,
  type ActionView,
  type SchedulePreset,
} from '../../../../shared/actions';
import { HELPER_AUTO_RULE_PROVIDERS } from '../../../../shared/helper-auto-rules';
import { isRecord } from '../../../../shared/records';
import { compactResult, jsonResult } from '../tool-result';
import { booleanField, enumField, numberField, objectSchema, stringField } from '../input-schema';

/** The permission each tool needs in the agent permission model (#2921). */
export const ACTION_TOOL_PERMISSIONS = {
  create_action: 'action.create',
  list_actions: 'action.list',
  update_action: 'action.update',
  delete_action: 'action.delete',
  run_action: 'action.run',
  action_history: 'action.history',
  // A subscription is an action the caller owns (#3042): creating one is creating an action.
  subscribe: 'action.create',
} as const;

export type ActionToolName = keyof typeof ACTION_TOOL_PERMISSIONS;

/** ActionError codes, plus `internal` for something that broke. */
export type ActionToolErrorCode = ActionErrorCode | 'internal';

// ── Scope ───────────────────────────────────────────────────────────────────

export interface ActionScope {
  callerId: string;
  /** Owner of the actions this caller creates. */
  owner: ActionOwner;
  /** Whether the caller may see and change this action. */
  /** Whether the caller may read this action (list, history). */
  canSee(action: Pick<Action, 'owner'> & Partial<Pick<Action, 'trigger'>>): boolean;
  /** Whether the caller may change, delete or run it. */
  canChange(action: Pick<Action, 'owner'>): boolean;
}

function groupAdmin(callerId: string, groupProjectId: string, approved = false): boolean {
  const project = groupProjectRegistry.getSync(groupProjectId);
  if (!project || !groupProjectHost.isThisMachine(project.host) || !isGroupMember(groupProjectId, callerId)) return false;
  const outcome = decideGrant(callerId, 'group_project.admin', { kind: 'group_project', groupRole: 'member', groupProjectId } as GrantCallTarget).outcome;
  return outcome === 'allow' || (outcome === 'ask' && approved);
}

/**
 * Who the caller is to Actions:
 * - The Dispatcher owns what it creates, and sees and changes every action
 *   people and agents can see.
 * - Any other agent owns what it creates, and sees and changes only those.
 * - A helper's actions are marked as a helper's, with a lower cap, and are
 *   deleted when it is disposed.
 * - A quick agent can't own actions: it ends when its task does.
 * What each step may do and what a trigger may watch follow the owner's
 * Clubhouse permissions, and how many actions an owner may have is a rule of
 * Actions: rights.ts, which the engine checks on create, update, turning on
 * and every run (#2960, D131).
 */
export function actionScope(callerId: string, groupApproved = false): ActionScope {
  if (isDispatcherAgent(callerId)) {
    return { callerId, owner: { kind: 'dispatcher' }, canSee: (a) => canSeeAction(a, { kind: 'dispatcher' }), canChange: (a) => a.owner.kind === 'group_project' ? groupAdmin(callerId, a.owner.groupProjectId, groupApproved) : a.owner.kind !== 'app' };
  }
  const refusal = checkActionsCaller(callerId);
  if (refusal) throw new ActionError('not_allowed', refusal);
  const helper = mcpCallerKind(callerId) === 'helper' || !!knownAgent(callerId)?.parentAgentId;
  const owner: ActionOwner = { kind: 'agent', agentId: callerId, ...(helper && { helper: true }) };
  return {
    callerId,
    owner,
    // Agents read every action people and agents can see, but change and run
    // only their own: running a person's action would act at the person's access.
    canSee: (a) => canSeeAction(a, owner),
    canChange: (a) => a.owner.kind === 'group_project' ? groupAdmin(callerId, a.owner.groupProjectId, groupApproved) : a.owner.kind === 'agent' && a.owner.agentId === callerId,
  };
}

// ── Results ─────────────────────────────────────────────────────────────────

export function actionToolError(code: ActionToolErrorCode, message: string): McpToolResult {
  return compactResult({ error: { code, message } }, true);
}

const NOT_FOUND = 'No action with that id.';

/** One action the caller may see. Not seeing it and it not existing read the same. */
function findVisible(scope: ActionScope, id: string, includeHistory = true): ActionView {
  const view = actions.getAction(id, { includeHistory });
  if (!view || !scope.canSee(view)) throw new ActionError('not_found', NOT_FOUND);
  return view;
}

/** One action the caller may change or run: its own (the Dispatcher: any). */
function findChangeable(scope: ActionScope, id: string, includeHistory = true): ActionView {
  const view = findVisible(scope, id, includeHistory);
  if (!scope.canChange(view)) {
    throw new ActionError('not_allowed', 'You can only change, delete or run actions you made. Ask the person to change this one.');
  }
  return view;
}

function idArg(args: Record<string, unknown>): string {
  const id = args.id;
  if (typeof id !== 'string' || !id.trim()) throw new ActionError('invalid_input', 'id is required: the action’s id, from list_actions.');
  return id.trim();
}

// ── Input ───────────────────────────────────────────────────────────────────
//
// Conveniences on top of the shared model, so an agent doesn't need ids it
// can't see: "self" for its own agent id, a project by name or path, its own
// project when a quick agent step or a project source leaves it out, and a
// schedule preset by hour and minute instead of its cron line. Everything
// else passes through to the shared checks unchanged.

const SELF = 'self';

type Obj = Record<string, unknown>;

interface InputContext {
  /** The calling ordinary agent's id, used for its own project too. */
  agentId?: string;
  dispatcherId?: string;
}

function agentRef(value: unknown, ctx: InputContext, use: 'target' | 'source' | 'worktree' = 'target'): unknown {
  if (ctx.dispatcherId && (value === SELF || value === ctx.dispatcherId)) {
    if (use === 'source') throw new ActionError('invalid_input', 'The Dispatcher can’t be an event source. Choose an agent or another supported source.');
    if (use === 'worktree') throw new ActionError('invalid_input', 'The Dispatcher’s actions can’t start quick agents.');
    return ctx.dispatcherId;
  }
  if (value !== SELF) return value;
  if (!ctx.agentId) throw new ActionError('invalid_input', '"self" means the calling agent. Name an agent by id for this action.');
  return ctx.agentId;
}

function projectRef(value: unknown, ctx: InputContext, field: string): unknown {
  const own = ctx.agentId ? actions.projectIdOfAgent(ctx.agentId) : undefined;
  if (value === undefined || value === null || value === '') {
    if (own) return own;
    throw new ActionError('invalid_input', `${field} is required: a project id, name or path.`);
  }
  if (typeof value !== 'string') return value;
  // An agent resolves only its own project, so a name never tells it whether another exists.
  const id = actions.findProjectId(value, ctx.agentId ? (p) => p === own : undefined);
  if (!id) throw new ActionError('invalid_input', 'No project you can use has that id, name or path.');
  return id;
}

/** A one-time action's time: epoch ms, or a local date and time. Never in the past. */
function onceAt(value: unknown): unknown {
  let at = value;
  if (typeof value === 'string') {
    const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
    // Date.parse reads a bare date as UTC midnight; a person means local midnight.
    at = dateOnly ? new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3])).getTime() : Date.parse(value);
    if (!Number.isFinite(at)) throw new ActionError('invalid_input', `"${value}" isn’t a date and time. Use a form like 2026-11-08T09:00.`);
  }
  if (typeof at === 'number' && at < Date.now()) throw new ActionError('invalid_input', 'That time has already passed. Pick a time in the future.');
  return at;
}

/** A whole number from 0 to `max`, the fallback when left out, or invalid_input. */
function numberIn(v: unknown, field: string, max: number, fallback: number): number {
  if (v === undefined || v === null) return fallback;
  if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max) return v;
  throw new ActionError('invalid_input', `${field} must be a whole number from 0 to ${max}.`);
}

function prepareTrigger(raw: unknown, ctx: InputContext): unknown {
  if (!isRecord(raw)) return raw;
  const t: Obj = { ...raw };
  if (t.kind === 'schedule' && (t.cron === undefined || t.cron === null || t.cron === '')) {
    const preset = t.preset as SchedulePreset;
    if (!SCHEDULE_PRESETS.includes(preset) || preset === 'cron') {
      throw new ActionError('invalid_input', 'A schedule needs a preset (daily, weekdays, weekly or hourly) with hour and minute, or a cron line.');
    }
    const fields = {
      hour: numberIn(t.hour, 'hour', 23, DEFAULT_PRESET_FIELDS.hour),
      minute: numberIn(t.minute, 'minute', 59, DEFAULT_PRESET_FIELDS.minute),
      weekday: numberIn(t.weekday, 'weekday', 6, DEFAULT_PRESET_FIELDS.weekday),
    };
    t.cron = presetToCron(preset, fields);
  }
  if (t.kind === 'once') t.at = onceAt(t.at);
  if (t.kind === 'event' && isRecord(t.source)) {
    const source: Obj = { ...t.source };
    // App and project events take no source, or may name one project.
    const appEvent = typeof t.event === 'string' && (t.event.startsWith('app.') || t.event.startsWith('project.'));
    if (source.kind === 'agent') source.agentId = agentRef(source.agentId, ctx, 'source');
    if (source.kind === 'project' && (!appEvent || typeof source.projectId === 'string')) {
      source.projectId = projectRef(source.projectId, ctx, 'The event source’s projectId');
    }
    t.source = source;
  }
  return t;
}

function prepareSteps(raw: unknown, ctx: InputContext): unknown {
  if (!Array.isArray(raw)) return raw;
  return raw.map((step: unknown) => {
    if (!isRecord(step)) return step;
    const s: Obj = { ...step };
    if ('agentId' in s) s.agentId = agentRef(s.agentId, ctx);
    if (s.kind === 'failover_provider' && isRecord(s.target) && s.target.kind === 'agent') {
      s.target = { ...s.target, agentId: agentRef(s.target.agentId, ctx) };
    }
    if (s.kind === 'quick') {
      if ('worktreeAgentId' in s) s.worktreeAgentId = agentRef(s.worktreeAgentId, ctx, 'worktree');
      // A step in another agent's worktree runs in that agent's project.
      const worktreeProject = typeof s.worktreeAgentId === 'string' && !s.projectId ? actions.projectIdOfAgent(s.worktreeAgentId) : undefined;
      s.projectId = worktreeProject ?? projectRef(s.projectId, ctx, 'A quick agent step’s projectId');
    }
    return s;
  });
}

function contextFor(scope: ActionScope): InputContext {
  if (scope.owner.kind === 'agent') return { agentId: scope.owner.agentId };
  return scope.owner.kind === 'dispatcher' ? { dispatcherId: scope.callerId } : {};
}

/** The named arguments the call gave a value. */
function given(args: Obj, fields: readonly string[]): Obj {
  return Object.fromEntries(fields.filter((key) => args[key] !== undefined).map((key) => [key, args[key]]));
}

const TRIGGER_OPTIONS = ['branch', 'delayMinutes', 'delaySeconds', 'absenceMinutes', 'afterLocalTime', 'oncePerDay', 'coalesceSeconds', 'throttle'] as const;
const INPUT_FIELDS = ['name', 'trigger', 'steps', 'overlap', 'enabled', 'endsAt', 'maxRuns'] as const;

function prepareEndsAt(value: unknown): unknown {
  return value === undefined || value === null ? value : onceAt(value);
}

// ── Handlers ────────────────────────────────────────────────────────────────

function createAction(scope: ActionScope, args: Obj): unknown {
  let owner = scope.owner;
  if (args.groupProjectId !== undefined) {
    if (typeof args.groupProjectId !== 'string' || !scope.canChange({ owner: { kind: 'group_project', groupProjectId: args.groupProjectId } })) throw new ActionError('not_allowed', 'A group-project Admin grant on the host is required.');
    owner = { kind: 'group_project', groupProjectId: args.groupProjectId };
  }
  const ctx = owner.kind === 'group_project' ? {} : contextFor(scope);
  const input = given(args, INPUT_FIELDS);
  input.trigger = prepareTrigger(args.trigger, ctx);
  input.steps = prepareSteps(args.steps, ctx);
  input.endsAt = prepareEndsAt(args.endsAt);
  return { action: present(owner.kind === 'group_project' ? actions.createAction(input, owner, scope.owner) : actions.createAction(input, owner), scope.owner) };
}

/**
 * A subscription's trigger from the tool's flat arguments. Left out, the
 * source is Clubhouse for app and project events, and the caller's own
 * project for the rest (the Dispatcher has no project, so it names one).
 */
function subscriptionTrigger(args: Obj, ctx: InputContext): unknown {
  const event = args.event;
  const appEvent = typeof event === 'string' && (event.startsWith('app.') || event.startsWith('project.'));
  let source = args.source;
  if (source === undefined || source === null) {
    if (typeof event === 'string' && event.startsWith('device.')) source = { kind: 'device' };
    else if (appEvent) source = { kind: 'app' };
    else if (ctx.agentId) source = { kind: 'project' };
    else throw new ActionError('invalid_input', 'source is required: the agent to watch, as {"kind":"agent","agentId":...}.');
  }
  return prepareTrigger({ kind: 'event', event, source, ...given(args, TRIGGER_OPTIONS) }, ctx);
}

function subscribe(scope: ActionScope, args: Obj): unknown {
  const ctx = contextFor(scope);
  const input = { trigger: subscriptionTrigger(args, ctx), ...given(args, ['note', 'name']) };
  return { action: present(actions.subscribe(input, scope.owner), scope.owner) };
}

function listActions(scope: ActionScope): unknown {
  const visible = actions.listActions().filter((a) => scope.canSee(a)).map((a) => present(a, scope.owner));
  return { count: visible.length, actions: visible };
}

function updateAction(scope: ActionScope, args: Obj): unknown {
  const id = idArg(args);
  const current = findChangeable(scope, id);
  const changes = INPUT_FIELDS.filter((key) => args[key] !== undefined);
  if (changes.length === 0) throw new ActionError('invalid_input', 'Nothing to change. Pass name, trigger, steps, overlap, enabled, endsAt or maxRuns.');
  // Only turning it on or off: the same as the switch in Settings.
  if (changes.length === 1 && changes[0] === 'enabled') {
    if (typeof args.enabled !== 'boolean') throw new ActionError('invalid_input', 'enabled must be true or false.');
    // The caller is always the author, never a person by default (#3672).
    return { action: present(actions.setActionEnabled(id, args.enabled, scope.owner), scope.owner) };
  }
  const ctx = current.owner.kind === 'group_project' ? {} : contextFor(scope);
  // A name that was the suggestion for the old trigger and steps follows them.
  const suggested = current.name === suggestActionName(current, actions.actionNames());
  const followsSuggestion = args.name === undefined && suggested && (args.trigger !== undefined || args.steps !== undefined);
  // Fields left out keep their current value. The owner always stays.
  const input = {
    name: args.name !== undefined ? args.name : followsSuggestion ? undefined : current.name,
    trigger: args.trigger !== undefined ? prepareTrigger(args.trigger, ctx) : current.trigger,
    steps: args.steps !== undefined ? prepareSteps(args.steps, ctx) : current.steps,
    overlap: args.overlap !== undefined ? args.overlap : current.overlap,
    enabled: args.enabled !== undefined ? args.enabled : current.enabled,
    endsAt: args.endsAt !== undefined ? prepareEndsAt(args.endsAt) : current.endsAt,
    maxRuns: args.maxRuns !== undefined ? args.maxRuns : current.maxRuns,
  };
  return { action: present(actions.updateAction(id, input, scope.owner), scope.owner) };
}

function deleteAction(scope: ActionScope, args: Obj): unknown {
  const id = idArg(args);
  const current = findChangeable(scope, id);
  actions.deleteAction(id);
  return { deleted: { id, name: current.name } };
}

function runAction(scope: ActionScope, args: Obj): unknown {
  const id = idArg(args);
  if (args.dryRun !== undefined && typeof args.dryRun !== 'boolean') throw new ActionError('invalid_input', 'dryRun must be true or false.');
  if (args.dryRun === true) {
    findChangeable(scope, id, false);
    return actions.dryRunAction(id, scope.owner).then((report) => ({ dryRun: true, report }));
  }
  findChangeable(scope, id);
  const { runId } = actions.runActionNow(id, scope.owner);
  const view = actions.getAction(id);
  return {
    runId,
    note: 'The run goes on in the background. Read action_history for how it went.',
    ...(view && { action: present(view, scope.owner) }),
  };
}

function actionHistory(scope: ActionScope, args: Obj): unknown {
  const id = idArg(args);
  const view = actions.getAction(id);
  if (view) {
    if (!scope.canSee(view)) throw new ActionError('not_found', NOT_FOUND);
    return { actionId: id, action: present(view, scope.owner), runs: actions.actionHistory(id, scope.owner) };
  }
  // A one-time action deletes itself after it runs, and its history stays.
  // Each run keeps its owner; runs from before that are the Dispatcher's to read.
  const runs = actions.actionHistory(id, scope.owner).filter((r) => (r.owner ? scope.canSee({ owner: r.owner }) : scope.owner.kind === 'dispatcher'));
  if (runs.length === 0) throw new ActionError('not_found', NOT_FOUND);
  return { actionId: id, runs };
}

// ── Schemas ─────────────────────────────────────────────────────────────────

const TRIGGER_SCHEMA = {
  type: 'object',
  description: 'Local schedule, once, event, or provider quota threshold. Debounce: delaySeconds/delayMinutes; fixed window: coalesceSeconds. Throttle composes. Any watches readable durable and quick agents.',
  properties: {
    kind: { type: 'string', enum: ['schedule', 'once', 'event', 'quota'] },
    provider: enumField([...QUOTA_TRIGGER_PROVIDERS], 'Quota: provider for this exact bucket or window.'),
    windowKey: stringField('Quota: exact key, up to 200 characters. weekly, fiveHour, model:<id>, or bucket:<group>|<window>|<bucket>.'),
    thresholdPercent: numberField('Quota: fire at or above this percent used. Set this or onLimitReached.', { minimum: 1, maximum: 100 }),
    onLimitReached: booleanField('Quota: fire when this exact window reports a limit reached. May be combined with a threshold.'),
    rearmPercent: numberField('Quota: re-arm at or below this percent after usage falls, or when the window reset rolls over. Default is threshold minus 5, at least 0, or 95 for limit-only triggers.', { minimum: 0, maximum: 99 }),
    cooldownMinutes: numberField('Quota: whole minutes between fires. Default 60.', { minimum: 1, maximum: 10080 }),
    preset: enumField([...SCHEDULE_PRESETS], 'Schedules: daily, weekdays, weekly, hourly, or cron for Custom (cron).'),
    hour: numberField('Schedules with a preset: hour, 0 to 23. Unused by hourly. Default 9.'),
    minute: numberField('Schedules with a preset: minute, 0 to 59. Default 0.'),
    weekday: numberField('Weekly schedules: 0 (Sunday) to 6 (Saturday). Default 1.'),
    cron: stringField('Schedules: a 5-field cron line in local time. Required for preset "cron"; filled in from hour and minute for the others.'),
    missed: enumField([...MISSED_RUN_RULES], 'Schedules: skip (default), once or each.'),
    absenceMinutes: numberField('app.returned only: required absence in whole minutes, at least 5. Default 30. Tracking runs only while an enabled action uses this event.', { minimum: MIN_ABSENCE_MINUTES }),
    afterLocalTime: { type: 'string', pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]$', description: 'Events only: run at or after this local wall-clock time, HH:MM. Events before it are ignored. Delayed and queued starts recheck the time. Also applies to Run now.' },
    oncePerDay: booleanField('Events only: once per calendar day; moving the clock back gives no extra run. Starts consume the day, including Run now and failures. Skips do not. Saved across restarts.'),
    coalesceSeconds: numberField('Events: fixed 10 to 600 second window from the first event. Devices group separately. No delay or replay. Any-agent turns and quick finishes default to 60 and list unique readable agents.', { minimum: MIN_COALESCE_SECONDS, maximum: MAX_COALESCE_SECONDS }),
    throttle: {
      type: 'object', description: 'Events: per-Action sliding cap across all sources, including Run now and failures. Throttled skips consume no lifetime runs or calendar day. Composes with delay or coalescing.',
      properties: {
        maxRuns: numberField('Maximum started runs in the sliding window, a positive whole number.', { minimum: 1 }),
        perMinutes: numberField('Sliding window length in whole minutes, up to one week. Saved across restarts.', { minimum: 1, maximum: MAX_DELAY_MINUTES }),
      },
      required: ['maxRuns', 'perMinutes'],
    },
    at: { type: ['string', 'number'], description: 'Once: a date and time like 2026-11-08T09:00 (local time when no zone is given; a date alone is local midnight), or epoch milliseconds. Must be in the future.' },
    event: enumField([...ACTION_EVENT_KINDS], 'Events: what should happen.'),
    source: {
      type: 'object',
      description: 'Agent: id/self, never Dispatcher. Project: id/name/path. App: kind app. Any: turns/quick finishes, needs agent.watch and agent.read. Device: optional deviceId/deviceKind, needs device.read.',
      properties: {
        kind: { type: 'string', enum: ['agent', 'project', 'group_project', 'app', 'any', 'device'] },
        agentId: { type: 'string' },
        projectId: { type: 'string' },
        groupProjectId: stringField('Group project whose board is watched.'),
        topic: stringField('For message-posted events, an optional topic filter.'),
        deviceId: stringField('Devices only: one id from list_devices. Left out means any device directly seen by this computer.'),
        deviceKind: enumField(['computer', 'phone'], 'Devices only: filter to computers or phones. May be combined with deviceId.'),
      },
    },
    delayMinutes: numberField('Events: whole-minute trailing debounce. New events restart it; re-check when it ends. Survives restart. Required for idle unless using delaySeconds. No coalescing or any-agent source.', { minimum: 1, maximum: MAX_DELAY_MINUTES }),
    delaySeconds: numberField('Events: whole-second debounce, up to one week. New events restart it; re-check when it ends. Devices wait separately. Survives restart. Use instead of delayMinutes. No coalescing or any-agent source.', { minimum: 1, maximum: MAX_DELAY_MINUTES * 60 }),
    branch: stringField('Git events: run only for this branch, e.g. "main".'),
  },
  required: ['kind'],
};

const STEPS_SCHEMA = {
  type: 'array',
  description: `Run 1 to ${MAX_ACTION_STEPS} steps in order, stopping at the first failure. Supports notify_dispatcher, helper_auto_rule and failover_provider. Rights are rechecked. Busy messages queue by default.`,
  minItems: 1,
  maxItems: MAX_ACTION_STEPS,
  items: {
    type: 'object',
    description: 'The Dispatcher can target itself by id or "self" with wake or message. It cannot put itself to sleep or start quick agents.',
    properties: {
      kind: { type: 'string', enum: [...ACTION_STEP_KINDS] },
      agentId: stringField('Agent id or "self". Message only: id@machine for connected ordinary agents; agent/Dispatcher owner needs agent.message Allow. Ask first refuses. No remote wake/sleep or remote Dispatcher target.'),
      prompt: stringField('wake: optional first message. quick: the quick agent\'s task.'),
      text: stringField('message and notify_dispatcher: the message. notify: the notice text.'),
      operation: enumField([...HELPER_AUTO_RULE_OPERATIONS], 'helper_auto_rule: expire by provider or rule ID, or set priority.'),
      provider: enumField([...HELPER_AUTO_RULE_PROVIDERS], 'helper_auto_rule: provider to match.'),
      ruleId: stringField('helper_auto_rule: rule ID to match.'),
      priority: numberField('helper_auto_rule: priority for shift_priority, with a ruleId or provider.', { minimum: -100, maximum: 100 }),
      target: {
        type: 'object',
        properties: {
          kind: enumField(['dispatcher', 'agent'], 'failover_provider: choose the Dispatcher or a local durable chat agent.'),
          role: enumField([...FAILOVER_DISPATCHER_ROLES], 'Dispatcher only. Default both. A single role requires Choose models yourself.'),
          agentId: stringField('Agent only: durable local chat agent id or "self".'),
        },
        required: ['kind'],
      },
      fallbackProviders: { type: 'array', items: enumField([...FAILOVER_PROVIDERS], 'Chat provider'), minItems: 1, maxItems: 6, description: 'failover_provider: distinct providers, tried in the listed order.' },
      allowLossyHandoff: booleanField('failover_provider: must be true. Starts a new native session with a lossy summary handoff.'),
      minTargetHeadroomPercent: numberField('failover_provider: cached quota headroom required for the fallback. Default 10.', { minimum: 1, maximum: 95 }),
      cooldownMinutes: numberField('failover_provider: whole minutes between moves of the target. Default 30.', { minimum: 5, maximum: 1440 }),
      topic: stringField('group_post: the board topic.'),
      delivery: enumField(['queue', 'steer'], 'message: queue (default) or steer the current turn, falling back to queue if unsupported. A sleeping local target wakes with the message only if the owner may wake it. Otherwise refuses with a reason.'),
      latestOnly: booleanField('message: replace older queued messages from this Action with its newest queued message. Default off. Does not replace user messages or messages from other Actions.'),
      maxWaitMinutes: numberField('message: maximum whole minutes undelivered in the queue, up to one week. Default no limit. On expiry the message is removed, logged and recorded as expired in run history.', { minimum: 1, maximum: MAX_DELAY_MINUTES }),
      projectId: stringField('quick: the project to run in, by id, name or path. Left out: the worktree agent\'s project, or your own.'),
      worktreeAgentId: stringField('quick: run in this agent\'s worktree instead of the project root.'),
      orchestrator: stringField('quick: a CLI, or "auto" for helper routing. Left out: the project\'s provider, as before.'),
      difficulty: enumField(['easy', 'medium', 'hard'], 'quick with orchestrator "auto": task difficulty. Default: medium.'),
      model: stringField('quick: which model to use.'),
    },
    required: ['kind'],
  },
};

const ACTION_FIELDS = {
  groupProjectId: stringField('Create for this group project on its host; requires its Admin grant.'),
  name: stringField('Optional. Left out, a name is suggested from the trigger and first step.'),
  trigger: TRIGGER_SCHEMA,
  steps: STEPS_SCHEMA,
  overlap: enumField(['skip', 'queue'], 'When the trigger fires while this action\'s last run is still going: skip (default) or queue (run it after the current run).'),
  enabled: booleanField('On (default) or off.'),
  endsAt: { anyOf: [{ type: 'number' }, { type: 'string' }, { type: 'null' }], description: 'Recurring actions: stop at a future absolute time, epoch ms or a date with timezone. A running run finishes normally. Pass null to remove.' },
  maxRuns: { anyOf: [{ type: 'integer', minimum: 1 }, { type: 'null' }], description: 'Recurring actions: lifetime started-run limit, including Run now and failures. Skips, including throttled runs, do not count. runsUsed survives restarts and edits. Pass null to remove.' },
};

const ID_FIELD = { id: stringField('The action\'s id, from list_actions.') };

const RESULT_NOTE =
  'Results use the same model as Settings > Actions, plus "description", the action in plain words. ' +
  'Errors come back as {"error":{"code","message"}}, with code invalid_input, not_found, not_allowed, unavailable or internal.';

// ── Registration ────────────────────────────────────────────────────────────

type Handler = (scope: ActionScope, args: Obj) => unknown;

async function guarded(tool: ActionToolName, callerId: string, args: Obj, handler: Handler): Promise<McpToolResult> {
  const preview = tool === 'run_action' && args.dryRun === true;
  try {
    let scope: ActionScope;
    const run = async () => {
      const options = tool === 'create_action' ? CREATE : tool === 'update_action' ? UPDATE_ONE : tool === 'delete_action' ? WRITE_ONE : tool === 'run_action' ? RUN_ONE : undefined;
      let approved = false;
      if (options) {
        const targets = await resolveArgTargets(callerId, options.grant, args);
        const check = checkToolGrant(callerId, options.grant, args, undefined, targets);
        if (preview && check.ok === false) throw new ActionError('not_allowed', check.message);
        approved = check.ok === false && check.reason === 'ask_first' && check.asks.some((ask) => ask.action === 'group_project.admin')
          && callGrantIsApproved(callerId, tool, args, check, grantApprovalContext(callerId, tool, args, options.grant, targets));
      }
      scope = actionScope(callerId, approved);
      return handler(scope, args);
    };
    const value = tool === 'create_action' && typeof args.groupProjectId === 'string'
      ? await actions.withGroupActionLock(args.groupProjectId, run)
      : (tool === 'update_action' || tool === 'delete_action' || tool === 'run_action' && !preview) && typeof args.id === 'string'
        ? await actions.changeActionOnHost(args.id, run) : await run();
    const result = jsonResult(value);
    if (scope!.owner.kind === 'dispatcher' && (tool === 'create_action' || tool === 'update_action' || tool === 'subscribe')
      && isRecord(value) && isRecord(value.action) && typeof value.action.id === 'string') {
      const action = actions.getAction(value.action.id);
      if (action) {
        try {
          const { showDispatcherActionSummary } = await import('../../dispatcher/dispatcher-action-summary');
          await showDispatcherActionSummary(action, actions.actionNames());
        } catch (err) {
          // telemetry-exempt: the change already succeeded; a failed receipt must not invite a duplicate create.
          appLog('core:dispatcher', 'warn', 'Could not show an Action summary', { meta: { error: err instanceof Error ? err.message : String(err) } });
        }
      }
    }
    if (!preview) appLog('core:mcp', 'info', `${tool}: done`, { meta: { agentId: callerId, scope: scope.owner.kind } });
    return result;
  } catch (err) {
    if (err instanceof ActionError) {
      // telemetry-exempt: the refusal reaches the caller as the tool result
      if (!preview) appLog('core:mcp', 'info', `${tool}: refused`, { meta: { agentId: callerId, code: err.code } });
      return actionToolError(err.code === 'hidden' ? 'not_found' : err.code, err.code === 'hidden' ? NOT_FOUND : err.message);
    }
    const message = err instanceof Error ? err.message : String(err);
    // telemetry-exempt: the error reaches the caller as the tool result
    if (!preview) appLog('core:mcp', 'warn', `${tool} failed`, { meta: { agentId: callerId, error: message } });
    return actionToolError('internal', message);
  }
}

/** Listed for agents that can own actions: not quick agents, nor a turned-off Dispatcher. */
/**
 * Grant declarations (#2967): listing, reading history and creating are on
 * `app` (agents read every action); changing and running one action are on
 * that action (`action_arg`), so the
 * evaluator can tell the caller's own actions from a person's or another
 * agent's. Until it reads these (#2921), actionScope and rights.ts enforce
 * the same: read all, change and run only your own.
 */
const LIST = { group: 'actions', grant: { actions: ['action.read'], target: 'app' } } as const;
// Ask first cannot authorize unattended watching: rights.ts explains that a saved Allow is needed.
const WATCH_ACTIVITY = { actions: ['agent.watch'], target: 'app', ifAnyAgentSource: true, askHandledByTool: true } as const;
const SUBSCRIBE = { group: 'actions', grant: [{ actions: ['action.write'], target: 'app' }, WATCH_ACTIVITY] } as const;
const CREATE = { group: 'actions', grant: [...SUBSCRIBE.grant, { actions: ['group_project.admin'], target: 'group_project_arg', ifArgs: ['groupProjectId'], strictTargets: true, requiresGroupMembership: true, from: { args: ['groupProjectId'] } }] } as const;
// Trigger/step grants are rechecked by rights.ts, not granted by action.write.
// The action named in the arguments: its owner tells the caller's own from others'.
const GROUP_OWNER_ADMIN = { actions: ['group_project.admin'], target: 'action_group_project' } as const;
const WRITE_ONE = { group: 'actions', grant: [{ actions: ['action.write'], target: 'action_arg' }, GROUP_OWNER_ADMIN] } as const;
const UPDATE_ONE = { group: 'actions', grant: [...WRITE_ONE.grant, WATCH_ACTIVITY] } as const;
const RUN_ONE = { group: 'actions', grant: [{ actions: ['action.run'], target: 'action_arg' }, GROUP_OWNER_ADMIN] } as const;

/**
 * Who owns the action a call names, for the grant check (#2921): an agent's
 * own action is `self`, anyone else's needs a grant on it. A person's or the
 * Dispatcher's action has no owning agent; an unknown id (or Clubhouse's own
 * action) is undefined, refused like someone else's.
 */
export function actionOwnerFromArgs(args: Record<string, unknown>): { actionId: string; ownerAgentId?: string; groupProjectId?: string } | undefined {
  const id = typeof args.id === 'string' ? args.id.trim() : '';
  if (!id) return undefined;
  let view: ActionView | undefined;
  try {
    view = actions.getAction(id, { includeHistory: false });
  } catch {
    // telemetry-exempt: Actions still starting; the call is refused and the tool says why
    return undefined;
  }
  if (!view) return undefined;
  return { actionId: view.id, ...(view.owner.kind === 'agent' && { ownerAgentId: view.owner.agentId }), ...(view.owner.kind === 'group_project' && { groupProjectId: view.owner.groupProjectId }) };
}

async function remoteActionsRead(callerId: string, args: Obj): Promise<McpToolResult> {
  try { actionScope(callerId); } catch (error) {
    // telemetry-exempt: expected caller-scope refusal is returned through the existing typed tool error without logging reader details.
    return actionToolError(error instanceof ActionError ? error.code : 'internal', error instanceof Error ? error.message : 'The caller is unavailable.');
  }
  if (typeof args.machine !== 'string' || !args.machine.trim()) return actionToolError('invalid_input', 'Name the original paired Annex Network computer.');
  const followUp = args.operationId !== undefined || args.requestId !== undefined ? { operationId: args.operationId, requestId: args.requestId } : undefined;
  if (followUp && !validProjectReadFollowUp(followUp)) return actionToolError('invalid_input', 'Use both opaque IDs from the original pending read.');
  const original = agentRegistry.get(callerId), nonce = original?.nonce, projectPath = original?.projectPath;
  const revision = getAgentGrantRevision(callerId), stableArgs = structuredClone(args);
  const authorize = () => !!original && agentRegistry.get(callerId) === original && original.nonce === nonce && original.projectPath === projectPath
    && getAgentGrantRevision(callerId) === revision && mcpCallAccess(callerId, projectPath) === 'open' && getScopedToolList(callerId).some(tool => tool.name === 'list_actions')
    && callGrantIsApproved(callerId, 'list_actions', stableArgs, checkToolGrant(callerId, LIST.grant, stableArgs),
      grantApprovalContext(callerId, 'list_actions', stableArgs, LIST.grant, new Map()));
  return forwardActionsRead(callerId, args.machine, authorize, followUp as { operationId: string; requestId: string } | undefined);
}

export function registerActionTools(): void {
  registerActionOwnerLookup(actionOwnerFromArgs);
  const actionTool = (name: ActionToolName, description: string, inputSchema: McpToolDefinition['inputSchema'], handler: Handler, options: Parameters<typeof registerGlobalTool>[3]) =>
    registerGlobalTool(name, { description: description + RESULT_NOTE, inputSchema }, (callerId, args) => guarded(name, callerId, args, handler), options);
  actionTool('create_action',
    'Create an action: a workflow Clubhouse runs on a schedule, when something happens, or once, whenever the app is open. ' +
    'You own it, and its usage counts toward you. It shows in Settings > Actions with you as owner. Dispatcher changes also show a summary in its chat. ' +
    'An agent may own up to 20 actions, a helper 5 and the Dispatcher 50. ',
    objectSchema(ACTION_FIELDS, ['trigger', 'steps']), createAction, CREATE);
  registerGlobalTool(
    'list_actions',
    {
      description:
        'List the actions you can manage, each with its trigger, steps, on or off state (with the reason when Clubhouse turned it off), ' +
        'any problem from its last run, next run time and last run, and optional endsAt, maxRuns and lifetime runsUsed. You see every action; you can change and run only those you made. ' +
        'With machine set, it reads that paired computer\'s actions instead. That read is read-only, and the other computer may ask its owner to approve it; ' +
        'if it does, the result carries an operationId and requestId, and you call list_actions again with both and the same machine once the owner has answered. ' + RESULT_NOTE,
      inputSchema: objectSchema({ machine: stringField('Optional paired computer alias or full fingerprint. Follow-ups require the original returned fingerprint.'),
        operationId: stringField('Opaque original Actions read operation; requires requestId and machine.'),
        requestId: stringField('Opaque original host approval; requires operationId and machine.') }),
    },
    (callerId, args) => args.machine !== undefined ? remoteActionsRead(callerId, args) : guarded('list_actions', callerId, args, (scope) => listActions(scope)),
    { ...LIST, preGrantRefusal: (args, caller) => {
      if (args.operationId === undefined && args.requestId === undefined) return;
      const followUp = { operationId: args.operationId, requestId: args.requestId };
      try { if (typeof args.machine === 'string' && validProjectReadFollowUp(followUp) && canContinueActionsRead(caller, args.machine, followUp)) return; }
      catch { /* telemetry-exempt: retired or unreadable admission never opens a local prompt. */ }
      return { refuse: true, code: 'read_unavailable', message: 'The original Actions read handle is unavailable. No read or approval was requested.' };
    } },
  );
  actionTool('update_action',
    'Change an action. Pass only the fields to change; the rest keep their current value. trigger and steps replace the whole ' +
    'trigger or step list. Pass just enabled to turn it on or off. The owner never changes, and its rights are checked again. ' +
    'Pass an empty name to get a suggested one. ',
    objectSchema({ ...ID_FIELD, ...ACTION_FIELDS }, ['id']), updateAction, UPDATE_ONE);
  actionTool('delete_action',
    'Delete an action. Its run history stays until it ages out. To stop it for now and keep it, use update_action with enabled false. ',
    objectSchema(ID_FIELD, ['id']), deleteAction, WRITE_ONE);
  actionTool('run_action',
    'Run an action now, as a normal run, to test it. Works on an action that is off. The usual limits apply: a run still going is ' +
    'skipped or queued by its overlap rule, and an action runs at most 60 times an hour. With dryRun true, return a read-only report using current cached quota and step eligibility. ',
    objectSchema({ ...ID_FIELD, dryRun: booleanField('Preview the trigger and each step without running them, probing quota or changing state.') }, ['id']),
    runAction, { ...RUN_ONE, preGrantRefusal: (args, caller) => {
      if (args.dryRun !== true) return;
      const check = checkToolGrant(caller, RUN_ONE.grant, args);
      if (check.ok === false) return { refuse: true, code: 'not_allowed', message: check.reason === 'ask_first'
        ? 'A dry run requires an existing Allow permission. It does not request approval.' : check.message };
    } });
  actionTool('action_history',
    'Read an action\'s recent runs, newest first: what set it off, the outcome (done, failed, cancelled, skipped, throttled or expired) with one line ' +
    'of reason, and what each step did. History keeps at most the last 10 runs within 72 hours. ',
    objectSchema(ID_FIELD, ['id']), actionHistory, LIST);
  actionTool('subscribe',
    'Subscribe to an event. Clubhouse messages you what happened with your note, waking you if needed. ' +
    'Watching any readable agent, including quick agents, is allowed by default for the Dispatcher and can be turned off in its Clubhouse permissions. ' +
    'You own the action in Settings > Actions. Stop it with delete_action, or pause it with update_action and enabled false. ',
    objectSchema({
      event: TRIGGER_SCHEMA.properties.event,
      source: {
        ...TRIGGER_SCHEMA.properties.source,
        description:
          'Agent or project by id. Any: turns/quick finishes, needs agent.watch and agent.read. Device: optional deviceId/deviceKind, needs device.read. Default: your project, app or devices.',
      },
      ...given(TRIGGER_SCHEMA.properties, TRIGGER_OPTIONS),
      note: stringField('Optional. What the message should remind you of, e.g. "Tag the release." Left out, it says you asked to be told.'),
      name: ACTION_FIELDS.name,
    }, ['event']), subscribe, SUBSCRIBE);
}
