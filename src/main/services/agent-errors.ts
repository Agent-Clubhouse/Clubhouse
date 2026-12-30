import type { DurableAgentConfig } from '../../shared/types';

// Only fixed, path-free messages belong here. These refusals can reach remote clients.
export class FolderInspectionRefusal extends Error {}

export const INTERRUPTED_HELPER_TARGET = 'Clubhouse could not verify the original repository for this interrupted helper. Review its folder and branch, or choose Leave files.';

// Startup held this helper because its saved target can name a different
// repository. Neither an absent checkout nor a matching branch restores proof.
export function hasUnverifiedHelperTarget(agent: DurableAgentConfig): boolean {
  return !!(agent.controllerHelper && agent.targetProjectPath && agent.creation?.cleanupPending);
}

// Only these two fixed additions may extend a recorded approval refusal.
export const TRASH_RECOVERY = ' Earlier deliveries were already moved to Trash and can be restored from there.';
export const GIT_REMOVAL_RECOVERY = ' Git removal may be incomplete. Check the folder and its Git registration.';

export class AgentNotFoundError extends Error {
  constructor() {
    super('Agent not found');
    this.name = 'AgentNotFoundError';
  }
}

export class ManagedAgentClubhouseFeaturesError extends Error {
  constructor() {
    super("Clubhouse features are part of a managed agent's setup");
    this.name = 'ManagedAgentClubhouseFeaturesError';
  }
}

export class OrchestratorNotFoundError extends Error {
  constructor() {
    super('Orchestrator not found');
    this.name = 'OrchestratorNotFoundError';
  }
}
