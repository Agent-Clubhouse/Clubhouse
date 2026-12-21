/** Agent Artifacts v1. Deliberately independent of handoff/File Offers. */
export const AGENT_ARTIFACT_CAPS = Object.freeze({
  snapshotBytes: 32 * 1024 * 1024, files: 500, depth: 16, pathBytes: 240,
  retainedBytes: 256 * 1024 * 1024, chunkBytes: 192 * 1024,
  storeBytes: 5 * 1024 * 1024, keys: 1024, keyBytes: 256, valueBytes: 256 * 1024,
  envelopeBytes: 512 * 1024, jsonDepth: 32, subscribers: 16, deltaKeys: 64,
});
export type ArtifactJson = null | boolean | number | string | ArtifactJson[] | { [key: string]: ArtifactJson };
export interface AgentArtifactIdentity { hostId: string; pairingIncarnation: string; projectId: string; agentId: string; artifactId: string }
export interface AgentArtifactManifestEntry { name: string; bytes: number; digest: string; blob: string }
export interface AgentArtifactVersion extends AgentArtifactIdentity {
  version: number; title: string; createdAt: number; digest: string; bytes: number;
  entries: readonly AgentArtifactManifestEntry[];
}
export interface AgentArtifactMetadata extends AgentArtifactIdentity { title: string; versions: readonly number[]; latestVersion: number }
export interface AgentArtifactFence extends AgentArtifactIdentity {
  ownerWindow: number; version: number; documentGeneration: string; clearGeneration: number;
  connectionGeneration: string; agentGeneration: string;
}
export type AgentArtifactDataOperation = { op: 'get' | 'delete'; key: string } | { op: 'set'; key: string; value: ArtifactJson } |
  { op: 'list'; prefix: string; cursor?: string; limit?: number };
export interface AgentArtifactKeyRevision { key: string; revision: number; deleted: boolean }
export interface AgentArtifactDataValue { value: ArtifactJson | null; exists: boolean; revision: number; dataRevision: number; clearGeneration: number }
export interface AgentArtifactDataPage { keys: AgentArtifactKeyRevision[]; cursor: string | null; dataRevision: number; clearGeneration: number }
export interface AgentArtifactDelta { fromRevision: number; dataRevision: number; clearGeneration: number; reset: boolean; keys: AgentArtifactKeyRevision[] }
export interface AgentArtifactDiff { dataRevision: number; clearGeneration: number; cleared: boolean; changes: Array<AgentArtifactKeyRevision & { value?: ArtifactJson }> }
export interface AgentArtifactRect { x: number; y: number; width: number; height: number }
export interface AgentArtifactAnchor { selector: string; textQuote: string; offset: number; rect: AgentArtifactRect }
export interface AgentArtifactObservation { token: string; anchor: AgentArtifactAnchor; documentGeneration: string }
export interface AgentArtifactPin { id: string; version: number; anchor: AgentArtifactAnchor; detached: boolean; comment: string }
export interface AgentArtifactConfirmation { token: string; kind: 'comment' | 'send-changes'; payload: string; expiresAt: number }
export interface AgentArtifactConsent { enabled: boolean; version: number; disclosure: string }
export interface AgentArtifactStorageRow extends AgentArtifactIdentity { snapshotBytes: number; dataBytes: number; commentBytes: number; versions: number[]; clearGeneration: number }
export interface AgentArtifactsCapability { version: 1; snapshot: boolean; data: boolean; subscribe: boolean; caps: typeof AGENT_ARTIFACT_CAPS }
export interface AgentArtifactChunk { version: 1; transfer: string; entry: number; offset: number; bytes: string; done: boolean }
export interface AgentArtifactApi {
  list(): Promise<AgentArtifactMetadata[]>;
  open(artifactId: string, version: number): Promise<{ view: string; documentGeneration: string }>;
  close(view: string): Promise<void>;
  consent(view: string, enabled: boolean): Promise<AgentArtifactConsent>;
  observe(view: string, x: number, y: number): Promise<AgentArtifactObservation | null>;
  previewComment(view: string, observationToken: string, comment: string): Promise<AgentArtifactConfirmation>;
  previewChanges(view: string): Promise<AgentArtifactConfirmation>;
  pins(view: string): Promise<AgentArtifactPin[]>;
  confirm(token: string): Promise<void>;
  storage(): Promise<AgentArtifactStorageRow[]>;
  clear(artifactId: string): Promise<void>;
  deleteSnapshots(artifactId: string): Promise<void>;
}
