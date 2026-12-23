/** Selected Connections and helper pages over the existing paired-desktop Details GET. */
import { isRemoteInventoryQuery } from './remote-inventory-page';
import { isRemoteCanvasBoardQuery } from './remote-canvas-board-page';
import { closedRecord, either, isBoolean, nullable, oneOf, optional, whole, type Checked } from './shapes';
export const REMOTE_CONNECTION_PAGE_SOURCES = ['outgoing', 'incoming', 'directions', 'sources', 'manual-dispatcher', 'helpers', 'dispatcher-auto', 'tool-records', 'canvas-records', 'zone-records', 'helper-parent', 'group-records'] as const;
export type RemoteConnectionPageSource = typeof REMOTE_CONNECTION_PAGE_SOURCES[number];
/** The sources that page through projects as well as rows. */
const PROJECT_PAGED: readonly RemoteConnectionPageSource[] = ['helpers', 'dispatcher-auto', 'tool-records', 'canvas-records', 'zone-records'];
const isSource = oneOf(...REMOTE_CONNECTION_PAGE_SOURCES);
const isOffset = whole(0, 4096);
const isConnectionQuery = closedRecord({ card: oneOf('connections', 'orchestrate'), source: isSource, offset: optional(isOffset), projectOffset: optional(isOffset) });
export type RemoteConnectionDetailsQuery = Checked<typeof isConnectionQuery>;
function isRemoteConnectionDetailsQuery(value: unknown): value is RemoteConnectionDetailsQuery {
  if (!isConnectionQuery(value)) return false;
  if (value.card === 'orchestrate') return value.source === 'helpers' && !value.projectOffset && (value.offset ?? 0) % 8 === 0;
  return !value.projectOffset || PROJECT_PAGED.includes(value.source);
}
/** Transport union only. Row pagers take RemoteInventoryQuery, which never includes the board. */
export const isRemoteDetailsQuery = either(isRemoteConnectionDetailsQuery, either(isRemoteInventoryQuery, isRemoteCanvasBoardQuery));
export type RemoteDetailsQuery = Checked<typeof isRemoteDetailsQuery>;

const isPage = closedRecord({
  source: isSource, offset: isOffset, projectOffset: isOffset, next: nullable(closedRecord({ offset: isOffset, projectOffset: isOffset })),
  /** Number of known matching records in THIS root page, not a global total. */
  known: whole(0),
  complete: isBoolean,
});
export type RemoteConnectionPage = Checked<typeof isPage>;
export function isRemoteConnectionPage(value: unknown): value is RemoteConnectionPage {
  if (!isPage(value)) return false;
  const { source, offset, projectOffset, next } = value;
  return (!projectOffset && !next?.projectOffset || PROJECT_PAGED.includes(source))
    && (next === null || next.projectOffset > projectOffset || next.projectOffset === projectOffset && next.offset > offset);
}
