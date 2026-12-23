/** What the pages of one selected agent's Details share: rows by offset, bound to the selection the first page came from. */
import { isRecord, onlyKeys } from './records';
import { isRevision } from './remote-host-operation';
import { listOf, nullable, oneOf, optional, whole, type Check } from './shapes';

export const REMOTE_PAGE_SIZE = 25;
export const REMOTE_PAGE_MAX_ITEMS = 4096;

/** A choice as its text. A list of just that text also passes, as it always has. */
export const oneOfText = <T extends string>(...choices: T[]): Check<T> =>
  (value: unknown): value is T => oneOf(...choices)(String(value));

export const isPageOffset: Check<number> = (value): value is number => whole(0, REMOTE_PAGE_MAX_ITEMS - 1)(value) && value % REMOTE_PAGE_SIZE === 0;
export const isPositive: Check<number> = (value): value is number => Number.isFinite(value) && (value as number) > 0;
export const isPageReason = oneOfText('invalid', 'unreadable', 'limit', 'changed', 'unsupported');

/** What a page of recorded rows has beside the fields every page has. */
export const pageOf = <Row>(isRow: Check<Row>) => ({ state: oneOf('recorded'), selection: isRevision, rows: listOf(isRow, REMOTE_PAGE_SIZE), next: nullable(isPageOffset) });
export const isPageTotal = whole(0, REMOTE_PAGE_MAX_ITEMS);

/** Whether the rows are all those from `offset` on that a page holds, and `next` is where the following page starts. */
export function pageFits({ offset, rows, next }: { offset: number; rows: readonly unknown[]; next: number | null }, total: number, size = REMOTE_PAGE_SIZE): boolean {
  return (offset === 0 || offset < total) && rows.length === Math.min(size, total - offset)
    && next === (offset + rows.length < total ? offset + size : null);
}
export const allDifferent = <Row>(rows: readonly Row[], by: (row: Row) => string): boolean => new Set(rows.map(by)).size === rows.length;

export interface RemotePageQuery<Card extends string, Source extends string> { card: Card; source: Source; offset?: number; selection?: string }
/** A later page is asked for with the selection the first one gave. */
export const pageQuery = <Card extends string, Source extends string>(card: Card, ...sources: Source[]) =>
  (value: unknown): value is RemotePageQuery<Card, Source> => isRecord(value) && onlyKeys(value, ['card', 'source', 'offset', 'selection'])
    && value.card === card && oneOf(...sources)(value.source)
    && optional(isPageOffset)(value.offset) && optional(isRevision)(value.selection) && (!value.offset || value.selection !== undefined);
