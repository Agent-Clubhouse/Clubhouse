/**
 * Connection permissions in the live bindings (D129, #2969, #2972).
 *
 * - A new agent-to-agent binding takes its disabled tools from the store.
 * - A binding a source restores with its own list (a canvas wire saved
 *   before the store) keeps the store's list when it has one, and moves its
 *   own into the store when it doesn't: the migration, pair by pair.
 * - A store write updates the live binding, so calls are checked against the
 *   store by the existing call path (tool-registry's disabled tools).
 * - The user's own links (Make two-way) are a persisted binding source.
 * Make two-way commits its grants before clearing an older session removal;
 * a newer removal during the save wins. Removal listeners still persist
 * asynchronously; their stores are not in that commit.
 */

import { federationDirection } from './dispatcher-federation-policy';
import type { AgentAddress, ConnectionDirection, DirectionTools } from '../../shared/connection-grants';
import {
  activeAgentLinks, NEW_CONNECTION_ENABLED_TOOLS, NEW_CONNECTION_SWITCHES, WAKE_TOOL, directionKey, localDirectionTools,
} from '../../shared/connection-grants';
import type { BindingTargetKind } from './clubhouse-mcp/types';
import { bindingManager, type RestoreOptions } from './clubhouse-mcp/binding-manager';
import {
  copyHostTakesSwitches, isGroupProject, isGroupProjectCopy, memberToolsOffHere, onQueuedWriteProgress, queuedMemberToolsAnswer, recordMemberDisabledTools,
  recordedMemberToolsOff, savedMemberDisabledTools, setCopyToolsHold, unconfirmedMemberSwitches, type MemberToolsWrite,
} from './group-project-membership';
import { GROUP_PROJECT_TOOL_SUFFIXES } from '../../shared/group-project-permissions';
import type { WriteAuthor } from '../../shared/group-project-network';
import {
  connectionGrantsWritable, connectionMigrationDone, deniedConnectionTools, fillConnectionTools, getConnectionDirection, listLinkedDirections, onConnectionGrantsChanged,
  linkConnectionDirections, listAllConnectionDirections, runConnectionMigration, setConnectionLink, setConnectionTools,
} from './connection-grants-store';
import { appLog } from './log-service';
import { recordConnectionChange } from './grant-telemetry';
import * as agentConfig from './agent-config';
import { agentRegistry } from './agent-registry';
import { mcpCallerKind } from './clubhouse-mcp/mcp-call-gate';
import * as projectStore from './project-store';
import {
  clearBindingRemovedByUser, clearSourceRemovedByUser, collectSourcesByPair, isBindingRemovedByUser, listPairsWithoutTools, listStartingTools, markBindingRemovedByUser, markSourceRemovedByUser, onBindingRemovedByUser, persistedPairKey, registerPersistedBindingSource,
  rebuildPersistedBindings,
  type PersistedBinding, type PersistedBindingSource,
} from './persisted-bindings';
import { clearUserRemovedAgentNetworkSources, connectionDirectionActive, markNetworkDirectionRemovedByUser, removeAgentNetworkSources, removeCardDirection, removeConnectionDirection, removeConnectionDirections } from './connection-grants-store';
import { formatAgentAddress, parseAgentAddress, routeOf } from '../../shared/agent-address';
import { onPairingRetired } from './pairing-bindings';
import type { ConnectionCommitPrecondition } from './connection-grants-store';
import * as annexIdentity from './annex-identity';
import { isNetworkComputer, remoteAgentName, rememberRemoteAgentName } from './annex-agent-calls';
import { errorText } from '../../shared/error-text';

export const USER_CONNECTION_SOURCE_ID = 'user-connections';
/** The user's links to agents on other machines (#3064). */
export const NETWORK_CONNECTION_SOURCE_ID = 'network-connections';
export const NETWORK_AGENT_CONNECTION_SOURCE_ID = 'network-agent-connections';
const activeQuickEndpoints = new Set<string>();

const local = (agentId: string): AgentAddress => ({ agentId });

/**
 * A binding end as a store address: a bare id is this machine's, and so is an
 * address naming this machine; another machine's keeps its machine (#3064).
 */
export function connectionEnd(id: string): AgentAddress {
  const address = parseAgentAddress(id);
  const route = routeOf(address, address.machine ? annexIdentity.getIdentity()?.fingerprint : undefined);
  return 'machine' in route ? { agentId: address.agentId, machineId: route.machine } : { agentId: address.agentId };
}

/** The binding target id for a store address: the bare id here, `agentId@machine` elsewhere. */
export function bindingTargetOf(end: AgentAddress): string {
  return end.machineId ? formatAgentAddress({ agentId: end.agentId, machine: end.machineId }) : end.agentId;
}

let newerFileLogged = false;

/**
 * Whether connection-grants.json was saved by a newer Clubhouse, so this one
 * won't change it. Said once per process, not on every rebuild.
 */
export function connectionFileIsNewer(): boolean {
  if (connectionGrantsWritable()) return false;
  if (!newerFileLogged) {
    newerFileLogged = true;
    appLog('core:mcp', 'warn', 'Connection permissions were saved by a newer Clubhouse, so this one won’t change them; new connections keep their starting tools only while running');
  }
  return true;
}

/** For tests: say the newer-file warning again. */
export function _resetConnectionFileWarningForTesting(): void {
  newerFileLogged = false;
}

const sameTools = (a: readonly string[] | undefined, b: readonly string[]) => (a ?? []).length === b.length && b.every((t) => a!.includes(t));

/** The live binding of one agent-to-agent direction. */
const liveAgentBinding = (agentId: string, targetId: string) => bindingManager.getBindingsForAgent(agentId).find((b) => b.targetKind === 'agent' && b.targetId === targetId);

/** The kind of whatever is bound under this id now. */
const boundKind = (agentId: string, targetId: string) => bindingManager.getBindingsForAgent(agentId).find((b) => b.targetId === targetId)?.targetKind;

/** Set an agent direction's lists on its binding, never on another kind of connection under the same id. */
function setAgentBindingTools(agentId: string, targetId: string, ...lists: [disabledTools: string[], enabledTools?: string[]]): void {
  if (liveAgentBinding(agentId, targetId)) bindingManager.setDisabledTools(agentId, targetId, ...lists);
}

/**
 * Restore: the store wins; a list it doesn't have moves in. `starting`: the
 * lists a connection Clubhouse made starts with (#3214), its switches turned
 * on (wake) included, whichever source bound the pair. A saved direction (an
 * explicit everything-on included) is left as it is; otherwise the lists
 * apply, and they're saved once the one-time pass has run (it decides for
 * connections made before it), never over a choice saved meanwhile. A start
 * with every connection tool on is never saved: with no entry, the live
 * binding says that, wake included.
 */
function restoreTools(agentId: string, targetId: string, targetKind: BindingTargetKind, legacy: string[], options: Partial<RestoreOptions> = {}): void {
  const controller = targetKind === 'agent' && federationDirection(connectionEnd(agentId), connectionEnd(targetId));
  if (controller) {
    bindingManager.setDisabledTools(agentId, targetId, controller.disabledTools, []);
    return;
  }
  if (targetKind !== 'agent') {
    bindingManager.setDisabledTools(agentId, targetId, legacy);
    return;
  }
  const saved = deniedConnectionTools(connectionEnd(agentId), connectionEnd(targetId));
  if (options.starting) {
    // Bind and every store write keep the live list in step with a saved one.
    if (saved) return;
    const enabled = options.enabledTools ?? [];
    const live = bindingManager.getBindingsForAgent(agentId).find((b) => b.targetId === targetId);
    if (!sameTools(live?.disabledTools, legacy) || !sameTools(live?.enabledTools, enabled)) bindingManager.setDisabledTools(agentId, targetId, legacy, enabled);
    if (legacy.length === 0 || !connectionMigrationDone(AUTOMATIC_CONNECTION_DEFAULTS_MIGRATION) || connectionFileIsNewer()) return;
    void fillConnectionTools(local(agentId), connectionEnd(targetId), legacy, enabled).catch((err) => {
      // telemetry-exempt: logged; the live binding already has the list, and the next rebuild tries again
      appLog('core:mcp', 'warn', 'Could not save the tools a new connection starts with', { meta: { agentId, targetId, error: errorText(err) } });
    });
    return;
  }
  if (saved) {
    bindingManager.setDisabledTools(agentId, targetId, saved);
    return;
  }
  bindingManager.setDisabledTools(agentId, targetId, legacy);
  if (connectionFileIsNewer()) return;
  void setConnectionTools(local(agentId), connectionEnd(targetId), legacy).then(() => {
    recordConnectionChange({ fromAgentId: agentId, toAgentId: targetId, disabledTools: legacy, migrated: true });
  }, (err) => {
    // telemetry-exempt: logged; the live binding already has the list, and the next restore tries again
    appLog('core:mcp', 'warn', 'Could not move a wire’s disabled tools into the connection store', { meta: { agentId, targetId, error: errorText(err) } });
  });
}

/** A member's connection to its group project: no other kind of connection under that id stands for it. */
const memberBindingOf = (agentId: string, groupProjectId: string) => bindingManager.getBindingsForAgent(agentId).find((b) => b.targetKind === 'group-project' && b.targetId === groupProjectId);

/** Per binding, the tools off only because a copy's saved state couldn't be read. */
const unreadHolds = new WeakMap<object, Set<string>>();

/** Turn these tools off on a member's live binding now, turning none on. */
function turnOffMemberTools(agentId: string, groupProjectId: string, tools: readonly string[]): void {
  const binding = memberBindingOf(agentId, groupProjectId);
  if (!binding) return;
  const live = binding.disabledTools ?? [];
  // Off for a reason of their own now, so a read that works leaves them off.
  const unread = unreadHolds.get(binding);
  for (const tool of tools) unread?.delete(tool);
  const stricter = [...new Set([...live, ...tools])];
  if (stricter.length > live.length) bindingManager.setDisabledTools(agentId, groupProjectId, stricter);
}

/** A copy's saved state can't be read: every group project tool is off until it can. */
function holdAllMemberTools(agentId: string, groupProjectId: string): void {
  const binding = memberBindingOf(agentId, groupProjectId);
  if (!binding) return;
  const live = binding.disabledTools ?? [];
  const added = GROUP_PROJECT_TOOL_SUFFIXES.filter((tool) => !live.includes(tool));
  if (added.length === 0) return;
  unreadHolds.set(binding, new Set([...(unreadHolds.get(binding) ?? []), ...added]));
  bindingManager.setDisabledTools(agentId, groupProjectId, [...live, ...added]);
}

function unreadableState(agentId: string, groupProjectId: string, err: unknown): void {
  holdAllMemberTools(agentId, groupProjectId);
  // telemetry-exempt: logged; the next read that works releases the hold
  appLog('core:mcp', 'warn', 'A group project copy’s tool switches can’t be read, so its tools are off', { meta: { kind: (err as NodeJS.ErrnoException | undefined)?.code ?? 'invalid' } });
}

/** The saved state reads again: undo what only its being unreadable turned off. */
function releaseUnreadHold(agentId: string, groupProjectId: string): void {
  const binding = memberBindingOf(agentId, groupProjectId);
  const unread = binding && unreadHolds.get(binding);
  if (!unread) return;
  unreadHolds.delete(binding);
  bindingManager.setDisabledTools(agentId, groupProjectId, (binding.disabledTools ?? []).filter((tool) => !unread.has(tool)));
}

/**
 * What stays off besides the list being applied: on a copy what its changes hold
 * off, and for a change that names what it turns on, the rest of the record.
 * Undefined, with every tool off, when it can't be read.
 */
async function stayingOff(agentId: string, groupProjectId: string, turnsOn?: readonly string[]): Promise<string[] | undefined> {
  try {
    const recorded = turnsOn ? (await recordedMemberToolsOff(groupProjectId, agentId)).filter((tool) => !turnsOn.includes(tool)) : [];
    return [...recorded, ...await memberToolsOffHere(groupProjectId, agentId)];
  } catch (err) {
    // telemetry-exempt: logged there; nothing is turned on
    unreadableState(agentId, groupProjectId, err);
    return undefined;
  }
}

/**
 * What a member's connection has off for a reason of its own: not what only an
 * unreadable state holds off, nor what the host has accepted turning on. A
 * turn-on still unanswered is only a request, so its tool is still off.
 */
function connectionToolsOff(agentId: string, groupProjectId: string): string[] {
  const binding = memberBindingOf(agentId, groupProjectId);
  const unread = binding && unreadHolds.get(binding);
  const comingOn = new Set<string>();
  for (const { wanted, accepted = [] } of awaitingHost.get(memberKey(agentId, groupProjectId))?.values() ?? []) {
    for (const tool of accepted) comingOn.add(tool);
    for (const tool of wanted) comingOn.delete(tool);
  }
  return (binding?.disabledTools ?? []).filter((tool) => !unread?.has(tool) && !comingOn.has(tool));
}

/** A change from another device that would turn a tool on and can't: refused before anything is touched. */
export class MemberEnableUnavailableError extends Error {}

/** What is off for a copy's member now: its connection, the host's record, and what waits or is kept off here. */
async function copyToolsOff(agentId: string, groupProjectId: string): Promise<{ off: string[]; keptOff: string[] }> {
  const keptOff = await memberToolsOffHere(groupProjectId, agentId);
  const recorded = await recordedMemberToolsOff(groupProjectId, agentId);
  const binding = memberBindingOf(agentId, groupProjectId);
  const unread = binding && unreadHolds.get(binding);
  const live = (binding?.disabledTools ?? []).filter((tool) => !unread?.has(tool));
  return { off: [...new Set([...live, ...recorded, ...keptOff])], keptOff };
}

/**
 * A list that leaves out a tool that is off may only do so for tools it names in
 * `turnOn`, and on a copy toward a host not known to be unable to take that.
 * Anything else, or state that can't be read, refuses the whole change.
 */
async function refuseUnappliedEnable(agentId: string, groupProjectId: string, disabledTools: string[], turnOn: readonly string[] = []): Promise<void> {
  try {
    const turnsOn = (await copyToolsOff(agentId, groupProjectId)).off.filter((tool) => !disabledTools.includes(tool));
    if (turnsOn.length === 0) return;
    if (turnsOn.every((tool) => turnOn.includes(tool)) && await copyHostTakesSwitches(groupProjectId) !== false) return;
  } catch (err) {
    // telemetry-exempt: logged; the change is refused and everything stays as it is
    appLog('core:mcp', 'warn', 'A group project copy’s tool switches can’t be read, so a change to them is refused', { meta: { agentId, groupProjectId, error: errorText(err) } });
  }
  throw new MemberEnableUnavailableError();
}

/** What is off for a copy's member, and whether its host has yet to confirm a change to it. */
export interface CopyMemberToolState { disabledTools: string[]; keptOff: string[]; waitingForHost?: true; unconfirmed?: true; operationId?: string }

/** For a member of a group project copy, what is off now; undefined for any other connection. */
export async function copyMemberToolState(agentId: string, targetId: string): Promise<CopyMemberToolState | undefined> {
  if (!memberBindingOf(agentId, targetId) || !await isGroupProjectCopy(targetId)) return undefined;
  const state = await copyToolsOff(agentId, targetId).catch((err: unknown) => {
    // telemetry-exempt: logged; the connection's own list is what is enforced
    appLog('core:mcp', 'warn', 'Could not read a member’s tool switches', { meta: { agentId, groupProjectId: targetId, error: errorText(err) } });
    return { off: liveMemberTools(agentId, targetId), keptOff: [] as string[] };
  });
  // From the saved queue, so a restart doesn't lose it. If that can't be read, nothing is known to be done.
  const open = await unconfirmedMemberSwitches(targetId, agentId).catch((err: unknown): undefined => {
    // telemetry-exempt: logged; answered as unconfirmed
    appLog('core:mcp', 'warn', 'Could not read a member’s waiting tool changes', { meta: { agentId, groupProjectId: targetId, error: errorText(err) } });
    return undefined;
  });
  return {
    disabledTools: state.off,
    keptOff: state.keptOff,
    ...((awaitingHost.has(memberKey(agentId, targetId)) || !!open?.waiting.length) && { waitingForHost: true as const }),
    ...((!open || open.unconfirmed.length > 0) && { unconfirmed: true as const }),
    // The unknown change if there is one, else the latest waiting one.
    ...(open && (open.unconfirmed.length > 0 || open.waiting.length > 0) && { operationId: [...open.waiting, ...open.unconfirmed].pop() }),
  };
}

/** One member's switch changes: the queue's tail, and the lists of the person's edits still to be saved. */
interface MemberToolChanges { tail: Promise<void>; waiting: Set<readonly string[]> }
const memberToolChanges = new Map<string, MemberToolChanges>();

/**
 * One member's switch changes run one at a time, so a slower earlier save can't
 * land after a later one (#5089). `edit`: a list whose turned-off tools apply at
 * once, before the queue, and stay off while an earlier change lands.
 */
function inMemberOrder<T>(agentId: string, groupProjectId: string, edit: readonly string[] | undefined, change: () => Promise<T>): Promise<T> {
  const key = memberKey(agentId, groupProjectId);
  const member = memberToolChanges.get(key) ?? { tail: Promise.resolve(), waiting: new Set<readonly string[]>() };
  memberToolChanges.set(key, member);
  const waiting = edit && [...edit];
  if (waiting) {
    member.waiting.add(waiting);
    turnOffMemberTools(agentId, groupProjectId, waiting);
  }
  const result = member.tail.then(async () => {
    try {
      return await change();
    } finally {
      if (waiting) member.waiting.delete(waiting);
      turnOffMemberTools(agentId, groupProjectId, [...member.waiting].flat());
    }
  });
  const tail = result.then(() => {}, () => {});
  member.tail = tail;
  void tail.then(() => { if (member.tail === tail) memberToolChanges.delete(key); });
  return result;
}

const liveMemberTools = (agentId: string, groupProjectId: string) => memberBindingOf(agentId, groupProjectId)?.disabledTools ?? [];

/**
 * Turn off on live bindings everything that is off for the member: by the
 * record, and on a copy by changes the record may not show yet. While a copy
 * can't read either, every tool is off; nothing else is turned on. Runs in the
 * member's order, so it can't undo a later change, and an earlier change still
 * being applied can't undo it.
 */
export function holdCopyMemberTools(groupProjectId?: string): void {
  for (const binding of bindingManager.getAllBindings()) {
    if (binding.targetKind !== 'group-project' || (groupProjectId && binding.targetId !== groupProjectId)) continue;
    const { agentId, targetId } = binding;
    void inMemberOrder(agentId, targetId, undefined, async () => {
      try {
        turnOffMemberTools(agentId, targetId, await recordedMemberToolsOff(targetId, agentId));
        turnOffMemberTools(agentId, targetId, await memberToolsOffHere(targetId, agentId));
        releaseUnreadHold(agentId, targetId);
      } catch (err) {
        // telemetry-exempt: logged there; the next sync or queued change reads again
        unreadableState(agentId, targetId, err);
      }
    }).catch((err: unknown) => {
      // telemetry-exempt: logged; the next sync or queued change tries again
      appLog('core:mcp', 'warn', 'Could not keep a member’s turned-off tools off', { meta: { agentId, groupProjectId: targetId, error: errorText(err) } });
    });
  }
}
setCopyToolsHold({ hold: holdCopyMemberTools, holdAll: holdAllMemberTools });

/**
 * A copy's switch changes its host hasn't been seen to answer (#5096): per
 * member, write id to the list it asked for and what it asked to turn on, oldest
 * first. Kept in memory only: after a restart a binding is made from the host's
 * record and the changes still waiting, so a turn-on the host accepts later takes
 * effect when the binding is next made or the member's switches are next changed.
 */
interface AwaitedChange {
  wanted: readonly string[];
  turnOn: readonly string[];
  /** Once applied: the turn-ons of the writes the host is known to have applied. */
  accepted?: readonly string[];
}
const awaitingHost = new Map<string, Map<string, AwaitedChange>>();
const hostWatches = new Map<string, () => void>();
const memberKey = (agentId: string, groupProjectId: string) => `${groupProjectId}\n${agentId}`;

/**
 * Turn on what the host has accepted. Only turn-ons: a tool comes back when a
 * write that asked for it was applied, the host's record here has it on, and no
 * later change turns it off. A refused change leaves the live binding as it is.
 */
async function followHostAnswers(agentId: string, groupProjectId: string): Promise<void> {
  const key = memberKey(agentId, groupProjectId);
  const writes = awaitingHost.get(key);
  if (!writes) return;
  for (const [operationId, { wanted }] of [...writes]) {
    if (!writes.has(operationId)) continue;
    const answer = await queuedMemberToolsAnswer(groupProjectId, agentId, operationId);
    if (answer.status === 'waiting') continue;
    if (answer.status === 'applied') {
      const ids = [...writes.keys()];
      const at = ids.indexOf(operationId);
      const later = [...writes.values()].slice(at + 1).flatMap((change) => change.wanted);
      // This answer also settles what the changes before it asked for.
      const asked = new Set([...writes.values()].slice(0, at + 1).flatMap((change) => change.turnOn));
      // What is still off here, including from before a restart.
      const queued = await memberToolsOffHere(groupProjectId, agentId);
      // Read with the live list, with nothing awaited between: an edit may have just turned a tool off.
      const held = new Set([...wanted, ...later, ...queued, ...[...(memberToolChanges.get(key)?.waiting ?? [])].flat()]);
      const live = liveMemberTools(agentId, groupProjectId);
      const next = live.filter((tool) => !asked.has(tool) || held.has(tool) || !answer.recorded || answer.recorded.includes(tool));
      if (next.length < live.length) bindingManager.setDisabledTools(agentId, groupProjectId, next);
      const mine = writes.get(operationId)!;
      const accepted = [...[...writes.values()].slice(0, at).flatMap((change) => change.accepted ?? []), ...(mine.accepted ?? mine.turnOn)];
      // The writes before it are overtaken.
      for (const id of ids.slice(0, at)) writes.delete(id);
      writes.set(operationId, { wanted, turnOn: [...asked], accepted });
      // The record here hasn't caught up with a turn-on: look again when it changes.
      if (next.some((tool) => asked.has(tool) && !held.has(tool))) continue;
    }
    writes.delete(operationId);
  }
  if (writes.size > 0) return;
  awaitingHost.delete(key);
  hostWatches.get(key)?.();
  hostWatches.delete(key);
}

function awaitHostAnswer(agentId: string, groupProjectId: string, operationId: string, change: AwaitedChange): void {
  const key = memberKey(agentId, groupProjectId);
  awaitingHost.set(key, (awaitingHost.get(key) ?? new Map<string, AwaitedChange>()).set(operationId, change));
  const look = (): void => {
    void inMemberOrder(agentId, groupProjectId, undefined, () => followHostAnswers(agentId, groupProjectId)).catch((err: unknown) => {
      // telemetry-exempt: logged; the tools stay off, and the next change here looks again
      appLog('core:mcp', 'warn', 'Could not read the host’s answer to a member’s tool switches', { meta: { agentId, groupProjectId, error: errorText(err) } });
    });
  };
  if (!hostWatches.has(key)) hostWatches.set(key, onQueuedWriteProgress(groupProjectId, look));
  // It may have been answered already.
  look();
}

/**
 * Bring the live binding in line with a change the record took, or that waits
 * for the host. `queued`: what must stay off besides it; undefined when that
 * can't be read, and then nothing is turned on.
 */
function applySavedMemberTools(agentId: string, groupProjectId: string, tools: string[], written: MemberToolsWrite | undefined, queued: readonly string[] | undefined): void {
  const key = memberKey(agentId, groupProjectId);
  if (written?.queuedOperationId) {
    turnOffMemberTools(agentId, groupProjectId, tools);
    awaitHostAnswer(agentId, groupProjectId, written.queuedOperationId, { wanted: [...tools], turnOn: written.turnsOn ?? [] });
    return;
  }
  if (!queued) return;
  const binding = memberBindingOf(agentId, groupProjectId);
  if (!binding) return;
  const unread = unreadHolds.get(binding);
  const turnsOn = written?.turnsOn;
  // A change that names what it turns on leaves the rest of what is off here off.
  const left = turnsOn ? (binding.disabledTools ?? []).filter((tool) => !turnsOn.includes(tool) && !unread?.has(tool)) : [];
  // Nothing was sent, so what an earlier change still waiting turns off stays off.
  const held = [...left, ...queued, ...(written?.unchanged ? [...(awaitingHost.get(key)?.values() ?? [])].flatMap((change) => change.wanted) : [])];
  unreadHolds.delete(binding);
  bindingManager.setDisabledTools(agentId, groupProjectId, held.length > 0 ? [...new Set([...tools, ...held])] : tools);
}

/**
 * A group project member's switches live in the membership record (#2084).
 * Turning a tool off applies to the live binding at once; turning one on waits
 * for the record to have it. So after a save that fails, or whose outcome on the
 * host is unknown, the live binding may be stricter than the record, never
 * looser (#5089). A remote change (`precondition`) touches neither until it is
 * saved (#4664). On a copy, a change queued for the host turns tools off at once
 * and on only once the host has accepted it (#5096). A stored canvas wire bound
 * again (`restore`) only fills a record that has none.
 */
async function applyMemberTools(
  agentId: string,
  groupProjectId: string,
  disabledTools: string[],
  options: { restore?: boolean; start?: boolean; precondition?: ConnectionCommitPrecondition; author?: WriteAuthor; turnOn?: string[]; refuseUnappliedEnable?: boolean; queuedAs?: (operationId: string) => void },
): Promise<string[]> {
  // Read before anything is awaited, so a binding made again can't stand in for this one.
  const connectionOff = connectionToolsOff(agentId, groupProjectId);
  const saved = options.restore ? await savedMemberDisabledTools(groupProjectId, agentId) : undefined;
  // A restored wire the record already covers asks for nothing: the record stands.
  const whole = options.refuseUnappliedEnable && !saved;
  if (whole) {
    if (options.precondition) { await options.precondition.prepare(); options.precondition.check(); }
    await refuseUnappliedEnable(agentId, groupProjectId, disabledTools, options.turnOn);
  }
  const tools = saved ?? disabledTools;
  const by = {
    ...(options.author && { author: options.author }), ...(options.restore && { fill: true }), ...(options.turnOn && { turnOn: options.turnOn }),
    ...(whole && { turnOn: options.turnOn ?? [], refuseRemoval: () => new MemberEnableUnavailableError() }),
    ...(connectionOff.length > 0 && { connectionOff }),
  };
  // A restored wire the record already covers sends nothing, and turns nothing on.
  let written: MemberToolsWrite | undefined = saved ? { unchanged: true, turnsOn: [] } : undefined;
  if (options.precondition) {
    // The record's own list goes off before anything else is read.
    if (saved) turnOffMemberTools(agentId, groupProjectId, saved);
    await options.precondition.prepare();
    options.precondition.check();
    let diskCommitted = false;
    if (!saved) {
      const wrapped: ConnectionCommitPrecondition = {
        ...options.precondition,
        atomicCommitted: (body: string) => {
          diskCommitted = true;
          options.precondition!.atomicCommitted?.(body);
        },
      };
      written = await recordMemberDisabledTools(groupProjectId, agentId, tools, { ...by, precondition: wrapped });
      if (written?.queuedOperationId) options.queuedAs?.(written.queuedOperationId);
      // Unmanaged group project (no disk write occurred): recheck after async lookup before updating live binding.
      if (!diskCommitted) options.precondition.check();
      turnOffMemberTools(agentId, groupProjectId, tools);
    }
    const queued = await stayingOff(agentId, groupProjectId, written?.turnsOn);
    // Nothing may be awaited between the last authority check and a change that turns tools on.
    if (!diskCommitted) options.precondition.check();
    applySavedMemberTools(agentId, groupProjectId, tools, written, queued);
    options.precondition.atomicCommitted?.('');
    return tools;
  }
  // A restored wire keeps its tools off even if the record can't take its list (#2070), or nothing else can be read.
  turnOffMemberTools(agentId, groupProjectId, tools);
  if (!saved) written = await recordMemberDisabledTools(groupProjectId, agentId, tools, ...(Object.keys(by).length > 0 ? [by] : []));
  if (written?.queuedOperationId) options.queuedAs?.(written.queuedOperationId);
  applySavedMemberTools(agentId, groupProjectId, tools, written, await stayingOff(agentId, groupProjectId, written?.turnsOn));
  return tools;
}

/**
 * Set one direction's disabled tools: the store for an agent-to-agent
 * direction (an edit from the canvas popover or the Connections card), the
 * binding alone for any other target. `restore`: a canvas wire bound again,
 * whose list only fills a store that has none. `start`: a wire the user just
 * drew, which starts with wake on too (the maintainer's default, 2026-11-09).
 * `author`: who a group project member's change is sent to its host as.
 * `turnOn`: the group project tools the caller asked to turn on.
 * `refuseUnappliedEnable`: on a group project copy, throw
 * MemberEnableUnavailableError instead of leaving a tool off without saying so.
 */
export async function applyConnectionTools(
  agentId: string,
  targetId: string,
  disabledTools: string[],
  // `queuedAs`: told the id of a group project copy's change that now waits for its host.
  options: { restore?: boolean; start?: boolean; precondition?: ConnectionCommitPrecondition; author?: WriteAuthor; turnOn?: string[]; refuseUnappliedEnable?: boolean; queuedAs?: (operationId: string) => void } = {},
): Promise<string[]> {
  const binding = bindingManager.getBindingsForAgent(agentId).find((b) => b.targetId === targetId);
  const targetKind = binding?.targetKind;
  if (targetKind === 'group-project') {
    // A remote change waits for its authorization, and a restored wire for the record, which wins over it.
    const edit = options.precondition || options.restore ? undefined : disabledTools;
    return inMemberOrder(agentId, targetId, edit, () => applyMemberTools(agentId, targetId, disabledTools, options));
  }
  if (targetKind && targetKind !== 'agent') {
    if (options.precondition) { await options.precondition.prepare(); options.precondition.check(); }
    // Only while it is still the kind of connection the change was for.
    if (boundKind(agentId, targetId) === targetKind) bindingManager.setDisabledTools(agentId, targetId, disabledTools);
    options.precondition?.atomicCommitted?.('');
    return disabledTools;
  }
  if (options.restore) {
    // A canvas wire bound again only fills a store that has nothing, live binding or not.
    const saved = deniedConnectionTools(connectionEnd(agentId), connectionEnd(targetId));
    if (saved) {
      if (options.precondition) { await options.precondition.prepare(); options.precondition.check(); }
      if (binding) setAgentBindingTools(agentId, targetId, saved);
      options.precondition?.atomicCommitted?.('');
      return saved;
    }
    if (!binding) return disabledTools; // kind unknown: nothing is written
    if (options.precondition) {
      const controller = federationDirection(connectionEnd(agentId), connectionEnd(targetId));
      if (controller) {
        await options.precondition.prepare();
        options.precondition.check();
        setAgentBindingTools(agentId, targetId, controller.disabledTools, []);
        options.precondition.atomicCommitted?.('');
        return disabledTools;
      }
      if (connectionFileIsNewer()) {
        await options.precondition.prepare();
        options.precondition.check();
        setAgentBindingTools(agentId, targetId, disabledTools);
        options.precondition.atomicCommitted?.('');
        return disabledTools;
      }
      await setConnectionTools(local(agentId), connectionEnd(targetId), disabledTools, undefined, options.precondition);
      setAgentBindingTools(agentId, targetId, disabledTools);
      recordConnectionChange({ fromAgentId: agentId, toAgentId: targetId, disabledTools, migrated: true });
      return disabledTools;
    }
    restoreTools(agentId, targetId, 'agent', disabledTools);
    return disabledTools;
  }
  // A group project member's switches are in its record, which an agent connection's save never reaches.
  if (!binding && await isGroupProject(targetId)) {
    throw new Error('This agent has no connection to the group project now, so its tool switches can’t be saved. Nothing was changed.');
  }
  // An edit (the canvas popover, the Connections card), or a sleeping agent's wire: the store, then the binding follows.
  const before = deniedConnectionTools(connectionEnd(agentId), connectionEnd(targetId));
  // A new wire turns wake on. A first edit on a direction with nothing saved keeps the wake its source started it with.
  const enabled = options.start
    ? [...NEW_CONNECTION_ENABLED_TOOLS]
    : before === undefined && !connectionEnd(targetId).machineId ? [...(liveAgentBinding(agentId, targetId)?.enabledTools ?? [])] : undefined;
  if (options.precondition) await setConnectionTools(local(agentId), connectionEnd(targetId), disabledTools, enabled, options.precondition);
  else await setConnectionTools(local(agentId), connectionEnd(targetId), disabledTools, enabled);
  // Recorded only when it changed something: the popover saving the same list again isn't a change.
  const same = before !== undefined && before.length === new Set(disabledTools).size && disabledTools.every((t) => before.includes(t));
  if (!same) recordConnectionChange({ fromAgentId: agentId, toAgentId: targetId, disabledTools });
  return disabledTools;
}

/**
 * Turn Wake it on or off for one direction between two agents on this
 * computer (#3215), the user's switch on the Connections card. The other
 * tools stay as they are; a direction with no entry yet starts from its live
 * binding's list.
 */
export async function setLocalWake(
  fromAgentId: string,
  toAgentId: string,
  on: boolean,
  precondition?: ConnectionCommitPrecondition,
): Promise<void> {
  const from = local(fromAgentId);
  const to = connectionEnd(toAgentId);
  if (to.machineId) throw new Error('That agent is on another computer.');
  const current = getConnectionDirection(from, to);
  const live = liveAgentBinding(fromAgentId, toAgentId);
  const disabledTools = (current?.disabledTools ?? live?.disabledTools ?? []).filter((t) => t !== WAKE_TOOL);
  const enabled = ((current ? current.enabledTools : live?.enabledTools) ?? []).filter((t) => t !== WAKE_TOOL);
  const nextEnabled = on ? [...enabled, WAKE_TOOL] : enabled;
  if (precondition) await setConnectionTools(from, to, disabledTools, nextEnabled, precondition);
  else await setConnectionTools(from, to, disabledTools, nextEnabled);
  recordConnectionChange({ fromAgentId, toAgentId, disabledTools: on ? disabledTools : [...disabledTools, WAKE_TOOL] });
}

/**
 * One direction's switches read back (#3215): its saved entry, else the live
 * binding's lists (its source's start, #3214).
 */
export function readLocalDirectionTools(fromAgentId: string, toAgentId: string): DirectionTools {
  const live = liveAgentBinding(fromAgentId, toAgentId);
  return localDirectionTools(getConnectionDirection(local(fromAgentId), local(toAgentId)), live?.disabledTools ?? [], live?.enabledTools ?? []);
}

/**
 * A link the Dispatcher made is gone (#3215), so the tools it set on that
 * direction aren't its any more. Nothing binds the pair: they go, so a wire
 * the user draws later starts like any new one. Another source still binds it
 * (a canvas wire, a helper link): the direction goes back to a new
 * connection's defaults, clear and compact off and wake on (2026-11-09), the
 * user's from now on. Tools the user set are left alone.
 */
export async function forgetDispatcherDirection(fromAgentId: string, toAgentId: string): Promise<void> {
  const entry = getConnectionDirection(local(fromAgentId), local(toAgentId));
  if (entry?.setBy !== 'dispatcher' || entry.link || entry.cardLink) return;
  if (!bindingManager.getBindingsForAgent(fromAgentId).some((b) => b.targetId === toAgentId)) {
    await removeConnectionDirection(local(fromAgentId), local(toAgentId));
    return;
  }
  // setConnectionTools is the user's write: the Dispatcher's mark goes.
  await setConnectionTools(local(fromAgentId), local(toAgentId), [...NEW_CONNECTION_SWITCHES.disabledTools], [...NEW_CONNECTION_SWITCHES.enabledTools]);
}

/**
 * The done marker of the one-time pass below, in connection-grants.json. Named
 * for the maintainer's defaults (2026-11-09), so a build that ran an earlier
 * draft of this pass runs it again: it only fills directions with nothing saved.
 */
export const AUTOMATIC_CONNECTION_DEFAULTS_MIGRATION = 'connection-defaults-3214-2026-11-09';

let automaticDeferralLogged = false;

/**
 * Once, after a rebuild, the maintainer's defaults (2026-11-09) for
 * connections made before them, only where nothing is saved:
 * - Each direction a source Clubhouse connects with (helper and Dispatcher
 *   links, an orchestrator's connections; `sourceIds`) lists gets the
 *   starting lists that source gave at its last collect, whichever source
 *   bound the pair (a canvas wire with no list included). One that starts
 *   with every connection tool on gets no entry: its binding says so.
 * - A wire the user drew (`drawnSourceIds`, the canvas) with no list of its
 *   own, that none of those lists, starts like a new connection: clear and
 *   compact off, wake on.
 * Every saved direction is left exactly as it is, including the old
 * new-connection defaults with wake off (#3333).
 * Waits while a source can't be read, or the file is a newer build's. Until
 * this has run, a new connection's lists are live only; from then on they're
 * kept (restoreTools).
 */
export async function migrateAutomaticConnectionTools(sourceIds: readonly string[], drawnSourceIds: readonly string[] = []): Promise<'done' | 'already' | 'deferred'> {
  if (connectionMigrationDone(AUTOMATIC_CONNECTION_DEFAULTS_MIGRATION)) return 'already';
  if (connectionFileIsNewer()) return 'deferred';
  const { failed } = await collectSourcesByPair();
  if (failed.length > 0) {
    if (!automaticDeferralLogged) {
      automaticDeferralLogged = true;
      appLog('core:mcp', 'info', 'Connection defaults for helper and Dispatcher links wait: a connection source could not be read', { meta: { failed } });
    }
    return 'deferred';
  }
  const now = new Date().toISOString();
  const directions: ConnectionDirection[] = [];
  const seen = new Set<string>();
  const fill = (agentId: string, targetId: string, disabledTools: readonly string[], enabledTools: readonly string[]) => {
    const key = directionKey(local(agentId), local(targetId));
    if (seen.has(key)) return;
    seen.add(key);
    if (disabledTools.length === 0 || connectionEnd(targetId).machineId || isBindingRemovedByUser(agentId, targetId)) return;
    if (getConnectionDirection(local(agentId), local(targetId))) return;
    directions.push({
      from: local(agentId), to: local(targetId), disabledTools: [...disabledTools], ...(enabledTools.length > 0 && { enabledTools: [...enabledTools] }), updatedAt: now,
    });
  };
  for (const id of sourceIds) {
    for (const t of listStartingTools(id)) fill(t.agentId, t.targetId, t.disabledTools, t.enabledTools);
  }
  for (const id of drawnSourceIds) {
    for (const p of listPairsWithoutTools(id)) fill(p.agentId, p.targetId, NEW_CONNECTION_SWITCHES.disabledTools, NEW_CONNECTION_SWITCHES.enabledTools);
  }
  const written = await runConnectionMigration(
    AUTOMATIC_CONNECTION_DEFAULTS_MIGRATION,
    directions,
  );
  if (written === null) return 'already';
  appLog('core:mcp', 'info', 'Connections made before the 2026-11-09 defaults now keep the tools they start with', {
    meta: { directions: written.length, pairs: written.map((d) => `${d.from.agentId}>${d.to.agentId}`) },
  });
  return 'done';
}

/** The user's links: one binding per direction with a link. */
const userConnectionSource: PersistedBindingSource = {
  id: USER_CONNECTION_SOURCE_ID,
  prune: true,
  async collect() {
    const linked = allLinked();
    if (linked.length === 0) return [];
    const names = await agentNames();
    // Only between agents that still exist: a deleted agent's link isn't bound again.
    return linked.filter((d) => names.has(d.from.agentId) && names.has(d.to.agentId)).map((d): PersistedBinding => ({
      agentId: d.from.agentId,
      targetId: d.to.agentId,
      targetKind: 'agent',
      label: names.get(d.to.agentId) ?? d.to.agentId,
      ...(names.get(d.from.agentId) && { agentName: names.get(d.from.agentId) }),
      ...(names.get(d.to.agentId) && { targetName: names.get(d.to.agentId) }),
      ...(d.disabledTools.length > 0 && { disabledTools: d.disabledTools }),
    }));
  },
};

/**
 * The user's links from an agent here to one on another machine (#3064). The
 * target's name is the one its machine gave; the binding's id is its address.
 */
function networkConnectionSource(id: string, agentSource: boolean): PersistedBindingSource {
  return {
    id,
    prune: true,
    async collect() {
    // A direction made under a pairing that has since ended is kept, but no wire is made from it.
    const linked = listAllConnectionDirections((d) => !d.from.machineId && connectionDirectionActive(d)
      && (agentSource ? !!activeAgentLinks(d).length : !!d.to.machineId && !!d.link));
    if (linked.length === 0) return [];
    const names = await agentNames();
    for (const d of linked) for (const end of [d.from, d.to]) {
      if (!end.machineId && mcpCallerKind(end.agentId) === 'quick' && agentRegistry.get(end.agentId)) {
        activeQuickEndpoints.add(end.agentId);
        names.set(end.agentId, end.agentId);
      }
    }
    return linked.filter((d) => names.has(d.from.agentId) && (!!d.to.machineId || names.has(d.to.agentId))).map((d): PersistedBinding => {
      const targetId = bindingTargetOf(d.to);
      const targetName = d.to.machineId ? remoteAgentName(targetId) ?? d.to.agentId : names.get(d.to.agentId) ?? d.to.agentId;
      return {
        agentId: d.from.agentId,
        targetId,
        targetKind: 'agent',
        label: targetName,
        targetName,
        ...(names.get(d.from.agentId) && { agentName: names.get(d.from.agentId) }),
        ...(d.disabledTools.length > 0 && { disabledTools: d.disabledTools }),
      };
    });
    },
  };
}

/**
 * Connect an agent here with an agent on another machine (#3064): the user's
 * link from here to there, and with `twoWay` the one back, saved together.
 * Saved switches stay; only absent directions start like a new connection.
 * The other machine gets both when it's next connected.
 */
export async function connectAcrossMachines(agentId: string, address: string, options: { twoWay?: boolean; name?: string } = {}): Promise<void> {
  const other = connectionEnd(address);
  if (!other.machineId) throw new Error('That agent is on this computer.');
  if (!isNetworkComputer(other.machineId)) throw new Error('Agents connect only with computers in this Annex Network.');
  if (options.name) await rememberRemoteAgentName(bindingTargetOf(other), options.name);
  await linkConnectionDirections([
    { from: local(agentId), to: other },
    ...(options.twoWay ? [{ from: other, to: local(agentId) }] : []),
  ]);
  await clearUserRemovedAgentNetworkSources(local(agentId), other);
  if (options.twoWay) await clearUserRemovedAgentNetworkSources(other, local(agentId));
  clearSourceRemovedByUser(NETWORK_AGENT_CONNECTION_SOURCE_ID, agentId, bindingTargetOf(other));
  if (options.twoWay) clearSourceRemovedByUser(NETWORK_AGENT_CONNECTION_SOURCE_ID, bindingTargetOf(other), agentId);
  await rebuildPersistedBindings();
}

/**
 * Set the tools turned off on one direction between an agent here and one on
 * another machine (#3064): `outgoing` from here to there, else from there to
 * here. The other machine gets the change when connected.
 */
export async function setToolsAcrossMachines(
  agentId: string,
  address: string,
  outgoing: boolean,
  disabledTools: string[],
  precondition?: ConnectionCommitPrecondition,
): Promise<void> {
  const other = connectionEnd(address);
  if (!other.machineId) throw new Error('That agent is on this computer.');
  const [from, to] = outgoing ? [local(agentId), other] : [other, local(agentId)];
  const direction = getConnectionDirection(from, to);
  if (!direction?.link && !direction?.cardLink && !activeAgentLinks(direction).length) throw new Error('Those agents are not connected that way.');
  if (precondition) await setConnectionTools(from, to, disabledTools, undefined, precondition);
  else await setConnectionTools(from, to, disabledTools);
}

/** Remove only one source across both directions of a network connection. */
export async function removeSourceAcrossMachines(
  agentId: string,
  address: string,
  kind: 'user_link' | 'card_link' | 'tool_link',
  precondition?: ConnectionCommitPrecondition,
): Promise<void> {
  const other = connectionEnd(address);
  if (!other.machineId) throw new Error('That agent is on this computer.');
  const changed: Array<readonly [AgentAddress, AgentAddress]> = [];
  let wroteAny = false;
  try {
    for (const [from, to] of [[local(agentId), other], [other, local(agentId)]] as const) {
      const direction = getConnectionDirection(from, to);
      if ((kind === 'user_link' && direction?.link) || (kind === 'card_link' && direction?.cardLink) || (kind === 'tool_link' && activeAgentLinks(direction).length)) changed.push([from, to]);
      if (kind === 'user_link' && direction?.link) {
        if (precondition) await setConnectionLink(from, to, false, [], precondition);
        else await setConnectionLink(from, to, false);
        wroteAny = true;
      }
      if (kind === 'card_link' && direction?.cardLink) {
        if (precondition) await removeCardDirection(from, to, precondition);
        else await removeCardDirection(from, to);
        wroteAny = true;
      }
      if (kind === 'tool_link' && activeAgentLinks(direction).length) {
        if (precondition) await removeAgentNetworkSources(from, to, { precondition });
        else await removeAgentNetworkSources(from, to);
        wroteAny = true;
        markSourceRemovedByUser(NETWORK_AGENT_CONNECTION_SOURCE_ID, bindingTargetOf(from), bindingTargetOf(to));
      }
    }
  } catch (err) {
    if (wroteAny) await rebuildPersistedBindings();
    throw err;
  }
  await rebuildPersistedBindings();
  const { bySource, failed } = await collectSourcesByPair();
  if (failed.length) return;
  for (const [from, to] of changed) {
    const direction = getConnectionDirection(from, to);
    const fromId = bindingTargetOf(from);
    const toId = bindingTargetOf(to);
    if (direction?.link || direction?.cardLink || activeAgentLinks(direction).length || [...bySource.values()].some((pairs) => pairs.has(persistedPairKey(fromId, toId)))) continue;
    if (precondition) await markNetworkDirectionRemovedByUser(from, to, precondition);
    else await markNetworkDirectionRemovedByUser(from, to);
    markBindingRemovedByUser(fromId, toId);
  }
}

/** Every direction with the user's link, on this machine. */
function allLinked(): ConnectionDirection[] {
  return listLinkedDirections().filter((d) => !d.from.machineId && !d.to.machineId);
}

async function agentNames(): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const dispatcher = await import('./dispatcher/dispatcher-service');
  const state = dispatcher.getDispatcherState();
  const chat = dispatcher.getDispatcherChatConfig();
  if (state.config) names.set(state.config.id, state.config.name);
  if (chat) names.set(chat.id, chat.name);
  const projects = await Promise.resolve().then(() => projectStore.peekProjects()).catch((): Array<{ path: string }> => []);
  for (const p of projects) {
    const agents = await Promise.resolve().then(() => agentConfig.peekDurableConfigs(p.path)).catch((): ReadonlyArray<{ id: string; name: string; disposedAt?: string }> => []);
    for (const a of agents) if (!(a as { disposedAt?: string }).disposedAt) names.set(a.id, a.name);
  }
  return names;
}

/**
 * Make a one-way connection two-way (#2972): the user's own link for the
 * other direction, retaining its saved switches when it has any.
 */
export async function makeTwoWay(
  fromAgentId: string,
  toAgentId: string,
  precondition?: ConnectionCommitPrecondition,
): Promise<void> {
  let removedDuringSave = false;
  const unwatchRemoval = onBindingRemovedByUser((agentId, targetId) => {
    if (agentId === fromAgentId && targetId === toAgentId) removedDuringSave = true;
  });
  try {
    if (precondition) await linkConnectionDirections([{ from: local(fromAgentId), to: local(toAgentId) }], precondition);
    else await linkConnectionDirections([{ from: local(fromAgentId), to: local(toAgentId) }]);
    if (removedDuringSave) throw new Error('Connection permissions were saved, but a newer removal canceled this connection. The removal remains in effect.');
    clearBindingRemovedByUser(fromAgentId, toAgentId);
  } finally {
    unwatchRemoval();
  }
  recordConnectionChange({ fromAgentId, toAgentId, disabledTools: getConnectionDirection(local(fromAgentId), local(toAgentId))?.disabledTools ?? [], link: true });
  await rebuildPersistedBindings();
}

/** Remove the user's own link for one direction. */
export async function removeUserLink(fromAgentId: string, toAgentId: string, precondition?: ConnectionCommitPrecondition): Promise<void> {
  const hadLink = !!getConnectionDirection(connectionEnd(fromAgentId), connectionEnd(toAgentId))?.link;
  if (precondition) await setConnectionLink(connectionEnd(fromAgentId), connectionEnd(toAgentId), false, [], precondition);
  else await setConnectionLink(connectionEnd(fromAgentId), connectionEnd(toAgentId), false);
  if (hadLink) recordConnectionChange({ fromAgentId, toAgentId, disabledTools: getConnectionDirection(connectionEnd(fromAgentId), connectionEnd(toAgentId))?.disabledTools ?? [], link: false });
  await rebuildPersistedBindings();
}

/** Wire the store into the live bindings. Returns the undo, for tests. */
/** Listeners in the renderer: a canvas updates its own copy of a wire's list (older builds read it). */
let notifyRenderer: ((from: string, to: string, disabledTools: string[]) => void) | null = null;

/** An agent was deleted: its directions go, and nothing binds them again. */
export const forgetConnectionAgent = (agentId: string): Promise<void> => forgetConnectionAgents([agentId]);

/** The same for many, whose directions between agents here all go in one write. */
export async function forgetConnectionAgents(agentIds: readonly string[]): Promise<void> {
  const gone = new Set(agentIds);
  // A link with an agent on another machine is turned off, not dropped, so that machine hears of it (#3064).
  for (const d of listAllConnectionDirections()) {
    const agentId = [d.from, d.to].find((end) => !end.machineId && gone.has(end.agentId))?.agentId;
    if (agentId === undefined) continue;
    if (d.cardLink && (d.from.machineId || d.to.machineId)) await removeCardDirection(d.from, d.to);
    if (activeAgentLinks(d).length) await removeAgentNetworkSources(d.from, d.to, { byUser: false });
    if ((d.from.machineId || d.to.machineId) && d.link) {
      await setConnectionLink(d.from, d.to, false).catch((err) => {
        // telemetry-exempt: logged; the entry goes below either way
        appLog('core:mcp', 'warn', 'Could not turn off a deleted agent\u2019s link with another machine', { meta: { agentId, error: errorText(err) } });
      });
    }
  }
  await removeConnectionDirections(agentIds, { keepOtherMachines: true }).catch((err) => {
    appLog('core:mcp', 'warn', 'Could not drop a deleted agent\u2019s connection permissions', { meta: { agentId: agentIds[0], agents: agentIds.length, error: errorText(err) } });
  });
}

export function startConnectionGrants(options: { notify?: (from: string, to: string, disabledTools: string[]) => void } = {}): () => void {
  notifyRenderer = options.notify ?? null;
  bindingManager.setConnectionToolsSource(
    (agentId, targetId, targetKind) => (targetKind === 'agent' ? deniedConnectionTools(connectionEnd(agentId), connectionEnd(targetId)) : undefined),
    restoreTools,
  );
  const unregister = registerPersistedBindingSource(userConnectionSource);
  // The user removed a pair, whatever held it (#3215): what the Dispatcher set on it goes once nothing binds it.
  const unwatchRemovals = onBindingRemovedByUser((agentId, targetId) => {
    void forgetDispatcherDirection(agentId, targetId).catch((err) => {
      // telemetry-exempt: logged; the pair is removed either way, and its entry holds only what the Dispatcher set
      appLog('core:mcp', 'warn', 'Could not drop the tools the Dispatcher set on a removed connection', { meta: { agentId, targetId, error: errorText(err) } });
    });
  });
  const unregisterNetwork = registerPersistedBindingSource(networkConnectionSource(NETWORK_CONNECTION_SOURCE_ID, false));
  const unregisterNetworkAgent = registerPersistedBindingSource(networkConnectionSource(NETWORK_AGENT_CONNECTION_SOURCE_ID, true));
  const unwatchQuick = agentRegistry.onAuthChange((id) => {
    if (!agentRegistry.get(id) && activeQuickEndpoints.delete(id)) void forgetConnectionAgent(id).catch((error) => {
      appLog('core:mcp', 'warn', 'Could not remove a finished quick agent from network connections', { meta: { agentId: id, error: errorText(error) } });
    });
  });
  const unsubscribe = onConnectionGrantsChanged((from, to) => {
    // A direction from another machine has no binding here: that machine's agent holds it (#3064).
    if (from.machineId) {
      notifyRenderer?.(bindingTargetOf(from), to.agentId, getConnectionDirection(from, to)?.disabledTools ?? []);
      return;
    }
    const entry = getConnectionDirection(from, to);
    const targetId = bindingTargetOf(to);
    // These are agent switches: another kind of connection under this id isn't theirs.
    if ((boundKind(from.agentId, targetId) ?? 'agent') === 'agent') {
      setAgentBindingTools(from.agentId, targetId, entry?.disabledTools ?? []);
      notifyRenderer?.(from.agentId, targetId, entry?.disabledTools ?? []);
    }
    // A link to or from another machine comes and goes with the store, which another machine may write.
    if (to.machineId) void rebuildPersistedBindings().catch(() => {});
  });
  // An ended pairing switches its directions off: drop the wires made from them (the directions stay saved).
  const unwatchRetired = onPairingRetired(() => { void rebuildPersistedBindings().catch(() => {}); });
  // Names and deletions: the user's links follow agents and projects, as the other sources do.
  let pending: ReturnType<typeof setTimeout> | null = null;
  const changed = () => {
    if (listAllConnectionDirections((d) => !!d.link || !!d.cardLink || !!activeAgentLinks(d).length).length === 0) return;
    if (pending) clearTimeout(pending);
    pending = setTimeout(() => { pending = null; void rebuildPersistedBindings().catch(() => {}); }, 100);
  };
  const unwatch = [agentConfig.onAgentConfigChanged(changed), projectStore.onProjectsChanged(changed)];
  return () => {
    bindingManager.setConnectionToolsSource(null, null);
    unregister();
    unregisterNetwork();
    unregisterNetworkAgent();
    unwatchQuick();
    unwatchRetired();
    activeQuickEndpoints.clear();
    unwatchRemovals();
    unsubscribe();
    for (const u of unwatch) u();
    if (pending) clearTimeout(pending);
    notifyRenderer = null;
  };
}
