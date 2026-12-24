import { isHostOperationAdmission, isHostOperationReceipt, isRevision, type HostOperationAdmission, type HostOperationReceipt } from './remote-host-operation';
import { allDifferent, closedRecord, either, line, listOf, matching, oneOf, optional, whole, type Checked } from './shapes';

/**
 * A person on a paired computer trims a group project's board to new retention limits, or clears
 * it, on the computer that holds it (#3999). The host previews exactly what would go; one human
 * submit applies that preview at most once; a lost reply is recovered by GET only.
 */
export const GROUP_BOARD_ERROR_PREFIX = 'group_board';
/** Same limits the local Save accepts, with an upper bound so a preview stays bounded. */
/** `previewBytes` keeps a whole admission (preview plus its ids) under `responseBytes`. */
export const GROUP_BOARD_LIMITS = { bodyBytes: 4096, responseBytes: 64 * 1024, maxLimit: 1_000_000, previewTopics: 256, previewBytes: 60 * 1024 } as const;

const count = whole(0);
const limit = whole(1, GROUP_BOARD_LIMITS.maxLimit);
export const isGroupBoardTarget = closedRecord({ groupProjectId: matching(/^[a-zA-Z0-9_-]{1,200}$/) });
export type GroupBoardTarget = Checked<typeof isGroupBoardTarget>;
const isView = closedRecord({
  version: oneOf(1), target: isGroupBoardTarget,
  /** Sealed for the asking paired person; it names nothing on the host. */
  revision: isRevision,
  maxPerTopic: limit, maxTotal: limit, messageCount: count, topicCount: count,
});
export type GroupBoardView = Checked<typeof isView>;
const asked = { target: isGroupBoardTarget, revision: isRevision };
export const isGroupBoardChange = either(
  closedRecord({ ...asked, action: oneOf('retention'), maxPerTopic: limit, maxTotal: limit }),
  closedRecord({ ...asked, action: oneOf('clear') }),
);
export type GroupBoardChange = Checked<typeof isGroupBoardChange>;
/** Controller IPC only: the window's read proof never goes to a host. */
export type LocalGroupBoardView = GroupBoardView & { readProof: string };
export type LocalGroupBoardChange = GroupBoardChange & { readProof: string };
const isSummary = closedRecord({
  action: oneOf('retention', 'clear'), maxPerTopic: optional(limit), maxTotal: optional(limit), remove: count,
  /** Every topic that loses a message, oldest messages first. */
  topics: listOf(closedRecord({ topic: line(200), remove: whole(1), remain: count }), GROUP_BOARD_LIMITS.previewTopics),
});
/** The exact preview a person confirms. A submit/status receipt never repeats it. */
export type GroupBoardSummary = Checked<typeof isSummary>;
const isResult = closedRecord({ removed: count });
export type GroupBoardResult = Checked<typeof isResult>;
export type GroupBoardAdmission = HostOperationAdmission<GroupBoardSummary>;
export type GroupBoardReceipt = HostOperationReceipt<GroupBoardTarget, GroupBoardResult>;

export const sameGroupBoardTarget = (a: GroupBoardTarget, b: GroupBoardTarget): boolean => a.groupProjectId === b.groupProjectId;

export const isGroupBoardView = (v: unknown, target: GroupBoardTarget): v is GroupBoardView => isView(v) && sameGroupBoardTarget(v.target, target);
export function isGroupBoardSummary(v: unknown): v is GroupBoardSummary {
  if (!isSummary(v) || !allDifferent(v.topics, (t) => t.topic)) return false;
  const clear = v.action === 'clear';
  if ([v.maxPerTopic, v.maxTotal].some((max) => (max === undefined) !== clear)) return false;
  let total = 0;
  for (const t of v.topics) {
    if (!t || clear && t.remain !== 0) return false;
    total += t.remove;
  }
  return total === v.remove;
}
/** The admitted preview must be the change that was asked for. */
export function isGroupBoardAdmission(v: unknown, change: GroupBoardChange): v is GroupBoardAdmission {
  return isHostOperationAdmission(v, isGroupBoardSummary) && v.summary.action === change.action
    && (change.action === 'clear' || v.summary.maxPerTopic === change.maxPerTopic && v.summary.maxTotal === change.maxTotal);
}
export function isGroupBoardReceipt(v: unknown, target: GroupBoardTarget, operation: string): v is GroupBoardReceipt {
  return isHostOperationReceipt(v, operation, GROUP_BOARD_ERROR_PREFIX, isGroupBoardTarget, isResult)
    && sameGroupBoardTarget(v.subject, target) && (v.result === undefined || v.applied === true);
}
