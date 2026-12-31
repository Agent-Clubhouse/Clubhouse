import { parseRemoteManagedAddress, remoteManaged, remoteManagedStatusBatch } from '../services/remote-managed';
/**
 * IPC for Clubhouse-managed agents (#2819). Every call returns a
 * ManagedResult so the renderer gets a code and plain message, never a raw
 * error. Arguments are shape-checked here; the service checks meaning.
 */
import { IPC } from '../../shared/ipc-channels';
import {
  managedPluginSelections,
  type ManagedPartContent,
  type ManagedPartKind,
  type ManagedPlainChoice,
  type ManagedPluginConstituentDetail,
  type ManagedPluginDiscoveryCandidate,
  type ManagedPluginDiscoveryResult,
  type ManagedPluginImportPreview,
  type ManagedPluginInspection,
  type ManagedPluginLifecycleRequest,
  type ManagedPluginForkTarget,
  type ManagedPluginSelection,
  type ManagedResult,
  type ManagedSetupProjectionPreview,
  type ManagedTemplate,
  type ManagedTemplateSettings,
  type ProjectPartChoice,
} from '../../shared/managed-agents-types';
import { BUILTIN_PROVIDER_IDS, providerDescriptor } from '../../shared/providers/descriptors';
import { onlyKeys } from '../../shared/records';
import { replaceManagedWildcards } from '../../shared/wildcard-replacer';
import { buildWildcardContext } from '../services/agent-wildcards';
import { managedAgents, previewPlain, switchPlain, restartManagedAgent, runningSnapshotFor, statusFor, statusBatchHeads, isAgentWorking } from '../services/managed-agents';
import { applyManagedSettings, convertToManaged, createManagedAgent, previewConvert } from '../services/managed-agents/agents';
import { withSwitchLock } from '../services/managed-agents/switch-lock';
import { previewManagedSetup } from '../services/managed-agents/delivery';
import type { NativeAssetSource } from '../services/managed-agents/discovery';
import { compatibilityReceipt } from '../services/managed-agents/compatibility';
import { blockingErrorMessage } from '../services/managed-agents/projection';
import { applyPushedSettings, checkTemplateSettings, ManagedError } from '../services/managed-agents/service';
import { executableBits } from '../services/managed-agents/file-modes';
import * as agentConfig from '../services/agent-config';
import * as projectStore from '../services/project-store';
import { resolveOrchestrator } from '../services/agent-system';
import { logFailure } from '../services/log-failure';
import { modelListFor } from '../services/model-check';
import { getProvider } from '../orchestrators';
import type { DurableAgentConfig, OrchestratorId } from '../../shared/types';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { arrayArg, booleanArg, numberArg, objectArg, stringArg, type ArgValidator } from './validation';
import { handle, handleWithEvent, lazyHostService, type Handle } from './handle';

type LibraryImports = typeof import('../services/managed-agents/library-imports');
const withImports = lazyHostService(() => import(/* webpackChunkName: "managed-library-imports" */ '../services/managed-agents/library-imports')
  .catch(() => {
    // telemetry-exempt: a missing chunk must not expose its path in the ManagedResult.
    throw new ManagedError('failed', 'The library import tools could not load. Try again.');
  }));

const KINDS: ManagedPartKind[] = ['block', 'skill', 'mcp'];
const idArg = () => stringArg({ maxLength: 128 });
const remoteIdArg = () => stringArg({ maxLength: 512 });
const kindArg = (): ArgValidator<ManagedPartKind> => (value, name) => {
  const v = stringArg({ maxLength: 16 })(value, name);
  if (!(KINDS as string[]).includes(v)) throw new Error(`Invalid ${name}`);
  return v as ManagedPartKind;
};
const modeArg = (): ArgValidator<'copy' | 'remove'> => (value, name) => {
  const v = stringArg({ maxLength: 16 })(value, name);
  if (v !== 'copy' && v !== 'remove') throw new Error(`Invalid ${name}`);
  return v;
};

function plainChoiceShape(value: unknown): void {
  const v = value as Record<string, unknown>;
  for (const key of ['restoreInstructions', 'restoreMcp']) {
    if (v[key] !== undefined && typeof v[key] !== 'boolean') throw new Error(`Invalid ${key}`);
  }
  if (typeof v.token !== 'string' || !v.token || v.token.length > 128) throw new Error('Invalid token');
}

function setupShape(value: unknown): void {
  const v = value as Record<string, unknown>;
  for (const key of ['blocks', 'skills', 'mcps']) {
    if (!Array.isArray(v[key]) || (v[key] as unknown[]).some((x) => typeof x !== 'string' || x.length > 128)) throw new Error(`Invalid setup ${key}`);
  }
  if (v.plugins !== undefined) managedPluginSelections(v.plugins);
  if (v.templateId !== undefined && typeof v.templateId !== 'string') throw new Error('Invalid setup templateId');
}
const keyArg = () => stringArg({ maxLength: 160 });
const hashArg = () => stringArg({ maxLength: 128 });
function choiceShape(value: unknown): void {
  const v = value as Record<string, unknown>;
  if (v.mode === 'copy' && typeof v.name === 'string' && v.name.length <= 200 && Object.keys(v).length === 2) return;
  if (v.mode === 'reuse' && typeof v.partId === 'string' && v.partId.length <= 128 && Object.keys(v).length === 2) return;
  throw new Error('Invalid choice');
}

function addTemplateShape(value: unknown): void {
  const v = value as Record<string, unknown>;
  if (typeof v.name !== 'string' || v.name.length > 200 || typeof v.approvePermissions !== 'boolean' || Object.keys(v).length !== 2) throw new Error('Invalid choice');
}
function updateTemplateShape(value: unknown): void {
  const v = value as Record<string, unknown>;
  if (typeof v.approvePermissions !== 'boolean' || !Array.isArray(v.targets) || v.targets.length > 500 || Object.keys(v).length !== 2) throw new Error('Invalid choice');
  for (const t of v.targets as unknown[]) {
    const r = t as Record<string, unknown>;
    if (!r || typeof r.projectPath !== 'string' || r.projectPath.length > 4096 || typeof r.agentId !== 'string' || r.agentId.length > 128) throw new Error('Invalid target');
  }
}

const setupArg = () => objectArg<{ blocks: string[]; skills: string[]; mcps: string[]; plugins?: ManagedPluginSelection[]; templateId?: string }>({ validate: setupShape });

function contentShape(value: unknown): void {
  const c = value as Record<string, unknown>;
  if (c.kind === 'block') {
    if (typeof c.content !== 'string') throw new Error('Invalid block content');
  } else if (c.kind === 'skill') {
    if (typeof c.skillName !== 'string' || !Array.isArray(c.files)) throw new Error('Invalid skill content');
  } else if (c.kind === 'mcp') {
    if (typeof c.serverKey !== 'string' || typeof c.transport !== 'string') throw new Error('Invalid MCP content');
  } else {
    throw new Error('Invalid part content');
  }
}

/**
 * Who made a change is never the renderer's to say: only the MCP tools set an
 * actor, under the Dispatcher's surface (D90). Anything else the window sends
 * as `actor` is dropped.
 */
export function withoutActor<T extends object>(input: T): Omit<T, 'actor'> {
  const { actor: _ignored, ...rest } = input as T & { actor?: unknown };
  return rest;
}

function remoteValue<T>(remote: ManagedResult<T>): T {
  if (remote.ok === false) throw new ManagedError(remote.code, remote.message ?? remote.code);
  return remote.value;
}

async function result<T>(fn: () => Promise<T>): Promise<ManagedResult<T>> {
  try {
    return { ok: true, value: await fn() };
  } catch (err) {
    if (err instanceof ManagedError) return { ok: false, code: err.code, message: err.message === err.code ? undefined : err.message };
    // telemetry-exempt: logged; the renderer shows a fixed message.
    logFailure('core:managed', 'Managed agents call failed', err);
    return { ok: false, code: 'failed', message: err instanceof Error ? err.message : undefined };
  }
}

export function registerManagedAgentsHandlers(): void {
  const s = () => managedAgents();
  /** `handle`, answering with a ManagedResult. */
  const call: Handle = (channel, args, run) => handle(channel, args, (...checked) => result(async () => run(...checked)));
  /** `call`, told which window asks: that identity is the host's to say, never the request's. */
  const callAs = <Args extends unknown[]>(channel: string, args: { [K in keyof Args]: ArgValidator<Args[K]> }, run: (actor: string, ...args: Args) => unknown): void =>
    handleWithEvent(channel, args, (event, ...checked) => result(async () => run(`renderer:${event.sender.id}`, ...checked)));

  const callImport = <Args extends unknown[]>(
    channel: string,
    args: { [K in keyof Args]: ArgValidator<Args[K]> },
    run: (imports: LibraryImports, ...args: Args) => unknown,
  ): void => handleWithEvent(channel, args, (event, ...checked) =>
    result(async () => withImports(event, channel, imports => run(imports, ...checked))));

  call(IPC.MANAGED.LIST_PARTS, [kindArg()], (kind) => s().listParts(kind));
  call(IPC.MANAGED.GET_PART, [idArg()], (id) => s().getPart(id));
  call(IPC.MANAGED.CREATE_PART,
    [objectArg<{ name: string; description?: string; content: ManagedPartContent }>({ validate: (v) => { stringArg({ maxLength: 200 })(v.name, 'name'); contentShape(v.content); } })],
    (input) => s().createPart(withoutActor(input)));
  call(IPC.MANAGED.UPDATE_PART,
    [objectArg<{ id: string; expectedRevision: number; expectedName?: string; expectedDescription?: string; name?: string; description?: string; content?: ManagedPartContent }>({ validate: (v) => {
      idArg()(v.id, 'id');
      numberArg()(v.expectedRevision, 'expectedRevision');
      if (v.expectedName !== undefined) stringArg({ minLength: 0, maxLength: 200 })(v.expectedName, 'expectedName');
      if (v.expectedDescription !== undefined) stringArg({ minLength: 0, maxLength: 2000 })(v.expectedDescription, 'expectedDescription');
      if (v.content !== undefined) contentShape(v.content);
    } })],
    (input) => s().updatePart(withoutActor(input)));
  call(IPC.MANAGED.FORK_PART,
    [idArg(), objectArg<{ projectPath: string; agentId: string }>({ optional: true }), stringArg({ optional: true, maxLength: 200 })],
    (id, agent, name) => s().forkPart({ id, ...(agent && { agent }), ...(name && { name }) }));
  call(IPC.MANAGED.BACK_TO_SHARED, [stringArg(), idArg(), idArg()], (projectPath, agentId, id) => s().backToShared({ projectPath, agentId, id }));
  call(IPC.MANAGED.DELETE_PART, [idArg(), numberArg(), modeArg()], (id, expectedRevision, mode) => s().deletePart({ id, expectedRevision, mode }));
  call(IPC.MANAGED.CONSUMERS, [idArg()], (id) => s().consumers(id));
  call(IPC.MANAGED.GET_SETUP, [stringArg(), idArg()], (projectPath, agentId) => s().getSetup(projectPath, agentId));
  call(IPC.MANAGED.SAVE_SETUP, [stringArg(), idArg(), setupArg()], (projectPath, agentId, setup) => s().saveSetup(projectPath, agentId, setup));
  // Switch to plain (#2927): the counterpart of Switch to managed, previewed first.
  call(IPC.MANAGED.PREVIEW_UNMANAGE, [stringArg(), idArg()], (projectPath, agentId) => previewPlain(projectPath, agentId));
  call(IPC.MANAGED.UNMANAGE,
    [stringArg(), idArg(), objectArg<ManagedPlainChoice>({ validate: plainChoiceShape })],
    (projectPath, agentId, choice) => switchPlain(projectPath, agentId, choice));
  call(IPC.MANAGED.PREVIEW,
    [stringArg(), idArg(), objectArg<{ blocks: string[]; skills: string[]; mcps: string[]; plugins?: ManagedPluginSelection[] }>({ optional: true, validate: setupShape })],
    async (projectPath, agentId, setup) => {
      const agent = await agentConfig.getDurableConfig(projectPath, agentId);
      if (!agent) throw new ManagedError('not_found');
      const provider = await resolveOrchestrator(projectPath, agent.orchestrator).catch((): undefined => undefined);
      const preview = await previewManagedSetup({ service: s(), projectPath, agent, provider, ...(setup && { setup: { version: setup.plugins?.length ? (2 as const) : (1 as const), ...setup } }) });
      // Its saved setup, while it runs on something else: what the session started with, beside it.
      const running = setup ? null : await runningSnapshotFor(projectPath, agentId).catch((): null => null);
      return running ? { ...preview, running } : preview;
    });
  // The New agent builder's Preview (#2895): the same render as delivery, for an
  // agent that doesn't exist yet, named as the person typed it, in the folder
  // Clubhouse would give it (`.clubhouse/agents/<name>/`).
  call(IPC.MANAGED.PREVIEW_DRAFT,
    [stringArg({ maxLength: 4096 }), objectArg<{ name: string; setup: { blocks: string[]; skills: string[]; mcps: string[]; plugins?: ManagedPluginSelection[] }; settings?: ManagedTemplateSettings }>({ validate: (v) => {
      stringArg({ maxLength: 200 })(v.name, 'name');
      setupShape(v.setup);
      // The CLI id, model, effort, orchestration fields and helper template, as a template's are checked.
      const checked = checkTemplateSettings(v.settings);
      if (checked.orchestrator && !getProvider(checked.orchestrator)) throw new Error('Invalid settings orchestrator');
    } })],
    async (projectPath, input) => {
      const settings = checkTemplateSettings(input.settings);
      const agent: DurableAgentConfig = {
        id: 'new-agent',
        name: input.name.trim() || 'new-agent',
        color: 'gray',
        createdAt: new Date().toISOString(),
        ...(settings.orchestrator && { orchestrator: settings.orchestrator }),
        ...(settings.model && settings.model !== 'default' && { model: settings.model }),
        ...(settings.effort && { effort: settings.effort }),
        ...(settings.isolateMcps !== undefined && { isolateMcps: settings.isolateMcps }),
        ...(settings.access && { access: settings.access }),
        ...(settings.freeAgentMode && { freeAgentMode: true }),
        ...(settings.orchestration && { orchestration: settings.orchestration }),
        ...(settings.helperTemplateId && { helperTemplateId: settings.helperTemplateId }),
      };
      const provider = await resolveOrchestrator(projectPath, agent.orchestrator).catch((): undefined => undefined);
      return previewManagedSetup({ service: s(), projectPath, agent, provider, setup: { version: input.setup.plugins?.length ? (2 as const) : (1 as const), ...input.setup }, projectOwnFrom: projectPath });
    });
  // The effort levels each model of a CLI takes, for the builder's Effort list. `default` is the CLI's default model's.
  // The project path no longer matters: provider profiles are gone (#2749), so a CLI has one model list.
  call(IPC.MANAGED.MODEL_EFFORTS,
    [stringArg({ maxLength: 64 }), stringArg({ optional: true, maxLength: 4096 })],
    async (cli, _projectPath): Promise<Record<string, string[]>> => {
      const provider = getProvider(cli as OrchestratorId);
      if (!provider) return {};
      // telemetry-exempt: a list that can't be read offers no levels; the Effort row says so.
      const list = await modelListFor(provider).catch((): null => null);
      const out: Record<string, string[]> = {};
      for (const m of list?.models ?? []) {
        if (m.efforts?.length) out[m.id] = [...m.efforts];
        if (m.isDefault) out.default = [...(m.efforts ?? [])];
      }
      return out;
    });

  call(IPC.MANAGED.LIST_TEMPLATES, [], () => s().listTemplates());
  call(IPC.MANAGED.SAVE_TEMPLATE,
    [objectArg<Omit<ManagedTemplate, 'builtin' | 'updatedAt' | 'id'> & { id?: string }>({ validate: (v) => { stringArg({ maxLength: 200 })(v.name, 'name'); setupShape(v.setup); } })],
    (input) => s().saveTemplate(withoutActor(input)));
  call(IPC.MANAGED.DELETE_TEMPLATE, [idArg()], (id) => s().deleteTemplate(id));
  call(IPC.MANAGED.TEMPLATE_FROM_AGENT,
    [stringArg(), idArg(), stringArg({ maxLength: 200 }), stringArg({ optional: true, maxLength: 2000 })],
    (projectPath, agentId, name, description) => s().templateFromAgent(projectPath, agentId, name, description ?? ''));
  const nextArg = () => objectArg<Pick<ManagedTemplate, 'setup' | 'settings'>>({ validate: (v) => setupShape(v.setup) });
  call(IPC.MANAGED.PREVIEW_TEMPLATE_PUSH, [idArg(), nextArg()], (id, next) => s().previewTemplatePush(id, next));
  call(IPC.MANAGED.PUSH_TEMPLATE,
    [idArg(), nextArg(), arrayArg(objectArg<{ projectPath: string; agentId: string }>())],
    async (id, next, targets): Promise<{ failed: Array<{ agentId: string; message: string }> }> => {
      const results = await s().pushTemplate(id, next, targets);
      const { failed, settled } = await applyPushedSettings(results, (t) => applyManagedSettings(t.projectPath, t.agentId, t.settings));
      await s().settleTemplatePush(id, settled);
      return { failed };
    });
  call(IPC.MANAGED.GET_DEFAULT_HELPER_TEMPLATE, [], () => s().defaultHelperTemplateId());
  call(IPC.MANAGED.SET_DEFAULT_HELPER_TEMPLATE, [idArg()], (id) => s().setDefaultHelperTemplateId(id));
  call(IPC.MANAGED.GET_HELPER_TEMPLATE_CHOICE, [], () => s().helperTemplateChoice());
  call(IPC.MANAGED.SET_HELPER_TEMPLATE_CHOICE, [booleanArg()], (on) => s().setHelperTemplateChoice(on));

  call(IPC.MANAGED.CREATE_AGENT,
    [stringArg(), objectArg<{ name: string; color: string; templateId?: string; setup?: { blocks: string[]; skills: string[]; mcps: string[]; plugins?: ManagedPluginSelection[] }; settings?: ManagedTemplateSettings; creationRequestId?: string }>({ validate: (v) => {
      stringArg({ maxLength: 200 })(v.name, 'name');
      stringArg({ maxLength: 64 })(v.color, 'color');
      if (v.setup !== undefined) setupShape(v.setup);
      if (v.creationRequestId !== undefined) stringArg({ maxLength: 128 })(v.creationRequestId, 'creationRequestId');
    } })],
    (projectPath, input) => createManagedAgent(projectPath, input));
  // One switch of an agent at a time: the second finds it managed.
  call(IPC.MANAGED.CONVERT_AGENT,
    [stringArg(), idArg(), booleanArg(), stringArg({ optional: true, maxLength: 128 })],
    (projectPath, agentId, keep, templateId) => withSwitchLock(agentId, () => convertToManaged(projectPath, agentId, { keep, ...(templateId && { templateId }) })));
  call(IPC.MANAGED.PREVIEW_CONVERT, [stringArg(), idArg()], (projectPath, agentId) => previewConvert(projectPath, agentId));
  call(IPC.MANAGED.APPLY_SETTINGS,
    [stringArg(), idArg(), objectArg<ManagedTemplateSettings>()],
    (projectPath, agentId, settings) => applyManagedSettings(projectPath, agentId, settings));
  type Status = Awaited<ReturnType<typeof statusFor>>;
  /** One request per paired computer (#5545), beside this computer's own reads. Answers in the order asked. */
  const statusBatch = async (agents: Array<{ projectPath: string; agentId: string }>): Promise<Array<ManagedResult<Status>>> => {
    const heads = statusBatchHeads();
    const hosts = new Map<string, string[]>();
    const batches = new Map<string, Promise<ManagedResult<Array<ManagedResult<Status>>>>>();
    const reads = agents.map(({ projectPath, agentId }) => {
      try {
        const remote = parseRemoteManagedAddress(agentId);
        if (!remote) return () => result(() => statusFor(projectPath, agentId, heads));
        const ids = hosts.get(remote.hostId) ?? [];
        hosts.set(remote.hostId, ids);
        const at = ids.push(remote.agentId) - 1;
        return () => result(async () => remoteValue(remoteValue(await batches.get(remote.hostId)!)[at]));
      } catch (err) {
        // telemetry-exempt: a malformed address is logged by `result` and fails its own entry alone.
        return () => result<Status>(async () => { throw err; });
      }
    });
    for (const [hostId, ids] of hosts) batches.set(hostId, result(() => remoteManagedStatusBatch<Status>(hostId, ids)));
    return Promise.all(reads.map((read) => read()));
  };
  call(IPC.MANAGED.STATUS, [stringArg(), remoteIdArg()], async (projectPath, agentId) => {
    const remote = await remoteManaged<Status>(agentId, 'status');
    return remote ? remoteValue(remote) : statusFor(projectPath, agentId);
  });
  // One call for a list of agents (#5445). Each answers for itself: one that fails doesn't fail the others.
  call(IPC.MANAGED.STATUS_BATCH,
    [arrayArg(objectArg<{ projectPath: string; agentId: string }>({ validate: (v) => {
      stringArg()(v.projectPath, 'projectPath');
      remoteIdArg()(v.agentId, 'agentId');
    } }), { maxLength: 2000 })],
    (agents) => statusBatch(agents));
  call(IPC.MANAGED.PROJECT_GIT_EXCLUDES,
    [stringArg()],
    async (projectPath) => (await import('../services/managed-agents/git-excludes')).managedRootExcludesInEffect(projectPath));
  call(IPC.MANAGED.IS_WORKING, [remoteIdArg()], async (agentId) => {
    const remote = await remoteManaged<boolean>(agentId, 'working');
    return remote ? remoteValue(remote) : isAgentWorking(agentId);
  });
  call(IPC.MANAGED.RESTART,
    [stringArg(), remoteIdArg(), objectArg<{ fresh?: boolean; whenTurnEnds?: boolean }>({ optional: true })],
    async (projectPath, agentId, options) => {
      const remote = await remoteManaged<Awaited<ReturnType<typeof restartManagedAgent>>>(agentId, 'restart', options);
      return remote ? remoteValue(remote) : restartManagedAgent(projectPath, agentId, options ?? {});
    });
  // Reached only through the preload's executableBits(File[]): the paths come from
  // webUtils.getPathForFile, so they are files the person dropped or picked.
  // Only each file's mode is read, as true, false or null (D96).
  call(IPC.MANAGED.EXECUTABLE_BITS, [arrayArg(stringArg({ minLength: 0, maxLength: 4096 }), { maxLength: 2000 })], (paths) => executableBits(paths));
  callImport(IPC.MANAGED.PROJECT_PARTS, [stringArg()], (imports, projectPath) => imports.projectPartsInventory(s(), projectPath));
  callImport(IPC.MANAGED.REVIEW_PROJECT_PART, [stringArg(), keyArg()], (imports, projectPath, key) => imports.reviewProjectPart(s(), projectPath, key));
  callImport(IPC.MANAGED.ADD_PROJECT_PART,
    [stringArg(), keyArg(), hashArg(), objectArg<ProjectPartChoice>({ validate: choiceShape })],
    (imports, projectPath, key, hash, choice) => imports.addProjectPart(s(), projectPath, key, hash, choice));
  callImport(IPC.MANAGED.UPDATE_PROJECT_PART,
    [stringArg(), idArg(), numberArg({ integer: true, min: 0 }), hashArg()],
    (imports, projectPath, partId, expectedRevision, hash) => imports.updateProjectPart(s(), projectPath, partId, expectedRevision, hash));
  callImport(IPC.MANAGED.KEEP_PROJECT_PART, [stringArg(), idArg(), hashArg()], (imports, projectPath, partId, hash) => imports.keepProjectPart(s(), projectPath, partId, hash));
  callImport(IPC.MANAGED.PROJECT_TEMPLATES, [], (imports) => imports.allProjectTemplates(s()));
  callImport(IPC.MANAGED.REVIEW_PROJECT_TEMPLATE,
    [stringArg(), keyArg(), booleanArg()],
    (imports, projectPath, key, approve) => imports.reviewProjectTemplate(s(), projectPath, key, approve));
  callImport(IPC.MANAGED.ADD_PROJECT_TEMPLATE,
    [stringArg(), keyArg(), hashArg(), objectArg<{ name: string; approvePermissions: boolean }>({ validate: addTemplateShape })],
    (imports, projectPath, key, hash, choice) => imports.addProjectTemplate(s(), projectPath, key, hash, choice));
  callImport(IPC.MANAGED.UPDATE_PROJECT_TEMPLATE,
    [stringArg(), idArg(), hashArg(), objectArg<{ approvePermissions: boolean; targets: Array<{ projectPath: string; agentId: string }> }>({ validate: updateTemplateShape })],
    (imports, projectPath, templateId, hash, choice) => imports.updateProjectTemplate(s(), projectPath, templateId, hash, choice));
  callImport(IPC.MANAGED.KEEP_PROJECT_TEMPLATE,
    [stringArg(), idArg(), hashArg()],
    (imports, projectPath, templateId, hash) => imports.keepProjectTemplate(s(), projectPath, templateId, hash));
  call(IPC.MANAGED.SET_CLUBHOUSE_FEATURES, [stringArg(), idArg(), booleanArg()], async (projectPath, agentId, on) => {
    await agentConfig.setClubhouseFeatures(projectPath, agentId, on);
    // Every open settings page and card shows the switch: tell them, as the service does for its writes.
    broadcastToAllWindows(IPC.MANAGED.CHANGED);
  });

  // On-demand lifecycle evidence only. Existing lifecycle handlers and authority are unchanged.
  call(IPC.MANAGED.RESTART_STATUS, [stringArg(), remoteIdArg()], async (projectPath, agentId) => {
    try {
      const remote = await remoteManaged<import('../../shared/managed-agents-types').ManagedRestartStatus>(agentId, 'restart-status');
      if (remote) return remoteValue(remote);
      return await (await import('../services/managed-agents/restart-status')).readRestartStatus(projectPath, agentId);
    } catch {
      // telemetry-exempt: inspection exposes only a fixed refusal, never dependency/provider errors.
      throw new ManagedError('failed', 'Restart status is unavailable. No lifecycle action was taken.');
    }
  });

  // Managed Plugins (#6004 Phase 1): list, inspect, discover, preview import, import independent copy, and live projection/budget preview.
  const pluginSourceForProject = (project: { id: string; name: string; path: string }): NativeAssetSource => {
    const { id: projectId, path: root } = project;
    const { conventions } = getProvider(BUILTIN_PROVIDER_IDS[0])!;
    return { root, conventions, registeredProject: true, plugins: { root, sourceKey: projectId, projectId, scope: { kind: 'project', projectId } } };
  };

  const registeredProjectFor = async (projectPath: string) => {
    const projects = await projectStore.list();
    const project = projects.find((p) => p.path === projectPath);
    if (!project) throw new ManagedError('not_found', 'Plugin imports require a registered project.');
    return project;
  };

  call(IPC.MANAGED.LIST_PLUGINS, [], () => s().listInertParts('plugin'));

  call(IPC.MANAGED.INSPECT_PLUGIN, [idArg()], async (id): Promise<ManagedPluginInspection> => {
    const summary = await s().getInertPart(id);
    if (!summary || summary.kind !== 'plugin') throw new ManagedError('not_found', 'Plugin not found.');
    const bundle = await s().readPluginBundle(id);
    if ('missing' in bundle) throw new ManagedError('not_found', 'Plugin not found.');
    if ('corrupt' in bundle) throw new ManagedError('invalid', bundle.message);
    const constituents = bundle.children.map((child): ManagedPluginConstituentDetail => {
      const { key, kind, assetId, revision, sha256 } = child.constituent;
      const inert = { key, kind, assetId, revision, sha256, phase1Status: 'inert' as const };
      if ('corrupt' in child) return { ...inert, name: key, exclusionReason: child.message, corrupt: true, corruptMessage: child.message };
      const { name } = child;
      if (child.kind === 'skill') return { ...inert, name, phase1Status: 'active', skillName: child.payload.skillName, fileCount: child.payload.files.length };
      if (child.kind === 'rule') {
        const { activation } = child.payload;
        if (activation === 'always') return { ...inert, name, phase1Status: 'active', activation };
        return { ...inert, name, activation, exclusionReason: `Scoped (${activation}) rules are not activated in Phase 1. Exclude explicitly to enable this plugin's skills and always-on rules.` };
      }
      if (child.kind === 'mcp') {
        return {
          ...inert,
          name,
          serverKey: child.payload.serverKey,
          transport: child.payload.transport,
          exclusionReason: 'Bundled MCP servers are blocked — installation route disabled. Exclude explicitly to enable this plugin\'s skills and always-on rules.',
        };
      }
      return {
        ...inert,
        name,
        sourceEvent: child.payload.sourceEvent,
        event: child.payload.event,
        exclusionReason: 'Bundled hooks are not activated in Phase 1. Exclude explicitly to enable this plugin\'s skills and always-on rules.',
      };
    });
    return {
      id: bundle.id,
      name: bundle.name,
      description: bundle.payload.description,
      revision: bundle.revision,
      updatedAt: summary.updatedAt,
      usedBy: summary.usedBy,
      templates: summary.templates,
      scope: bundle.payload.scope,
      bundleSha256: bundle.payload.bundleSha256,
      ...(bundle.payload.upstreamVersion && { upstreamVersion: bundle.payload.upstreamVersion }),
      provenance: bundle.payload.provenance,
      constituents,
      remoteCapability: summary.remoteCapability ?? {
        metadataRead: 'available',
        mutation: 'unavailable',
        executionReview: 'unavailable',
        implicitMutationFallback: false,
      },
    };
  });

  callImport(IPC.MANAGED.DISCOVER_PLUGINS, [stringArg({ optional: true, maxLength: 4096 })], async (imports, projectPath): Promise<ManagedPluginDiscoveryResult[]> => {
    const projects = projectPath ? [await registeredProjectFor(projectPath)] : await projectStore.list();
    const out: ManagedPluginDiscoveryResult[] = [];
    for (const project of projects) {
      const discovery = await imports.discoverManagedAssets(pluginSourceForProject(project), { includePlugins: true });
      const candidates: ManagedPluginDiscoveryCandidate[] = discovery.candidates
        .filter((c): c is Extract<typeof c, { kind: 'plugin' }> => c.kind === 'plugin')
        .map(({ id, nativeName, format, state, problem, diagnostics }) => ({ id, nativeName, format, state, ...(problem && { problem }), diagnostics }));
      out.push({ projectPath: project.path, projectId: project.id, projectName: project.name, candidates, notes: discovery.notes });
    }
    return out;
  });

  callImport(IPC.MANAGED.PREVIEW_PLUGIN_IMPORT,
    [stringArg({ maxLength: 4096 }), stringArg({ maxLength: 128 }), stringArg({ optional: true, maxLength: 200 })],
    async (imports, projectPath, candidateId, name): Promise<ManagedPluginImportPreview> => {
      const project = await registeredProjectFor(projectPath);
      const source = pluginSourceForProject(project);
      const discovery = await imports.discoverManagedAssets(source, { includePlugins: true });
      const candidate = discovery.candidates.find((c): c is Extract<typeof c, { kind: 'plugin' }> => c.kind === 'plugin' && c.id === candidateId);
      if (!candidate) throw new ManagedError('not_found', 'The plugin candidate is no longer discoverable. Discover again.');
      const existing = await s().listInertParts('plugin');
      const taken = new Set(existing.map((p) => p.name.toLowerCase()));
      const wanted = (name?.trim() || candidate.nativeName).slice(0, 120);
      let suggestedName = wanted;
      for (let i = 2; taken.has(suggestedName.toLowerCase()); i++) suggestedName = `${wanted} (${i})`;
      const prepared = await imports.prepareManagedAssetImport(s(), source, { candidateId, mode: 'copy', name: suggestedName }, project.id);
      const { candidate: reviewed, scope, bundleSha256, provenance, constituents, matches, droppedEnvValues, diagnostics, note } =
        prepared.preview as unknown as Omit<ManagedPluginImportPreview, 'suggestedName' | 'sharedReimportDisabled'>;
      return { candidate: reviewed, suggestedName, scope, bundleSha256, provenance, constituents, matches, sharedReimportDisabled: false, droppedEnvValues, diagnostics, note };
    });

  callImport(IPC.MANAGED.IMPORT_PLUGIN,
    [stringArg({ maxLength: 4096 }), stringArg({ maxLength: 128 }), stringArg({ maxLength: 200 })],
    async (imports, projectPath, candidateId, name) => {
      const project = await registeredProjectFor(projectPath);
      const prepared = await imports.prepareManagedAssetImport(s(), pluginSourceForProject(project), { candidateId, mode: 'copy', name }, project.id);
      return prepared.commit('user');
    });

  handleWithEvent(IPC.MANAGED.PREVIEW_PLUGIN_IMPACT, [
    objectArg<ManagedPluginLifecycleRequest>({ validate: value => {
      idArg()(value.pluginId, 'pluginId');
      if (value.operation === 'rollback') {
        numberArg({ min: 1 })(value.revision, 'revision');
        if (!Number.isSafeInteger(value.revision) || !onlyKeys(value, ['pluginId', 'operation', 'revision'])) throw new ManagedError('invalid');
      } else if (value.operation === 'reimport') {
        stringArg({ maxLength: 4096 })(value.projectPath, 'projectPath'); idArg()(value.candidateId, 'candidateId');
        if (!onlyKeys(value, ['pluginId', 'operation', 'projectPath', 'candidateId'])) throw new ManagedError('invalid');
      } else if (value.operation !== 'remove' || !onlyKeys(value, ['pluginId', 'operation'])) throw new ManagedError('invalid');
      return true;
    } }),
  ], (event, request) => result(async () => {
    const actor = `renderer:${event.sender.id}`;
    if (request.operation !== 'reimport') return s().previewPluginImpact(request.pluginId, request, actor);
    return withImports(event, IPC.MANAGED.PREVIEW_PLUGIN_IMPACT, async imports => {
      const project = await registeredProjectFor(request.projectPath);
      const source = pluginSourceForProject(project);
      return s().previewPluginImpact(request.pluginId, { operation: 'reimport',
        readSnapshot: () => imports.readPluginCandidate(source.plugins!, request.candidateId) }, actor);
    });
  }));

  callAs(IPC.MANAGED.COMMIT_PLUGIN_IMPACT, [idArg(), idArg(), stringArg({ maxLength: 64 })],
    (actor, pluginId, token, digest) => s().commitPluginImpact(pluginId, token, digest, actor));

  callAs(IPC.MANAGED.FORK_PLUGIN, [idArg(), objectArg<ManagedPluginForkTarget>({ validate: target => {
    if (target.kind === 'agent') {
      stringArg({ maxLength: 4096 })(target.projectPath, 'projectPath'); idArg()(target.agentId, 'agentId');
      if (!onlyKeys(target, ['kind', 'projectPath', 'agentId'])) throw new ManagedError('invalid');
    } else if (target.kind === 'template') {
      idArg()(target.templateId, 'templateId');
      if (!onlyKeys(target, ['kind', 'templateId'])) throw new ManagedError('invalid');
    } else throw new ManagedError('invalid');
    return true;
  } }), stringArg({ maxLength: 120 })], async (actor, pluginId, target, name) => {
    if (target.kind === 'agent') await registeredProjectFor(target.projectPath);
    return s().forkPlugin(pluginId, target, name, actor);
  });

  call(IPC.MANAGED.PREVIEW_SETUP,
    [objectArg<{ setup: { blocks: string[]; skills: string[]; mcps: string[]; plugins?: ManagedPluginSelection[] }; provider?: string; projectPath?: string; agentId?: string; agentName?: string }>({ validate: (v) => {
      setupShape(v.setup);
      if (v.provider !== undefined) stringArg({ maxLength: 64 })(v.provider, 'provider');
      if (v.projectPath !== undefined) stringArg({ maxLength: 4096 })(v.projectPath, 'projectPath');
      if (v.agentId !== undefined) idArg()(v.agentId, 'agentId');
      if (v.agentName !== undefined) stringArg({ minLength: 0, maxLength: 200 })(v.agentName, 'agentName');
    } })],
    async (input): Promise<ManagedSetupProjectionPreview> => {
      let providerId = input.provider;
      let agent: DurableAgentConfig | null = null;
      if (input.projectPath && input.agentId) {
        agent = await agentConfig.getDurableConfig(input.projectPath, input.agentId);
        if (!providerId) {
          const resolved = await resolveOrchestrator(input.projectPath, agent?.orchestrator).catch((): undefined => undefined);
          providerId = resolved?.id ?? agent?.orchestrator;
        }
      }
      const targetProvider = providerId || BUILTIN_PROVIDER_IDS[0];
      const projectId = input.projectPath ? await s().projectIdForPath(input.projectPath, agent?.worktreePath) : undefined;
      const rendered: DurableAgentConfig | null = agent ?? (input.agentId ? null : {
        id: 'new-agent',
        name: input.agentName?.trim() || 'new-agent',
        color: 'gray',
        createdAt: '',
        ...(providerDescriptor(targetProvider)?.hasManagedInstructionsByteBudget && { orchestrator: targetProvider }),
      });
      const wildcards = input.projectPath && rendered ? buildWildcardContext(rendered, input.projectPath) : null;
      const plan = await s().projectSetup(input.setup, {
        provider: targetProvider,
        projectId,
        ...(wildcards && { renderInstructions: (raw: string) => replaceManagedWildcards(raw, wildcards) }),
        estimatedBudget: !wildcards,
      });
      return {
        pluginProjection: plan.summary,
        compatibility: compatibilityReceipt({ desired: plan.summary }),
        antigravityBudget: plan.antigravityBudget,
        blocked: plan.blocked,
        ...(plan.blocked && { refusalMessage: blockingErrorMessage(plan) }),
      };
    });
}
