/**
 * The largest terminal size a remote computer is asked to use (#4409), shared by the
 * desktop that sends the request and the computer that checks it. Whole cells only;
 * the other computer may refuse sizes beyond these.
 */
export const REMOTE_PTY_MAX_COLS = 1000;
export const REMOTE_PTY_MAX_ROWS = 500;
/** Columns times rows. */
export const REMOTE_PTY_MAX_CELLS = 250_000;

export interface PtySizeLimit {
  cols: number;
  rows: number;
  cells: number;
}

export const REMOTE_PTY_MAX_SIZE: Readonly<PtySizeLimit> = Object.freeze({
  cols: REMOTE_PTY_MAX_COLS,
  rows: REMOTE_PTY_MAX_ROWS,
  cells: REMOTE_PTY_MAX_CELLS,
});

export interface PtyGeometry {
  cols: number;
  rows: number;
}

const wholeCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

/** Whether a remote computer takes this size: whole columns and rows, each within its limit and together within the cell limit. */
export function isSupportedRemotePtySize(size: unknown, max: Readonly<PtySizeLimit> = REMOTE_PTY_MAX_SIZE): boolean {
  if (!size || typeof size !== 'object') return false;
  const { cols, rows } = size as Partial<PtyGeometry>;
  return wholeCount(cols) && wholeCount(rows) && cols <= max.cols && rows <= max.rows && cols * rows <= max.cells;
}

/**
 * The size to request from a remote computer for a terminal that fits `size`: columns
 * up to the column limit, then rows up to the row limit and as many as the cell limit
 * leaves. Null for a size that isn't a whole, positive, finite pair; the caller then
 * requests nothing.
 */
export function capRemotePtySize(size: PtyGeometry, max: Readonly<PtySizeLimit> = REMOTE_PTY_MAX_SIZE): PtyGeometry | null {
  if (!wholeCount(size.cols) || !wholeCount(size.rows)) return null;
  const cols = Math.min(size.cols, max.cols, max.cells);
  const rows = Math.max(1, Math.min(size.rows, max.rows, Math.floor(max.cells / cols)));
  return { cols, rows };
}
