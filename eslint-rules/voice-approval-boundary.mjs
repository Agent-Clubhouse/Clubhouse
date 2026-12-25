/**
 * What experimental voice (src/main/services/voice) may not reach: any path
 * that answers an approval, a grant, a permission, a question or a held
 * message. Only a person answers those, by clicking in Clubhouse. Shared by
 * the ESLint block in eslint.config.mjs and voice-approval-boundary.test.ts.
 */

/** Import specifiers voice may not use, as one regex over the specifier. */
export const VOICE_FORBIDDEN_IMPORT_REGEX = '(approv|grant|permission|held-message|needs-you|ask-first|clubhouse-mcp|annex-client|annex-server|annex-sockets|mobile-control|annex-app-parity|chat-handlers|agent-handlers|helper-start-requests|mobile-helper-requests)';

/** Method and function names that answer something a person must answer. */
export const VOICE_FORBIDDEN_CALLS = [
  'respondPermission',
  'answerQuestion',
  'escalateQuestion',
  'resolvePendingPermission',
  'resolveGrantRequest',
  'answerGrantRequest',
  'answerRemoteGrantRequest',
  'resolveGrant',
  'approveGrant',
  'denyGrant',
  'approveHeldMessage',
  'releaseHeldMessage',
  'setLevel',
  'setDispatcherBehavior',
  'setDispatcherEnabled',
];

/**
 * The one reviewed exception (voice approvals on a live call): the consent
 * arbiter may import the voice approval gate, and nothing else on the list.
 * Every other voice file keeps VOICE_FORBIDDEN_IMPORT_REGEX as it is.
 */
export const VOICE_CONSENT_ARBITER = 'src/main/services/voice/consent-arbiter.ts';
export const VOICE_CONSENT_GATE_SPECIFIER = '../voice-approval-gate';
export const VOICE_ARBITER_FORBIDDEN_IMPORT_REGEX = `^(?!\\.\\./voice-approval-gate$).*${VOICE_FORBIDDEN_IMPORT_REGEX}`;
