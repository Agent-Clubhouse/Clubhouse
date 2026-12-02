/** Where Needs you shows a waiting request: shared by devices and list_pending_approvals (#4011). */
import { DISPATCHER_PROJECT_ID } from '../../shared/dispatcher-types';
import { getDispatcherChatPath, getDispatcherPath, getDispatcherState } from './dispatcher/dispatcher-service';
import type { GrantRequestPlaces } from './mobile-grant-requests';

export function grantRequestPlaces(projects: ReadonlyArray<{ id: string; path: string }>): GrantRequestPlaces {
  const state = getDispatcherState();
  const shown = (state.enabled || state.running) && !!state.chatAgentId;
  return { projects, app: { projectId: '__app__', agentId: '__app__' }, dispatcher: shown ? {
    projectId: DISPATCHER_PROJECT_ID, paths: [getDispatcherPath(), getDispatcherChatPath()], agentId: state.chatAgentId!,
    askingIds: [state.agentId, state.chatAgentId].filter((id): id is string => !!id),
  } : null };
}
