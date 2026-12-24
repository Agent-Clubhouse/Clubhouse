/**
 * One connection direction as another computer sees it: what this one sends
 * about it, and what a row from the other one changes here.
 *
 * A row is taken only when it joins an agent here with one on the computer that
 * sent it. An agent there can add its own source, but can't change a person's
 * source or the switches a person set.
 */
import { formatAgentAddress } from '../../shared/agent-address';
import { activeAgentLinks, type AgentAddress as ConnectionEnd, type ConnectionDirection } from '../../shared/connection-grants';
import { CLOCK_SKEW_MS, isNetworkComputer } from './annex-agent-call-peers';
import { remoteAgentName } from './annex-agent-names';
import { isTimestamp, isWireDirection, type WireDirection } from './connection-directions-network';

type AgentLinks = NonNullable<ConnectionDirection['agentLinks']>;
type DescribeAgent = (agentId: string) => Promise<{ name: string } | undefined>;

/** The two computers a row is between, and when it arrived. */
export interface RowOrigin { self: string; machine: string; now: number }
/** One end is here, the other on the computer the row came from. */
export interface DirectionPair { from: ConnectionEnd; to: ConnectionEnd }

/** Whether anything still holds the direction: the user, a card or an agent. */
export function isLinked(direction: ConnectionDirection | undefined): boolean {
  return !!direction?.link || !!direction?.cardLink || activeAgentLinks(direction).length > 0;
}

/** The other computer of a direction. Only it receives the direction; sources are never relayed. */
export function peersFor(direction: DirectionPair, self: string): string[] {
  return [...new Set([direction.from.machineId, direction.to.machineId]
    .filter((machine): machine is string => !!machine && machine.toLowerCase() !== self).map(machine => machine.toLowerCase()))];
}

const addressOf = (end: ConnectionEnd): string => formatAgentAddress({ agentId: end.agentId, machine: end.machineId });

/** Whether something besides saved agent connections also joins the pair, or can't be read. Then its switches are not an agent's to set. */
async function hasOtherSource(from: ConnectionEnd, to: ConnectionEnd): Promise<boolean> {
  const { collectSourcesByPair, persistedPairKey } = await import('./persisted-bindings');
  const { bySource, failed } = await collectSourcesByPair();
  const key = persistedPairKey(from.agentId, addressOf(to));
  return failed.length > 0 || [...bySource].some(([id, keys]) => id !== 'network-agent-connections' && keys.has(key));
}

// ── Sending ─────────────────────────────────────────────────────────────────

export async function toWire(direction: ConnectionDirection, self: string, describe: DescribeAgent): Promise<WireDirection> {
  const endOf = async (end: ConnectionEnd) => {
    const name = end.machineId ? remoteAgentName(addressOf(end)) : (await describe(end.agentId))?.name;
    return { agentId: end.agentId, machine: (end.machineId ?? self).toLowerCase(), ...(name && { name }) };
  };
  const from = await endOf(direction.from), to = await endOf(direction.to);
  const { link, cardLink, agentLinks = [], setByAgent } = direction;
  return {
    from, to, disabledTools: direction.disabledTools,
    link: isLinked(direction), userLink: !!link, cardLink: !!cardLink, agentLinks, removedByUser: !!direction.removedByUser,
    ...(setByAgent && { setByAgent }),
    ...(!direction.from.machineId && agentLinks.length && { toolsProtected: !!link || !!cardLink || !setByAgent || await hasOtherSource(direction.from, direction.to) }),
    updatedAt: direction.updatedAt,
  };
}

// ── Receiving ───────────────────────────────────────────────────────────────

/** The pair a row is about. Undefined for a row that can't be read, or that isn't between the two computers. */
export function pairOf(row: unknown, { self, machine }: RowOrigin): DirectionPair | undefined {
  if (!isWireDirection(row)) return undefined;
  const machines = [row.from.machine.toLowerCase(), row.to.machine.toLowerCase()];
  if (!machines.includes(self) || !machines.includes(machine)) return undefined;
  const [from, to] = [row.from, row.to].map(({ agentId }, i): ConnectionEnd => (machines[i] === self ? { agentId } : { agentId, machineId: machines[i] }));
  return { from, to };
}

/** What holds the direction, as the row says it. */
export interface RowSources { userLink: boolean; cardLink: boolean; agentLinks: AgentLinks; active: boolean }

/** A clock that runs ahead doesn't win over later edits here. */
const notAhead = (time: string, now: number): string => (Date.parse(time) > now + CLOCK_SKEW_MS ? new Date(now).toISOString() : time);

function agentLinksOf(row: WireDirection, current: ConnectionDirection | undefined, { self, machine, now }: RowOrigin): AgentLinks {
  if (!Array.isArray(row.agentLinks)) return [];
  return row.agentLinks.filter(link => {
    if (!link || typeof link.agentId !== 'string' || !link.agentId || link.agentId.length > 200 || typeof link.machineId !== 'string' || !isTimestamp(link.createdAt)) return false;
    const maker = link.machineId.toLowerCase();
    if (maker !== self && !isNetworkComputer(maker)) return false;
    if (maker === machine) return true;
    if (!isTimestamp(link.removedAt)) return false;
    // A non-creator can remove a source as the user, or clear an existing
    // user-removal tombstone when this endpoint explicitly reconnects.
    return link.removedByUser === true || !!current?.agentLinks?.some(saved => saved.agentId === link.agentId && saved.machineId === maker && saved.removedByUser);
  }).slice(0, 50).map(({ agentId, machineId, createdAt, name, removedAt, removedByUser }) => ({
    agentId, machineId: machineId.toLowerCase(), createdAt: notAhead(createdAt, now),
    ...(typeof name === 'string' && name.length <= 200 && { name }),
    ...(isTimestamp(removedAt) && { removedAt: notAhead(removedAt, now) }),
    ...(removedByUser === true && { removedByUser }),
  }));
}

/** Undefined when the row's own flags disagree: its `link` and its sources must both say it's on. */
export function sourcesOf(row: WireDirection, current: ConnectionDirection | undefined, origin: RowOrigin): RowSources | undefined {
  // An older computer sends only `link`, also for a direction the card made.
  const legacyCard = typeof row.userLink !== 'boolean' && row.link && !!current?.cardLink;
  const userLink = typeof row.userLink === 'boolean' ? row.userLink : legacyCard ? !!current?.link : row.link;
  const cardLink = row.cardLink === true || legacyCard;
  const agentLinks = agentLinksOf(row, current, origin);
  const active = userLink || cardLink || agentLinks.some(link => !link.removedAt);
  return active && !row.link ? undefined : { userLink, cardLink, agentLinks, active };
}

/** The direction to save for a row, or undefined to leave this one's alone. */
export async function mergeRow(row: WireDirection, { from, to }: DirectionPair, current: ConnectionDirection | undefined, sources: RowSources, { machine, now }: RowOrigin): Promise<ConnectionDirection | undefined> {
  const { userLink, cardLink, agentLinks } = sources;
  const agentClaim = typeof row.setByAgent === 'string';
  const agentAuthored = agentClaim && agentLinks.some(link => link.agentId === row.setByAgent && link.machineId === machine && !link.removedAt);
  const reconnects = row.removedByUser === false && !row.setByAgent && (userLink || cardLink);
  if (current?.removedByUser && !reconnects && agentAuthored) return undefined;
  // An agent named without a source of its own changes nothing but the sources.
  if (agentClaim && !agentAuthored && !current) return undefined;

  let keepOurs = agentClaim && !agentAuthored || agentAuthored && !!current && (current.setByAgent !== row.setByAgent || !!current.link || !!current.cardLink);
  let disabledTools = [...new Set(row.disabledTools.filter((tool): tool is string => typeof tool === 'string' && tool.length > 0 && tool.length <= 100))].slice(0, 50);
  if (agentAuthored && !keepOurs && !from.machineId && await hasOtherSource(from, to)) {
    keepOurs = true;
    if (!current) {
      const { bindingManager } = await import('./clubhouse-mcp/binding-manager');
      const live = bindingManager.getBindingsForAgent(from.agentId).find(binding => binding.targetId === addressOf(to));
      if (!live) return undefined; // An unreadable source must not have its switches guessed.
      disabledTools = live.disabledTools ?? [];
    }
  }
  if (keepOurs && current) disabledTools = current.disabledTools;

  const updatedAt = notAhead(row.updatedAt, now);
  const setByAgent = keepOurs ? current?.setByAgent : agentAuthored ? row.setByAgent : undefined;
  return {
    from, to, disabledTools,
    ...((keepOurs ? current?.link : userLink) && { link: { createdAt: current?.link?.createdAt ?? updatedAt } }),
    ...((keepOurs ? current?.cardLink : cardLink) && { cardLink: { createdAt: current?.cardLink?.createdAt ?? updatedAt } }),
    ...((row.removedByUser === true && !row.setByAgent || current?.removedByUser && !reconnects) && { removedByUser: true }),
    ...(agentLinks.length && { agentLinks }),
    ...(from.machineId && typeof row.toolsProtected === 'boolean' && { agentToolsProtected: row.toolsProtected }),
    ...(setByAgent && { setByAgent }),
    updatedAt: keepOurs && current ? current.updatedAt : updatedAt,
  };
}

/** What the row calls the agent on the other computer. */
export function nameIn(row: WireDirection, { from }: DirectionPair): Record<string, string> {
  const { agentId, machine, name } = from.machineId ? row.from : row.to;
  return typeof name === 'string' && name.length > 0 && name.length <= 200 ? { [formatAgentAddress({ agentId, machine })]: name } : {};
}
