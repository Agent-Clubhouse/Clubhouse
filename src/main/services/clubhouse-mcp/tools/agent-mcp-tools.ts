/**
 * Unified read-only listing of an agent's MCP servers (both Local/shared MCP
 * servers and per-agent Remote OAuth MCP servers).
 *
 * Authorization runs strictly before any part-library, filesystem, or remote
 * server lookup so unauthorized callers receive one identical refusal with zero
 * existence oracle. Environment variable values, header values, OAuth tokens,
 * refresh tokens, and client secrets are never included in the response.
 */
import * as fsp from 'fs/promises';
import * as path from 'path';
import { CLUBHOUSE_MCP_PART_ID } from '../../../../shared/managed-agents-types';
import { parseMcpJson } from '../../../../shared/mcp-config';
import type { McpServerDef } from '../../../../shared/types';
import type { AgentConfigTarget } from '../../agent-config-reader';
import { tomlMcpServerNames } from '../../agent-mcp-servers';
import { readLocalMcpJson, readProjectAgentDefaults, type SettingsConventions } from '../../agent-settings-service';
import { resolveOrchestrator } from '../../agent-system';
import { managedAgents } from '../../managed-agents';
import { objectSchema } from '../input-schema';
import { registerGlobalTool } from '../tool-registry';
import { compactResult, errorResult } from '../tool-result';
import {
  authorizeRemoteMcpCall,
  loadRemoteMcp,
  REMOTE_MCP_AGENT_FIELDS,
  REMOTE_MCP_READ_GRANT,
  remoteMcpToolProblem,
  remoteMcpViewForAgent,
  type RemoteMcpOwner,
} from './remote-mcp-tools';

export type LocalMcpSource = 'builtin' | 'managed_part' | 'agent_file' | 'project_default';
export type LocalMcpTransport = 'stdio' | 'http' | 'sse' | 'streamable-http';

export interface AgentLocalMcpServer {
  kind: 'local';
  id: string;
  name: string;
  serverKey: string;
  source: LocalMcpSource;
  transport?: LocalMcpTransport;
  enabled: true;
  alwaysOn?: true;
  /** Environment variable names forwarded to this server (names only — never values). */
  envVars?: string[];
  missing?: true;
}

const BUILTIN_CLUBHOUSE: AgentLocalMcpServer = {
  kind: 'local',
  id: CLUBHOUSE_MCP_PART_ID,
  name: 'Clubhouse',
  serverKey: 'clubhouse',
  source: 'builtin',
  enabled: true,
  alwaysOn: true,
};

function uniqueSorted(names: Iterable<string>): string[] {
  return [...new Set(names)].filter(Boolean).sort();
}

function transportOf(def: McpServerDef): LocalMcpTransport | undefined {
  if (def.type === 'stdio' || def.type === 'http' || def.type === 'sse' || def.type === 'streamable-http') {
    return def.type;
  }
  if (typeof def.command === 'string' && def.command.trim()) return 'stdio';
  if (typeof def.url === 'string' && def.url.trim()) return 'http';
  return undefined;
}

/** Project plain MCP config entries to safe metadata only: never env values, headers, or command/URL credentials. */
function safeLocalDefs(
  defs: Record<string, McpServerDef>,
  source: 'agent_file' | 'project_default',
): AgentLocalMcpServer[] {
  const out: AgentLocalMcpServer[] = [];
  for (const [key, def] of Object.entries(defs)) {
    if (key === 'clubhouse') continue;
    const transport = transportOf(def);
    const envVars = uniqueSorted([
      ...(Array.isArray(def.env_vars) ? def.env_vars : []),
      ...(def.env && typeof def.env === 'object' ? Object.keys(def.env) : []),
    ]);
    out.push({
      kind: 'local',
      id: key,
      name: key,
      serverKey: key,
      source,
      ...(transport && { transport }),
      enabled: true,
      ...(envVars.length > 0 && { envVars }),
    });
  }
  return out;
}

async function listManagedLocalServers(target: AgentConfigTarget): Promise<AgentLocalMcpServer[]> {
  const out: AgentLocalMcpServer[] = [{ ...BUILTIN_CLUBHOUSE }];
  const mcps = target.agent.managed?.mcps ?? [];
  const seen = new Set<string>([CLUBHOUSE_MCP_PART_ID]);
  const service = managedAgents();
  for (const partId of mcps) {
    if (seen.has(partId)) continue;
    seen.add(partId);
    const head = await service.headContent(partId);
    if (!head || head.content.kind !== 'mcp') {
      out.push({
        kind: 'local',
        id: partId,
        name: partId,
        serverKey: partId,
        source: 'managed_part',
        enabled: true,
        missing: true,
      });
      continue;
    }
    if (head.content.serverKey === 'clubhouse') continue;
    const envVars = uniqueSorted([
      ...(head.content.envVars ?? []),
      ...Object.keys(head.content.env ?? {}),
      ...head.droppedEnvValues,
    ]);
    out.push({
      kind: 'local',
      id: partId,
      name: head.entry.name,
      serverKey: head.content.serverKey,
      source: 'managed_part',
      transport: head.content.transport,
      enabled: true,
      ...(envVars.length > 0 && { envVars }),
    });
  }
  return out;
}

async function listPlainLocalServers(target: AgentConfigTarget): Promise<{
  servers: AgentLocalMcpServer[];
  localConfigNote?: string;
}> {
  const servers: AgentLocalMcpServer[] = [{ ...BUILTIN_CLUBHOUSE }];
  const { agent, project } = target;
  let localConfigNote: string | undefined;

  let conventions: SettingsConventions | undefined;
  try {
    const provider = await resolveOrchestrator(project.path, agent.orchestrator);
    conventions = provider?.conventions;
  } catch {
    // telemetry-exempt: fall back to default JSON conventions when provider lookup isn't available
  }

  const readProjectDefaults = async (): Promise<AgentLocalMcpServer[]> => {
    try {
      const defaults = await readProjectAgentDefaults(project.path);
      if (!defaults.mcpJson) return [];
      return safeLocalDefs(parseMcpJson(defaults.mcpJson), 'project_default');
    } catch {
      // telemetry-exempt: return safe note without exposing paths or file contents
      localConfigNote = 'Project MCP configuration could not be parsed.';
      return [];
    }
  };

  if (conventions?.settingsFormat === 'toml') {
    servers.push(...await readProjectDefaults());
    if (agent.worktreePath && conventions.mcpConfigFile) {
      try {
        const tomlPath = path.join(agent.worktreePath, conventions.mcpConfigFile);
        const st = await fsp.lstat(tomlPath);
        if (!st.isSymbolicLink() && st.isFile()) {
          const toml = await fsp.readFile(tomlPath, 'utf-8');
          const listed = tomlMcpServerNames(toml);
          const known = new Set(servers.map((s) => s.serverKey));
          for (const name of listed.names) {
            if (name === 'clubhouse' || known.has(name)) continue;
            known.add(name);
            servers.push({
              kind: 'local',
              id: name,
              name,
              serverKey: name,
              source: 'agent_file',
              enabled: true,
            });
          }
        }
      } catch {
        // telemetry-exempt: missing or unreadable optional TOML file adds no entries
      }
    }
    return { servers, ...(localConfigNote && { localConfigNote }) };
  }

  if (agent.worktreePath) {
    try {
      const mcpFile = conventions?.mcpConfigFile ?? '.mcp.json';
      const candidate = path.join(agent.worktreePath, mcpFile);
      let isSymlink = false;
      try {
        const st = await fsp.lstat(candidate);
        isSymlink = st.isSymbolicLink();
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
      }
      if (isSymlink) {
        localConfigNote = 'Local MCP configuration could not be read.';
      } else {
        const raw = await readLocalMcpJson(agent.worktreePath, conventions);
        if (raw !== null) {
          servers.push(...safeLocalDefs(parseMcpJson(raw), 'agent_file'));
        } else {
          servers.push(...await readProjectDefaults());
        }
      }
    } catch {
      // telemetry-exempt: return safe note without exposing paths or file contents
      localConfigNote = 'Local MCP configuration could not be read.';
    }
  } else {
    servers.push(...await readProjectDefaults());
  }

  return { servers, ...(localConfigNote && { localConfigNote }) };
}

async function listLocalServersForOwner(owner: RemoteMcpOwner): Promise<{
  managed: boolean;
  servers: AgentLocalMcpServer[];
  localConfigNote?: string;
}> {
  if (owner.isDispatcher || !owner.target) {
    return { managed: false, servers: [{ ...BUILTIN_CLUBHOUSE }] };
  }
  if (owner.target.agent.managed) {
    return { managed: true, servers: await listManagedLocalServers(owner.target) };
  }
  const plain = await listPlainLocalServers(owner.target);
  return { managed: false, ...plain };
}

export function registerAgentMcpTools(): void {
  registerGlobalTool('list_agent_mcp_servers', {
    description: 'List all MCP servers configured for an agent on this computer — both local/shared MCP servers (built-in Clubhouse bridge, managed MCP parts, or local/project MCP config) and per-agent remote OAuth MCP servers — in one unified list. Never returns environment variable values, header values, OAuth tokens, or secrets. Needs agent.read on the agent.',
    inputSchema: objectSchema(REMOTE_MCP_AGENT_FIELDS),
  }, async (callerId, args) => {
    try {
      const { owner, assertApproved } = await authorizeRemoteMcpCall(callerId, 'list_agent_mcp_servers', args, REMOTE_MCP_READ_GRANT);
      const [local, remoteViews] = await Promise.all([
        listLocalServersForOwner(owner),
        (await loadRemoteMcp()).remoteMcpService().list(owner.id),
      ]);
      assertApproved();
      const remote = remoteViews.map((server) => ({ kind: 'remote' as const, ...remoteMcpViewForAgent(server) }));
      return compactResult({
        agent: { id: owner.id, name: owner.label, managed: local.managed },
        servers: [...local.servers, ...remote],
        ...(local.localConfigNote && { localConfigNote: local.localConfigNote }),
      });
    } catch (err) {
      // telemetry-exempt: the agent gets the reason, and the bridge records the failed call
      return errorResult(remoteMcpToolProblem(err));
    }
  }, { grant: REMOTE_MCP_READ_GRANT });
}
