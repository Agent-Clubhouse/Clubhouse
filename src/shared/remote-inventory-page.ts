import { isRemoteCanvasMembershipPage, isRemoteCanvasMembershipQuery, REMOTE_CANVAS_MEMBERSHIP_SOURCE, type RemoteCanvasMembershipPage } from './remote-canvas-membership-page';
/** Metadata pages only. New sources require their own safe producer and validator. */
import { isRemoteActionRelationshipPage, REMOTE_ACTION_PAGE_SOURCE, type RemoteActionRelationshipPage } from './remote-action-page';
import { isRemoteCanvasBoardPage, REMOTE_CANVAS_BOARD_SOURCE, type RemoteCanvasBoardPage } from './remote-canvas-board-page';
import { isRecord } from './records';
import { isPageOffset, isPageReason, isPageTotal, isPositive, pageFits, pageOf, pageQuery, REMOTE_PAGE_MAX_ITEMS, REMOTE_PAGE_SIZE, type RemotePageQuery } from './remote-page';
import { isRevision } from './remote-host-operation';
import { allDifferent, closedRecord, either, isBoolean, line, listOf, oneOf, whole, type Checked } from './shapes';
export const REMOTE_INVENTORY_PAGE_SIZE = REMOTE_PAGE_SIZE;
export const REMOTE_INVENTORY_MAX_ITEMS = REMOTE_PAGE_MAX_ITEMS;
export const REMOTE_MANAGED_INVENTORY_SOURCES = ['selected-managed-blocks', 'selected-managed-skills', 'selected-managed-mcps'] as const;
export type RemoteManagedInventorySource = typeof REMOTE_MANAGED_INVENTORY_SOURCES[number];
/** The advertisable, offset/rows-paged sources. The selected board is not one of them and is never advertised. */
export const REMOTE_INVENTORY_SOURCES = [...REMOTE_MANAGED_INVENTORY_SOURCES, REMOTE_ACTION_PAGE_SOURCE, REMOTE_CANVAS_MEMBERSHIP_SOURCE] as const;
export type RemoteInventorySource = typeof REMOTE_INVENTORY_SOURCES[number];
export type RemoteManagedInventoryQuery = RemotePageQuery<'skills-mcp', RemoteManagedInventorySource>;
export const isRemoteInventoryQuery = either(isRemoteCanvasMembershipQuery, either(pageQuery('skills-mcp', ...REMOTE_MANAGED_INVENTORY_SOURCES), pageQuery('actions', REMOTE_ACTION_PAGE_SOURCE)));
export type RemoteInventoryQuery = Checked<typeof isRemoteInventoryQuery>;

const isNull = (value: unknown): value is null => value === null;
const part = { key: isRevision, kind: oneOf('block', 'skill', 'mcp') };
const isPart = either(closedRecord({ ...part, state: oneOf('missing'), name: isNull }),
  closedRecord({ ...part, state: oneOf('recorded'), name: line(240), revision: whole(1), builtin: isBoolean }));
export type RemoteManagedPartRecord = Checked<typeof isPart>;
const page = { version: oneOf(1), source: oneOf(...REMOTE_MANAGED_INVENTORY_SOURCES), offset: isPageOffset, observedAt: isPositive, notes: listOf(line(240), 10) };
const isRecorded = closedRecord({ ...page, ...pageOf(isPart), total: isPageTotal });
const isUnavailable = closedRecord({ ...page, state: oneOf('unavailable'), reason: isPageReason });
export type RemoteManagedInventoryPage = Checked<typeof isRecorded> | Checked<typeof isUnavailable>;
export type RemoteRowPagedInventoryPage = RemoteManagedInventoryPage | RemoteActionRelationshipPage | RemoteCanvasMembershipPage;
export type RemoteInventoryPage = RemoteRowPagedInventoryPage | RemoteCanvasBoardPage;
const KIND_OF = { 'selected-managed-blocks': 'block', 'selected-managed-skills': 'skill', 'selected-managed-mcps': 'mcp' } as const;
export function isRemoteManagedInventoryPage(value: unknown): value is RemoteManagedInventoryPage {
  return isUnavailable(value) || isRecorded(value) && pageFits(value, value.total) && allDifferent(value.rows, (row) => row.key)
    && value.rows.every((row) => row.kind === KIND_OF[value.source]);
}
/** Row pagers (offset, rows) accept only these; a board page is never one. */
export function isRemoteRowPagedInventoryPage(value: unknown): value is RemoteRowPagedInventoryPage {
  return !(isRecord(value) && value.source === REMOTE_CANVAS_BOARD_SOURCE) && isRemoteInventoryPage(value);
}
export function isRemoteInventoryPage(value: unknown): value is RemoteInventoryPage {
  // Before the managed fallback: a board page is judged only by its own validator.
  if (isRecord(value) && value.source === REMOTE_CANVAS_BOARD_SOURCE) return isRemoteCanvasBoardPage(value);
  if (isRecord(value) && value.source === REMOTE_CANVAS_MEMBERSHIP_SOURCE) return isRemoteCanvasMembershipPage(value);
  return isRecord(value) && value.source === REMOTE_ACTION_PAGE_SOURCE ? isRemoteActionRelationshipPage(value) : isRemoteManagedInventoryPage(value);
}
