/**
 * What a paired computer may read and change of an agent's saved setup here (#4667): its record,
 * MCP servers and skills, where project settings come from, and what plugins add to a project.
 * Secrets are redacted by the modules these routes call.
 */
import { AGENT_CONFIG_PARITY_LIMITS } from '../../shared/remote-agent-config-parity';
import { DURABLE_CONFIG_LIMITS, isSafeRemoteConfigId } from '../../shared/remote-durable-config';
import { PLUGIN_AGENT_CONFIG_LIMITS } from '../../shared/remote-plugin-agent-config';
import * as agentConfig from './agent-config';
import * as agentSettingsService from './agent-settings-service';
import { resolveOrchestrator } from './agent-system';
import { withAgentTransition } from './agent-transition';
import {
  AgentConfigParityError, deleteSkillForRemote, readMcpServersForRemote, readProjectConfigBreakdownForRemote, removePluginInjectionItemForRemote,
} from './annex-agent-config-parity';
import { DurableConfigRouteError, readDurableConfigForRemote, updateDurableConfigForRemote } from './annex-durable-config';
import type { createParityRoutes, ParityContext, ParityReply } from './annex-parity-routes';
import {
  PluginAgentConfigError, deleteSourceAgentTemplateForRemote, deleteSourceSkillForRemote, readPluginManagedPartsForRemote, setPluginManagedPartsForRemote,
  updatePluginAgentDefaultsForRemote, writeSourceAgentTemplateForRemote, writeSourceSkillForRemote,
} from './annex-plugin-agent-config';
import { getProjectConfigBreakdown, removePluginInjectionItem } from './config-provenance-service';
import { withSavedAccess } from './free-agent-settings';
import * as pluginManifestRegistry from './plugin-manifest-registry';

const durableConfigHostDeps = {
  getDurableConfig: (projectPath: string, agentId: string, options?: { forLaunch: boolean }) =>
    agentConfig.getDurableConfig(projectPath, agentId, ...(options ? [options] : [])),
  updateDurableConfig: (
    projectPath: string,
    agentId: string,
    updates: Parameters<typeof agentConfig.updateDurableConfig>[2],
    precondition?: Parameters<typeof agentConfig.updateDurableConfig>[4],
  ) => agentConfig.updateDurableConfig(projectPath, agentId, updates, undefined, precondition),
  withSavedAccess: <T extends Parameters<typeof withSavedAccess>[0]>(agent: T) => withSavedAccess(agent),
};

const agentConfigParityHostDeps = {
  getDurableConfig: (projectPath: string, agentId: string) => agentConfig.getDurableConfig(projectPath, agentId),
  resolveOrchestrator: (projectPath: string, orchestrator?: string) => resolveOrchestrator(projectPath, orchestrator),
  withAgentTransition: <T>(agentId: string, fn: () => Promise<T>) => withAgentTransition(agentId, fn),
  readMcpConfig: (worktreePath: string, conv?: agentSettingsService.SettingsConventions) =>
    agentSettingsService.readMcpConfig(worktreePath, conv),
  deleteSkill: (worktreePath: string, skillName: string, conv?: agentSettingsService.SettingsConventions) =>
    agentSettingsService.deleteSkill(worktreePath, skillName, conv),
  getProjectConfigBreakdown: (...args: Parameters<typeof getProjectConfigBreakdown>) =>
    getProjectConfigBreakdown(...args),
  removePluginInjectionItem: (...args: Parameters<typeof removePluginInjectionItem>) =>
    removePluginInjectionItem(...args),
};

const pluginAgentConfigHostDeps = {
  getPluginManifest: async (pluginId: string) => {
    await pluginManifestRegistry.initializeTrustedManifests();
    return pluginManifestRegistry.getManifest(pluginId);
  },
  updateProjectAgentDefaults: (...args: Parameters<typeof agentSettingsService.updateProjectAgentDefaults>) =>
    agentSettingsService.updateProjectAgentDefaults(...args),
  setPluginManagedParts: async (projectPath: string, pluginId: string, update: import('./plugin-parts').PluginManagedPartsUpdate) => {
    const { setPluginManagedParts } = await import('./plugin-parts');
    return setPluginManagedParts(projectPath, pluginId, update);
  },
  readPluginManagedParts: async (projectPath: string, pluginId: string) => {
    const { readPluginManagedParts } = await import('./plugin-parts');
    return readPluginManagedParts(projectPath, pluginId);
  },
  writeSourceSkillContent: (...args: Parameters<typeof agentSettingsService.writeSourceSkillContent>) =>
    agentSettingsService.writeSourceSkillContent(...args),
  deleteSourceSkill: (...args: Parameters<typeof agentSettingsService.deleteSourceSkill>) =>
    agentSettingsService.deleteSourceSkill(...args),
  writeSourceAgentTemplateContent: (...args: Parameters<typeof agentSettingsService.writeSourceAgentTemplateContent>) =>
    agentSettingsService.writeSourceAgentTemplateContent(...args),
  deleteSourceAgentTemplate: (...args: Parameters<typeof agentSettingsService.deleteSourceAgentTemplate>) =>
    agentSettingsService.deleteSourceAgentTemplate(...args),
};

interface ProjectRef { id: string; path: string }
export interface AgentConfigRouteDeps {
  findProject(projectId: string): Promise<ProjectRef | undefined>;
  /** The Dispatcher's own agents live in no saved project. */
  findAgentProject(projectId: string, agentId: string): Promise<ProjectRef | undefined>;
  agentChanged(project: ProjectRef, agentId: string): void;
}

const invalid = (code: string) => new AgentConfigParityError(code, 400);
function decoded(raw: string, code: string): string {
  try { return decodeURIComponent(raw); }
  // telemetry-exempt: a caller's text never enters an error.
  catch { throw invalid(code); }
}
function safeId(raw: string): string {
  const id = decoded(raw, 'invalid_id');
  if (!isSafeRemoteConfigId(id)) throw invalid('invalid_id');
  return id;
}
/** The body as an object with only these fields. */
function only(body: unknown, fields: readonly string[], refusal: Error): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !fields.includes(key))) throw refusal;
  return body as Record<string, unknown>;
}
function forLaunch(url: string): boolean {
  const query = new URL(url, 'http://localhost').searchParams, values = query.getAll('forLaunch');
  if (values.length > 1 || [...query.keys()].some(key => key !== 'forLaunch') || values.length && !['1', 'true', '0', 'false'].includes(values[0])) throw invalid('invalid_query');
  return values[0] === '1' || values[0] === 'true';
}
const refusal = (error: unknown) => error instanceof AgentConfigParityError || error instanceof DurableConfigRouteError || error instanceof PluginAgentConfigError
  ? { status: error.statusCode, code: error.code } : undefined;

export function createAgentConfigRoutes<Ctx extends ParityContext>(routes: ReturnType<typeof createParityRoutes<Ctx>>, deps: AgentConfigRouteDeps) {
  const family = { asCaller: false, refusal }, body = { ...family, guarded: false, body: 'required' } as const;
  const reads = routes.reads({ ...family, name: 'agent config read' }), removals = routes.reads({ ...family, name: 'agent config removal', guarded: false });
  const durableWrites = routes.writes({ ...body, name: 'agent config write', maxBytes: DURABLE_CONFIG_LIMITS.maxBodyBytes, tooLarge: 'durable_config_too_large', malformed: 'invalid_update' });
  const projectWrites = routes.writes({ ...body, name: 'project config write', maxBytes: AGENT_CONFIG_PARITY_LIMITS.maxBodyBytes, tooLarge: 'invalid_body' });
  const pluginWrites = routes.writes({ ...body, name: 'plugin agent config write', maxBytes: PLUGIN_AGENT_CONFIG_LIMITS.maxBodyBytes, tooLarge: 'plugin_agent_config_too_large', malformed: 'invalid_plugin_agent_config' });

  async function within(found: Promise<ProjectRef | undefined>, authorized: () => boolean, run: (project: ProjectRef) => Promise<unknown>): Promise<ParityReply> {
    const project = await found;
    if (!authorized()) return { status: 403, body: { error: 'authorization_revoked' } };
    if (!project) return { status: 404, body: { error: 'project_not_found' } };
    return { status: 200, body: await run({ id: project.id, path: project.path }) };
  }
  const agentOf = (match: RegExpMatchArray) => ({ projectId: safeId(match[1]), agentId: safeId(match[2]) });
  /** A route about one thing a plugin or person named in a project. */
  const named = (code: string, run: (project: ProjectRef, name: string, body: unknown) => Promise<unknown>) => (_ctx: Ctx, match: RegExpMatchArray, sent: unknown, authorized: () => boolean) => {
    const name = decoded(match[2], code); return within(deps.findProject(safeId(match[1])), authorized, project => run(project, name, sent));
  };
  const removal = (code: string, run: (project: ProjectRef, name: string) => Promise<unknown>) => {
    const route = named(code, run); return removals(async (ctx, match, authorized) => route(ctx, match, undefined, authorized), 'plugin_agent_config_failed');
  };
  const content = (sent: unknown) => only(sent, ['content'], new PluginAgentConfigError('invalid_content', 400)).content;

  return {
    readDurable: reads(async (ctx, match, authorized) => {
      const { projectId, agentId } = agentOf(match), launch = forLaunch(ctx.url);
      return within(deps.findAgentProject(projectId, agentId), authorized, project => readDurableConfigForRemote(durableConfigHostDeps, project, agentId, launch));
    }, 'durable_config_read_failed'),
    updateDurable: durableWrites(async (_ctx, match, sent, authorized) => {
      const { projectId, agentId } = agentOf(match);
      return within(deps.findAgentProject(projectId, agentId), authorized, async project => {
        const saved = await updateDurableConfigForRemote(durableConfigHostDeps, project, agentId, sent);
        deps.agentChanged(project, agentId); return saved;
      });
    }, 'durable_config_update_failed'),
    readMcpServers: reads(async (_ctx, match, authorized) => {
      const { projectId, agentId } = agentOf(match); return within(deps.findProject(projectId), authorized, project => readMcpServersForRemote(agentConfigParityHostDeps, project, agentId));
    }, 'mcp_servers_read_failed'),
    deleteSkill: removals(async (_ctx, match, authorized) => {
      const { projectId, agentId } = agentOf(match), skill = decoded(match[3], 'invalid_skill_name');
      return within(deps.findProject(projectId), authorized, project => deleteSkillForRemote(agentConfigParityHostDeps, project, agentId, skill));
    }, 'skill_delete_failed'),
    readBreakdown: reads(async (ctx, match, authorized) => {
      const projectId = safeId(match[1]), query = new URL(ctx.url, 'http://localhost').searchParams;
      if ([...query.keys()].some(key => key !== 'knownPluginId')) throw invalid('invalid_query');
      return within(deps.findProject(projectId), authorized, project => readProjectConfigBreakdownForRemote(agentConfigParityHostDeps, project, query.getAll('knownPluginId')));
    }, 'config_breakdown_read_failed'),
    removeInjectedItem: projectWrites(async (_ctx, match, sent, authorized) => {
      const projectId = safeId(match[1]), { itemId, expectedValue } = only(sent, ['itemId', 'expectedValue'], invalid('invalid_body'));
      return within(deps.findProject(projectId), authorized, project => removePluginInjectionItemForRemote(agentConfigParityHostDeps, project, itemId, expectedValue));
    }, 'remove_plugin_injection_failed'),
    readPluginParts: reads(async (ctx, match, authorized) => named('invalid_plugin_id', (project, pluginId) => readPluginManagedPartsForRemote(pluginAgentConfigHostDeps, project, pluginId))(ctx, match, undefined, authorized), 'plugin_managed_parts_read_failed'),
    setPluginParts: pluginWrites(named('invalid_plugin_id', (project, pluginId, sent) => setPluginManagedPartsForRemote(pluginAgentConfigHostDeps, project, pluginId, sent)), 'plugin_agent_config_failed'),
    updatePluginDefaults: pluginWrites(named('invalid_plugin_id', (project, pluginId, sent) => updatePluginAgentDefaultsForRemote(pluginAgentConfigHostDeps, project, pluginId, sent)), 'plugin_agent_config_failed'),
    writeSourceSkill: pluginWrites(named('invalid_skill_name', async (project, name, sent) => writeSourceSkillForRemote(pluginAgentConfigHostDeps, project, name, content(sent))), 'plugin_agent_config_failed'),
    deleteSourceSkill: removal('invalid_skill_name', (project, name) => deleteSourceSkillForRemote(pluginAgentConfigHostDeps, project, name)),
    writeSourceTemplate: pluginWrites(named('invalid_template_name', async (project, name, sent) => writeSourceAgentTemplateForRemote(pluginAgentConfigHostDeps, project, name, content(sent))), 'plugin_agent_config_failed'),
    deleteSourceTemplate: removal('invalid_template_name', (project, name) => deleteSourceAgentTemplateForRemote(pluginAgentConfigHostDeps, project, name)),
  };
}
