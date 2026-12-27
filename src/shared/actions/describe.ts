/**
 * Actions in plain words (#2918): schedule presets, trigger and step lines for
 * the list ("Weekdays at 9:00 AM → Wake pm with a prompt"), and the suggested
 * name. Copy avoids "automation", "cron job" and "hook", except the
 * "Custom (cron)" option.
 */

import { describeCron, formatClock, parseCron } from './cron';
import { DEFAULT_ABSENCE_MINUTES, DEFAULT_COALESCE_SECONDS } from './types';
import type {
  ActionEventKind,
  ActionEventSource,
  ActionOwner,
  ActionStep,
  MessageStep,
  ActionTrigger,
  MissedRunRule,
  OverlapRule,
  SchedulePreset,
} from './types';

// ── Presets ─────────────────────────────────────────────────────────────────

export interface PresetFields {
  /** 0–23. Unused by hourly. */
  hour: number;
  minute: number;
  /** 0 (Sunday) to 6. Weekly only. */
  weekday: number;
}

export const DEFAULT_PRESET_FIELDS: PresetFields = { hour: 9, minute: 0, weekday: 1 };

/** The cron line a preset is stored as. Custom returns null: the person types it. */
export function presetToCron(preset: SchedulePreset, f: PresetFields): string | null {
  switch (preset) {
    case 'daily': return `${f.minute} ${f.hour} * * *`;
    case 'weekdays': return `${f.minute} ${f.hour} * * 1-5`;
    case 'weekly': return `${f.minute} ${f.hour} * * ${f.weekday}`;
    case 'hourly': return `${f.minute} * * * *`;
    case 'cron': return null;
  }
}

/** Read a preset's fields back from its cron line, for the edit form. */
export function cronToPresetFields(preset: SchedulePreset, cron: string): PresetFields {
  const parts = cron.trim().split(/\s+/);
  const num = (s: string | undefined, fallback: number) => (s && /^\d+$/.test(s) ? Number(s) : fallback);
  if (preset === 'cron' || parts.length !== 5) return { ...DEFAULT_PRESET_FIELDS };
  return {
    minute: num(parts[0], DEFAULT_PRESET_FIELDS.minute),
    hour: num(parts[1], DEFAULT_PRESET_FIELDS.hour),
    weekday: num(parts[4], DEFAULT_PRESET_FIELDS.weekday),
  };
}

export const PRESET_LABELS: Record<SchedulePreset, string> = {
  daily: 'Every day',
  weekdays: 'Weekdays',
  weekly: 'Every week',
  hourly: 'Every hour',
  cron: 'Custom (cron)',
};

export const MISSED_RUN_LABELS: Record<MissedRunRule, string> = {
  skip: 'Skip missed times',
  once: 'Run once when Clubhouse opens',
  each: 'Run each missed time, up to 10',
};

export const OVERLAP_LABELS: Record<OverlapRule, string> = {
  skip: 'Skip this run',
  queue: 'Run it after the current run',
};

// ── Names for things ────────────────────────────────────────────────────────

/** Looks up display names. Unknown ids fall back to a generic word. */
export interface ActionNames {
  agent(agentId: string): string | undefined;
  project(projectId: string): string | undefined;
  groupProject?(id: string): string | undefined;
  /** The Dispatcher's display name, when it has one ("Navi"). */
  dispatcher?(): string | undefined;
  device?(deviceId: string): string | undefined;
}

const NO_NAMES: ActionNames = { agent: () => undefined, project: () => undefined };

function agentName(names: ActionNames, id: string): string {
  return names.agent(id) ?? 'an agent';
}

function sourceText(source: ActionEventSource, names: ActionNames): string {
  if (source.kind === 'device') return source.deviceId ? names.device?.(source.deviceId) ?? 'a specific device'
    : source.deviceKind === 'computer' ? 'any computer' : source.deviceKind === 'phone' ? 'any phone' : 'any device';
  if (source.kind === 'any') return 'any readable agent';
  if (source.kind === 'agent') return agentName(names, source.agentId);
  if (source.kind === 'project') return `any agent in ${names.project(source.projectId) ?? 'a project'}`;
  if (source.kind === 'group_project') return `${names.groupProject?.(source.groupProjectId) ?? 'a group project'}${source.topic ? `, topic ${source.topic},` : ''}`;
  return 'Clubhouse';
}

/** "release-lead", "any agent in web" — what the event is about, for the sentence. */
const EVENT_PHRASES: Record<ActionEventKind, string> = {
  'agent.woke': 'wakes',
  'agent.slept': 'goes to sleep',
  'agent.created': 'is created',
  'agent.deleted': 'is deleted',
  'agent.turn_ended': 'finishes a turn',
  'agent.turn_failed': 'has a turn fail',
  'agent.idle': 'goes idle',
  'agent.no_progress': 'makes no progress',
  'agent.message_queued': 'has a message still queued',
  'agent.waiting': 'waits on you',
  'agent.error': 'hits an error',
  'agent.compacted': 'compacts its context',
  'agent.quick_finished': 'finishes a quick run',
  'helper.finished': 'has a helper finish',
  'group_project.message_posted': 'gets a message',
  'group_project.member_joined': 'gets a member',
  'group_project.member_left': 'loses a member',
  'group_project.board_idle': 'has a quiet board',
  'git.commit': 'gets a new commit',
  'git.branch_switched': 'switches branch',
  'git.remote_updated': 'is pushed, pulled or fetched',
  'device.online': 'comes online',
  'device.offline': 'goes offline',
  'app.started': 'starts',
  'app.returned': 'returns to use',
  'project.added': 'is added',
  'project.removed': 'is removed',
};

/** "goes to sleep", "gets a new commit": the event as the end of a sentence about its subject. */
export function eventPhrase(kind: ActionEventKind): string {
  return EVENT_PHRASES[kind];
}

/** Labels for the grouped event menu. */
export const EVENT_LABELS = {
  'agent.woke': 'Wakes',
  'agent.slept': 'Goes to sleep',
  'agent.created': 'Is created',
  'agent.deleted': 'Is deleted',
  'agent.turn_ended': 'Finishes a turn',
  'agent.turn_failed': 'Has a turn fail',
  'agent.idle': 'Goes idle for a while',
  'agent.no_progress': 'Makes no progress for a while',
  'agent.message_queued': 'A queued message is not picked up',
  'agent.waiting': 'Waits on you',
  'agent.error': 'Hits an error',
  'agent.compacted': 'Compacts its context',
  'agent.quick_finished': 'A quick agent finishes',
  'helper.finished': 'A helper finishes',
  'group_project.message_posted': 'A message is posted',
  'group_project.member_joined': 'A member joins',
  'group_project.member_left': 'A member leaves',
  'group_project.board_idle': 'The board is idle',
  'git.commit': 'New commit',
  'git.branch_switched': 'Branch switched',
  'git.remote_updated': 'Pushed, pulled or fetched',
  'device.online': 'A device comes online',
  'device.offline': 'A device goes offline',
  'app.started': 'Clubhouse starts',
  'app.returned': 'Clubhouse returns to use',
  'project.added': 'A project is added',
  'project.removed': 'A project is removed',
};

function formatMinutes(minutes: number): string {
  if (minutes % (24 * 60) === 0) {
    const d = minutes / (24 * 60);
    return d === 1 ? '1 day' : `${d} days`;
  }
  if (minutes % 60 === 0) {
    const h = minutes / 60;
    return h === 1 ? '1 hour' : `${h} hours`;
  }
  return minutes === 1 ? '1 minute' : `${minutes} minutes`;
}

function formatDateTime(at: number): string {
  const d = new Date(at);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${months[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()} at ${formatClock(d.getHours(), d.getMinutes())}`;
}

/** The trigger in plain words, e.g. "Weekdays at 9:00 AM", "30 minutes after release-lead goes to sleep". */
export function describeTrigger(trigger: ActionTrigger, names: ActionNames = NO_NAMES): string {
  if (trigger.kind === 'schedule') {
    return parseCron(trigger.cron).ok ? describeCron(trigger.cron) : `Custom (cron): ${trigger.cron}`;
  }
  if (trigger.kind === 'once') return `Once, ${formatDateTime(trigger.at)}`;
  if (trigger.kind === 'quota') {
    const condition = [
      trigger.thresholdPercent !== undefined && `${trigger.thresholdPercent}% used`,
      trigger.onLimitReached && 'provider reports the limit reached',
    ].filter(Boolean).join(' or ');
    return `When ${trigger.provider} ${trigger.windowKey} reaches ${condition}`;
  }
  const src = trigger.source;
  let subject: string;
  if (trigger.event.startsWith('app.')) subject = 'Clubhouse';
  else if (trigger.event.startsWith('project.')) subject = src.kind === 'project' ? names.project(src.projectId) ?? 'a project' : 'a project';
  else if (trigger.event.startsWith('git.')) {
    subject = src.kind === 'agent' ? `${agentName(names, src.agentId)}’s worktree`
      : src.kind === 'project' ? names.project(src.projectId) ?? 'a project' : 'a project';
  } else subject = sourceText(src, names);
  const branch = trigger.branch && trigger.event.startsWith('git.') ? ` (${trigger.branch})` : '';
  const absence = trigger.event === 'app.returned' ? ` after at least ${formatMinutes(trigger.absenceMinutes ?? DEFAULT_ABSENCE_MINUTES)} away` : '';
  const what = `${subject} ${EVENT_PHRASES[trigger.event]}${branch}${absence}`;
  const delay = trigger.delaySeconds !== undefined ? `${trigger.delaySeconds} ${trigger.delaySeconds === 1 ? 'second' : 'seconds'}`
    : trigger.delayMinutes ? formatMinutes(trigger.delayMinutes) : undefined;
  let description = trigger.event === 'agent.idle'
    ? `${subject} goes idle for ${delay ?? formatMinutes(0)}`
    : trigger.event === 'agent.message_queued' ? `${subject} has a message queued for ${delay ?? formatMinutes(0)}`
    : trigger.event === 'agent.no_progress' ? `${subject} makes no progress for ${delay ?? formatMinutes(0)}`
    : delay ? `${delay} after ${what}` : `When ${what}`;
  if (src.kind === 'any') description += `, grouped for ${trigger.coalesceSeconds ?? DEFAULT_COALESCE_SECONDS} seconds from the first ${trigger.event === 'agent.quick_finished' ? 'finish' : 'turn'}`;
  else if (trigger.coalesceSeconds !== undefined) description += `, grouped for ${trigger.coalesceSeconds} seconds from the first event`;
  if (trigger.throttle) description += `, at most ${trigger.throttle.maxRuns} ${trigger.throttle.maxRuns === 1 ? 'run' : 'runs'} per ${formatMinutes(trigger.throttle.perMinutes)} (sliding window)`;
  if (trigger.afterLocalTime) {
    const [hour, minute] = trigger.afterLocalTime.split(':').map(Number);
    description += `, at or after ${formatClock(hour, minute)} local time`;
  }
  if (trigger.oncePerDay) description += ", once per calendar day; moving the clock back doesn't give an extra run";
  return description;
}

function describeDelivery(step: MessageStep): string {
  let description = step.delivery === 'steer' ? ', steer when busy' : step.delivery === 'queue' ? ', queue when busy' : '';
  if (step.latestOnly) description += ', keep only the latest queued message';
  if (step.maxWaitMinutes !== undefined) description += `, expire after ${formatMinutes(step.maxWaitMinutes)} queued`;
  return description;
}

/** One step in plain words, e.g. "Wake pm with a prompt". */
export function describeStep(step: ActionStep, names: ActionNames = NO_NAMES): string {
  switch (step.kind) {
    case 'group_post': return `Post to ${step.topic}`;
    case 'group_tap': return `Tap ${agentName(names, step.agentId)}`;
    case 'wake': return `Wake ${agentName(names, step.agentId)}${step.prompt ? ' with a prompt' : ''}`;
    case 'message': return `Message ${agentName(names, step.agentId)}${describeDelivery(step)}`;
    case 'sleep': return `Put ${agentName(names, step.agentId)} to sleep`;
    case 'notify': return 'Notify you';
    case 'notify_dispatcher': return 'Notify the Dispatcher';
    case 'helper_auto_rule': {
      const target = step.operation === 'expire_provider' ? step.provider : step.ruleId ?? step.provider;
      return step.operation === 'shift_priority' ? `Set helper Auto rule priority for ${target} to ${step.priority}` : `Expire helper Auto rules for ${target}`;
    }
    case 'failover_provider': {
      const target = step.target.kind === 'dispatcher' ? `Dispatcher (${step.target.role ?? 'both'})` : agentName(names, step.target.agentId);
      return `Move ${target} using a lossy summary handoff, trying ${step.fallbackProviders.join(', ')} in order`;
    }
    case 'quick': {
      const where = step.worktreeAgentId
        ? `in ${agentName(names, step.worktreeAgentId)}’s worktree`
        : `in ${names.project(step.projectId) ?? 'a project'}`;
      return `Start a quick agent ${where}${step.orchestrator === 'auto' ? ` using Auto (${step.difficulty ?? 'medium'})` : ''}`;
    }
  }
}

export function describeSteps(steps: ActionStep[], names: ActionNames = NO_NAMES): string {
  return steps.map((s, i) => {
    const text = describeStep(s, names);
    return i === 0 ? text : text.charAt(0).toLowerCase() + text.slice(1);
  }).join(', then ');
}

/** The list line: "Weekdays at 9:00 AM → Wake pm with a prompt". A subscription (#3042) reads "→ Tell pm". */
export function describeLimits(a: { endsAt?: number; maxRuns?: number; runsUsed?: number }): string {
  const parts: string[] = [];
  if (a.maxRuns !== undefined) {
    const remaining = Math.max(0, a.maxRuns - (a.runsUsed ?? 0));
    parts.push(`${remaining} of ${a.maxRuns} runs remaining`);
  }
  if (a.endsAt !== undefined) parts.push(`Ends ${formatDateTime(a.endsAt)}`);
  return parts.join('. ');
}

export function describeAction(a: { trigger: ActionTrigger; steps: ActionStep[]; subscription?: true; owner?: ActionOwner; endsAt?: number; maxRuns?: number; runsUsed?: number }, names: ActionNames = NO_NAMES): string {
  const limits = describeLimits(a);
  const suffix = limits ? `. ${limits}` : '';
  const step = a.steps[0];
  if (a.subscription && a.steps.length === 1 && step?.kind === 'message') {
    const who = names.agent(step.agentId) ?? (a.owner?.kind === 'dispatcher' || a.owner?.kind === 'app' ? names.dispatcher?.() || 'the Dispatcher' : 'an agent');
    return `${describeTrigger(a.trigger, names)} → Tell ${who}${describeDelivery(step)}${suffix}`;
  }
  return `${describeTrigger(a.trigger, names)} → ${describeSteps(a.steps, names)}${suffix}`;
}

/** A suggested name, e.g. "After release-lead sleeps, start a quick agent". Editable. */
export function suggestActionName(a: { trigger: ActionTrigger; steps: ActionStep[] }, names: ActionNames = NO_NAMES): string {
  const first = a.steps[0] ? describeStep(a.steps[0], names) : 'Do something';
  const firstLower = first.charAt(0).toLowerCase() + first.slice(1);
  const t = a.trigger;
  let lead: string;
  if (t.kind === 'schedule' || t.kind === 'quota') lead = describeTrigger(t, names);
  else if (t.kind === 'once') lead = 'Once';
  else if (t.event === 'agent.idle' || t.event === 'agent.no_progress') lead = `When ${sourceText(t.source, names)} ${eventPhrase(t.event)}`;
  else lead = `After ${describeTrigger({ ...t, delayMinutes: undefined, delaySeconds: undefined }, names).replace(/^When /, '')}`;
  const name = `${lead}, ${firstLower}`;
  return name.length > 80 ? `${name.slice(0, 79)}…` : name;
}
