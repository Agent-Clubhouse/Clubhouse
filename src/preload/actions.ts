import { ipcRenderer } from 'electron';
import { IPC } from '../shared/ipc-channels';
import { subscription } from './subscription';
import type { ActionDryRunReport, ActionInput, ActionOwnerUsage, ActionRun } from '../shared/actions';
import type { ActionView } from '../shared/actions/view';

export const actions = {
  actions: {
    list: (): Promise<ActionView[]> => ipcRenderer.invoke(IPC.ACTIONS.LIST),
    create: (input: ActionInput, groupProjectId?: string): Promise<ActionView> => ipcRenderer.invoke(IPC.ACTIONS.CREATE, input, groupProjectId),
    update: (id: string, input: ActionInput): Promise<ActionView> => ipcRenderer.invoke(IPC.ACTIONS.UPDATE, id, input),
    setEnabled: (id: string, enabled: boolean): Promise<ActionView> => ipcRenderer.invoke(IPC.ACTIONS.SET_ENABLED, id, enabled),
    delete: (id: string): Promise<void> => ipcRenderer.invoke(IPC.ACTIONS.DELETE, id),
    runNow: (id: string): Promise<{ runId: string }> => ipcRenderer.invoke(IPC.ACTIONS.RUN_NOW, id),
    dryRun: (id: string): Promise<ActionDryRunReport> => ipcRenderer.invoke(IPC.ACTIONS.RUN_NOW, id, true),
    dryRunDraft: (input: ActionInput, id?: string, groupProjectId?: string): Promise<ActionDryRunReport> =>
      ipcRenderer.invoke(IPC.ACTIONS.RUN_NOW, id ?? 'draft', true, { input, fresh: id === undefined, groupProjectId }),
    history: (id: string): Promise<ActionRun[]> => ipcRenderer.invoke(IPC.ACTIONS.HISTORY, id),
    usage: (): Promise<ActionOwnerUsage[]> => ipcRenderer.invoke(IPC.ACTIONS.USAGE),
    onChanged: subscription(IPC.ACTIONS.CHANGED),
  },
};
