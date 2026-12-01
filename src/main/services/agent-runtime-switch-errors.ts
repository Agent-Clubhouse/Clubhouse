import { AgentResumeError, AgentTransitionError } from './agent-transition';

/** Human-facing outcomes shared by the local and remote runtime-switch entry points. */
export function runtimeSwitchErrorDetails(error: unknown): { code: string; status: 409; message: string } | null {
  if (error instanceof AgentTransitionError) return {
    code: error.code,
    status: 409,
    message: 'Another agent change is in progress. Nothing was changed by this request. Wait for it to finish, then try again.',
  };
  if (error instanceof AgentResumeError) return {
    code: error.code,
    status: 409,
    message: error.code === 'resume_unverified'
      ? 'The previous runtime stopped, but its session could not be verified. Nothing was restarted. Check the host before waking the agent.'
      : 'The previous runtime stopped, but its session could not be resumed. Nothing was restarted. Check the host before waking the agent.',
  };
  return null;
}
