export const REMOTE_FILE_WATCH_LIMITS = {
  version: 1, debounceMs: 200, pending: 1000, events: 256, responseBytes: 256 * 1024,
  pathBytes: 4096, perWindow: 8, perPair: 16, host: 64, leaseMs: 60_000, pollMs: 20_000, reversePollMs: 10_000, reversePolls: 4, tombstonesPerPair: 16,
} as const;
export interface RemoteFileWatchTarget { projectId: string; agentId?: string; root?: string }
export interface RemoteFileWatchIntent { version: 1; target: RemoteFileWatchTarget; glob: string }
export interface RemoteFileWatchTicket { version: 1; watch: string; token: string; generation: string }
export interface RemoteFileWatchEvent { type: 'created' | 'modified' | 'deleted'; path: string }
export interface RemoteFileWatchBatch { version: 1; watch: string; generation: string; sequence: number; events: RemoteFileWatchEvent[]; state: 'active' | 'reset' | 'closed'; error?: string }
/** Main keeps the host credential private; renderer messages carry only its local watch id. */
export interface RemoteFileWatchUpdate { watch: string; state: RemoteFileWatchBatch['state']; events: RemoteFileWatchEvent[]; error?: string }
export interface RemoteFileWatchCredential extends RemoteFileWatchTicket { version: 1; window: string }
export const REMOTE_FILE_WATCH_HEADER = 'x-clubhouse-file-watch';
const WATCH_UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
/** The one strict lowercase v4 check for watch, generation and window ids. */
export function isRemoteWatchUuid(value: unknown): value is string { return typeof value === 'string' && WATCH_UUID.test(value); }
export function isRemoteWatchTicket(raw: unknown): raw is RemoteFileWatchTicket {
  const v = raw as RemoteFileWatchTicket | null;
  return !!v && v.version === 1 && WATCH_UUID.test(v.watch) && WATCH_UUID.test(v.generation) && typeof v.token === 'string' && /^[a-f0-9]{64}$/.test(v.token);
}
export function parseRemoteWatchIntent(raw: unknown): RemoteFileWatchIntent {
  const v = raw as RemoteFileWatchIntent | null;
  if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).some(k => !['version', 'target', 'glob'].includes(k)) || v.version !== 1
    || typeof v.glob !== 'string' || !v.glob || new TextEncoder().encode(v.glob).length > REMOTE_FILE_WATCH_LIMITS.pathBytes || v.glob.includes('\0')
    || !v.target || typeof v.target !== 'object' || Array.isArray(v.target) || Object.keys(v.target).some(k => !['projectId', 'agentId', 'root'].includes(k))
    || typeof v.target.projectId !== 'string' || !v.target.projectId || v.target.projectId.length > 256
    || v.target.agentId !== undefined && (typeof v.target.agentId !== 'string' || !v.target.agentId || v.target.agentId.length > 256)
    || v.target.root !== undefined && (typeof v.target.root !== 'string' || !v.target.root || new TextEncoder().encode(v.target.root).length > REMOTE_FILE_WATCH_LIMITS.pathBytes)
    || [v.target.projectId, v.target.agentId, v.target.root].some(s => s?.includes('\0'))) throw new Error('watch_invalid');
  return { version: 1, target: { projectId: v.target.projectId, ...(v.target.agentId !== undefined && { agentId: v.target.agentId }), ...(v.target.root !== undefined && { root: v.target.root }) }, glob: v.glob };
}

/** Fixed private header: never a query parameter, renderer field or generic authorization token. */
export function parseRemoteWatchCredential(header: unknown): RemoteFileWatchCredential {
  if (typeof header !== 'string' || new TextEncoder().encode(header).length > 1024) throw new Error('watch_invalid');
  let value: RemoteFileWatchCredential;
  try { value = JSON.parse(header); } catch { throw new Error('watch_invalid'); }
  if (!isRemoteWatchTicket(value) || Object.keys(value).some(k => !['version', 'watch', 'token', 'generation', 'window'].includes(k))
    || typeof value.window !== 'string' || !WATCH_UUID.test(value.window)) throw new Error('watch_invalid');
  return value;
}
