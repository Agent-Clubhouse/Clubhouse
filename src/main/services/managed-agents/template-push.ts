/**
 * What pushing an edited template does: the changes the edit makes, and for each agent made from
 * the template, which of them apply, what an earlier push left it without, and why one is skipped.
 */
import { type GrantChange, type TemplateGrant } from '../../../shared/agent-grant-changes';
import { withAccess } from '../../../shared/agent-access';
import type {
  ManagedAgentSetup, ManagedTemplate, ManagedTemplateChange, ManagedTemplateSettings,
} from '../../../shared/managed-agents-types';
import type { DurableAgentConfig } from '../../../shared/types';
import { templateLayerGrants } from '../agent-template-grants';
import { canonicalHash } from '../asset-catalog/canonical-hash';
import { agentAccess, getDefaultAccess, getPermissionMode } from '../free-agent-settings';
import type { MissedChange, MissedPush } from './missed-pushes';
import { KINDS, LIST_OF_KIND, listOf, replaceIn } from './setup-lists';
import { flattenSettings, grantByKey, grantChangeLabel, settingLabel, settingsOf, type SettingLabeler } from './template-settings';

/** What a push does for one agent, worked out from the agent as it was read. */
export interface AgentPush {
  changes: ManagedTemplateChange[];
  /** Those of `changes` that would change this agent. */
  applicable: ManagedTemplateChange[];
  /** The settings patch for the caller to apply. */
  settings: ManagedTemplateSettings;
  /** What the agent is without if this push does not reach it. */
  missed: Pick<MissedPush, 'changes' | 'grants'>;
}

interface PushEdit {
  current: Pick<ManagedTemplate, 'settings'>;
  next: Pick<ManagedTemplate, 'setup' | 'settings'>;
  diff: ManagedTemplateChange[];
  changes: ManagedTemplateChange[];
  nameOf: (id: string) => string;
  label: SettingLabeler;
}

export const changeKey = (c: ManagedTemplateChange): string => c.kind === 'setting' ? `setting:${c.key}` : c.kind === 'order' ? 'order' : `part:${c.part}:${c.id}`;

/** The edit's changes, plus what this agent is still without from earlier pushes and still lacks. */
export function planAgentPush(edit: PushEdit, missed: readonly MissedPush[], agent: DurableAgentConfig, projectPath: string): AgentPush {
  const { current, next, diff, label } = edit;
  const appliesIn = (all: ManagedTemplateChange[]) => all.filter((c) => pushApplies(c, agent, all, next.settings, label, projectPath));
  // `before` holds the settings a removal is read from.
  const push = (changes: ManagedTemplateChange[], before: ManagedTemplateSettings): AgentPush => {
    const applicable = appliesIn(changes);
    return { changes, applicable, settings: pushSettings(agent, before, next.settings, changes), missed: missedFrom(applicable, before, next.settings) };
  };
  const mine = missed.filter((m) => m.projectPath === projectPath && m.agentId === agent.id);
  const edited = new Set(diff.map(changeKey));
  const again = new Map<string, ManagedTemplateChange>();
  for (const entry of mine) {
    for (const item of entry.changes) {
      const change = stillWanted(item, entry, edit);
      if (change && !edited.has(changeKey(change))) again.set(changeKey(change), change);
    }
  }
  if (again.size === 0) return push(edit.changes, current.settings);
  const all = withEffortFollowingModel([...diff, ...again.values()], next.settings, label);
  const always = new Set(edit.changes.map(changeKey));
  const lacks = appliesIn(all);
  const grants = mine.flatMap((m) => m.grants ?? []);
  return push(all.filter((c) => always.has(changeKey(c)) || lacks.includes(c)),
    grants.length > 0 ? { ...current.settings, grants: [...(current.settings.grants ?? []), ...grants] } : current.settings);
}

/** A missed change against the template being pushed, or null once the template says something else. */
function stillWanted(missed: MissedChange, entry: MissedPush, { next, nameOf, label }: PushEdit): ManagedTemplateChange | null {
  if ('part' in missed) {
    if (listOf(next.setup, missed.part).includes(missed.id) !== missed.add) return null;
    return { kind: missed.add ? 'add' : 'remove', part: missed.part, id: missed.id, name: nameOf(missed.id) };
  }
  const value = missed.key === 'plugins' ? next.setup.plugins ?? [] : flattenSettings(next.settings)[missed.key];
  if (JSON.stringify(value ?? null) !== JSON.stringify(missed.value)) return null;
  const grant = missed.key.startsWith('grants.') ? grantByKey(next.settings, missed.key) ?? grantByKey({ grants: entry.grants }, missed.key) : undefined;
  return { kind: 'setting', key: missed.key, from: missed.from, to: missed.key === 'plugins' ? JSON.stringify(value) : label(missed.key, value), ...(grant && { label: grantChangeLabel(grant) }), ...(missed.key === 'isolateMcps' && { label: 'Isolate MCPs' }) };
}

function missedFrom(applicable: ManagedTemplateChange[], before: ManagedTemplateSettings, next: ManagedTemplateSettings): AgentPush['missed'] {
  const values = flattenSettings(next);
  const changes: MissedChange[] = [];
  const grants: TemplateGrant[] = [];
  for (const c of applicable) {
    // What follows a model change is worked out again from that change; order is never pushed.
    if (c.kind === 'order' || (c.kind === 'setting' && c.followsModel)) continue;
    if (c.kind !== 'setting') { changes.push({ part: c.part, id: c.id, add: c.kind === 'add' }); continue; }
    changes.push({ key: c.key, from: c.from, value: c.key === 'plugins' ? JSON.parse(c.to) : values[c.key] ?? null });
    const gone = c.key.startsWith('grants.') && values[c.key] === undefined ? grantByKey(before, c.key) : undefined;
    if (gone) grants.push(gone);
  }
  return { changes, ...(grants.length > 0 && { grants }) };
}

export function diffTemplates(
  current: Pick<ManagedTemplate, 'setup' | 'settings'>,
  next: Pick<ManagedTemplate, 'setup' | 'settings'>,
  nameOf: (id: string) => string,
  label: SettingLabeler = (_key, value) => settingLabel(value),
): ManagedTemplateChange[] {
  const changes: ManagedTemplateChange[] = [];
  for (const kind of KINDS) {
    const before = listOf(current.setup, kind);
    const after = listOf(next.setup, kind);
    for (const id of after) if (!before.includes(id)) changes.push({ kind: 'add', part: kind, id, name: nameOf(id) });
    for (const id of before) if (!after.includes(id)) changes.push({ kind: 'remove', part: kind, id, name: nameOf(id) });
  }
  if (canonicalHash(current.setup.plugins ?? []) !== canonicalHash(next.setup.plugins ?? [])) changes.push({ kind: 'setting', key: 'plugins', label: 'Managed plugins', from: JSON.stringify(current.setup.plugins ?? []), to: JSON.stringify(next.setup.plugins ?? []) });
  const shared = next.setup.blocks.filter((id) => current.setup.blocks.includes(id));
  const sharedBefore = current.setup.blocks.filter((id) => next.setup.blocks.includes(id));
  if (shared.join('\n') !== sharedBefore.join('\n')) changes.push({ kind: 'order' });
  const a = flattenSettings(current.settings);
  const b = flattenSettings(next.settings);
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (JSON.stringify(a[key]) === JSON.stringify(b[key])) continue;
    const grant = key.startsWith('grants.') ? grantByKey(next.settings, key) ?? grantByKey(current.settings, key) : undefined;
    changes.push({ kind: 'setting', key, from: label(key, a[key]), to: label(key, b[key]), ...(grant && { label: grantChangeLabel(grant) }), ...(key === 'isolateMcps' && { label: 'Isolate MCPs', from: a[key] === false ? 'Off' : 'On', to: b[key] === false ? 'Off' : 'On' }) });
  }
  return changes;
}

/** An agent's setup with a push's part and plugin changes made. */
export function withPushed(setup: ManagedAgentSetup, changes: ManagedTemplateChange[], plugins: ManagedAgentSetup['plugins']): ManagedAgentSetup {
  let out = setup;
  for (const change of changes) {
    if (change.kind === 'add') {
      const list = listOf(out, change.part);
      if (!list.includes(change.id)) out = { ...out, [LIST_OF_KIND[change.part]]: [...list, change.id] };
    } else if (change.kind === 'remove') {
      out = replaceIn(out, change.id, null);
    } else if (change.kind === 'setting' && change.key === 'plugins') {
      out = { ...out, plugins };
    }
  }
  return out;
}

/** The exact settings patch used by bulk authorization and by each consumer write. */
export function pushSettings(agent: DurableAgentConfig, current: ManagedTemplateSettings, next: ManagedTemplateSettings, changes: ManagedTemplateChange[]): ManagedTemplateSettings {
  const settings: ManagedTemplateSettings = {};
  for (const change of changes) {
    if (change.kind === 'setting' && !isModelBound(change.key)) mergeSetting(settings, next, change.key, current);
  }
  for (const key of MODEL_BOUND_SETTINGS) {
    const { send } = modelBoundOutcome(key, agent, changes, next);
    if (send !== undefined) settings[key] = send;
  }
  return settings;
}

/**
 * Add one changed setting to what gets applied. A setting the template no
 * longer sets goes back to the default: null for orchestration fields, auto-sleep
 * and the helper template, the CLI default model, the Default access (#2998). The
 * CLI is never unset. Effort and Context go by modelBoundOutcome instead.
 */
function mergeSetting(out: ManagedTemplateSettings, from: ManagedTemplateSettings, key: string, before?: ManagedTemplateSettings): void {
  if (key.startsWith('grants.')) {
    // One the template no longer sets is taken away (null); the agent goes back to its default for it.
    const set = grantByKey(from, key);
    const gone = set ? undefined : grantByKey(before, key);
    const entry = set ?? (gone && { ...gone, mode: null });
    if (entry) out.grants = [...(out.grants ?? []), { action: entry.action, target: entry.target, mode: entry.mode }];
    return;
  }
  if (key.startsWith('orchestration.')) {
    const k = key.slice('orchestration.'.length);
    const value = (from.orchestration as Record<string, unknown> | undefined)?.[k];
    out.orchestration = { ...(out.orchestration ?? {}), [k]: value === undefined ? null : value } as ManagedTemplateSettings['orchestration'];
    return;
  }
  if (key === 'sandbox') out.sandbox = from.sandbox ?? null;
  else if (key === 'approvalPolicy') out.approvalPolicy = from.approvalPolicy ?? null;
  else if (key === 'model') out.model = from.model ?? 'default';
  else if (key === 'access') out.access = withAccess(from, getPermissionMode()).access ?? getDefaultAccess();
  else if (key === 'isolateMcps') out.isolateMcps = from.isolateMcps !== false;
  else if (key === 'idleSleep') out.idleSleep = from.idleSleep ?? null;
  else if (key === 'helperTemplateId') out.helperTemplateId = from.helperTemplateId ?? null;
  else if (key === 'orchestrator' && from.orchestrator) out.orchestrator = from.orchestrator;
}

// ── Settings that belong to one model ──

const modelOf = (model: string | undefined): string => (model && model !== 'default' ? model : 'default');

/** Settings whose value is for one model: Context belongs to the template's CLI and model as effort does. */
const MODEL_BOUND_SETTINGS = ['effort', 'contextWindow'] as const;
type ModelBoundSetting = typeof MODEL_BOUND_SETTINGS[number];
const isModelBound = (key: string): key is ModelBoundSetting => (MODEL_BOUND_SETTINGS as readonly string[]).includes(key);

/**
 * What a push does to an agent's effort or Context. An effort is for one model: the
 * template's effort goes only to an agent that will run the template's model
 * (on its CLI, when the template names one), so an agent that chose its own
 * model keeps its effort. A pushed model or CLI change that changes the agent's
 * model clears its effort (updateDurableConfig does), so the template's effort,
 * when it has one for that model, is sent with it.
 */
function modelBoundOutcome(key: ModelBoundSetting, agent: DurableAgentConfig, changes: ManagedTemplateChange[], next: ManagedTemplateSettings): { send?: string | null; skipped?: string; resets: boolean } {
  const has = (k: string) => changes.some((c) => c.kind === 'setting' && c.key === k && !c.followsModel);
  const cliAfter = has('orchestrator') && next.orchestrator ? next.orchestrator : agent.orchestrator;
  const cliChanges = (cliAfter ?? '') !== (agent.orchestrator ?? '');
  // A new CLI without a model clears the agent's model too.
  const modelAfter = has('model') ? modelOf(next.model) : cliChanges ? 'default' : modelOf(agent.model);
  const moves = cliChanges || modelAfter !== modelOf(agent.model);
  // Only a new CLI counts as resetting Context.
  const resets = key === 'effort' ? moves : cliChanges;
  const edited = has(key);
  const value = next[key];
  if (edited && value == null) return { send: null, resets };
  if (!value || !(edited || moves)) return { resets };
  const fits = (!next.orchestrator || next.orchestrator === cliAfter) && modelAfter === modelOf(next.model);
  if (fits) return { send: value, resets };
  if (key === 'contextWindow') return { resets, skipped: 'Context not applied: it runs another CLI or model' };
  return { resets, ...(edited && { skipped: 'effort not applied: it runs another model' }) };
}

/** A pushed model or CLI change with no effort edit: say what happens to the effort. */
export function withEffortFollowingModel(changes: ManagedTemplateChange[], next: ManagedTemplateSettings, label: SettingLabeler): ManagedTemplateChange[] {
  const touchesModel = changes.some((c) => c.kind === 'setting' && (c.key === 'model' || c.key === 'orchestrator'));
  const effortEdited = changes.some((c) => c.kind === 'setting' && c.key === 'effort');
  if (touchesModel && next.contextWindow && !changes.some(c => c.kind === 'setting' && c.key === 'contextWindow')) {
    changes = [...changes, { kind: 'setting', key: 'contextWindow', from: 'rechecked for the new CLI/model', to: label('contextWindow', next.contextWindow), followsModel: true }];
  }
  if (!touchesModel || effortEdited) return changes;
  // "CLI default" when the template has no effort, else its level, sent with the model.
  return [...changes, { kind: 'setting', key: 'effort', from: 'reset by the new model', to: label('effort', next.effort), followsModel: true }];
}

// ── What a change does to one agent ──

export function pushApplies(change: ManagedTemplateChange, agent: DurableAgentConfig, changes: ManagedTemplateChange[], next: ManagedTemplateSettings, label: SettingLabeler, projectPath: string): boolean {
  if (change.kind !== 'setting' || !isModelBound(change.key)) return applies(change, agent, label, projectPath);
  const key = change.key;
  const o = modelBoundOutcome(key, agent, changes, next);
  if (o.send !== undefined) return o.resets || label(key, o.send) !== label(key, agent[key]);
  // Nothing sent: it changes only when a new model or CLI clears one it has.
  return o.resets && !!agent[key];
}

function applies(change: ManagedTemplateChange, agent: DurableAgentConfig, label: SettingLabeler, projectPath: string): boolean {
  const setup = agent.managed!;
  if (change.kind === 'add') return !listOf(setup, change.part).includes(change.id);
  if (change.kind === 'remove') return listOf(setup, change.part).includes(change.id);
  if (change.kind === 'order') return false;
  if (change.key === 'plugins') return JSON.stringify(setup.plugins ?? []) !== change.to;
  // Back to no level: the agent goes to the Default access, so one already there doesn't change.
  if (change.key === 'access' && change.to === label('access', undefined)) return agentAccess(agent, projectPath) !== getDefaultAccess();
  // A permission is compared with what the agent's template layer sets, not with the person's own change over it (#2971).
  const flat = change.key.startsWith('grants.')
    ? flattenSettings({ grants: templateGrantsOf(agent.id) })
    : flattenSettings(settingsOf(agent, projectPath));
  return label(change.key, flat[change.key]) !== change.to;
}

function templateGrantsOf(agentId: string): GrantChange[] {
  try {
    return templateLayerGrants(agentId);
  } catch {
    // telemetry-exempt: counted as not set, so the push writes it.
    return [];
  }
}

export function describeSkipped(change: ManagedTemplateChange, agent: DurableAgentConfig, changes: ManagedTemplateChange[], next: ManagedTemplateSettings): string {
  if (change.kind !== 'setting' || !isModelBound(change.key)) return describeAlready(change);
  const { skipped } = modelBoundOutcome(change.key, agent, changes, next);
  if (skipped) return skipped;
  if (!change.followsModel) return describeAlready(change);
  return change.key === 'effort' ? 'model unchanged, effort kept' : 'CLI/model unchanged, Context kept';
}

function describeAlready(change: ManagedTemplateChange): string {
  if (change.kind === 'add') return `already has ${change.name}`;
  if (change.kind === 'remove') return `already has no ${change.name}`;
  if (change.kind === 'order') return 'order not pushed';
  return `${change.label ?? change.key} already ${change.to}`;
}
