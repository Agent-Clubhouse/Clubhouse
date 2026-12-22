import { isManagedHookRequest } from '../../shared/remote-managed-hooks';
import type { ManagedHookRequest } from '../../shared/managed-hook-types';
import { parseRemoteManagedAddress, remoteManaged, remoteManagedStatusBatch } from '../services/remote-managed';
/**
 * IPC for Clubhouse-managed agents (#2819). Every call returns a
 * ManagedResult so the renderer gets a code and plain message, never a raw
 * error. Arguments are shape-checked here; the service checks meaning.
 */
import { ipcMain } from 'electron';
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
import { replaceManagedWildcards } from '../../shared/wildcard-replacer';
import { buildWildcardContext } from '../services/agent-wildcards';
import { dismissMigrationNotice, managedAgents, previewPlain, switchPlain, restartManagedAgent, runningSnapshotFor, statusFor, statusBatchHeads, isAgentWorking } from '../services/managed-agents';
import { applyManagedSettings, convertToManaged, createManagedAgent, previewConvert } from '../services/managed-agents/agents';
import { withSwitchLock } from '../services/managed-agents/auto-migrate';
import { previewManagedSetup } from '../services/managed-agents/delivery';
import { discoverManagedAssets, type NativeAssetSource } from '../services/managed-agents/discovery';
import { prepareManagedAssetImport } from '../services/managed-agents/imports';
import { readPluginCandidate } from '../services/managed-agents/plugin-import';
import { compatibilityReceipt } from '../services/managed-agents/compatibility';
import { blockingErrorMessage } from '../services/managed-agents/projection';
import { checkTemplateSettings, ManagedError } from '../services/managed-agents/service';
import { executableBits } from '../services/managed-agents/file-modes';
import { addProjectPart, keepProjectPart, projectPartsInventory, reviewProjectPart, updateProjectPart } from '../services/managed-agents/project-parts';
import { addProjectTemplate, allProjectTemplates, keepProjectTemplate, reviewProjectTemplate, updateProjectTemplate } from '../services/managed-agents/project-templates';
import * as agentConfig from '../services/agent-config';
import * as projectStore from '../services/project-store';
import { resolveOrchestrator } from '../services/agent-system';
import { appLog } from '../services/log-service';
import { modelListFor } from '../services/model-check';
import { getProvider } from '../orchestrators';
import type { DurableAgentConfig, OrchestratorId } from '../../shared/types';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { arrayArg, booleanArg, numberArg, objectArg, stringArg, type ArgValidator, withHostValidatedArgs } from './validation';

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
    appLog('core:managed', 'warn', 'Managed agents call failed', { meta: { error: err instanceof Error ? err.message : String(err) } });
    return { ok: false, code: 'failed', message: err instanceof Error ? err.message : undefined };
  }
}

export function registerManagedAgentsHandlers(): void {
  const s = () => managedAgents();

  ipcMain.handle(IPC.MANAGED.LIST_PARTS, withHostValidatedArgs([kindArg()], (_e, kind) => result(() => s().listParts(kind)), IPC.MANAGED.LIST_PARTS));
  ipcMain.handle(IPC.MANAGED.GET_PART, withHostValidatedArgs([idArg()], (_e, id) => result(() => s().getPart(id)), IPC.MANAGED.GET_PART));
  ipcMain.handle(IPC.MANAGED.CREATE_PART, withHostValidatedArgs(
    [objectArg<{ name: string; description?: string; content: ManagedPartContent }>({ validate: (v) => { stringArg({ maxLength: 200 })(v.name, 'name'); contentShape(v.content); } })],
    (_e, input) => result(() => s().createPart(withoutActor(input))), IPC.MANAGED.CREATE_PART,
  ));
  ipcMain.handle(IPC.MANAGED.UPDATE_PART, withHostValidatedArgs(
    [objectArg<{ id: string; expectedRevision: number; expectedName?: string; expectedDescription?: string; name?: string; description?: string; content?: ManagedPartContent }>({ validate: (v) => {
      idArg()(v.id, 'id');
      numberArg()(v.expectedRevision, 'expectedRevision');
      if (v.expectedName !== undefined) stringArg({ minLength: 0, maxLength: 200 })(v.expectedName, 'expectedName');
      if (v.expectedDescription !== undefined) stringArg({ minLength: 0, maxLength: 2000 })(v.expectedDescription, 'expectedDescription');
      if (v.content !== undefined) contentShape(v.content);
    } })],
    (_e, input) => result(() => s().updatePart(withoutActor(input))), IPC.MANAGED.UPDATE_PART,
  ));
  ipcMain.handle(IPC.MANAGED.FORK_PART, withHostValidatedArgs(
    [idArg(), objectArg<{ projectPath: string; agentId: string }>({ optional: true }), stringArg({ optional: true, maxLength: 200 })],
    (_e, id, agent, name) => result(() => s().forkPart({ id, ...(agent && { agent }), ...(name && { name }) })), IPC.MANAGED.FORK_PART,
  ));
  ipcMain.handle(IPC.MANAGED.BACK_TO_SHARED, withHostValidatedArgs([stringArg(), idArg(), idArg()], (_e, projectPath, agentId, id) => result(() => s().backToShared({ projectPath, agentId, id })), IPC.MANAGED.BACK_TO_SHARED));
  ipcMain.handle(IPC.MANAGED.DELETE_PART, withHostValidatedArgs(
    [idArg(), numberArg(), modeArg()],
    (_e, id, expectedRevision, mode) => result(() => s().deletePart({ id, expectedRevision, mode })), IPC.MANAGED.DELETE_PART,
  ));
  ipcMain.handle(IPC.MANAGED.PERSONA_COPIES, withHostValidatedArgs([stringArg(), idArg()], (_e, projectPath, agentId) => result(() => s().personaCopies(projectPath, agentId)), IPC.MANAGED.PERSONA_COPIES));
  ipcMain.handle(IPC.MANAGED.REMOVE_PERSONA_COPIES, withHostValidatedArgs(
    [stringArg(), idArg(), idArg(), numberArg({ integer: true, min: 1 }), numberArg({ integer: true, min: 1 })],
    (_e, projectPath, agentId, id, expectedRevision, expectedRemoved) => result(() => s().removePersonaCopies({ projectPath, agentId, id, expectedRevision, expectedRemoved })), IPC.MANAGED.REMOVE_PERSONA_COPIES,
  ));
  ipcMain.handle(IPC.MANAGED.RESTORE_PART_REVISION, withHostValidatedArgs(
    [idArg(), numberArg({ integer: true, min: 1 }), numberArg({ integer: true, min: 1 })],
    (_e, id, revision, expectedRevision) => result(() => s().restorePartRevision({ id, revision, expectedRevision })), IPC.MANAGED.RESTORE_PART_REVISION,
  ));
  ipcMain.handle(IPC.MANAGED.CONSUMERS, withHostValidatedArgs([idArg()], (_e, id) => result(() => s().consumers(id)), IPC.MANAGED.CONSUMERS));

  ipcMain.handle(IPC.MANAGED.GET_SETUP, withHostValidatedArgs([stringArg(), idArg()], (_e, projectPath, agentId) => result(() => s().getSetup(projectPath, agentId)), IPC.MANAGED.GET_SETUP));
  ipcMain.handle(IPC.MANAGED.SAVE_SETUP, withHostValidatedArgs([stringArg(), idArg(), setupArg()], (_e, projectPath, agentId, setup) => result(() => s().saveSetup(projectPath, agentId, setup)), IPC.MANAGED.SAVE_SETUP));
  // Switch to plain (#2927): the counterpart of Switch to managed, previewed first.
  ipcMain.handle(IPC.MANAGED.PREVIEW_UNMANAGE, withHostValidatedArgs([stringArg(), idArg()], (_e, projectPath, agentId) => result(() => previewPlain(projectPath, agentId)), IPC.MANAGED.PREVIEW_UNMANAGE));
  ipcMain.handle(IPC.MANAGED.UNMANAGE, withHostValidatedArgs(
    [stringArg(), idArg(), objectArg<ManagedPlainChoice>({ validate: plainChoiceShape })],
    (_e, projectPath, agentId, choice) => result(() => switchPlain(projectPath, agentId, choice)), IPC.MANAGED.UNMANAGE,
  ));
  ipcMain.handle(IPC.MANAGED.PREVIEW, withHostValidatedArgs([stringArg(), idArg(), objectArg<{ blocks: string[]; skills: string[]; mcps: string[]; plugins?: ManagedPluginSelection[] }>({ optional: true, validate: setupShape })], (_e, projectPath, agentId, setup) => result(async () => {
    const agent = await agentConfig.getDurableConfig(projectPath, agentId);
    if (!agent) throw new ManagedError('not_found');
    const provider = await resolveOrchestrator(projectPath, agent.orchestrator).catch((): undefined => undefined);
    const preview = await previewManagedSetup({ service: s(), projectPath, agent, provider, ...(setup && { setup: { version: setup.plugins?.length ? (2 as const) : (1 as const), ...setup } }) });
    // Its saved setup, while it runs on something else: what the session started with, beside it.
    const running = setup ? null : await runningSnapshotFor(projectPath, agentId).catch((): null => null);
    return running ? { ...preview, running } : preview;
  }), IPC.MANAGED.PREVIEW));
  // The New agent builder's Preview (#2895): the same render as delivery, for an
  // agent that doesn't exist yet, named as the person typed it, in the folder
  // Clubhouse would give it (`.clubhouse/agents/<name>/`).
  ipcMain.handle(IPC.MANAGED.PREVIEW_DRAFT, withHostValidatedArgs(
    [stringArg({ maxLength: 4096 }), objectArg<{ name: string; setup: { blocks: string[]; skills: string[]; mcps: string[]; plugins?: ManagedPluginSelection[] }; settings?: ManagedTemplateSettings }>({ validate: (v) => {
      stringArg({ maxLength: 200 })(v.name, 'name');
      setupShape(v.setup);
      // The CLI id, model, effort, orchestration fields and helper template, as a template's are checked.
      const checked = checkTemplateSettings(v.settings);
      if (checked.orchestrator && !getProvider(checked.orchestrator)) throw new Error('Invalid settings orchestrator');
    } })],
    (_e, projectPath, input) => result(async () => {
      const settings = checkTemplateSettings(input.settings);
      const agent: DurableAgentConfig = {
        id: 'new-agent',
        name: input.name.trim() || 'new-agent',
        color: 'gray',
        createdAt: new Date().toISOString(),
        ...(settings.orchestrator && { orchestrator: settings.orchestrator }),
        ...(settings.model && settings.model !== 'default' && { model: settings.model }),
        ...(settings.effort && { effort: settings.effort }),
        ...(settings.access && { access: settings.access }),
        ...(settings.freeAgentMode && { freeAgentMode: true }),
        ...(settings.orchestration && { orchestration: settings.orchestration }),
        ...(settings.helperTemplateId && { helperTemplateId: settings.helperTemplateId }),
      };
      const provider = await resolveOrchestrator(projectPath, agent.orchestrator).catch((): undefined => undefined);
      return previewManagedSetup({ service: s(), projectPath, agent, provider, setup: { version: input.setup.plugins?.length ? (2 as const) : (1 as const), ...input.setup }, projectOwnFrom: projectPath });
    }), IPC.MANAGED.PREVIEW_DRAFT,
  ));
  // The effort levels each model of a CLI takes, for the builder's Effort list. `default` is the CLI's default model's.
  ipcMain.handle(IPC.MANAGED.MODEL_EFFORTS, withHostValidatedArgs([stringArg({ maxLength: 64 }), stringArg({ optional: true, maxLength: 4096 })],
    // The project path no longer matters: provider profiles are gone (#2749), so a CLI has one model list.
    (_e, cli, _projectPath) => result(async (): Promise<Record<string, string[]>> => {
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
    }), IPC.MANAGED.MODEL_EFFORTS));

  ipcMain.handle(IPC.MANAGED.LIST_TEMPLATES, withHostValidatedArgs([], () => result(() => s().listTemplates()), IPC.MANAGED.LIST_TEMPLATES));
  ipcMain.handle(IPC.MANAGED.SAVE_TEMPLATE, withHostValidatedArgs(
    [objectArg<Omit<ManagedTemplate, 'builtin' | 'updatedAt' | 'id'> & { id?: string }>({ validate: (v) => { stringArg({ maxLength: 200 })(v.name, 'name'); setupShape(v.setup); } })],
    (_e, input) => result(() => s().saveTemplate(withoutActor(input))), IPC.MANAGED.SAVE_TEMPLATE,
  ));
  ipcMain.handle(IPC.MANAGED.DELETE_TEMPLATE, withHostValidatedArgs([idArg()], (_e, id) => result(() => s().deleteTemplate(id)), IPC.MANAGED.DELETE_TEMPLATE));
  ipcMain.handle(IPC.MANAGED.TEMPLATE_FROM_AGENT, withHostValidatedArgs([stringArg(), idArg(), stringArg({ maxLength: 200 }), stringArg({ optional: true, maxLength: 2000 })],
    (_e, projectPath, agentId, name, description) => result(() => s().templateFromAgent(projectPath, agentId, name, description ?? '')), IPC.MANAGED.TEMPLATE_FROM_AGENT));
  const nextArg = () => objectArg<Pick<ManagedTemplate, 'setup' | 'settings'>>({ validate: (v) => setupShape(v.setup) });
  ipcMain.handle(IPC.MANAGED.PREVIEW_TEMPLATE_PUSH, withHostValidatedArgs([idArg(), nextArg()], (_e, id, next) => result(() => s().previewTemplatePush(id, next)), IPC.MANAGED.PREVIEW_TEMPLATE_PUSH));
  ipcMain.handle(IPC.MANAGED.PUSH_TEMPLATE, withHostValidatedArgs(
    [idArg(), nextArg(), arrayArg(objectArg<{ projectPath: string; agentId: string }>())],
    (_e, id, next, targets) => result(async (): Promise<{ failed: Array<{ agentId: string; message: string }> }> => {
      const results = await s().pushTemplate(id, next, targets);
      const failed: Array<{ agentId: string; message: string }> = [];
      const applied: Array<{ projectPath: string; agentId: string }> = [];
      for (const t of results) {
        if (t.failed) { failed.push({ agentId: t.agentId, message: t.failed }); continue; }
        try {
          await applyManagedSettings(t.projectPath, t.agentId, t.settings);
          if (Object.keys(t.settings).length > 0) applied.push({ projectPath: t.projectPath, agentId: t.agentId });
        } catch (err) { failed.push({ agentId: t.agentId, message: err instanceof Error ? err.message : String(err) }); }
      }
      await s().settleTemplatePush(id, applied);
      return { failed };
    }), IPC.MANAGED.PUSH_TEMPLATE,
  ));
  ipcMain.handle(IPC.MANAGED.GET_DEFAULT_HELPER_TEMPLATE, withHostValidatedArgs([], () => result(() => s().defaultHelperTemplateId()), IPC.MANAGED.GET_DEFAULT_HELPER_TEMPLATE));
  ipcMain.handle(IPC.MANAGED.SET_DEFAULT_HELPER_TEMPLATE, withHostValidatedArgs([idArg()], (_e, id) => result(() => s().setDefaultHelperTemplateId(id)), IPC.MANAGED.SET_DEFAULT_HELPER_TEMPLATE));
  ipcMain.handle(IPC.MANAGED.GET_HELPER_TEMPLATE_CHOICE, withHostValidatedArgs([], () => result(() => s().helperTemplateChoice()), IPC.MANAGED.GET_HELPER_TEMPLATE_CHOICE));
  ipcMain.handle(IPC.MANAGED.SET_HELPER_TEMPLATE_CHOICE, withHostValidatedArgs([booleanArg()], (_e, on) => result(() => s().setHelperTemplateChoice(on)), IPC.MANAGED.SET_HELPER_TEMPLATE_CHOICE));

  ipcMain.handle(IPC.MANAGED.CREATE_AGENT, withHostValidatedArgs(
    [stringArg(), objectArg<{ name: string; color: string; templateId?: string; setup?: { blocks: string[]; skills: string[]; mcps: string[]; plugins?: ManagedPluginSelection[] }; settings?: ManagedTemplateSettings; creationRequestId?: string }>({ validate: (v) => {
      stringArg({ maxLength: 200 })(v.name, 'name');
      stringArg({ maxLength: 64 })(v.color, 'color');
      if (v.setup !== undefined) setupShape(v.setup);
      if (v.creationRequestId !== undefined) stringArg({ maxLength: 128 })(v.creationRequestId, 'creationRequestId');
    } })],
    (_e, projectPath, input) => result(() => createManagedAgent(projectPath, input)), IPC.MANAGED.CREATE_AGENT,
  ));
  ipcMain.handle(IPC.MANAGED.CONVERT_AGENT, withHostValidatedArgs([stringArg(), idArg(), booleanArg(), stringArg({ optional: true, maxLength: 128 })],
    // One switch of an agent at a time, with the automatic one (D59): the second finds it managed.
    (_e, projectPath, agentId, keep, templateId) => result(() => withSwitchLock(agentId, () => convertToManaged(projectPath, agentId, { keep, ...(templateId && { templateId }) }))), IPC.MANAGED.CONVERT_AGENT));
  ipcMain.handle(IPC.MANAGED.PREVIEW_CONVERT, withHostValidatedArgs([stringArg(), idArg()],
    (_e, projectPath, agentId) => result(() => previewConvert(projectPath, agentId)), IPC.MANAGED.PREVIEW_CONVERT));
  ipcMain.handle(IPC.MANAGED.APPLY_SETTINGS, withHostValidatedArgs([stringArg(), idArg(), objectArg<ManagedTemplateSettings>()],
    (_e, projectPath, agentId, settings) => result(() => applyManagedSettings(projectPath, agentId, settings)), IPC.MANAGED.APPLY_SETTINGS));
  type Status = Awaited<ReturnType<typeof statusFor>>;
  const status = (projectPath: string, agentId: string) => result(async () => {
    const remote = await remoteManaged<Status>(agentId, 'status');
    return remote ? remoteValue(remote) : statusFor(projectPath, agentId);
  });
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
  ipcMain.handle(IPC.MANAGED.STATUS, withHostValidatedArgs([stringArg(), remoteIdArg()],
    (_e, projectPath, agentId) => status(projectPath, agentId), IPC.MANAGED.STATUS));
  // One call for a list of agents (#5445). Each answers for itself: one that fails doesn't fail the others.
  ipcMain.handle(IPC.MANAGED.STATUS_BATCH, withHostValidatedArgs(
    [arrayArg(objectArg<{ projectPath: string; agentId: string }>({ validate: (v) => {
      stringArg()(v.projectPath, 'projectPath');
      remoteIdArg()(v.agentId, 'agentId');
    } }), { maxLength: 2000 })],
    (_e, agents) => result(() => statusBatch(agents)), IPC.MANAGED.STATUS_BATCH,
  ));
  ipcMain.handle(IPC.MANAGED.DISMISS_MIGRATION_NOTICE, withHostValidatedArgs([stringArg(), idArg()],
    (_e, projectPath, agentId) => result(() => dismissMigrationNotice(projectPath, agentId)), IPC.MANAGED.DISMISS_MIGRATION_NOTICE));
  ipcMain.handle(IPC.MANAGED.PROJECT_GIT_EXCLUDES, withHostValidatedArgs([stringArg()],
    (_e, projectPath) => result(async () => (await import('../services/managed-agents/git-excludes')).managedRootExcludesInEffect(projectPath)), IPC.MANAGED.PROJECT_GIT_EXCLUDES));
  ipcMain.handle(IPC.MANAGED.IS_WORKING, withHostValidatedArgs([remoteIdArg()],
    (_e, agentId) => result(async () => {
      const remote = await remoteManaged<boolean>(agentId, 'working');
      return remote ? remoteValue(remote) : isAgentWorking(agentId);
    }), IPC.MANAGED.IS_WORKING));
  ipcMain.handle(IPC.MANAGED.RESTART, withHostValidatedArgs(
    [stringArg(), remoteIdArg(), objectArg<{ fresh?: boolean; whenTurnEnds?: boolean }>({ optional: true })],
    (_e, projectPath, agentId, options) => result(async () => {
      const remote = await remoteManaged<Awaited<ReturnType<typeof restartManagedAgent>>>(agentId, 'restart', options);
      return remote ? remoteValue(remote) : restartManagedAgent(projectPath, agentId, options ?? {});
    }), IPC.MANAGED.RESTART,
  ));
  // Reached only through the preload's executableBits(File[]): the paths come from
  // webUtils.getPathForFile, so they are files the person dropped or picked.
  // Only each file's mode is read, as true, false or null (D96).
  ipcMain.handle(IPC.MANAGED.EXECUTABLE_BITS, withHostValidatedArgs([arrayArg(stringArg({ minLength: 0, maxLength: 4096 }), { maxLength: 2000 })],
    (_e, paths) => result(() => executableBits(paths)), IPC.MANAGED.EXECUTABLE_BITS));
  ipcMain.handle(IPC.MANAGED.PROJECT_PARTS, withHostValidatedArgs([stringArg()], (_e, projectPath) => result(() => projectPartsInventory(s(), projectPath)), IPC.MANAGED.PROJECT_PARTS));
  ipcMain.handle(IPC.MANAGED.REVIEW_PROJECT_PART, withHostValidatedArgs([stringArg(), keyArg()], (_e, projectPath, key) => result(() => reviewProjectPart(s(), projectPath, key)), IPC.MANAGED.REVIEW_PROJECT_PART));
  ipcMain.handle(IPC.MANAGED.ADD_PROJECT_PART, withHostValidatedArgs([stringArg(), keyArg(), hashArg(), objectArg<ProjectPartChoice>({ validate: choiceShape })],
    (_e, projectPath, key, hash, choice) => result(() => addProjectPart(s(), projectPath, key, hash, choice)), IPC.MANAGED.ADD_PROJECT_PART));
  ipcMain.handle(IPC.MANAGED.UPDATE_PROJECT_PART, withHostValidatedArgs([stringArg(), idArg(), numberArg({ integer: true, min: 0 }), hashArg()],
    (_e, projectPath, partId, expectedRevision, hash) => result(() => updateProjectPart(s(), projectPath, partId, expectedRevision, hash)), IPC.MANAGED.UPDATE_PROJECT_PART));
  ipcMain.handle(IPC.MANAGED.KEEP_PROJECT_PART, withHostValidatedArgs([stringArg(), idArg(), hashArg()],
    (_e, projectPath, partId, hash) => result(() => keepProjectPart(s(), projectPath, partId, hash)), IPC.MANAGED.KEEP_PROJECT_PART));
  ipcMain.handle(IPC.MANAGED.PROJECT_TEMPLATES, withHostValidatedArgs([], () => result(() => allProjectTemplates(s())), IPC.MANAGED.PROJECT_TEMPLATES));
  ipcMain.handle(IPC.MANAGED.REVIEW_PROJECT_TEMPLATE, withHostValidatedArgs([stringArg(), keyArg(), booleanArg()],
    (_e, projectPath, key, approve) => result(() => reviewProjectTemplate(s(), projectPath, key, approve)), IPC.MANAGED.REVIEW_PROJECT_TEMPLATE));
  ipcMain.handle(IPC.MANAGED.ADD_PROJECT_TEMPLATE, withHostValidatedArgs([stringArg(), keyArg(), hashArg(), objectArg<{ name: string; approvePermissions: boolean }>({ validate: addTemplateShape })],
    (_e, projectPath, key, hash, choice) => result(() => addProjectTemplate(s(), projectPath, key, hash, choice)), IPC.MANAGED.ADD_PROJECT_TEMPLATE));
  ipcMain.handle(IPC.MANAGED.UPDATE_PROJECT_TEMPLATE, withHostValidatedArgs(
    [stringArg(), idArg(), hashArg(), objectArg<{ approvePermissions: boolean; targets: Array<{ projectPath: string; agentId: string }> }>({ validate: updateTemplateShape })],
    (_e, projectPath, templateId, hash, choice) => result(() => updateProjectTemplate(s(), projectPath, templateId, hash, choice)), IPC.MANAGED.UPDATE_PROJECT_TEMPLATE));
  ipcMain.handle(IPC.MANAGED.KEEP_PROJECT_TEMPLATE, withHostValidatedArgs([stringArg(), idArg(), hashArg()],
    (_e, projectPath, templateId, hash) => result(() => keepProjectTemplate(s(), projectPath, templateId, hash)), IPC.MANAGED.KEEP_PROJECT_TEMPLATE));
  ipcMain.handle(IPC.MANAGED.SET_CLUBHOUSE_FEATURES, withHostValidatedArgs([stringArg(), idArg(), booleanArg()],
    (_e, projectPath, agentId, on) => result(async () => {
      await agentConfig.setClubhouseFeatures(projectPath, agentId, on);
      // Every open settings page and card shows the switch: tell them, as the service does for its writes.
      broadcastToAllWindows(IPC.MANAGED.CHANGED);
    }), IPC.MANAGED.SET_CLUBHOUSE_FEATURES));

  // On-demand lifecycle evidence only. Existing lifecycle handlers and authority are unchanged.
  ipcMain.handle(IPC.MANAGED.RESTART_STATUS, withHostValidatedArgs([stringArg(), remoteIdArg()],
    (_e, projectPath, agentId) => result(async () => {
      try {
        const remote = await remoteManaged<import('../../shared/managed-agents-types').ManagedRestartStatus>(agentId, 'restart-status');
        if (remote) return remoteValue(remote);
        return await (await import('../services/managed-agents/restart-status')).readRestartStatus(projectPath, agentId);
      } catch {
        // telemetry-exempt: inspection exposes only a fixed refusal, never dependency/provider errors.
        throw new ManagedError('failed', 'Restart status is unavailable. No lifecycle action was taken.');
      }
    }), IPC.MANAGED.RESTART_STATUS));

  // Managed Plugins (#6004 Phase 1): list, inspect, discover, preview import, import independent copy, and live projection/budget preview.
  const pluginSourceForProject = (project: { id: string; name: string; path: string }): NativeAssetSource => {
    const defaultProvider = getProvider(BUILTIN_PROVIDER_IDS[0]);
    const conventions = defaultProvider?.conventions ?? {
      configDir: '.claude',
      localInstructionsFile: 'CLAUDE.md',
      legacyInstructionsFile: 'CLAUDE.md',
      mcpConfigFile: '.mcp.json',
      skillsDir: 'skills',
      agentTemplatesDir: 'agents',
      localSettingsFile: 'settings.local.json',
    };
    return {
      root: project.path,
      conventions,
      registeredProject: true,
      plugins: {
        root: project.path,
        sourceKey: project.id,
        projectId: project.id,
        scope: { kind: 'project', projectId: project.id },
      },
    };
  };

  const registeredProjectFor = async (projectPath: string) => {
    const projects = await projectStore.list();
    const project = projects.find((p) => p.path === projectPath);
    if (!project) throw new ManagedError('not_found', 'Plugin imports require a registered project.');
    return project;
  };

  // Governance accepts identity-only arguments; sender identity and execution pins come from the host.
  ipcMain.handle(IPC.MANAGED.LIST_PLUGIN_HOOKS, withHostValidatedArgs([stringArg({ maxLength: 4096 }), idArg()],
    (_event, projectPath, agentId) => result(() => s().listPluginHooks(projectPath, agentId)), IPC.MANAGED.LIST_PLUGIN_HOOKS));
  ipcMain.handle(IPC.MANAGED.PLUGIN_HOOK_ACTION, withHostValidatedArgs([stringArg({ maxLength: 4096 }), idArg(), objectArg<ManagedHookRequest>({ validate: isManagedHookRequest })],
    (event, projectPath, agentId, request) => result(() => s().pluginHookAction(projectPath, agentId, request, `renderer:${event.sender.id}`)), IPC.MANAGED.PLUGIN_HOOK_ACTION));
  ipcMain.handle(IPC.MANAGED.LIST_PLUGIN_MCP_GOVERNANCE, withHostValidatedArgs([stringArg({ maxLength: 4096 }), idArg()],
    (event, projectPath, agentId) => result(() => s().listPluginMcpGovernance(projectPath, agentId, `renderer:${event.sender.id}`)), IPC.MANAGED.LIST_PLUGIN_MCP_GOVERNANCE));
  ipcMain.handle(IPC.MANAGED.PROPOSE_PLUGIN_MCP, withHostValidatedArgs([stringArg({ maxLength: 4096 }), idArg(), idArg(), idArg()],
    (event, projectPath, agentId, pluginId, key) => result(() => s().proposePluginMcp(projectPath, agentId, pluginId, key, `renderer:${event.sender.id}`)), IPC.MANAGED.PROPOSE_PLUGIN_MCP));
  ipcMain.handle(IPC.MANAGED.REVIEW_PLUGIN_MCP, withHostValidatedArgs([stringArg({ maxLength: 4096 }), idArg(), idArg(), idArg(), idArg(), stringArg({ maxLength: 64 })],
    (event, projectPath, agentId, pluginId, key, record, digest) => result(() => s().reviewPluginMcp(projectPath, agentId, pluginId, key, record, digest, `renderer:${event.sender.id}`)), IPC.MANAGED.REVIEW_PLUGIN_MCP));
  ipcMain.handle(IPC.MANAGED.REVOKE_PLUGIN_MCP, withHostValidatedArgs([stringArg({ maxLength: 4096 }), idArg(), idArg(), idArg(), idArg()],
    (event, projectPath, agentId, pluginId, key, record) => result(() => s().revokePluginMcp(projectPath, agentId, pluginId, key, record, `renderer:${event.sender.id}`)), IPC.MANAGED.REVOKE_PLUGIN_MCP));

  ipcMain.handle(IPC.MANAGED.LIST_PLUGINS, withHostValidatedArgs([], () => result(() => s().listInertParts('plugin')), IPC.MANAGED.LIST_PLUGINS));

  ipcMain.handle(IPC.MANAGED.INSPECT_PLUGIN, withHostValidatedArgs([idArg()], (_e, id) => result(async (): Promise<ManagedPluginInspection> => {
    const summary = await s().getInertPart(id);
    if (!summary || summary.kind !== 'plugin') throw new ManagedError('not_found', 'Plugin not found.');
    const bundle = await s().readPluginBundle(id);
    if ('missing' in bundle) throw new ManagedError('not_found', 'Plugin not found.');
    if ('corrupt' in bundle) throw new ManagedError('invalid', bundle.message);
    const constituents: ManagedPluginConstituentDetail[] = bundle.children.map((child) => {
      const base = {
        key: child.constituent.key,
        kind: child.constituent.kind,
        assetId: child.constituent.assetId,
        revision: child.constituent.revision,
        sha256: child.constituent.sha256,
      };
      if ('corrupt' in child) {
        return {
          ...base,
          name: child.constituent.key,
          phase1Status: 'inert' as const,
          exclusionReason: child.message,
          corrupt: true,
          corruptMessage: child.message,
        };
      }
      if (child.kind === 'skill') {
        return {
          ...base,
          name: child.name,
          phase1Status: 'active' as const,
          skillName: child.payload.skillName,
          fileCount: child.payload.files.length,
        };
      }
      if (child.kind === 'rule') {
        const always = child.payload.activation === 'always';
        return {
          ...base,
          name: child.name,
          phase1Status: always ? ('active' as const) : ('inert' as const),
          activation: child.payload.activation,
          ...(!always && {
            exclusionReason: `Scoped (${child.payload.activation}) rules are not activated in Phase 1. Exclude explicitly to enable this plugin's skills and always-on rules.`,
          }),
        };
      }
      if (child.kind === 'mcp') {
        return {
          ...base,
          name: child.name,
          phase1Status: 'inert' as const,
          serverKey: child.payload.serverKey,
          transport: child.payload.transport,
          exclusionReason: 'Bundled MCP servers are blocked — installation route disabled. Host-only proposals never activate an MCP. Exclude explicitly to enable this plugin\'s skills and always-on rules.',
        };
      }
      return {
        ...base,
        name: child.name,
        phase1Status: 'inert' as const,
        sourceEvent: child.payload.sourceEvent,
        event: child.payload.event,
        exclusionReason: 'Bundled hooks are not activated in Phase 1 (hook runner and approval review arrive in a later phase). Exclude explicitly to enable this plugin\'s skills and always-on rules.',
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
  }), IPC.MANAGED.INSPECT_PLUGIN));

  ipcMain.handle(IPC.MANAGED.DISCOVER_PLUGINS, withHostValidatedArgs([stringArg({ optional: true, maxLength: 4096 })], (_e, projectPath) => result(async (): Promise<ManagedPluginDiscoveryResult[]> => {
    const projects = projectPath ? [await registeredProjectFor(projectPath)] : await projectStore.list();
    const out: ManagedPluginDiscoveryResult[] = [];
    for (const project of projects) {
      const discovery = await discoverManagedAssets(pluginSourceForProject(project), { includePlugins: true });
      const candidates: ManagedPluginDiscoveryCandidate[] = discovery.candidates
        .filter((c): c is Extract<typeof c, { kind: 'plugin' }> => c.kind === 'plugin')
        .map((c) => ({
          id: c.id,
          nativeName: c.nativeName,
          format: c.format,
          state: c.state,
          ...(c.problem && { problem: c.problem }),
          diagnostics: c.diagnostics,
        }));
      out.push({
        projectPath: project.path,
        projectId: project.id,
        projectName: project.name,
        candidates,
        notes: discovery.notes,
      });
    }
    return out;
  }), IPC.MANAGED.DISCOVER_PLUGINS));

  ipcMain.handle(IPC.MANAGED.PREVIEW_PLUGIN_IMPORT, withHostValidatedArgs(
    [stringArg({ maxLength: 4096 }), stringArg({ maxLength: 128 }), stringArg({ optional: true, maxLength: 200 })],
    (_e, projectPath, candidateId, name) => result(async (): Promise<ManagedPluginImportPreview> => {
      const project = await registeredProjectFor(projectPath);
      const source = pluginSourceForProject(project);
      const discovery = await discoverManagedAssets(source, { includePlugins: true });
      const candidate = discovery.candidates.find((c): c is Extract<typeof c, { kind: 'plugin' }> => c.kind === 'plugin' && c.id === candidateId);
      if (!candidate) throw new ManagedError('not_found', 'The plugin candidate is no longer discoverable. Discover again.');
      const existing = await s().listInertParts('plugin');
      const taken = new Set(existing.map((p) => p.name.toLowerCase()));
      let suggestedName = (name?.trim() || candidate.nativeName).slice(0, 120);
      if (taken.has(suggestedName.toLowerCase())) {
        for (let i = 2; ; i++) {
          const nextName = `${suggestedName} (${i})`;
          if (!taken.has(nextName.toLowerCase())) { suggestedName = nextName; break; }
        }
      }
      const prepared = await prepareManagedAssetImport(s(), source, { candidateId, mode: 'copy', name: suggestedName }, project.id);
      const p = prepared.preview as {
        candidate: ManagedPluginDiscoveryCandidate;
        scope: ManagedPluginImportPreview['scope'];
        bundleSha256: string;
        provenance: ManagedPluginImportPreview['provenance'];
        constituents: ManagedPluginImportPreview['constituents'];
        matches: ManagedPluginImportPreview['matches'];
        droppedEnvValues: string[];
        diagnostics: ManagedPluginImportPreview['diagnostics'];
        note: string;
      };
      return {
        candidate: p.candidate,
        suggestedName,
        scope: p.scope,
        bundleSha256: p.bundleSha256,
        provenance: p.provenance,
        constituents: p.constituents,
        matches: p.matches,
        sharedReimportDisabled: false,
        droppedEnvValues: p.droppedEnvValues,
        diagnostics: p.diagnostics,
        note: p.note,
      };
    }), IPC.MANAGED.PREVIEW_PLUGIN_IMPORT,
  ));

  ipcMain.handle(IPC.MANAGED.IMPORT_PLUGIN, withHostValidatedArgs(
    [stringArg({ maxLength: 4096 }), stringArg({ maxLength: 128 }), stringArg({ maxLength: 200 })],
    (_e, projectPath, candidateId, name) => result(async () => {
      const project = await registeredProjectFor(projectPath);
      const prepared = await prepareManagedAssetImport(s(), pluginSourceForProject(project), { candidateId, mode: 'copy', name }, project.id);
      return prepared.commit('user');
    }), IPC.MANAGED.IMPORT_PLUGIN,
  ));

  ipcMain.handle(IPC.MANAGED.PREVIEW_PLUGIN_IMPACT, withHostValidatedArgs([
    objectArg<ManagedPluginLifecycleRequest>({ validate: value => {
      idArg()(value.pluginId, 'pluginId');
      if (value.operation === 'rollback') {
        numberArg({ min: 1 })(value.revision, 'revision');
        if (!Number.isSafeInteger(value.revision) || Object.keys(value).some(key => !['pluginId', 'operation', 'revision'].includes(key))) throw new ManagedError('invalid');
      } else if (value.operation === 'reimport') {
        stringArg({ maxLength: 4096 })(value.projectPath, 'projectPath'); idArg()(value.candidateId, 'candidateId');
        if (Object.keys(value).some(key => !['pluginId', 'operation', 'projectPath', 'candidateId'].includes(key))) throw new ManagedError('invalid');
      } else if (value.operation !== 'remove' || Object.keys(value).some(key => !['pluginId', 'operation'].includes(key))) throw new ManagedError('invalid');
      return true;
    } }),
  ], (event, request) => result(async () => {
    const actor = `renderer:${event.sender.id}`;
    if (request.operation === 'reimport') {
      const project = await registeredProjectFor(request.projectPath);
      const source = pluginSourceForProject(project);
      return s().previewPluginImpact(request.pluginId, { operation: 'reimport',
        readSnapshot: () => readPluginCandidate(source.plugins!, request.candidateId) }, actor);
    }
    return s().previewPluginImpact(request.pluginId, request, actor);
  }), IPC.MANAGED.PREVIEW_PLUGIN_IMPACT));

  ipcMain.handle(IPC.MANAGED.COMMIT_PLUGIN_IMPACT, withHostValidatedArgs([idArg(), idArg(), stringArg({ maxLength: 64 })],
    (event, pluginId, token, digest) => result(() => s().commitPluginImpact(pluginId, token, digest, `renderer:${event.sender.id}`)), IPC.MANAGED.COMMIT_PLUGIN_IMPACT));

  ipcMain.handle(IPC.MANAGED.FORK_PLUGIN, withHostValidatedArgs([idArg(), objectArg<ManagedPluginForkTarget>({ validate: target => {
    if (target.kind === 'agent') {
      stringArg({ maxLength: 4096 })(target.projectPath, 'projectPath'); idArg()(target.agentId, 'agentId');
      if (Object.keys(target).some(key => !['kind', 'projectPath', 'agentId'].includes(key))) throw new ManagedError('invalid');
    } else if (target.kind === 'template') {
      idArg()(target.templateId, 'templateId');
      if (Object.keys(target).some(key => !['kind', 'templateId'].includes(key))) throw new ManagedError('invalid');
    } else throw new ManagedError('invalid');
    return true;
  } }), stringArg({ maxLength: 120 })], (event, pluginId, target, name) => result(async () => {
    if (target.kind === 'agent') await registeredProjectFor(target.projectPath);
    return s().forkPlugin(pluginId, target, name, `renderer:${event.sender.id}`);
  }), IPC.MANAGED.FORK_PLUGIN));

  ipcMain.handle(IPC.MANAGED.PREVIEW_SETUP, withHostValidatedArgs(
    [objectArg<{ setup: { blocks: string[]; skills: string[]; mcps: string[]; plugins?: ManagedPluginSelection[] }; provider?: string; projectPath?: string; agentId?: string; agentName?: string }>({ validate: (v) => {
      setupShape(v.setup);
      if (v.provider !== undefined) stringArg({ maxLength: 64 })(v.provider, 'provider');
      if (v.projectPath !== undefined) stringArg({ maxLength: 4096 })(v.projectPath, 'projectPath');
      if (v.agentId !== undefined) idArg()(v.agentId, 'agentId');
      if (v.agentName !== undefined) stringArg({ minLength: 0, maxLength: 200 })(v.agentName, 'agentName');
    } })],
    (_e, input) => result(async (): Promise<ManagedSetupProjectionPreview> => {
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
      let renderInstructions: ((raw: string) => string) | undefined;
      let estimatedBudget = true;
      if (input.projectPath && agent) {
        const ctx = buildWildcardContext(agent, input.projectPath);
        renderInstructions = (raw: string) => replaceManagedWildcards(raw, ctx);
        estimatedBudget = false;
      } else if (input.projectPath && !input.agentId) {
        const draftAgent: DurableAgentConfig = {
          id: 'new-agent',
          name: input.agentName?.trim() || 'new-agent',
          color: 'gray',
          createdAt: '',
          ...(providerDescriptor(targetProvider)?.hasManagedInstructionsByteBudget && { orchestrator: targetProvider }),
        };
        const ctx = buildWildcardContext(draftAgent, input.projectPath);
        renderInstructions = (raw: string) => replaceManagedWildcards(raw, ctx);
        estimatedBudget = false;
      }
      const plan = await s().projectSetup(input.setup, {
        provider: targetProvider,
        projectId,
        ...(renderInstructions && { renderInstructions }),
        estimatedBudget,
      });
      return {
        pluginProjection: plan.summary,
        compatibility: compatibilityReceipt({ desired: plan.summary }),
        antigravityBudget: plan.antigravityBudget,
        blocked: plan.blocked,
        ...(plan.blocked && { refusalMessage: blockingErrorMessage(plan) }),
      };
    }), IPC.MANAGED.PREVIEW_SETUP,
  ));

}
