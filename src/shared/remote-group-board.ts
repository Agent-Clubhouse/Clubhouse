import { isHostOperationAdmission, isHostOperationReceipt, isRevision, type HostOperationAdmission, type HostOperationReceipt } from './remote-host-operation';

/**
 * A person on a paired computer trims a group project's board to new retention limits, or clears
 * it, on the computer that holds it (#3999). The host previews exactly what would go; one human
 * submit applies that preview at most once; a lost reply is recovered by GET only.
 */
export const GROUP_BOARD_ERROR_PREFIX = 'group_board';
/** Same limits the local Save accepts, with an upper bound so a preview stays bounded. */
/** `previewBytes` keeps a whole admission (preview plus its ids) under `responseBytes`. */
export const GROUP_BOARD_LIMITS = { bodyBytes: 4096, responseBytes: 64 * 1024, maxLimit: 1_000_000, previewTopics: 256, previewBytes: 60 * 1024 } as const;

export interface GroupBoardTarget { groupProjectId: string }
export interface GroupBoardView {
  version: 1;
  target: GroupBoardTarget;
  /** Sealed for the asking paired person; it names nothing on the host. */
  revision: string;
  maxPerTopic: number;
  maxTotal: number;
  messageCount: number;
  topicCount: number;
}
export type GroupBoardChange =
  | { target: GroupBoardTarget; revision: string; action: 'retention'; maxPerTopic: number; maxTotal: number }
  | { target: GroupBoardTarget; revision: string; action: 'clear' };
/** Controller IPC only: the window's read proof never goes to a host. */
export type LocalGroupBoardView = GroupBoardView & { readProof: string };
export type LocalGroupBoardChange = GroupBoardChange & { readProof: string };
export interface GroupBoardPreviewTopic { topic: string; remove: number; remain: number }
/** The exact preview a person confirms. A submit/status receipt never repeats it. */
export interface GroupBoardSummary {
  action: 'retention' | 'clear';
  maxPerTopic?: number;
  maxTotal?: number;
  remove: number;
  /** Every topic that loses a message, oldest messages first. */
  topics: GroupBoardPreviewTopic[];
}
export interface GroupBoardResult { removed: number }
export type GroupBoardAdmission = HostOperationAdmission<GroupBoardSummary>;
export type GroupBoardReceipt = HostOperationReceipt<GroupBoardTarget, GroupBoardResult>;

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const keys = (v: Record<string, unknown>, allowed: string[]) => Object.keys(v).every(k => allowed.includes(k));
const count = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const limit = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 1 && (v as number) <= GROUP_BOARD_LIMITS.maxLimit;
const topicName = (v: unknown): v is string => typeof v === 'string' && v.length >= 1 && v.length <= 200
  && ![...v].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);

export const isGroupBoardTarget = (v: unknown): v is GroupBoardTarget => object(v) && keys(v, ['groupProjectId'])
  && typeof v.groupProjectId === 'string' && /^[a-zA-Z0-9_-]{1,200}$/.test(v.groupProjectId);
export const sameGroupBoardTarget = (a: GroupBoardTarget, b: GroupBoardTarget): boolean => a.groupProjectId === b.groupProjectId;

export function isGroupBoardView(v: unknown, target: GroupBoardTarget): v is GroupBoardView {
  return object(v) && keys(v, ['version', 'target', 'revision', 'maxPerTopic', 'maxTotal', 'messageCount', 'topicCount'])
    && v.version === 1 && isGroupBoardTarget(v.target) && sameGroupBoardTarget(v.target, target) && isRevision(v.revision)
    && limit(v.maxPerTopic) && limit(v.maxTotal) && count(v.messageCount) && count(v.topicCount);
}
export function isGroupBoardChange(v: unknown): v is GroupBoardChange {
  if (!object(v) || !isGroupBoardTarget(v.target) || !isRevision(v.revision)) return false;
  if (v.action === 'clear') return keys(v, ['target', 'revision', 'action']);
  return v.action === 'retention' && keys(v, ['target', 'revision', 'action', 'maxPerTopic', 'maxTotal']) && limit(v.maxPerTopic) && limit(v.maxTotal);
}
export function isGroupBoardSummary(v: unknown): v is GroupBoardSummary {
  if (!object(v) || !keys(v, ['action', 'maxPerTopic', 'maxTotal', 'remove', 'topics']) || !count(v.remove)) return false;
  if (v.action === 'clear' ? v.maxPerTopic !== undefined || v.maxTotal !== undefined : v.action !== 'retention' || !limit(v.maxPerTopic) || !limit(v.maxTotal)) return false;
  if (!Array.isArray(v.topics) || v.topics.length > GROUP_BOARD_LIMITS.previewTopics) return false;
  let total = 0;
  const seen = new Set<string>();
  for (const t of v.topics) {
    if (!object(t) || !keys(t, ['topic', 'remove', 'remain']) || !topicName(t.topic) || seen.has(t.topic) || !count(t.remove) || t.remove < 1 || !count(t.remain)) return false;
    if (v.action === 'clear' && t.remain !== 0) return false;
    seen.add(t.topic); total += t.remove;
  }
  return total === v.remove;
}
/** The admitted preview must be the change that was asked for. */
export function isGroupBoardAdmission(v: unknown, change: GroupBoardChange): v is GroupBoardAdmission {
  return isHostOperationAdmission(v, isGroupBoardSummary) && v.summary.action === change.action
    && (change.action === 'clear' || v.summary.maxPerTopic === change.maxPerTopic && v.summary.maxTotal === change.maxTotal);
}
export function isGroupBoardReceipt(v: unknown, target: GroupBoardTarget, operation: string): v is GroupBoardReceipt {
  return isHostOperationReceipt(v, operation, GROUP_BOARD_ERROR_PREFIX, isGroupBoardTarget,
    (r): r is GroupBoardResult => object(r) && keys(r, ['removed']) && count(r.removed))
    && sameGroupBoardTarget(v.subject, target) && (v.result === undefined || v.applied === true);
}
