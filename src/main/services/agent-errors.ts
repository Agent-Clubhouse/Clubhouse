// Only fixed, path-free messages belong here. These refusals can reach remote clients.
export class FolderInspectionRefusal extends Error {}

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
