import { useEffect, useMemo, useState } from 'react';
import type { GroupProjectRosterMember, GroupProjectRosterView } from '../../../shared/group-project-roster';
import { namesGroup } from '../../../shared/group-change-events';
import { readThen } from '../../hooks/useRead';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useGroupProjectStore } from '../../stores/groupProjectStore';

/** How often an open panel asks again when nothing tells it of changes: main's freshness window, so most asks are answered from its cache. */
export const ROSTER_REREAD_MS = 15_000;
/** A roster older than this is shown as possibly out of date, whatever its source said when it was read. */
export const ROSTER_AGED_MS = 3 * ROSTER_REREAD_MS;

/** A copy of a group project hosted on another computer, by the store. */
export function useIsCopy(groupProjectId: string): { copy: boolean; hostName: string } {
  const copy = useGroupProjectStore((s) => s.projects.find((p) => p.id === groupProjectId)?.network?.role === 'replica');
  const hostName = useGroupProjectStore((s) => s.projects.find((p) => p.id === groupProjectId)?.hostName) ?? 'the computer that holds it';
  return { copy, hostName };
}

/** `followed`: its connected host says when it changes (#5470), so what was fetched stands however long ago that was. */
type AvailableRoster = Extract<GroupProjectRosterView, { status: 'available' }> & { followed?: boolean };

/** Whether a fetched roster is older than the renderer will vouch for. A host's own roster never ages, nor one it is following. */
export function rosterAged(roster: AvailableRoster, now = Date.now()): boolean {
  if (roster.source === 'host' || roster.followed) return false;
  const age = now - Date.parse(roster.fetchedAt);
  return !(age >= 0 && age < ROSTER_AGED_MS);
}

/**
 * The host's roster of a group project (#3548), read again when `reload`
 * changes (a membership change), when the copy catches up, and when its host
 * comes or goes. Null until the first read, and when a read fails: callers
 * then claim nothing beyond the list they already have.
 *
 * It reads again when told the roster changed (#5470): by this computer for its
 * own group projects, and by a connected host that agreed to change events for a
 * copy. Otherwise it asks on a timer: an older or absent host, or an answer that
 * failed or is already stale.
 */
export function useGroupRoster(groupProjectId: string, reload: unknown): GroupProjectRosterView | null {
  const [roster, setRoster] = useState<GroupProjectRosterView | null>(null);
  const seq = useGroupProjectStore((s) => s.projects.find((p) => p.id === groupProjectId)?.seq);
  const state = useGroupProjectStore((s) => s.projects.find((p) => p.id === groupProjectId)?.network?.state);
  const host = useGroupProjectStore((s) => s.projects.find((p) => p.id === groupProjectId)?.host?.machine?.toLowerCase());
  const hostTells = useAnnexClientStore((s) => !!host
    && s.satellites.some((sat) => sat.id.toLowerCase() === host && sat.state === 'connected' && sat.groupChangeEvents === true));
  const [tick, setTick] = useState(0);
  const onChange = window.clubhouse.groupProject?.onRosterChanged;
  const told = !!onChange && roster?.status === 'available'
    && (roster.source === 'host' || (hostTells && !roster.stale));
  useEffect(() => onChange?.((ids) => { if (namesGroup(ids, groupProjectId)) setTick((n) => n + 1); }), [onChange, groupProjectId]);
  useEffect(() => {
    if (told) return undefined;
    const onVisibilityChange = () => { if (!document.hidden) setTick((n) => n + 1); };
    const timer = setInterval(() => { if (!document.hidden) setTick((n) => n + 1); }, ROSTER_REREAD_MS);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', onVisibilityChange); };
  }, [told]);

  useEffect(() => { setRoster(null); }, [groupProjectId]);
  useEffect(() => readThen(
    () => window.clubhouse.groupProject.getRoster(groupProjectId),
    (result) => {
      const next = result ?? null;
      setRoster((prev) => (prev === next || (prev !== null && next !== null && JSON.stringify(prev) === JSON.stringify(next)) ? prev : next));
    },
    // With no roster the section shows only what it already knows, labelled as such.
    () => setRoster(null),
  ), [groupProjectId, reload, seq, state, hostTells, tick]);
  return useMemo(() => (told && roster?.status === 'available' && roster.source !== 'host' ? { ...roster, followed: true } : roster), [told, roster]);
}

/** Whether the roster is a copy's (fetched from another host, or unavailable from it). False when this computer hosts the group or nothing is known yet. */
export function isCopyRoster(roster: GroupProjectRosterView | null): boolean {
  return !!roster && (roster.status === 'unavailable' || roster.source !== 'host');
}

export const time = (iso: string) => {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? 'an unknown time' : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
};

/** Why a copy shows only its own members, in a person's words. */
export function rosterUnavailableText(roster: Extract<GroupProjectRosterView, { status: 'unavailable' }>): string {
  const host = roster.hostName;
  switch (roster.reason) {
    case 'unsupported': return `${host} needs a Clubhouse update to show members on every computer.`;
    case 'offline': return `${host} is offline and hasn't sent its member list here yet.`;
    case 'host_removed': return `${host} left your network.`;
    case 'not_found': return `${host} didn't share this group project's members.`;
    case 'busy': return `${host} is busy. Try again in a minute.`;
    case 'not_network': return 'This group project isn\'t shared over the network.';
    default: return `Couldn't get the member list from ${host}.`;
  }
}

/** What a roster can't vouch for: one sentence each, empty when it is complete. */
export function rosterGaps(roster: AvailableRoster, now = Date.now()): string[] {
  const gaps: string[] = [];
  if (!roster.stale && rosterAged(roster, now)) gaps.push(`As of ${time(roster.fetchedAt)}. ${roster.hostName} hasn't confirmed it since, so this may be out of date.`);
  const host = roster.source === 'host' ? 'this computer' : roster.hostName;
  if (roster.stale === 'offline') gaps.push(`Saved ${time(roster.fetchedAt)}. ${roster.hostName} is offline, so this may be out of date.`);
  else if (roster.stale === 'changed') gaps.push(`Saved ${time(roster.fetchedAt)}. The group project changed since.`);
  else if (roster.stale === 'failed') gaps.push(`Saved ${time(roster.fetchedAt)}. ${roster.hostName} couldn't be asked again just now.`);
  if (roster.hostInventory === 'partial') gaps.push(`Some projects on ${host} couldn't be read.`);
  for (const copy of roster.copies) {
    if (copy.state === 'offline') gaps.push(`${copy.label} was offline when last checked.`);
    else if (copy.state === 'truncated') gaps.push(`${copy.label} sent a shortened agent list.`);
    else if (copy.state === 'unknown') gaps.push(`${copy.label} couldn't be checked.`);
  }
  if (roster.copiesCut) gaps.push('More linked computers than can be listed.');
  if (roster.truncated) gaps.push(`Showing the first ${roster.members.length} members.`);
  return gaps;
}

const PROVENANCE: Readonly<Record<GroupProjectRosterMember['provenance'], string>> = {
  auto: 'joined by being in scope',
  explicit: 'added',
  linked: 'joined from a linked project',
};

/** A roster member's second line: computer, kind, how it joined, project. */
export function rosterMemberDetail(member: GroupProjectRosterMember): string {
  const kind = member.kind === 'helper' ? 'Helper' : member.kind === 'quick' ? 'Quick agent, this run only' : 'Agent';
  return [
    member.machineLabel, kind, PROVENANCE[member.provenance], member.projectLabel,
    member.inventory === 'unknown' ? 'not seen in its computer\'s inventory just now' : undefined,
  ].filter(Boolean).join(', ');
}

/** Complete, and not too old to vouch for now. */
export function rosterVouched(roster: AvailableRoster, now = Date.now()): boolean {
  return roster.complete && !rosterAged(roster, now);
}
