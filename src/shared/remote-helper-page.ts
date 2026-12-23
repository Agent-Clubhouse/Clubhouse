/** Safe selected-parent helper display, independent of runtime/grant authority. */
import { pageFits } from './remote-page';
import { allDifferent, closedRecord, either, line, listOf, nullable, oneOf, optional, text, whole, type Check, type Checked } from './shapes';
export const REMOTE_HELPER_PAGE_SIZE = 8;
export const REMOTE_HELPER_STATUSES = ['disposed', 'handed-off', 'creating', 'failed', 'running', 'needs-you', 'waking', 'not-running', 'unknown'] as const;
const key = text(64, 1), name = text(240, 1);
const count = nullable(whole(0, 4096));
const id: Check<string> = (value): value is string => line(200)(value) && !value.includes('@') && !value.includes('||');
const isTime: Check<string> = (value): value is string => key(value) && Number.isFinite(Date.parse(value));
const isRow = closedRecord({
  key, name, projectName: nullable(name), status: oneOf(...REMOTE_HELPER_STATUSES), statusSource: oneOf('saved', 'current-run', 'unknown'),
  branch: nullable(name), failure: nullable(oneOf('creation', 'runtime', 'unknown')), disposedAt: nullable(isTime),
  work: either(closedRecord({ state: oneOf('recorded'), text: name }),
    closedRecord({ state: oneOf('unavailable'), reason: oneOf('identity', 'read-failed', 'admission-limit', 'not-applicable') })),
  /** Only a strictly bound live helper/project; never a path or lookup reference. */
  target: optional(closedRecord({ agentId: id, projectId: id })),
});
export type RemoteHelperRow = Checked<typeof isRow>;
const isPage = closedRecord({
  version: oneOf(1), source: oneOf('selected-direct-helpers'), state: oneOf('ok', 'unavailable'),
  offset: whole(0, 4096), next: nullable(whole(0)), total: count, liveCount: count, disposedCount: count, pendingCount: count,
  rows: listOf(isRow, REMOTE_HELPER_PAGE_SIZE),
  pending: listOf(closedRecord({ key, name, task: text(2048, 1), warning: nullable(text(1024, 1)), createdAt: isTime, expiresAt: isTime }), 3),
  notes: listOf(text(2048, 1), 10),
});
export type RemoteHelperPage = Checked<typeof isPage>;
export function isRemoteHelperPage(value: unknown): value is RemoteHelperPage {
  if (!isPage(value)) return false;
  const { state, offset, next, total, liveCount, disposedCount, rows, pending } = value;
  if (offset % REMOTE_HELPER_PAGE_SIZE !== 0 || !allDifferent(rows, (row) => row.key) || rows.some((row) => row.target && row.status === 'disposed')
    || pending.length !== (value.pendingCount ?? 0) || !allDifferent(pending, (row) => row.key)
    || !pending.every((row) => Date.parse(row.expiresAt) > Date.parse(row.createdAt))) return false;
  if (total === null) return state === 'unavailable' && liveCount === null && disposedCount === null && next === null && rows.length === 0;
  return state === 'ok' && liveCount !== null && disposedCount !== null && total === liveCount + disposedCount && pageFits(value, total, REMOTE_HELPER_PAGE_SIZE);
}
