/**
 * When the voice hands work to Clubhouse (delegates): one source for every
 * backend, so the rules can't drift (#5368).
 *
 * The shared instructions (voice-instructions.ts) say what is delegated in
 * GPT-Live's own word for it: GPT-Live has delegation built in
 * (`delegation: { type: 'client' }`) and acts on "delegate". A backend that
 * delegates through function calling (Azure Voice Live's gpt-realtime) has
 * no such concept: its model sees only a tool, and decides from the
 * instructions' one line about that tool and the tool's own description. If
 * either says less than the shared rules (a narrower scope, no "when unsure",
 * nothing on acting without being asked), the model treats the tool as an
 * optional action: it offers to act and waits for the person to tell it to,
 * or asks them to phrase the request a certain way. So both are built here
 * from the same scope and rules as the instructions.
 *
 * Only the wire shape is per backend (the backend's own module). No string
 * here names the role or its controller (voice-model-facing-words.test.ts).
 */

/** What the voice delegates: everything but greetings and small talk. */
export const DELEGATED_TOPICS = 'status, any project (this one or another), agents and helpers, work items, routing or starting work, adding a project or an agent, and anything that needs tools, files, memory or Clubhouse';

/** The scope rule every backend's instructions carry, in the shared word "delegate". */
export const DELEGATION_SCOPE = `Answer greetings and small talk directly. Delegate everything else: ${DELEGATED_TOPICS}. When unsure, delegate.`;

/**
 * How a function-calling model is to call its delegation tool: at once, on
 * its own judgment, never after asking whether to or for set wording. The
 * tool takes no arguments: the person's words reach Clubhouse as their
 * transcript (dispatcher-bridge.ts), so asking them to repeat a request
 * gains nothing.
 */
export const DELEGATION_TOOL_CALL_RULE = 'Decide for yourself and call it as soon as they ask, without offering to first, asking whether to, or waiting to be told to. Never ask them to repeat, rephrase or summarize a request: it takes no arguments and already has what they said.';

/** What comes back is the voice's own answer. */
const SPEAK_ANSWER = 'speak what comes back briefly, as your own answer';

/**
 * The instruction line for a backend that delegates through the tool
 * `tool`: it says that delegating means calling the tool, so every shared
 * rule about delegating applies to it.
 */
export function delegationToolInstruction(tool: string): string {
  return `To delegate, call ${tool}: every rule here about delegating means calling ${tool}. ${DELEGATION_TOOL_CALL_RULE} Then ${SPEAK_ANSWER}.`;
}

/** The delegation tool's description: the same scope and rules as the instructions. */
export function delegationToolDescription(): string {
  return `Delegate to Clubhouse, which does the work. Call it for everything but greetings and small talk: ${DELEGATED_TOPICS}. When unsure, call it. ${DELEGATION_TOOL_CALL_RULE} Then ${SPEAK_ANSWER}.`;
}

/** A delegation tool in neutral terms; each backend maps it to its own wire shape. */
export interface VoiceDelegationTool {
  readonly name: string;
  readonly description: string;
  /** JSON schema of the arguments: none. */
  readonly parameters: { readonly type: 'object'; readonly properties: Readonly<Record<string, never>> };
}

/** The delegation tool named `name`, for a function-calling backend. */
export function voiceDelegationTool(name: string): VoiceDelegationTool {
  return Object.freeze({
    name,
    description: delegationToolDescription(),
    parameters: Object.freeze({ type: 'object' as const, properties: Object.freeze({}) }),
  });
}
