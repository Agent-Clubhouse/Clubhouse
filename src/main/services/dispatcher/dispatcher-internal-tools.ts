import dispatcherInstructions from './dispatcher-instructions.md';
import { DISPATCHER_SKILLS } from './dispatcher-skills';

/**
 * The Clubhouse MCP tools that join the Dispatcher's two agents (#3036). No
 * chat shows a call to them, on any provider, desktop or phone
 * (concealed-tools). Kept apart from dispatcher-service, which is heavy, so
 * the spawn path can read it without loading the service.
 */
export const DISPATCHER_INTERNAL_TOOLS: ReadonlySet<string> = new Set(['start_work', 'tell_user', 'voice_call_context']);

/**
 * Dispatcher chat tools the CLI runs without its own permission check that
 * stay visible in every chat and aren't core (#5640): unlike
 * DISPATCHER_INTERNAL_TOOLS, they feed only preapprovedClubhouseToolsFor,
 * not registerConcealedTools or DISPATCHER_CORE_TOOLS.
 *
 * voice_offer_floor takes no arguments and, at most once per open turn, asks
 * the other agent on a group call to add to the chat's own spoken reply
 * (voice-group-v1 §21). Skipping the CLI's ask skips only that ask.
 * tool-registry callTool still checks the caller, the dispatcherChat group
 * and the agent.message/self grant (an Ask-first grant still asks the user,
 * and an Off grant refuses), and then the handler still requires an issued
 * offer, the reply pin, the call's budget and the floor.
 */
export const DISPATCHER_PREAPPROVED_VISIBLE_TOOLS: ReadonlySet<string> = new Set(['voice_offer_floor']);

/**
 * Dispatcher controller tools that skip the CLI's own permission check (#5929).
 * voice_call_context writes only one pending call's background under a tight
 * call-start budget, with no permission or consent operation; Clubhouse's
 * group (`dispatcher`) and grant (`agent.message` on `self`) checks still run.
 */
export const DISPATCHER_CONTROLLER_PREAPPROVED_TOOLS: ReadonlySet<string> = new Set(['voice_call_context']);

/**
 * The Clubhouse MCP tools the CLI runs without its own permission check, by
 * bare name (#3578, #5929): the Dispatcher's internal tools for the chat,
 * voice_call_context for the controller, and nothing for anything else.
 * `isDispatcherChat` / `isDispatcherController` are the gate's answers
 * (dispatcher-gate syncDispatcherGate): each agent's own id in its own folder,
 * so another agent placed in either folder gets nothing.
 *
 * At Auto, Claude Code's classifier read start_work's request text and
 * refused relayed merge or release go-aheads it couldn't verify, leaving the
 * Dispatcher with no way to act. Skipping it there widens nothing: start_work
 * only files the request with the Dispatcher's coordinator, marked as not the
 * user's approval (dispatcher-channel handOffToDispatcher). Clubhouse's own
 * voice_call_context writes only one pending call's background, with no
 * permission or consent operation. It is concealed with the internal handoffs.
 * DISPATCHER_PREAPPROVED_VISIBLE_TOOLS are added after them for the chat.
 * Clubhouse's group and grant check still runs on every call (tool-registry callTool),
 * and whatever the request leads to is done by agents under their own
 * access, grants and asks.
 */
export function preapprovedClubhouseToolsFor(
  kind: string,
  isDispatcherChat: boolean,
  isDispatcherController = false,
): string[] | undefined {
  if (kind !== 'durable') return undefined;
  if (isDispatcherChat) return [...DISPATCHER_INTERNAL_TOOLS, ...DISPATCHER_PREAPPROVED_VISIBLE_TOOLS];
  if (isDispatcherController) return [...DISPATCHER_CONTROLLER_PREAPPROVED_TOOLS];
  return undefined;
}

/**
 * Whether a start offers the model every tool up front instead of behind the
 * CLI's tool search (#3615): the Dispatcher's two agents only, by their folders.
 *
 * Copilot's tool_search_tool leaves out tools the session already loaded,
 * resumes included, so the coordinator searching for create_managed_agent or a
 * wire tool, or the chat searching for start_work, finds nothing and gives up.
 * Its override hook doesn't help: runtime 1.0.107 keeps its own search.
 *
 * Up to 120 tools in all (COPILOT_EAGER_TOOL_CEILING, the CLI's own included).
 * Above that the runtime defers every MCP tool, as on any session, and the
 * omission comes back, so the Copilot driver hides Clubhouse tools outside
 * DISPATCHER_CORE_TOOLS until the session fits (#3641). The coordinator is
 * offered 156 Clubhouse tools with no connected agent awake (the real
 * registrations in the dispatcher-chat-access test setup,
 * aceec8d0d); each awake agent adds about 7, and the user's MCP servers
 * and the CLI's own tools count too. The chat has 29. The cost is the whole catalog
 * on every request: about 85 KB of Clubhouse tools for the coordinator and
 * 10 KB for the chat (dispatcher-tools.runtime.qa.ts). This grants nothing:
 * the folder only picks how tools are offered, and every call still goes
 * through Clubhouse's group and grant check and the CLI's own ask.
 */
export function loadsAllToolsUpFront(kind: string, isDispatcherFolder: boolean): boolean {
  return kind === 'durable' && isDispatcherFolder;
}

/**
 * The Dispatcher's core Clubhouse tools, by bare name (#3641, #3615): the
 * ones it must always be able to call, whatever else is loaded. Its handoff
 * tools, the tools it orients itself with, creating, starting, sleeping and
 * removing agents and helpers, its connections, telling the user, and the
 * approvals waiting on it.
 *
 * Over the Copilot ceiling the Copilot driver hides other Clubhouse tools
 * from the session until the total fits, so these stay offered up front.
 * Choosing them grants nothing: each call still goes through Clubhouse's group
 * and grant check and the CLI's own ask, exactly as before. The pinned list is
 * in dispatcher-internal-tools.test.ts, which also checks each name is a real
 * Dispatcher tool.
 */
export const DISPATCHER_CORE_TOOLS: ReadonlySet<string> = new Set([
  ...DISPATCHER_INTERNAL_TOOLS,
  'list_abilities',
  'list_agents',
  'list_projects',
  'read_memory',
  'write_memory',
  'search_memory',
  'create_managed_agent',
  'delete_agents',
  'start_helper',
  'list_helpers',
  'inspect_helper',
  'answer_helper_question',
  'sleep_helper',
  'wake_helper',
  'hand_off',
  'dispose_helper',
  'notify_user',
  'connect_agents',
  'disconnect_agents',
  'list_connections',
  'list_pending_approvals',
]);

/**
 * A connection's own tool (send_message, wake_agent, read_output…), as
 * tool-registry buildToolName names it: `<prefix>__<target key>__<tool>`.
 * Every one of them is core: they are how the Dispatcher reaches its agents.
 */
const WIRE_TOOL_NAME = /^(?:clubhouse|browser|terminal|group)__[a-zA-Z0-9_]+__[a-zA-Z_]+$/;

/** Whether a Clubhouse tool, by its bare MCP name, is one the Dispatcher always keeps (#3641). */
export function isDispatcherCoreTool(name: string): boolean {
  return DISPATCHER_CORE_TOOLS.has(name) || WIRE_TOOL_NAME.test(name);
}

/**
 * Every word of the Dispatcher's instructions and skills that could be a tool
 * name (#3641): `list_remote_requests`, and one-word tools such as
 * `subscribe`. Over the Copilot ceiling, a hidden tool the text sends the
 * Dispatcher to would be a dead end, so tools it mentions are never excluded.
 * Derived from the shipped text, so a new mention needs no second list; words
 * that aren't tools match no tool.
 */
export const DISPATCHER_MENTIONED_TOOLS: ReadonlySet<string> = new Set(
  [dispatcherInstructions, ...DISPATCHER_SKILLS.map((skill) => skill.text)]
    .flatMap((text: string): string[] => text.match(/\b[a-z][a-z0-9_]*\b/g) ?? []),
);
