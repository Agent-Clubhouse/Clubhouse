/**
 * The remote MCP servers each agent has: settings and what was last seen, in
 * one file. No tokens, client secrets or answers from a service: those are in
 * `secrets.ts` or nowhere.
 */
import * as fs from 'fs';
import * as path from 'path';
import { isRecord } from '../../../shared/records';
import type { RemoteMcpServerInput } from '../../../shared/remote-mcp';
import { replaceFile } from '../../util/atomic-file';
import { serialQueue } from '../../util/serial-queue';
import { readStateFile } from '../../util/state-file-backup';
import type { WatchState } from './changes';
import type { RemoteTool } from './mcp-client';

export interface RemoteMcpEntry extends RemoteMcpServerInput {
  id: string;
  agentId: string;
  /** Set by a sign-in, cleared by Disconnect. The sign-in itself is in the secret store. */
  signedIn: boolean;
  /** The service refused the saved sign-in. */
  needsReconnect: boolean;
  /** The service's tools when last listed, so an agent has them from its first moment. */
  tools: RemoteTool[];
  watch?: WatchState;
}

export interface RemoteMcpStore {
  load(): Promise<void>;
  all(): readonly RemoteMcpEntry[];
  get(agentId: string, id: string): RemoteMcpEntry | undefined;
  /** Replaces one entry, or removes it with undefined. Resolves once it is on disk; a failed write changes nothing. */
  put(agentId: string, id: string, change: (current: RemoteMcpEntry | undefined) => RemoteMcpEntry | undefined): Promise<RemoteMcpEntry | undefined>;
}

function parse(raw: string): RemoteMcpEntry[] {
  const value: unknown = JSON.parse(raw);
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.servers)
    || !value.servers.every((s) => isRecord(s) && typeof s.id === 'string' && typeof s.agentId === 'string' && typeof s.url === 'string' && isRecord(s.wake) && Array.isArray(s.tools))) {
    throw new Error('Unexpected remote MCP server file contents');
  }
  return value.servers as RemoteMcpEntry[];
}

export function createRemoteMcpStore(file: () => string): RemoteMcpStore {
  let entries: readonly RemoteMcpEntry[] = [];
  let loading: Promise<void> | undefined;
  const inOrder = serialQueue();
  const is = (agentId: string, id: string) => (entry: RemoteMcpEntry): boolean => entry.agentId === agentId && entry.id === id;

  const load = (): Promise<void> => {
    loading ??= readStateFile(file(), { parse }).then((read) => {
      if (read.state === 'good') { entries = read.value; return; }
      if (read.state === 'missing') return;
      // Never written over: an unreadable file may still hold every agent's servers.
      loading = undefined;
      throw Object.assign(new Error('Could not read the saved remote MCP servers'), { cause: (read as { error: unknown }).error });
    });
    return loading;
  };

  return {
    load,
    all: () => entries,
    get: (agentId, id) => entries.find(is(agentId, id)),
    put: (agentId, id, change) => inOrder(async () => {
      await load();
      const next = change(entries.find(is(agentId, id)));
      const kept = entries.filter((entry) => !is(agentId, id)(entry));
      const servers = next ? [...kept, next] : kept;
      const target = file();
      await fs.promises.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await replaceFile(target, JSON.stringify({ version: 1, servers }, null, 2), 0o600);
      entries = servers;
      return next;
    }),
  };
}
