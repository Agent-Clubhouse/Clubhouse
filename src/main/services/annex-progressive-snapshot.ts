/**
 * The two-tier cold snapshot (`?progressive=1`) and the small entity patches a
 * phone that asked for it gets in place of whole snapshots. Everything here is
 * pure: annex-snapshot-assemble.ts builds the snapshot payload, and annex-snapshot.ts
 * decides who may have it and sends it. Both tiers are cut from that one payload, so an agent's row looks the
 * same in a tier, a patch and a standard snapshot.
 */
import { createHash } from 'crypto';

export const TIER1_FRAME = 'snapshot:tier1';
export const TIER2_FRAME = 'snapshot:tier2';
export const AGENT_UPDATED_EVENT = 'agent:updated';
export const PROJECT_UPDATED_EVENT = 'project:updated';
export const NETWORK_UPDATED_EVENT = 'network:updated';
export const ENTITY_PATCH_VERSION = 1;

/** The capabilities' `progressiveSnapshot`. */
export const PROGRESSIVE_SNAPSHOT_CAPABILITY = {
  version: 1,
  connectParam: 'progressive=1',
  tier1Type: TIER1_FRAME,
  tier2Type: TIER2_FRAME,
  patches: [AGENT_UPDATED_EVENT, PROJECT_UPDATED_EVENT, NETWORK_UPDATED_EVENT],
} as const;

const ENTITY_PATCH_TYPES: ReadonlySet<string> = new Set(PROGRESSIVE_SNAPSHOT_CAPABILITY.patches);

export function isEntityPatch(type: string): boolean {
  return ENTITY_PATCH_TYPES.has(type);
}

interface AgentRow { id: string; status: string }
interface AgentMeta { executionMode: string | null; detailedStatus: unknown }
type AgentsByProject = Record<string, unknown[]>;

/** The parts of a standard snapshot's payload the tiers need by name; the rest pass through. */
export interface SnapshotPayload {
  projects: unknown[];
  agents: AgentsByProject;
  [field: string]: unknown;
}

export interface Tier2Hashes {
  sleepingAgents: string;
  plugins: string;
  groupProjects: string;
  bulletins: string;
  finishedQuickAgents: string;
}

/** The first 16 hex digits of a value's SHA-256, as JSON. */
export function contentHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value) ?? '').digest('hex').slice(0, 16);
}

const EMPTY_META: AgentMeta = { executionMode: null, detailedStatus: null };

const rowsOf = (agents: AgentsByProject): AgentRow[] => Object.values(agents).flat() as AgentRow[];

/** Running, starting, failed, or waiting on the person: what the first screen shows. */
export function activeAgentIds(payload: SnapshotPayload): Set<string> {
  const asking = new Set(((payload.pendingPermissions ?? []) as Array<{ agentId?: string }>).map((pending) => pending.agentId));
  return new Set(rowsOf(payload.agents).filter((agent) => agent.status !== 'sleeping' || asking.has(agent.id)).map((agent) => agent.id));
}

function pickAgents(agents: AgentsByProject, keep: (agent: AgentRow) => boolean): AgentsByProject {
  return Object.fromEntries(Object.entries(agents).map(([projectId, list]) => [projectId, (list as AgentRow[]).filter(keep)]));
}

/** An entry for every agent named, so a missing one never has to be read as something. */
function metaFor(payload: SnapshotPayload, agents: readonly AgentRow[]): Record<string, AgentMeta> {
  const known = (payload.agentsMeta ?? {}) as Record<string, AgentMeta>;
  return Object.fromEntries(agents.map((agent) => [agent.id, known[agent.id]
    ?? { ...EMPTY_META, detailedStatus: (agent as { detailedStatus?: unknown }).detailedStatus ?? null }]));
}

/** `projects` rows with the pin and inactive mark `projectState` holds, once that is known. */
export function projectWire(project: { id: string }, state?: object): object {
  return state ? { ...project, ...state } : project;
}

/** `keys` of `payload`, leaving out what isn't there: absent means not known, never empty. */
function present(payload: SnapshotPayload, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(keys.filter((key) => payload[key] !== undefined).map((key) => [key, payload[key]]));
}

export interface Tier1Options {
  snapshotId: string;
  epoch: string;
  lastSeq: number;
  /** Absent when not every icon's version is known: a phone then keeps the icons it has. */
  iconRefs?: unknown;
  /** The groups and boards as last read, for their hashes. Absent before the first read. */
  boards?: { groupProjects: unknown; bulletinDigests: unknown };
}

export interface Tier1 {
  payload: Record<string, unknown>;
  activeIds: ReadonlySet<string>;
}

/** What a phone needs to draw its first screen. Never the desktop-only canvases or terminal colors. */
export function buildTier1(source: SnapshotPayload, { snapshotId, epoch, lastSeq, iconRefs, boards }: Tier1Options): Tier1 {
  const activeIds = activeAgentIds(source);
  const activeAgents = pickAgents(source.agents, (agent) => activeIds.has(agent.id));
  const quickAgents = (source.quickAgents ?? {}) as AgentsByProject;
  const dispatcherAgent = (source.dispatcher as { agent?: AgentRow } | null | undefined)?.agent;
  const totalCount = rowsOf(source.agents).length;
  const projectState = (source.projectState ?? {}) as Record<string, { pinned: boolean; inactive: boolean }>;
  const tier2Hashes: Tier2Hashes = {
    sleepingAgents: contentHash(pickAgents(source.agents, (agent) => !activeIds.has(agent.id))),
    plugins: contentHash(source.plugins ?? []),
    // Empty never matches a saved hash, so a phone waits for Tier 2.
    groupProjects: boards ? contentHash(boards.groupProjects) : '',
    bulletins: boards ? contentHash(boards.bulletinDigests) : '',
    finishedQuickAgents: source.finishedQuickAgents === undefined ? '' : contentHash(source.finishedQuickAgents),
  };
  return {
    activeIds,
    payload: {
      tier: 1,
      snapshotId,
      epoch,
      lastSeq,
      ...present(source, ['protocolVersion', 'machine']),
      projects: (source.projects as Array<{ id: string }>).map((project) => {
        const state = projectState[project.id];
        return projectWire(project, state && { pinned: state.pinned, inactive: state.inactive });
      }),
      activeAgents,
      quickAgents,
      agentsMeta: metaFor(source, [...rowsOf(activeAgents), ...rowsOf(quickAgents), ...(dispatcherAgent ? [dispatcherAgent] : [])]),
      agentCounts: { totalCount, activeCount: activeIds.size, sleepingCount: totalCount - activeIds.size },
      ...present(source, ['projectState', 'idleDays', 'pendingPermissions', 'helperRequests', 'grantRequests', 'dispatcher', 'dispatcherPresence',
        'sessionPaused', 'appUpdate', 'helperRoutingRevision', 'artifactPresentations']),
      ...(iconRefs !== undefined && { iconRefs }),
      tier2Hashes,
    },
  };
}

/**
 * The rest, for the Tier 1 a phone already has. Its agents are every one that
 * Tier 1 left out, whatever they're doing by now: one that woke in between is in
 * neither tier otherwise.
 */
export function buildTier2(source: SnapshotPayload, tier1: { snapshotId: string; lastSeq: number; activeIds: ReadonlySet<string> }, iconRefs?: unknown): Record<string, unknown> {
  const sleepingAgents = pickAgents(source.agents, (agent) => !tier1.activeIds.has(agent.id));
  return {
    tier: 2,
    snapshotId: tier1.snapshotId,
    lastSeq: tier1.lastSeq,
    sleepingAgents,
    agentsMeta: metaFor(source, rowsOf(sleepingAgents)),
    groupProjectActions: [],
    ...present(source, ['plugins', 'groupProjects', 'groupProjectActions', 'groupProjectMembers', 'bulletinDigests', 'finishedQuickAgents',
      'projectLinks', 'projectLinksTruncated', 'orchestrators', 'theme', 'ptyHost']),
    // Only when Tier 1 went out before the icons' versions were known.
    ...(iconRefs !== undefined && { iconRefs }),
  };
}

/** What each project looked like when phones were last told, to find what a change touched. */
export interface ProjectBaseline {
  order: string[];
  rows: Map<string, string>;
  icons: Map<string, string | undefined>;
  idleDays: number | undefined;
}

export interface ProjectDiff {
  updated: string[];
  added: string[];
  removed: string[];
  /** The change can't be told as patches: a new order, an image, or the idle window for every project. */
  needsSnapshot: boolean;
}

export function projectBaseline(projects: ReadonlyArray<{ id: string; icon?: string }>, state: (id: string) => object | undefined, idleDays?: number): ProjectBaseline {
  return {
    order: projects.map((project) => project.id),
    rows: new Map(projects.map((project) => [project.id, JSON.stringify(projectWire(project, state(project.id)))])),
    icons: new Map(projects.map((project) => [project.id, project.icon])),
    idleDays,
  };
}

export function diffProjects(before: ProjectBaseline, after: ProjectBaseline): ProjectDiff {
  const added = after.order.filter((id) => !before.rows.has(id));
  const removed = before.order.filter((id) => !after.rows.has(id));
  const updated = after.order.filter((id) => before.rows.has(id) && before.rows.get(id) !== after.rows.get(id));
  // A new project goes at the end; anywhere else is an order a patch doesn't say.
  const expected = [...before.order.filter((id) => after.rows.has(id)), ...added];
  const needsSnapshot = before.idleDays !== after.idleDays
    || expected.some((id, index) => after.order[index] !== id)
    || after.order.some((id) => after.icons.get(id) !== before.icons.get(id));
  return { updated, added, removed, needsSnapshot };
}

export function agentPatch(projectId: string, agentId: string, agent: object | null) {
  return { patchVersion: ENTITY_PATCH_VERSION, projectId, agentId, agent, deleted: agent === null };
}

export function projectPatch(projectId: string, project: object | null) {
  return { patchVersion: ENTITY_PATCH_VERSION, projectId, project, deleted: project === null };
}

/** One device's view of the network. Made per device as it's sent: the shared buffer only holds that it changed. */
export function networkPatch(summary: object) {
  return { patchVersion: ENTITY_PATCH_VERSION, revision: contentHash(summary), summary };
}
