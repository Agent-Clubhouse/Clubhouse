import type { InstallationOwner } from '../../../shared/mcp-installation';

/** Installation route policy by launch mechanism. Unlisted routes are unsupported. */
export const INSTALLATION_ROUTES = Object.freeze({
  'Terminal / PTY with project file discovery': 'DISABLED',
  'Terminal / PTY with local configuration overlays': 'DISABLED',
  'Terminal / PTY with additional configuration': 'DISABLED',
  'Terminal / PTY with workspace merge': 'DISABLED',
  'Terminal wrapper or direct command line': 'DISABLED',
  'Headless prompt, automatic run or single command': 'DISABLED',
  'Quick or temporary session in any mode': 'Unsupported',
  'Fresh chat through an in-process SDK': 'DISABLED',
  'Fresh chat through a serialized stream': 'DISABLED',
  'Fresh chat through a thread or shared runtime': 'DISABLED',
  'Fresh chat through an SDK server map': 'DISABLED',
  'Fresh chat through a conversation protocol': 'DISABLED',
  'Cold resume or explicit reopen in any mode': 'DISABLED',
  'Warm resume, load or continue in any mode': 'DISABLED',
  'Implicit resume, fork, replay or fallback to a new session': 'DISABLED',
  'Restart, provider change or mode switch': 'DISABLED',
  'Direct server, shared daemon or built-in bridge fallback': 'Unsupported',
});

export function sameOwner(a: InstallationOwner, b: InstallationOwner): boolean {
  return a.hostInstance === b.hostInstance && a.projectRegistration === b.projectRegistration
    && a.agentIncarnation === b.agentIncarnation;
}
