/**
 * Change events for group project boards and rosters (#5470), so an open view
 * reads again when something changed instead of on a timer.
 *
 * On `/ws` they go only to a desktop whose live control connection agreed to
 * `GROUP_CHANGE_EVENTS_FEATURE`. A phone never opens that connection and an older
 * desktop never agrees, so neither is ever sent one, and both keep polling. They
 * carry ids only: what changed is read through the usual authorized routes.
 */
export const GROUP_CHANGE_EVENTS_FEATURE = 'group-change-events-v1';

/** A board's messages, topics or protection changed: a post, delete, clear, trim or a copy catching up. */
export const BULLETIN_CHANGED_EVENT = 'bulletin:changed';
/** What a group project's roster shows changed on its host. */
export const ROSTER_CHANGED_EVENT = 'group-project:roster-changed';

/** The group projects that changed. Null: any may have, so read again whatever is open. */
export type ChangedGroupIds = string[] | null;

const IDS_MAX = 500;
const ID_LENGTH_MAX = 256;

/** The ids in an event off the wire, or undefined when it isn't one. More than a frame should name reads as null. */
export function readChangedGroupIds(payload: unknown): ChangedGroupIds | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const ids = (payload as { projectIds?: unknown }).projectIds;
  if (ids === null) return null;
  if (!Array.isArray(ids)) return undefined;
  if (ids.length > IDS_MAX) return null;
  return ids.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= ID_LENGTH_MAX);
}

export function namesGroup(ids: ChangedGroupIds, groupProjectId: string): boolean {
  return ids === null || ids.includes(groupProjectId);
}
