/**
 * Per-direction connection permissions (D129, #2969, #2972): the store.
 *
 * `connection-grants.json` in the app's data folder (not a project folder an
 * agent can write), `{ version: 1, directions: ConnectionDirection[] }`.
 * One entry per direction that has anything to say: a direction with no
 * entry keeps what its source gave it: a helper or Dispatcher link's starting
 * list, wake included (#3214), until it's saved here.
 *
 * The API, for the canvas, the Connections card, and agents across machines
 * (#3056 Stage 7, where the receiving machine checks a call):
 * - getConnectionDirection(from, to): the entry, or undefined;
 * - deniedConnectionTools(from, to): the tools `from` may not use on `to`;
 * - localConnectionWakeOn(fromId, toId): whether Wake it is on, on this computer (#3215), else as its source started it (#3214);
 * - setConnectionTools(from, to, disabledTools, enabledTools?): replace one direction's lists;
 * - setConnectionDirections(changes, guard): the Dispatcher's lists for several directions, checked under the lock;
 * - fillConnectionTools(from, to, disabledTools, enabledTools): the lists a connection Clubhouse made starts with, where none is saved (#3214);
 * - removeConnectionDirection(from, to): drop one direction's entry;
 * - setConnectionLink(from, to, on): the user's own link for one direction;
 * - linkConnectionDirections(pairs): add user links in one write, retaining saved switches;
 * - listConnectionDirections(agentId): every entry touching an agent;
 * - listLinkedDirections(): every direction the user linked (Make two-way);
 * - removeConnectionDirections(agentId): drop an agent's entries (deleted);
 * - listAllConnectionDirections(): every entry (Stage 7 sends another machine its share);
 * - putConnectionDirection(direction): write one entry as given, keeping its
 *   `updatedAt` (Stage 7: another machine's newer copy of a direction with it);
 * - runConnectionMigration(name, directions, replaceIf?) / connectionMigrationDone(name): a one-time change with its done marker;
 * - onConnectionGrantsChanged(listener): told after each write.
 * A write updates the live binding's disabled tools, so calls are checked
 * against the store with the existing call path.
 */

import { assertEditableConnection, federationDirection } from './dispatcher-federation-policy';
import {
  activeAgentLinks, NEW_CONNECTION_SWITCHES, WAKE_TOOL, directionKey, localWakeOn, normalizeConnectionDirection, CONNECTION_SWITCHES, type AgentAddress, type ConnectionDirection,
} from '../../shared/connection-grants';
import { createSettingsStore, peekStoredSettingsSync, type SettingsCommitPrecondition } from './settings-store';
import { bindingManager } from './clubhouse-mcp/binding-manager';
import { appLog } from './log-service';
import { bindCreatedRecords, rebindRecord, recordActive, remotePeers } from './pairing-bindings';
import { currentSettingsOrigin } from './settings-audit';

export const CONNECTION_GRANTS_VERSION = 1;

/** Optional human-host operation fence; ordinary local calls retain their behavior. */
export interface ConnectionCommitPrecondition extends SettingsCommitPrecondition {
  direction?(from: AgentAddress, to: AgentAddress, current: ConnectionDirection | undefined): void;
  committed?(written: readonly ConnectionDirection[]): void;
}

interface ConnectionGrantsFile {
  version?: number;
  directions: unknown[];
  /** One-time changes already made to the file, by name (#3215). */
  migrations?: string[];
}

// Atomic, and a failed save rolls back, so the store and the live bindings never disagree.
// Audited like every settings store (the inventory requires it).
const store = createSettingsStore<ConnectionGrantsFile>(
  'connection-grants.json',
  { version: CONNECTION_GRANTS_VERSION, directions: [] },
  undefined,
  { atomic: true, rollBackFailedSaves: true, skipUnchangedUpdates: true, audit: { key: 'connection_grants' } },
);

/** The other computers a direction is with: the pairings its authority is bound to. */
const directionPeers = (d: Pick<ConnectionDirection, 'from' | 'to'>) => remotePeers([d.from.machineId, d.to.machineId]);

function rawDirections(file: ConnectionGrantsFile | undefined): ConnectionDirection[] {
  return (Array.isArray(file?.directions) ? file.directions : []).map(normalizeConnectionDirection).filter((d): d is ConnectionDirection => !!d);
}

/**
 * Every write goes through here. A direction with another computer that this
 * write creates is bound to the pairing with it now, before the file is saved;
 * if that can't be recorded, the write fails and nothing is created.
 */
function update(fn: (file: ConnectionGrantsFile) => ConnectionGrantsFile, precondition?: SettingsCommitPrecondition): Promise<ConnectionGrantsFile> {
  return store.update((file) => {
    const next = fn(file);
    if (next === file) return next;
    const before = new Set(rawDirections(file).map((d) => directionKey(d.from, d.to)));
    bindCreatedRecords('connection', rawDirections(next).filter((d) => !before.has(directionKey(d.from, d.to)))
      .map((d) => ({ key: directionKey(d.from, d.to), peers: directionPeers(d) })));
    return next;
  }, precondition);
}

/** Whether a direction may act: always, between agents here; else only under the pairing it was made under. */
export function connectionDirectionActive(d: Pick<ConnectionDirection, 'from' | 'to'>): boolean {
  const peers = directionPeers(d);
  return peers.length === 0 || recordActive('connection', directionKey(d.from, d.to), peers);
}

/** Every tool a direction could offer, all off: what an inactive direction allows. */
const ALL_SWITCHES_OFF = [...new Set(CONNECTION_SWITCHES.map((s) => s.tool))];

/**
 * The direction as authority: as saved while it is active; inactive, with no
 * source and every switch off, so no call, wake or share is admitted by it.
 * Displays read {@link getConnectionDirection}, which keeps the saved contents.
 */
export function connectionAuthority(from: AgentAddress, to: AgentAddress): ConnectionDirection | undefined {
  const direction = getConnectionDirection(from, to);
  if (!direction || federationDirection(from, to) || connectionDirectionActive(direction)) return direction;
  return { from: direction.from, to: direction.to, disabledTools: ALL_SWITCHES_OFF, ...(direction.removedByUser && { removedByUser: true }), updatedAt: direction.updatedAt, inactive: true };
}

/** Saved contents, marked when inactive: for the Connections card. */
export function withActivity(d: ConnectionDirection): ConnectionDirection {
  return connectionDirectionActive(d) ? d : { ...d, inactive: true };
}

/**
 * The person turned an inactive direction back on, in a window on this
 * computer: bind it to the pairing with the other computer as it is now.
 * Refused unless that computer is paired now. Contents are left as saved.
 */
export function reenableConnectionDirection(from: AgentAddress, to: AgentAddress): ConnectionDirection {
  const saved = savedDirection(from, to);
  if (!saved) throw new Error('That connection is no longer saved.');
  const peers = directionPeers(saved);
  if (peers.length === 0 || connectionDirectionActive(saved)) return saved;
  rebindRecord('connection', directionKey(saved.from, saved.to), peers);
  for (const listener of [...listeners]) {
    try { listener(saved.from, saved.to); } catch { /* telemetry-exempt: one listener failing must not stop the others */ }
  }
  return saved;
}

/**
 * A person, in a window on this computer, turned the connection between an
 * agent here and one on another computer back on. Both directions that are
 * inactive are bound to the pairing with that computer as it is now. Agents,
 * phones and remote control never reach this: only the app's own window.
 */
export function reenableRemoteConnection(agentId: string, machine: string, remoteAgentId: string): ConnectionDirection[] {
  const origin = currentSettingsOrigin();
  if (origin.surface !== 'ui' || origin.actorId) throw new Error('Only the person can turn this connection back on.');
  const local = { agentId }, remote = { agentId: remoteAgentId, machineId: machine.toLowerCase() };
  const turned: ConnectionDirection[] = [];
  for (const [from, to] of [[local, remote], [remote, local]] as const) {
    const saved = savedDirection(from, to);
    if (saved && !connectionDirectionActive(saved)) turned.push(reenableConnectionDirection(from, to));
  }
  if (turned.length === 0) throw new Error('That connection is not turned off.');
  return turned;
}

type Listener = (from: AgentAddress, to: AgentAddress) => void;
const listeners = new Set<Listener>();

/**
 * The saved entries, and those touching each agent, kept until the store
 * changes: one lookup must not read every connection ever saved. The store
 * gives a new object for every change and the same one between changes.
 * Never handed out: readers get {@link copyOf}.
 */
let indexed: { file: ConnectionGrantsFile; all: ConnectionDirection[]; byAgent: Map<string, ConnectionDirection[]> } | undefined;

function index(): NonNullable<typeof indexed> {
  const file = store.get();
  if (indexed?.file === file) return indexed;
  const all = rawDirections(file);
  const byAgent = new Map<string, ConnectionDirection[]>();
  for (const d of all) {
    for (const id of new Set([d.from.agentId, d.to.agentId])) {
      const own = byAgent.get(id);
      if (own) own.push(d); else byAgent.set(id, [d]);
    }
  }
  indexed = { file, all, byAgent };
  return indexed;
}

/** A caller's own copy of an entry. */
const copyOf = (d: ConnectionDirection): ConnectionDirection => normalizeConnectionDirection(d)!;

/** The saved entry of one direction, from the shorter of its two agents' lists. */
function savedDirection(from: AgentAddress, to: AgentAddress): ConnectionDirection | undefined {
  const { byAgent } = index();
  const [a, b] = [byAgent.get(from.agentId), byAgent.get(to.agentId)];
  if (!a || !b) return undefined;
  const found = (a.length <= b.length ? a : b).find((d) => sameAddress(d.from, from) && sameAddress(d.to, to));
  return found && copyOf(found);
}

/** A newer build's file: read, never written over (it may hold more than this build knows). */
function writable(): boolean {
  const version = store.get()?.version;
  return version === undefined || version <= CONNECTION_GRANTS_VERSION;
}

/** Whether this build may write the file: false for a newer build's (#3214 says so once, not on every rebuild). */
export function connectionGrantsWritable(): boolean {
  return writable();
}

/** For tests: mark the file as saved by another build's version. */
export async function _setConnectionGrantsVersionForTesting(version: number): Promise<void> {
  await update((file) => ({ ...file, version }));
}

const sameAddress = (a: AgentAddress, b: AgentAddress) => a.agentId === b.agentId && (a.machineId ?? '') === (b.machineId ?? '');

export function getConnectionDirection(from: AgentAddress, to: AgentAddress): ConnectionDirection | undefined {
  return federationDirection(from, to) ?? savedDirection(from, to);
}

/** The tools `from` may not use on `to`: the entry's list, or undefined when the store has nothing to say. */
export function deniedConnectionTools(from: AgentAddress, to: AgentAddress): string[] | undefined {
  return getConnectionDirection(from, to)?.disabledTools;
}

/**
 * Whether `fromId`'s connection to `toId`, both on this computer, has Wake it
 * on (#3215): as saved, else as the source that bound it started it (#3214).
 */
export function localConnectionWakeOn(fromId: string, toId: string): boolean {
  const saved = getConnectionDirection({ agentId: fromId }, { agentId: toId });
  if (saved) return localWakeOn(saved);
  const live = bindingManager.getBindingsForAgent(fromId).find((b) => b.targetKind === 'agent' && b.targetId === toId);
  return localWakeOn(undefined, live?.enabledTools) && !live?.disabledTools?.includes(WAKE_TOOL);
}

/** Every entry where the agent sends or receives. */
export function listConnectionDirections(agentId: string): ConnectionDirection[] {
  return (index().byAgent.get(agentId) ?? []).map(copyOf);
}

/** Committed display metadata only: no optimistic cache, temp cleanup, migration or permission writes. */
export function listConnectionDirectionsForInspection(agentId: string): ConnectionDirection[] {
  const raw = peekStoredSettingsSync('connection-grants.json');
  if (raw === 'missing') return [];
  if (raw === 'unreadable' || !Array.isArray(raw.directions)
    || (raw.version !== undefined && raw.version !== CONNECTION_GRANTS_VERSION)) {
    throw new Error('Saved connection direction metadata could not be read. Its files were left unchanged.');
  }
  const directions = raw.directions.map(normalizeConnectionDirection);
  if (!directions.every((direction): direction is ConnectionDirection => direction !== null)
    || new Set(directions.map((direction) => directionKey(direction.from, direction.to))).size !== directions.length) {
    throw new Error('Saved connection direction metadata is invalid or ambiguous. Its files were left unchanged.');
  }
  return directions.filter((direction) => direction.from.agentId === agentId || direction.to.agentId === agentId).map(withActivity);
}

/** Every entry, or those `where` accepts. It must only read what it's given. */
export function listAllConnectionDirections(where?: (d: Readonly<ConnectionDirection>) => boolean): ConnectionDirection[] {
  const { all } = index();
  return (where ? all.filter(where) : all).map(copyOf);
}

/** Every direction the user made a link for. */
export function listLinkedDirections(): ConnectionDirection[] {
  return listAllConnectionDirections((d) => !!d.link);
}

/** What an update returns to leave the entry as it is, telling no one. */
const UNCHANGED = Symbol('unchanged');

async function updateDirection(from: AgentAddress, to: AgentAddress, fn: (current: ConnectionDirection | undefined) => ConnectionDirection | null | typeof UNCHANGED, precondition?: ConnectionCommitPrecondition): Promise<ConnectionDirection | null> {
  assertEditableConnection(from, to);
  if (!writable()) throw new Error('This connection file was saved by a newer Clubhouse, so this one won’t change it.');
  let next: ConnectionDirection | null = null;
  let changed = true;
  await update((file) => {
    const list = (Array.isArray(file.directions) ? file.directions : []).map(normalizeConnectionDirection).filter((d): d is ConnectionDirection => !!d);
    const key = directionKey(from, to);
    const current = list.find((d) => directionKey(d.from, d.to) === key);
    precondition?.direction?.(from, to, current);
    const result = fn(current);
    if (result === UNCHANGED) {
      changed = false;
      next = current ?? null;
      return file;
    }
    next = result;
    const rest = list.filter((d) => directionKey(d.from, d.to) !== key);
    return { ...file, version: CONNECTION_GRANTS_VERSION, directions: next ? [...rest, next] : rest };
  }, precondition);
  precondition?.committed?.(next ? [next] : []);
  if (!changed) return next;
  for (const listener of [...listeners]) {
    try {
      listener(from, to);
    } catch {
      // telemetry-exempt: one listener failing must not stop the others
    }
  }
  return next;
}

/**
 * Replace one direction's disabled tools, and its turned-on tools when given
 * (wake on this computer, #3215); left out, they stay as they are. It's the
 * user's write: a Dispatcher mark (`setBy`) goes. The Dispatcher writes with
 * {@link setConnectionDirections}.
 */
export function setConnectionTools(
  from: AgentAddress, to: AgentAddress, disabledTools: readonly string[], enabledTools?: readonly string[],
  precondition?: ConnectionCommitPrecondition,
): Promise<ConnectionDirection | null> {
  return updateDirection(from, to, (current) => {
    const tools = [...new Set(disabledTools)];
    const enabled = enabledTools ? [...new Set(enabledTools)] : current?.enabledTools ?? [];
    // An entry is kept even when empty: "everything on" must not fall back to a source's list.
    return {
      from, to, disabledTools: tools, ...(enabled.length > 0 && { enabledTools: enabled }),
      ...(current?.link && { link: current.link }), ...(current?.agentLinks && { agentLinks: current.agentLinks }), ...(current?.cardLink && { cardLink: current.cardLink }), ...(current?.removedByUser && { removedByUser: true }), updatedAt: new Date().toISOString(),
    };
  }, precondition);
}

/** One direction's new lists, for {@link setConnectionDirections}. */
export interface DirectionToolsChange {
  from: AgentAddress;
  to: AgentAddress;
  disabledTools: readonly string[];
  enabledTools: readonly string[];
}

/**
 * Replace several directions' lists in one write, with their Dispatcher or
 * agent author retained for subsequent ownership checks.
 * `guard` sees each direction's entry under the store's lock, so a user's
 * write that lands after the caller looked is seen too; it throws to refuse,
 * and then nothing is written. Returning false leaves that direction alone.
 */
export async function setConnectionDirections(
  changes: readonly DirectionToolsChange[],
  guard: (current: ConnectionDirection | undefined, change: DirectionToolsChange) => void | false,
  options: { agentId?: string; precondition?: SettingsCommitPrecondition } = {},
): Promise<ConnectionDirection[]> {
  for (const c of changes) assertEditableConnection(c.from, c.to);
  if (!writable()) throw new Error('This connection file was saved by a newer Clubhouse, so this one won’t change it.');
  let written: ConnectionDirection[] = [];
  await update((file) => {
    const list = (Array.isArray(file.directions) ? file.directions : []).map(normalizeConnectionDirection).filter((d): d is ConnectionDirection => !!d);
    const now = new Date().toISOString();
    const next = changes.flatMap((c): ConnectionDirection[] => {
      const current = list.find((d) => directionKey(d.from, d.to) === directionKey(c.from, c.to));
      if (guard(current, c) === false) return [];
      return [{
        from: c.from, to: c.to, disabledTools: [...new Set(c.disabledTools)],
        ...(c.enabledTools.length > 0 && { enabledTools: [...new Set(c.enabledTools)] }),
        ...(options.agentId ? { setByAgent: options.agentId } : { setBy: 'dispatcher' as const }),
        ...(current?.link && { link: current.link }), ...(current?.agentLinks && { agentLinks: current.agentLinks }), ...(current?.cardLink && { cardLink: current.cardLink }), ...(current?.removedByUser && { removedByUser: true }), updatedAt: now,
      }];
    });
    const keys = new Set(next.map((d) => directionKey(d.from, d.to)));
    written = next;
    return { ...file, version: CONNECTION_GRANTS_VERSION, directions: [...list.filter((d) => !keys.has(directionKey(d.from, d.to))), ...next] };
  }, options.precondition);
  for (const d of written) {
    for (const listener of [...listeners]) {
      try {
        listener(d.from, d.to);
      } catch {
        // telemetry-exempt: one listener failing must not stop the others
      }
    }
  }
  return written;
}

/** Roll back only entries this call wrote, never a user's intervening edit. */
export async function rollBackConnectionDirections(written: readonly ConnectionDirection[]): Promise<void> {
  if (written.length === 0) return;
  if (!writable()) throw new Error('This connection file was saved by a newer Clubhouse, so this one won’t change it.');
  await update((file) => ({
    ...file,
    directions: (Array.isArray(file.directions) ? file.directions : []).filter((raw) => {
      const current = normalizeConnectionDirection(raw);
      return !current || !written.some((d) => JSON.stringify(d) === JSON.stringify(current));
    }),
  }));
  for (const d of written) {
    for (const listener of [...listeners]) {
      try { listener(d.from, d.to); } catch {
        // telemetry-exempt: one listener failing must not stop the others
      }
    }
  }
}

/**
 * Save the lists a direction starts with, only where it has no entry yet
 * (decided under the store's lock): a connection Clubhouse made (#3214), so a
 * choice saved meanwhile stands. Returns whether it was written.
 */
export async function fillConnectionTools(from: AgentAddress, to: AgentAddress, disabledTools: readonly string[], enabledTools: readonly string[] = []): Promise<boolean> {
  let written = false;
  await updateDirection(from, to, (current) => {
    if (current) return UNCHANGED;
    written = true;
    const enabled = [...new Set(enabledTools)];
    return { from, to, disabledTools: [...new Set(disabledTools)], ...(enabled.length > 0 && { enabledTools: enabled }), updatedAt: new Date().toISOString() };
  });
  return written;
}

/** Drop one direction's entry, link and all: a link the Dispatcher made and removed again (#3215). */
export function removeConnectionDirection(from: AgentAddress, to: AgentAddress): Promise<ConnectionDirection | null> {
  return updateDirection(from, to, (current) => (current ? null : UNCHANGED));
}

/** Turn the user's own link for one direction on or off (Make two-way). */
export function setConnectionLink(from: AgentAddress, to: AgentAddress, on: boolean, defaultTools: readonly string[] = [], precondition?: ConnectionCommitPrecondition): Promise<ConnectionDirection | null> {
  return updateDirection(from, to, (current) => {
    if (!on) return current ? { ...current, link: undefined, updatedAt: new Date().toISOString() } : null;
    return {
      from, to,
      disabledTools: current?.disabledTools ?? [...defaultTools],
      ...(current?.enabledTools && { enabledTools: current.enabledTools }),
      link: current?.link ?? { createdAt: new Date().toISOString() },
      ...(current?.agentLinks && { agentLinks: current.agentLinks }), ...(current?.cardLink && { cardLink: current.cardLink }),
      updatedAt: new Date().toISOString(),
    };
  }, precondition);
}

/** Add explicit user links atomically; only absent directions get new-connection defaults. */
export async function linkConnectionDirections(
  pairs: readonly Pick<ConnectionDirection, 'from' | 'to'>[],
  precondition?: ConnectionCommitPrecondition,
): Promise<ConnectionDirection[]> {
  const requested = new Map<string, Pick<ConnectionDirection, 'from' | 'to'>>();
  for (const pair of pairs) {
    assertEditableConnection(pair.from, pair.to);
    const valid = normalizeConnectionDirection(pair);
    if (!valid) throw new Error('That connection address is not valid.');
    requested.set(directionKey(valid.from, valid.to), { from: valid.from, to: valid.to });
  }
  if (requested.size === 0) return [];
  const written: ConnectionDirection[] = [];
  const apply = (file: ConnectionGrantsFile) => {
    if (file.version !== undefined && file.version > CONNECTION_GRANTS_VERSION) throw new Error('This connection file was saved by a newer Clubhouse, so this one won’t change it.');
    if (!Array.isArray(file.directions)) throw new Error('The saved connection directions are not a list, so this version will not change them.');
    // Read through the normalizer, but do not rewrite unrelated or already-linked raw records.
    const directions = [...file.directions];
    const list = directions.map(normalizeConnectionDirection);
    const now = new Date().toISOString();
    for (const [key, { from, to }] of requested) {
      const index = list.findIndex((d) => d && directionKey(d.from, d.to) === key);
      const current = list[index];
      precondition?.direction?.(from, to, current ?? undefined);
      if (current?.link) continue;
      const timestamp = current?.removedByUser ? new Date(Math.max(Date.parse(now), Date.parse(current.updatedAt) + 1)).toISOString() : now;
      const enabled = current ? current.enabledTools : NEW_CONNECTION_SWITCHES.enabledTools;
      const next: ConnectionDirection = {
        from, to, disabledTools: [...(current?.disabledTools ?? NEW_CONNECTION_SWITCHES.disabledTools)],
        ...(enabled && enabled.length > 0 && { enabledTools: [...enabled] }),
        link: { createdAt: timestamp }, ...(current?.agentLinks && { agentLinks: current.agentLinks }), ...(current?.cardLink && { cardLink: current.cardLink }), updatedAt: timestamp,
      };
      if (index >= 0) directions[index] = next;
      else directions.push(next);
      written.push(next);
    }
    return written.length === 0 ? file : { ...file, version: CONNECTION_GRANTS_VERSION, directions };
  };
  if (precondition) await update(apply, precondition);
  else await update(apply);
  precondition?.committed?.(written);
  for (const d of written) {
    for (const listener of [...listeners]) {
      try {
        listener(d.from, d.to);
      } catch {
        // telemetry-exempt: the fixed appLog warning reports failure without exposing listener details
        appLog('core:mcp', 'warn', 'Could not notify a connection-permissions listener after saving grants');
      }
    }
  }
  return written;
}


function cHasRemoteSender(pair: Pick<ConnectionDirection, 'from' | 'to'>): boolean { return !!pair.from.machineId; }

/** Update an agent-created network source under the store lock. */
export async function updateAgentNetworkLinks(
  pairs: readonly Pick<ConnectionDirection, 'from' | 'to'>[],
  owner: { agentId: string; machineId: string; name?: string },
  action: 'add' | 'remove' | 'tools',
  disabled?: readonly (readonly string[])[],
): Promise<ConnectionDirection[]> {
  if (!writable()) throw new Error('This connection file was saved by a newer Clubhouse.');
  const written: ConnectionDirection[] = [];
  await update((file) => {
    if (file.version !== undefined && file.version > CONNECTION_GRANTS_VERSION) throw new Error('This connection file was saved by a newer Clubhouse.');
    if (!Array.isArray(file.directions)) throw new Error('Saved connection directions are invalid.');
    const directions = [...file.directions];
    const now = new Date().toISOString();
    for (const [i, pair] of pairs.entries()) {
      const key = directionKey(pair.from, pair.to);
      const index = directions.findIndex((raw) => { const d = normalizeConnectionDirection(raw); return d && directionKey(d.from, d.to) === key; });
      const current = index < 0 ? undefined : normalizeConnectionDirection(directions[index]) ?? undefined;
      if (action === 'add' && current?.removedByUser) throw new Error('The user removed this connection. Only the user can reconnect it.');
      const links = current?.agentLinks ?? [];
      const active = activeAgentLinks(current);
      const mine = active.some((l) => l.agentId === owner.agentId && l.machineId === owner.machineId);
      if (action !== 'add' && !mine) throw new Error('You did not make that connection source.');
      if ((action === 'tools' || (action === 'remove' && disabled?.[i] !== undefined)) && (current?.link || current?.cardLink || active.length !== 1 || current.setByAgent !== owner.agentId || (cHasRemoteSender(pair) && current.agentToolsProtected !== false))) throw new Error('Another source or the user owns these switches.');
      if (action === 'add' && disabled?.[i] && current && (current.link || current.cardLink || active.length || current.setByAgent !== owner.agentId)) throw new Error('That direction already has saved switches.');
      if (action === 'add' && !mine && links.length >= 50 && !links.some((l) => l.agentId === owner.agentId && l.machineId === owner.machineId)) throw new Error('This direction has too many saved agent sources.');
      if (action === 'add' && links.some((l) => l.removedByUser)) throw new Error('The user removed an agent source. Only the user can reconnect it.');
      const nextLinks = action === 'add' && !mine ? [...links.filter((l) => l.agentId !== owner.agentId || l.machineId !== owner.machineId), { ...owner, createdAt: new Date(Math.max(Date.parse(now), ...links.filter((l) => l.agentId === owner.agentId && l.machineId === owner.machineId).map((l) => Date.parse(l.removedAt ?? l.createdAt) + 1))).toISOString() }]
        : action === 'remove' ? links.map((l) => l.agentId === owner.agentId && l.machineId === owner.machineId ? { ...l, removedAt: new Date(Math.max(Date.parse(now), Date.parse(l.createdAt) + 1)).toISOString() } : l) : links;
      const next: ConnectionDirection = {
        ...current, ...pair,
        // Removing a source never edits the direction's saved permissions.
        disabledTools: [...((action === 'remove' ? undefined : disabled?.[i]) ?? current?.disabledTools ?? NEW_CONNECTION_SWITCHES.disabledTools)],
        ...(nextLinks.length ? { agentLinks: nextLinks } : { agentLinks: undefined }),
        ...((action === 'tools' || (action === 'add' && (!current || !!disabled?.[i]))) && { setByAgent: owner.agentId }),
        updatedAt: now,
      };
      if (index < 0) directions.push(next); else directions[index] = next;
      written.push(next);
    }
    return { ...file, version: CONNECTION_GRANTS_VERSION, directions };
  });
  for (const d of written) for (const listener of [...listeners]) {
    try { listener(d.from, d.to); } catch { /* telemetry-exempt: other listeners still run */ }
  }
  return written;
}

/** Persist a last-source removal so both endpoints refuse agent reconnections. */
export function markNetworkDirectionRemovedByUser(
  from: AgentAddress,
  to: AgentAddress,
  precondition?: ConnectionCommitPrecondition,
): Promise<ConnectionDirection | null> {
  const fn = (current: ConnectionDirection | undefined): ConnectionDirection | null | typeof UNCHANGED => (
    current && !current.link && !current.cardLink && !activeAgentLinks(current).length
      ? { ...current, removedByUser: true, setByAgent: undefined, updatedAt: new Date(Math.max(Date.now(), Date.parse(current.updatedAt) + 1)).toISOString() }
      : UNCHANGED
  );
  return precondition ? updateDirection(from, to, fn, precondition) : updateDirection(from, to, fn);
}

/** Remove every agent-created network source on a direction at the user's request. */
export function removeAgentNetworkSources(
  from: AgentAddress,
  to: AgentAddress,
  options: { byUser?: boolean; precondition?: ConnectionCommitPrecondition } = {},
): Promise<ConnectionDirection | null> {
  const fn = (current: ConnectionDirection | undefined): ConnectionDirection | null | typeof UNCHANGED => (
    activeAgentLinks(current).length
      ? { ...current!, agentLinks: current!.agentLinks!.map((l) => l.removedAt ? l : ({ ...l, removedAt: new Date(Math.max(Date.now(), Date.parse(l.createdAt) + 1)).toISOString(), ...(options.byUser !== false && { removedByUser: true }) })), updatedAt: new Date().toISOString() }
      : UNCHANGED
  );
  return options.precondition ? updateDirection(from, to, fn, options.precondition) : updateDirection(from, to, fn);
}

/** The person explicitly reconnected a pair, so agent-source removals no longer block it. */
export function clearUserRemovedAgentNetworkSources(from: AgentAddress, to: AgentAddress): Promise<ConnectionDirection | null> {
  if (!getConnectionDirection(from, to)?.agentLinks?.some((link) => link.removedByUser)) return Promise.resolve(null);
  return updateDirection(from, to, (current) => {
    if (!current?.agentLinks?.some((link) => link.removedByUser)) return UNCHANGED;
    const now = Date.now();
    return { ...current, agentLinks: current.agentLinks.map((link) => link.removedByUser
      ? { ...link, removedByUser: undefined, removedAt: new Date(Math.max(now, Date.parse(link.removedAt ?? link.createdAt) + 1)).toISOString() } : link), updatedAt: new Date(now).toISOString() };
  });
}

/** Create the card's directions and their selected switches in one store write. */
export async function linkCardDirections(changes: readonly DirectionToolsChange[], precondition?: ConnectionCommitPrecondition): Promise<ConnectionDirection[]> {
  if (!writable()) throw new Error('This connection file was saved by a newer Clubhouse.');
  const written: ConnectionDirection[] = [];
  await update((file) => {
    if (file.version !== undefined && file.version > CONNECTION_GRANTS_VERSION) throw new Error('This connection file was saved by a newer Clubhouse.');
    if (!Array.isArray(file.directions)) throw new Error('Saved connection directions are invalid.');
    const directions = [...file.directions];
    const now = new Date().toISOString();
    for (const change of changes) {
      if (!normalizeConnectionDirection(change)) throw new Error('That connection address is invalid.');
      const key = directionKey(change.from, change.to);
      const index = directions.findIndex((raw) => { const d = normalizeConnectionDirection(raw); return d && directionKey(d.from, d.to) === key; });
      const current = index < 0 ? undefined : normalizeConnectionDirection(directions[index]) ?? undefined;
      precondition?.direction?.(change.from, change.to, current);
      if (current?.link || current?.cardLink || activeAgentLinks(current).length) throw new Error('That direction is already connected.');
      const timestamp = current?.removedByUser ? new Date(Math.max(Date.parse(now), Date.parse(current.updatedAt) + 1)).toISOString() : now;
      // Apply the person's known switches without erasing newer switches on a saved tool-only direction.
      const unknown = (tool: string) => !CONNECTION_SWITCHES.some(entry => entry.tool === tool);
      const next: ConnectionDirection = { ...current, setBy: undefined, setByAgent: undefined, removedByUser: undefined, from: change.from, to: change.to,
        disabledTools: [...new Set([...change.disabledTools, ...(current?.disabledTools.filter(unknown) ?? [])])],
        enabledTools: [...new Set([...change.enabledTools, ...(current?.enabledTools?.filter(unknown) ?? [])])],
        cardLink: { createdAt: timestamp }, updatedAt: timestamp };
      if (index < 0) directions.push(next); else directions[index] = next;
      written.push(next);
    }
    return { ...file, version: CONNECTION_GRANTS_VERSION, directions };
  }, precondition);
  precondition?.committed?.(written);
  for (const d of written) for (const listener of [...listeners]) {
    try { listener(d.from, d.to); } catch { /* telemetry-exempt: other listeners still run */ }
  }
  return written;
}

/** Remove only the source made in the Connections card. */
export function removeCardDirection(from: AgentAddress, to: AgentAddress, precondition?: ConnectionCommitPrecondition): Promise<ConnectionDirection | null> {
  return updateDirection(from, to, (current) => current?.cardLink ? { ...current, cardLink: undefined, updatedAt: new Date().toISOString() } : UNCHANGED, precondition);
}

/**
 * Write one direction as given, `updatedAt` included, when it's newer than the
 * entry here (decided under the store's lock): another machine's copy of a
 * direction between it and this one (#3064, D234). Returns whether it was written.
 */
export async function putConnectionDirection(direction: ConnectionDirection, options: { allowUserReconnect?: boolean; precondition?: ConnectionCommitPrecondition } = {}): Promise<boolean> {
  let applied = false;
  await updateDirection(direction.from, direction.to, (current) => {
    const incoming = direction.agentLinks;
    const merged = new Map((current?.agentLinks ?? []).map((link) => [`${link.agentId}\u0000${link.machineId}`, link]));
    for (const link of incoming ?? []) {
      const key = `${link.agentId}\u0000${link.machineId}`;
      const prior = merged.get(key);
      if (prior?.removedByUser && !link.removedAt) continue;
      if (!prior || Date.parse(link.removedAt ?? link.createdAt) > Date.parse(prior.removedAt ?? prior.createdAt) || (link.removedAt && !prior.removedAt && link.removedAt === prior.createdAt)) {
        // Only a newer, explicit removal tombstone from an authenticated endpoint
        // can clear a user removal. Active sources alone never clear it.
        const reconnect = options.allowUserReconnect && !!link.removedAt && !link.removedByUser;
        merged.set(key, prior?.removedByUser && !reconnect ? { ...link, removedByUser: true } : link);
      }
    }
    const newer = !current || Date.parse(current.updatedAt) < Date.parse(direction.updatedAt);
    const links = [...merged.values()];
    if (links.length > 50) throw new Error('This direction has too many saved agent sources to merge safely.');
    const protectedState = direction.agentToolsProtected ?? current?.agentToolsProtected;
    if (!newer && protectedState === current?.agentToolsProtected && JSON.stringify(links) === JSON.stringify(current?.agentLinks ?? [])) return UNCHANGED;
    applied = true;
    return { ...(newer ? direction : current!), ...(protectedState !== undefined && { agentToolsProtected: protectedState }), ...(links.length ? { agentLinks: links } : { agentLinks: undefined }) };
  }, options.precondition);
  return applied;
}

/**
 * Drop every entry of a deleted agent, or of several in one write. `keepOtherMachines`: an entry with an
 * agent on another machine stays (its link already off), so that machine hears
 * of the removal rather than bringing the link back (#3064).
 */
export async function removeConnectionDirections(agentId: string | readonly string[], options: { keepOtherMachines?: boolean } = {}): Promise<void> {
  if (!writable()) return;
  const gone = new Set(typeof agentId === 'string' ? [agentId] : agentId);
  await update((file) => {
    const list = (Array.isArray(file.directions) ? file.directions : []).map(normalizeConnectionDirection).filter((d): d is ConnectionDirection => !!d);
    return {
      ...file,
      version: CONNECTION_GRANTS_VERSION,
      directions: list.filter((d) => (!gone.has(d.from.agentId) && !gone.has(d.to.agentId)) || (options.keepOtherMachines && (!!d.from.machineId || !!d.to.machineId || !!d.agentLinks?.length))),
    };
  });
}

/** Whether a one-time change named `name` was already made to the store (#3215). */
export function connectionMigrationDone(name: string): boolean {
  const done = store.get()?.migrations;
  return Array.isArray(done) && done.includes(name);
}

/**
 * Make a one-time change, in one write with its done marker: each direction
 * given is written only where the store has no entry for it yet, or where
 * `replaceIf` says the entry there may go (both decided under the store's
 * lock), and the marker is kept so it never runs again (#3215). Returns the
 * directions it wrote, or null when the change was already made.
 */
export async function runConnectionMigration(
  name: string, directions: readonly ConnectionDirection[], replaceIf: (current: ConnectionDirection, next: ConnectionDirection) => boolean = () => false,
): Promise<ConnectionDirection[] | null> {
  for (const c of directions) assertEditableConnection(c.from, c.to);
  if (!writable()) throw new Error('This connection file was saved by a newer Clubhouse, so this one won’t change it.');
  let written = null as ConnectionDirection[] | null;
  await update((file) => {
    const done = Array.isArray(file.migrations) ? file.migrations.filter((m): m is string => typeof m === 'string') : [];
    if (done.includes(name)) return file;
    const list = (Array.isArray(file.directions) ? file.directions : []).map(normalizeConnectionDirection).filter((d): d is ConnectionDirection => !!d);
    const current = new Map(list.map((d) => [directionKey(d.from, d.to), d]));
    written = directions.filter((d) => {
      const there = current.get(directionKey(d.from, d.to));
      return !there || replaceIf(there, d);
    });
    const replaced = new Set(written.map((d) => directionKey(d.from, d.to)));
    return { ...file, version: CONNECTION_GRANTS_VERSION, directions: [...list.filter((d) => !replaced.has(directionKey(d.from, d.to))), ...written], migrations: [...done, name] };
  });
  for (const d of written ?? []) {
    for (const listener of [...listeners]) {
      try {
        listener(d.from, d.to);
      } catch {
        // telemetry-exempt: one listener failing must not stop the others
      }
    }
  }
  return written;
}

/** For tests: forget a one-time change was made. */
export async function _forgetConnectionMigrationForTesting(name: string): Promise<void> {
  await update((file) => ({ ...file, migrations: (file.migrations ?? []).filter((m) => m !== name) }));
}

export function onConnectionGrantsChanged(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
