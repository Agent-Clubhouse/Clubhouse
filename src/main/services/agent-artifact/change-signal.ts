/** A leaf subscription so Annex can listen without loading the artifact engine. */
export interface AgentArtifactSummary {
  artifactId: string;
  agentId: string;
  projectId: string;
  title: string;
  version: number;
  latestVersion: number;
  versions: number[];
  digest: string;
  bytes: number;
  fileCount: number;
  createdAt: number;
}
export interface AgentArtifactChange extends AgentArtifactSummary {
  action: 'published' | 'data' | 'cleared' | 'deleted' | 'comments';
  dataRevision: number;
  clearGeneration: number;
}

const listeners = new Set<(change: AgentArtifactChange) => void>();

export function onAgentArtifactChange(listener: (change: AgentArtifactChange) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function emitAgentArtifactChange(describe: () => AgentArtifactChange | undefined): void {
  if (!listeners.size) return;
  try {
    const change = describe();
    if (change) for (const listener of listeners) listener(change);
  } catch {
    // telemetry-exempt: a notification failure must not fail a durable commit or log private metadata.
  }
}
