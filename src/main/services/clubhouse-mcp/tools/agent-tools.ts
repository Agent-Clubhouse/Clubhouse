import { activateLocalCausalInput, localOutputInputs } from '../../dispatcher-federation-local-work';
import { captureKnownFederationTurnInputs, prepareFederationInputs } from '../../dispatcher-federation-context';
import { errorText } from '../../../../shared/error-text';
import { TERMINAL_REFUSALS, isTerminalRefusal } from '../../../../shared/provider-move-guidance';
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
import { buildToolName, callTool, canCallWake, keepsFirstToolList, prefersCallWireTool, registerGlobalTool, registerToolTemplate } from '../tool-registry';
import { bindingManager } from '../binding-manager';
import { isTrackedDispatcher } from '../dispatcher-gate';
import { agentRegistry } from '../../agent-registry';
import { captureControllerPublication, captureRemoteCallAdmission, captureHeldMessageInput, currentRemoteCaller, type AgentToolRunResult } from '../../annex-agent-calls';
import { prepareDirectRemoteWireInput } from '../../remote-turn-provenance';
import type { McpToolResult } from '../types';
import { appLog } from '../../log-service';
import { requireString, optionalString, numberWithDefault } from './validation';
import { getAgentRuntime } from '../../agent-runtime';
import { deliverToAgent, type AgentDeliveryPolicy } from '../../deliver-to-agent';
import { chatEventsToText } from '../../agent-runtime/chat-text';
import { summarizePendingPermissions, summarizePendingQuestions } from '../../agent-runtime/pending-interaction-summary';
import { pendingFold, pendingOf, readRuntimeSessionFold } from '../../../../shared/chat/session-folds';
import { writeLineThenEnter } from '../../agent-runtime/pty-input';
import { DEFAULT_PASTE_TIMING } from '../../agent-runtime/pty-runtime';
import { AgentStoppingError, isAgentStoppingError } from '../../agent-runtime/agent-stopping';
import { isAgentWaitingError, mayHaveLanded } from '../../agent-runtime/terminal-input-guard';
import { getProvider } from '../../../orchestrators';
import { agentInputReadiness, sleepAgent, wakeWiredAgent } from './agent-lifecycle';
import { deliverToDispatcher, isDispatcherTarget, sleepingDispatcherHint, wakeDispatcher, type DispatcherDelivery, type DispatcherDeliveryRequest } from './dispatcher-delivery';
import { dispatcherDisplayName, isDispatcherAgentId, isDispatcherEnabled } from '../../dispatcher/dispatcher-service';
import { noteAgentReached } from '../../dispatcher/dispatcher-requests';
import type { AgentRuntime, MessageDelivery, RoutedMessagePart, RuntimeSendResult } from '../../../../shared/chat';
import { compactResult, errorResult, jsonResult, textResult } from '../tool-result';
import { booleanField, numberField, objectSchema, stringField } from '../input-schema';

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
  return remoteDelivery(errorResult(`Agent ${targetId} is sleeping. ${hint}`), 'retry_later', 'sleeping');
}

function remoteSleepingRefusal(targetId: string): AgentToolRunResult {
  return remoteDelivery(errorResult(`Agent ${targetId} is sleeping. Wake it first using an available wake_agent tool or Clubhouse, then send new work with a new idempotency_key. Input was not accepted and this delivery will not retry.`), 'refused', 'target_sleeping');
}

function remoteNotReady(): AgentToolRunResult {
  return remoteDelivery(errorResult('The target is busy, starting, stopping or temporarily unavailable for input. Input was not accepted; this delivery will retry later.'), 'retry_later', 'target_not_ready');
}

function remoteDelivery(result: McpToolResult, state: NonNullable<AgentToolRunResult['annexDelivery']>['state'], reason?: string): AgentToolRunResult {
  return currentRemoteCaller() ? { ...result, annexDelivery: { state, ...(reason && { reason }) } } : result;
}

const RESTART_DELIVERY_UNKNOWN = "Delivery unknown. Clubhouse was restarting the agent and can't tell whether it got this message. It won't be resent automatically. Check the agent before sending it again.";
function isRestartDeliveryUnknownError(error: unknown): boolean {
  return (error as { code?: unknown })?.code === 'chat_input_outcome_unknown';
}
function restartDeliveryUnknown(error: unknown): AgentToolRunResult | undefined {
  if (!isRestartDeliveryUnknownError(error)) return;
  const message = RESTART_DELIVERY_UNKNOWN + ((error as { preservedQueueRemovalFailed?: boolean }).preservedQueueRemovalFailed ? ' The saved waiting messages could not be updated. Do not wake this agent again until the storage error is fixed.' : '');
  return remoteDelivery(errorResult(message), 'indeterminate', 'runtime_restarted');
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

function remoteInputReceipt(result: McpToolResult, delivery?: MessageDelivery, queueNews = false): AgentToolRunResult {
  if (!currentRemoteCaller()) return result;
  if (delivery === 'queued' && !queueNews) {
    return remoteDelivery(errorResult('Input was queued by the receiving runtime during a readiness race. Delivery is indeterminate; it will not be automatically resent. Inspect the target before sending new work.'), 'indeterminate', 'runtime_queued');
  }
  if (delivery === 'queued') {
    return remoteDelivery({ ...result, content: [...result.content, { type: 'text', text: 'Runtime accepted (queued). Processing is unconfirmed; a crash may lose this volatile queue. Retry only with the same call id.' }] }, 'delivered', 'runtime_queued');
  }
  return remoteDelivery(result, 'delivered');
}

// ── Sending ─────────────────────────────────────────────────────────────────

/** One send_message or send_file call, for its delivery steps, log lines and answers. */
interface SendCall {
  tool: 'send_message' | 'send_file';
  agentId: string;
  targetId: string;
  targetName: string;
  taskId: string;
}

/**
 * The caller on another computer, if any. `receiverWake`: it may wake this
 * Dispatcher, which takes a link, a pairing that is still current and the
 * Dispatcher being on. `revoked`: it is linked, but the rest no longer holds.
 */
function remoteSender(targetId: string) {
  const remote = currentRemoteCaller();
  const publication = remote?.machineId ? captureControllerPublication(remote.machineId) : undefined;
  const linked = () => !!remote && !!federationMessageDirection({ agentId: remote.agentId, machineId: remote.machineId }, { agentId: targetId });
  const receiverAdmission = () => !!publication?.current() && isDispatcherEnabled() && linked();
  const receiverWake = isDispatcherTarget(targetId) && receiverAdmission();
  return { remote, receiverAdmission, receiverWake, revoked: isDispatcherTarget(targetId) && !receiverWake && linked() };
}

type RemoteTurn = ReturnType<typeof prepareDirectRemoteWireInput>;

/** Run `send` with a remote caller's input registered to the target's turn, and settle it if `send` throws. */
async function inRemoteTurn<T>(targetId: string, delivery: 'queued' | 'prompt', send: (turn: RemoteTurn | undefined) => Promise<T>): Promise<T> {
  const turn = currentRemoteCaller() ? prepareDirectRemoteWireInput(targetId, delivery) : undefined;
  try {
    return await send(turn);
  } catch (err) {
    if (mayHaveLanded(err)) turn?.accepted('prompt');
    else turn?.notSubmitted();
    throw err;
  }
}

/** Hand a running agent the input. Undefined when it is not running; a stopping agent throws. */
function sendToRunning({ targetId, taskId }: SendCall, runtime: AgentRuntime, text: string, delivery: 'queued' | 'prompt', options: Omit<AgentDeliveryPolicy['options'], 'source' | 'taskId'>, beforeInput?: () => void): Promise<RuntimeSendResult | undefined> {
  return inRemoteTurn(targetId, delivery, async (turn) => {
    const outcome = await deliverToAgent(runtime, text, {
      asleep: 'refuse', busy: 'send',
      options: { source: 'mcp', taskId, ...options },
      ...(beforeInput && { beforeInput }),
    });
    if (outcome.outcome === 'stopping') throw new AgentStoppingError(targetId);
    if (outcome.outcome !== 'sent') {
      turn?.notSubmitted();
      return undefined;
    }
    turn?.accepted(outcome.result.delivery ?? 'prompt');
    return outcome.result;
  });
}

function sendToDispatcher(delivery: 'queued' | 'prompt', req: DispatcherDeliveryRequest): Promise<DispatcherDelivery> {
  return inRemoteTurn(req.targetId, delivery, async (turn) => {
    const outcome = await deliverToDispatcher(req);
    if (outcome.delivered) turn?.accepted(outcome.delivery ?? 'prompt');
    else turn?.notSubmitted();
    return outcome;
  });
}

/** The answer when a linked computer's caller may no longer reach this Dispatcher. */
function senderRevoked(targetName: string, what: string): AgentToolRunResult {
  return remoteDelivery(errorResult(`The ${what} was not delivered: this computer no longer accepts input for ${targetName} from yours. Check that both computers are still paired and that the Dispatcher is on here, then send it again.`), 'refused', 'authorization_revoked');
}

/** The answer when the target's CLI shows its own prompt: nothing was typed, and nothing is kept to send later. */
function waitingForAnswer(targetName: string, what: string): AgentToolRunResult {
  return remoteDelivery(errorResult(`${targetName} is waiting for an answer in its terminal, so the ${what} was not delivered and won't be sent later. `
    + 'Someone needs to answer it there first; then send it again. If its terminal shows no question, submit any message there; this clears when that turn ends.'), 'refused', 'target_waiting_for_answer');
}

/** The answer when sending threw. */
function sendFailed({ tool, agentId, targetId, targetName, taskId }: SendCall, err: unknown, logText: string, secrets: string[] = []): McpToolResult {
  const unknown = restartDeliveryUnknown(err);
  if (unknown) return unknown;
  if (isAgentStoppingError(err)) {
    appLog('core:mcp', 'info', `${tool}: target is shutting down`, { meta: { sourceAgent: agentId, targetAgent: targetId, taskId } });
    return errorResult(`${targetName} is shutting down, so the ${tool === 'send_file' ? 'file notice' : 'message'} was not delivered.`);
  }
  if (isAgentWaitingError(err)) {
    appLog('core:mcp', 'info', `${tool}: target is waiting for an answer in its terminal`, { meta: { sourceAgent: agentId, targetAgent: targetId, taskId } });
    return waitingForAnswer(targetName, tool === 'send_file' ? 'file notice' : 'message');
  }
  appLog('core:mcp', 'error', logText, {
    meta: { sourceAgent: agentId, targetAgent: targetId, error: secrets.length ? new LogRedactor([], secrets).text(errorText(err)) : errorText(err) },
  });
  return errorResult(`Failed to send ${tool === 'send_file' ? 'file' : 'message'}: ${errorText(err)}`);
}

/** Register all agent-to-agent tool templates. */
export function registerAgentTools(): void {
  startMessageFileCleanup();
  for (const change of [false, true]) {
    registerToolTemplate('agent', change ? 'change_provider' : 'preview_provider', {
      description: change
        ? 'Save the previewed provider (and optional v2 model/effort) for this sleeping connected agent. Requires expectedState from preview_provider with the same options. With contractVersion: 2 (or model/effort), supports all managed durable agents (terminal or chat, with or without managed skills) across all supported CLI providers on supported platforms: prepares a missing managed target instruction file for the read-only Codex terminal lane and delivers managed instructions, skills, and MCPs on wake otherwise. Pass requireHandoff: true (or a specific handoffId) to refuse the switch unless the agent wrote a verified move handoff to disk via write_move_handoff. Records move provenance (previousProvider, reason, optional resetsAt, optional handoffId) and queues the move handoff and transcript for the next Chat wake by default. When the preview allows a move without context, ask the person to set View to Chat in the agent’s settings or explicitly choose to move without saved context. Never skip pending work. Never stops, wakes, or resumes across providers. Old sessions remain in history.'
        : 'Preview a provider change for this connected agent: active versus saved provider, local CLI availability, instruction compatibility, reset settings, any existing move provenance, moveHandoff status on disk, and an expectedState token. Pass contractVersion: 2 (or optional target model/effort) for v2 managed transitions across all supported CLI providers (terminal or chat, with or without managed skills) and catalog-validated model/effort selection. Pass requireHandoff: true (or a specific handoffId) to block with move_handoff_missing until the agent writes a verified handoff via write_move_handoff. Sleep separately first; unavailable or incompatible targets are blocked.',
      inputSchema: { type: 'object', additionalProperties: false,
        properties: {
          provider: stringField('Target CLI provider id.'),
          ...(change ? {
            expectedState: stringField('From preview_provider for the same target and options.'),
            reason: stringField('Optional short reason for the move (for example quota_exhausted, manual, move_back). Stored in move provenance and audit.', { minLength: 1, maxLength: 128 }),
            resetsAt: { type: 'string', format: 'date-time', maxLength: 64, description: 'Optional ISO-8601 timestamp when the previous provider quota resets, enabling optional move-back.' },
            bootstrap: booleanField('Include a bounded transcript on the next Chat wake. Defaults to true for Chat moves. For Terminal, use withoutContext on preview and change.'),
          } : {}),
          contractVersion: numberField('Pass 2 to opt into v2 provider control (managed instruction preparation on macOS/Linux and v2 receipt). Automatically enabled when model or effort is provided.', { minimum: 2, maximum: 2 }),
          model: { anyOf: [{ type: 'string', minLength: 1, maxLength: 256 }, { type: 'null' }], description: 'Optional target model id from list_models (not "default"), or null for provider default. Enables v2 provider control.' },
          effort: { anyOf: [{ type: 'string', minLength: 1, maxLength: 64 }, { type: 'null' }], description: 'Optional target reasoning effort from list_models, or null for provider default. Enables v2 provider control.' },
          withoutContext: booleanField('For a Terminal destination only, set this to true on both preview and change after the person chooses to move without saved context. Do not combine with a required handoff or bootstrap: true. Never retry a blocked move automatically.'),
          requireHandoff: booleanField('When true, blocks with move_handoff_missing unless the agent has a verified move handoff on disk written via write_move_handoff.'),
          handoffId: stringField('Optional specific handoffId from write_move_handoff to require and bind into expectedState.', { minLength: 1, maxLength: 128 }),
        },
        required: change ? ['provider', 'expectedState'] : ['provider'] },
    }, async (targetId, callerId, args) => {
      try {
        const recipient = captureRecipientDispatcherControl(callerId, targetId, change ? 'change_provider' : 'preview_provider', args);
        const result = recipient ? await dispatcherProviderControl(callerId, targetId, change, args, recipient)
          : await dispatcherProviderControl(callerId, targetId, change, args);
        return compactResult(result);
      }
      catch (err) {
        // telemetry-exempt: refusal returned as an isError tool result, which the bridge records as a tool_error clubhouse.mcp.tool_call span
        const extra = err instanceof MobileControlError ? err.extra : undefined;
        return compactResult({
          status: 'blocked',
          code: (err as { code?: string }).code ?? 'provider_control_failed',
          ...(err instanceof MobileControlError && isTerminalRefusal(err.code) && TERMINAL_REFUSALS[err.code]),
          ...(extra?.transition !== undefined && { transition: extra.transition }),
          ...(extra?.managedPlatform !== undefined && { managedPlatform: extra.managedPlatform }),
        }, true);
      }
    }, { group: 'dispatcher', grant: { actions: ['agent.configure'], target: 'bound' } });
  }

  // clubhouse__<project>_<name>_<hash>__send_message
  registerToolTemplate('agent', 'send_message', {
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
      'A sleeping Dispatcher is woken to take the message, if you have permission to wake it.\n\n' +
      'An agent in the Terminal view that is waiting for an answer there gets nothing: the call fails and says so. ' +
      'Send it again once someone has answered.',
    inputSchema: objectSchema({
      message: stringField('The message to send to the agent.'),
      task_id: stringField('Optional correlation ID. If provided, the message is prefixed with [TASK:<task_id>] ' +
        'so the target agent knows to tag its response with TASK_RESULT:<task_id>. ' +
        'If omitted, one is auto-generated and returned.'),
      caused_by: stringField('For Dispatcher federation: select an incoming request/news/reply id delivered into this turn. Omission still inherits this turn’s remote causation.'),
      idempotency_key: stringField('For cross-machine delivery: a stable key (up to 200 characters). Retry the exact same content with the same key; task_id is the fallback key. Receipts confirm runtime acceptance, not model execution.'),
      force_submit: booleanField('Whether to send a delayed Enter keystroke after the message to force submission. ' +
        'Defaults to true. Set to false to inject text into the agent\'s input without submitting ' +
        '(useful for building up multi-part inputs).'),
    }, ['message']),
  }, async (targetId, agentId, args): Promise<McpToolResult> => {
    const message = requireString(args, 'message');
    if (!message) {
      return errorResult('Missing required argument: message');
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
    const { remote, receiverAdmission, receiverWake, revoked } = remoteSender(targetId);
    if (revoked) return senderRevoked(senderOf(agentId, targetId).targetName, 'message');
    const notReady = remoteInputPreflight(targetId, receiverWake, true);
    if (notReady) return notReady;

    // The Dispatcher, asleep or awake: a sleeping one is woken to take the message (#3037).
    if (isDispatcherTarget(targetId)) {
      const tagged = buildTaggedMessage(agentId, targetId, message, taskId);
      // The call as the user would approve it, if waking asks first.
      const binding = bindingManager.getBindingsForAgent(agentId).find(b => b.targetId === targetId);
      const toolName = binding ? buildToolName(binding, 'send_message') : 'send_message';
      try {
        const delivery = await sendToDispatcher('queued', {
          senderId: agentId, targetId, targetName: tagged.targetName, text: tagged.text, routed: tagged.routed,
          ...(receiverWake && { wakeAsReceiver: true, queueRemoteNews: true, admission: receiverAdmission }),
          taskId, submit: forceSubmit, toolName, args,
        });
        if (delivery.delivered === false) {
          const failure = errorResult(delivery.text);
          return receiverWake && !receiverAdmission() ? remoteDelivery(failure, 'refused', 'authorization_revoked') : failure;
        }
        return remoteInputReceipt(textResult(sentText(tagged.targetName, tagged.isBidirectional, delivery.woke)), delivery.delivery, true);
      } catch (err) {
        // telemetry-exempt: logged, and the error reaches the sender as the tool result
        if (isAgentStoppingError(err)) {
          return errorResult(`${tagged.targetName} is shutting down, so the message was not delivered. Try again in a moment.`);
        }
        return sendFailed({ tool: 'send_message', agentId, targetId, targetName: tagged.targetName, taskId }, err, 'Failed to send message to the Dispatcher', [message]);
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

    const call: SendCall = { tool: 'send_message', agentId, targetId, targetName, taskId };
    try {
      const runtime = getAgentRuntime(targetId);
      if (!runtime) {
        return errorResult(`Agent runtime "${reg.runtime}" does not support input`);
      }
      appLog('core:mcp', 'info', 'send_message: delivering', {
        meta: { targetAgent: targetId, taskId, runtime: runtime.kind, forceSubmit, messageLength: taggedMessage.length },
      });
      const beforeInput = remote ? captureHeldMessageInput(targetId, args) : undefined;
      const sent = await sendToRunning(call, runtime, taggedMessage, 'queued',
        { submit: forceSubmit, routed, ...(remote && { delivery: 'queued' }) }, beforeInput);
      if (!sent) return sleepingError(agentId, targetId, 'sending messages', true);
      noteDispatcherReached(agentId, targetId);

      return remoteInputReceipt(textResult(sentText(targetName, isBidirectional)), sent.delivery, true);
    } catch (err) {
      // telemetry-exempt: sendFailed logs it and it is returned as an isError tool result, which the bridge records as a tool_error clubhouse.mcp.tool_call span
      return sendFailed(call, err, 'Failed to send message to agent', [message]);
    }
  }, { grant: { actions: ['agent.message'], target: 'bound' } });

  // clubhouse__<project>_<name>_<hash>__get_status
  registerToolTemplate('agent', 'get_status', {
    description:
        'Get the current status of the connected agent. For a running agent, turnState says what ' +
        'its turn is doing: idle, running (mid-turn), starting, waiting_permission, waiting_input, ' +
        'error or unknown. Treat unknown as possibly still working: an agent in the Terminal view ' +
        'reports only what its CLI\'s hooks and screen show.',
    inputSchema: objectSchema({}),
  }, async (targetId, agentId, _args): Promise<McpToolResult> => {
    const reg = agentRegistry.get(targetId);
    const running = !!reg;
    const status: Record<string, unknown> & {
      pendingQuestions?: unknown[]; pendingPermissions?: unknown[];
      pendingApprovalCount?: number; pendingQuestionCount?: number; queuedMessages?: number;
    } = {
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

    if (running) {
      const runtime = getAgentRuntime(targetId);
      const state = runtime?.getTurnState?.() ?? runtime?.getState() ?? 'unknown';
      // A registered agent with no live process is between states.
      const turnState = state === 'sleeping' ? 'unknown' : state;
      status.turnState = turnState;

      if (turnState === 'waiting_input' || turnState === 'waiting_permission') {
        let requests = pendingFold();
        if (runtime?.kind === 'chat' && typeof runtime.readTranscript === 'function') {
          try {
            requests = (await readRuntimeSessionFold(runtime)).pending;
          } catch {
            // telemetry-exempt: status still resolves without transcript details
          }
        }
        const pending = pendingOf(requests);
        status.pendingQuestions = summarizePendingQuestions(pending.pendingQuestions);
        status.pendingPermissions = summarizePendingPermissions(pending.pendingPermissions);
      }
      const snapshot = runtime?.kind === 'chat' ? runtime.getPendingSnapshot?.() : undefined;
      if (snapshot?.pendingPermissionIds.length) status.pendingApprovalCount = snapshot.pendingPermissionIds.length;
      if (snapshot?.pendingQuestionIds.length) status.pendingQuestionCount = snapshot.pendingQuestionIds.length;
      if (snapshot?.queuedMessages.length) status.queuedMessages = snapshot.queuedMessages.length;
    }

    appLog('core:mcp', 'info', 'get_status: resolved', {
      meta: {
        sourceAgent: agentId,
        targetAgent: targetId,
        status: status.status,
        running: status.running,
        runtime: status.runtime,
        turnState: status.turnState,
        pendingQuestionCount: status.pendingQuestions?.length ?? status.pendingQuestionCount,
        pendingPermissionCount: status.pendingPermissions?.length ?? status.pendingApprovalCount,
        queuedMessageCount: status.queuedMessages,
      },
    });

    return jsonResult(status);
  }, { grant: { actions: ['agent.read'], target: 'bound' } });

  // clubhouse__<project>_<name>_<hash>__read_output
  registerToolTemplate('agent', 'read_output', {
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
    inputSchema: objectSchema({
      lines: numberField('Number of lines to read (default 50, max 500).'),
    }),
  }, async (targetId, agentId, args): Promise<McpToolResult> => {
    const reg = agentRegistry.get(targetId);
    if (!reg) {
      appLog('core:mcp', 'warn', 'read_output: target agent not found in registry', {
        meta: { sourceAgent: agentId, targetAgent: targetId },
      });
      return sleepingError(agentId, targetId, 'reading output');
    }

    const lines = Math.min(numberWithDefault(args, 'lines', 50), 500);

    try {
      const runtime = getAgentRuntime(targetId);
      if (!runtime) {
        return errorResult(`Output reading not supported for runtime "${reg.runtime}"`);
      }
      const slice = await runtime.readTranscript({ tail: runtime.kind === 'chat' ? lines * 4 : lines });
      const text = slice.text ?? chatEventsToText(slice.events ?? [], lines);
      if (!text) {
        return textResult('No output available');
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
      return textResult(text);
    } catch (err) {
      // telemetry-exempt: returned as an isError tool result, which the bridge records as a tool_error clubhouse.mcp.tool_call span
      return errorResult(`Failed to read output: ${errorText(err)}`);
    }
  }, { grant: { actions: ['agent.read'], target: 'bound' } });

  // clubhouse__<project>_<name>_<hash>__check_connectivity
  registerToolTemplate('agent', 'check_connectivity', {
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
    inputSchema: objectSchema({}),
  }, async (targetId, agentId, _args): Promise<McpToolResult> => {
    const reg = agentRegistry.get(targetId);
    if (!reg) {
      return sleepingError(agentId, targetId, 'checking connectivity');
    }

    // Check if the target has a binding back to the caller
    const reverseBinding = bindingManager.getBindingsForAgent(targetId).find(b => b.targetId === agentId);
    const direction = reverseBinding ? 'bidirectional' : 'unidirectional';
    const throughWireTool = !!reverseBinding && prefersCallWireTool(targetId);
    const replyTool = reverseBinding && (throughWireTool ? 'call_wire_tool' : buildToolName(reverseBinding, 'send_message'));
    const replyArguments = throughWireTool ? ` with target="${agentId}" and tool="send_message"` : '';

    const guidance = reverseBinding
      ? `The target agent can send messages back to you directly via send_message. ` +
        `Include a task_id in your message and the target can respond with a message tagged ` +
        `TASK_RESULT:<task_id>. You may also poll read_output as a fallback. The target should use tool "${replyTool}"${replyArguments} to reply.`
      : 'The target agent CANNOT send messages back to you. You must poll read_output to find responses. ' +
        'Always include a task_id and instruct the target to print "TASK_RESULT:<task_id>: <answer>" ' +
        'in its output. Poll read_output periodically and search for your task_id marker. ' +
        'Allow time — the agent may be busy with other work. Output may contain unrelated content.';

    appLog('core:mcp', 'info', 'check_connectivity: resolved', {
      meta: { sourceAgent: agentId, targetAgent: targetId, direction },
    });

    return jsonResult({ direction, target: targetId, guidance, replyTool });
  }, { grant: { actions: ['agent.read'], target: 'bound' } });

  // clubhouse__<project>_<name>_<hash>__send_file
  registerToolTemplate('agent', 'send_file', {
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
    inputSchema: objectSchema({
      content: stringField('The content to write to the file and deliver to the agent.'),
      task_id: stringField('Optional correlation ID. Works the same as send_message task_id.'),
      caused_by: stringField('For Dispatcher federation: select an incoming request/news/reply id delivered into this turn. Omission still inherits this turn’s remote causation.'),
      idempotency_key: stringField('For cross-machine delivery: a stable key (up to 200 characters). Retry only the same content with the same key; task_id is the fallback key.'),
      filename: stringField('Optional filename hint (e.g. "plan.md", "data.json"). ' +
        'Kept in delivery metadata; Clubhouse generates the private storage name.'),
    }, ['content']),
  }, async (targetId, agentId, args): Promise<McpToolResult> => {
    const content = requireString(args, 'content');
    if (!content) {
      return errorResult('Missing required argument: content');
    }

    const taskId = optionalString(args, 'task_id') || `t_${Date.now().toString(36)}`;
    const rawFilename = optionalString(args, 'filename') || 'message.md';
    const filename = path.basename(rawFilename);

    const reg = agentRegistry.get(targetId);
    const { receiverAdmission, receiverWake, revoked } = remoteSender(targetId);
    if (revoked) return senderRevoked(senderOf(agentId, targetId).targetName, 'file notice');
    if (!reg && !isDispatcherTarget(targetId)) {
      return sleepingError(agentId, targetId, 'sending files', true);
    }
    const notReady = remoteInputPreflight(targetId, receiverWake);
    if (notReady) return notReady;

    const { senderName, senderLabel, targetName } = senderOf(agentId, targetId);
    const call: SendCall = { tool: 'send_file', agentId, targetId, targetName, taskId };

    try {
      const filePath = await storeMessageFile(content);
      const notice = `File delivered: ${filePath}. Filename hint: ${JSON.stringify(filename)}. Read this file for content from ${senderLabel}.`;
      const delivered = textResult(`File delivered to ${targetName}. task_id=${taskId}, path=${filePath}`);

      if (isDispatcherTarget(targetId)) {
        const tagged = buildTaggedMessage(agentId, targetId, notice, taskId);
        const delivery = await sendToDispatcher('prompt', { senderId: agentId, targetId, targetName, text: tagged.text, routed: tagged.routed,
          taskId, submit: true, toolName: 'send_file', args, ...(receiverWake && { wakeAsReceiver: true, admission: receiverAdmission }) });
        if (delivery.delivered === false) {
          const revoked = receiverWake && !receiverAdmission();
          return remoteDelivery(errorResult(delivery.text), revoked ? 'refused' : 'retry_later', revoked ? 'authorization_revoked' : 'target_not_ready');
        }
        return remoteInputReceipt(delivered, delivery.delivery);
      }
      if (!reg) return sleepingError(agentId, targetId, 'sending files', true);

      appLog('core:mcp', 'info', 'send_file: file written', {
        meta: { sourceAgent: agentId, targetAgent: targetId, taskId, filePath, contentLength: content.length },
      });

      const runtime = getAgentRuntime(targetId);
      if (!runtime) {
        return errorResult(`Agent runtime "${reg.runtime}" does not support input`);
      }
      const line = `[TASK:${taskId}] [FROM:${senderLabel}] ${notice}`;
      if (runtime.kind === 'pty') {
        // Terminals keep the single fixed-delay Enter this tool has always sent.
        const timing = getProvider(reg.orchestrator)?.getPasteSubmitTiming() ?? DEFAULT_PASTE_TIMING;
        await inRemoteTurn(targetId, 'prompt', async (turn) => {
          await writeLineThenEnter(targetId, line, timing.initialDelayMs);
          turn?.accepted('prompt');
        });
        return remoteInputReceipt(delivered);
      }
      const sent = await sendToRunning(call, runtime, line, 'prompt', { routed: [{ sender: { agentId, name: senderName }, text: `File delivered: ${filePath}` }] });
      return sent ? remoteInputReceipt(delivered, sent.delivery) : sleepingError(agentId, targetId, 'sending files', true);
    } catch (err) {
      // telemetry-exempt: sendFailed logs it and it is returned as an isError tool result, which the bridge records as a tool_error clubhouse.mcp.tool_call span
      return sendFailed(call, err, 'send_file failed');
    }
  }, { grant: { actions: ['agent.message'], target: 'bound' } });

  // clubhouse__<project>_<name>_<hash>__clear_agent and __compact_agent
  for (const { command, does, when, doing, run } of [
    {
      command: 'clear', does: 'clearing its conversation context',
      when: 'is bloated or stale and a fresh slate would improve its performance', doing: 'clearing context',
      run: (runtime: AgentRuntime) => runtime.clearContext(),
    },
    {
      command: 'compact', does: 'compacting its conversation context',
      when: 'is large and you want it summarized without losing continuity', doing: 'compacting context',
      run: (runtime: AgentRuntime) => runtime.compact(),
    },
  ]) {
    registerToolTemplate('agent', `${command}_agent`, {
      description:
          `Send a /${command} command to the connected agent, ${does}.\n\n` +
          `Injects /${command} directly into the agent's CLI. Use this when the agent's context ${when}.\n\n` +
          'The agent must be running. Use get_status to check first.',
      inputSchema: objectSchema({}),
    }, async (targetId, agentId, _args): Promise<McpToolResult> => {
      const reg = agentRegistry.get(targetId);
      if (!reg) return sleepingError(agentId, targetId, doing);
      try {
        const runtime = getAgentRuntime(targetId);
        if (!runtime) return errorResult(`Agent runtime "${reg.runtime}" does not support /${command}`);
        await run(runtime);
        appLog('core:mcp', 'info', `${command}_agent: /${command} sent`, { meta: { sourceAgent: agentId, targetAgent: targetId } });
        return textResult(`Sent /${command} to agent ${targetId}.`);
      } catch (err) {
        // telemetry-exempt: returned as an isError tool result, which the bridge records as a tool_error clubhouse.mcp.tool_call span
        if (isAgentWaitingError(err)) return waitingForAnswer(senderOf(agentId, targetId).targetName, `/${command} command`);
        return errorResult(`Failed to send /${command}: ${errorText(err)}`);
      }
    }, { grant: { actions: ['agent.reset'], target: 'bound' } });
  }

  // clubhouse__<project>_<name>_<hash>__wake_agent
  registerToolTemplate('agent', 'wake_agent', {
    description:
      'Wake the connected agent if it is sleeping. It resumes its last session when it has one, at its own access level.\n\n' +
      'An optional message is delivered as its first prompt, tagged like send_message, so include what to do and why. ' +
      'The result says whether it is running, already_running, starting or still stopping, and, ' +
      'when you sent a message, messageDelivered.',
    inputSchema: objectSchema({
      message: stringField('Optional first prompt for the agent.'),
    }),
  }, async (targetId, agentId, args): Promise<McpToolResult> => {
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
      if (isAgentWaitingError(error)) return waitingForAnswer(targetName, 'message');
      throw error;
    }
  }, { grant: [{ actions: ['agent.wake'], target: 'bound' }, { actions: ['agent.message'], target: 'bound', ifArgs: ['message'] }] });

  // clubhouse__<project>_<name>_<hash>__sleep_agent
  registerToolTemplate('agent', 'sleep_agent', {
    description:
      'Put the connected agent to sleep. Returns once it has stopped, or already_sleeping if it was. Its session stays; wake_agent resumes it.\n\n' +
      'Without force, this refuses a chat agent that is mid-turn and any agent in the Terminal view, whose turn state is unknown. ' +
      'Only use force when losing the turn in progress is fine, and ask the user if you are not sure. ' +
      'Running helpers of the agent are listed in the result; they keep running.',
    inputSchema: objectSchema({
      force: booleanField('Stop it even if it is mid-turn or its turn state is unknown. The turn in progress is lost. Defaults to false.'),
    }),
  }, async (targetId, agentId, args): Promise<McpToolResult> => {
    const targetName = senderOf(agentId, targetId).targetName;
    try {
      const recipient = captureRecipientDispatcherControl(agentId, targetId, 'sleep_agent', args);
      return sleepAgent({ callerId: agentId, targetId, targetName, force: args.force === true,
        ...(recipient && { assertAuthorized: recipient.assertAuthorized }) });
    } catch {
      // telemetry-exempt: return the admission refusal to the caller without private policy details.
      return errorResult('The receiving host does not allow this sleep control.');
    }
  }, { group: 'dispatcher', grant: { actions: ['agent.sleep'], target: 'bound' } });

  registerGlobalTool(
    'call_wire_tool',
    {
      description:
        'Call a tool of one of your connections (agent, helper, or group project) by the id of what it connects to. ' +
        'Use this whenever a connection has no enabled per-connection tools in your tool list (for example, CLIs that ' +
        'keep their initial tool list when a connection is added mid-session, or CLIs that disable per-connection wire ' +
        'tools). Pass target (the connected agent, helper, or group project id), tool (the unprefixed action such as ' +
        'send_message, read_output, get_status, read_topic, or post_bulletin), and arguments. A wrong target lists your connections.',
      inputSchema: objectSchema({
        target: stringField('The id on the other end of the connection, such as an agent id or helper id.'),
        tool: stringField('The tool to call, without its prefix: send_message, read_output, get_status and so on.'),
        arguments: { type: 'object', description: 'The tool\'s arguments.' },
      }, ['target', 'tool']),
    },
    async (agentId, args): Promise<McpToolResult> => {
      const bindings = bindingManager.getBindingsForAgent(agentId);
      const binding = bindings.find((b) => b.targetId === args.target);
      if (!binding) {
        const wires = bindings.map((b) => `${isDispatcherAgentId(b.targetId) ? dispatcherDisplayName() : b.targetName || b.label} (${b.targetId})`).join(', ') || 'none';
        return errorResult(`You have no connection to ${String(args.target)}. Your connections: ${wires}.`);
      }
      return callTool(agentId, buildToolName(binding, String(args.tool)), (args.arguments as Record<string, unknown>) ?? {});
    },
    // Checked as the wire tool it calls: callTool runs again with that tool.
    { group: 'fixedToolList', grant: 'called_tool' },
  );
}
