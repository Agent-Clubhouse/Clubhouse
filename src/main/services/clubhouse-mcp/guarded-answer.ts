import { errorText } from '../../../shared/error-text';
import { logFailure } from '../log-failure';
import { errorResult } from './tool-result';
import type { McpToolResult } from './types';

interface Failures {
  /** Errors that refuse the call: the agent is told what they say, and nothing is logged. */
  refusals?: ReadonlyArray<abstract new (...args: never[]) => Error>;
  /** What the agent is told before what any other error says. */
  prefix?: string;
}

/** What `run` answers, or a tool error when it throws. */
export async function guardedAnswer(
  tool: string, agentId: string, run: () => McpToolResult | Promise<McpToolResult>, { refusals = [], prefix = '' }: Failures = {},
): Promise<McpToolResult> {
  try {
    return await run();
  } catch (err) {
    if (refusals.some((refusal) => err instanceof refusal)) return errorResult(errorText(err));
    // telemetry-exempt: logged; the error reaches the calling agent as the tool result
    logFailure('core:mcp', `${tool} failed`, err, { agentId });
    return errorResult(`${prefix}${errorText(err)}`);
  }
}
