import { MOBILE_COMMAND_TYPES } from './mobile-control';

/** Answers must come from dedicated human UI handlers, never the generic command channel.
 * Grant answers retain their separate reviewedDigest path. Chat questions also belong to their human interaction surface. */
export const DESKTOP_HUMAN_ANSWER_COMMANDS: ReadonlySet<string> = new Set([
  'grant.answer', 'chat.permission', 'chat.question', 'helper.approve', 'helper.decline',
]);
export const DESKTOP_REMOTE_COMMANDS = MOBILE_COMMAND_TYPES.filter((type) => !DESKTOP_HUMAN_ANSWER_COMMANDS.has(type));
