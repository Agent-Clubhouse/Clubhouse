import { isGrantAction, SCRIBE_ALLOWED_ACTIONS, widerOrSame, type Grant, type GrantAction, type GrantMode, type GrantTarget } from './agent-grants';

/**
 * Changes to an agent's Clubhouse permissions (#2971, part of #2921), saved
 * in the app's data folder (agent-grants-store). Three layers, each over the
 * one before:
 * - the default grants (`default-grants.ts`), from what the agent is;
 * - `template`: what the template it was made from sets, written at creation
 *   and by a template push;
 * - `changes`: the person's own (or the Dispatcher's), which "Reset to
 *   defaults" clears, leaving the template's.
 * Each entry sets one action on one target to Off, Ask first or Allow.
 */
export type GrantChangeMode = GrantMode | 'off';

/** Registered MCP tool names (suffixes for connection tools), grouped by the action they check. */
export type GrantToolMap = Partial<Record<GrantAction, string[]>>;

export interface GrantChange {
  action: GrantAction;
  target: GrantTarget;
  mode: GrantChangeMode;
  /** Who made it, shown beside it. */
  by?: 'user' | 'dispatcher';
  /** ISO time, for "changed 2m ago". */
  at?: string;
  /** Saved by a version with separate connection viewing. */
  connectionReadVersion?: 1;
  /** Carries a pre-split choice; retained through copies and template pushes. */
  legacyConnectionRead?: true;
}

export interface AgentGrantChanges {
  changes: GrantChange[];
  /** What its template sets (#2971): no `by` or `at`, shown as "From its template". */
  template?: GrantChange[];
  /** Unsafe saved evidence remains unsafe after another setting is saved. */
  connectionReadInvalid?: true;
}

/** One permission a template sets. `mode: null` (in a push only) takes the template's setting away. */
export interface TemplateGrant {
  action: GrantAction;
  target: GrantTarget;
  mode: GrantChangeMode | null;
  connectionReadVersion?: 1;
  legacyConnectionRead?: true;
}

/** One action on one target, the unit a change sets. */
export function grantKey(g: { action: GrantAction; target: GrantTarget }): string {
  return `${g.action}@${targetKey(g.target)}`;
}

export function targetKey(t: GrantTarget): string {
  switch (t.kind) {
    case 'project': return `project:${typeof t.project === 'string' ? t.project : `path:${t.project.path}`}`;
    case 'group_project': return 'id' in t ? `group_project:id:${t.id}` : `group_project:${t.role}`;
    case 'connected': return t.onlyDispatcher ? 'connected:dispatcher' : t.wakeOn ? 'connected:wake_on' : t.excludeDispatcher ? 'connected:not_dispatcher' : 'connected';
    case 'action': return `action:${t.id}`;
    default: return t.kind;
  }
}

/**
 * The rows an orchestrator's approval setting (Helper control) sets: starting
 * helpers (agent.create on its own or any project) and removing them
 * (agent.dispose on its helpers). A template never sets these itself (#2971).
 */
export function isHelperControlRow(g: { action: GrantAction; target: GrantTarget }): boolean {
  return (g.action === 'agent.create' && g.target.kind === 'project' && (g.target.project === 'own' || g.target.project === 'any'))
    || (g.action === 'agent.dispose' && g.target.kind === 'my_helpers');
}

/**
 * Grants nobody can turn off: a helper always reaches its orchestrator to
 * report (#2921, "agent.message on parent (fixed)"). Shown greyed.
 * Scribes are exempt (#4750): they report findings exclusively through
 * host-validated Scribe MCP tools and never hold `agent.message` on `parent`.
 */
export function isFixedGrant(g: { action: GrantAction; target: GrantTarget }, facts?: { scribe?: boolean }): boolean {
  if (facts?.scribe) return false;
  return g.action === 'agent.message' && g.target.kind === 'parent';
}

function overlay(base: readonly Grant[], layer: readonly GrantChange[] | undefined, sourceOf: (c: GrantChange) => Grant['source'], facts?: { scribe?: boolean }): Grant[] {
  if (!layer?.length) return [...base];
  const changed = new Map(layer.filter((c) => !isFixedGrant(c, facts)).map((c) => [grantKey(c), c]));
  const out = base.filter((g) => !changed.has(grantKey(g)));
  for (const c of changed.values()) {
    if (c.mode === 'off') continue;
    if (facts?.scribe && !SCRIBE_ALLOWED_ACTIONS.has(c.action)) continue;
    out.push({ action: c.action, target: c.target, mode: c.mode, source: sourceOf(c) });
  }
  return out;
}

/** The defaults with the template's layer over them: what "Reset to defaults" goes back to. */
export function templateBase(defaults: readonly Grant[], saved: AgentGrantChanges | undefined, facts?: { scribe?: boolean }): Grant[] {
  return overlay(defaults, saved?.template, () => 'template', facts);
}

/** The grants an agent has: its defaults, its template's layer, then its own changes. */
export function applyGrantChanges(defaults: readonly Grant[], saved: AgentGrantChanges | undefined, facts?: { scribe?: boolean }): Grant[] {
  saved = migrateConnectionReadChanges(saved);
  return overlay(templateBase(defaults, saved, facts), saved?.changes, (c) => (c.by === 'dispatcher' ? 'dispatcher' : 'user'), facts);
}

/** What an agent carries over its defaults, the template's and its own together (its own win): for Copy and Save as template. */
export function carriedGrants(saved: AgentGrantChanges | undefined): GrantChange[] {
  saved = migrateConnectionReadChanges(saved);
  const out = new Map<string, GrantChange>();
  for (const c of [...(saved?.template ?? []), ...(saved?.changes ?? [])]) {
    if (!isFixedGrant(c) && !isHelperControlRow(c)) out.set(grantKey(c), grantWithoutAuthor(c));
  }
  return [...out.values()];
}

/**
 * Set or take away entries in the template's layer (a push sends only what
 * changed; creation sends them all). A mode of null takes one away.
 */
export function withTemplateGrants(saved: AgentGrantChanges | undefined, grants: readonly TemplateGrant[]): AgentGrantChanges | undefined {
  saved = migrateConnectionReadChanges(saved);
  const layer = new Map((saved?.template ?? []).map((c) => [grantKey(c), c]));
  for (const g of migrateConnectionReadRows(grants)) {
    if (isFixedGrant(g) || isHelperControlRow(g)) continue;
    if (g.mode === null) layer.delete(grantKey(g));
    else layer.set(grantKey(g), { ...grantWithoutAuthor(g), mode: g.mode });
  }
  return shaped(saved?.changes ?? [], [...layer.values()], saved);
}

/** A saved value from its two layers; undefined when both are empty. */
export function shaped(changes: GrantChange[], template: GrantChange[] | undefined, saved?: Pick<AgentGrantChanges, 'connectionReadInvalid'>): AgentGrantChanges | undefined {
  if (changes.length === 0 && !template?.length && !saved?.connectionReadInvalid) return undefined;
  return { changes, ...(template?.length && { template }), ...(saved?.connectionReadInvalid && { connectionReadInvalid: true }) };
}

/** Each well-formed entry of a list, rebuilt from its known fields; anything else is dropped, never widened. */
function parseEntries(list: unknown, withWho: boolean): GrantChange[] {
  if (!Array.isArray(list)) return [];
  const out: GrantChange[] = [];
  for (const c of list) {
    if (!c || typeof c !== 'object') continue;
    const { action, target, mode, by, at, connectionReadVersion, legacyConnectionRead } = c as Record<string, unknown>;
    if (!isGrantAction(action) || !isGrantTarget(target) || (mode !== 'allow' && mode !== 'ask' && mode !== 'off')
      || (connectionReadVersion !== undefined && connectionReadVersion !== 1) || (legacyConnectionRead !== undefined && legacyConnectionRead !== true)) continue;
    out.push({
      action, target: rebuildTarget(target), mode,
      ...(withWho && (by === 'user' || by === 'dispatcher') && { by }),
      ...(withWho && typeof at === 'string' && at.length <= 40 && { at }),
      ...(connectionReadVersion === 1 && { connectionReadVersion: 1 as const }),
      ...(legacyConnectionRead === true && { legacyConnectionRead: true as const }),
    });
  }
  return out;
}

/** A template's permissions, checked: null modes kept only when `forPush`. Fixed rows are dropped. */
export function normalizeTemplateGrants(raw: unknown, forPush = false): TemplateGrant[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = new Map<string, TemplateGrant>();
  for (const c of raw) {
    if (!c || typeof c !== 'object') continue;
    const { action, target, mode, connectionReadVersion, legacyConnectionRead } = c as Record<string, unknown>;
    if (!isGrantAction(action) || !isGrantTarget(target)
      || (connectionReadVersion !== undefined && connectionReadVersion !== 1) || (legacyConnectionRead !== undefined && legacyConnectionRead !== true)) continue;
    if (mode === null && !forPush) continue;
    if (mode !== null && mode !== 'allow' && mode !== 'ask' && mode !== 'off') continue;
    const g: TemplateGrant = { action, target: rebuildTarget(target), mode: mode as TemplateGrant['mode'],
      ...(connectionReadVersion === 1 && { connectionReadVersion: 1 as const }), ...(legacyConnectionRead === true && { legacyConnectionRead: true as const }) };
    if (!isFixedGrant(g) && !isHelperControlRow(g)) out.set(grantKey(g), g);
  }
  return migrateConnectionReadRows([...out.values()]);
}

/**
 * A saved value read back: anything that isn't a well-formed change is
 * dropped, never widened, and each change is rebuilt from its known fields.
 */
export function normalizeGrantChanges(raw: unknown): AgentGrantChanges | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as { changes?: unknown; template?: unknown; connectionReadInvalid?: true };
  if (!Array.isArray(r.changes) && !Array.isArray(r.template)) return undefined;
  return shaped(parseEntries(r.changes, true), parseEntries(r.template, false), r);
}

function rebuildTarget(t: GrantTarget): GrantTarget {
  switch (t.kind) {
    case 'project': return { kind: 'project', project: typeof t.project === 'string' ? t.project : { path: t.project.path } };
    case 'group_project': return 'id' in t ? { kind: 'group_project', id: t.id } : { kind: 'group_project', role: t.role };
    case 'connected':
      return t.onlyDispatcher ? { kind: 'connected', onlyDispatcher: true }
        : t.wakeOn ? { kind: 'connected', wakeOn: true }
        : t.excludeDispatcher ? { kind: 'connected', excludeDispatcher: true } : { kind: 'connected' };
    case 'action': return { kind: 'action', id: t.id };
    default: return { kind: t.kind };
  }
}

function isGrantTarget(t: unknown): t is GrantTarget {
  if (!t || typeof t !== 'object') return false;
  const target = t as { kind?: unknown; project?: unknown; role?: unknown };
  switch (target.kind) {
    case 'remote_dispatcher': case 'self': case 'parent': case 'my_helpers': case 'created_by_me': case 'connected': case 'group_members': case 'app': case 'any':
      return true;
    case 'project':
      return target.project === 'own' || target.project === 'any'
        || (!!target.project && typeof target.project === 'object' && typeof (target.project as { path?: unknown }).path === 'string');
    case 'group_project': {
      const id = (target as { id?: unknown }).id;
      if (id !== undefined) return typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id);
      return target.role === 'member' || target.role === 'admin';
    }
    case 'action':
      return typeof (target as { id?: unknown }).id === 'string' && (target as { id: string }).id.length > 0 && (target as { id: string }).id.length <= 200;
    default:
      return false;
  }
}

/** Copying unavailable permissions must not introduce a viewing default. */
export function unavailableConnectionReadGrants(): GrantChange[] {
  return (['self', 'any', 'connected', 'my_helpers'] as const).map((kind) => ({ action: 'connection.read', target: { kind }, mode: 'off' }));
}

/** Metadata carried with a permission, without audit authorship. */
export function grantWithoutAuthor<T extends Pick<TemplateGrant, 'action' | 'target' | 'mode' | 'connectionReadVersion' | 'legacyConnectionRead'>>(g: T): T {
  return { action: g.action, target: g.target, mode: g.mode,
    ...(g.connectionReadVersion === 1 && { connectionReadVersion: 1 }), ...(g.legacyConnectionRead && { legacyConnectionRead: true }) } as T;
}

/** A choice made in this version affects viewing and changes independently. */
export function independentConnectionChoice<T extends TemplateGrant>(g: T): T {
  return (g.action === 'connection.manage' || g.action === 'agent.read')
    ? { ...g, connectionReadVersion: 1, legacyConnectionRead: undefined } : g;
}

/** Convert pre-split rows once; explicit view rows and both layers retain their own precedence. */
export function migrateConnectionReadRows<T extends TemplateGrant>(rows: readonly T[] | undefined): T[] {
  const existing = new Set((rows ?? []).filter((g) => g.action === 'connection.read' && !g.legacyConnectionRead).map(grantKey));
  const combined = new Set((rows ?? []).filter(g => g.action === 'connection.manage' && g.connectionReadVersion !== 1)
    .map(g => grantKey({ ...g, action: 'connection.read' })));
  const out: T[] = [];
  for (const g of rows ?? []) {
    if (g.action === 'connection.read' && g.legacyConnectionRead && combined.has(grantKey(g)) && !existing.has(grantKey(g))) continue;
    if (g.action === 'connection.manage' && g.connectionReadVersion !== 1) {
      out.push({ ...g, connectionReadVersion: 1 });
      const view = { ...g, action: 'connection.read' as const, legacyConnectionRead: true as const };
      if (!existing.has(grantKey(view))) out.push(view as T);
    } else if (g.action === 'agent.read' && (g.mode === 'ask' || g.mode === 'off') && g.connectionReadVersion !== 1) {
      out.push({ ...g, connectionReadVersion: 1, legacyConnectionRead: true });
    } else out.push(g);
  }
  return out;
}

export function migrateConnectionReadChanges(saved: AgentGrantChanges | undefined): AgentGrantChanges | undefined {
  if (!saved) return undefined;
  return shaped(migrateConnectionReadRows(saved.changes), migrateConnectionReadRows(saved.template), saved);
}

export const CONNECTION_READ_UPDATE_REQUIRED = 'Update Clubhouse on the other computer to change who can view connections.';

/** Older template writers must retain the host's saved viewing choices. */
export function keepsConnectionReadChoices(before: readonly TemplateGrant[] | undefined, after: readonly TemplateGrant[] | undefined): boolean {
  const next = new Map(migrateConnectionReadRows(after).filter(g => g.mode !== null).map(g => [grantKey(g), g]));
  const rank = { off: 0, ask: 1, allow: 2 };
  return migrateConnectionReadRows(before).filter(g => g.action === 'connection.read' && g.mode !== null).every(g => {
    const kept = next.get(grantKey(g));
    return !!kept && kept.mode !== null && rank[kept.mode] <= rank[g.mode!]
      && !(g.legacyConnectionRead && g.mode !== 'allow' && g.target.kind !== 'self' && !kept.legacyConnectionRead);
  });
}

/** Send the exact older shape only when no separate view choice would be lost. */
export function connectionRowsForOlderHost(rows: readonly TemplateGrant[] | undefined): TemplateGrant[] | undefined {
  if (!rows) return undefined;
  for (const row of rows) {
    if (row.action !== 'connection.read') continue;
    if (!row.legacyConnectionRead || !rows.some(g => g.action === 'connection.manage' && grantKey(g) === grantKey({ ...row, action: 'connection.manage' }) && g.mode === row.mode)) {
      throw new Error(CONNECTION_READ_UPDATE_REQUIRED);
    }
  }
  return rows.filter(g => g.action !== 'connection.read').map(g => ({ action: g.action, target: g.target, mode: g.mode }));
}

/** An explicit own-view Allow also covers names and addresses. */
export function isExplicitConnectionReadChoice(g: Pick<GrantChange, 'action' | 'target' | 'mode'>): boolean {
  return g.action === 'connection.read' && g.target.kind === 'self' && g.mode === 'allow';
}

/** Set one independent choice; legacy callers still set the old combined permission. */
export function withGrantChange(saved: AgentGrantChanges | undefined, change: GrantChange, defaults: readonly Grant[], legacyConnections = false): AgentGrantChanges | undefined {
  saved = migrateConnectionReadChanges(saved);
  const key = grantKey(change);
  let rest = (saved?.changes ?? []).filter((c) => grantKey(c) !== key);
  const checked = independentConnectionChoice(change);
  if (legacyConnections && change.action === 'connection.manage') {
    const view: GrantChange = { ...change, action: 'connection.read', legacyConnectionRead: true };
    rest = [...rest.filter((c) => grantKey(c) !== grantKey(view)), view];
  }
  const next = legacyConnections && change.action === 'agent.read' && (change.mode === 'ask' || change.mode === 'off')
    ? { ...checked, legacyConnectionRead: true as const } : checked;
  const isDefault = baseModeOf(defaults, saved, key) === change.mode && !isExplicitConnectionReadChoice(change)
    && !(legacyConnections && change.action === 'agent.read' && (change.mode === 'ask' || change.mode === 'off'));
  return shaped(isDefault ? rest : [...rest, next], saved?.template, saved);
}

/** A key's mode before the person's own changes: the template's, else the default's, else Off. */
function baseModeOf(defaults: readonly Grant[], saved: AgentGrantChanges | undefined, key: string): GrantChangeMode {
  const t = saved?.template?.find((c) => grantKey(c) === key);
  if (t) return t.mode;
  return defaults.find((g) => grantKey(g) === key)?.mode ?? 'off';
}

/** Clear the person's changes, keeping what the template sets. */
export function withoutOwnChanges(saved: AgentGrantChanges | undefined): AgentGrantChanges | undefined {
  return shaped([], saved?.template, saved);
}

/** One row of the Clubhouse permissions page: an action on a target, its mode and where that comes from. */
export interface GrantRow {
  action: GrantAction;
  target: GrantTarget;
  mode: GrantChangeMode;
  /** The default's mode, for "Reset" and to show a change. */
  defaultMode: GrantChangeMode;
  source: 'every_agent' | 'structural' | 'template' | 'user' | 'dispatcher' | 'none';
  fixed: boolean;
  /**
   * Another row allows this action on a wider target, so this row's own
   * setting changes nothing: the key of that row. Shown as "Allowed by …",
   * and not changeable on its own.
   */
  coveredBy?: string;
  /**
   * This row is Off, but another row asks first for this action on a wider
   * target, so a call still asks: the key of that row. The row stays
   * changeable. Its own field, because readers take `coveredBy` to mean
   * allowed and locked (#4499).
   */
  askedBy?: string;
}

/** Every row to show: each default, plus each saved change that isn't one. */
export function grantRows(defaults: readonly Grant[], saved: AgentGrantChanges | undefined, facts?: { scribe?: boolean }): GrantRow[] {
  saved = migrateConnectionReadChanges(saved);
  const changes = new Map((saved?.changes ?? []).map((c) => [grantKey(c), c]));
  const template = new Map((saved?.template ?? []).map((c) => [grantKey(c), c]));
  const rows: GrantRow[] = [];
  const seen = new Set<string>();
  // Defaults first, then what the template adds, then the person's own additions.
  const entries: Array<{ action: GrantAction; target: GrantTarget; base?: Grant }> = [
    ...defaults.map((g) => ({ action: g.action, target: g.target, base: g })),

    // Observation defaults to Off for ordinary agents, with explicit rows so it can be toggled directly (#4750).
    { action: 'agent.observe', target: { kind: 'connected' } },
    { action: 'agent.observe', target: { kind: 'app' } },
    { action: 'agent.observe', target: { kind: 'any' } },
    // Local Annex status is available to grant in both ordinary-agent and template editors.
    { action: 'project.remove', target: { kind: 'project', project: 'any' } },
    { action: 'annex.read', target: { kind: 'app' } },
    // Handoffs are Off unless explicitly granted, but the person still needs rows to turn them on.
    { action: 'handoff.offer', target: { kind: 'any' } },
    { action: 'handoff.send_file', target: { kind: 'app' } },
    { action: 'handoff.accept', target: { kind: 'any' } },
    // Off still has a row so the person can grant it to an unconnected agent.
    { action: 'agent.message', target: { kind: 'remote_dispatcher' } },
    { action: 'handoff.offer', target: { kind: 'remote_dispatcher' } },
    ...[...template.values()].map((c) => ({ action: c.action, target: c.target })),
    ...[...changes.values()].map((c) => ({ action: c.action, target: c.target })),
  ];
  for (const e of entries) {
    if (facts?.scribe && !SCRIBE_ALLOWED_ACTIONS.has(e.action)) continue;
    const key = grantKey(e);
    if (seen.has(key)) continue;
    seen.add(key);
    const fixed = isFixedGrant(e, facts);
    if (fixed && !e.base) continue;
    const t = fixed ? undefined : template.get(key);
    const change = fixed ? undefined : changes.get(key);
    const base = defaults.find((g) => grantKey(g) === key);
    const defaultMode: GrantChangeMode = t?.mode ?? base?.mode ?? 'off';
    rows.push({
      action: e.action, target: e.target, mode: change?.mode ?? defaultMode, defaultMode,
      source: change ? (change.by === 'dispatcher' ? 'dispatcher' : 'user')
        : t ? 'template'
          : base ? (base.source === 'every_agent' ? 'every_agent' : 'structural') : 'none',
      fixed,
    });
  }
  for (const row of rows) {
    const widerWith = (mode: GrantMode) => rows.find((other) => other !== row && other.action === row.action && other.mode === mode
      && grantKey(other) !== grantKey(row) && widerOrSame(other.target, row.target) && !widerOrSame(row.target, other.target));
    const allows = widerWith('allow');
    if (allows) {
      row.coveredBy = grantKey(allows);
      continue;
    }
    const asks = row.mode === 'off' ? widerWith('ask') : undefined;
    if (asks) row.askedBy = grantKey(asks);
  }
  return rows;
}

/** What the Clubhouse permissions page shows for one agent. */
export interface AgentGrantsView {
  rows: GrantRow[];
  /** What it carries over its defaults (template's and its own), for Copy another agent. */
  carried?: GrantChange[];
  helper: boolean;
  dispatcher: boolean;
  orchestrates: boolean;
}

/** What each action lets an agent do, in plain words, for the permissions page. */
export const GRANT_ACTION_LABELS: Readonly<Record<GrantAction, string>> = {
  'handoff.send_file': 'Send a file to another computer',
  'memory.write': 'Write memory',
  'agent.read': 'See status, output and settings',
  'agent.observe': 'Observe activity, snapshots and Scribe records',
  'agent.watch': 'Watch activity across readable agents',
  'agent.message': 'Send messages and files',
  'agent.wake': 'Wake',
  'agent.sleep': 'Put to sleep',
  'agent.reset': 'Clear or compact its context',
  'agent.restart': 'Restart',
  'agent.display': 'Change name, color and icon',
  'agent.configure': 'Change CLI, model and effort',
  'agent.create': 'Create agents',
  'agent.dispose': 'Delete agents and remove helpers',
  'agent.grant': 'Change setup, Access and permissions',
  'connection.read': 'View connections',
  'connection.manage': 'Make and remove connections',
  'connection.bootstrap': 'Connect a newly created agent to the Dispatcher',
  'group_project.read': 'Read the board',
  'group_project.post': 'Post to the board',
  'group_project.lead': 'Lead the group project',
  'group_project.admin': 'Manage the group project',
  'project.read': 'See project settings',
  'project.add': 'Add or open projects',
  'project.remove': 'Close projects',
  'project.display': 'Change project name, color and icon',
  'project.configure': 'Change project defaults',
  'project.link': 'Link or separate projects',
  'library.read': 'See parts and templates',
  'library.write': 'Edit shared parts',
  'template.write': 'Edit templates',
  'template.push': 'Push templates to agents',
  'settings.app.read': 'See app settings',
  'settings.app.write': 'Change app settings',
  'app.update': 'Update Clubhouse',
  'action.read': 'See Actions',
  'action.write': 'Change Actions',
  'action.run': 'Run Actions',
  'user.notify': 'Send you notifications',
  'models.read': 'See model lists',
  'browser.read': 'Read canvas browsers',
  'browser.act': 'Use canvas browsers',
  'grant.request': 'Ask for permissions',
  'handoff.offer': 'Offer handoffs',
  'handoff.accept': 'Accept handoffs and apply work',
  'annex.read': 'Read local Annex status',
  'device.read': 'See devices',
  'device.manage': 'Manage devices',
};

/** The heading a target's rows go under. */
export function grantTargetLabel(t: GrantTarget): string {
  switch (t.kind) {
    case 'self': return 'Itself';
    case 'remote_dispatcher': return "Another machine's Dispatcher";
    case 'parent': return 'Its orchestrator';
    case 'my_helpers': return 'Its helpers';
    case 'created_by_me': return 'Agents it creates in this call';
    case 'connected': return t.onlyDispatcher ? 'The Dispatcher, when connected' : t.wakeOn ? 'Connected agents with Wake it on' : t.excludeDispatcher ? 'Connected agents, except the Dispatcher' : 'Connected agents';
    case 'group_project': return 'id' in t ? `Group project ${t.id}` : t.role === 'admin' ? 'Group projects it runs' : 'Group projects it is in';
    case 'group_members': return 'Members of group projects it runs';
    case 'project': return t.project === 'own' ? 'Its project' : t.project === 'any' ? 'Every project' : `Project ${t.project.path}`;
    case 'app': return 'The app';
    case 'action': return 'One Action';
    case 'any': return 'Every agent, project and library';
  }
}
