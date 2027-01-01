import { REMOTE_MANAGEMENT_PROPERTIES } from '../../dispatcher-federation-policy';
import { getDispatcherPresence } from '../../dispatcher-presence';
import { callTool, registerGlobalTool } from '../tool-registry';
import { errorResult } from '../tool-result';

export const REMOTE_DISPATCHER_GRANT = { actions: ['agent.message'], target: 'remote_dispatcher' } as const;

/** Names are a convenience; ambiguity never picks an arbitrary member. */
export function resolveRemoteDispatcher(machine: unknown) {
  if (typeof machine !== 'string' || !machine.trim()) throw new Error('Name a computer from list_other_dispatchers.');
  const name = machine.trim().toLowerCase();
  const matches = getDispatcherPresence().remotes.filter((r) => r.machineName.toLowerCase() === name || r.machineId === name);
  if (matches.length !== 1) throw new Error(matches.length ? 'That computer name is ambiguous. Use its full fingerprint from list_other_dispatchers.' : 'That computer is not a member of this Annex Network.');
  const peer = matches[0];
  if (!peer.address || peer.state === 'unknown' || peer.state === 'off') throw new Error(`${peer.label} is not available.`);
  return peer;
}

export function registerRemoteDispatcherTools(): void {
  for (const [name, field, tool] of [
    ['message_remote_dispatcher', 'message', 'send_message'],
    ['send_file_to_remote_dispatcher', 'content', 'send_file'],
  ] as const) {
    registerGlobalTool(name, {
      description: `Send ${field === 'message' ? 'news' : 'file contents'} directly to another computer's Dispatcher, under your permission here and its controller connection there. Name the computer from list_other_dispatchers. This is news, not a work request or Handoff agreement. Offline delivery waits durably.`,
      inputSchema: { type: 'object', properties: {
        caused_by: { type: 'string', description: 'Select remote input delivered into this controller turn. Omission still inherits its causation.' }, machine: { type: 'string' }, [field]: { type: 'string' }, task_id: { type: 'string' }, idempotency_key: { type: 'string' },
        ...(field === 'content' && { filename: { type: 'string' } }),
      }, required: ['machine', field] },
    }, async (agentId, args) => {
      if (typeof args[field] !== 'string' || !args[field].trim()) return errorResult(`Give ${field} to send.`);
      try {
        const peer = resolveRemoteDispatcher(args.machine);
        const { sendRemoteDispatcherNews } = await import('../../dispatcher-remote-messaging');
        return await sendRemoteDispatcherNews(agentId, name, args, peer, tool, field);
      } catch (err) {
        // telemetry-exempt: returned as an isError tool result, which the bridge records as a tool_error clubhouse.mcp.tool_call span
        return errorResult(err instanceof Error ? err.message : 'Remote Dispatcher delivery failed.');
      }
    }, { grant: REMOTE_DISPATCHER_GRANT });
  }
  // #4011: forward only. The registry sends it before any local lookup; that computer's Dispatcher runs its own
  // bound sleep_agent for the agent, under its own permission and Ask. There is no local sleep path here.
  registerGlobalTool('sleep_remote_agent', {
    description: 'Put an agent on another computer to sleep. That computer\'s Dispatcher uses its own connection to the agent, under its own permission and approval, as if it had called sleep_agent itself. Without force it refuses an agent that is mid-turn.',
    inputSchema: { type: 'object', properties: {
      machine: { type: 'string', description: 'The computer, from list_other_dispatchers.' },
      agent: { type: 'string', description: 'The agent\'s id or name on that computer.' },
      force: { type: 'boolean', description: 'Stop it even mid-turn; the turn in progress is lost. Default false.' },
      idempotency_key: REMOTE_MANAGEMENT_PROPERTIES.idempotency_key,
    }, required: ['machine', 'agent'] },
  }, async () => errorResult('This sleeps an agent on another computer. Locally, use that agent\'s own sleep_agent connection tool.'),
  { group: 'dispatcher', grant: 'called_tool' });
  // #4011: forward only, like sleep_remote_agent. That computer's Dispatcher runs its own bound preview_provider or
  // change_provider for the agent, under its own permission, Ask and disabled-tool switch. No local path here.
  for (const change of [false, true]) {
    registerGlobalTool(change ? 'change_remote_agent_provider' : 'preview_remote_agent_provider', {
      description: change
        ? 'Save the previewed CLI (and optional v2 model/effort) for a sleeping connected agent on another computer. That computer\'s Dispatcher uses its own connection to the agent, under its own permission and approval, as if it had called change_provider itself. Requires expectedState from preview_remote_agent_provider with the same options. Pass requireHandoff: true (or handoffId) to refuse the switch unless the remote agent wrote a verified move handoff. Optionally records move provenance (reason, resetsAt, handoffId) and queues the transcript for the next Chat wake by default. When the preview allows a move without context, ask the person to set View to Chat in the agent’s settings or explicitly choose to move without saved context. Never skip pending work. Never stops or wakes the agent.'
        : 'Preview a CLI change for a connected agent on another computer. That computer\'s Dispatcher uses its own connection to the agent, under its own permission and approval, as if it had called preview_provider itself, and returns an expectedState token for change_remote_agent_provider. Pass contractVersion: 2 (or optional target model/effort) for v2 managed instruction preparation and model/effort selection, and optional requireHandoff/handoffId to gate on a written move handoff. Sleep the agent first.',
      inputSchema: { type: 'object', properties: {
        machine: { type: 'string', description: 'The computer, from list_other_dispatchers.' },
        agent: { type: 'string', description: 'The agent\'s id or name on that computer.' },
        provider: { type: 'string' },
        ...(change && {
          expectedState: { type: 'string', description: 'From preview_remote_agent_provider for the same agent, provider and options.' },
          reason: { type: 'string', minLength: 1, maxLength: 128, description: 'Optional short reason for the move (for example quota_exhausted, manual, move_back).' },
          resetsAt: { type: 'string', format: 'date-time', maxLength: 64, description: 'Optional ISO-8601 timestamp when the previous provider quota resets, enabling optional move-back.' },
          bootstrap: { type: 'boolean', description: 'Include a bounded transcript on the next Chat wake. Defaults to true for Chat moves. For Terminal, use withoutContext on preview and change.' },
        }),
        contractVersion: { type: 'number', minimum: 2, maximum: 2, description: 'Pass 2 to opt into v2 provider control (managed instruction preparation on macOS/Linux and v2 receipt). Automatically enabled when model or effort is provided.' },
        model: { anyOf: [{ type: 'string', minLength: 1, maxLength: 256 }, { type: 'null' }], description: 'Optional target model id from list_models (not "default"), or null for provider default. Enables v2 provider control.' },
        effort: { anyOf: [{ type: 'string', minLength: 1, maxLength: 64 }, { type: 'null' }], description: 'Optional target reasoning effort from list_models, or null for provider default. Enables v2 provider control.' },
        withoutContext: { type: 'boolean', description: 'For a Terminal destination only, set this to true on both preview and change after the person chooses to move without saved context. Do not combine with a required handoff or bootstrap: true. Never retry a blocked move automatically.' },
        requireHandoff: { type: 'boolean', description: 'When true, blocks with move_handoff_missing unless the remote agent has a verified move handoff on disk.' },
        handoffId: { type: 'string', minLength: 1, maxLength: 128, description: 'Optional specific handoffId to require and bind into expectedState.' },
        idempotency_key: REMOTE_MANAGEMENT_PROPERTIES.idempotency_key,
      }, required: ['machine', 'agent', 'provider', ...(change ? ['expectedState'] : [])] },
    }, async () => errorResult(`This works on another computer. Locally, use that agent's own ${change ? 'change_provider' : 'preview_provider'} connection tool.`),
    { group: 'dispatcher', grant: 'called_tool' });
  }
  registerGlobalTool('offer_handoff_to_remote_dispatcher', {
    description: 'Offer a Handoff agreement to the Dispatcher on a named computer. Uses offer_handoff with its normal permissions and Ask first approval. Never auto-accepts or creates a federated work request. Read get_handoff for its own agreement lifecycle.',
    inputSchema: { type: 'object', properties: { machine: { type: 'string' }, task: { type: 'string' }, brief: { type: 'string' }, mode: { type: 'string', enum: ['branch', 'worktree'] }, manifest: { type: 'object' } }, required: ['machine', 'task', 'brief', 'mode'] },
  }, async (agentId, args) => {
    try {
      const peer = resolveRemoteDispatcher(args.machine);
      // The inner call owns and consumes its exact Ask approval scope. Do not call the host directly.
      return await callTool(agentId, 'offer_handoff', { to: `machine:${peer.machineId}`, task: args.task, brief: args.brief, mode: args.mode, ...(args.manifest !== undefined && { manifest: args.manifest }) });
    } catch (err) {
      // telemetry-exempt: returned as an isError tool result, which the bridge records as a tool_error clubhouse.mcp.tool_call span
      return errorResult(err instanceof Error ? err.message : 'The Handoff target is unavailable.');
    }
  }, { group: 'handoffs', grant: 'called_tool' });
}
