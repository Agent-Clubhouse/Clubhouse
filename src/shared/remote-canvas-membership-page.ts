import { isPageOffset, isPageReason, isPageTotal, isPositive, pageFits, pageOf, pageQuery, REMOTE_PAGE_MAX_ITEMS, REMOTE_PAGE_SIZE } from './remote-page';
import { isRevision } from './remote-host-operation';
import { allDifferent, closedRecord, line, listOf, oneOf, oneOfText, type Checked } from './shapes';
/** Selected saved membership metadata only; never a board-content/navigation grant. */
export const REMOTE_CANVAS_MEMBERSHIP_SOURCE = 'selected-canvas-memberships' as const;
export const REMOTE_CANVAS_MEMBERSHIP_PAGE_SIZE = REMOTE_PAGE_SIZE;
export const REMOTE_CANVAS_MEMBERSHIP_MAX_ITEMS = REMOTE_PAGE_MAX_ITEMS;
export const isRemoteCanvasMembershipQuery = pageQuery('canvases', REMOTE_CANVAS_MEMBERSHIP_SOURCE);
export type RemoteCanvasMembershipQuery = Checked<typeof isRemoteCanvasMembershipQuery>;

const isRow = closedRecord({ key: isRevision, name: line(240), scope: oneOfText('app', 'project'), canvasId: line(200), viewId: line(200) });
export type RemoteCanvasMembershipRow = Checked<typeof isRow>;
const page = { version: oneOf(1), source: oneOf(REMOTE_CANVAS_MEMBERSHIP_SOURCE), agentId: line(240), projectId: line(240), offset: isPageOffset, observedAt: isPositive, notes: listOf(line(240), 10) };
const isRecorded = closedRecord({ ...page, ...pageOf(isRow), total: isPageTotal });
const isUnavailable = closedRecord({ ...page, state: oneOf('unavailable'), reason: isPageReason });
export type RemoteCanvasMembershipPage = Checked<typeof isRecorded> | Checked<typeof isUnavailable>;
export function isRemoteCanvasMembershipPage(value: unknown): value is RemoteCanvasMembershipPage {
  return isUnavailable(value) || isRecorded(value) && pageFits(value, value.total) && allDifferent(value.rows, (row) => row.key)
    && allDifferent(value.rows, ({ scope, canvasId, viewId }) => JSON.stringify([scope, canvasId, viewId]));
}
