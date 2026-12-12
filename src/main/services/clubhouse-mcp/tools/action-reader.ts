/** The ordinary MCP projection, shared by local and explicitly admitted foreign readers. */
import * as actions from '../../actions';
import { parseAgentAddress } from '../../../../shared/agent-address';
import { ActionError, describeAction, type Action, type ActionOwner, type ActionView } from '../../../../shared/actions';

export function canSeeAction(action: Pick<Action, 'owner'> & Partial<Pick<Action, 'trigger'>>, reader: ActionOwner): boolean {
  if (action.trigger?.kind === 'event' && action.trigger.source.kind === 'device' && !actions.canReadDevices(reader)) return false;
  return action.owner.kind !== 'app' && (action.trigger?.kind !== 'event' || action.trigger.source.kind !== 'any' || actions.canWatchAgentActivity(reader));
}

/** How a watcher is set up: what a reader who can't read its board still gets (#3672). */
type SetupField = 'id' | 'name' | 'trigger' | 'steps' | 'overlap' | 'owner' | 'quickAccess' | 'endsAt' | 'maxRuns' | 'subscription' | 'createdAt';

/**
 * A board watcher as a reader who can't read that board sees it: its setup only, and
 * `activity: 'withheld'` in place of whether it is on or running, when it last changed, its
 * runs, its last run and what set it off, why it is off and its last problem. Nothing stands
 * in for them, and which fields are present never depends on them.
 */
export type WithheldActionView = Pick<ActionView, SetupField> & { description: string; activity: 'withheld' };
export type ReaderActionView = (ActionView & { description: string }) | WithheldActionView;

function withheldAction(view: ActionView): WithheldActionView {
  // The switch and when the action last changed are left out for every watcher: a run limit, or
  // Clubhouse turning it off, moves them, so even their presence could tell what it did.
  // Its limit as set, never a remaining count: describeAction would work one out from runsUsed.
  const limit = view.maxRuns !== undefined ? `. Up to ${view.maxRuns} run${view.maxRuns === 1 ? '' : 's'}` : '';
  const described = describeAction({ trigger: view.trigger, steps: view.steps, subscription: view.subscription, owner: view.owner, endsAt: view.endsAt }, actions.actionNames());
  return {
    id: view.id, name: view.name, trigger: view.trigger, steps: view.steps, overlap: view.overlap, owner: view.owner,
    ...(view.quickAccess !== undefined && { quickAccess: view.quickAccess }),
    ...(view.endsAt !== undefined && { endsAt: view.endsAt }),
    ...(view.maxRuns !== undefined && { maxRuns: view.maxRuns }),
    ...(view.subscription && { subscription: view.subscription }),
    createdAt: view.createdAt,
    description: `${described}${limit}`,
    activity: 'withheld',
  };
}

/**
 * Preserve reader-scoped source/device/event/history redaction; never use the human projection.
 * `reader` comes from the caller's authenticated binding (actionScope, or the admitted remote
 * address), never its input. A board watcher's activity is only for a reader who may read
 * that board (#3672).
 */
export function presentAction(view: ActionView, reader: ActionOwner): ReaderActionView {
  if (!actions.readsActionBoard(reader, view)) return withheldAction(view);
  const { lastRun: _lastRun, ...action } = view;
  const lastRun = actions.actionHistory(view.id, reader)[0];
  return { ...action, ...(lastRun && { lastRun }), description: describeAction(view, actions.actionNames()) };
}

/** No implicit person or Dispatcher context. Authorization belongs to the calling adapter. */
export function readActionCatalogForReader(reader: ActionOwner): { count: number; actions: ReaderActionView[]; hiddenCount?: number } {
  if (!reader || reader.kind !== 'agent' || typeof reader.agentId !== 'string' || !reader.agentId) {
    throw new ActionError('not_allowed', 'An explicit agent reader is required.');
  }
  const rows = actions.listActions();
  const visible = rows.filter(row => canSeeAction(row, reader)).map(row => presentAction(row, reader));
  return { count: visible.length, actions: visible, ...(!parseAgentAddress(reader.agentId).machine && { hiddenCount: rows.length - visible.length }) };
}
