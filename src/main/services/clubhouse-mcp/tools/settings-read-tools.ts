/**
 * Settings read tools (#2653): list_settings and read_settings, for every
 * agent, in no tool group. The allowlist and the scope live in
 * settings-read-service; these only say who is asking and turn arguments and
 * refusals into tool results. Which agent may read what is decided on each
 * call, so a CLI that keeps its first tool list (ignoresToolListChanged) is no
 * different, and a Dispatcher turned off drops to its own scope at once.
 */

import { isSettingsReadV1 } from '../../../../shared/settings-read-contract';
import { isSettingsDiscoveryV1 } from '../../../../shared/settings-discovery';
import { registerGlobalTool } from '../tool-registry';
import type { McpToolResult } from '../types';
import { isDispatcherAgent } from '../dispatcher-gate';
import { agentRegistry } from '../../agent-registry';
import { appLog } from '../../log-service';
import { listSettings, readSettings, SettingsReadError, type SettingsActor } from '../../settings-read-service';
import { McpArgError, optionalBoolean, optionalNumber, optionalString } from './validation';
import { forwardAgentCall, remoteMachineOf } from '../../annex-agent-calls';

function actorFor(agentId: string): SettingsActor {
  if (isDispatcherAgent(agentId)) return { scope: 'all', agentId };
  const projectPath = agentRegistry.get(agentId)?.projectPath;
  if (!projectPath) throw new SettingsReadError('not_found', 'Clubhouse doesn\'t know this agent.');
  return { scope: 'own', agentId, projectPath };
}

function stringList(args: Record<string, unknown>, key: string): string[] | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) throw new McpArgError(`${key} must be a list of strings.`);
  return value as string[];
}

async function guarded(tool: string, agentId: string, run: () => unknown, forwarded = false): Promise<McpToolResult> {
  try {
    // Compact: every agent pays for this output in tokens.
    const result = await run();
    return forwarded ? result as McpToolResult : { content: [{ type: 'text', text: JSON.stringify(result) }] };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!(err instanceof SettingsReadError || err instanceof McpArgError)) {
      // telemetry-exempt: logged; the error reaches the agent as the tool result
      appLog('core:mcp', 'warn', `${tool} failed`, { meta: { agentId, error: message } });
    }
    return { content: [{ type: 'text', text: message }], isError: true };
  }
}

function requireVersionedText(result: McpToolResult, valid: (value: unknown) => boolean, message: string): void {
  if (result.isError) return;
  if (result.content.length !== 1 || result.content[0].type !== 'text') throw new McpArgError(message);
  let value: unknown;
  try { value = JSON.parse(result.content[0].text); }
  catch { throw new McpArgError(message); }
  if (!valid(value)) throw new McpArgError(message);
}

const READ_ARGS = ['select', 'agent_ids', 'project', 'all_agents', 'all_projects', 'limit', 'cursor', 'detail', 'schema_version'];

export function registerSettingsReadTools(): void {
  registerGlobalTool(
    'list_settings',
    {
      description: 'List readable sections and keys. Names only unless schema_version:1. agent may be agentId@machine for a remote target.',
      inputSchema: { type: 'object', properties: { agent: { type: 'string' }, schema_version: { type: 'number', enum: [1] } } },
    },
    (agentId, args) => guarded('list_settings', agentId, async () => {
      if (Object.keys(args).some((key) => !['agent', 'schema_version'].includes(key))) throw new McpArgError('list_settings takes only agent and schema_version.');
      if (args.schema_version !== undefined && args.schema_version !== 1) throw new McpArgError('Unsupported Settings discovery schema_version. Supported: 1.');
      const target = optionalString(args, 'agent');
      if (target && !remoteMachineOf(target) && target !== agentId) throw new McpArgError('list_settings on this computer lists only your own key names. Omit agent, or use an agentId@machine for a remote Dispatcher read.');
      if (target && remoteMachineOf(target)) {
        const result = await forwardAgentCall(agentId, target, 'That agent', 'list_settings', args.schema_version === 1 ? { schema_version: 1 } : {});
        if (args.schema_version === 1) requireVersionedText(result, isSettingsDiscoveryV1, 'Selected host did not return Settings discovery schema version 1.');
        return result;
      }
      return args.schema_version === 1 ? listSettings(actorFor(agentId), 1) : listSettings(actorFor(agentId));
    }, typeof args.agent === 'string' && !!remoteMachineOf(args.agent)),
    { grant: [{ actions: ['agent.read'], target: 'agent_arg', ifArgs: ['agent'], allowRemote: true, strictTargets: true, from: { args: ['agent'], missing: 'caller', names: 'registered' } }, { actions: ['settings.app.read'], target: 'app' }] },
  );

  registerGlobalTool(
    'read_settings',
    {
      description:
        'Read effective settings and sources by key. No changes. Local scope: self/project/app defaults (Dispatcher: all). One agentId@machine in agent_ids uses host agent.read and read rules.',
      inputSchema: {
        type: 'object',
        properties: {
          select: { type: 'array', items: { type: 'string' }, description: 'Listed sections or keys; Context/Effort.' },
          agent_ids: { type: 'array', items: { type: 'string' }, description: 'Defaults to you.' },
          project: { type: 'string', description: 'Name, path or id. Defaults to your own.' },
          all_agents: { type: 'boolean', description: 'Every agent in project.' },
          all_projects: { type: 'boolean' },
          limit: { type: 'number', description: 'Targets per page: up to 25, default 10.' },
          cursor: { type: 'string', description: 'next_cursor from the last page.' },
          detail: { type: 'boolean', description: 'Add stored values.' },
          schema_version: { type: 'number', enum: [1] },
        },
        required: ['select'],
      },
    },
    async (agentId, args) => {
      const ids = Array.isArray(args.agent_ids) ? args.agent_ids : [];
      if (ids.some((id) => typeof id === 'string' && remoteMachineOf(id))) {
        return guarded('read_settings', agentId, async () => {
          if (ids.length !== 1 || typeof ids[0] !== 'string' || Object.keys(args).some((key) => !['agent_ids', 'select', 'detail', 'limit', 'cursor', 'schema_version'].includes(key))) {
            throw new McpArgError('Remote settings reads take one agent_ids address and no project or bulk scope.');
          }
          if (args.schema_version !== undefined && args.schema_version !== 1) throw new McpArgError('Unsupported Settings read schema_version. Supported: 1.');
          const { agent_ids: _ids, ...read } = args;
          const result = await forwardAgentCall(agentId, ids[0], 'That agent', 'read_settings', read);
          if (args.schema_version === 1) requireVersionedText(result, value => isSettingsReadV1(value, args.detail === true), 'Selected host did not return Settings read schema version 1.');
          return result;
        }, true);
      }
      return guarded('read_settings', agentId, () => {
        const unknown = Object.keys(args).filter((key) => !READ_ARGS.includes(key));
        if (unknown.length > 0) throw new McpArgError(`read_settings doesn't take ${unknown.join(', ')}.`);
        if (args.schema_version !== undefined && args.schema_version !== 1) throw new McpArgError('Unsupported Settings read schema_version. Supported: 1.');
        return readSettings(actorFor(agentId), {
          ...(args.schema_version === 1 && { schemaVersion: 1 }),
          select: stringList(args, 'select') ?? [],
          agentIds: stringList(args, 'agent_ids'),
          project: optionalString(args, 'project'),
          allAgents: optionalBoolean(args, 'all_agents'),
          allProjects: optionalBoolean(args, 'all_projects'),
          limit: optionalNumber(args, 'limit'),
          cursor: optionalString(args, 'cursor'),
          detail: optionalBoolean(args, 'detail'),
        });
      });
    },
    { grant: [{ actions: ['agent.read'], target: 'agent_arg', allowRemote: true, strictTargets: true, from: { args: ['agent_ids'], project: 'project', missing: 'caller', all: 'all_agents' } }, { actions: ['project.read'], target: 'project_arg', from: { args: ['project'], missing: 'caller', all: 'all_projects' } }, { actions: ['settings.app.read'], target: 'app' }] },
  );
}
