/**
 * Checks for action input from the form, IPC and Clubhouse MCP (#2918). The
 * shape is checked here; whether the agents and projects exist, and whether
 * the owner may do each step, is checked by the engine.
 */

import { HELPER_AUTO_RULE_PROVIDERS, HELPER_AUTO_RULE_PRIORITY_MIN, HELPER_AUTO_RULE_PRIORITY_MAX } from '../helper-auto-rules';
import { parseAgentAddress } from '../agent-address';
import { parseCron } from './cron';
import { isHelperDifficulty } from '../helper-routing';
import { cronToPresetFields, presetToCron } from './describe';
import {
  ACTION_EVENT_KINDS,
  FAILOVER_DISPATCHER_ROLES,
  FAILOVER_PROVIDERS,
  HELPER_AUTO_RULE_OPERATIONS,
  QUOTA_TRIGGER_PROVIDERS,
  type FailoverProviderStep,
  type HelperAutoRuleStep,
  type QuotaTrigger,
  APP_EVENT_KINDS,
  DEVICE_EVENT_KINDS,
  GIT_EVENT_KINDS,
  GROUP_PROJECT_EVENT_KINDS,
  HISTORY_MAX_AGE_MS,
  HISTORY_MAX_RUNS,
  MAX_ACTION_STEPS,
  MAX_DELAY_MINUTES,
  MAX_COALESCE_SECONDS,
  MIN_COALESCE_SECONDS,
  MIN_ABSENCE_MINUTES,
  MISSED_RUN_RULES,
  SCHEDULE_PRESETS,
  ANY_AGENT_EVENT_KINDS,
  type ActionEventKind,
  type ActionEventSource,
  type ActionRun,
  type ActionStep,
  type ActionTrigger,
  type MissedRunRule,
  type OverlapRule,
  type SchedulePreset,
} from './types';
import { isRecord } from '../records';
import { isBoolean, matching, oneOf, openRecord, optional, whole } from '../shapes';

/** Typed errors, so an agent can explain a refusal. */
export type ActionErrorCode =
  | 'invalid_input'
  | 'not_found'
  | 'not_allowed'
  | 'hidden'
  | 'rate_limited'
  /** Actions are still starting, so try again in a moment. */
  | 'unavailable';

export class ActionError extends Error {
  constructor(public readonly code: ActionErrorCode, message: string) {
    super(message);
    this.name = 'ActionError';
  }
}

export const MAX_NAME_LENGTH = 120;
export const MAX_TEXT_LENGTH = 20_000;

type Result<T> = { ok: true; value: T; error?: undefined } | { ok: false; error: string; value?: undefined };

function refuse(error: string): never {
  throw new ActionError('invalid_input', error);
}

/** Run a reader that refuses by throwing, as a result. */
function resultOf<T>(read: () => T): Result<T> {
  try {
    return { ok: true, value: read() };
  } catch (err) {
    // telemetry-exempt: the refusal is the result; anything else is thrown on.
    if (err instanceof ActionError) return { ok: false, error: err.message };
    throw err;
  }
}

/** Ids, branch names, provider and model names. */
export const MAX_ID_LENGTH = 200;
const MAX_CRON_LENGTH = 100;
/** Year 3000: far enough for any real plan, and a finite timer target. */
const MAX_ONCE_AT = Date.UTC(3000, 0, 1);

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= MAX_ID_LENGTH;
const isInstant = (v: unknown): v is number => typeof v === 'number' && v > 0 && v <= MAX_ONCE_AT;
const isDelayMinutes = whole(0, MAX_DELAY_MINUTES);
const isDelaySeconds = whole(0, MAX_DELAY_MINUTES * 60);
const isCoalesceSeconds = optional(whole(MIN_COALESCE_SECONDS, MAX_COALESCE_SECONDS));
const isAbsenceMinutes = optional(whole(MIN_ABSENCE_MINUTES));
const isLocalTime = optional(matching(/^([01]\d|2[0-3]):[0-5]\d$/));
const isFlag = optional(isBoolean);
const isThrottle = optional(openRecord({ maxRuns: whole(1), perMinutes: whole(1, MAX_DELAY_MINUTES) }));
const isDelivery = optional(oneOf('queue', 'steer'));
const isMaxWait = optional(whole(1, MAX_DELAY_MINUTES));

/** Events that only happen after a wait, with what to ask for when none is given. */
const WAIT_NEEDED: Partial<Record<ActionEventKind, string>> = {
  'agent.message_queued': 'Say how long a message must remain queued.',
  'agent.no_progress': 'Say how much time without progress to wait for.',
  'agent.idle': 'Say how much idle time to wait for.',
  'group_project.board_idle': 'Say how much idle time to wait for.',
};

function optionalText(v: unknown, field: string): string | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string') refuse(`${field} must be text.`);
  if (v.length > MAX_TEXT_LENGTH) refuse(`${field} is longer than ${MAX_TEXT_LENGTH} characters.`);
  return v;
}

function requiredText(v: unknown, field: string): string {
  if (typeof v === 'string' && !v.trim()) refuse(`${field} is required.`);
  return optionalText(v, field) ?? refuse(`${field} is required.`);
}

function readSource(event: ActionEventKind, raw: unknown): ActionEventSource {
  if (GROUP_PROJECT_EVENT_KINDS.includes(event)) {
    if (!isRecord(raw) || raw.kind !== 'group_project' || !nonEmpty(raw.groupProjectId)) refuse('Choose a group project to watch.');
    if (raw.topic !== undefined && (!nonEmpty(raw.topic) || event !== 'group_project.message_posted')) refuse('A topic filter is only for posted messages.');
    return { kind: 'group_project', groupProjectId: raw.groupProjectId, ...(typeof raw.topic === 'string' && { topic: raw.topic.trim() }) };
  }
  if (isRecord(raw) && raw.kind === 'group_project') refuse('A group project source is only for group project events.');
  if (DEVICE_EVENT_KINDS.includes(event)) {
    if (!isRecord(raw) || raw.kind !== 'device') refuse('Device events need a device source.');
    if (raw.deviceId !== undefined && !nonEmpty(raw.deviceId)) refuse('Give a device id from list_devices, or leave it out for any device.');
    if (raw.deviceKind !== undefined && raw.deviceKind !== 'computer' && raw.deviceKind !== 'phone') refuse('The device kind must be computer or phone.');
    return {
      kind: 'device',
      ...(typeof raw.deviceId === 'string' && { deviceId: raw.deviceId.trim().toLowerCase() }),
      ...((raw.deviceKind === 'computer' || raw.deviceKind === 'phone') && { deviceKind: raw.deviceKind }),
    };
  }
  if (isRecord(raw) && raw.kind === 'device') refuse('A device source is only for device events.');
  if (isRecord(raw) && raw.kind === 'any') {
    if (!ANY_AGENT_EVENT_KINDS.includes(event)) refuse('Any readable agent is only for finished or failed turns and quick agent finishes.');
    return { kind: 'any' };
  }
  if (APP_EVENT_KINDS.includes(event)) {
    if (event.startsWith('project.') && isRecord(raw) && raw.kind === 'project' && nonEmpty(raw.projectId)) {
      return { kind: 'project', projectId: raw.projectId };
    }
    return { kind: 'app' };
  }
  if (isRecord(raw) && raw.kind === 'agent' && nonEmpty(raw.agentId)) return { kind: 'agent', agentId: raw.agentId };
  if (isRecord(raw) && raw.kind === 'project' && nonEmpty(raw.projectId)) return { kind: 'project', projectId: raw.projectId };
  refuse('The trigger needs an agent or a project to watch.');
}

function optionalInteger(value: unknown, field: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (!whole(min, max)(value)) refuse(`${field} must be a whole number from ${min} to ${max}.`);
  return value;
}

export function isQuotaWindowKey(value: unknown): value is string {
  if (!nonEmpty(value) || value !== value.trim() || [...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) return false;
  return value === 'weekly' || value === 'fiveHour'
    || (value.startsWith('model:') && !!value.slice(6).trim())
    || /^bucket:[^|]+\|[^|]+\|[^|]+$/.test(value) && value.slice(7).split('|').every((part) => !!part.trim());
}

function readQuotaTrigger(raw: Record<string, unknown>): QuotaTrigger {
  const provider = QUOTA_TRIGGER_PROVIDERS.find((id) => id === raw.provider);
  if (!provider) refuse('Choose a provider that reports quota.');
  if (!isQuotaWindowKey(raw.windowKey)) refuse('Enter weekly, fiveHour, model:<id>, or bucket:<group>|<window>|<bucket> (up to 200 characters).');
  const thresholdPercent = optionalInteger(raw.thresholdPercent, 'Quota threshold', 1, 100);
  const { onLimitReached } = raw;
  if (!isFlag(onLimitReached)) refuse('When limit is reached must be true or false.');
  if (thresholdPercent === undefined && onLimitReached !== true) refuse('Set a quota threshold or enable When limit is reached.');
  const rearmPercent = optionalInteger(raw.rearmPercent, 'Quota re-arm', 0, (thresholdPercent ?? 100) - 1);
  const cooldownMinutes = optionalInteger(raw.cooldownMinutes, 'Quota cooldown', 1, 10080);
  return { kind: 'quota', provider, windowKey: raw.windowKey,
    ...(thresholdPercent !== undefined && { thresholdPercent }), ...(onLimitReached !== undefined && { onLimitReached }),
    ...(rearmPercent !== undefined && { rearmPercent }), ...(cooldownMinutes !== undefined && { cooldownMinutes }) };
}

function readHelperAutoRuleStep(raw: Record<string, unknown>): HelperAutoRuleStep {
  const operation = HELPER_AUTO_RULE_OPERATIONS.find((value) => value === raw.operation);
  if (!operation) refuse('Choose a helper Auto rule operation.');
  const provider = HELPER_AUTO_RULE_PROVIDERS.find((id) => id === raw.provider);
  if (raw.provider !== undefined && !provider) refuse('Choose a helper Auto provider.');
  const { ruleId } = raw;
  if (ruleId !== undefined && (typeof ruleId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(ruleId))) refuse('Enter a valid helper Auto rule ID.');
  const priority = optionalInteger(raw.priority, 'Helper Auto rule priority', HELPER_AUTO_RULE_PRIORITY_MIN, HELPER_AUTO_RULE_PRIORITY_MAX);
  if (operation === 'expire_provider' && !provider) refuse('Choose the helper Auto provider whose rules should expire.');
  if (operation === 'expire_rule' && !ruleId) refuse('Enter the helper Auto rule ID to expire.');
  if (operation === 'shift_priority' && (priority === undefined || (!provider && !ruleId))) refuse('Set a priority and choose a provider or rule ID.');
  return { kind: 'helper_auto_rule', operation,
    ...(provider && { provider }), ...(typeof ruleId === 'string' && { ruleId }), ...(priority !== undefined && { priority }) };
}

function readFailoverStep(raw: Record<string, unknown>): FailoverProviderStep {
  if (raw.allowLossyHandoff !== true) refuse('Provider failover requires explicit lossy summary handoff opt-in (allowLossyHandoff: true).');
  const { fallbackProviders, target } = raw;
  if (!Array.isArray(fallbackProviders) || fallbackProviders.length < 1 || fallbackProviders.length > 6
    || new Set(fallbackProviders).size !== fallbackProviders.length
    || !fallbackProviders.every((value) => FAILOVER_PROVIDERS.includes(value))) {
    refuse('Choose one to six distinct fallback providers that support chat.');
  }
  if (!isRecord(target)) refuse('Choose a provider failover target.');
  let destination: FailoverProviderStep['target'];
  if (target.kind === 'dispatcher') {
    const role = FAILOVER_DISPATCHER_ROLES.find((value) => value === target.role);
    if (target.role !== undefined && !role) refuse('Choose both Dispatcher roles, chat, or work.');
    destination = { kind: 'dispatcher', ...(role && { role }) };
  } else if (target.kind === 'agent' && nonEmpty(target.agentId) && !parseAgentAddress(target.agentId).machine) {
    destination = { kind: 'agent', agentId: target.agentId };
  } else refuse('Choose the Dispatcher or a local durable chat agent.');
  const minTargetHeadroomPercent = optionalInteger(raw.minTargetHeadroomPercent, 'Target headroom', 1, 95);
  const cooldownMinutes = optionalInteger(raw.cooldownMinutes, 'Failover cooldown', 5, 1440);
  return { kind: 'failover_provider', target: destination, fallbackProviders: [...fallbackProviders], allowLossyHandoff: true,
    ...(minTargetHeadroomPercent !== undefined && { minTargetHeadroomPercent }), ...(cooldownMinutes !== undefined && { cooldownMinutes }) };
}

function readTrigger(raw: unknown): ActionTrigger {
  if (!isRecord(raw)) refuse('A trigger is required.');
  if (raw.kind === 'quota') return readQuotaTrigger(raw);
  if (raw.kind === 'schedule') {
    const preset: SchedulePreset = SCHEDULE_PRESETS.includes(raw.preset as never) ? raw.preset as SchedulePreset : 'cron';
    if (typeof raw.cron !== 'string') refuse('A schedule needs a cron line.');
    if (raw.cron.length > MAX_CRON_LENGTH) refuse(`The schedule line is longer than ${MAX_CRON_LENGTH} characters.`);
    const parsed = parseCron(raw.cron);
    if (!parsed.ok) refuse(parsed.error);
    const cron = raw.cron.trim().split(/\s+/).join(' ');
    // A preset label must match its line, or the form would show a time the schedule doesn't use.
    const presetCron = preset === 'cron' ? null : presetToCron(preset, cronToPresetFields(preset, cron));
    const missed: MissedRunRule = MISSED_RUN_RULES.includes(raw.missed as never) ? raw.missed as MissedRunRule : 'skip';
    return { kind: 'schedule', preset: presetCron === cron ? preset : 'cron', cron, missed };
  }
  if (raw.kind === 'once') {
    if (!isInstant(raw.at)) refuse('A one-time action needs a date and time.');
    return { kind: 'once', at: Math.floor(raw.at) };
  }
  if (raw.kind === 'event') {
    if (!ACTION_EVENT_KINDS.includes(raw.event as never)) refuse('Pick what should happen.');
    const event = raw.event as ActionEventKind;
    const source = readSource(event, raw.source);
    const { delaySeconds = 0, coalesceSeconds, absenceMinutes, afterLocalTime, oncePerDay, throttle } = raw;
    const delayMinutes = raw.delayMinutes ?? 0;
    if (!isDelayMinutes(delayMinutes)) refuse(`The wait must be a whole number of minutes, up to ${MAX_DELAY_MINUTES}.`);
    if (raw.delaySeconds !== undefined && raw.delayMinutes !== undefined) refuse('Set the delay in seconds or minutes, not both.');
    if (!isDelaySeconds(delaySeconds)) refuse(`The wait must be a whole number of seconds, up to ${MAX_DELAY_MINUTES * 60}.`);
    const waits = delayMinutes > 0 || delaySeconds > 0;
    const waitNeeded = WAIT_NEEDED[event];
    if (waitNeeded && !waits) refuse(waitNeeded);
    if (source.kind === 'any' && (raw.delayMinutes !== undefined || raw.delaySeconds !== undefined)) {
      refuse('Any readable agent uses its coalescing window instead of Wait first.');
    }
    if (coalesceSeconds !== undefined && waits) refuse('Choose either a delay or a coalescing window, not both.');
    if (!isCoalesceSeconds(coalesceSeconds)) refuse(`The coalescing window must be whole seconds, from ${MIN_COALESCE_SECONDS} to ${MAX_COALESCE_SECONDS}.`);
    if (absenceMinutes !== undefined && event !== 'app.returned') refuse('An absence threshold is only for Clubhouse returning to use.');
    if (!isAbsenceMinutes(absenceMinutes)) refuse(`The absence must be a whole number of minutes, at least ${MIN_ABSENCE_MINUTES}.`);
    if (!isLocalTime(afterLocalTime)) refuse('The local time must be HH:MM, from 00:00 to 23:59.');
    if (!isFlag(oncePerDay)) refuse('Once per calendar day must be true or false.');
    if (!isThrottle(throttle)) refuse(`Throttle needs positive whole runs and minutes, up to ${MAX_DELAY_MINUTES} minutes.`);
    return {
      kind: 'event', event, source, ...(delayMinutes && { delayMinutes }),
      ...(GIT_EVENT_KINDS.includes(event) && nonEmpty(raw.branch) && { branch: raw.branch.trim() }),
      ...(delaySeconds && { delaySeconds }),
      ...(absenceMinutes !== undefined && { absenceMinutes }),
      ...(afterLocalTime !== undefined && { afterLocalTime }),
      ...(oncePerDay !== undefined && { oncePerDay }),
      ...(coalesceSeconds !== undefined && { coalesceSeconds }),
      ...(throttle && { throttle: { maxRuns: throttle.maxRuns, perMinutes: throttle.perMinutes } }),
    };
  }
  refuse('The trigger must be a schedule, an event, a quota threshold, or once.');
}

export const validateTrigger = (raw: unknown): Result<ActionTrigger> => resultOf(() => readTrigger(raw));

function readStep(raw: unknown, index: number): ActionStep {
  const label = `Step ${index + 1}`;
  if (!isRecord(raw)) refuse(`${label} needs a type.`);
  const agentId = () => nonEmpty(raw.agentId) ? raw.agentId : refuse(`${label} needs an agent.`);
  const message = () => requiredText(raw.text, `${label}’s message`);
  switch (raw.kind) {
    case 'group_post':
      if (!nonEmpty(raw.topic)) refuse(`${label} needs a topic.`);
      return { kind: 'group_post', topic: raw.topic.trim(), text: message() };
    case 'group_tap':
      return { kind: 'group_tap', agentId: agentId(), text: message() };
    case 'wake': {
      const target = agentId();
      const prompt = optionalText(raw.prompt, `${label}’s prompt`);
      return { kind: 'wake', agentId: target, ...(prompt?.trim() && { prompt }) };
    }
    case 'message': {
      const { delivery, latestOnly, maxWaitMinutes } = raw;
      const step = { kind: 'message' as const, agentId: agentId(), text: message() };
      if (!isDelivery(delivery)) refuse(`${label} delivery must be queue or steer.`);
      if (!isFlag(latestOnly)) refuse(`${label} latestOnly must be true or false.`);
      if (!isMaxWait(maxWaitMinutes)) refuse(`${label} max wait must be positive whole minutes, up to ${MAX_DELAY_MINUTES}.`);
      return {
        ...step,
        ...(delivery !== undefined && { delivery }),
        ...(latestOnly !== undefined && { latestOnly }),
        ...(maxWaitMinutes !== undefined && { maxWaitMinutes }),
      };
    }
    case 'sleep':
      return { kind: 'sleep', agentId: agentId() };
    case 'notify_dispatcher':
      return { kind: 'notify_dispatcher', text: message() };
    case 'helper_auto_rule': return readHelperAutoRuleStep(raw);
    case 'failover_provider': return readFailoverStep(raw);
    case 'notify':
      return { kind: 'notify', text: requiredText(raw.text, `${label}’s notice text`) };
    case 'quick': {
      if (!nonEmpty(raw.projectId)) refuse(`${label} needs a project to run in.`);
      const prompt = requiredText(raw.prompt, `${label}’s prompt`);
      if (raw.difficulty !== undefined && !isHelperDifficulty(raw.difficulty)) refuse(`${label} needs a difficulty of easy, medium or hard.`);
      if (raw.difficulty !== undefined && raw.orchestrator !== 'auto') refuse(`${label} uses difficulty only with Auto.`);
      if (raw.orchestrator === 'auto' && nonEmpty(raw.model)) refuse(`${label} uses Auto's model mapping, not a model override.`);
      return {
        kind: 'quick',
        projectId: raw.projectId,
        prompt,
        ...(nonEmpty(raw.worktreeAgentId) && { worktreeAgentId: raw.worktreeAgentId }),
        ...(nonEmpty(raw.orchestrator) && { orchestrator: raw.orchestrator }),
        ...(nonEmpty(raw.model) && { model: raw.model }),
        ...(isHelperDifficulty(raw.difficulty) && { difficulty: raw.difficulty }),
      };
    }
    default:
      refuse(`${label} needs a type.`);
  }
}

export interface ValidActionInput {
  name?: string;
  trigger: ActionTrigger;
  steps: ActionStep[];
  overlap: OverlapRule;
  enabled: boolean;
  endsAt?: number;
  maxRuns?: number;
}

function readActionInput(raw: unknown, options: { now?: number; allowPastEndsAt?: boolean }): ValidActionInput {
  if (!isRecord(raw)) refuse('An action is required.');
  const trigger = readTrigger(raw.trigger);
  const limits: { endsAt?: number; maxRuns?: number } = {};
  if (raw.endsAt !== undefined && raw.endsAt !== null) {
    if (trigger.kind === 'once') refuse('One-time actions cannot have an end time.');
    if (!isInstant(raw.endsAt)) refuse('The end time must be an absolute timestamp in milliseconds.');
    if (!options.allowPastEndsAt && raw.endsAt <= (options.now ?? Date.now())) refuse('Pick an end time in the future.');
    limits.endsAt = raw.endsAt;
  }
  if (raw.maxRuns !== undefined && raw.maxRuns !== null) {
    if (trigger.kind === 'once') refuse('One-time actions cannot have a run limit.');
    if (!whole(1)(raw.maxRuns)) refuse('The run limit must be a positive whole number.');
    limits.maxRuns = raw.maxRuns;
  }
  if (!Array.isArray(raw.steps) || raw.steps.length === 0) refuse('Add at least one step.');
  if (raw.steps.length > MAX_ACTION_STEPS) refuse(`An action has at most ${MAX_ACTION_STEPS} steps.`);
  const steps = Array.from(raw.steps, readStep);
  let name: string | undefined;
  if (raw.name !== undefined && raw.name !== null) {
    if (typeof raw.name !== 'string') refuse('The name must be text.');
    const trimmed = raw.name.trim();
    if (trimmed.length > MAX_NAME_LENGTH) refuse(`The name is longer than ${MAX_NAME_LENGTH} characters.`);
    if (trimmed) name = trimmed;
  }
  return { name, trigger, steps, overlap: raw.overlap === 'queue' ? 'queue' : 'skip', enabled: raw.enabled !== false, ...limits };
}

/** Check and normalize action input. Unknown fields are dropped. */
export function validateActionInput(raw: unknown, options: { now?: number; allowPastEndsAt?: boolean } = {}): Result<ValidActionInput> {
  return resultOf(() => readActionInput(raw, options));
}

/** Throwing form, for callers that report ActionError. */
export function assertActionInput(raw: unknown, now = Date.now()): ValidActionInput {
  return readActionInput(raw, { now });
}

/**
 * Keep the newest runs: at most HISTORY_MAX_RUNS within HISTORY_MAX_AGE_MS,
 * whichever leaves fewer. A run still going is always kept.
 */
export function trimHistory(runs: ActionRun[], now: number): ActionRun[] {
  const newestFirst = [...runs].sort((a, b) => (b.deliveryUpdatedAt ?? b.startedAt) - (a.deliveryUpdatedAt ?? a.startedAt));
  const kept: ActionRun[] = [];
  for (const run of newestFirst) {
    const fresh = now - (run.deliveryUpdatedAt ?? run.startedAt) <= HISTORY_MAX_AGE_MS;
    if (run.outcome === 'running' || (fresh && kept.length < HISTORY_MAX_RUNS)) kept.push(run);
  }
  return kept;
}
