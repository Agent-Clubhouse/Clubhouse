import { compatibilityReceipt } from './compatibility';
import { assertHandoffControlAuthority, handoffControlPrecondition } from '../handoff-control-authority';
import { accessWithResolvedExecutionPolicy, validateExecutionPolicy, hasExecutionPolicy } from '../../../shared/execution-policy';
/**
 * Agent-level managed operations (#2893): create a managed agent, preview
 * and switch an existing one to managed, and apply a template's settings.
 * They combine the managed-agents service with agent config and
 * orchestration policy.
 */
import { callerAccess, isAccessLevel, withAccess, type AccessLevel } from '../../../shared/agent-access';
import { accessForNewAgent, getDefaultAccess, getPermissionMode } from '../free-agent-settings';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as agentConfig from '../agent-config';
import { carryPersonaOrchestration, setOrchestrationPolicy } from '../orchestration-policy';
import { resolveOrchestrator } from '../agent-system';
import { contextWindowCheck } from '../context-window';
import { legacyClubhouseModeEnabled, materializedDefaults, materializedInstructions, type MaterializedDefaults } from './legacy-migration';
import type { DurableAgentConfig } from '../../../shared/types';
import { MANAGED_WILDCARDS, replaceManagedWildcards } from '../../../shared/wildcard-replacer';
import { buildWildcardContext } from '../agent-wildcards';
import { antigravityInstructionsTooLargeMessage, evaluateAntigravityInstructionsBudget } from './antigravity-instructions';
import type {
  ManagedAgentSetup,
  ManagedConvertPreview,
  ManagedMcpContent,
  ManagedPartContent,
  ManagedSkillContent,
  ManagedTemplateSettings,
} from '../../../shared/managed-agents-types';
import type { ValidationIssue } from '../../../shared/asset-catalog-types';
import type { OrchestratorProvider } from '../../orchestrators/types';
import { readLocalMcpJson } from '../agent-settings-service';
import { adoptNativeMcpServer, MAX_SKILL_BUNDLE_BYTES, MAX_SKILL_FILES, validatePayload } from '../asset-catalog/validation';
import { CLUBHOUSE_MCP_PART_ID } from '../../../shared/managed-agents-types';
import { managedAgents } from './index';
import { BUILTIN_BLOCK_IDS } from './builtins';
import { ManagedError } from './service';
import {
  backupInstructions,
  clearAwaitingFirstStart,
  clearPendingSwitch,
  discardBackup,
  markAwaitingFirstStart,
  readPendingSwitch,
  writePendingSwitch,
  type PendingSwitch,
} from './before-managed';
import { backupMcpFile, hasMcpFileToKeep, MCP_BACKUP_DIR, mcpBackupPath } from './mcp-backup';
import { appLog } from '../log-service';
import { skillsFolderOf } from '../../../shared/skills-folder';
import { providerDescriptor } from '../../../shared/providers/descriptors';
import { applyTemplateGrants, type TemplateGrantCap } from '../agent-grants-service';

export interface CreateManagedAgentInput {
  /** Temporary renderer row to replace when the durable record appears. */
  creationRequestId?: string;
  name: string;
  color: string;
  /** Start from this template. Omit to build from scratch. */
  templateId?: string;
  /** The setup to save. When a template is given too, this replaces the template's parts. */
  setup?: Omit<ManagedAgentSetup, 'version'>;
  /** Settings over the template's. */
  settings?: ManagedTemplateSettings;
  /**
   * false: a plain (unmanaged) agent in its own folder, with these settings and
   * no template or parts (create_managed_agent, #2900, D94).
   */
  managed?: false;
  /** A Clubhouse MCP creation must use its separately authorized bootstrap. */
  deferDispatcherConnection?: true;
  /** Import workflow recovery preserves partial state for inspection, never deletes it incidentally. */
  preserveOnFailure?: true;
}

/**
 * Asked with the Access a new agent will have and where it comes from, before
 * anything is made; throws to refuse (D126: an agent never sets Access above its own).
 */
export type NewAgentAccessCheck = (level: AccessLevel, from: 'settings' | 'template' | 'default') => void;

export interface PreparedManagedCreation {
  settings: ManagedTemplateSettings;
  setup: Omit<ManagedAgentSetup, 'version'>;
}

/** The level a createDurable access argument gives, worked out as creation does: a level, a legacy on/off, or unset for the Default access. */
function newAgentLevel(projectPath: string, access: boolean | AccessLevel | undefined): AccessLevel {
  return accessForNewAgent(typeof access === 'boolean' ? { freeAgentMode: access } : { access }, projectPath);
}

const namesAccess = (s: ManagedTemplateSettings | undefined) => s?.access !== undefined || s?.freeAgentMode !== undefined || (s?.sandbox !== undefined || s?.approvalPolicy !== undefined);

async function availableOrchestrator(projectPath: string, orchestrator: ManagedTemplateSettings['orchestrator']) {
  const provider = await resolveOrchestrator(projectPath, orchestrator);
  const availability = await provider.checkAvailability();
  if (!availability.available) {
    throw new ManagedError('invalid', `${provider.displayName} is unavailable. ${availability.error || 'Install it or choose an available CLI before creating the agent.'}`);
  }
  return provider.id;
}

function createAgentRecord(
  projectPath: string,
  input: CreateManagedAgentInput,
  settings: ManagedTemplateSettings,
  writePrecondition?: agentConfig.AgentConfigWritePrecondition,
): Promise<DurableAgentConfig> {
  assertHandoffControlAuthority();
  const args: Parameters<typeof agentConfig.createDurable> = [
    projectPath, input.name, input.color, settings.model, true, settings.orchestrator, settings.access ?? settings.freeAgentMode,
  ];
  if (input.deferDispatcherConnection || input.creationRequestId || settings.contextWindow || writePrecondition) {
    args[10] = {
      ...(input.deferDispatcherConnection && { connectToDispatcher: false }),
      ...(input.creationRequestId && { creationRequestId: input.creationRequestId }),
      ...(settings.contextWindow && { contextWindow: settings.contextWindow }),
      ...(writePrecondition && { writePrecondition }),
    };
  }
  return agentConfig.createDurable(...args);
}

/**
 * Apply settings a template or the builder carries, to the agent's own
 * settings, where each is always stored. Unset fields are left alone, and
 * `null` puts one back to its default. The effort goes in the same write as
 * the CLI and model, after them, since a new model clears it.
 */
export async function applyManagedSettings(
  projectPath: string, agentId: string, settings: ManagedTemplateSettings,
  precondition?: import('../settings-store').SettingsCommitPrecondition,
  agentPrecondition?: agentConfig.ManagedSetupCommitPrecondition,
  capGrants?: TemplateGrantCap,
): Promise<void> {
  assertHandoffControlAuthority();
  const human = handoffControlPrecondition();
  if (human) {
    const original = precondition;
    precondition = { prepare: async () => { await original?.prepare(); await human.prepare(); }, check: () => { original?.check(); human.check(); } };
  }
  const updates: Parameters<typeof agentConfig.updateDurableConfig>[2] = {};
  if (settings.orchestrator !== undefined) updates.orchestrator = settings.orchestrator;
  if (settings.model !== undefined) updates.model = settings.model;
  if (settings.effort !== undefined) updates.effort = settings.effort;
  if (settings.contextWindow !== undefined) updates.contextWindow = settings.contextWindow;
  if (settings.sandbox !== undefined) updates.sandbox = settings.sandbox;
  if (settings.approvalPolicy !== undefined) updates.approvalPolicy = settings.approvalPolicy;
  if (settings.access !== undefined) updates.access = settings.access;
  else if (settings.freeAgentMode !== undefined) updates.freeAgentMode = settings.freeAgentMode;
  if (settings.idleSleep !== undefined) updates.idleSleep = settings.idleSleep;
  if (settings.helperTemplateId !== undefined) updates.helperTemplateId = settings.helperTemplateId;
  if (settings.orchestration && Object.keys(settings.orchestration).length > 0) {
    // Policy refusals must leave the model and other native settings untouched.
    const options = {
      ...(agentPrecondition && { agentPrecondition }),
      ...(Object.keys(updates).length > 0 && { settingsUpdates: updates }),
    };
    const result = Object.keys(options).length > 0
      ? await setOrchestrationPolicy(projectPath, agentId, settings.orchestration, options)
      : await setOrchestrationPolicy(projectPath, agentId, settings.orchestration);
    if (!result.ok) throw new ManagedError('invalid', result.message);
  } else if (Object.keys(updates).length > 0) {
    if (agentPrecondition) await agentConfig.updateDurableConfig(projectPath, agentId, updates, undefined, agentPrecondition);
    else await agentConfig.updateDurableConfig(projectPath, agentId, updates);
  }
  // The template's Clubhouse permissions (#2971), under the person's own changes.
  if (settings.grants?.length) {
    if (agentPrecondition) {
      const grantsPrecondition: import('../settings-store').SettingsCommitPrecondition = {
        ...(precondition?.atomicCommitted && { atomicCommitted: precondition.atomicCommitted }),
        prepare: async () => {
          await precondition?.prepare();
          await agentPrecondition.prepare();
          await agentConfig.getDurableConfig(projectPath, agentId);
        },
        check: () => {
          precondition?.check();
          const current = agentConfig.peekCachedDurableConfig(projectPath, agentId);
          if (!current) throw new ManagedError('not_found', 'Template consumer not found');
          agentPrecondition.check(current);
        },
      };
      await applyTemplateGrants(agentId, settings.grants, grantsPrecondition, capGrants);
    } else if (capGrants) await applyTemplateGrants(agentId, settings.grants, precondition, capGrants);
    else if (precondition) await applyTemplateGrants(agentId, settings.grants, precondition);
    else await applyTemplateGrants(agentId, settings.grants);
  }
}

export async function prepareManagedAgentCreation(projectPath: string, input: CreateManagedAgentInput, checkAccess?: NewAgentAccessCheck): Promise<PreparedManagedCreation> {
  const service = managedAgents();
  const base = input.templateId ? await service.setupFromTemplate(input.templateId) : null;
  // The caller's own Access wins over the template's (#2761): a level it names, or a legacy on/off that keeps
  // the template's level (else the Default access) when it is already on that side.
  // An unknown level or a flag that isn't on/off is refused, never read as some level.
  if (input.settings?.access !== undefined && !isAccessLevel(input.settings.access)) throw new ManagedError('invalid', 'access must be plan, ask, auto_edit, auto or full_access.');
  if (input.settings?.freeAgentMode !== undefined && typeof input.settings.freeAgentMode !== 'boolean') throw new ManagedError('invalid', 'freeAgentMode must be true or false.');
  const from = (base?.settings ? withAccess(base.settings, getPermissionMode(projectPath)).access : undefined) ?? getDefaultAccess();
  const own = input.settings ? callerAccess(input.settings, from, getPermissionMode(projectPath)) : {};
  const settings: ManagedTemplateSettings = { ...(base?.settings ?? {}), ...own };
  validateExecutionPolicy(settings);
  if (base?.settings.orchestration || input.settings?.orchestration) {
    settings.orchestration = { ...(base?.settings.orchestration ?? {}), ...(input.settings?.orchestration ?? {}) };
  }
  const setup: Omit<ManagedAgentSetup, 'version'> = input.setup
    ? { ...input.setup, ...(input.templateId && { templateId: input.templateId }) }
    : base?.setup ?? { blocks: [BUILTIN_BLOCK_IDS.identity], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] };
  checkAccess?.(accessWithResolvedExecutionPolicy(newAgentLevel(projectPath, settings.access ?? settings.freeAgentMode), settings), namesAccess(input.settings) ? 'settings' : namesAccess(base?.settings) ? 'template' : 'default');
  settings.orchestrator = await availableOrchestrator(projectPath, settings.orchestrator);
  await validateCreationContext(projectPath, settings);
  // Enforce canonical plugin projection and Antigravity's 24,000-byte UTF-8 budget before creating any durable record or worktree.
  // Use an exact 38-char DURABLE_ID_PATTERN placeholder matching createDurable (`durable_<13-digit-ts>_<16-hex>`) so @@ScratchPath
  // expands to the exact final byte length prior to creation; saveSetup re-checks with the real persisted id and rolls back on overflow.
  const projectId = await service.projectIdForPath?.(projectPath);
  const draft: DurableAgentConfig = {
    id: 'durable_0000000000000_0000000000000000',
    name: input.name,
    color: input.color,
    createdAt: '',
    worktreePath: path.join(projectPath, '.clubhouse', 'agents', input.name),
    branch: `${input.name}/standby`,
    orchestrator: settings.orchestrator,
  };
  if (typeof service.checkSetup === 'function') {
    await service.checkSetup(setup, {
      projectId,
      providerId: settings.orchestrator,
      ...(providerDescriptor(settings.orchestrator)?.hasManagedInstructionsByteBudget && {
        renderInstructions: (raw) => replaceManagedWildcards(raw, buildWildcardContext(draft, projectPath)),
      }),
    });
  }
  return { settings, setup };
}

async function validateCreationContext(projectPath: string, settings: ManagedTemplateSettings): Promise<void> {
  if (settings.contextWindow == null) return;
  if (typeof settings.contextWindow !== 'string' || !settings.contextWindow) throw new ManagedError('invalid', 'Context must be a choice offered by the selected CLI and model. Nothing was created.');
  const checked = await contextWindowCheck(projectPath, settings.orchestrator, settings.model && settings.model !== 'default' ? settings.model : undefined, settings.contextWindow);
  if (checked.state !== 'ok') throw new ManagedError('invalid', `Context choice was not confirmed. ${checked.message} Nothing was created.`);
}

/** Verify persisted desired state; this is not evidence of provider activation or a runtime numeric limit. */
async function confirmCreationContext(projectPath: string, config: DurableAgentConfig, choice: string | null | undefined) {
  if (!choice) return;
  assertHandoffControlAuthority(); await agentConfig.flushAgentConfig(projectPath); assertHandoffControlAuthority();
  const primary = await agentConfig.peekDurableConfigsChecked(projectPath, { strict: true });
  const rows = primary.agents.filter(a => a.id === config.id && a.createdAt === config.createdAt);
  assertHandoffControlAuthority();
  if (!primary.readable || rows.length !== 1 || rows[0].contextWindow !== choice) throw new ManagedError('failed', 'The requested Context choice could not be confirmed in the durable record.');
}

export interface ManagedAgentCommitHooks {
  assertBeforeWrite?: () => void;
  writePrecondition?: agentConfig.AgentConfigWritePrecondition;
  setupPrecondition?: agentConfig.ManagedSetupCommitPrecondition;
  onCommitted?: () => void;
  /** Limits the template's Clubhouse permissions as they are saved. */
  capGrants?: TemplateGrantCap;
}

export async function createManagedAgent(
  projectPath: string,
  input: CreateManagedAgentInput,
  checkAccess?: NewAgentAccessCheck,
  prepared?: PreparedManagedCreation,
  commitHooks?: ManagedAgentCommitHooks,
): Promise<DurableAgentConfig> {
  if (input.managed === false) return createPlainAgent(projectPath, input, checkAccess);
  const service = managedAgents();
  const { settings, setup } = prepared ?? await prepareManagedAgentCreation(projectPath, input, checkAccess);
  if (prepared) await validateCreationContext(projectPath, settings);
  if (prepared) checkAccess?.(accessWithResolvedExecutionPolicy(newAgentLevel(projectPath, settings.access ?? settings.freeAgentMode), settings), 'settings');
  commitHooks?.assertBeforeWrite?.();
  // Managed agents always get their own folder: a worktree in a git project, a plain folder otherwise.
  // Only the setup goes in it, delivered at start: never the project's legacy agent defaults (#3243).
  const config = commitHooks?.writePrecondition
    ? await createAgentRecord(projectPath, input, settings, commitHooks.writePrecondition)
    : await createAgentRecord(projectPath, input, settings);
  commitHooks?.onCommitted?.();
  try {
    await service.saveSetup(projectPath, config.id, setup);
    // What createDurable doesn't take: orchestration, effort, auto-sleep, the helper template and permissions.
    const rest: ManagedTemplateSettings = {
      ...(settings.sandbox && { sandbox: settings.sandbox }),
      ...(settings.approvalPolicy && { approvalPolicy: settings.approvalPolicy }),
      ...(settings.orchestration && Object.keys(settings.orchestration).length > 0 && { orchestration: settings.orchestration }),
      ...(settings.effort && { effort: settings.effort }),
      ...(settings.idleSleep && { idleSleep: settings.idleSleep }),
      ...(settings.helperTemplateId && { helperTemplateId: settings.helperTemplateId }),
      ...(settings.grants?.length && { grants: settings.grants }),
    };
    if (Object.keys(rest).length > 0) await applyManagedSettings(projectPath, config.id, rest,
      input.preserveOnFailure ? agentConfig.durableCreationPrecondition() : undefined, undefined, commitHooks?.capGrants);
    await confirmCreationContext(projectPath, config, settings.contextWindow);
    if (input.preserveOnFailure) await agentConfig.finishImportedCreation(projectPath, config.id);
  } catch (err) {
    // Leave no half-made agent: it has no setup, so remove it with the folder and branch it was just given.
    if (!input.preserveOnFailure) await agentConfig.deleteDurable(projectPath, config.id).catch(() => {});
    else await agentConfig.preserveImportedCreationFailure(projectPath, config.id);
    throw err;
  }
  return (await agentConfig.getDurableConfig(projectPath, config.id)) ?? config;
}

/**
 * A plain agent the same way as a managed one, minus the setup: its own
 * folder, the settings given, and nothing Clubhouse writes into it at start.
 */
async function createPlainAgent(projectPath: string, input: CreateManagedAgentInput, checkAccess?: NewAgentAccessCheck): Promise<DurableAgentConfig> {
  if (input.templateId || input.setup) throw new ManagedError('invalid', 'A plain agent has no template or parts.');
  const settings = input.settings ?? {};
  validateExecutionPolicy(settings);
  if (settings.access !== undefined && !isAccessLevel(settings.access)) throw new ManagedError('invalid', 'access must be plan, ask, auto_edit, auto or full_access.');
  if (settings.freeAgentMode !== undefined && typeof settings.freeAgentMode !== 'boolean') throw new ManagedError('invalid', 'freeAgentMode must be true or false.');
  checkAccess?.(accessWithResolvedExecutionPolicy(newAgentLevel(projectPath, settings.access ?? settings.freeAgentMode), settings), namesAccess(settings) ? 'settings' : 'default');
  const orchestrator = await availableOrchestrator(projectPath, settings.orchestrator);
  await validateCreationContext(projectPath, { ...settings, orchestrator });
  const config = await createAgentRecord(projectPath, input, { ...settings, orchestrator });
  if (hasExecutionPolicy(settings) || (settings.orchestration && Object.keys(settings.orchestration).length > 0)) {
    try {
      await applyManagedSettings(projectPath, config.id, {
        ...(settings.sandbox && { sandbox: settings.sandbox }),
        ...(settings.approvalPolicy && { approvalPolicy: settings.approvalPolicy }),
        ...(settings.orchestration && { orchestration: settings.orchestration }),
      });
    } catch (err) {
      // Leave no half-made agent: its settings didn't apply, so remove it with the folder and branch it was just given.
      await agentConfig.deleteDurable(projectPath, config.id).catch(() => {});
      throw err;
    }
  }
  await confirmCreationContext(projectPath, config, settings.contextWindow);
  return (await agentConfig.getDurableConfig(projectPath, config.id)) ?? config;
}

// ── Switching an existing agent to managed ─────────────────────────────

type PartSource = 'folder' | 'project';

interface ConvertPlan {
  /** What the block holds: the instructions file, or for a Clubhouse Mode agent what Clubhouse Mode would write. Empty when there is none. */
  instructions: string;
  /** The instructions file in the agent's folder as it is now, for the backup. */
  onDisk: string;
  /** Whether the instructions become a block. False when there are none, or the catalog would refuse them. */
  keepInstructions: boolean;
  /** The block the instructions become. */
  blockName: string;
  /** `from` is `project` for a project default Clubhouse Mode would deliver, else the agent's folder. */
  skills: Array<{ folder: string; from: PartSource; content: ManagedSkillContent }>;
  mcps: Array<{ serverKey: string; from: PartSource; content: ManagedMcpContent }>;
  notes: string[];
}

/** Why the catalog refuses a skill or MCP server, in words. */
export function refusal(issues: ValidationIssue[]): string {
  const codes = new Set(issues.map((i) => i.code));
  if (codes.has('secret_value')) return 'it holds a secret value, and Clubhouse stores no secrets';
  if (codes.has('credential_file')) return 'it contains a credentials file (such as .env or a key file), and Clubhouse stores no secrets';
  if (codes.has('launch_settings_in_instruction')) return 'its front matter sets a model or CLI, which belong in the agent\'s settings';
  if (codes.has('missing_skill_entrypoint')) return 'it has no SKILL.md';
  if (codes.has('too_large')) return 'it is too large';
  if (codes.has('reserved_namespace')) return 'its name is reserved for Clubhouse';
  if (codes.has('unsupported_native_field')) return 'it uses settings Clubhouse can\'t keep';
  return 'Clubhouse can\'t read it';
}

/** A skill folder as catalog files: text as UTF-8, anything else base64, scripts marked executable. */
async function readSkillFolder(dir: string): Promise<{ files: ManagedSkillContent['files'] } | { problem: string }> {
  const files: ManagedSkillContent['files'] = [];
  let total = 0;
  const walk = async (rel: string): Promise<string | null> => {
    const entries = await fsp.readdir(path.join(dir, rel), { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) return 'it contains a symbolic link';
      if (entry.isDirectory()) {
        const nested = await walk(relPath);
        if (nested) return nested;
        continue;
      }
      if (!entry.isFile()) continue;
      const full = path.join(dir, relPath);
      const buf = await fsp.readFile(full);
      total += buf.length;
      if (files.length >= MAX_SKILL_FILES || total > MAX_SKILL_BUNDLE_BYTES) return 'it is too large';
      const text = !buf.subarray(0, 8000).includes(0) && Buffer.from(buf.toString('utf8'), 'utf8').equals(buf);
      const executable = process.platform !== 'win32' && ((await fsp.stat(full)).mode & 0o111) !== 0;
      files.push({
        path: relPath,
        content: text ? buf.toString('utf8') : buf.toString('base64'),
        ...(!text && { encoding: 'base64' as const }),
        ...(executable && { executable: true }),
      });
    }
    return null;
  };
  try {
    const problem = await walk('');
    return problem ? { problem } : { files };
  } catch {
    // telemetry-exempt: the folder becomes a note in the preview.
    return { problem: 'Clubhouse can\'t read it' };
  }
}

/**
 * What Keep makes of the agent's current files: its instructions file as a
 * block, each skill folder in its worktree and each MCP server in its MCP
 * file as custom parts for this agent only. Reads only; writes nothing.
 */
async function readInstructionsOf(provider: OrchestratorProvider, worktreePath: string): Promise<string> {
  try {
    return await provider.readInstructions(worktreePath);
  } catch {
    // telemetry-exempt: no instructions file yet
    return '';
  }
}

/** Whether the agent used Clubhouse Mode, which wrote its files at each wake until it was retired (#2901). */
function usesClubhouseMode(projectPath: string, agent: DurableAgentConfig): boolean {
  return !agent.managed && !agent.clubhouseModeOverride && legacyClubhouseModeEnabled(projectPath);
}

/** The wildcards a managed start fills in; any other `@@` token stays as written (#2901, #2902). */
const FILLED_WILDCARDS = new Set<string>(MANAGED_WILDCARDS);

/** `@@` tokens in a block that a managed start leaves as they are, such as @@Persona, @@Mission, @@If and @@BuildCommand. */
export function leftoverWildcards(text: string): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(/@@([A-Za-z]+)/g)) if (!FILLED_WILDCARDS.has(m[1])) found.add(`@@${m[1]}`);
  return [...found];
}

/**
 * The instructions the block keeps. For a Clubhouse Mode agent, what Clubhouse
 * Mode would write at its next wake, wildcards and @@If resolved, so one that
 * never woke doesn't bring over the raw project template. Else the file.
 */
async function instructionsToKeep(projectPath: string, agent: DurableAgentConfig, onDisk: string): Promise<string> {
  if (!usesClubhouseMode(projectPath, agent)) return onDisk;
  try {
    return (await materializedInstructions(projectPath, agent)) ?? onDisk;
  } catch (err) {
    // telemetry-exempt: falls back to the file in its folder, and the preview lists any wildcards left in it.
    appLog('core:managed', 'warn', 'Could not resolve the Clubhouse Mode instructions for the switch to managed', { meta: { agentId: agent.id, error: err instanceof Error ? err.message : String(err) } });
    return onDisk;
  }
}

async function planConvert(projectPath: string, agent: DurableAgentConfig, worktreePath: string, provider: OrchestratorProvider): Promise<ConvertPlan> {
  const conv = provider.conventions;
  const notes: string[] = [];
  const onDisk = await readInstructionsOf(provider, worktreePath);
  const instructions = await instructionsToKeep(projectPath, agent, onDisk);
  // Antigravity (#3793): MCP servers stay merged in `.agents/mcp_config.json`, while managed AGENTS.md is owned outright by Clubhouse (#5893).
  const antigravity = providerDescriptor(provider.id)?.managedMcpMergeModel === 'shared_user_file';
  // The same checks createPart runs, so the preview and Keep agree.
  let keepInstructions = !!instructions.trim();
  if (keepInstructions) {
    const checked = validatePayload('block', { content: instructions });
    if (checked.ok === false) {
      keepInstructions = false;
      notes.push(`${conv.legacyInstructionsFile || 'The instructions file'} isn't brought over as a block because ${refusal(checked.issues)}. Clubhouse keeps a copy in its app data.`);
    }
  }
  const leftover = keepInstructions ? leftoverWildcards(instructions) : [];
  if (leftover.length > 0) {
    notes.push(`Its instructions still have ${joinAnd(leftover)}, which a managed agent doesn't fill in. Edit the block after the switch.`);
  }

  // What Clubhouse Mode would deliver at the next wake, merged with the folder's own; the folder's copy wins.
  const fromMode = await defaultsToKeep(projectPath, agent);

  const skills: ConvertPlan['skills'] = [];
  const addSkill = async (folder: string, files: ManagedSkillContent['files'], from: PartSource) => {
    const checked = validatePayload('skill', { skillName: folder, files });
    if (checked.ok === false) { notes.push(`The ${folder} skill isn't brought over because ${refusal(checked.issues)}.`); return; }
    skills.push({ folder, from, content: { kind: 'skill', skillName: checked.payload.skillName, files: checked.payload.files.map((f) => ({ ...f })) } });
  };
  // The skills folder, then any the CLI used before (Codex's .codex/skills); the current one wins a clash.
  const found = new Map<string, string>();
  for (const root of [skillsFolderOf(conv), ...(conv.previousSkillsRoots ?? [])]) {
    const skillsRoot = path.join(worktreePath, root);
    try {
      for (const e of await fsp.readdir(skillsRoot, { withFileTypes: true })) {
        if (e.isDirectory() && !e.name.startsWith('.') && !found.has(e.name)) found.set(e.name, path.join(skillsRoot, e.name));
      }
    } catch { /* telemetry-exempt: no skills folder there, so no skills to bring over from it */ }
  }
  const folders = [...found.keys()].sort((a, b) => a.localeCompare(b));
  const inFolder = new Map<string, ManagedSkillContent['files'] | null>();
  for (const folder of folders) {
    const read = await readSkillFolder(found.get(folder)!);
    inFolder.set(folder, 'problem' in read ? null : read.files);
    if ('problem' in read) { notes.push(`The ${folder} skill isn't brought over because ${read.problem}.`); continue; }
    await addSkill(folder, read.files, 'folder');
  }
  for (const source of fromMode?.skills ?? []) {
    if (source.name.startsWith('.')) continue;
    const read = await readSkillFolder(source.path);
    // As Clubhouse Mode copies them: wildcards resolved in text files.
    const files = 'problem' in read ? null : read.files.map((f) => (f.encoding ? f : { ...f, content: fromMode!.resolveText(f.content) }));
    if (inFolder.has(source.name)) {
      const own = inFolder.get(source.name);
      if (!own || !files || !sameSkillFiles(own, files)) notes.push(`The ${source.name} skill in its folder is kept over the project's default of the same name.`);
      continue;
    }
    if (!files) { notes.push(`The ${source.name} skill isn't brought over because ${(read as { problem: string }).problem}.`); continue; }
    await addSkill(source.name, files, 'project');
  }

  const mcps: ConvertPlan['mcps'] = [];
  const addMcp = (serverKey: string, rawDef: unknown, from: PartSource) => {
    // Managed MCP parts keep env names only (D46): literal values are dropped here, and said so.
    const { def, dropped } = envAsNames(rawDef);
    if (dropped.length > 0) notes.push(`${serverKey}: values for ${dropped.join(', ')} aren't kept. Set them in your environment.`);
    const adopted = adoptNativeMcpServer(serverKey, def);
    if (adopted.ok === false) { notes.push(`The ${serverKey} MCP server isn't brought over because ${refusal(adopted.issues)}.`); return; }
    const p = adopted.payload;
    mcps.push({
      serverKey,
      from,
      content: {
        kind: 'mcp',
        serverKey: p.serverKey,
        transport: p.transport,
        ...(p.command !== undefined && { command: p.command }),
        ...(p.args && { args: [...p.args] }),
        ...(p.url !== undefined && { url: p.url }),
        ...(p.envVars && { envVars: [...p.envVars] }),
      },
    });
  };
  let raw: string | null = null;
  try {
    raw = conv.settingsFormat === 'toml' ? null : await readLocalMcpJson(worktreePath, conv);
    if (conv.settingsFormat === 'toml') notes.push(`MCP servers in ${conv.mcpConfigFile} aren't brought over because Clubhouse can't read that format yet.`);
  } catch {
    // telemetry-exempt: the file becomes a note in the preview.
    notes.push(`MCP servers in ${conv.mcpConfigFile} aren't brought over because Clubhouse can't read the file.`);
  }
  let ownServers: Record<string, unknown> = {};
  if (raw !== null) {
    const parsed = mcpServersIn(raw);
    if (parsed === 'invalid') notes.push(`MCP servers in ${conv.mcpConfigFile} aren't brought over because the file isn't valid JSON.`);
    else if (parsed === 'no_list') notes.push(`MCP servers in ${conv.mcpConfigFile} aren't brought over because the file has no mcpServers list.`);
    else ownServers = parsed;
  }
  // Antigravity: servers in its MCP file stay there, as the person's; delivery merges the managed ones beside them.
  const ownToBring = antigravity ? [] : Object.entries(ownServers);
  if (antigravity && Object.keys(ownServers).some((k) => k !== 'clubhouse')) {
    notes.push(`MCP servers in ${conv.mcpConfigFile} stay in that file, which Antigravity keeps reading. They aren't copied into the setup.`);
  }
  for (const [serverKey, rawDef] of ownToBring) {
    // Clubhouse's own bridge is the built-in Clubhouse part, added in convertToManaged.
    if (serverKey === 'clubhouse') continue;
    addMcp(serverKey, rawDef, 'folder');
  }
  if (fromMode?.mcpJson) {
    const parsed = mcpServersIn(fromMode.mcpJson);
    if (parsed === 'invalid') notes.push('The project\'s default MCP servers aren\'t brought over because they aren\'t valid JSON.');
    else if (parsed === 'no_list') notes.push('The project\'s default MCP servers aren\'t brought over because they have no mcpServers list.');
    else {
      for (const [serverKey, rawDef] of Object.entries(parsed)) {
        if (serverKey === 'clubhouse') continue;
        if (Object.prototype.hasOwnProperty.call(ownServers, serverKey)) {
          if (canonicalJson(ownServers[serverKey]) !== canonicalJson(rawDef)) notes.push(`The ${serverKey} MCP server in its ${conv.mcpConfigFile} is kept over the project's default of the same name.`);
          continue;
        }
        addMcp(serverKey, rawDef, 'project');
      }
    }
  }
  if (!antigravity && await hasMcpFileToKeep(worktreePath, conv)) {
    notes.push(`Its ${conv.mcpConfigFile} is copied to ${mcpBackupPath(conv)} in its folder before Clubhouse writes its own. The copy stays out of commits.`);
  }
  return { instructions, onDisk, keepInstructions, blockName: `${agent.name} notes`, skills, mcps, notes };
}

/**
 * The skills and MCP servers Clubhouse Mode would deliver at the next wake, for
 * a Clubhouse Mode agent only. Null for any other agent, or when they can't be
 * resolved (the switch then keeps only what is in its folder).
 */
async function defaultsToKeep(projectPath: string, agent: DurableAgentConfig): Promise<MaterializedDefaults | null> {
  if (!usesClubhouseMode(projectPath, agent)) return null;
  try {
    return await materializedDefaults(projectPath, agent);
  } catch (err) {
    // telemetry-exempt: the switch keeps what is in its folder.
    appLog('core:managed', 'warn', 'Could not resolve the Clubhouse Mode skills and MCP servers for the switch to managed', { meta: { agentId: agent.id, error: err instanceof Error ? err.message : String(err) } });
    return null;
  }
}

/** The mcpServers map in an MCP JSON file, or why there is none. */
function mcpServersIn(raw: string): Record<string, unknown> | 'invalid' | 'no_list' {
  let parsed: { mcpServers?: unknown };
  try {
    parsed = JSON.parse(raw) as { mcpServers?: unknown };
  } catch {
    // telemetry-exempt: becomes a note in the preview.
    return 'invalid';
  }
  if (parsed && typeof parsed.mcpServers === 'object' && parsed.mcpServers && !Array.isArray(parsed.mcpServers)) return parsed.mcpServers as Record<string, unknown>;
  return 'no_list';
}

/** Whether two skill folders hold the same files with the same content. The executable bit is left out: Clubhouse Mode's copy doesn't keep it. */
function sameSkillFiles(a: ManagedSkillContent['files'], b: ManagedSkillContent['files']): boolean {
  const key = (files: ManagedSkillContent['files']) => canonicalJson([...files].map((f) => [f.path, f.encoding ?? 'utf8', f.content]).sort());
  return key(a) === key(b);
}

/** JSON with object keys sorted, to compare two values. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) => (v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([x], [y]) => x.localeCompare(y)))
    : v));
}

function joinAnd(items: string[]): string {
  return items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/**
 * A native MCP server definition with its env as names only: every env entry
 * becomes an env_vars name, and the names whose values were literal (not a
 * `${NAME}` reference to themselves) are returned so the preview can say so.
 */
export function envAsNames(raw: unknown): { def: unknown; dropped: string[] } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { def: raw, dropped: [] };
  const def = raw as Record<string, unknown>;
  const env = def.env;
  if (!env || typeof env !== 'object' || Array.isArray(env)) return { def: raw, dropped: [] };
  const names = Object.keys(env);
  if (names.length === 0) return { def: raw, dropped: [] };
  const dropped = names.filter((name) => (env as Record<string, unknown>)[name] !== `\${${name}}`);
  const existing = Array.isArray(def.env_vars) ? def.env_vars.filter((x): x is string => typeof x === 'string') : [];
  const { env: _values, ...rest } = def;
  return { def: { ...rest, env_vars: [...new Set([...existing, ...names])] }, dropped };
}

async function agentForConvert(projectPath: string, agentId: string): Promise<DurableAgentConfig & { worktreePath: string }> {
  const agent = await agentConfig.getDurableConfig(projectPath, agentId);
  if (!agent) throw new ManagedError('not_found');
  if (!agent.worktreePath) throw new ManagedError('invalid', 'This agent works in the project folder. Managed agents need their own folder.');
  return agent as DurableAgentConfig & { worktreePath: string };
}

/** What Keep would make of the agent's files, by name, and what it can't bring over. Writes nothing. */
export async function previewConvert(projectPath: string, agentId: string): Promise<ManagedConvertPreview> {
  const agent = await agentForConvert(projectPath, agentId);
  if (agent.managed) throw new ManagedError('invalid', 'This agent is already Clubhouse managed.');
  const provider = await resolveOrchestrator(projectPath, agent.orchestrator);
  const plan = await planConvert(projectPath, agent, agent.worktreePath, provider);
  return {
    compatibility: compatibilityReceipt({}),
    blocks: plan.keepInstructions ? [plan.blockName] : [],
    skills: plan.skills.map((s) => s.folder),
    mcps: plan.mcps.map((m) => m.serverKey),
    notes: plan.notes,
  };
}

/** A part named after this agent, with a number added when the name is taken. */
async function createAgentPart(name: string, description: string, content: ManagedPartContent): Promise<string> {
  const service = managedAgents();
  for (let n = 1; n < 100; n++) {
    try {
      return (await service.createPart({ name: n === 1 ? name : `${name} ${n}`, description, content })).id;
    } catch (err) {
      if (err instanceof ManagedError && err.code === 'name_taken') continue;
      throw err;
    }
  }
  return (await service.createPart({ name: `${name} ${Date.now().toString(36)}`, description, content })).id;
}

/**
 * Switch an existing agent to managed (#2893). Keep turns its current
 * instructions file into a block, and its skill folders and MCP servers into
 * custom parts, all for this agent only. For a Clubhouse Mode agent the block
 * is what Clubhouse Mode would write, and the project's default skills and MCP
 * servers it would deliver are added, the folder's own copy winning on a name
 * clash. What can't be brought over is listed
 * by previewConvert first. Nothing on disk is deleted: the next start
 * overwrites the instructions file it manages, and skill folders it replaces
 * are moved to app data (D15).
 *
 * The persona layer is retired, so what an agent's persona gave its
 * orchestration policy becomes its own first (#2901), and stays even when the
 * switch fails. The setup is checked before any part is made, and a switch
 * that fails after that removes the parts it made.
 */
export async function convertToManaged(
  projectPath: string,
  agentId: string,
  options: { keep: boolean; templateId?: string },
  commitHooks?: ManagedAgentCommitHooks,
): Promise<ManagedAgentSetup> {
  const service = managedAgents();
  const agent = await agentForConvert(projectPath, agentId);
  if (agent.managed) {
    // A switch that was saved and then cut short left its in-progress record: those parts are its setup now.
    await clearPendingSwitch(agent.id).catch(() => { /* telemetry-exempt: nothing to clear */ });
    return agent.managed;
  }
  if (!options.keep && !options.templateId) throw new ManagedError('invalid', 'Choose a template, or keep what the agent has now.');
  const provider = await resolveOrchestrator(projectPath, agent.orchestrator);
  const projectId = await service.projectIdForPath?.(projectPath);
  if (!options.keep && options.templateId) {
    const { setup, settings } = await service.setupFromTemplate(options.templateId);
    if (typeof service.checkSetup === 'function') {
      await service.checkSetup(setup, {
        projectId,
        providerId: provider.id,
        ...(providerDescriptor(provider.id)?.hasManagedInstructionsByteBudget && {
          renderInstructions: (raw) => replaceManagedWildcards(raw, buildWildcardContext(agent, projectPath)),
        }),
      });
    }
    return switchWith(projectPath, agent, provider, await readInstructionsOf(provider, agent.worktreePath), async () => {
      await stillUnmanaged(projectPath, agentId);
      return commitHooks?.setupPrecondition
        ? service.saveSetup(projectPath, agentId, setup, { precondition: commitHooks.setupPrecondition })
        : service.saveSetup(projectPath, agentId, setup);
    }, {
      after: () => {
        const applied = settingsForConvert(provider.id, settings, agent.model);
        if (settings.effort && applied.effort === undefined) {
          appLog('core:managed', 'info', 'Switch to managed: the template\'s effort was left out, since the agent runs another model', { meta: { agentId, templateId: options.templateId } });
        }
        return applyManagedSettings(projectPath, agentId, applied);
      },
      ...(commitHooks && { commitHooks }),
    });
  }
  const plan = await planConvert(projectPath, agent, agent.worktreePath, provider);
  if (providerDescriptor(provider.id)?.hasManagedInstructionsByteBudget && plan.keepInstructions) {
    const rendered = replaceManagedWildcards(plan.instructions, buildWildcardContext(agent, projectPath));
    const budget = evaluateAntigravityInstructionsBudget(rendered);
    if (!budget.fits) {
      throw new ManagedError('invalid', antigravityInstructionsTooLargeMessage(budget.bytes, 'save'));
    }
  }
  // The Clubhouse part is in every managed setup: the Clubhouse MCP always runs.
  const bridge = [CLUBHOUSE_MCP_PART_ID];
  // Before any part is made, so a setup that can't be saved leaves nothing behind.
  if (typeof service.checkSetup === 'function') {
    await service.checkSetup({ blocks: [], skills: [], mcps: bridge }, { skillFolders: plan.skills.map((s) => s.content.skillName) });
  }
  return switchWith(projectPath, agent, provider, plan.onDisk, async (make) => {
    const blocks: string[] = [];
    if (plan.keepInstructions) {
      blocks.push(await make(plan.blockName, `What ${agent.name} had before it was managed.`, { kind: 'block', content: plan.instructions }));
    }
    const skills: string[] = [];
    for (const skill of plan.skills) {
      skills.push(await make(`${skill.folder}, ${agent.name}`, skill.from === 'project'
        ? `The ${skill.folder} skill Clubhouse Mode gave ${agent.name} from the project's defaults before it was managed.`
        : `The ${skill.folder} skill ${agent.name} had before it was managed.`, skill.content));
    }
    const mcps: string[] = [...bridge];
    for (const mcp of plan.mcps) {
      mcps.push(await make(`${mcp.serverKey}, ${agent.name}`, mcp.from === 'project'
        ? `The ${mcp.serverKey} MCP server Clubhouse Mode gave ${agent.name} from the project's defaults before it was managed.`
        : `The ${mcp.serverKey} MCP server ${agent.name} had before it was managed.`, mcp.content));
    }
    await stillUnmanaged(projectPath, agentId);
    return commitHooks?.setupPrecondition
      ? service.saveSetup(projectPath, agentId, { blocks, skills, mcps }, { precondition: commitHooks.setupPrecondition })
      : service.saveSetup(projectPath, agentId, { blocks, skills, mcps });
  }, commitHooks ? { commitHooks } : {});
}

/** Right before the save: another switch of this agent may have finished meanwhile. Its parts stay, these go. */
async function stillUnmanaged(projectPath: string, agentId: string): Promise<void> {
  if ((await agentConfig.getDurableConfig(projectPath, agentId))?.managed) {
    throw new ManagedError('invalid', 'This agent is already Clubhouse managed.');
  }
}

type MakePart = (name: string, description: string, content: ManagedPartContent) => Promise<string>;

/**
 * A switch cut short (the app quit or crashed) left parts it made: remove
 * them before this switch makes its own, so the library has no duplicates.
 * A part in use by an agent or a template is left alone, as is everything
 * from a switch that was saved (the agent went managed after it started).
 */
async function removeLeftoverParts(agent: DurableAgentConfig): Promise<void> {
  const pending = await readPendingSwitch(agent.id);
  if (!pending) return;
  const saved = !!agent.switchedToManagedAt && !!pending.startedAt && agent.switchedToManagedAt >= pending.startedAt;
  const left: string[] = [];
  if (!saved) {
    const service = managedAgents();
    for (const id of pending.parts) {
      try {
        const part = await service.getPart(id);
        if (part.usedBy.length > 0 || part.templates.length > 0) continue;
        await service.deletePart({ id, expectedRevision: part.revision, mode: 'remove' });
      } catch (err) {
        if (err instanceof ManagedError && err.code === 'not_found') continue;
        left.push(id);
        // telemetry-exempt: logged; the next switch tries again.
        appLog('core:managed', 'warn', 'Could not remove a part an interrupted switch to managed made', { meta: { agentId: agent.id, partId: id, error: err instanceof Error ? err.message : String(err) } });
      }
    }
  }
  if (left.length > 0) await writePendingSwitch(agent.id, { ...pending, parts: left });
  else await clearPendingSwitch(agent.id);
}

/**
 * The switch itself: back up its files, keep the persona's orchestration
 * defaults on the agent, then make its parts and save the setup (`build`).
 * The parts are listed in a pending file in its before-managed folder as they
 * are made, so a switch cut short can be cleaned up by the next one. On a
 * failure before the setup is saved, the parts it made and its backup are
 * removed. The orchestration fields it kept stay, so the policy resolves as
 * the persona layer did.
 */
async function switchWith(
  projectPath: string,
  agent: DurableAgentConfig & { worktreePath: string },
  provider: OrchestratorProvider,
  onDisk: string,
  build: (make: MakePart) => Promise<ManagedAgentSetup>,
  opts: { after?: () => Promise<void>; commitHooks?: ManagedAgentCommitHooks } = {},
): Promise<ManagedAgentSetup> {
  const { after, commitHooks } = opts;
  commitHooks?.assertBeforeWrite?.();
  await removeLeftoverParts(agent);
  const made: string[] = [];
  const pending: PendingSwitch = { startedAt: new Date().toISOString(), parts: made };
  let backup: string | null = null;
  let saved: ManagedAgentSetup;
  try {
    commitHooks?.assertBeforeWrite?.();
    await writePendingSwitch(agent.id, pending);
    backup = await backupInstructions(agent.id, provider.conventions.legacyInstructionsFile, onDisk);
    await keepMcpFile(projectPath, agent.worktreePath, provider);
    await carryPersonaOrchestration(projectPath, agent.id);
    saved = await build(async (name, description, content) => {
      const id = await createAgentPart(name, description, content);
      made.push(id);
      await writePendingSwitch(agent.id, pending);
      return id;
    });
  } catch (err) {
    await undoSwitch(agent, made, backup);
    throw err;
  }
  commitHooks?.onCommitted?.();
  await clearPendingSwitch(agent.id).catch((err) => {
    // telemetry-exempt: the switch stands; the next switch of this agent sees it was saved and keeps the parts.
    appLog('core:managed', 'warn', 'Could not clear the switch-in-progress record', { meta: { agentId: agent.id, error: err instanceof Error ? err.message : String(err) } });
  });
  await markAwaitingFirstStart(agent.id, backup).catch((err) => {
    // telemetry-exempt: the switch stands; the first start just doesn't check the file again.
    appLog('core:managed', 'warn', 'Could not mark the agent for a last instructions check at its first managed start', { meta: { agentId: agent.id, error: err instanceof Error ? err.message : String(err) } });
  });
  if (after) await after();
  return saved;
}

async function undoSwitch(agent: DurableAgentConfig, made: string[], backup: string | null): Promise<void> {
  const service = managedAgents();
  const left: string[] = [];
  for (const id of made) {
    try {
      const part = await service.getPart(id);
      await service.deletePart({ id, expectedRevision: part.revision, mode: 'remove' });
    } catch (err) {
      left.push(id);
      // telemetry-exempt: logged; the part stays in the library, unused, and the next switch tries again.
      appLog('core:managed', 'warn', 'Could not remove a part a failed switch to managed made', { meta: { agentId: agent.id, partId: id, error: err instanceof Error ? err.message : String(err) } });
    }
  }
  await clearAwaitingFirstStart(agent.id).catch(() => { /* telemetry-exempt: nothing was marked */ });
  // Nothing changed, so the file it copied is still in its folder: a failed switch leaves no backup behind.
  await discardBackup(agent.id, backup).catch(() => { /* telemetry-exempt: the copy stays, harmless */ });
  const settle = left.length > 0
    ? writePendingSwitch(agent.id, { startedAt: '', parts: left })
    : clearPendingSwitch(agent.id);
  await settle.catch(() => { /* telemetry-exempt: the next switch finds the parts unused, or the file again */ });
}

/**
 * A template's settings for an agent switching to managed. The agent keeps
 * its CLI, so it keeps its conversation (D51): the template's CLI isn't
 * applied, and neither is its model when the template is for another CLI.
 * An effort is for one model (D81): it applies only when the agent will run
 * the template's model, because the template sets it or the agent already
 * has it (no model on either side is the CLI's default). `agentModel` is the
 * agent's own model before the switch.
 */
export function settingsForConvert(currentCli: string, settings: ManagedTemplateSettings, agentModel?: string): ManagedTemplateSettings {
  const { orchestrator, model, effort, contextWindow, ...rest } = settings;
  const sameCli = !orchestrator || orchestrator === currentCli;
  const modelApplied = model !== undefined && sameCli;
  const norm = (m: string | undefined) => (m && m !== 'default' ? m : 'default');
  const runsTemplateModel = sameCli && norm(modelApplied ? model : agentModel) === norm(model);
  return { ...rest, ...(modelApplied && { model }), ...(effort !== undefined && runsTemplateModel && { effort }), ...(contextWindow !== undefined && runsTemplateModel && { contextWindow }) };
}

/** Copy the agent's MCP file aside in its folder before the first managed start overwrites it (D54). */
async function keepMcpFile(projectPath: string, worktree: string, provider: OrchestratorProvider): Promise<void> {
  const kept = await backupMcpFile(worktree, provider.conventions);
  if (!kept) return;
  try {
    const gitExclude = await import('../git-exclude-manager');
    // In the agent's CLI's managed block, which every start rewrites with it (D76).
    await gitExclude.addExclusions(projectPath, `clubhouse-managed-${provider.id}`, [`/${MCP_BACKUP_DIR}/`]);
  } catch (err) {
    // telemetry-exempt: not a git project, or the exclude file is read-only; the copy is kept either way.
    appLog('core:managed', 'warn', 'Could not add the kept MCP file to git excludes', { meta: { error: err instanceof Error ? err.message : String(err) } });
  }
}
