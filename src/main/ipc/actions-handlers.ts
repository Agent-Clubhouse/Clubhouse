/**
 * IPC for Settings > Actions (#2918). Everything a window does here, it does
 * as the person: actions it creates are owned by "You".
 */

import { IPC } from '../../shared/ipc-channels';
import { booleanArg, objectArg, stringArg, type ArgValidator } from './validation';
import { handleWithEvent, lazyHostService } from './handle';

const withActions = lazyHostService(() => import(/* webpackChunkName: "actions" */ '../services/actions'));

function handleAction<Args extends unknown[]>(
  channel: string,
  args: { [K in keyof Args]: ArgValidator<Args[K]> },
  run: (actions: typeof import('../services/actions'), ...args: Args) => unknown,
): void {
  handleWithEvent(channel, args, (event, ...checked) => withActions(event, channel, actions => run(actions, ...checked)));
}

let registered = false;

export function registerActionsHandlers(): void {
  if (registered) return;
  registered = true;

  const id = stringArg({ minLength: 1, maxLength: 200 });
  handleAction(IPC.ACTIONS.LIST, [], actions => actions.listActions());
  handleAction(IPC.ACTIONS.USAGE, [], actions => actions.actionUsage());
  handleAction(IPC.ACTIONS.CREATE,
    [objectArg<Record<string, unknown>>(), stringArg({ minLength: 1, maxLength: 200, optional: true })],
    (actions, input, groupProjectId) => groupProjectId
      ? actions.createGroupProjectAction(input, groupProjectId)
      : actions.createAction(input, { kind: 'user' }));
  handleAction(IPC.ACTIONS.UPDATE, [id, objectArg<Record<string, unknown>>()],
    (actions, id, input) => actions.changeActionOnHost(id, () => actions.updateAction(id, input)));
  handleAction(IPC.ACTIONS.SET_ENABLED, [id, booleanArg()],
    (actions, id, enabled) => actions.changeActionOnHost(id, () => actions.setActionEnabled(id, enabled)));
  handleAction(IPC.ACTIONS.DELETE, [id],
    (actions, id) => actions.changeActionOnHost(id, () => actions.deleteAction(id)));
  handleAction(IPC.ACTIONS.RUN_NOW, [id, booleanArg({ optional: true }), objectArg<{ input: unknown; fresh: boolean; groupProjectId?: string }>({ optional: true })],
    (actions, id, dryRun, draft) => {
      if (draft !== undefined) {
        if (!dryRun || typeof draft.fresh !== 'boolean') throw new Error('Action drafts can only be previewed.');
        if (draft.groupProjectId !== undefined) stringArg({ minLength: 1, maxLength: 200 })(draft.groupProjectId, 'groupProjectId');
        return actions.dryRunActionDraft(draft.input, draft.fresh ? undefined : id, draft.groupProjectId);
      }
      return dryRun ? actions.runActionNow(id, { dryRun: true }) : actions.changeActionOnHost(id, () => actions.runActionNow(id));
    });
  handleAction(IPC.ACTIONS.HISTORY, [id], (actions, id) => actions.actionHistory(id));
}
