import { MOBILE_COMMAND_TYPES } from './mobile-control';
import { PERMISSION_MESSAGE_MAX_CHARS, PERMISSION_PLAN_MAX_CHARS } from './chat/permission-input';

/** Answers must come from dedicated human UI handlers, never the generic command channel.
 * Grant answers retain their separate reviewedDigest path. Chat questions also belong to their human interaction surface. */
export const DESKTOP_HUMAN_ANSWER_COMMANDS: ReadonlySet<string> = new Set([
  'grant.answer', 'chat.permission', 'chat.question', 'helper.approve', 'helper.decline',
]);
/** Reviewed destructive intents have their own original-window registry; they are not answers or generic commands. */
export const DESKTOP_REVIEWED_MUTATION_COMMANDS: ReadonlySet<string> = new Set(['agent.deleteWithPatch']);
export const DESKTOP_REMOTE_COMMANDS = MOBILE_COMMAND_TYPES.filter((type) => !DESKTOP_HUMAN_ANSWER_COMMANDS.has(type) && !DESKTOP_REVIEWED_MUTATION_COMMANDS.has(type));

const ANSWER_ID_MAX = 256;
const ANSWER_TEXT_MAX = 65536;
const ANSWER_ITEMS_MAX = 100;
const CHAT_ANSWER_FIELDS: Readonly<Record<'chat.permission' | 'chat.question', readonly string[]>> = {
  'chat.permission': ['type', 'agentId', 'sessionId', 'requestId', 'optionId', 'reviewedDigest', 'extras'],
  'chat.question': ['type', 'agentId', 'sessionId', 'requestId', 'answers'],
};
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
// Lengths are UTF-16 code units (String.length), the same unit the host checks.
const isText = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;

/**
 * Checks a chat permission or question answer before it is sent to a host, with the host's
 * own field list and limits. Nothing is trimmed or shortened: a value either passes or throws.
 */
export function assertDesktopChatAnswer(value: unknown): asserts value is Record<string, unknown> {
  const invalid = () => new Error('Invalid chat answer');
  if (!isRecord(value) || (value.type !== 'chat.permission' && value.type !== 'chat.question')) throw invalid();
  const fields = CHAT_ANSWER_FIELDS[value.type];
  if (Object.keys(value).some((key) => !fields.includes(key))) throw invalid();
  for (const key of ['agentId', 'sessionId', 'requestId']) if (!isText(value[key], ANSWER_ID_MAX)) throw invalid();
  if (value.type === 'chat.permission') {
    if (!isText(value.optionId, ANSWER_ID_MAX)) throw invalid();
    if (value.reviewedDigest !== undefined && !isText(value.reviewedDigest, ANSWER_ID_MAX)) throw invalid();
    const extras = value.extras;
    if (extras === undefined) return;
    if (!isRecord(extras) || Object.keys(extras).some((key) => key !== 'message' && key !== 'updatedInput')) throw invalid();
    if (extras.message !== undefined && (typeof extras.message !== 'string' || extras.message.length > PERMISSION_MESSAGE_MAX_CHARS)) throw invalid();
    const edit = extras.updatedInput;
    if (edit !== undefined && (!isRecord(edit) || Object.keys(edit).length !== 1 || typeof edit.plan !== 'string'
      || !edit.plan.trim() || edit.plan.length > PERMISSION_PLAN_MAX_CHARS)) throw invalid();
    return;
  }
  const answers = value.answers;
  if (!isRecord(answers) || Object.keys(answers).length > ANSWER_ITEMS_MAX) throw invalid();
  for (const [key, answer] of Object.entries(answers)) {
    if (!isText(key, ANSWER_TEXT_MAX)) throw invalid();
    if (!(isText(answer, ANSWER_TEXT_MAX) || (Array.isArray(answer) && answer.length <= ANSWER_ITEMS_MAX && answer.every((item) => isText(item, ANSWER_TEXT_MAX))))) throw invalid();
  }
}
