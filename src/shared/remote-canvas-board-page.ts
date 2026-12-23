/** One selected, membership-bound saved board, redacted to layout and labels. Never navigation, hydration or a write. */
import { REMOTE_CANVAS_MEMBERSHIP_SOURCE } from './remote-canvas-membership-page';
import { isPageReason, isPositive } from './remote-page';
import { isRevision } from './remote-host-operation';
import { allDifferent, closedRecord, isBoolean, line, listOf, oneOf, oneOfText, whole, type Checked } from './shapes';

export const REMOTE_CANVAS_BOARD_SOURCE = 'selected-canvas-board' as const;
export const REMOTE_CANVAS_BOARD_MAX_VIEWS = 500;
export const REMOTE_CANVAS_BOARD_VIEW_TYPES = ['agent', 'anchor', 'plugin', 'sticky-note', 'zone'] as const;
/** Names one row of a current membership page by its opaque key and that page's selection. No raw ids: membership paging keys (offset) are refused. */
export const isRemoteCanvasBoardQuery = closedRecord({ card: oneOf('canvases'), source: oneOf(REMOTE_CANVAS_BOARD_SOURCE), member: isRevision, selection: isRevision });
export type RemoteCanvasBoardQuery = Checked<typeof isRemoteCanvasBoardQuery>;

const isFiniteNumber = (value: unknown): value is number => Number.isFinite(value);
const isSize = (value: unknown): value is number => isFiniteNumber(value) && value >= 0;
const isView = closedRecord({
  /** The member view's key is the membership row key; other keys are opaque and never derived by clients. */
  key: isRevision, type: oneOfText(...REMOTE_CANVAS_BOARD_VIEW_TYPES), label: line(240), member: isBoolean,
  x: isFiniteNumber, y: isFiniteNumber, w: isSize, h: isSize, z: isFiniteNumber,
});
export type RemoteCanvasBoardView = Checked<typeof isView>;
const page = {
  version: oneOf(1), source: oneOf(REMOTE_CANVAS_BOARD_SOURCE), agentId: line(240), projectId: line(240), member: isRevision, selection: isRevision,
  observedAt: isPositive, notes: listOf(line(2048), 10),
};
const isRecorded = closedRecord({
  ...page, state: oneOf('recorded'), scope: oneOfText('app', 'project'), canvasId: line(200), viewId: line(200), name: line(240),
  views: listOf(isView, REMOTE_CANVAS_BOARD_MAX_VIEWS), total: whole(0),
});
const isUnavailable = closedRecord({ ...page, state: oneOf('unavailable'), reason: isPageReason });
export type RemoteCanvasBoardPage = Checked<typeof isRecorded> | Checked<typeof isUnavailable>;
/** What the requester already holds from the membership page row it asked about. */
export interface RemoteCanvasBoardContext { agentId: string; projectId: string; member: string; selection: string; scope?: 'app' | 'project'; canvasId?: string; viewId?: string }

/** Shape, bounds and, when given, the requester's ownership context (agent, project, row, selection and board). */
export function isRemoteCanvasBoardPage(value: unknown, context?: RemoteCanvasBoardContext): value is RemoteCanvasBoardPage {
  if (!isUnavailable(value) && !isRecorded(value)) return false;
  if (context && (['agentId', 'projectId', 'member', 'selection'] as const).some((key) => value[key] !== context[key])) return false;
  if (value.state === 'unavailable') return true;
  if (context && (['scope', 'canvasId', 'viewId'] as const).some((key) => context[key] !== undefined && value[key] !== context[key])) return false;
  const members = value.views.filter((v) => v.member);
  return value.views.length === value.total && allDifferent(value.views, (v) => v.key)
    && members.length === 1 && members[0].key === value.member && members[0].type === 'agent';
}

/** The board source is never advertised; it rides on the advertised membership source (mixed-version safety). */
export const boardSourceAdmitted = (inventorySources: readonly string[] | undefined) => !!inventorySources?.includes(REMOTE_CANVAS_MEMBERSHIP_SOURCE);
