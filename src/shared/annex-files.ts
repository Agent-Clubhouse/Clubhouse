import type { FileNode, FileSearchOptions, FileSearchResult } from './types';

export const ANNEX_FILE_LIMITS = { protocol: 1, stagedWriteBytes: 8 * 1024 * 1024, stagedSessions: 8, stagedDiskBytes: 64 * 1024 * 1024, stagedIdleMs: 30000, chunkBytes: 256 * 1024, reviewBytes: 64 * 1024 * 1024, pageEntries: 500, writeBytes: 512 * 1024, sessionTtlMs: 300000 } as const;
export interface RemoteFileRequest {
  op: 'capabilities' | 'tree' | 'read' | 'list' | 'stat' | 'write' | 'mkdir' | 'delete' | 'rename' | 'copy' | 'search' | 'saveBegin' | 'saveChunk' | 'saveCommit' | 'saveStatus' | 'saveAbort' | 'saveCheck';
  path?: string;
  /** Only a currently registered agent in this project can select another root. */
  agentId?: string;
  /** Host root identity captured when this Files API was created. */
  root?: string;
  destination?: string;
  content?: string;
  data?: string;
  total?: number;
  digest?: string;
  offset?: number;
  length?: number;
  version?: string;
  readToken?: string;
  session?: string;
  cursor?: string;
  depth?: number;
  includeHidden?: boolean;
  query?: string;
  options?: FileSearchOptions;
}
export interface RemoteFileChunk { data: string; encoding: 'base64'; offset: number; length: number; total: number; eof: boolean; version: string; session: string; name: string; mime: string; }
export interface RemoteDirectoryPage { entries: FileNode[]; cursor?: string; truncated: boolean; version: string; }
export interface RemoteFileStat { size: number; isDirectory: boolean; isFile: boolean; modifiedAt: number; version: string; }
export interface RemoteSaveDisposition { session: string; state: 'receiving' | 'committing' | 'committed' | 'aborted' | 'failed' | 'unknown'; offset: number; reason?: string; version?: string; readToken?: string; }
export interface RemoteFileResults {
  saveCheck: { supported: boolean; reason?: string; maximumBytes: number };
  saveBegin: RemoteSaveDisposition; saveChunk: RemoteSaveDisposition; saveCommit: RemoteSaveDisposition; saveStatus: RemoteSaveDisposition; saveAbort: RemoteSaveDisposition;
  capabilities: typeof ANNEX_FILE_LIMITS;
  tree: FileNode[];
  read: RemoteFileChunk;
  list: RemoteDirectoryPage;
  stat: RemoteFileStat;
  write: null; mkdir: null; delete: null; rename: null; copy: null;
  search: FileSearchResult;
}
