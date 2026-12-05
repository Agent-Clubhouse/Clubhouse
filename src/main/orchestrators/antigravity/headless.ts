/** Public `agy -p --output-format stream-json` protocol; no native session files. */
import type { StreamJsonEvent } from '../../services/jsonl-parser';

const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const string = (value: unknown): string => typeof value === 'string' ? value : '';

/** One normalizer per run; a soft-denied permission must not become a successful run. */
export function createAntigravityHeadlessNormalizer(): (raw: StreamJsonEvent) => StreamJsonEvent[] {
  let permissionDenied = false;
  let toolError: string | undefined;
  let fullAccessConfirmed = false;
  const tools = new Set<string>();
  return (raw) => {
    if (!raw || typeof raw !== 'object') return [];
    if (raw.event === 'init') {
      const init = object(raw.init);
      fullAccessConfirmed = init.permission_mode === 'always-proceed';
      return [{ type: 'system', subtype: 'init', session_id: string(raw.conversation_id), tools: Array.isArray(init.tools) ? init.tools.filter((t): t is string => typeof t === 'string') : [] }];
    }
    if (raw.event === 'step_update') {
      const step = object(raw.step_update);
      if (step.step_type === 'agent_response' && typeof step.text_delta === 'string') {
        return [{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: step.text_delta }] } }];
      }
      if (step.step_type !== 'tool') return [];
      const info = object(step.tool_info);
      const error = object(info.error);
      if (error.type === 'permission_denied') permissionDenied = true;
      if (info.error) toolError = string(error.message) || string(info.error) || 'Antigravity reported a tool failure.';
      const id = `agy-step-${String(step.step_index)}`;
      const events: StreamJsonEvent[] = [];
      if (!tools.has(id)) {
        tools.add(id);
        events.push({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: string(info.name) || string(step.tool_name), input: object(info.parameters) }] } });
      }
      if (step.state === 'DONE') events.push({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: string(error.message) || string(info.output), is_error: Object.keys(error).length > 0 }] } });
      return events;
    }
    if (raw.event !== 'result') return [];
    const result = object(raw.result);
    const status = string(result.status);
    const interrupted = status === 'CANCELED' || status === 'INTERRUPTED';
    const failed = status !== 'SUCCESS' || !!toolError || !!result.error || !fullAccessConfirmed;
    const usage = object(result.usage);
    const reported: Record<string, number> = {};
    for (const [from, to] of [['input_tokens', 'input_tokens'], ['output_tokens', 'output_tokens'], ['thinking_tokens', 'reasoning_output_tokens'], ['cache_read_tokens', 'cached_input_tokens']] as const) {
      const value = usage[from];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) reported[to] = value;
    }
    return [{
      type: 'result', subtype: interrupted ? 'cancelled' : failed ? 'error' : 'success', is_error: failed,
      result: permissionDenied ? 'Antigravity refused a tool that required approval.' : string(result.error) || toolError || (status === 'SUCCESS' && !fullAccessConfirmed ? 'Antigravity did not confirm Full access in its headless initialization.' : '') || string(result.response) || (failed ? `Antigravity ended with status ${status || 'unknown'}.` : ''),
      session_id: string(result.conversation_id),
      ...(typeof result.duration_seconds === 'number' && { duration_ms: result.duration_seconds * 1000 }),
      ...(Object.keys(reported).length > 0 && { message: { usage: reported } }),
    }];
  };
}

/** Map the common one-off restriction to the documented resource deny rules; partial lists refuse. */
export const ANTIGRAVITY_NO_TOOLS = ['Bash', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'Task'] as const;
export const ANTIGRAVITY_DENY_ACTIONS = ['read_file', 'write_file', 'read_url', 'execute_url', 'command', 'mcp'].map((action) => `${action}(*)`);
