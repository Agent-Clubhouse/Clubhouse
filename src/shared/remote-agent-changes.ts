import { closedRecord, isBoolean, isString, listOf, matching, nullable, oneOf, openRecord, optional, text, whole, type Check, type Checked } from './shapes';

export const REMOTE_CHANGES_MAX_BYTES = 256 * 1024;
export const REMOTE_CHANGES_PAGE_SIZE = 50;
const isFileKey: Check<string> = (value): value is string => /^[a-f0-9]{64}$/.test(value as string);
const isScope = oneOf('branch', 'session', 'turn');
export type RemoteChangesScope = Checked<typeof isScope>;
const display = text(2048);
const count = whole(0);
const isTime: Check<number> = (value): value is number => Number.isFinite(value) && (value as number) > 0;
const EVIDENCE = ['text', 'binary', 'unsafe', 'too-large', 'unreadable', 'directory', 'submodule', 'budget', 'filtered'] as const;

export const isRemoteChangesQuery = closedRecord({ scope: isScope, offset: optional(whole(0, 10_000)), fileKey: optional(matching(/^[a-f0-9]{64}$/)) });
export type RemoteChangesQuery = Checked<typeof isRemoteChangesQuery>;

const isFile = openRecord({
  path: text(2048, 1), oldPath: optional(display), status: oneOf('added', 'modified', 'deleted', 'renamed', 'unknown'),
  additions: count, deletions: count, binary: isBoolean, fileKey: isFileKey, countsKnown: isBoolean, evidence: oneOf(...EVIDENCE),
});
export type RemoteChangedFile = Checked<typeof isFile>;
const isDiffstat = openRecord({ additions: count, deletions: count, knownFiles: count });
export type RemoteChangesDiffstat = Checked<typeof isDiffstat>;
/** Sum only approved known counts; never turn missing counts or overflow into zero. */
export function remoteChangesDiffstat(files: readonly RemoteChangedFile[]): RemoteChangesDiffstat | undefined {
  const total = { additions: 0, deletions: 0, knownFiles: 0 };
  for (const file of files) {
    if (!file.countsKnown) continue;
    if (![file.additions, file.deletions].every((n) => Number.isSafeInteger(n) && n >= 0)) return undefined;
    total.additions += file.additions; total.deletions += file.deletions; total.knownFiles++;
    if (!Number.isSafeInteger(total.additions) || !Number.isSafeInteger(total.deletions)) return undefined;
  }
  return total;
}

const isChanges = openRecord({
  version: oneOf(1), readOnly: oneOf(true), agentId: isString, observedAt: isTime, scope: isScope,
  state: oneOf('ok', 'not-git', 'no-base', 'no-checkpoint', 'unsupported'),
  branch: nullable(display), base: nullable(display), sessionId: nullable(display), turnId: nullable(display),
  live: isBoolean, shared: isBoolean,
  files: listOf(isFile, REMOTE_CHANGES_PAGE_SIZE), totalFiles: count,
  /** Whole bounded comparison, before paging. Unknown/uncompared paths are excluded.
   * Absent on older hosts and file-patch responses; absence is not a zero total. */
  diffstat: optional(isDiffstat),
  offset: count, nextOffset: nullable(count),
  /** Comparison bounds are not zero changes. */
  uncompared: count, skippedLarge: listOf(display, 50), skippedRepos: listOf(display, 50), skippedOmitted: count,
  patch: optional(openRecord({ fileKey: isFileKey, state: oneOf(...EVIDENCE, 'unchanged', 'stale'), text: optional(text(128 * 1024)), redacted: optional(isBoolean) })),
});
export type RemoteAgentChanges = Checked<typeof isChanges>;

function diffstatFits({ diffstat, files, state, totalFiles }: RemoteAgentChanges, query: RemoteChangesQuery): boolean {
  if (diffstat === undefined) return true;
  if (query.fileKey || state !== 'ok') return false;
  const page = remoteChangesDiffstat(files);
  const unknown = files.filter((f) => !f.countsKnown).length;
  if (!page || diffstat.knownFiles < page.knownFiles || diffstat.knownFiles > totalFiles - unknown || diffstat.additions < page.additions || diffstat.deletions < page.deletions) return false;
  // If the page contains every known count, no unseen line totals can be invented.
  return diffstat.knownFiles !== page.knownFiles || diffstat.additions === page.additions && diffstat.deletions === page.deletions;
}
export function isRemoteAgentChanges(value: unknown, agentId: string, query: RemoteChangesQuery): value is RemoteAgentChanges {
  return isChanges(value) && value.agentId === agentId && value.scope === query.scope && value.offset === (query.offset ?? 0)
    && (value.nextOffset === null || value.nextOffset > value.offset && value.nextOffset < value.totalFiles)
    && value.files.length <= value.totalFiles && diffstatFits(value, query)
    && (value.patch === undefined || !!query.fileKey && value.patch.fileKey === query.fileKey && (value.patch.text === undefined || value.patch.state === 'text'));
}
