/**
 * What experimental voice (src/main/services/voice) may not reach: any path
 * that answers an approval, a grant, a permission, a question or a held
 * message. Only a person answers those, by clicking in Clubhouse. Shared by
 * the ESLint block in eslint.config.mjs and voice-approval-boundary.test.ts.
 */

/** Import specifiers voice may not use, as one regex over the specifier. */
export const VOICE_FORBIDDEN_IMPORT_REGEX = '(approv|grant|permission|held-message|needs-you|ask-first|clubhouse-mcp|annex-client|annex-server|mobile-control|annex-app-parity|chat-handlers|agent-handlers|helper-start-requests|mobile-helper-requests)';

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
