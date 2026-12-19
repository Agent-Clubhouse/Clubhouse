/**
 * A call a permission set to Ask first covers (#2970, part of #2921). The
 * call doesn't wait: it records a request in Needs you and returns at once,
 * saying so. When the user allows it, the agent is told and calls again with
 * the same arguments, which goes through once. Declining tells the agent too.
 */

import { GRANT_ACTION_LABELS } from '../../../shared/agent-grant-changes';
import { noteAskOutcome } from './ask-outcome-observer';
import { remoteAskOrigin } from './ask-origin';
import { GRANT_REQUEST_DETAILS_MAX, GRANT_REQUEST_REASON_MAX, type GrantRequest } from '../../../shared/grant-requests';
import { getDurableConfig } from '../agent-config';
import { agentRegistry } from '../agent-registry';
import { callKey, consumeCallApprovalScope, recordGrantRequest, type CallApprovalScope, type ConsumedCallApproval } from '../grant-requests';
import { appLog } from '../log-service';
import type { AskedAction } from './grant-check';
import { installTelemetryExportApprovalDisplay, telemetryExportArgumentDisplay } from '../agent-runtime/telemetry-export-tool-display';

installTelemetryExportApprovalDisplay();

/**
 * A line in plain words for a tool whose arguments are ids, put above them in
 * the request, so the person knows what they're allowing (a device by name,
 * say, #3068). Undefined: the arguments alone.
 */
const describers = new Map<string, (args: Record<string, unknown>) => string | undefined | Promise<string | undefined>>();

export function describeCallsForAsk(toolName: string, describe: (args: Record<string, unknown>) => string | undefined | Promise<string | undefined>): void {
  describers.set(toolName, describe);
}

/** The plain-words line and the arguments, each undefined when there's none. */
async function describedArgs(toolName: string, args: Record<string, unknown>): Promise<{ detail?: string; argumentsText?: string }> {
  let line: string | undefined;
  try {
    line = await describers.get(toolName)?.(args);
  } catch {
    // telemetry-exempt: the arguments alone still say what Allow runs
    line = undefined;
  }
  const raw = argsText(toolName, args);
  return { ...(line && { detail: line }), ...(raw && { argumentsText: raw }) };
}

/** Every argument, for the user to see exactly what Allow would run. */
function argsText(toolName: string, args: Record<string, unknown>): string | undefined {
  // Display only: callKey and approval scope below still use the original arguments.
  if (toolName === 'update_telemetry_export') return JSON.stringify(telemetryExportArgumentDisplay(args), null, 2);
  return Object.keys(args).length === 0 ? undefined : JSON.stringify(args, null, 2);
}

export async function agentNameOf(agentId: string, projectPath: string | undefined): Promise<string> {
  if (!projectPath) return agentId;
  try {
    return (await getDurableConfig(projectPath, agentId))?.name ?? agentId;
  } catch {
    // telemetry-exempt: the id names it well enough when the config can't be read
    return agentId;
  }
}

export interface AskFirstRefusal { refuse: true; code: string; message: string }

export type AskFirstOutcome =
  /** The user allowed this exact call: run it. */
  | { kind: 'approved'; approval: ConsumedCallApproval }
  /** Not yet: tell the agent this. */
  /** Not yet: tell the agent this. `created`: a new request went to Needs you (only then is it recorded, #2973). */
  | { kind: 'asked'; text: string; created?: boolean };

type CheckedAskFirstOutcome = AskFirstOutcome | { kind: 'refused'; refusal: AskFirstRefusal };

// Legacy callers without the optional final check retain their ordinary outcome type.
export function askFirst(agentId: string, toolName: string, args: Record<string, unknown>, asks: AskedAction[], context?: string, review?: Pick<GrantRequest, 'importReview' | 'agentReview'>, description?: string): Promise<AskFirstOutcome>;
export function askFirst(agentId: string, toolName: string, args: Record<string, unknown>, asks: AskedAction[], context?: string, review?: Pick<GrantRequest, 'importReview' | 'agentReview'>, description?: string, finalCheck?: () => AskFirstRefusal | undefined): Promise<CheckedAskFirstOutcome>;
export async function askFirst(agentId: string, toolName: string, args: Record<string, unknown>, asks: AskedAction[], context?: string, review?: Pick<GrantRequest, 'importReview' | 'agentReview'>, description?: string, finalCheck?: () => AskFirstRefusal | undefined): Promise<CheckedAskFirstOutcome> {
  const outcome = await askFirstOnce(agentId, toolName, args, asks, context, review, description, finalCheck);
  noteAskOutcome(outcome.kind);
  return outcome;
}

/** Main-only saved actor placement. Does not register a caller or answer an Ask. */
export async function askFirstForSavedActor(actor: { agentId: string; projectPath: string }, name: string, args: Record<string, unknown>, asks: AskedAction[], context: string, description: string, finalCheck: () => AskFirstRefusal | undefined): Promise<CheckedAskFirstOutcome> {
  const outcome = await askFirstOnce(actor.agentId, name, args, asks, context, undefined, description, finalCheck, actor.projectPath);
  noteAskOutcome(outcome.kind);
  return outcome;
}

async function askFirstOnce(agentId: string, toolName: string, args: Record<string, unknown>, asks: AskedAction[], context?: string, review?: Pick<GrantRequest, 'importReview' | 'agentReview'>, description?: string, finalCheck?: () => AskFirstRefusal | undefined, savedProjectPath?: string): Promise<CheckedAskFirstOutcome> {
  const key = callKey(agentId, toolName, args);
  const scope: CallApprovalScope = { context: context ?? callKey(agentId, toolName, { args, asks }), asks: asks.map(({ action, where }) => ({ action, where })) };
  const approval = consumeCallApprovalScope(key);
  if (approval?.scope.context === scope.context
    && asks.every((ask) => approval.scope.asks.some((original) => original.action === ask.action && original.where === ask.where))) {
    appLog('core:mcp', 'info', 'Ask-first call approved by the user', { meta: { agentId, toolName } });
    return { kind: 'approved', approval };
  }
  const projectPath = savedProjectPath ?? agentRegistry.get(agentId)?.projectPath;
  if (!projectPath) {
    return { kind: 'asked', text: 'This call needs the user\'s approval, and Clubhouse couldn\'t place your request. Ask the user directly.' };
  }
  const plain = description === undefined ? await describedArgs(toolName, args) : { detail: description, argumentsText: argsText(toolName, args) };
  // Run for another computer's Dispatcher (#4138): Needs you says so. Labelling only; the key and approval are unchanged.
  const origin = remoteAskOrigin();
  const described = origin ? { ...plain, detail: `Asked from another computer: ${origin.name} on ${origin.machineName}. ${plain.detail ?? ''}`.trim() } : plain;
  const details = [described.detail, described.argumentsText].filter(Boolean).join('\n\n') || undefined;
  if (details && details.length > GRANT_REQUEST_DETAILS_MAX) {
    return { kind: 'asked', text: 'This call needs the user\'s approval, and its arguments are too long for them to review. Make smaller calls, or ask the user directly.' };
  }
  const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim().slice(0, GRANT_REQUEST_REASON_MAX) : undefined;
  const agentName = await agentNameOf(agentId, projectPath);
  const refusal = finalCheck?.();
  if (refusal?.refuse) return { kind: 'refused', refusal };
  const recorded = recordGrantRequest(key, {
    kind: 'call',
    agentId,
    agentName,
    projectPath,
    actions: [...new Set(asks.map((a) => a.action))],
    where: [...new Set(asks.map((a) => a.where))].join(', '),
    toolName,
    ...(details && { details, ...described }),
    ...(reason && { reason }),
    ...review,
  }, Date.now(), scope);
  if (recorded.ok === false) {
    return { kind: 'asked', text: `You already have ${recorded.waiting} requests waiting for the user. Wait for an answer before asking again.` };
  }
  appLog('core:mcp', 'info', 'Ask-first call sent to the user', {
    meta: { agentId, toolName, requestId: recorded.request.requestId, reused: recorded.reused },
  });
  const needs = asks.map((a) => `${GRANT_ACTION_LABELS[a.action] ?? a.action} (${a.action}) on ${a.where}`).join('; ');
  const exactGrant = [...new Set(asks.filter((a) => a.requestTarget === 'remote_dispatcher')
    .map((a) => `This call needs action="${a.action}", target="remote_dispatcher" if you use request_grant.`))].join(' ');
  return {
    kind: 'asked',
    created: !recorded.reused,
    text: `Not done yet: this needs the user's approval (${needs}). It's waiting in their Needs you list${recorded.reused ? ' (you asked already)' : ''}. `
      + 'Clubhouse will message you when they answer. If they allow it, make the same call again with the same arguments; it goes through once.'
      + (exactGrant ? ` ${exactGrant}` : ''),
  };
}
