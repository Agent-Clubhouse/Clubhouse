import { remoteManaged } from '../services/remote-managed';
/**
 * IPC for Clubhouse-managed agents (#2819). Every call returns a
 * ManagedResult so the renderer gets a code and plain message, never a raw
 * error. Arguments are shape-checked here; the service checks meaning.
 */
import { ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import type { ManagedPartContent, ManagedPartKind, ManagedPlainChoice, ManagedResult, ManagedTemplate, ManagedTemplateSettings, ProjectPartChoice } from '../../shared/managed-agents-types';
import { dismissMigrationNotice, managedAgents, previewPlain, switchPlain, restartManagedAgent, runningSnapshotFor, statusFor, statusBatchHeads, isAgentWorking } from '../services/managed-agents';
import { applyManagedSettings, convertToManaged, createManagedAgent, previewConvert } from '../services/managed-agents/agents';
import { withSwitchLock } from '../services/managed-agents/auto-migrate';
import { previewManagedSetup } from '../services/managed-agents/delivery';
import { checkTemplateSettings, ManagedError } from '../services/managed-agents/service';
import { executableBits } from '../services/managed-agents/file-modes';
import { addProjectPart, keepProjectPart, projectPartsInventory, reviewProjectPart, updateProjectPart } from '../services/managed-agents/project-parts';
import { addProjectTemplate, allProjectTemplates, keepProjectTemplate, reviewProjectTemplate, updateProjectTemplate } from '../services/managed-agents/project-templates';
import * as agentConfig from '../services/agent-config';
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

const setupArg = () => objectArg<{ blocks: string[]; skills: string[]; mcps: string[]; templateId?: string }>({ validate: setupShape });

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
  ipcMain.handle(IPC.MANAGED.PREVIEW, withHostValidatedArgs([stringArg(), idArg(), objectArg<{ blocks: string[]; skills: string[]; mcps: string[] }>({ optional: true, validate: setupShape })], (_e, projectPath, agentId, setup) => result(async () => {
    const agent = await agentConfig.getDurableConfig(projectPath, agentId);
    if (!agent) throw new ManagedError('not_found');
    const provider = await resolveOrchestrator(projectPath, agent.orchestrator).catch((): undefined => undefined);
    const preview = await previewManagedSetup({ service: s(), projectPath, agent, provider, ...(setup && { setup: { version: 1 as const, ...setup } }) });
    // Its saved setup, while it runs on something else: what the session started with, beside it.
    const running = setup ? null : await runningSnapshotFor(projectPath, agentId).catch((): null => null);
    return running ? { ...preview, running } : preview;
  }), IPC.MANAGED.PREVIEW));
  // The New agent builder's Preview (#2895): the same render as delivery, for an
  // agent that doesn't exist yet, named as the person typed it, in the folder
  // Clubhouse would give it (`.clubhouse/agents/<name>/`).
  ipcMain.handle(IPC.MANAGED.PREVIEW_DRAFT, withHostValidatedArgs(
    [stringArg({ maxLength: 4096 }), objectArg<{ name: string; setup: { blocks: string[]; skills: string[]; mcps: string[] }; settings?: ManagedTemplateSettings }>({ validate: (v) => {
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
      return previewManagedSetup({ service: s(), projectPath, agent, provider, setup: { version: 1 as const, ...input.setup }, projectOwnFrom: projectPath });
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
    [stringArg(), objectArg<{ name: string; color: string; templateId?: string; setup?: { blocks: string[]; skills: string[]; mcps: string[] }; settings?: ManagedTemplateSettings; creationRequestId?: string }>({ validate: (v) => {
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
  const status = (projectPath: string, agentId: string, heads?: ReturnType<typeof statusBatchHeads>) => result(async () => {
    const remote = await remoteManaged<Awaited<ReturnType<typeof statusFor>>>(agentId, 'status');
    if (remote) return remoteValue(remote);
    return heads ? statusFor(projectPath, agentId, heads) : statusFor(projectPath, agentId);
  });
  ipcMain.handle(IPC.MANAGED.STATUS, withHostValidatedArgs([stringArg(), remoteIdArg()],
    (_e, projectPath, agentId) => status(projectPath, agentId), IPC.MANAGED.STATUS));
  // One call for a list of agents (#5445). Each answers for itself: one that fails doesn't fail the others.
  ipcMain.handle(IPC.MANAGED.STATUS_BATCH, withHostValidatedArgs(
    [arrayArg(objectArg<{ projectPath: string; agentId: string }>({ validate: (v) => {
      stringArg()(v.projectPath, 'projectPath');
      remoteIdArg()(v.agentId, 'agentId');
    } }), { maxLength: 2000 })],
    (_e, agents) => result(async () => {
      const heads = statusBatchHeads();
      return Promise.all(agents.map((a) => status(a.projectPath, a.agentId, heads)));
    }), IPC.MANAGED.STATUS_BATCH,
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

}
