/**
 * Claude chat driver (docs/structured-chat-research.md §7). It runs the user's
 * own `claude` through the Agent SDK and emits normalized events.
 */
export type * from './events';
export type {
  ClaudeImageInput,
  ClaudePermissionDecision,
  ClaudeTransport,
  ClaudeTransportLog,
  ClaudeTransportOptions,
  ClaudeUserInput,
} from './transport';
export { ClaudeSdkTransport, listClaudeSessions, readClaudeSession } from './sdk-transport';

/** Contract-facing driver (src/shared/chat): what the chat runtime should use. */
export { ClaudeChatDriver, ClaudeChatDriverSession } from './driver';
