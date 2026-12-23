import { ACTION_OUTCOMES, ACTION_RELATIONSHIPS, isActionRunTime } from './agent-action-groups';
import { isPageOffset, isPageTotal, isPositive, pageFits, pageOf, REMOTE_PAGE_MAX_ITEMS, REMOTE_PAGE_SIZE } from './remote-page';
import { isRevision } from './remote-host-operation';
import { allDifferent, closedRecord, isBoolean, listOf, oneOf, optional, text, type Checked } from './shapes';
export const REMOTE_ACTION_PAGE_SIZE = REMOTE_PAGE_SIZE;
export const REMOTE_ACTION_RELATIONSHIP_LIMIT = REMOTE_PAGE_MAX_ITEMS;
export const REMOTE_ACTION_PAGE_SOURCE = 'selected-action-relationships' as const;
const isRow = closedRecord({
  key: isRevision, name: text(240, 1), group: oneOf(...ACTION_RELATIONSHIPS), enabled: isBoolean, description: text(2048, 1),
  lastRun: optional(closedRecord({ outcome: oneOf(...ACTION_OUTCOMES), startedAt: optional(isActionRunTime) })),
});
export type RemoteActionRelationshipRow = Checked<typeof isRow>;
const page = { version: oneOf(1), source: oneOf(REMOTE_ACTION_PAGE_SOURCE), offset: isPageOffset, observedAt: isPositive, notes: listOf(text(2048, 1), 10) };
const isRecorded = closedRecord({ ...page, ...pageOf(isRow), totalRelationships: isPageTotal, uniqueActions: isPageTotal });
const isUnavailable = closedRecord({ ...page, state: oneOf('unavailable'), reason: oneOf('invalid', 'unreadable', 'limit', 'changed', 'unsupported') });
export type RemoteActionRelationshipPage = Checked<typeof isRecorded> | Checked<typeof isUnavailable>;
export function isRemoteActionRelationshipPage(value: unknown): value is RemoteActionRelationshipPage {
  return isUnavailable(value) || isRecorded(value) && value.uniqueActions <= value.totalRelationships && (value.uniqueActions > 0 || value.totalRelationships === 0)
    && pageFits(value, value.totalRelationships) && allDifferent(value.rows, (row) => row.key);
}
