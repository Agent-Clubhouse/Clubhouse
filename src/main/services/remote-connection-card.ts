/**
 * The Connections card of an agent viewed from another computer: the connections the agent's own
 * computer lists, one row per other end. The source pages are parts of that same list.
 */
import type { RemoteDetailsCard } from '../../shared/remote-agent-details';
import type { RemoteConnectionDetailsQuery, RemoteConnectionPageSource } from '../../shared/remote-details-query';
import { formatAgentAddress, parseAgentAddress } from '../../shared/agent-address';
import {
  activeAgentLinks, CONNECTION_SWITCHES, localDirectionTools, networkDirectionTools, type ConnectionDirection as SavedDirection,
} from '../../shared/connection-grants';
import { CONNECTION_SOURCE_LABELS, connectionSourceKind, type ConnectionSourceKind } from '../../shared/connection-sources';
import { actionDetailsNames } from './actions/details-names';
import { getSatellite } from './annex-client';
import { peekStatusPeers } from './annex-peers';
import { bindingManager } from './clubhouse-mcp/binding-manager';
import type { BindingTargetKind, McpBinding } from './clubhouse-mcp/types';
import { listConnectionDirectionsForInspection } from './connection-grants-store';
import { inspectConnectionSources } from './connection-sources';
import { isDispatcherIdentityAgentId } from './dispatcher/dispatcher-service';
import { isBindingRemovedByUser, persistedPairKey, type PersistedBinding } from './persisted-bindings';
import { row } from './remote-details-presentation';

const PAGE_ROWS = 50;
/** The largest offset a page query may carry. */
const MAX_OFFSET = 4096;

export interface ConnectionCardReadOptions {
  authorized(): boolean;
  page?: RemoteConnectionDetailsQuery;
  family?: { parentId?: string; helperIds: ReadonlySet<string> };
}

interface Direction {
  binding?: McpBinding;
  saved?: SavedDirection;
  /** What holds it, with why when that source isn't active. */
  sources: Map<ConnectionSourceKind, string | undefined>;
}
interface Connection {
  /** The other end: an agent address, or the target id of a browser, terminal, plugin or group project. */
  id: string;
  machine?: string;
  /** Unset for a saved target that isn't connected now, whose kind the list doesn't say. */
  kind?: BindingTargetKind;
  name?: string;
  family?: 'orchestrator' | 'helper';
  to?: Direction;
  from?: Direction;
}
type Names = ReturnType<typeof actionDetailsNames>['names'];

const directionsOf = (c: Connection) => [c.to, c.from].filter((d) => d !== undefined);
const heldBy = (kind: ConnectionSourceKind) => (c: Connection) => directionsOf(c).some((d) => d.sources.has(kind));
/** Only outgoing and incoming are offered. A viewer that asks for a list this host used to share gets that part of the one list. */
const PAGE_PARTS: Record<Exclude<RemoteConnectionPageSource, 'zone-records'>, (c: Connection) => boolean> = {
  outgoing: (c) => !!c.to, incoming: (c) => !!c.from,
  directions: (c) => directionsOf(c).some((d) => d.saved), sources: (c) => directionsOf(c).some((d) => d.sources.size > 0),
  'manual-dispatcher': heldBy('dispatcher_link'), 'dispatcher-auto': heldBy('dispatcher_auto'), 'tool-records': heldBy('tool_link'), 'canvas-records': heldBy('canvas'),
  helpers: (c) => c.family === 'helper', 'helper-parent': (c) => c.family === 'orchestrator', 'group-records': (c) => c.kind === 'group-project',
};

/** The links a saved direction holds itself: what another computer's agent sends here has no other record on this one. */
const linkKinds = (d: SavedDirection): ConnectionSourceKind[] => [
  ...(d.link ? ['user_link' as const] : []), ...(d.cardLink ? ['card_link' as const] : []), ...(activeAgentLinks(d).length ? ['tool_link' as const] : []),
];

/** An incoming wire's label and target name are this agent's own. */
const wireName = (w: McpBinding | PersistedBinding, outgoing: boolean): string | undefined =>
  (outgoing ? (w.targetKind === 'group-project' && w.projectName) || w.targetName || w.label : w.agentName);

/** Every connection touching the agent, keyed by its other end. */
function connectionsOf(selected: string, { pairs, wires }: Awaited<ReturnType<typeof inspectConnectionSources>>, saved: readonly SavedDirection[], family: ConnectionCardReadOptions['family']): Connection[] {
  const connections = new Map<string, Connection>();
  const at = (from: string, to: string) => {
    const other = parseAgentAddress(from === selected ? to : from), id = formatAgentAddress(other);
    let connection = connections.get(id);
    if (!connection) connections.set(id, connection = { id, machine: other.machine, family: id === family?.parentId ? 'orchestrator' : family?.helperIds.has(id) ? 'helper' : undefined });
    const direction: Direction = connection[from === selected ? 'to' : 'from'] ??= { sources: new Map() };
    return { connection, direction };
  };
  for (const binding of bindingManager.getAllBindings()) {
    const outgoing = binding.agentId === selected;
    if (!outgoing && (binding.targetId !== selected || binding.targetKind !== 'agent')) continue;
    const { connection, direction } = at(binding.agentId, binding.targetId);
    direction.binding = binding;
    connection.kind = outgoing ? binding.targetKind : 'agent';
    connection.name ??= wireName(binding, outgoing);
  }
  for (const pair of pairs) {
    // A source lists a pair the person removed until its next read.
    if (!pair.bound && isBindingRemovedByUser(pair.agentId, pair.targetId)) continue;
    const { connection, direction } = at(pair.agentId, pair.targetId);
    for (const source of pair.sources) direction.sources.set(source.kind, source.suspended);
    if (direction.sources.has('group_member')) connection.kind ??= 'group-project';
    const outgoing = pair.agentId === selected, wire = wires.get(persistedPairKey(pair.agentId, pair.targetId));
    if (wire) connection.kind ??= outgoing ? wire.targetKind : 'agent';
    connection.name ??= (outgoing ? pair.inspection?.targetName : pair.inspection?.agentName) ?? (wire && wireName(wire, outgoing));
  }
  for (const d of saved) {
    const other = d.from.agentId === selected && !d.from.machineId ? d.to : d.to.agentId === selected && !d.to.machineId ? d.from : undefined;
    if (!other) continue;
    const id = formatAgentAddress({ agentId: other.agentId, machine: other.machineId }), outgoing = other === d.to;
    const kinds = linkKinds(d);
    // Switches outlive the connection they were set on: alone they aren't one.
    if (!kinds.length && !connections.get(id)?.[outgoing ? 'to' : 'from']) continue;
    const { direction } = at(outgoing ? selected : id, outgoing ? id : selected);
    direction.saved = d;
    for (const kind of kinds) if (!direction.sources.has(kind)) direction.sources.set(kind, undefined);
  }
  return [...connections.values()];
}

const machineName = (names: Names, machine: string) => names.device(machine) ?? 'another computer';

/** Whether the other end's computer can be reached. One that only controls this computer has no connection from here to report. */
function computerState(machine: string): string | undefined {
  if (getSatellite(machine)?.state === 'connected') return 'its computer is connected';
  const seen = peekStatusPeers()?.find((peer) => peer.fingerprint.toLowerCase() === machine)?.lastSeen;
  return seen ? `its computer was last seen ${seen}` : undefined;
}

function nameOf(names: Names, c: Connection): string {
  if (c.machine) return names.agent(c.id) ?? `${c.name ?? parseAgentAddress(c.id).agentId} on ${machineName(names, c.machine)}`;
  if (c.kind && c.kind !== 'agent') return c.name ?? names.groupProject(c.id) ?? c.id;
  // The Dispatcher keeps one name everywhere, whatever a wire recorded.
  return (isDispatcherIdentityAgentId(c.id) ? undefined : c.name) ?? names.agent(c.id) ?? c.name ?? names.groupProject(c.id) ?? c.id;
}

function switches(c: Connection, d: Direction): string | undefined {
  if (c.kind && c.kind !== 'agent') return undefined;
  if (!d.saved && !d.binding) return undefined;
  // Links between Dispatchers have fixed switches, on the wire itself.
  const disabled = (d.sources.has('dispatcher_federation') ? d.binding?.disabledTools : undefined) ?? d.saved?.disabledTools ?? d.binding?.disabledTools ?? [];
  const tools = c.machine ? networkDirectionTools(disabled) : localDirectionTools(d.saved, d.binding?.disabledTools, d.binding?.enabledTools);
  const labels = (list: readonly string[]) => CONNECTION_SWITCHES.filter((s) => list.includes(s.tool)).map((s) => s.label).join(', ') || 'none';
  return `on: ${labels(tools.allowed)}; off: ${labels(tools.disabled)}`;
}

function describe(names: Names, c: Connection, switchesKnown: boolean): string {
  const way = c.to && c.from ? 'two-way' : c.to ? 'sends to it' : 'sends to this agent';
  const parts = [c.kind && c.kind !== 'agent' ? c.kind.replace('-', ' ') : c.family ? `${c.family}, ${way}` : way];
  const all = directionsOf(c), sources = new Map<ConnectionSourceKind, string | undefined>();
  for (const [kind, why] of all.flatMap((d) => [...d.sources])) sources.set(kind, sources.get(kind) ?? why);
  const off = all.filter((d) => d.saved?.inactive);
  if (c.machine && off.length) parts.push(`${off.length === all.length ? 'Off' : off[0] === c.to ? 'To it, off' : 'To this agent, off'} since ${machineName(names, c.machine)} was removed or paired again`);
  if (c.machine && off.length < all.length) { const state = computerState(c.machine); if (state) parts.push(state); }
  // The other computer holds the wire of what it sends here, so only a local direction can be told apart as not connected.
  if (!c.machine && all.every((d) => !d.binding)) parts.push('not connected now');
  if (sources.size) parts.push(`From: ${[...sources].map(([kind, why]) => `${CONNECTION_SOURCE_LABELS[kind]}${why ? ` (${why})` : ''}`).join(', ')}`);
  else if (all.some((d) => d.binding)) parts.push('Connected now, but no saved source lists it.');
  const makers = new Set(all.flatMap((d) => activeAgentLinks(d.saved)).map((m) => {
    const address = formatAgentAddress({ agentId: m.agentId, machine: m.machineId });
    return m.name ? `${m.name} on ${machineName(names, m.machineId.toLowerCase())}` : names.agent(address) ?? m.agentId;
  }));
  if (makers.size) parts.push(`Made by ${[...makers].join(', ')}`);
  if (switchesKnown) for (const [d, words] of [[c.to, 'To it'], [c.from, 'To this agent']] as const) {
    const tools = d && !d.saved?.inactive && switches(c, d);
    if (tools) parts.push(`${words}, ${tools}`);
  }
  return parts.join(' · ');
}

export async function readConnectionCard(c: RemoteDetailsCard, selected: string, options: ConnectionCardReadOptions): Promise<void> {
  const check = () => { if (!options.authorized()) throw new Error('revoked'); };
  check();
  const sources = await inspectConnectionSources(selected), { unreadable } = sources;
  check();
  let saved: SavedDirection[] | undefined;
  try { saved = listConnectionDirectionsForInspection(selected); }
  catch { /* telemetry-exempt: the note says the switches couldn't be read, and the other connections still show. */ }
  if (unreadable.length) c.notes.push(`Couldn’t check saved connection sources: ${[...new Set(unreadable.map((id) => CONNECTION_SOURCE_LABELS[connectionSourceKind(id)]))].join(', ')}.`);
  if (!saved) c.notes.push('Couldn’t read the saved switches and links to agents on other computers.');
  const complete = !unreadable.length && !!saved;

  const { names } = actionDetailsNames(() => undefined);
  const rank = (x: Connection) => (x.family === 'orchestrator' ? 0 : x.family === 'helper' ? 1 : x.kind === 'group-project' ? 2 : x.machine ? 4 : 3);
  const listed = connectionsOf(selected, sources, saved ?? [], options.family).map((x) => ({ ...x, name: nameOf(names, x) }))
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  c.summary = listed.length ? String(listed.length) : complete ? 'none' : 'Connection information incomplete';
  if (!listed.length && !complete) c.state = 'error';

  let shown = listed;
  const source = options.page?.source;
  if (options.page && source && source !== 'zone-records') {
    const { offset = 0, projectOffset = 0 } = options.page;
    // The list isn't split by project any more: everything is on the first project page.
    const part = projectOffset ? [] : listed.filter(PAGE_PARTS[source]), after = offset + PAGE_ROWS;
    c.connectionPage = { source, offset, projectOffset, known: part.length, complete, next: after < part.length && after <= MAX_OFFSET ? { offset: after, projectOffset } : null };
    shown = part.slice(offset, after);
  }
  for (const connection of shown) row(c, connection.name, describe(names, connection, !!saved));
}
