/**
 * The seam between Clubhouse's own MCP bridge and the remote servers an agent
 * is signed in to. The bridge lists and calls through here; the service fills
 * it in when it starts. An agent only ever sees its own servers' tools.
 */
import type { McpToolDefinition, McpToolResult } from '../clubhouse-mcp/types';
import { listenerSet } from '../../util/listener-set';

export const REMOTE_TOOL_PREFIX = 'remote__';

export interface RemoteToolSource {
  list(agentId: string): McpToolDefinition[];
  call(agentId: string, name: string, args: Record<string, unknown>): Promise<McpToolResult>;
}

let source: RemoteToolSource | undefined;
let version = 0;
const changes = listenerSet<[agentId: string]>();

export function setRemoteToolSource(next: RemoteToolSource | undefined): void {
  source = next;
  version++;
}

/** Changes whenever any agent's remote tools may have. */
export const remoteToolsVersion = (): number => version;
export const onRemoteToolsChange = changes.on;

export function remoteToolsChanged(agentId: string): void {
  version++;
  changes.emit(agentId);
}

export const isRemoteToolName = (name: string): boolean => name.startsWith(REMOTE_TOOL_PREFIX);
export const listRemoteTools = (agentId: string): McpToolDefinition[] => source?.list(agentId) ?? [];

export async function callRemoteTool(agentId: string, name: string, args: Record<string, unknown>): Promise<McpToolResult> {
  if (!source) return { content: [{ type: 'text', text: 'Remote services aren’t ready yet. Try again in a moment.' }], isError: true };
  return source.call(agentId, name, args);
}
