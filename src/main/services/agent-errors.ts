// Only fixed, path-free messages belong here. These refusals can reach remote clients.
export class FolderInspectionRefusal extends Error {}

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
