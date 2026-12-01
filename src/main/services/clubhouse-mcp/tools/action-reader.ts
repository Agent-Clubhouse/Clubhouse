/** The ordinary MCP projection, shared by local and explicitly admitted foreign readers. */
import * as actions from '../../actions';
import { parseAgentAddress } from '../../../../shared/agent-address';
import { ActionError, describeAction, type Action, type ActionOwner, type ActionView } from '../../../../shared/actions';

export function canSeeAction(action: Pick<Action, 'owner'> & Partial<Pick<Action, 'trigger'>>, reader: ActionOwner): boolean {
  if (action.trigger?.kind === 'event' && action.trigger.source.kind === 'device' && !actions.canReadDevices(reader)) return false;
  return action.owner.kind !== 'app' && (action.trigger?.kind !== 'event' || action.trigger.source.kind !== 'any' || actions.canWatchAgentActivity(reader));
}

/** Preserve reader-scoped source/device/event/history redaction; never use the human projection. */
export function presentAction(view: ActionView, reader: ActionOwner): ActionView & { description: string } {
  const { lastRun: _lastRun, ...action } = view;
  const lastRun = actions.actionHistory(view.id, reader)[0];
  return { ...action, ...(lastRun && { lastRun }), description: describeAction(view, actions.actionNames()) };
}

/** No implicit person or Dispatcher context. Authorization belongs to the calling adapter. */
export function readActionCatalogForReader(reader: ActionOwner): { count: number; actions: Array<ActionView & { description: string }>; hiddenCount?: number } {
  if (!reader || reader.kind !== 'agent' || typeof reader.agentId !== 'string' || !reader.agentId) {
    throw new ActionError('not_allowed', 'An explicit agent reader is required.');
  }
  const rows = actions.listActions();
  const visible = rows.filter(row => canSeeAction(row, reader)).map(row => presentAction(row, reader));
  return { count: visible.length, actions: visible, ...(!parseAgentAddress(reader.agentId).machine && { hiddenCount: rows.length - visible.length }) };
}
