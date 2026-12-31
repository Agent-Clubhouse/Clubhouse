import { agentRegistry } from '../agent-registry';
import { approvalCovers, callApprovalVersion, type ConsumedCallApproval } from '../grant-requests';
import { askFirst } from './ask-first';
import type { AskedAction, GrantCheck } from './grant-check';
import { assertRemoteManagementAuthority } from '../remote-management-authority';

export class IsolationReviewRefused extends Error {}

/** An isolation opt-out always has a one-shot review, including when the
 * ordinary capability grant is already Allow. */
export async function reviewIsolationChange(
  callerId: string, tool: string, args: Record<string, unknown>, context: string,
  check: GrantCheck, optOut?: AskedAction,
): Promise<{ asked: string } | { assertAllowed: (fresh: GrantCheck, freshContext: string) => void; approval?: ConsumedCallApproval }> {
  const caller = agentRegistry.get(callerId);
  const version = callApprovalVersion(callerId);
  const assertCurrent = () => {
    assertRemoteManagementAuthority();
    if (agentRegistry.get(callerId) !== caller || callApprovalVersion(callerId) !== version) {
      throw new IsolationReviewRefused('The caller or permissions changed. Request approval again.');
    }
  };
  assertCurrent();
  if (check.ok === false && check.reason !== 'ask_first') throw new IsolationReviewRefused(check.message);
  const asks = check.ok === false ? [...check.asks] : [];
  if (optOut && !asks.some(({ action, where }) => action === optOut.action && where === optOut.where)) asks.push(optOut);
  let approval: ConsumedCallApproval | undefined;
  if (asks.length > 0) {
    const outcome = await askFirst(callerId, tool, args, asks, context, undefined,
      optOut ? 'Turn off Isolate MCPs. The affected managed setup can load personal connectors and ambient MCP servers on future launches.' : undefined,
      () => { assertCurrent(); return undefined; });
    if (outcome.kind === 'asked') return { asked: outcome.text };
    if (outcome.kind === 'refused') throw new IsolationReviewRefused(outcome.refusal.message);
    approval = outcome.approval;
  }
  return { approval, assertAllowed: (fresh, freshContext) => {
    assertCurrent();
    if (freshContext !== context) throw new IsolationReviewRefused('The reviewed choices changed. Request approval again.');
    if (optOut && (!approval || !approvalCovers(approval, context, [optOut]))) throw new IsolationReviewRefused('Turning off Isolate MCPs needs human approval.');
    if (fresh.ok === false && (fresh.reason !== 'ask_first' || !approval || !approvalCovers(approval, context, fresh.asks))) {
      throw new IsolationReviewRefused(fresh.message);
    }
  } };
}
