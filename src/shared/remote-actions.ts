import type { ActionInput, ActionOwnerUsage, ActionRun, ActionView } from './actions';

export interface RemoteActionView extends ActionView { revision: string }
export interface ActionsHostContext {
  projects: Array<{ id: string; name: string }>;
  agents: Array<{ id: string; name: string; projectId: string; worktreePath?: string; parentAgentId?: string; quick?: boolean }>;
  groupProjects: Array<{ id: string; name: string }>;
  devices: Array<{ fingerprint: string; alias: string; role: string | null; kind?: string }>;
  orchestrators: Array<{ id: string; displayName: string }>;
  dispatcherName?: string;
}
export interface RemoteActionsCatalog { actions: RemoteActionView[]; usage: ActionOwnerUsage[]; context: ActionsHostContext }
export type HumanActionChange =
  | { type: 'create'; input: ActionInput; groupProjectId?: string }
  | { type: 'update'; id: string; input: ActionInput; expected?: string }
  | { type: 'enable'; id: string; enabled: boolean; expected?: string }
  | { type: 'delete' | 'run'; id: string; expected?: string };
export interface RemoteActionAdmission { operation: string; admission: string }
export interface RemoteActionIntent extends RemoteActionAdmission { change: HumanActionChange }
export interface RemoteActionReceipt {
  operation: string;
  state: 'pending' | 'completed' | 'rejected';
  action?: RemoteActionView;
  runId?: string;
  error?: string;
  detail?: string;
}
export type RemoteActionHistory = ActionRun[];
