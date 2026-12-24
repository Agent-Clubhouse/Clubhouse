/**
 * Limits and validators for what a paired computer sends to this one's
 * group-project routes (#4677).
 */
import type { GroupProjectScope } from './group-project-types';
import { isMachineFingerprint } from './agent-address';
import { hasForbiddenAnnexDeviceNameChars } from './annex-device-name';
import { GROUP_PROJECT_NAME_MAX } from './group-project-network';
import { isRecord } from './records';
import {
  closedRecord, isBoolean, listOf, oneOf, optional, text, type Check, type Checked,
} from './shapes';

export const GROUP_PARITY_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const GROUP_PARITY_MAX_LIST_LIMIT = 200;
export const GROUP_PARITY_MAX_EXCLUDED = 500;
export const GROUP_PARITY_MAX_MEMBER_ADDRESS_LENGTH = 300;
export const GROUP_PARITY_MAX_MESSAGE_BYTES = 128 * 1024;
/** Body cap for inject-message covering worst-case 6x JSON escaping of GROUP_PARITY_MAX_MESSAGE_BYTES plus envelope headroom. */
export const GROUP_PARITY_INJECT_BODY_MAX_BYTES = 1024 * 1024;
/** Body cap for multi-address membership/create payloads (500 x 300-byte addresses x 6x JSON escaping + envelope). */
export const GROUP_PARITY_MEMBERSHIP_BODY_MAX_BYTES = 1024 * 1024;

export const isGroupParityOwnGrant = oneOf('deliver', 'wake', 'actions');
export type GroupParityOwnGrant = Checked<typeof isGroupParityOwnGrant>;
export const isGroupParityOwnGrantMode = oneOf('allow', 'off');
export type GroupParityOwnGrantMode = Checked<typeof isGroupParityOwnGrantMode>;

const GROUP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const MEMBER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isValidGroupParityId(value: unknown): value is string {
  return typeof value === 'string' && GROUP_ID_RE.test(value) && !value.includes('..') && !PROTOTYPE_KEYS.has(value);
}

export function isValidGroupMemberAddress(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > GROUP_PARITY_MAX_MEMBER_ADDRESS_LENGTH) return false;
  if (value !== value.trim() || value.includes('..') || PROTOTYPE_KEYS.has(value)) return false;
  const at = value.indexOf('@');
  if (at === -1) return MEMBER_ID_RE.test(value);
  if (value.indexOf('@', at + 1) !== -1) return false;
  const agentId = value.slice(0, at);
  const machine = value.slice(at + 1);
  return MEMBER_ID_RE.test(agentId) && !PROTOTYPE_KEYS.has(agentId) && isMachineFingerprint(machine);
}

export const isValidGroupConfirmLeavingInput = listOf(isValidGroupMemberAddress, GROUP_PARITY_MAX_EXCLUDED);

export const isValidGroupAutomaticMembershipInput = closedRecord({ autoJoin: isBoolean, includeLinkedComputers: isBoolean });

export function isValidGroupCreateHostTarget(value: unknown): value is string {
  return typeof value === 'string' && isMachineFingerprint(value);
}

export function isValidGroupCreateName(value: unknown): value is string {
  if (typeof value !== 'string' || hasForbiddenAnnexDeviceNameChars(value)) return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= GROUP_PROJECT_NAME_MAX;
}

export function isValidGroupCreateRequestId(value: unknown): value is string {
  return typeof value === 'string' && REQUEST_ID_RE.test(value) && !PROTOTYPE_KEYS.has(value);
}

export function isValidGroupScopeInput(value: unknown): value is GroupProjectScope {
  if (!isRecord(value)) return false;
  if (value.reach !== 'local' && value.reach !== 'network') return false;
  if (value.level === 'app') return Object.keys(value).every((k) => k === 'level' || k === 'reach');
  if (value.level === 'project') {
    return Object.keys(value).every((k) => k === 'level' || k === 'reach' || k === 'projectId')
      && isValidGroupParityId(value.projectId);
  }
  return false;
}

const membershipOptions = (isAddress: Check<string>) => closedRecord({
  autoJoin: isBoolean,
  includeLinkedComputers: isBoolean,
  excluded: optional(listOf(isAddress, GROUP_PARITY_MAX_EXCLUDED)),
});
const isShortText = text(GROUP_PARITY_MAX_MEMBER_ADDRESS_LENGTH);
export const isValidGroupMembershipOptionsInput = membershipOptions((value: unknown): value is string => isShortText(value) && !!value.trim());

export const isValidGroupCreateOptionsInput = closedRecord({
  projectId: optional(isValidGroupParityId),
  scope: optional(isValidGroupScopeInput),
  membership: optional(membershipOptions(isValidGroupMemberAddress)),
});
