import { evaluateGrant, targetCovers, isGrantAction, SCRIBE_ALLOWED_ACTIONS, widerOrSame, type Grant, type GrantCallTarget, type GrantCaller, type GrantDecision, type GrantAction, type GrantMode, type GrantTarget } from './agent-grants';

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
  by?: 'user' | 'dispatcher' | 'self';
  /** ISO time, for "changed 2m ago". */
  at?: string;
}

export type GrantChangeOrigin = 'user' | 'dispatcher' | 'self' | 'undo';

/** One recorded permission change in app-data history, for audit display and lossless one-click undo. */
export interface GrantChangeHistoryEntry {
  id: string;
  at: string;
  action: GrantAction;
  target: GrantTarget;
  beforeMode: GrantChangeMode;
  afterMode: GrantChangeMode;
  by: GrantChangeOrigin;
  /** Prior own-change entry before this change (absent when none existed, e.g. connection.read following connection.manage). */
  beforeOwnChange?: GrantChange;
  /** Optional bounded reason supplied by the agent. */
  reason?: string;
  /** ISO time this entry was undone, if undone. */
  undoneAt?: string;
  /** History entry id that undid this change, if undone. */
  undoneByEntryId?: string;
}

export interface AgentGrantChanges {
  changes: GrantChange[];
  /** What its template sets (#2971): no `by` or `at`, shown as "From its template". */
  template?: GrantChange[];
}

/** One permission a template sets. `mode: null` (in a push only) takes the template's setting away. */
export interface TemplateGrant {
  action: GrantAction;
  target: GrantTarget;
  mode: GrantChangeMode | null;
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

function ownChangeSource(by: GrantChange['by']): 'user' | 'dispatcher' | 'self' {
  if (by === 'dispatcher') return 'dispatcher';
  if (by === 'self') return 'self';
  return 'user';
}

/** The grants an agent has: its defaults, its template's layer, then its own changes. */
export function applyGrantChanges(defaults: readonly Grant[], saved: AgentGrantChanges | undefined, facts?: { scribe?: boolean }): Grant[] {
  return overlay(templateBase(defaults, saved, facts), saved?.changes, (c) => ownChangeSource(c.by), facts);
}

/** What an agent carries over its defaults, the template's and its own together (its own win): for Copy and Save as template. */
export function carriedGrants(saved: AgentGrantChanges | undefined): GrantChange[] {
  const out = new Map<string, GrantChange>();
  for (const c of [...(saved?.template ?? []), ...(saved?.changes ?? [])]) {
    if (isFixedGrant(c) || isHelperControlRow(c)) continue;
    // Never carry self-permission auto-apply (`grant.self.write = allow`) into copies or templates.
    if (c.action === 'grant.self.write' && c.mode === 'allow') {
      out.delete(grantKey(c));
      continue;
    }
    out.set(grantKey(c), { action: c.action, target: c.target, mode: c.mode });
  }
  return [...out.values()];
}

/**
 * Set or take away entries in the template's layer (a push sends only what
 * changed; creation sends them all). A mode of null takes one away.
 */
export function withTemplateGrants(saved: AgentGrantChanges | undefined, grants: readonly TemplateGrant[]): AgentGrantChanges | undefined {
  const layer = new Map((saved?.template ?? []).map((c) => [grantKey(c), c]));
  for (const g of grants) {
    if (isFixedGrant(g) || isHelperControlRow(g)) continue;
    if (g.mode === null) layer.delete(grantKey(g));
    else layer.set(grantKey(g), { action: g.action, target: g.target, mode: g.mode });
  }
  return shaped(saved?.changes ?? [], [...layer.values()]);
}

/** A saved value from its two layers; undefined when both are empty. */
export function shaped(changes: GrantChange[], template: GrantChange[] | undefined): AgentGrantChanges | undefined {
  if (changes.length === 0 && !template?.length) return undefined;
  return { changes, ...(template?.length && { template }) };
}

/** Each well-formed entry of a list, rebuilt from its known fields; anything else is dropped, never widened. */
function parseEntries(list: unknown, withWho: boolean): GrantChange[] {
  if (!Array.isArray(list)) return [];
  const out: GrantChange[] = [];
  for (const c of list) {
    if (!c || typeof c !== 'object') continue;
    const { action, target, mode, by, at } = c as Record<string, unknown>;
    if (!isGrantAction(action) || !isGrantTarget(target) || (mode !== 'allow' && mode !== 'ask' && mode !== 'off')) continue;
    out.push({
      action, target: rebuildTarget(target), mode,
      ...(withWho && (by === 'user' || by === 'dispatcher' || by === 'self') && { by }),
      ...(withWho && typeof at === 'string' && at.length <= 40 && { at }),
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
    const { action, target, mode } = c as Record<string, unknown>;
    if (!isGrantAction(action) || !isGrantTarget(target)) continue;
    if (mode === null && !forPush) continue;
    if (mode !== null && mode !== 'allow' && mode !== 'ask' && mode !== 'off') continue;
    const g: TemplateGrant = { action, target: rebuildTarget(target), mode: mode as TemplateGrant['mode'] };
    if (!isFixedGrant(g) && !isHelperControlRow(g)) out.set(grantKey(g), g);
  }
  return [...out.values()];
}

/**
 * A saved value read back: anything that isn't a well-formed change is
 * dropped, never widened, and each change is rebuilt from its known fields.
 */
export function normalizeGrantChanges(raw: unknown): AgentGrantChanges | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as { changes?: unknown; template?: unknown };
  if (!Array.isArray(r.changes) && !Array.isArray(r.template)) return undefined;
  return shaped(parseEntries(r.changes, true), parseEntries(r.template, false));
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

/** The saved rows and main-owned facts used by every connection-view query. */
export interface ConnectionReadEvidence {
  caller: GrantCaller;
  grants: readonly Grant[];
  saved?: AgentGrantChanges;
  verified: boolean;
  dispatcher?: boolean;
  scribe?: boolean;
}

/** Explicit view choices after the template and own layers, including Off. */
function explicitConnectionReads(evidence: ConnectionReadEvidence): GrantChange[] {
  const rows = new Map<string, GrantChange>();
  for (const g of [...evidence.grants, ...(evidence.saved?.template ?? []), ...(evidence.saved?.changes ?? [])]) {
    if (g.action === 'connection.read') rows.set(grantKey(g), g);
  }
  return [...rows.values()];
}

/** Availability only: every call still checks its resolved target. */
export function hasConnectionRead(evidence: ConnectionReadEvidence): boolean {
  if (evidence.scribe) return false;
  const rows = explicitConnectionReads(evidence);
  if (rows.some(g => g.mode !== 'off')) return true;
  if (rows.some(g => g.target.kind === 'any')) return false;
  return evidence.grants.some(g => g.action === 'connection.manage');
}

/** How much each choice lets an agent do, to compare two of them. */
export const GRANT_MODE_RANK: Readonly<Record<GrantChangeMode, number>> = { off: 0, ask: 1, allow: 2 };

/** A conservative ceiling for a whole scope, without enumerating possible calls. */
export function connectionReadScope(evidence: ConnectionReadEvidence, target: GrantTarget): GrantChangeMode {
  if (evidence.scribe) return 'off';
  const rows = explicitConnectionReads(evidence);
  const covering = rows.filter(g => widerOrSame(g.target, target));
  const highest = (grants: readonly { mode: GrantChangeMode }[]) => grants.reduce<GrantChangeMode>((best, g) => GRANT_MODE_RANK[g.mode] > GRANT_MODE_RANK[best] ? g.mode : best, 'off');
  if (covering.length) return highest(covering);
  let mode = highest(evidence.grants.filter(g => g.action === 'connection.manage' && widerOrSame(g.target, target)));
  for (const g of rows) {
    if (connectionTargetsOverlap(g.target, target) && GRANT_MODE_RANK[g.mode] < GRANT_MODE_RANK[mode]) mode = g.mode;
  }
  return mode;
}

/** Conservative overlap for the holder's viewing ceiling. */
function connectionTargetsOverlap(a: GrantTarget, b: GrantTarget): boolean {
  if (a.kind === 'project' && b.kind === 'project' && typeof a.project !== 'string' && typeof b.project !== 'string') {
    return targetCovers(a, { kind: 'agent' }, { kind: 'agent', projectPath: b.project.path }, 'connection.read');
  }
  return true;
}

/** Viewing follows changing until an explicit view row covers the target. */
export function connectionReadDecision(
  evidence: ConnectionReadEvidence,
  target: GrantCallTarget,
  originalArgs?: Readonly<Record<string, unknown>>,
): { decision: GrantDecision; follows: boolean } {
  const { caller, grants, saved } = evidence;
  const refused = { decision: { outcome: 'refuse', reason: 'no_grant' } as GrantDecision, follows: false };
  if (evidence.scribe) return refused;
  const explicit = explicitConnectionReads(evidence);
  const covering = explicit.filter(g => targetCovers(g.target, caller, target, 'connection.read'));
  if (covering.length) {
    const readable: Grant[] = covering.flatMap(g => g.mode === 'off' ? [] : [{ action: g.action, target: g.target, mode: g.mode }]);
    return { decision: evaluateGrant({ caller, action: 'connection.read', target }, readable), follows: false };
  }
  const decision = evaluateGrant({ caller, action: 'connection.manage', target }, grants);
  if (decision.outcome !== 'ask' || !originalArgs || !caller.agentId
    || (originalArgs.agent !== undefined && originalArgs.agent !== caller.agentId)
    || target.agentId !== caller.agentId || !target.relations?.includes('self') || !evidence.verified) return { decision, follows: true };
  const management = grants.filter(g => g.action === 'connection.manage' && targetCovers(g.target, caller, target, g.action));
  if (!management.length || management.some(g => g.source !== 'every_agent'
    && !(evidence.dispatcher && g.source === 'structural' && g.target.kind === 'any' && g.mode === 'ask'))) return { decision, follows: true };
  if ([...(saved?.template ?? []), ...(saved?.changes ?? [])].some(g => (g.action === 'connection.manage' || evidence.dispatcher && g.action === 'agent.read')
    && (g.mode === 'ask' || g.mode === 'off') && targetCovers(g.target, caller, target, g.action))) return { decision, follows: true };
  if (evaluateGrant({ caller, action: 'agent.read', target }, grants).outcome !== 'allow') return { decision, follows: true };
  return { decision: { outcome: 'allow' }, follows: true };
}

/** Representative call coordinates for a permission row. */
export function connectionReadTarget(scope: GrantTarget, caller: GrantCaller): GrantCallTarget {
  switch (scope.kind) {
    case 'self': return { kind: 'agent', agentId: caller.agentId, relations: ['self'], projectPath: caller.projectPath };
    case 'parent': return { kind: 'agent', relations: ['parent'] };
    case 'my_helpers': return { kind: 'agent', relations: ['my_helper'] };
    case 'created_by_me': return { kind: 'agent', relations: ['created_by_me'] };
    case 'connected': return { kind: 'agent', relations: ['connected'], isDispatcher: scope.onlyDispatcher === true, wakeOn: scope.wakeOn === true };
    case 'group_members': return { kind: 'agent', relations: ['group_member'] };
    case 'remote_dispatcher': return { kind: 'agent', remoteDispatcher: true, isDispatcher: true };
    case 'project': return scope.project === 'any' ? { kind: 'agent' }
      : { kind: 'agent', projectPath: scope.project === 'own' ? caller.projectPath : scope.project.path };
    case 'group_project': return { kind: 'group_project', ...('id' in scope ? { groupProjectId: scope.id } : { groupRole: scope.role }) };
    case 'app': return { kind: 'app' };
    case 'action': return { kind: 'action', actionId: scope.id };
    case 'any': return { kind: 'agent', relations: [] };
  }
}

type ConnectionRelation = NonNullable<GrantCallTarget['relations']>[number];

const CONNECTION_WITNESS_PATH = '\0another-project';

/**
 * Concrete agents a view call can reach, one per case saved rows can tell
 * apart (#5869): every row checks only relations, Dispatcher, Wake it on,
 * remote Dispatcher and project folder, so these stand in for every agent.
 * A Dispatcher is never a helper nor made in this call; Wake it on needs a connection.
 */
function connectionReadWitnesses(caller: GrantCaller, rows: readonly { target: GrantTarget }[]): GrantCallTarget[] {
  const paths = new Set<string>([...(caller.projectPath ? [caller.projectPath] : []), CONNECTION_WITNESS_PATH]);
  for (const g of rows) if (g.target.kind === 'project' && typeof g.target.project !== 'string') paths.add(g.target.project.path);
  const relationSets: ConnectionRelation[][] = [['created_by_me']];
  const related = ['parent', 'my_helper', 'connected', 'group_member'] as const;
  for (let bits = 0; bits < 1 << related.length; bits++) {
    const set: ConnectionRelation[] = related.filter((_, i) => bits & (1 << i));
    if (!(set.includes('parent') && set.includes('my_helper'))) relationSets.push(set);
  }
  const out: GrantCallTarget[] = [
    { kind: 'agent', agentId: caller.agentId, relations: ['self'], projectPath: caller.projectPath },
    { kind: 'agent', remoteDispatcher: true, isDispatcher: true },
  ];
  for (const relations of relationSets) {
    for (const projectPath of paths) {
      for (const isDispatcher of [false, true]) {
        if (isDispatcher && (relations.includes('my_helper') || relations.includes('created_by_me'))) continue;
        for (const wakeOn of relations.includes('connected') ? [false, true] : [false]) {
          out.push({ kind: 'agent', relations, projectPath, isDispatcher, wakeOn });
        }
      }
    }
  }
  return out;
}

/** The narrower connected groups named when a typical connected agent is refused but some are not. */
const CONNECTED_PARTS: readonly GrantTarget[] = [{ kind: 'connected', onlyDispatcher: true }, { kind: 'connected', wakeOn: true }];

/** A passive description, never input to an authorization check. */
export function connectionReadSummary(grants: readonly Grant[], saved?: AgentGrantChanges, projectPath = '/own'): Array<Grant & { varies?: true }> {
  const caller: GrantCaller = { kind: 'agent', agentId: 'self', projectPath };
  const rows = [...grants, ...(saved?.template ?? []), ...(saved?.changes ?? [])];
  const targets = new Map<string, GrantTarget>();
  for (const g of rows) {
    if ((g.action === 'connection.manage' || g.action === 'connection.read') && g.target.kind !== 'group_project' && g.target.kind !== 'app') targets.set(targetKey(g.target), g.target);
  }
  if (targets.size) targets.set('self', { kind: 'self' });
  const dispatcher = grants.some(g => g.action === 'connection.manage' && g.source === 'structural' && g.target.kind === 'any');
  const out: Array<Grant & { varies?: true }> = grants.filter(g => g.action !== 'connection.read');
  const evidence = { caller, grants, saved, verified: true, dispatcher };
  const outcomeOf = (call: GrantCallTarget) => connectionReadDecision(evidence, call, {}).decision.outcome;
  // Without a saved view choice, each line is its typical agent alone, as before (#5868).
  const witnesses = explicitConnectionReads(evidence).length ? connectionReadWitnesses(caller, rows) : [];
  const outcomes = new Map(witnesses.map(w => [w, outcomeOf(w)] as const));
  const within = (target: GrantTarget) => witnesses.filter(w => targetCovers(target, caller, w, 'connection.read'));
  // A line says what its typical agent gets, only if some agent it names is not refused,
  // and is marked when any agent it names gets something else.
  const line = (target: GrantTarget): (Grant & { varies?: true }) | undefined => {
    const typical = outcomeOf(connectionReadTarget(target, caller));
    const named = within(target);
    if (typical === 'refuse' || (named.length && named.every(w => outcomes.get(w) === 'refuse'))) return undefined;
    const varies = named.some(w => outcomes.get(w) !== typical);
    return { action: 'connection.read', target, mode: typical, ...(varies && { varies: true as const }) };
  };
  for (const target of targets.values()) {
    const shown = line(target);
    if (shown) {
      out.push(shown);
      continue;
    }
    // A refused typical connected agent: name only the narrower groups that still have access,
    // never the whole group again (#5868).
    if (target.kind !== 'connected') continue;
    for (const part of CONNECTED_PARTS) {
      if (!widerOrSame(target, part) || targets.has(targetKey(part))) continue;
      const partLine = line(part);
      if (partLine) out.push(partLine);
    }
  }
  return out;
}

/** An explicit own-connection Ask first also asks for following reads, unlike the built-in default. */
export function isExplicitDefaultGrantChoice(change: Pick<GrantChange, 'action' | 'target' | 'mode'>): boolean {
  return change.action === 'connection.manage' && change.target.kind === 'self' && change.mode === 'ask';
}

/**
 * Set one change, replacing any for the same action and target. Setting a key
 * back to what the defaults and the template give removes the change, except
 * explicit view choices and an explicit own-connection Ask first. The template's layer is kept.
 */
export function withGrantChange(saved: AgentGrantChanges | undefined, change: GrantChange, defaults: readonly Grant[]): AgentGrantChanges | undefined {
  const key = grantKey(change);
  const rest = (saved?.changes ?? []).filter((c) => grantKey(c) !== key);
  const isDefault = change.action !== 'connection.read' && baseModeOf(defaults, saved, key) === change.mode && !isExplicitDefaultGrantChoice(change);
  return shaped(isDefault ? rest : [...rest, change], saved?.template);
}

/** A key's mode before the person's own changes: the template's, else the default's, else Off. */
function baseModeOf(defaults: readonly Grant[], saved: AgentGrantChanges | undefined, key: string): GrantChangeMode {
  const t = saved?.template?.find((c) => grantKey(c) === key);
  if (t) return t.mode;
  return defaults.find((g) => grantKey(g) === key)?.mode ?? 'off';
}

/** Clear the person's changes, keeping what the template sets. */
export function withoutOwnChanges(saved: AgentGrantChanges | undefined): AgentGrantChanges | undefined {
  return shaped([], saved?.template);
}

/** One row of the Clubhouse permissions page: an action on a target, its mode and where that comes from. */
export interface GrantRow {
  action: GrantAction;
  target: GrantTarget;
  mode: GrantChangeMode;
  /** The default's mode, for "Reset" and to show a change. */
  defaultMode: GrantChangeMode;
  source: 'every_agent' | 'structural' | 'template' | 'user' | 'dispatcher' | 'self' | 'none';
  fixed: boolean;
  /** No explicit viewing row covers this target. */
  followsConnections?: boolean;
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
export function grantRows(defaults: readonly Grant[], saved: AgentGrantChanges | undefined, facts?: { scribe?: boolean; dispatcher?: boolean }, verified = true, projectPath = '/own'): GrantRow[] {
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
      source: change ? ownChangeSource(change.by)
        : t ? 'template'
          : base ? (base.source === 'every_agent' ? 'every_agent' : 'structural') : 'none',
      fixed,
    });
  }
  if (!facts?.scribe) {
    const caller: GrantCaller = { kind: 'agent', agentId: 'self', projectPath };
    const dispatcher = facts?.dispatcher ?? defaults.some(g => g.action === 'connection.manage' && g.source === 'structural' && g.target.kind === 'any');
    const grants = applyGrantChanges(defaults, saved, facts);
    const baseSaved = { changes: (saved?.changes ?? []).filter(g => g.action !== 'connection.read'), template: saved?.template };
    const baseGrants = applyGrantChanges(defaults, baseSaved, facts);
    const targets = new Map<string, GrantTarget>([['self', { kind: 'self' }]]);
    for (const g of [...defaults, ...(saved?.template ?? []), ...(saved?.changes ?? [])]) {
      if ((g.action === 'connection.manage' || g.action === 'connection.read') && g.target.kind !== 'group_project' && g.target.kind !== 'app') targets.set(targetKey(g.target), g.target);
    }
    const modeOf = (result: ReturnType<typeof connectionReadDecision>): GrantChangeMode => result.decision.outcome === 'refuse' ? 'off' : result.decision.outcome;
    for (const target of targets.values()) {
      const key = grantKey({ action: 'connection.read', target });
      const call = connectionReadTarget(target, caller);
      const result = connectionReadDecision({ caller, grants, saved, verified, dispatcher }, call, {});
      const before = connectionReadDecision({ caller, grants: baseGrants, saved: baseSaved, verified, dispatcher }, call, {});
      const own = changes.get(key), inherited = template.get(key);
      const existing = rows.find(r => grantKey(r) === key);
      const row: GrantRow = { action: 'connection.read', target, mode: own?.mode ?? inherited?.mode ?? modeOf(result), defaultMode: modeOf(before),
        source: own ? ownChangeSource(own.by) : inherited ? 'template' : 'none', fixed: false, followsConnections: result.follows };
      if (existing) Object.assign(existing, row); else rows.push(row);
    }
  }
  for (const row of rows) {
    const widerWith = (mode: GrantMode) => rows.find((other) => other !== row && other.action === row.action && other.mode === mode
      && (other.action !== 'connection.read' || other.source === 'user' || other.source === 'dispatcher' || other.source === 'self' || other.source === 'template')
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
  /** Bounded recent permission changes for audit display and lossless undo. */
  history?: GrantChangeHistoryEntry[];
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
  'grant.self.write': 'Change own permissions',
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
