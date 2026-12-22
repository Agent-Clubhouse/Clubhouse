import { addressFromNamespacedId } from '../../shared/agent-address';
import { isProviderSkillName, isSafeRemoteConfigId, isValidRemoteRemovalExpectedValue, isValidRemoteRemovalItemId } from '../../shared/remote-agent-config-parity';
import { createLocalCodexMcpEditor, type LocalCodexMcpSelection } from '../services/local-codex-mcp';
import { isCodexMcpChanges, CODEX_MCP_EDIT_LIMITS } from '../../shared/codex-mcp-edit';
import { isPrivateCodexMcpValue, type CodexMcpValuesView } from '../../shared/codex-mcp-values';
import { peekProjectsChecked, projectRegistryMutationState } from '../services/project-store';
import { peekDurableConfigsChecked } from '../services/agent-config';
import { captureReadOnlyAgentTargetWitness } from '../services/read-only-agent-target-witness';
import { isAgentRunning } from '../services/agent-system';
import { auditChanged, projectAuditTarget } from '../services/settings-audit';
import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { createLocalInstructionsEditor, LocalInstructionsStaleError } from '../services/local-agent-instructions';
import { IPC } from '../../shared/ipc-channels';
import { providerDescriptor } from '../../shared/providers/descriptors';
import type { ProjectAgentDefaultsPatch } from '../../shared/types';
import { assertPluginAgentDefaultsParts, withPluginParts, type PluginAgentDefaultsParts } from '../../shared/plugin-agent-defaults';
import { isValidPluginId } from '../../shared/manifest-validator';
import type { PluginManagedPartsUpdate } from '../services/plugin-parts';
import * as agentSettings from '../services/agent-settings-service';
import { SettingsConventions } from '../services/agent-settings-service';
import { resolveOrchestrator } from '../services/agent-system';
import * as path from 'path';
import * as fs from 'fs';
import { getBaseDirPath } from '../services/base-dir';
import { withAgentTransition } from '../services/agent-transition';
import { peekDurableConfigs, getDurableConfig, peekCachedDurableConfig } from '../services/agent-config';
import { getProjectConfigBreakdown, removePluginInjectionItem, saveProjectUserDefaults } from '../services/config-provenance-service';
import { appLog } from '../services/log-service';
import { withHostValidatedArgs, stringArg, objectArg, arrayArg } from './validation';

/** Resolve a remote project reference (`remote||machine||projectId`), or null when local. */
function remoteProjectRef(projectRef: string): { machine: string; projectId: string } | null {
  if (!projectRef.startsWith('remote||')) return null;
  const parsed = addressFromNamespacedId(projectRef);
  if (!parsed?.machine || parsed.machine.length > 256 || !isSafeRemoteConfigId(parsed.agentId)) {
    throw new Error('Invalid remote project');
  }
  return { machine: parsed.machine, projectId: parsed.agentId };
}

/** Resolve a remote agent target from `(worktreePath, projectPath?, agentId?)`, or null when all are local. */
function remoteAgentRef(
  worktreePath: string,
  projectPath?: string,
  agentId?: string,
): { machine: string; projectId: string; agentId: string } | null {
  const anyRemote = worktreePath.startsWith('remote||')
    || (projectPath?.startsWith('remote||') ?? false)
    || (agentId?.startsWith('remote||') ?? false);
  if (!anyRemote) return null;
  if (!projectPath || !agentId || !projectPath.startsWith('remote||') || !agentId.startsWith('remote||')) {
    throw new Error('Invalid remote agent');
  }
  const project = addressFromNamespacedId(projectPath);
  const agent = addressFromNamespacedId(agentId);
  if (
    !project?.machine || !agent?.machine
    || project.machine !== agent.machine
    || project.machine.length > 256
    || !isSafeRemoteConfigId(project.agentId)
    || !isSafeRemoteConfigId(agent.agentId)
  ) {
    throw new Error('Invalid remote agent');
  }
  if (worktreePath.startsWith('remote||')) {
    const wt = addressFromNamespacedId(worktreePath);
    if (!wt?.machine || wt.machine !== project.machine) throw new Error('Invalid remote agent');
  }
  return { machine: project.machine, projectId: project.agentId, agentId: agent.agentId };
}

/**
 * Resolve orchestrator conventions for a project path.
 * Returns undefined when no projectPath is provided (falls back to Claude Code defaults in service).
 */
async function getConventions(projectPath?: string): Promise<SettingsConventions | undefined> {
  if (!projectPath) return undefined;
  try {
    const provider = await resolveOrchestrator(projectPath);
    return provider.conventions;
  } catch (err) {
    appLog('core:agent-settings', 'warn', `Failed to resolve orchestrator conventions for ${projectPath}`, { meta: { error: err instanceof Error ? err.message : String(err) } });
    return undefined;
  }
}

/** Bind the existing skill folder to the selected agent, not the project default. */
async function withSkillTarget<T>(worktreePath: string, projectPath: string | undefined, agentId: string | undefined, mutate: boolean, action: (conventions: SettingsConventions | undefined) => Promise<T>): Promise<T> {
  const run = async () => {
    if (!agentId) return action(await getConventions(projectPath)); // Legacy project-scoped callers.
    if (!projectPath) throw new Error('A project is required for agent skills.');
    const agent = await getDurableConfig(projectPath, agentId);
    if (!agent || agent.creation || agent.disposedAt || path.resolve(agent.worktreePath || projectPath) !== path.resolve(worktreePath)) throw new Error('Agent skill target changed. Reload before continuing.');
    const provider = await resolveOrchestrator(projectPath, agent.orchestrator);
    return action(provider.conventions);
  };
  return mutate && agentId ? withAgentTransition(agentId, run) : run();
}

/** Agent MCP edits must resolve the same provider and folder as the next start. */
async function getMcpContext(worktreePath: string, projectPath?: string, agentId?: string) {
  if (!projectPath) {
    if (agentId) throw new Error('A project is required for agent MCP settings.');
    return { conventions: undefined, agentId: undefined as string | undefined, target: undefined as string | undefined };
  }
  const agents = await peekDurableConfigs(projectPath);
  const matches = agents.filter((a) => path.resolve(a.worktreePath || projectPath) === path.resolve(worktreePath));
  const agent = agentId ? agents.find((a) => a.id === agentId) : matches.length === 1 ? matches[0] : undefined;
  if (agentId && (!agent || !matches.includes(agent))) throw new Error('Agent MCP settings do not match this project and worktree.');
  if (!agentId && matches.length > 1) throw new Error('This folder is shared by agents. Select an agent for MCP settings.');
  if (!agent && path.resolve(worktreePath) !== path.resolve(projectPath)) throw new Error('No agent in this project owns this MCP settings folder.');
  const provider = await resolveOrchestrator(projectPath, agent?.orchestrator);
  return { conventions: provider.conventions, agentId: agent?.id,
    target: JSON.stringify([agent?.id, path.resolve(agent?.worktreePath || projectPath), provider.id, provider.conventions]) };
}

async function saveAgentMcp(worktreePath: string, content: string, projectPath?: string, agentId?: string) {
  const save = async (expected?: Awaited<ReturnType<typeof getMcpContext>>) => {
    const context = await getMcpContext(worktreePath, projectPath, agentId);
    if (expected && expected.target !== context.target) throw new Error('Agent MCP target changed. Reload before saving.');
    return agentSettings.writeMcpRawJson(worktreePath, content, context.conventions, async () => {
      const current = await getMcpContext(worktreePath, projectPath, context.agentId);
      if (current.target !== context.target) throw new Error('Agent MCP target changed. Reload before saving.');
    });
  };
  // Reserve before the first await when identity is supplied. Legacy callers
  // infer a unique identity first, then revalidate inside the same reservation.
  if (agentId) return withAgentTransition(agentId, () => save());
  const context = await getMcpContext(worktreePath, projectPath);
  return context.agentId ? withAgentTransition(context.agentId, () => save(context)) : save(context);
}

/** Passive scalar snapshot: missing/unregistered local metadata remains supported. */
function instructionsSelectionMetadata(projectPath: string | undefined, agentId: string | undefined) {
  if (!projectPath) return '';
  const record = (raw: unknown): Record<string, unknown> | undefined => raw && typeof raw === 'object' ? raw as Record<string, unknown> : undefined;
  const read = (file: string, pick: (raw: unknown) => unknown) => {
    try { return pick(JSON.parse(fs.readFileSync(file, 'utf8'))); }
    catch (error) {
      // telemetry-exempt: preserve the local resolver's fallback, but witness its state.
      return { unreadable: (error as NodeJS.ErrnoException).code ?? 'invalid' };
    }
  };
  const fields = (agent: unknown) => {
    const row = record(agent);
    return [row?.id, row?.createdAt, row?.orchestrator, row?.worktreePath, row?.creation, row?.disposedAt];
  };
  const primary = agentId && read(path.join(projectPath, '.clubhouse', 'agents.json'), raw => {
    const rows = Array.isArray(raw) ? raw.filter(agent => record(agent)?.id === agentId) : [];
    return rows.length === 1 ? fields(rows[0]) : { unavailable: true };
  });
  const cached = agentId && peekCachedDurableConfig(projectPath, agentId);
  // Cache eviction alone is not selection drift when the unique primary row
  // supplies the same metadata. Pending cache differences still retire the read.
  const cacheFields = agentId && (cached ? fields(cached) : Array.isArray(primary) ? primary : fields(undefined));
  return JSON.stringify([
    cacheFields,
    primary,
    read(path.join(projectPath, '.clubhouse', 'settings.json'), raw => record(raw)?.orchestrator),
    read(path.join(getBaseDirPath(), 'projects.json'), raw => {
      const projects = record(raw)?.projects;
      return Array.isArray(projects) ? record(projects.find(project => record(project)?.path === projectPath))?.orchestrator : undefined;
    }),
  ]);
}

/** Resolve only the original local selection; no resolved target path is accepted from IPC. */
async function selectedInstructions(worktreePath: string, projectPath?: string, agentId?: string) {
  if (agentId && !projectPath) throw new Error('A project is required for agent instructions.');
  const agent = agentId ? await getDurableConfig(projectPath!, agentId) : undefined;
  const provider = projectPath ? (agent?.orchestrator === undefined
    ? await resolveOrchestrator(projectPath) : await resolveOrchestrator(projectPath, agent.orchestrator)) : undefined;
  const file = provider ? provider.instructionsPathOf?.(worktreePath) : path.join(worktreePath, 'CLAUDE.md');
  if (!file) throw new Error('Instructions are unavailable for this provider.');
  const admitted = instructionsSelectionMetadata(projectPath, agentId);
  return { file, root: worktreePath, current: () => {
    if (instructionsSelectionMetadata(projectPath, agentId) !== admitted) throw new LocalInstructionsStaleError();
  }, key: JSON.stringify([projectPath, agentId, worktreePath, provider?.id,
    agent?.id, agent?.createdAt, agent?.orchestrator, agent?.worktreePath, agent?.creation, agent?.disposedAt]) };
}

/** Main resolves every Codex target; neither the token nor IPC supplies a destination path. */
async function selectedCodexMcp(worktreePath: string, projectPath: string, agentId: string, documentCurrent: () => void, mutate: boolean): Promise<LocalCodexMcpSelection> {
  documentCurrent(); const generation = projectRegistryMutationState();
  if (generation.pending) throw new Error('codex_mcp_edit_stale');
  const registry = await peekProjectsChecked({ strict: true }); documentCurrent();
  const projects = registry.projects.filter(p => p.path === projectPath);
  if (!registry.readable || projects.length !== 1) throw new Error('codex_mcp_edit_unavailable');
  const project = projects[0], primary = await peekDurableConfigsChecked(projectPath, { strict: true }); documentCurrent();
  const rows = primary.agents.filter(a => a.id === agentId);
  if (!primary.readable || rows.length !== 1 || !rows[0].createdAt || rows[0].creation || rows[0].disposedAt
    || path.resolve(rows[0].worktreePath || projectPath) !== path.resolve(worktreePath)) throw new Error('codex_mcp_edit_unavailable');
  const agent = rows[0], witness = captureReadOnlyAgentTargetWitness({ project, agent });
  const provider = await resolveOrchestrator(projectPath, agent.orchestrator); documentCurrent();
  if (providerDescriptor(provider.id)?.providerLocalMcpFile?.format !== 'toml' || provider.conventions.settingsFormat !== 'toml' || provider.conventions.mcpConfigFile !== '.codex/config.toml') throw new Error('codex_mcp_edit_unavailable');
  const conventions = JSON.stringify(provider.conventions);
  const key = JSON.stringify([project.id, project.path, agent.id, agent.createdAt, worktreePath, provider.id, conventions]);
  const current = () => {
    documentCurrent(); const latest = projectRegistryMutationState();
    if (latest.pending || latest.generation !== generation.generation || !witness.current() || JSON.stringify(provider.conventions) !== conventions
      || mutate && isAgentRunning(agentId)) throw new Error('codex_mcp_edit_stale');
  };
  current();
  return { root: worktreePath, key, current, prepare: async () => {
    const latest = await selectedCodexMcp(worktreePath, projectPath, agentId, documentCurrent, mutate);
    if (latest.key !== key) throw new Error('codex_mcp_edit_stale'); current();
  } };
}

export function registerAgentSettingsHandlers(): void {
  const instructions = createLocalInstructionsEditor();
  const codexMcp = createLocalCodexMcpEditor();
  const codexReads = new Map<string, { owner: object; worktree: string; project: string; agent: string; expires: number }>();
  const documents = new WeakMap<object, Map<string, object>>();
  const documentOwner = (event: IpcMainInvokeEvent) => {
    if (!event.senderFrame || event.sender.isDestroyed()) throw new Error('Instructions document retired.');
    let owners = documents.get(event.sender);
    if (!owners) {
      owners = new Map(); documents.set(event.sender, owners);
      const retire = () => {
        for (const owner of owners!.values()) {
          codexMcp.retire(owner);
          for (const [token, row] of codexReads) if (row.owner === owner) codexReads.delete(token);
        }
        owners!.clear();
      };
      event.sender.on('did-start-navigation', retire);
      event.sender.once('destroyed', retire);
    }
    const key = `${event.senderFrame.processId}:${event.senderFrame.routingId}`;
    if (!owners.has(key)) owners.set(key, {});
    return owners.get(key)!;
  };
  const codexOwner = (event: IpcMainInvokeEvent) => {
    if (event.senderFrame !== event.sender.mainFrame) throw new Error('codex_mcp_edit_document_retired');
    return documentOwner(event);
  };
  ipcMain.handle(IPC.AGENT.READ_CODEX_MCP_VALUES, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg()], async (event, worktree, project, agent) => {
      const owner = codexOwner(event), current = () => { if (codexOwner(event) !== owner) throw new Error('codex_mcp_edit_document_retired'); };
      for (const [token, row] of codexReads) if (row.expires <= Date.now()) codexReads.delete(token);
      const selected = await selectedCodexMcp(worktree, project, agent, current, false);
      const view = await codexMcp.read(owner, selected); current();
      codexReads.set(view.token, { owner, worktree, project, agent, expires: Date.now() + 5 * 60_000 });
      // Retained native tokens stay inside the main-owned editor. Never publish stored env/header values.
      const visible: CodexMcpValuesView = { token: view.token, values: view.values.map(value => isPrivateCodexMcpValue(value.path)
        ? { ...value, value: '', replaceOnly: true } : value) };
      return visible;
    },
    IPC.AGENT.READ_CODEX_MCP_VALUES,
  ));
  ipcMain.handle(IPC.AGENT.SAVE_CODEX_MCP_VALUES, withHostValidatedArgs(
    [stringArg(), arrayArg(objectArg(), { maxLength: 128 })], async (event, token: string, changes: unknown) => {
      const owner = codexOwner(event), original = codexReads.get(token);
      if (!original || original.owner !== owner || original.expires <= Date.now()) return { status: 'read_retired' };
      codexReads.delete(token);
      if (!isCodexMcpChanges(changes) || changes.reduce((size, change) => size + change.value.length + change.id.length, 0) > CODEX_MCP_EDIT_LIMITS.bytes) return { status: 'not_applied' };
      const current = () => { if (codexOwner(event) !== owner) throw new Error('codex_mcp_edit_document_retired'); };
      try {
        return await withAgentTransition(original.agent, async () => {
          const selected = await selectedCodexMcp(original.worktree, original.project, original.agent, current, true);
          return codexMcp.save(owner, token, changes, selected);
        });
      } catch {
        // telemetry-exempt: target/document drift gets a bounded stale result, never native metadata.
        return { status: 'stale' };
      }
    },
    IPC.AGENT.SAVE_CODEX_MCP_VALUES,
  ));
  ipcMain.handle(IPC.AGENT.READ_INSTRUCTIONS, withHostValidatedArgs(
    [stringArg(), stringArg({ optional: true }), stringArg({ optional: true })],
    async (event, worktreePath, projectPath, agentId) => {
      const owner = documentOwner(event);
      const resolve = async () => {
        if (documentOwner(event) !== owner) throw new Error('Instructions document retired.');
        const selection = await selectedInstructions(worktreePath, projectPath, agentId);
        const current = selection.current;
        return { ...selection, current: () => {
          if (documentOwner(event) !== owner) throw new Error('Instructions document retired.');
          current();
        } };
      };
      return instructions.read(owner, resolve,
        run => agentId ? withAgentTransition(agentId, run) : run(),
        () => auditChanged('agent', 'agent.instructions', projectAuditTarget(worktreePath)));
    },
    IPC.AGENT.READ_INSTRUCTIONS,
  ));
  ipcMain.handle(IPC.AGENT.SAVE_INSTRUCTIONS, withHostValidatedArgs(
    [stringArg(), stringArg({ minLength: 0 })],
    async (event, token, content) => instructions.save(documentOwner(event), token, content),
    IPC.AGENT.SAVE_INSTRUCTIONS,
  ));

  ipcMain.handle(IPC.AGENT.READ_MCP_CONFIG, withHostValidatedArgs(
    [stringArg(), stringArg({ optional: true }), stringArg({ optional: true })],
    async (_event, worktreePath, projectPath, agentId) => {
      const remote = remoteAgentRef(worktreePath, projectPath, agentId);
      if (remote) {
        return (await import('../services/annex-client')).remoteAgentSettings.readMcpConfig(remote.machine, remote.projectId, remote.agentId);
      }
      return agentSettings.readMcpConfig(worktreePath, (await getMcpContext(worktreePath, projectPath, agentId)).conventions);
    },
    IPC.AGENT.READ_MCP_CONFIG,
  ));

  ipcMain.handle(IPC.AGENT.LIST_SKILLS, withHostValidatedArgs(
    [stringArg(), stringArg({ optional: true }), stringArg({ optional: true })],
    async (_event, worktreePath, projectPath, agentId) => {
      return withSkillTarget(worktreePath, projectPath, agentId, false, (conventions) => agentSettings.listSkills(worktreePath, conventions));
    },
    IPC.AGENT.LIST_SKILLS,
  ));

  ipcMain.handle(IPC.AGENT.READ_PERMISSIONS, withHostValidatedArgs(
    [stringArg(), stringArg({ optional: true })],
    async (_event, worktreePath, projectPath) => {
      return agentSettings.readPermissions(worktreePath, await getConventions(projectPath));
    },
    IPC.AGENT.READ_PERMISSIONS,
  ));

  ipcMain.handle(IPC.AGENT.SAVE_PERMISSIONS, withHostValidatedArgs(
    [stringArg(), objectArg<{ allow?: string[]; deny?: string[] }>(), stringArg({ optional: true })],
    async (_event, worktreePath, permissions, projectPath) => {
      await auditChanged('agent', 'agent.permissions', projectAuditTarget(worktreePath));
      await agentSettings.writePermissions(worktreePath, permissions, await getConventions(projectPath));
    },
    IPC.AGENT.SAVE_PERMISSIONS,
  ));

  // --- Skill content CRUD ---

  ipcMain.handle(IPC.AGENT.READ_SKILL_CONTENT, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg({ optional: true }), stringArg({ optional: true })],
    async (_event, worktreePath, skillName, projectPath, agentId) => {
      return withSkillTarget(worktreePath, projectPath, agentId, false, (conventions) => agentSettings.readSkillContent(worktreePath, skillName, conventions));
    },
    IPC.AGENT.READ_SKILL_CONTENT,
  ));

  ipcMain.handle(IPC.AGENT.WRITE_SKILL_CONTENT, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg({ minLength: 0 }), stringArg({ optional: true }), stringArg({ optional: true })],
    async (_event, worktreePath, skillName, content, projectPath, agentId) => {
      return withSkillTarget(worktreePath, projectPath, agentId, true, (conventions) => agentSettings.writeSkillContent(worktreePath, skillName, content, conventions));
    },
    IPC.AGENT.WRITE_SKILL_CONTENT,
  ));

  ipcMain.handle(IPC.AGENT.DELETE_SKILL, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg({ optional: true }), stringArg({ optional: true })],
    async (_event, worktreePath, skillName, projectPath, agentId) => {
      const remote = remoteAgentRef(worktreePath, projectPath, agentId);
      if (remote) {
        if (!isProviderSkillName(skillName)) throw new Error('Invalid skill name');
        return (await import('../services/annex-client')).remoteAgentSettings.deleteSkill(remote.machine, remote.projectId, remote.agentId, skillName);
      }
      return withSkillTarget(worktreePath, projectPath, agentId, true, (conventions) => agentSettings.deleteSkill(worktreePath, skillName, conventions));
    },
    IPC.AGENT.DELETE_SKILL,
  ));

  // --- MCP raw JSON ---

  ipcMain.handle(IPC.AGENT.READ_MCP_RAW_JSON, withHostValidatedArgs(
    [stringArg(), stringArg({ optional: true }), stringArg({ optional: true })],
    async (_event, worktreePath, projectPath, agentId) => {
      return agentSettings.readMcpRawJson(worktreePath, (await getMcpContext(worktreePath, projectPath, agentId)).conventions);
    },
    IPC.AGENT.READ_MCP_RAW_JSON,
  ));

  ipcMain.handle(IPC.AGENT.GET_MCP_SHADOW_WARNING, withHostValidatedArgs(
    [stringArg(), stringArg({ optional: true }), stringArg({ optional: true })],
    async (_event, worktreePath, projectPath, agentId) => {
      return agentSettings.getMcpShadowWarning(worktreePath, (await getMcpContext(worktreePath, projectPath, agentId)).conventions);
    },
    IPC.AGENT.GET_MCP_SHADOW_WARNING,
  ));

  ipcMain.handle(IPC.AGENT.WRITE_MCP_RAW_JSON, withHostValidatedArgs(
    [stringArg(), stringArg({ minLength: 0 }), stringArg({ optional: true }), stringArg({ optional: true })],
    async (_event, worktreePath, content, projectPath, agentId) => {
      return saveAgentMcp(worktreePath, content, projectPath, agentId);
    },
    IPC.AGENT.WRITE_MCP_RAW_JSON,
  ));

  // --- Project-level agent defaults ---

  ipcMain.handle(IPC.AGENT.READ_PROJECT_AGENT_DEFAULTS, withHostValidatedArgs(
    [stringArg()],
    async (_event, projectPath) => {
      return agentSettings.readProjectAgentDefaults(projectPath);
    },
    IPC.AGENT.READ_PROJECT_AGENT_DEFAULTS,
  ));

  // No whole-object write (#3262): the page saves changed fields, plugins their own parts.

  ipcMain.handle(IPC.AGENT.SAVE_PROJECT_USER_DEFAULTS, withHostValidatedArgs(
    [stringArg(), objectArg<ProjectAgentDefaultsPatch>()],
    async (_event, projectPath, patch) => {
      await saveProjectUserDefaults(projectPath, patch);
    },
    IPC.AGENT.SAVE_PROJECT_USER_DEFAULTS,
  ));

  // The plugin agentConfig API's writes (#3262): only that plugin's parts, in the defaults queue.
  ipcMain.handle(IPC.AGENT.UPDATE_PLUGIN_AGENT_DEFAULTS, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 128 }), objectArg<PluginAgentDefaultsParts>()],
    async (_event, projectPath, pluginId, parts) => {
      // The id goes into tags, block markers and MCP name prefixes, so it must be a manifest id.
      if (!isValidPluginId(pluginId)) throw new Error('Not a plugin id.');
      assertPluginAgentDefaultsParts(parts);
      const remote = remoteProjectRef(projectPath);
      if (remote) {
        return (await import('../services/annex-client')).remotePluginAgentConfig.updatePluginAgentDefaults(remote.machine, remote.projectId, pluginId, parts);
      }
      await agentSettings.updateProjectAgentDefaults(projectPath, (current) => withPluginParts(current, pluginId, parts));
    },
    IPC.AGENT.UPDATE_PLUGIN_AGENT_DEFAULTS,
  ));

  // The plugin agentConfig API's instructions and MCP servers, as attributed parts (#3245).
  ipcMain.handle(IPC.AGENT.SET_PLUGIN_MANAGED_PARTS, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 128 }), objectArg<PluginManagedPartsUpdate>()],
    async (_event, projectPath, pluginId, update) => {
      if (!isValidPluginId(pluginId)) throw new Error('Not a plugin id.');
      assertPluginAgentDefaultsParts(update);
      if ('allow' in update || 'deny' in update) throw new Error('Permission rules aren\'t parts.');
      const remote = remoteProjectRef(projectPath);
      if (remote) {
        return (await import('../services/annex-client')).remotePluginAgentConfig.setPluginManagedParts(remote.machine, remote.projectId, pluginId, update);
      }
      const { setPluginManagedParts } = await import('../services/plugin-parts');
      return setPluginManagedParts(projectPath, pluginId, update);
    },
    IPC.AGENT.SET_PLUGIN_MANAGED_PARTS,
  ));

  ipcMain.handle(IPC.AGENT.READ_PLUGIN_MANAGED_PARTS, withHostValidatedArgs(
    [stringArg(), stringArg({ maxLength: 128 })],
    async (_event, projectPath, pluginId) => {
      if (!isValidPluginId(pluginId)) throw new Error('Not a plugin id.');
      const remote = remoteProjectRef(projectPath);
      if (remote) {
        return (await import('../services/annex-client')).remotePluginAgentConfig.readPluginManagedParts(remote.machine, remote.projectId, pluginId);
      }
      const { readPluginManagedParts } = await import('../services/plugin-parts');
      return readPluginManagedParts(projectPath, pluginId);
    },
    IPC.AGENT.READ_PLUGIN_MANAGED_PARTS,
  ));

  // --- Project source skills and agent templates: the plugin agentConfig API's inject and remove (#2901) ---

  ipcMain.handle(IPC.AGENT.WRITE_SOURCE_SKILL_CONTENT, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg({ minLength: 0 })],
    async (_event, projectPath, skillName, content) => {
      const remote = remoteProjectRef(projectPath);
      if (remote) {
        if (!isProviderSkillName(skillName)) throw new Error('Invalid skill name');
        return (await import('../services/annex-client')).remotePluginAgentConfig.writeSourceSkillContent(remote.machine, remote.projectId, skillName, content);
      }
      await agentSettings.writeSourceSkillContent(projectPath, skillName, content);
    },
    IPC.AGENT.WRITE_SOURCE_SKILL_CONTENT,
  ));

  ipcMain.handle(IPC.AGENT.DELETE_SOURCE_SKILL, withHostValidatedArgs(
    [stringArg(), stringArg()],
    async (_event, projectPath, skillName) => {
      const remote = remoteProjectRef(projectPath);
      if (remote) {
        if (!isProviderSkillName(skillName)) throw new Error('Invalid skill name');
        return (await import('../services/annex-client')).remotePluginAgentConfig.deleteSourceSkill(remote.machine, remote.projectId, skillName);
      }
      await agentSettings.deleteSourceSkill(projectPath, skillName);
    },
    IPC.AGENT.DELETE_SOURCE_SKILL,
  ));

  ipcMain.handle(IPC.AGENT.WRITE_SOURCE_AGENT_TEMPLATE_CONTENT, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg({ minLength: 0 })],
    async (_event, projectPath, agentName, content) => {
      const remote = remoteProjectRef(projectPath);
      if (remote) {
        if (!isProviderSkillName(agentName)) throw new Error('Invalid template name');
        return (await import('../services/annex-client')).remotePluginAgentConfig.writeSourceAgentTemplateContent(remote.machine, remote.projectId, agentName, content);
      }
      await agentSettings.writeSourceAgentTemplateContent(projectPath, agentName, content);
    },
    IPC.AGENT.WRITE_SOURCE_AGENT_TEMPLATE_CONTENT,
  ));

  ipcMain.handle(IPC.AGENT.DELETE_SOURCE_AGENT_TEMPLATE, withHostValidatedArgs(
    [stringArg(), stringArg()],
    async (_event, projectPath, agentName) => {
      const remote = remoteProjectRef(projectPath);
      if (remote) {
        if (!isProviderSkillName(agentName)) throw new Error('Invalid template name');
        return (await import('../services/annex-client')).remotePluginAgentConfig.deleteSourceAgentTemplate(remote.machine, remote.projectId, agentName);
      }
      await agentSettings.deleteSourceAgentTemplate(projectPath, agentName);
    },
    IPC.AGENT.DELETE_SOURCE_AGENT_TEMPLATE,
  ));

  // --- Project config breakdown with provenance ---

  ipcMain.handle(IPC.AGENT.GET_PROJECT_CONFIG_BREAKDOWN, withHostValidatedArgs(
    [stringArg(), arrayArg(stringArg())],
    async (_event, projectPath: string, knownPluginIds: string[]) => {
      const remote = remoteProjectRef(projectPath);
      if (remote) {
        return (await import('../services/annex-client')).remoteAgentSettings.getProjectConfigBreakdown(remote.machine, remote.projectId, knownPluginIds);
      }
      return getProjectConfigBreakdown(projectPath, knownPluginIds);
    },
    IPC.AGENT.GET_PROJECT_CONFIG_BREAKDOWN,
  ));

  ipcMain.handle(IPC.AGENT.REMOVE_PLUGIN_INJECTION_ITEM, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg({ optional: true })],
    async (_event, projectPath: string, itemId: string, expectedValue?: string) => {
      const remote = remoteProjectRef(projectPath);
      if (remote) {
        if (!isValidRemoteRemovalItemId(itemId)) throw new Error('Invalid item id');
        if (!isValidRemoteRemovalExpectedValue(expectedValue)) throw new Error('Invalid expected item value');
        return (await import('../services/annex-client')).remoteAgentSettings.removePluginInjectionItem(
          remote.machine,
          remote.projectId,
          itemId,
          expectedValue,
        );
      }
      return removePluginInjectionItem(projectPath, itemId, expectedValue !== undefined ? { expectedValue } : undefined);
    },
    IPC.AGENT.REMOVE_PLUGIN_INJECTION_ITEM,
  ));
}
