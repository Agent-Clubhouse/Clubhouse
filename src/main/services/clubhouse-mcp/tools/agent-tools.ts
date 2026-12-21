import { activateLocalCausalInput, localOutputInputs } from '../../dispatcher-federation-local-work';
import { captureKnownFederationTurnInputs, prepareFederationInputs } from '../../dispatcher-federation-context';
import { LogRedactor } from '../../../../shared/log-redaction';
import { federationMessageDirection } from '../../dispatcher-federation-policy';
import { dispatcherProviderControl } from '../../dispatcher-provider-control';
import { MobileControlError } from '../../mobile-control';
import { captureRecipientDispatcherControl } from '../../annex-recipient-control';
/**
 * Agent-to-Agent MCP Tools — allows linked agents to communicate.
 */

import * as path from 'path';
import { storeMessageFile, startMessageFileCleanup } from './message-file-store';
import { buildToolName, callTool, canCallWake, keepsFirstToolList, prefersCallWireTool, registerGlobalTool } from '../tool-registry';
import { mcpAdapter } from '../mcp-adapter';
import { bindingManager } from '../binding-manager';
import { isTrackedDispatcher } from '../dispatcher-gate';
import { agentRegistry } from '../../agent-registry';
import { captureControllerPublication, captureRemoteCallAdmission, captureHeldMessageInput, currentRemoteCaller, type AgentToolRunResult } from '../../annex-agent-calls';
import { prepareDirectRemoteWireInput } from '../../remote-turn-provenance';
import { isSubmitUnconfirmedError } from '../../agent-runtime/submit-unconfirmed';
import type { McpToolResult } from '../types';
import { appLog } from '../../log-service';
import { requireString, optionalString, numberWithDefault } from './validation';
import { getAgentRuntime } from '../../agent-runtime';
import { deliverToAgent } from '../../deliver-to-agent';
import { chatEventsToText } from '../../agent-runtime/chat-text';
import { summarizePendingPermissions, summarizePendingQuestions } from '../../agent-runtime/pending-interaction-summary';
import { pendingInteractions } from '../../mobile-control';
import { writeLineThenEnter } from '../../agent-runtime/pty-input';
import { DEFAULT_PASTE_TIMING } from '../../agent-runtime/pty-runtime';
import { isAgentStoppingError } from '../../agent-runtime/agent-stopping';
import { getProvider } from '../../../orchestrators';
import { agentInputReadiness, sleepAgent, wakeWiredAgent } from './agent-lifecycle';
import { deliverToDispatcher, isDispatcherTarget, sleepingDispatcherHint, wakeDispatcher } from './dispatcher-delivery';
import { dispatcherDisplayName, isDispatcherAgentId, isDispatcherEnabled } from '../../dispatcher/dispatcher-service';
import { noteAgentReached } from '../../dispatcher/dispatcher-requests';
import type { RoutedMessagePart, RuntimeSendResult } from '../../../../shared/chat';

// PTY input helpers moved to agent-runtime/pty-input; re-exported for existing importers.
export { sleep, writeChunkedBracketedPaste, waitForBufferQuiescence, submitAfterPaste } from '../../agent-runtime/pty-input';

/** The Dispatcher messaged or woke an agent: that agent's news is for the request it is working on (#3204). */
function noteDispatcherReached(callerId: string, targetId: string): void {
  if (isDispatcherAgentId(callerId)) noteAgentReached(targetId);
}

// ── Sender label ────────────────────────────────────────────────────────────

/**
 * The `[FROM:...]` label of a sent message: `<name>@<project>`, or just the
 * name when the binding has no project. The Dispatcher lives in no project:
 * its bindings carry the orchestrator's project only for tool naming (#2548).
 */
export function buildSenderLabel(agentId: string, senderName: string, projectName?: string): string {
  if (!projectName || isTrackedDispatcher(agentId) || isDispatcherAgentId(agentId)) return senderName;
  return `${senderName}@${projectName}`;
}

/**
 * Who a message or file is from, as the target reads it, and the target's
 * name for the sender's answer. A caller on another machine has no binding
 * here: its machine said who it is (#3064), and the label names that machine.
 */
function senderOf(agentId: string, targetId: string): { senderName: string; senderLabel: string; targetName: string } {
  const sourceBinding = bindingManager.getBindingsForAgent(agentId).find(b => b.targetId === targetId);
  const remote = currentRemoteCaller();
  const senderName = remote ? `${remote.name} on ${remote.machineName}`
    : isDispatcherAgentId(agentId) ? dispatcherDisplayName() : sourceBinding?.agentName || agentId;
  const senderLabel = remote
    ? (remote.projectName ? `${remote.name}@${remote.projectName} on ${remote.machineName}` : senderName)
    : buildSenderLabel(agentId, senderName, sourceBinding?.projectName);
  const targetName = isDispatcherAgentId(targetId) ? dispatcherDisplayName() : sourceBinding?.targetName || remote?.targetName || targetId;
  return { senderName, senderLabel, targetName };
}

/**
 * A message as the target receives it: tagged with its task and sender, and
 * with reply instructions when the target has a wire back to the sender.
 */
function buildTaggedMessage(agentId: string, targetId: string, message: string, taskId: string): { text: string; routed: RoutedMessagePart[]; senderLabel: string; targetName: string; isBidirectional: boolean } {
  const { senderName, senderLabel, targetName } = senderOf(agentId, targetId);

  // Check if the target has a reverse binding back to the caller
  const reverseBinding = bindingManager.getBindingsForAgent(targetId).find(b => b.targetId === agentId);

  let text = `[TASK:${taskId}] [FROM:${senderLabel}] ${message}`;

  // If bidirectional, append reply instructions so the target knows how to respond
  if (reverseBinding) {
    if (prefersCallWireTool(targetId)) {
      // CLIs such as Antigravity leave per-connection wire tools (clubhouse__*)
      // disabled while enabling call_wire_tool, so direct replies straight to
      // call_wire_tool instead of naming a tool that fails on first call (#5887).
      text += `\n\n---\nReply to ${senderName} via tool "call_wire_tool" with target="${agentId}", tool="send_message", and arguments={"message": "...", "task_id": "${taskId}"}. ` +
        `Prefix your response with TASK_RESULT:${taskId}.`;
    } else {
      const replyToolName = buildToolName(reverseBinding, 'send_message');
      // A CLI with a fixed tool list doesn't have this tool if the wire is newer than its session.
      const fallback = keepsFirstToolList(targetId)
        ? `If you don't have that tool, use call_wire_tool with target="${agentId}" and tool="send_message". `
        : '';
      text += `\n\n---\nReply to ${senderName} via tool "${replyToolName}" with task_id="${taskId}". ${fallback}` +
        `Prefix your response with TASK_RESULT:${taskId}.`;
    }
  }
  const remote = currentRemoteCaller();
  if (remote && isDispatcherTarget(targetId)) text += `\n\n[REMOTE NEWS:${remote.deliveryId}] If this input causes a federated call, caused_by may select this id. Omitting linkage still inherits this turn's remote causation.`;
  const routed = [{ sender: { agentId, name: senderName }, text: message }];
  return { text, routed, senderLabel, targetName, isBidirectional: !!reverseBinding };
}

/** The error for a tool that needs the target awake. The Dispatcher wakes targets itself. */
function sleepingError(agentId: string, targetId: string, action: string, input = false): McpToolResult {
  if (currentRemoteCaller() && input) {
    if (agentInputReadiness(targetId) !== 'sleeping') return remoteNotReady();
    return remoteSleepingRefusal(targetId);
  }
  // Only a caller that has wake_agent on this wire is pointed at it (#3215).
  const hint = canCallWake(agentId, targetId) ? `Call its wake_agent tool before ${action}.` : `Start it from Clubhouse before ${action}.`;
  return remoteDelivery({ content: [{ type: 'text', text: `Agent ${targetId} is sleeping. ${hint}` }], isError: true }, 'retry_later', 'sleeping');
}

function remoteSleepingRefusal(targetId: string): AgentToolRunResult {
  return remoteDelivery({ content: [{ type: 'text', text: `Agent ${targetId} is sleeping. Wake it first using an available wake_agent tool or Clubhouse, then send new work with a new idempotency_key. Input was not accepted and this delivery will not retry.` }], isError: true }, 'refused', 'target_sleeping');
}

function remoteNotReady(): AgentToolRunResult {
  return remoteDelivery({ content: [{ type: 'text', text: 'The target is busy, starting, stopping or temporarily unavailable for input. Input was not accepted; this delivery will retry later.' }], isError: true }, 'retry_later', 'target_not_ready');
}

function remoteDelivery(result: McpToolResult, state: NonNullable<AgentToolRunResult['annexDelivery']>['state'], reason?: string): AgentToolRunResult {
  return currentRemoteCaller() ? { ...result, annexDelivery: { state, ...(reason && { reason }) } } : result;
}

const RESTART_DELIVERY_UNKNOWN = "Delivery unknown. Clubhouse was restarting the agent and can't tell whether it got this message. It won't be resent automatically. Check the agent before sending it again.";
function isRestartDeliveryUnknownError(error: unknown): boolean {
  return (error as { code?: unknown })?.code === 'chat_input_outcome_unknown';
}
function isUncertainDeliveryError(error: unknown): boolean {
  return isSubmitUnconfirmedError(error) || isRestartDeliveryUnknownError(error);
}
function restartDeliveryUnknown(error: unknown): AgentToolRunResult | undefined {
  if (!isRestartDeliveryUnknownError(error)) return;
  const message = RESTART_DELIVERY_UNKNOWN + ((error as { preservedQueueRemovalFailed?: boolean }).preservedQueueRemovalFailed ? ' The saved waiting messages could not be updated. Do not wake this agent again until the storage error is fixed.' : '');
  return remoteDelivery({ content: [{ type: 'text', text: message }], isError: true }, 'indeterminate', 'runtime_restarted');
}

/** Messages can queue in structured runtimes; files still need idle input and fresh private files. */
function remoteInputPreflight(targetId: string, receiverWake = false, queueNews = false): AgentToolRunResult | undefined {
  if (!currentRemoteCaller()) return undefined;
  const runtime = getAgentRuntime(targetId);
  if (receiverWake && !runtime && !agentRegistry.get(targetId)) return undefined;
  if (!receiverWake) {
    const readiness = agentInputReadiness(targetId);
    if (readiness === 'sleeping') return remoteSleepingRefusal(targetId);
    if (readiness !== 'running') return remoteNotReady();
  }
  const chatNotReady = runtime?.kind === 'chat' && (queueNews
    ? !['idle', 'running', 'waiting_permission', 'waiting_input'].includes(runtime.getState())
    : runtime.getState() !== 'idle' || runtime.hasPendingWork?.());
  if (!runtime || chatNotReady) {
    return remoteNotReady();
  }
  return undefined;
}

function remoteInputReceipt(result: McpToolResult, sent?: RuntimeSendResult, queueNews = false): AgentToolRunResult {
  if (!currentRemoteCaller()) return result;
  if (sent?.delivery === 'queued' && !queueNews) {
    return remoteDelivery({ content: [{ type: 'text', text: 'Input was queued by the receiving runtime during a readiness race. Delivery is indeterminate; it will not be automatically resent. Inspect the target before sending new work.' }], isError: true }, 'indeterminate', 'runtime_queued');
  }
  if (sent?.delivery === 'queued') {
    return remoteDelivery({ ...result, content: [...result.content, { type: 'text', text: 'Runtime accepted (queued). Processing is unconfirmed; a crash may lose this volatile queue. Retry only with the same call id.' }] }, 'delivered', 'runtime_queued');
  }
  return remoteDelivery(result, 'delivered');
}

// ── File-backed message helpers ─────────────────────────────────────────────

/** Write content privately. The task id is retained only for API compatibility. */
export async function writeMessageFile(_taskId: string, content: string): Promise<string> {
  return storeMessageFile(content);
}

/** Register all agent-to-agent tool templates. */
export function registerAgentTools(): void {
  startMessageFileCleanup();
  for (const change of [false, true]) {
    mcpAdapter.registerMcpCommand({
      id: change ? 'agent.changeProvider' : 'agent.previewProvider', category: 'agent',
      label: change ? 'Change Provider' : 'Preview Provider',
      mcp: { targetKind: 'agent', nameSuffix: change ? 'change_provider' : 'preview_provider', group: 'dispatcher', grant: { actions: ['agent.configure'], target: 'bound' } },
      description: change
        ? 'Save the previewed provider (and optional v2 model/effort) for this sleeping connected agent. Requires expectedState from preview_provider with the same options. With contractVersion: 2 (or model/effort), supports all managed durable agents (terminal or chat, with or without managed skills) across all supported CLI providers on supported platforms: prepares a missing managed target instruction file for the read-only Codex terminal lane and delivers managed instructions, skills, and MCPs on wake otherwise. Pass requireHandoff: true (or a specific handoffId) to refuse the switch unless the agent wrote a verified move handoff to disk via write_move_handoff. Records move provenance (previousProvider, reason, optional resetsAt, optional handoffId) and queues the move handoff and deterministic transcript bootstrap for the next wake by default. Never stops, wakes, or resumes across providers. Old sessions remain in history.'
        : 'Preview a provider change for this connected agent: active versus saved provider, local CLI availability, instruction compatibility, reset settings, any existing move provenance, moveHandoff status on disk, and an expectedState token. Pass contractVersion: 2 (or optional target model/effort) for v2 managed transitions across all supported CLI providers (terminal or chat, with or without managed skills) and catalog-validated model/effort selection. Pass requireHandoff: true (or a specific handoffId) to block with move_handoff_missing until the agent writes a verified handoff via write_move_handoff. Sleep separately first; unavailable or incompatible targets are blocked.',
      inputSchema: { type: 'object', additionalProperties: false,
        properties: {
          provider: { type: 'string', description: 'Target CLI provider id.' },
          ...(change ? {
            expectedState: { type: 'string', description: 'From preview_provider for the same target and options.' },
            reason: { type: 'string', minLength: 1, maxLength: 128, description: 'Optional short reason for the move (for example quota_exhausted, manual, move_back). Stored in move provenance and audit.' },
            resetsAt: { type: 'string', format: 'date-time', maxLength: 64, description: 'Optional ISO-8601 timestamp when the previous provider quota resets, enabling optional move-back.' },
            bootstrap: { type: 'boolean', description: 'Whether to deliver a bounded, deterministic transcript bootstrap on the next wake under the new provider. Defaults to true on cross-provider moves.' },
          } : {}),
          contractVersion: { type: 'number', minimum: 2, maximum: 2, description: 'Pass 2 to opt into v2 provider control (managed instruction preparation on macOS/Linux and v2 receipt). Automatically enabled when model or effort is provided.' },
          model: { anyOf: [{ type: 'string', minLength: 1, maxLength: 256 }, { type: 'null' }], description: 'Optional target model id from list_models (not "default"), or null for provider default. Enables v2 provider control.' },
          effort: { anyOf: [{ type: 'string', minLength: 1, maxLength: 64 }, { type: 'null' }], description: 'Optional target reasoning effort from list_models, or null for provider default. Enables v2 provider control.' },
          requireHandoff: { type: 'boolean', description: 'When true, blocks with move_handoff_missing unless the agent has a verified move handoff on disk written via write_move_handoff.' },
          handoffId: { type: 'string', minLength: 1, maxLength: 128, description: 'Optional specific handoffId from write_move_handoff to require and bind into expectedState.' },
        },
        required: change ? ['provider', 'expectedState'] : ['provider'] },
      handler: async (targetId, callerId, args) => {
        try {
          const recipient = captureRecipientDispatcherControl(callerId, targetId, change ? 'change_provider' : 'preview_provider', args);
          const result = recipient ? await dispatcherProviderControl(callerId, targetId, change, args, recipient)
            : await dispatcherProviderControl(callerId, targetId, change, args);
          return { content: [{ type: 'text', text: JSON.stringify(result) }] };
        }
        catch (err) {
          const extra = err instanceof MobileControlError ? err.extra : undefined;
          return { content: [{ type: 'text', text: JSON.stringify({
            status: 'blocked',
            code: (err as { code?: string }).code ?? 'provider_control_failed',
            ...(extra?.transition !== undefined && { transition: extra.transition }),
            ...(extra?.managedPlatform !== undefined && { managedPlatform: extra.managedPlatform }),
          }) }], isError: true };
        }
      },
    });
  }

  // clubhouse__<project>_<name>_<hash>__send_message
  mcpAdapter.registerMcpCommand({
    id: 'agent.sendMessage',
    category: 'agent',
    label: 'Send Message',
    mcp: { targetKind: 'agent', nameSuffix: 'send_message', grant: { actions: ['agent.message'], target: 'bound' } },
    description:
      'Send a message to the connected agent. The message is injected as input to the agent and submitted.\n\n' +
      'IMPORTANT — this is asynchronous. The target agent will process the message on its own timeline ' +
      'and may be in the middle of other work. There is no inline response.\n\n' +
      'Your identity (name and project) is automatically included in the message so the target ' +
      'knows who sent the request. If the connection is bidirectional, reply instructions ' +
      '(including the exact tool name to respond back) are also appended automatically.\n\n' +
      'To get a response:\n' +
      '1. Include a task_id so the target can tag its reply (e.g. "TASK_RESULT:<task_id>: …").\n' +
      '2. If BIDIRECTIONAL: the target agent can send_message back to you directly with the task_id. ' +
      'Reply instructions are included in the message automatically.\n' +
      '3. If UNIDIRECTIONAL: poll read_output and search for your task_id marker. Output may contain ' +
      'unrelated content — filter by the marker. Allow time for the agent to process.\n\n' +
      'Use check_connectivity to determine the connection direction if unsure.\n\n' +
      'A sleeping Dispatcher is woken to take the message, if you have permission to wake it.',
    inputSchema: {
      type: 'object',
      properties: {
        message: {
          type: 'string',
          description: 'The message to send to the agent.',
        },
        task_id: {
          type: 'string',
          description:
            'Optional correlation ID. If provided, the message is prefixed with [TASK:<task_id>] ' +
            'so the target agent knows to tag its response with TASK_RESULT:<task_id>. ' +
            'If omitted, one is auto-generated and returned.',
        },
        caused_by: {
          type: 'string', description: 'For Dispatcher federation: select an incoming request/news/reply id delivered into this turn. Omission still inherits this turn’s remote causation.',
        },
        idempotency_key: {
          type: 'string',
          description: 'For cross-machine delivery: a stable key (up to 200 characters). Retry the exact same content with the same key; task_id is the fallback key. Receipts confirm runtime acceptance, not model execution.',
        },
        force_submit: {
          type: 'boolean',
          description:
            'Whether to send a delayed Enter keystroke after the message to force submission. ' +
            'Defaults to true. Set to false to inject text into the agent\'s input without submitting ' +
            '(useful for building up multi-part inputs).',
        },
      },
      required: ['message'],
    },
    handler: async (targetId, agentId, args): Promise<McpToolResult> => {
      const message = requireString(args, 'message');
      if (!message) {
        return { content: [{ type: 'text', text: 'Missing required argument: message' }], isError: true };
      }

      const taskId = optionalString(args, 'task_id') || `t_${Date.now().toString(36)}`;
      const forceSubmit = args.force_submit !== false; // default true

      const submitNote = forceSubmit ? '' : ' (force_submit=false, message injected without submitting)';
      const sentText = (targetName: string, isBidirectional: boolean, woke = false) => {
        const wokeNote = woke ? ` ${targetName} was asleep and was woken to take it.` : '';
        if (currentRemoteCaller()) return `Delivered to ${targetName}. A reply comes back as a message from ${targetName} if it answers. task_id=${taskId}.${wokeNote}${submitNote}`;
        return isBidirectional
          ? `Message sent to ${targetName}. task_id=${taskId}. ` +
            `Bidirectional — ${targetName} can reply directly via send_message.${wokeNote}${submitNote}`
          : `Message sent to ${targetName}. task_id=${taskId} — ` +
            `poll read_output for TASK_RESULT:${taskId}.${wokeNote}${submitNote}`;
      };
      const remote = currentRemoteCaller();
      const publication = remote?.machineId ? captureControllerPublication(remote.machineId) : undefined;
      const receiverAdmission = () => !!publication?.current() && isDispatcherEnabled() && !!remote && !!federationMessageDirection(
        { agentId: remote.agentId, machineId: remote.machineId }, { agentId: targetId },
      );
      const receiverWake = isDispatcherTarget(targetId) && !!remote && !!federationMessageDirection(
        { agentId: remote.agentId, machineId: remote.machineId }, { agentId: targetId },
      );
      const notReady = remoteInputPreflight(targetId, receiverWake, true);
      if (notReady) return notReady;

      // The Dispatcher, asleep or awake: a sleeping one is woken to take the message (#3037).
      if (isDispatcherTarget(targetId)) {
        const tagged = buildTaggedMessage(agentId, targetId, message, taskId);
        // The call as the user would approve it, if waking asks first.
        const binding = bindingManager.getBindingsForAgent(agentId).find(b => b.targetId === targetId);
        const toolName = binding ? buildToolName(binding, 'send_message') : 'send_message';
        const remoteTurn = remote ? prepareDirectRemoteWireInput(targetId, 'queued') : undefined;
        try {
          const delivery = await deliverToDispatcher({
            senderId: agentId, targetId, targetName: tagged.targetName, text: tagged.text, routed: tagged.routed,
            ...(receiverWake && { wakeAsReceiver: true, queueRemoteNews: true, admission: receiverAdmission }),
            taskId, submit: forceSubmit, toolName, args,
          });
          if (delivery.delivered === false) {
            remoteTurn?.notSubmitted();
            const failure = { content: [{ type: 'text' as const, text: delivery.text }], isError: true };
            return receiverWake && !receiverAdmission() ? remoteDelivery(failure, 'refused', 'authorization_revoked') : failure;
          }
          remoteTurn?.accepted(delivery.delivery ?? 'prompt');
          return remoteInputReceipt({ content: [{ type: 'text', text: sentText(tagged.targetName, tagged.isBidirectional, delivery.woke) }] }, delivery.delivery ? { delivery: delivery.delivery } : undefined, true);
        } catch (err) {
          if (isUncertainDeliveryError(err)) remoteTurn?.accepted('prompt');
          else remoteTurn?.notSubmitted();
          const unknown = restartDeliveryUnknown(err);
          if (unknown) return unknown;
          // telemetry-exempt: logged, and the error reaches the sender as the tool result
          if (isAgentStoppingError(err)) {
            return { content: [{ type: 'text', text: `${tagged.targetName} is shutting down, so the message was not delivered. Try again in a moment.` }], isError: true };
          }
          appLog('core:mcp', 'error', 'Failed to send message to the Dispatcher', {
            meta: { sourceAgent: agentId, targetAgent: targetId, error: new LogRedactor([], [message]).text(err instanceof Error ? err.message : String(err)) },
          });
          return { content: [{ type: 'text', text: `Failed to send message: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
        }
      }

      const reg = agentRegistry.get(targetId);
      if (!reg) {
        appLog('core:mcp', 'warn', 'send_message: target agent not found in registry', {
          meta: { sourceAgent: agentId, targetAgent: targetId },
        });
        return sleepingError(agentId, targetId, 'sending messages', true);
      }

      const { text: taggedMessage, routed, senderLabel, targetName, isBidirectional } = buildTaggedMessage(agentId, targetId, message, taskId);

      appLog('core:mcp', 'info', 'send_message: target resolved', {
        meta: { sourceAgent: agentId, targetAgent: targetId, runtime: reg.runtime, taskId, senderLabel, isBidirectional },
      });

      try {
        const runtime = getAgentRuntime(targetId);
        if (!runtime) {
          return { content: [{ type: 'text', text: `Agent runtime "${reg.runtime}" does not support input` }], isError: true };
        }
        appLog('core:mcp', 'info', 'send_message: delivering', {
          meta: { targetAgent: targetId, taskId, runtime: runtime.kind, forceSubmit, messageLength: taggedMessage.length },
        });
        const beforeInput = remote ? captureHeldMessageInput(targetId, args) : undefined;
        const remoteTurn = remote ? prepareDirectRemoteWireInput(targetId, 'queued') : undefined;
        let sent: RuntimeSendResult;
        try {
          const outcome = await deliverToAgent(runtime, taggedMessage, {
            asleep: 'refuse', busy: 'send',
            options: { source: 'mcp', taskId, submit: forceSubmit, routed, ...(remote && { delivery: 'queued' }) },
            ...(beforeInput && { beforeInput }),
          });
          if (outcome.outcome !== 'sent') {
            remoteTurn?.notSubmitted();
            if (outcome.outcome === 'stopping') {
              appLog('core:mcp', 'info', 'send_message: target is shutting down', { meta: { sourceAgent: agentId, targetAgent: targetId, taskId } });
              return { content: [{ type: 'text', text: `${targetName} is shutting down, so the message was not delivered.` }], isError: true };
            }
            return sleepingError(agentId, targetId, 'sending messages', true);
          }
          sent = outcome.result;
          remoteTurn?.accepted(sent?.delivery ?? 'prompt');
        } catch (err) {
          if (isUncertainDeliveryError(err)) remoteTurn?.accepted('prompt');
          else remoteTurn?.notSubmitted();
          throw err;
        }
        noteDispatcherReached(agentId, targetId);

        return remoteInputReceipt({ content: [{ type: 'text', text: sentText(targetName, isBidirectional) }] }, sent, true);
      } catch (err) {
        const unknown = restartDeliveryUnknown(err);
        if (unknown) return unknown;
        if (isAgentStoppingError(err)) {
          appLog('core:mcp', 'info', 'send_message: target is shutting down', { meta: { sourceAgent: agentId, targetAgent: targetId, taskId } });
          return { content: [{ type: 'text', text: `${targetName} is shutting down, so the message was not delivered.` }], isError: true };
        }
        appLog('core:mcp', 'error', 'Failed to send message to agent', {
          meta: { sourceAgent: agentId, targetAgent: targetId, error: new LogRedactor([], [message]).text(err instanceof Error ? err.message : String(err)) },
        });
        return { content: [{ type: 'text', text: `Failed to send message: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
      }
    },
  });

  // clubhouse__<project>_<name>_<hash>__get_status
  mcpAdapter.registerMcpCommand({
    id: 'agent.getStatus',
    category: 'agent',
    label: 'Get Agent Status',
    mcp: { targetKind: 'agent', nameSuffix: 'get_status', grant: { actions: ['agent.read'], target: 'bound' } },
    description:
        'Get the current status of the connected agent. For a running agent, turnState says what ' +
        'its turn is doing: idle, running (mid-turn), starting, waiting_permission, waiting_input, ' +
        'error or unknown. Treat unknown as possibly still working: an agent in the Terminal view ' +
        'reports only what its CLI\'s hooks and screen show.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    handler: async (targetId, agentId, _args): Promise<McpToolResult> => {
      const reg = agentRegistry.get(targetId);
      const running = !!reg;

      const status: Record<string, unknown> = {
        status: running ? 'running' : 'sleeping',
        running,
        runtime: reg?.runtime || null,
        message: running
          ? 'Agent is running and available for interaction.'
          // A message wakes a sleeping Dispatcher (#3037).
          : isDispatcherTarget(targetId)
            ? sleepingDispatcherHint(agentId)
            : canCallWake(agentId, targetId)
            ? 'Agent is sleeping. Call its wake_agent tool to start it.'
            : 'Agent is sleeping. Start it from Clubhouse or a group project wake_agent tool.',
      };

      let pendingQuestionCount: number | undefined;
      let pendingPermissionCount: number | undefined;
      let queuedMessageCount: number | undefined;

      if (running) {
        const runtime = getAgentRuntime(targetId);
        const state = runtime?.getTurnState?.() ?? runtime?.getState() ?? 'unknown';
        // A registered agent with no live process is between states.
        const turnState = state === 'sleeping' ? 'unknown' : state;
        status.turnState = turnState;

        if (turnState === 'waiting_input' || turnState === 'waiting_permission') {
          let events: import('../../../../shared/chat').ChatEvent[] = [];
          if (runtime?.kind === 'chat' && typeof runtime.readTranscript === 'function') {
            try {
              const slice = await runtime.readTranscript();
              events = slice.events ?? [];
            } catch {
              // telemetry-exempt: status still resolves without transcript details
            }
          }
          const pending = pendingInteractions(events);
          const pendingQuestions = summarizePendingQuestions(pending.pendingQuestions);
          const pendingPermissions = summarizePendingPermissions(pending.pendingPermissions);
          status.pendingQuestions = pendingQuestions;
          status.pendingPermissions = pendingPermissions;
          pendingQuestionCount = pendingQuestions.length;
          pendingPermissionCount = pendingPermissions.length;
        }
        const pendingSnapshot = runtime?.kind === 'chat' ? runtime.getPendingSnapshot?.() : undefined;
        if (pendingSnapshot) {
          if (pendingSnapshot.pendingPermissionIds.length > 0) {
            status.pendingApprovalCount = pendingSnapshot.pendingPermissionIds.length;
            pendingPermissionCount ??= pendingSnapshot.pendingPermissionIds.length;
          }
          if (pendingSnapshot.pendingQuestionIds.length > 0) {
            status.pendingQuestionCount = pendingSnapshot.pendingQuestionIds.length;
            pendingQuestionCount ??= pendingSnapshot.pendingQuestionIds.length;
          }
          if (pendingSnapshot.queuedMessages.length > 0) {
            status.queuedMessages = pendingSnapshot.queuedMessages.length;
            queuedMessageCount = pendingSnapshot.queuedMessages.length;
          }
        }
      }

      appLog('core:mcp', 'info', 'get_status: resolved', {
        meta: {
          sourceAgent: agentId,
          targetAgent: targetId,
          status: status.status,
          running: status.running,
          runtime: status.runtime,
          ...(status.turnState !== undefined && { turnState: status.turnState }),
          ...(pendingQuestionCount !== undefined && { pendingQuestionCount }),
          ...(pendingPermissionCount !== undefined && { pendingPermissionCount }),
          ...(queuedMessageCount !== undefined && { queuedMessageCount }),
        },
      });

      return { content: [{ type: 'text', text: JSON.stringify(status, null, 2) }] };
    },
  });

  // clubhouse__<project>_<name>_<hash>__read_output
  mcpAdapter.registerMcpCommand({
    id: 'agent.readOutput',
    category: 'agent',
    label: 'Read Agent Output',
    mcp: { targetKind: 'agent', nameSuffix: 'read_output', grant: { actions: ['agent.read'], target: 'bound' } },
    description:
        'Read recent output from the connected agent.\n\n' +
        'Use this to poll for responses after send_message. The output is a raw terminal buffer ' +
        'and will contain ALL agent output — tool calls, reasoning, status messages, and any replies.\n\n' +
        'To find a specific response, search the output for the TASK_RESULT:<task_id> marker you ' +
        'requested in your send_message. The agent may not have responded yet — if you don\'t see ' +
        'the marker, wait and poll again. Typical response times range from seconds to minutes ' +
        'depending on task complexity.\n\n' +
        'Tip: start with fewer lines (50) and increase if needed. The buffer is circular so very ' +
        'old output may have been evicted.',
    inputSchema: {
      type: 'object',
      properties: {
        lines: {
          type: 'number',
          description: 'Number of lines to read (default 50, max 500).',
        },
      },
    },
    handler: async (targetId, agentId, args): Promise<McpToolResult> => {
      const reg = agentRegistry.get(targetId);
      if (!reg) {
        appLog('core:mcp', 'warn', 'read_output: target agent not found in registry', {
          meta: { sourceAgent: agentId, targetAgent: targetId },
        });
        return sleepingError(agentId, targetId, 'reading output');
      }

      let lines = numberWithDefault(args, 'lines', 50);
      lines = Math.min(lines, 500);

      try {
        const runtime = getAgentRuntime(targetId);
        if (!runtime) {
          return { content: [{ type: 'text', text: `Output reading not supported for runtime "${reg.runtime}"` }], isError: true };
        }
        const slice = await runtime.readTranscript({ tail: runtime.kind === 'chat' ? lines * 4 : lines });
        const text = slice.text ?? chatEventsToText(slice.events ?? [], lines);
        if (!text) {
          return { content: [{ type: 'text', text: 'No output available' }] };
        }
        const inputs = localOutputInputs(agentId, targetId);
        if (inputs.length) {
          const current = captureKnownFederationTurnInputs(agentId);
          const rollback = await activateLocalCausalInput(agentId, [...current(), ...inputs]);
          try {
            current();
            prepareFederationInputs(agentId, inputs, 'steer');
          } catch (error) { await rollback(); throw error; }
        }
        return { content: [{ type: 'text', text }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Failed to read output: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
      }
    },
  });

  // clubhouse__<project>_<name>_<hash>__check_connectivity
  mcpAdapter.registerMcpCommand({
    id: 'agent.checkConnectivity',
    category: 'agent',
    label: 'Check Connectivity',
    mcp: { targetKind: 'agent', nameSuffix: 'check_connectivity', grant: { actions: ['agent.read'], target: 'bound' } },
    description:
        'Check whether communication with the connected agent is bidirectional or unidirectional.\n\n' +
        'Returns a JSON object with:\n' +
        '- direction: "bidirectional" or "unidirectional"\n' +
        '- guidance: how to handle responses based on the direction\n\n' +
        'BIDIRECTIONAL means the target agent also has a connection back to you and can call send_message ' +
        'to deliver responses directly into your input. You can include a task_id and the target ' +
        'will send back a message tagged with TASK_RESULT:<task_id>.\n\n' +
        'UNIDIRECTIONAL means the target agent cannot send messages back to you. You must poll ' +
        'read_output to find responses. Always include a task_id in your send_message and instruct ' +
        'the target to output "TASK_RESULT:<task_id>: <response>" so you can locate it in the ' +
        'output buffer. The buffer contains all terminal output so filter carefully by the marker.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    handler: async (targetId, agentId, _args): Promise<McpToolResult> => {
      const reg = agentRegistry.get(targetId);
      if (!reg) {
        return sleepingError(agentId, targetId, 'checking connectivity');
      }

      // Check if the target has a binding back to the caller
      const reverseBindings = bindingManager.getBindingsForAgent(targetId);
      const reverseBinding = reverseBindings.find(b => b.targetId === agentId);
      const hasBidirectional = !!reverseBinding;

      const direction = hasBidirectional ? 'bidirectional' : 'unidirectional';

      const targetPrefersCallWireTool = hasBidirectional && prefersCallWireTool(targetId);
      let replyToolName: string | undefined;
      if (hasBidirectional && reverseBinding) {
        replyToolName = targetPrefersCallWireTool ? 'call_wire_tool' : buildToolName(reverseBinding, 'send_message');
      }

      const replyHint = targetPrefersCallWireTool
        ? ` The target should use tool "call_wire_tool" with target="${agentId}" and tool="send_message" to reply.`
        : replyToolName
          ? ` The target should use tool "${replyToolName}" to reply.`
          : '';

      const guidance = hasBidirectional
        ? `The target agent can send messages back to you directly via send_message. ` +
          `Include a task_id in your message and the target can respond with a message tagged ` +
          `TASK_RESULT:<task_id>. You may also poll read_output as a fallback.${replyHint}`
        : 'The target agent CANNOT send messages back to you. You must poll read_output to find responses. ' +
          'Always include a task_id and instruct the target to print "TASK_RESULT:<task_id>: <answer>" ' +
          'in its output. Poll read_output periodically and search for your task_id marker. ' +
          'Allow time — the agent may be busy with other work. Output may contain unrelated content.';

      appLog('core:mcp', 'info', 'check_connectivity: resolved', {
        meta: { sourceAgent: agentId, targetAgent: targetId, direction },
      });

      const result: Record<string, unknown> = { direction, target: targetId, guidance };
      if (replyToolName) {
        result.replyTool = replyToolName;
      }

      return {
        content: [{
          type: 'text',
          text: JSON.stringify(result, null, 2),
        }],
      };
    },
  });

  // clubhouse__<project>_<name>_<hash>__send_file
  mcpAdapter.registerMcpCommand({
    id: 'agent.sendFile',
    category: 'agent',
    label: 'Send File',
    mcp: { targetKind: 'agent', nameSuffix: 'send_file', grant: { actions: ['agent.message'], target: 'bound' } },
    description:
        'Send a message to the connected agent via a retained private file.\n\n' +
        'The message content is written to a private file on disk and the agent receives a ' +
        'single-line notification with the file path. The target agent reads the file with its ' +
        'normal file-reading tool.\n\n' +
        'Use this instead of send_message when:\n' +
        '- The message is very long or has complex formatting\n' +
        '- send_message paste injection is unreliable for the target CLI\n' +
        '- You want to send structured data (JSON, code, etc.) without terminal mangling\n\n' +
        'Deliveries are retained for 30 days within a 256 MiB budget; oldest files are removed first.',
    inputSchema: {
      type: 'object',
      properties: {
        content: {
          type: 'string',
          description: 'The content to write to the file and deliver to the agent.',
        },
        task_id: {
          type: 'string',
          description:
            'Optional correlation ID. Works the same as send_message task_id.',
        },
        caused_by: {
          type: 'string', description: 'For Dispatcher federation: select an incoming request/news/reply id delivered into this turn. Omission still inherits this turn’s remote causation.',
        },
        idempotency_key: {
          type: 'string',
          description: 'For cross-machine delivery: a stable key (up to 200 characters). Retry only the same content with the same key; task_id is the fallback key.',
        },
        filename: {
          type: 'string',
          description:
            'Optional filename hint (e.g. "plan.md", "data.json"). ' +
            'Kept in delivery metadata; Clubhouse generates the private storage name.',
        },
      },
      required: ['content'],
    },
    handler: async (targetId, agentId, args): Promise<McpToolResult> => {
      const content = requireString(args, 'content');
      if (!content) {
        return { content: [{ type: 'text', text: 'Missing required argument: content' }], isError: true };
      }

      const taskId = optionalString(args, 'task_id') || `t_${Date.now().toString(36)}`;
      const rawFilename = optionalString(args, 'filename') || 'message.md';
      const filename = path.basename(rawFilename);

      const reg = agentRegistry.get(targetId);
      const remote = currentRemoteCaller();
      const publication = remote?.machineId ? captureControllerPublication(remote.machineId) : undefined;
      const receiverAdmission = () => !!publication?.current() && isDispatcherEnabled() && !!remote && !!federationMessageDirection(
        { agentId: remote.agentId, machineId: remote.machineId }, { agentId: targetId });
      const receiverWake = isDispatcherTarget(targetId) && !!remote && receiverAdmission();
      if (!reg && !isDispatcherTarget(targetId)) {
        return sleepingError(agentId, targetId, 'sending files', true);
      }
      const notReady = remoteInputPreflight(targetId, receiverWake);
      if (notReady) return notReady;

      const { senderName, senderLabel, targetName } = senderOf(agentId, targetId);

      try {
        const filePath = await writeMessageFile(taskId, content);

        if (isDispatcherTarget(targetId)) {
          const tagged = buildTaggedMessage(agentId, targetId, `File delivered: ${filePath}. Filename hint: ${JSON.stringify(filename)}. Read this file for content from ${senderLabel}.`, taskId);
          const remoteTurn = remote ? prepareDirectRemoteWireInput(targetId, 'prompt') : undefined;
          let delivery: Awaited<ReturnType<typeof deliverToDispatcher>>;
          try {
            delivery = await deliverToDispatcher({ senderId: agentId, targetId, targetName, text: tagged.text, routed: tagged.routed,
              taskId, submit: true, toolName: 'send_file', args, ...(receiverWake && { wakeAsReceiver: true, admission: receiverAdmission }) });
          } catch (err) {
            if (isUncertainDeliveryError(err)) remoteTurn?.accepted('prompt');
            else remoteTurn?.notSubmitted();
            throw err;
          }
          if (delivery.delivered === false) {
            remoteTurn?.notSubmitted();
            return remoteDelivery({ content: [{ type: 'text', text: delivery.text }], isError: true },
              receiverWake && !receiverAdmission() ? 'refused' : 'retry_later', receiverWake && !receiverAdmission() ? 'authorization_revoked' : 'target_not_ready');
          }
          remoteTurn?.accepted(delivery.delivery ?? 'prompt');
          return remoteInputReceipt({ content: [{ type: 'text', text: `File delivered to ${targetName}. task_id=${taskId}, path=${filePath}` }] }, delivery.delivery ? { delivery: delivery.delivery } : undefined);
        }
        if (!reg) return sleepingError(agentId, targetId, 'sending files', true);

        appLog('core:mcp', 'info', 'send_file: file written', {
          meta: { sourceAgent: agentId, targetAgent: targetId, taskId, filePath, contentLength: content.length },
        });

        const runtime = getAgentRuntime(targetId);
        if (!runtime) {
          return { content: [{ type: 'text', text: `Agent runtime "${reg.runtime}" does not support input` }], isError: true };
        }
        const notice = `[TASK:${taskId}] [FROM:${senderLabel}] File delivered: ${filePath}. Filename hint: ${JSON.stringify(filename)}. Read this file for content from ${senderLabel}.`;
        let sent: RuntimeSendResult | undefined;
        const remoteTurn = remote ? prepareDirectRemoteWireInput(targetId, 'prompt') : undefined;
        try {
          if (runtime.kind === 'pty') {
            // Terminals keep the single fixed-delay Enter this tool has always sent.
            const timing = getProvider(reg.orchestrator)?.getPasteSubmitTiming() ?? DEFAULT_PASTE_TIMING;
            await writeLineThenEnter(targetId, notice, timing.initialDelayMs);
            remoteTurn?.accepted('prompt');
          } else {
            const outcome = await deliverToAgent(runtime, notice, {
              asleep: 'refuse', busy: 'send',
              options: { source: 'mcp', taskId,
                routed: [{ sender: { agentId, name: senderName }, text: `File delivered: ${filePath}` }],
              },
            });
            if (outcome.outcome !== 'sent') {
              remoteTurn?.notSubmitted();
              if (outcome.outcome === 'stopping') {
                appLog('core:mcp', 'info', 'send_file: target is shutting down', { meta: { sourceAgent: agentId, targetAgent: targetId, taskId } });
                return { content: [{ type: 'text', text: `${targetName} is shutting down, so the file notice was not delivered.` }], isError: true };
              }
              return sleepingError(agentId, targetId, 'sending files', true);
            }
            sent = outcome.result;
            remoteTurn?.accepted(sent?.delivery ?? 'prompt');
          }
        } catch (err) {
          if (isUncertainDeliveryError(err)) remoteTurn?.accepted('prompt');
          else remoteTurn?.notSubmitted();
          throw err;
        }

        return remoteInputReceipt({
          content: [{
            type: 'text',
            text: `File delivered to ${targetName}. task_id=${taskId}, path=${filePath}`,
          }],
        }, sent);
      } catch (err) {
        const unknown = restartDeliveryUnknown(err);
        if (unknown) return unknown;
        if (isAgentStoppingError(err)) {
          appLog('core:mcp', 'info', 'send_file: target is shutting down', { meta: { sourceAgent: agentId, targetAgent: targetId, taskId } });
          return { content: [{ type: 'text', text: `${targetName} is shutting down, so the file notice was not delivered.` }], isError: true };
        }
        appLog('core:mcp', 'error', 'send_file failed', {
          meta: { sourceAgent: agentId, targetAgent: targetId, error: err instanceof Error ? err.message : String(err) },
        });
        return { content: [{ type: 'text', text: `Failed to send file: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
      }
    },
  });

  // clubhouse__<project>_<name>_<hash>__clear_agent
  mcpAdapter.registerMcpCommand({
    id: 'agent.clearAgent',
    category: 'agent',
    label: 'Clear Agent Context',
    mcp: { targetKind: 'agent', nameSuffix: 'clear_agent', grant: { actions: ['agent.reset'], target: 'bound' } },
    description:
        'Send a /clear command to the connected agent, clearing its conversation context.\n\n' +
        'Injects /clear directly into the agent\'s CLI. Use this when the agent\'s context ' +
        'is bloated or stale and a fresh slate would improve its performance.\n\n' +
        'The agent must be running. Use get_status to check first.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    handler: async (targetId, agentId, _args): Promise<McpToolResult> => {
      const reg = agentRegistry.get(targetId);
      if (!reg) {
        return sleepingError(agentId, targetId, 'clearing context');
      }

      try {
        const runtime = getAgentRuntime(targetId);
        if (!runtime) {
          return { content: [{ type: 'text', text: `Agent runtime "${reg.runtime}" does not support /clear` }], isError: true };
        }
        await runtime.clearContext();

        appLog('core:mcp', 'info', 'clear_agent: /clear sent', { meta: { sourceAgent: agentId, targetAgent: targetId } });
        return { content: [{ type: 'text', text: `Sent /clear to agent ${targetId}.` }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Failed to send /clear: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
      }
    },
  });

  // clubhouse__<project>_<name>_<hash>__compact_agent
  mcpAdapter.registerMcpCommand({
    id: 'agent.compactAgent',
    category: 'agent',
    label: 'Compact Agent Context',
    mcp: { targetKind: 'agent', nameSuffix: 'compact_agent', grant: { actions: ['agent.reset'], target: 'bound' } },
    description:
        'Send a /compact command to the connected agent, compacting its conversation context.\n\n' +
        'Injects /compact directly into the agent\'s CLI. Use this when the agent\'s context ' +
        'is large and you want it summarized without losing continuity.\n\n' +
        'The agent must be running. Use get_status to check first.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    handler: async (targetId, agentId, _args): Promise<McpToolResult> => {
      const reg = agentRegistry.get(targetId);
      if (!reg) {
        return sleepingError(agentId, targetId, 'compacting context');
      }

      try {
        const runtime = getAgentRuntime(targetId);
        if (!runtime) {
          return { content: [{ type: 'text', text: `Agent runtime "${reg.runtime}" does not support /compact` }], isError: true };
        }
        await runtime.compact();

        appLog('core:mcp', 'info', 'compact_agent: /compact sent', { meta: { sourceAgent: agentId, targetAgent: targetId } });
        return { content: [{ type: 'text', text: `Sent /compact to agent ${targetId}.` }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Failed to send /compact: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
      }
    },
  });

  // clubhouse__<project>_<name>_<hash>__wake_agent
  mcpAdapter.registerMcpCommand({
    id: 'agent.wakeAgent',
    category: 'agent',
    label: 'Wake Agent',
    mcp: { targetKind: 'agent', nameSuffix: 'wake_agent', grant: [{ actions: ['agent.wake'], target: 'bound' }, { actions: ['agent.message'], target: 'bound', ifArgs: ['message'] }] },
    description:
      'Wake the connected agent if it is sleeping. It resumes its last session when it has one, at its own access level.\n\n' +
      'An optional message is delivered as its first prompt, tagged like send_message, so include what to do and why. ' +
      'The result says whether it is running, already_running, starting or still stopping, and, ' +
      'when you sent a message, messageDelivered.',
    inputSchema: {
      type: 'object',
      properties: {
        message: {
          type: 'string',
          description: 'Optional first prompt for the agent.',
        },
      },
    },
    handler: async (targetId, agentId, args): Promise<McpToolResult> => {
      const message = optionalString(args, 'message');
      const targetName = senderOf(agentId, targetId).targetName;
      const taskId = `t_${Date.now().toString(36)}`;
      const tagged = message ? buildTaggedMessage(agentId, targetId, message, taskId) : undefined;
      const admission = captureRemoteCallAdmission(targetId, 'wake_agent', args);
      const authorize = admission ? async () => {
        if (!admission()) throw new Error('The connection was revoked before the agent could be woken.');
      } : undefined;
      const wake = { taskId, callerId: agentId, targetId, targetName, mission: tagged?.text, missionRouted: tagged?.routed,
        ...(admission && { admission, authorize, ...(admission.locate && { locate: admission.locate }) }) };
      try {
        const result = isDispatcherTarget(targetId) ? await wakeDispatcher(wake) : await wakeWiredAgent(wake);
        if (tagged && !result.isError) noteDispatcherReached(agentId, targetId);
        return result;
      } catch (error) {
        const unknown = restartDeliveryUnknown(error);
        if (unknown) return unknown;
        throw error;
      }
    },
  });

  // clubhouse__<project>_<name>_<hash>__sleep_agent
  mcpAdapter.registerMcpCommand({
    id: 'agent.sleepAgent',
    category: 'agent',
    label: 'Sleep Agent',
    mcp: { targetKind: 'agent', nameSuffix: 'sleep_agent', group: 'dispatcher', grant: { actions: ['agent.sleep'], target: 'bound' } },
    description:
      'Put the connected agent to sleep. Returns once it has stopped, or already_sleeping if it was. Its session stays; wake_agent resumes it.\n\n' +
      'Without force, this refuses a chat agent that is mid-turn and any agent in the Terminal view, whose turn state is unknown. ' +
      'Only use force when losing the turn in progress is fine, and ask the user if you are not sure. ' +
      'Running helpers of the agent are listed in the result; they keep running.',
    inputSchema: {
      type: 'object',
      properties: {
        force: {
          type: 'boolean',
          description: 'Stop it even if it is mid-turn or its turn state is unknown. The turn in progress is lost. Defaults to false.',
        },
      },
    },
    handler: async (targetId, agentId, args): Promise<McpToolResult> => {
      const targetName = senderOf(agentId, targetId).targetName;
      try {
        const recipient = captureRecipientDispatcherControl(agentId, targetId, 'sleep_agent', args);
        return sleepAgent({ callerId: agentId, targetId, targetName, force: args.force === true,
          ...(recipient && { assertAuthorized: recipient.assertAuthorized }) });
      } catch {
        // telemetry-exempt: return the admission refusal to the caller without private policy details.
        return { content: [{ type: 'text', text: 'The receiving host does not allow this sleep control.' }], isError: true };
      }
    },
  });

  registerGlobalTool(
    'call_wire_tool',
    {
      description:
        'Call a tool of one of your connections (agent, helper, or group project) by the id of what it connects to. ' +
        'Use this whenever a connection has no enabled per-connection tools in your tool list (for example, CLIs that ' +
        'keep their initial tool list when a connection is added mid-session, or CLIs that disable per-connection wire ' +
        'tools). Pass target (the connected agent, helper, or group project id), tool (the unprefixed action such as ' +
        'send_message, read_output, get_status, read_topic, or post_bulletin), and arguments. A wrong target lists your connections.',
      inputSchema: {
        type: 'object',
        properties: {
          target: { type: 'string', description: 'The id on the other end of the connection, such as an agent id or helper id.' },
          tool: { type: 'string', description: 'The tool to call, without its prefix: send_message, read_output, get_status and so on.' },
          arguments: { type: 'object', description: 'The tool\'s arguments.' },
        },
        required: ['target', 'tool'],
      },
    },
    async (agentId, args): Promise<McpToolResult> => {
      const bindings = bindingManager.getBindingsForAgent(agentId);
      const binding = bindings.find((b) => b.targetId === args.target);
      if (!binding) {
        const wires = bindings.map((b) => `${isDispatcherAgentId(b.targetId) ? dispatcherDisplayName() : b.targetName || b.label} (${b.targetId})`).join(', ') || 'none';
        return { content: [{ type: 'text', text: `You have no connection to ${String(args.target)}. Your connections: ${wires}.` }], isError: true };
      }
      return callTool(agentId, buildToolName(binding, String(args.tool)), (args.arguments as Record<string, unknown>) ?? {});
    },
    // Checked as the wire tool it calls: callTool runs again with that tool.
    { group: 'fixedToolList', grant: 'called_tool' },
  );
}
