export const REMOTE_FILE_WATCH_LIMITS = {
  version: 1, debounceMs: 200, pending: 1000, events: 256, responseBytes: 256 * 1024,
  pathBytes: 4096, perWindow: 8, perPair: 16, host: 64, leaseMs: 60_000, pollMs: 20_000,
} as const;
export interface RemoteFileWatchTarget { projectId: string; agentId?: string; root?: string }
export interface RemoteFileWatchIntent { version: 1; target: RemoteFileWatchTarget; glob: string }
export interface RemoteFileWatchTicket { version: 1; watch: string; token: string; generation: string }
export interface RemoteFileWatchEvent { type: 'created' | 'modified' | 'deleted'; path: string }
export interface RemoteFileWatchBatch { version: 1; watch: string; generation: string; sequence: number; events: RemoteFileWatchEvent[]; state: 'active' | 'reset' | 'closed'; error?: string }
