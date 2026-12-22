/**
 * Scoped settings reads (#2653): the list_settings and read_settings MCP tools
 * sit on this, and it knows nothing about MCP. See docs/settings-read-mcp.md.
 *
 * An allowlist: only the fields named in the catalog below ever come out, each
 * read by name, never by spreading a config. A setting nobody lists doesn't
 * appear. Effective values come from the resolvers the app itself uses.
 *
 * Who can read what:
 * - An agent, helpers included: itself, its own project and `app.defaults`,
 *   which feed its own effective values. Anything else gets one fixed refusal
 *   before any lookup, so it says nothing about what exists.
 * - The running Dispatcher: every agent, every project, all app settings.
 *
 * Reads change nothing: no writes, no gate changes, no wake, no broadcast. So
 * this uses peekDurableConfigs and peekProjects rather than the loading reads,
 * resolveOrchestrationPolicies rather than getOrchestrationPolicy (which can
 * close the tool gate), and never asks a CLI for its models or availability.
 */

import { isSettingsReadV1, type SettingsReadSemantics } from '../../shared/settings-read-contract';
import { isSettingsDiscoveryV1, type SettingsDiscoveryV1, type SettingsList } from '../../shared/settings-discovery';
import { fiveLevelOf } from '../../shared/orchestration-policy';
import { isDisposedAgent, isEffortValue } from '../../shared/agent-helpers';
import { resolveLaunchPlan } from '../../shared/agent-launch-plan';
import { hasAsciiControl } from '../../shared/ascii-control';
import { contextRequestState } from '../../shared/chat/context-request';
import { isChatDetailsEvidence, type ChatDetailsEvidence } from '../../shared/chat/details-evidence';
import { COPILOT_SDK_FLAG } from '../../shared/chat';
import { DISPATCHER_PROJECT_ID } from '../../shared/dispatcher-types';
import { CHAT_IDLE_SETTINGS } from '../../shared/settings-definitions';
import type { DurableAgentConfig, Project, ProjectAgentDefaults } from '../../shared/types';
import * as agentConfig from './agent-config';
import { agentRegistry, DEFAULT_ORCHESTRATOR, readProjectOrchestrator } from './agent-registry';
import { readDefaultMcps, readProjectAgentDefaults, readProjectSourceControlForSettings, type ProjectSourceControlRead, readProjectMcpIdsForSettings, readAgentMcpIdsForSettings, type McpIdsSettingsRead } from './agent-settings-service';
import { getAvailableOrchestrators } from './agent-system';
import * as annexSettings from './annex-settings';
import { annexNetworkProfile } from './annex-network-profile';
import { AppearanceError, findOwnProject, findProject } from './appearance-service';
import { readAppIdleSettings, readAgentIdleSettings, type IdleSettingsRead, chatIdleSettings } from './chat-idle-settings';
import * as chatRuntimeSettings from './chat-runtime-settings';
import { getDispatcherChatPath, getDispatcherPath } from './dispatcher/dispatcher-paths';
import { getDispatcherState, isDispatcherAgentId, isDispatcherChatAgentId, isDispatcherIdentityAgentId } from './dispatcher/dispatcher-service';
import * as dispatcherSettings from './dispatcher/dispatcher-settings';
import * as freeAgentSettings from './free-agent-settings';
import * as experimentalSettings from './experimental-settings';
import { appLog } from './log-service';
import { peekStoredSettings } from './settings-store';
import type { DisplayReceipt } from './display-settings';
import { buildAgentSettings } from './mobile-agents';
import * as orchestrationSettings from './orchestration-settings';
import * as orchestratorSettings from './orchestrator-settings';
import * as projectStore from './project-store';
import { getAgentRuntime } from './agent-runtime';
import { captureDisplayProvider } from './display-provider';
import { captureReadOnlyConfigTargetWitness } from './read-only-config-target';

/** `uncertain`: the app's settings file couldn't be read, so nothing proves whether the value is saved. */
export type SettingSource = 'agent' | 'project' | 'app' | 'default' | 'uncertain';

export interface SettingValue {
  /** What is saved at this level; null when nothing is. Only with `detail`. */
  stored: unknown;
  /** What applies: what an awake agent runs with, or what the next start uses. */
  effective: unknown;
  /** The level that decided `effective`. */
  source: SettingSource;
  /** Present and false when the setting has no effect on this target. */
  applies?: false;
  /** Why `effective` is off whatever is saved here: the saved value comes back when this clears. */
  reason?: SettingOffReason;
}

export type SettingOffReason = 'dispatcher_off' | 'classic_layout' | 'experimental_off' | 'switch_off';

/** Who is asking. The tools say; this enforces. */
export type SettingsActor =
  | { scope: 'own'; agentId: string; projectPath: string }
  | { scope: 'all'; agentId: string };

export type SettingsReadErrorCode = 'out_of_scope' | 'not_found' | 'invalid';

/** A refused read. The message says why, for the caller to show as is. */
export class SettingsReadError extends Error {
  constructor(readonly code: SettingsReadErrorCode, message: string) {
    super(message);
    this.name = 'SettingsReadError';
  }
}

export const MAX_SELECT = 40;
export const MAX_AGENT_IDS = 100;
export const DEFAULT_PAGE = 10;
export const MAX_PAGE = 25;
/** The most JSON one page of targets may hold, however many targets and keys were asked for. */
export const MAX_PAGE_CHARS = 8000;

const OWN_AGENT_ONLY = 'You can read only your own settings.';
const OWN_PROJECT_ONLY = 'You can read only your own project.';

// ── What the app's settings files hold ───────────────────────────────────

const APP_FILES = {
  chatIdle: CHAT_IDLE_SETTINGS.filename,
  chatRuntime: 'chat-runtime-settings.json',
  freeAgent: 'free-agent-settings.json',
  orchestration: 'orchestration-settings.json',
  orchestrator: 'orchestrator-settings.json',
  experimental: 'experimental-settings.json',
  dispatcher: 'dispatcher-settings.json',
  annex: 'annex-settings.json',
} as const;

type AppFiles = Record<keyof typeof APP_FILES, Awaited<ReturnType<typeof peekStoredSettings>>>;

async function peekAppFiles(): Promise<AppFiles> {
  const names = Object.keys(APP_FILES) as Array<keyof typeof APP_FILES>;
  const contents = await Promise.all(names.map((name) => peekStoredSettings(APP_FILES[name])));
  return Object.fromEntries(names.map((name, i) => [name, contents[i]])) as AppFiles;
}

/**
 * Whether a key is in the file, not what its value looks like: the stores merge
 * their defaults in and save whole, so a value that equals the default may be
 * saved, and one that differs may be a save still queued. `keys` are the current
 * name and any older one the store still migrates.
 */
function savedLevel(file: AppFiles[keyof AppFiles], ...keys: string[]): { stored: unknown; source: SettingSource } {
  if (file === 'unreadable') return { stored: null, source: 'uncertain' };
  if (file === 'missing') return { stored: null, source: 'default' };
  const key = keys.find((k) => k in file);
  return key ? { stored: file[key], source: 'app' } : { stored: null, source: 'default' };
}

// ── The catalog ──────────────────────────────────────────────────────────
//
// Retired settings aren't listed (#3958): persona, mission, Clubhouse Mode,
// profiles, the MCP switches, the legacy ACP driver and free_agent_mode, which
// access replaced. Asking for one is an unknown key, like any other name.

interface AppContext {
  files: AppFiles;
  idleRead?: IdleSettingsRead;
  mcpRead?: McpIdsSettingsRead;
}

interface AgentContext extends AppContext {
  path: string;
  config: DurableAgentConfig;
  view: Awaited<ReturnType<typeof buildAgentSettings>>;
  defaults: ProjectAgentDefaults;
  defaultMcps: string[];
  projectOrchestrator: string | undefined;
  cliChoices?: CliChoiceReads;
}

type CliChoiceRead = { value: SettingValue; semantics: SettingsReadSemantics };
type CliChoiceReads = { context_window: CliChoiceRead; effort: CliChoiceRead };

/** Selected saved choices plus already recorded session facts. Never a catalog query or resolver. */
function readCliChoiceSettings(project: Located['project'], config: DurableAgentConfig): CliChoiceReads {
  const unknown = (): CliChoiceRead => ({ value: { stored: null, effective: null, source: 'uncertain' }, semantics: { kind: 'uncertain', provider_facts: 'not-reported' } });
  try {
    const target = { project: { name: '', ...project }, agent: config };
    const witness = captureReadOnlyConfigTargetWitness(target), provider = captureDisplayProvider(target);
    const registration = agentRegistry.get(config.id), runtime = getAgentRuntime(config.id);
    const registered = registration && JSON.stringify([registration.projectPath, registration.orchestrator, registration.runtime]);
    const session = runtime?.getSessionId?.(), run = runtime?.getDisplayRunId?.(), native = runtime?.getNativeSessionId?.() ?? null;
    const wasRunning = runtime?.isRunning() ?? false;
    let evidence: ChatDetailsEvidence | undefined;
    let state: 'not-running' | 'unavailable' | 'uncertain' = wasRunning || registration ? 'unavailable' : 'not-running';
    if (runtime?.kind === 'chat' && wasRunning) {
      try {
        const read = runtime.getDetailsEvidence?.();
        if (isChatDetailsEvidence(read) && read.agentId === config.id && read.sessionId === session && read.runId === run && read.nativeSessionId === native
          && registration?.projectPath === project.path && read.providerId === registration.orchestrator && registration.runtime === 'chat') evidence = read;
        else if (read) state = 'uncertain';
      } catch { /* telemetry-exempt: missing display evidence is unavailable, never a provider query. */ }
    }
    const current = agentRegistry.get(config.id);
    if (!witness.current() || !provider.receipt.current() || current !== registration
      || registered !== (current && JSON.stringify([current.projectPath, current.orchestrator, current.runtime]))
      || runtime?.kind === 'chat' && (getAgentRuntime(config.id) !== runtime || runtime.getSessionId?.() !== session
        || runtime.getDisplayRunId?.() !== run || (runtime.getNativeSessionId?.() ?? null) !== native || runtime.isRunning() !== wasRunning)) return { context_window: unknown(), effort: unknown() };
    const projectValue = (raw: unknown, valid: boolean, running: Record<string, unknown>, reported: boolean): CliChoiceRead => {
      const present = raw !== undefined && raw !== null;
      if (present && !valid) return { value: { stored: null, effective: null, source: 'agent' }, semantics: { kind: 'unavailable', provider_facts: 'not-reported' } };
      return { value: { stored: present ? raw : null, source: present ? 'agent' : 'default', effective: {
        next_start: { value: present ? raw : null, state: present ? 'configured-choice' : 'provider-default-unresolved' }, running,
      } }, semantics: { kind: 'configured-choice', provider_facts: reported ? 'reported' : 'not-reported' } };
    };
    const request = evidence?.values.contextRequest;
    const tokens = evidence?.values.contextLimits?.effectiveTokens ?? evidence?.values.context?.size ?? null;
    const contextReported = tokens !== null;
    const contextRunning: Record<string, unknown> = request || contextReported ? { state: contextReported ? 'provider-reported' : 'recorded-request', provider: evidence!.providerId,
      requested: request ? { value: request.tier, operation: request.operation } : null, reported_tokens: tokens,
      // No passive tier mapping is available. Numeric size alone never proves activation.
      activation: provider.selection.state === 'ok' && provider.selection.value === evidence!.providerId
        ? contextRequestState(typeof config.contextWindow === 'string' ? config.contextWindow : null, config.model ?? null,
          evidence!.values.model ?? null, request ?? null, null, tokens) : 'not confirmed',
    } : { state, requested: null, reported_tokens: null, activation: 'not confirmed' };
    const effort = evidence?.values.effort;
    const effortReported = !!effort && (effort.value === null || isEffortValue(effort.value));
    return {
      context_window: projectValue(config.contextWindow, typeof config.contextWindow === 'string' && config.contextWindow.length > 0
        && config.contextWindow.length <= 512 && !hasAsciiControl(config.contextWindow), contextRunning, contextReported),
      // Offered effort levels remain list_models.models[].efforts; this read never refreshes or resolves that catalog.
      effort: projectValue(config.effort, isEffortValue(config.effort), effortReported
        ? { state: 'provider-reported', provider: evidence!.providerId, value: effort!.value, is_default: effort!.isDefault }
        : { state }, effortReported),
    };
  } catch { return { context_window: unknown(), effort: unknown() }; /* telemetry-exempt: changed/unreadable selected metadata is explicitly uncertain. */ }
}

interface ProjectContext extends AppContext {
  sourceControlRead?: ProjectSourceControlRead;
  project: Project;
  defaults: ProjectAgentDefaults;
  defaultMcps: string[];
  projectOrchestrator: string | undefined;
}

/** A field's read returns undefined where it doesn't apply to this target. */
type Field<C> = readonly [name: string, read: (ctx: C) => SettingValue | undefined];

interface Section<C> {
  name: string;
  /** Only the Dispatcher may read it. */
  dispatcherOnly?: boolean;
  fields: ReadonlyArray<Field<C>>;
}

/** A value only this level holds: unset falls to the default. */
function held(value: unknown, source: SettingSource): SettingValue {
  const present = value !== undefined && value !== null && value !== '';
  return { stored: present ? value : null, effective: present ? value : null, source: present ? source : 'default' };
}

/** An app-level value: what is saved, if anything, and what the app's own getter says applies. */
function appValue(file: AppFiles[keyof AppFiles], key: string | string[], effective: unknown): SettingValue {
  return { ...savedLevel(file, ...[key].flat()), effective };
}

/** Agent over project. `effective` is the resolver's answer. */
function agentOverProject(own: unknown, project: unknown, effective: unknown): SettingValue {
  const hasOwn = own !== undefined && own !== null;
  const hasProject = project !== undefined && project !== null;
  return { stored: hasOwn ? own : null, effective: effective ?? null, source: hasOwn ? 'agent' : hasProject ? 'project' : 'default' };
}

function permissionModeLevel(path: string, { files }: AppContext): SettingSource {
  return freeAgentSettings.getSettings().projectOverrides?.[path] ? 'project' : savedLevel(files.freeAgent, 'defaultMode').source;
}

/**
 * The Dispatcher's switch: what its saved values make of it.
 * `source` is the level that decided, so a value derived off names what to change.
 */
function dispatcherValue({ files }: AppContext): SettingValue {
  const { enabled, reason } = dispatcherSettings.dispatcherEnablement();
  const saved = savedLevel(files.dispatcher, 'enabled');
  const off = reason ? { reason } : {};
  if (reason === 'experimental_off') return { stored: saved.stored, effective: enabled, source: savedLevel(files.experimental, dispatcherSettings.DISPATCHER_FLAG).source, ...off };
  return { ...saved, effective: enabled, ...off };
}

function runtimeSource(ctx: AgentContext): SettingSource {
  if (!chatRuntimeSettings.isChatEnabled()) return savedLevel(ctx.files.experimental, chatRuntimeSettings.CHAT_EXPERIMENTAL_FLAG).source;
  if (ctx.config.runtimeMode) return 'agent';
  const providers = ctx.files.chatRuntime;
  if (providers === 'unreadable') return 'uncertain';
  const saved = providers === 'missing' ? undefined : providers[ctx.view.settings.orchestrator.resolved] as { mode?: unknown } | undefined;
  return saved?.mode ? 'app' : 'default';
}

const orchestrationField = (key: keyof NonNullable<AgentContext['view']['orchestration']>['sources'], name: string): Field<AgentContext> => [
  name,
  (ctx) => {
    const { config, view } = ctx;
    if (!view.orchestration) return undefined;
    const stored = config.orchestration?.[key] ?? null;
    return { stored, effective: view.orchestration[key], source: view.orchestration.sources[key] };
  },
];

/** Connect to Dispatcher: the agent's own switch, then whether there is a Dispatcher to connect to. */
const connectToDispatcherField = (): Field<AgentContext> => {
  const [name, read] = orchestrationField('connectToDispatcher', 'connect_to_dispatcher');
  return [name, (ctx) => {
    const value = read(ctx);
    if (!value || !value.effective) return value;
    if (dispatcherSettings.dispatcherEnablement().enabled) return value;
    return { stored: value.stored, effective: false, source: savedLevel(ctx.files.dispatcher, 'enabled').source, reason: 'dispatcher_off' };
  }];
};

const AGENT_SECTIONS: ReadonlyArray<Section<AgentContext>> = [
  {
    name: 'agent.identity',
    fields: [
      ['name', ({ config }) => held(config.name, 'agent')],
      ['color', ({ config }) => held(config.color, 'agent')],
      ['emoji', ({ config }) => held(config.emoji, 'agent')],
      ['has_image', ({ config }) => ({ stored: !!config.icon, effective: !!config.icon, source: config.icon ? 'agent' : 'default' })],
    ],
  },
  {
    name: 'agent.cli',
    fields: [
      ['provider', ({ config, view, projectOrchestrator }) => agentOverProject(config.orchestrator || undefined, projectOrchestrator, view.settings.orchestrator.resolved)],
      ['model', ({ config, view }) => ({
        stored: config.model ?? null,
        effective: view.settings.model.value,
        source: config.model && config.model !== 'default' ? 'agent' : 'default',
      })],
      ['runtime', (ctx) => ({ stored: ctx.config.runtimeMode ?? null, effective: ctx.view.settings.runtime.resolved, source: runtimeSource(ctx) })],
      ['context_window', (ctx) => ctx.cliChoices!.context_window.value],
      ['effort', (ctx) => ctx.cliChoices!.effort.value],
    ],
  },
  {
    name: 'agent.access',
    fields: [
      // Access (#2761): the saved level and the recorded running level.
      // This does not attest provider enforcement (#3885).
      ['access', ({ config, path }) => {
        const running = agentRegistry.get(config.id)?.launchAccess;
        return {
          stored: config.access ?? null,
          effective: running ? fiveLevelOf(running) : freeAgentSettings.agentAccess(config, path),
          source: config.access === undefined && config.freeAgentMode === undefined ? 'default' : 'agent',
        };
      }],
      ['permission_mode', (ctx) => {
        const saved = freeAgentSettings.getPermissionMode(ctx.path);
        return {
          stored: null,
          effective: agentRegistry.get(ctx.config.id)?.launchAccess?.permissionMode ?? saved,
          source: permissionModeLevel(ctx.path, ctx),
        };
      }],
    ],
  },
  {
    name: 'agent.mcp',
    fields: [
      ['mcp_ids', ({ config, defaultMcps }) => agentOverProject(config.mcpIds, defaultMcps.length > 0 ? defaultMcps : undefined, config.mcpIds || defaultMcps)],
    ],
  },
  {
    name: 'agent.idle',
    fields: [
      ['idle_sleep', ({ config, view, files }) => ({
        stored: config.idleSleep ?? null,
        effective: view.settings.idleSleep.minutes,
        source: view.settings.idleSleep.source === 'agent' ? 'agent' : savedLevel(files.chatIdle, 'idleTimeoutMinutes').source,
        ...(!view.settings.idleSleep.applies && { applies: false as const }),
      })],
    ],
  },
  {
    name: 'agent.orchestration',
    fields: [
      orchestrationField('orchestrate', 'orchestrate'),
      // What its helpers get, not this agent's own access (that is agent.access.access).
      orchestrationField('access', 'helper_access'),
      orchestrationField('control', 'helper_approvals'),
      orchestrationField('maxHelpers', 'max_helpers'),
      orchestrationField('crossProjectHelpers', 'cross_project_helpers'),
      connectToDispatcherField(),
      // Whether Auto works for this agent, app and project included. `stored` is its own switch.
      ['auto_helpers', (ctx) => {
        const { config, view } = ctx;
        if (!view.orchestration) return undefined;
        const stored = config.orchestration?.autoHelpers ?? null;
        return { stored, effective: view.orchestration.autoHelpersEffective, source: view.orchestration.sources.autoHelpers };
      }],
    ],
  },
];

const PROJECT_SECTIONS: ReadonlyArray<Section<ProjectContext>> = [
  {
    name: 'project.identity',
    fields: [
      ['name', ({ project }) => held(project.name, 'project')],
      ['display_name', ({ project }) => held(project.displayName, 'project')],
      ['color', ({ project }) => held(project.color, 'project')],
      ['emoji', ({ project }) => held(project.emoji, 'project')],
      ['has_image', ({ project }) => ({ stored: !!project.icon, effective: !!project.icon, source: project.icon ? 'project' : 'default' })],
    ],
  },
  {
    name: 'project.defaults',
    fields: [
      ['provider', ({ projectOrchestrator }) => ({
        stored: projectOrchestrator ?? null,
        effective: projectOrchestrator ?? DEFAULT_ORCHESTRATOR,
        source: projectOrchestrator ? 'project' : 'default',
      })],
      ['source_control_provider', ({ defaults }) => held(defaults.sourceControlProvider, 'project')],
      ['default_mcps', ({ defaultMcps }) => ({ stored: defaultMcps, effective: defaultMcps, source: defaultMcps.length > 0 ? 'project' : 'default' })],
    ],
  },
  {
    name: 'project.modes',
    fields: [
      ['permission_mode', (ctx) => ({
        stored: freeAgentSettings.getSettings().projectOverrides?.[ctx.project.path] ?? null,
        effective: freeAgentSettings.getPermissionMode(ctx.project.path),
        source: permissionModeLevel(ctx.project.path, ctx),
      })],
    ],
  },
];

const chatFlag = chatRuntimeSettings.CHAT_EXPERIMENTAL_FLAG;

const APP_SECTIONS: ReadonlyArray<Section<AppContext>> = [
  {
    name: 'app.defaults',
    fields: [
      ['idle_timeout_minutes', ({ files }) => appValue(files.chatIdle, 'idleTimeoutMinutes', chatIdleSettings.getSettings().idleTimeoutMinutes)],
      ['chat_enabled', ({ files }) => appValue(files.experimental, chatFlag, chatRuntimeSettings.isChatEnabled())],
      ['provider_runtime', ({ files }) => {
        const saved = chatRuntimeSettings.getSettings();
        const chatEnabled = chatRuntimeSettings.isChatEnabled();
        const stored: Record<string, string> = {};
        const effective: Record<string, string> = {};
        for (const { id } of getAvailableOrchestrators()) {
          const mode = saved[id]?.mode;
          if (mode) stored[id] = mode;
          // The launch plan's Chat / CLI preference for an agent with no override (#5462).
          // Only the preference is read, so the legacy mode, which decides access, is inert.
          effective[id] = resolveLaunchPlan(null, {
            request: { kind: 'durable', orchestrator: id }, chatEnabled, providerRuntime: saved, legacyPermissionMode: 'auto',
          }).runtime.mode;
        }
        if (files.chatRuntime === 'unreadable') return { stored: null, effective, source: 'uncertain' };
        return { stored, effective, source: Object.keys(stored).length > 0 ? 'app' : 'default' };
      }],
      ['permission_mode', ({ files }) => appValue(files.freeAgent, 'defaultMode', freeAgentSettings.getSettings().defaultMode)],
      ['default_access', ({ files }) => appValue(files.freeAgent, 'defaultAccess', freeAgentSettings.getDefaultAccess())],
      ['global_helper_cap', ({ files }) => {
        const effective = orchestrationSettings.getGlobalHelperCap();
        const value = appValue(files.orchestration, 'globalHelperCap', effective);
        // The store drops an invalid saved cap for the default.
        return value.source === 'app' && value.stored !== effective ? { ...value, source: 'default' } : value;
      }],
      ['enabled_providers', ({ files }) => appValue(files.orchestrator, 'enabled', orchestratorSettings.getSettings().enabled ?? [DEFAULT_ORCHESTRATOR])],
    ],
  },
  {
    name: 'app.system',
    dispatcherOnly: true,
    fields: [
      ['dispatcher_enabled', dispatcherValue],
      ['experimental_chat', ({ files }) => appValue(files.experimental, chatFlag, chatRuntimeSettings.isChatEnabled())],
      // Deprecated raw flag: retained for clients, but no longer a driver selector.
      ['experimental_copilot_sdk', ({ files }) => appValue(files.experimental, COPILOT_SDK_FLAG, false)],
      ['annex_server_enabled', ({ files }) => appValue(files.annex, ['enableServer', 'enabled'], annexSettings.getSettings().enableServer)],
      ['annex_client_enabled', ({ files }) => appValue(files.annex, ['enableClient', 'enabled'], annexSettings.getSettings().enableClient)],
      ['annex_network_enabled', ({ files }) => appValue(files.annex, 'networkEnabled', annexSettings.networkEnabled())],
      ['annex_loopback_only', ({ files }) => appValue(files.annex, 'loopbackOnly', !!annexSettings.getSettings().loopbackOnly)],
      ['annex_discovery_enabled', ({ files }) => {
        const loopback = appValue(files.annex, 'loopbackOnly', !!annexSettings.getSettings().loopbackOnly);
        const enabled = !!appValue(files.annex, ['enableServer', 'enabled'], annexSettings.getSettings().enableServer).effective
          || !!appValue(files.annex, ['enableClient', 'enabled'], annexSettings.getSettings().enableClient).effective;
        return { ...loopback, stored: null, effective: enabled && annexNetworkProfile(process.env, loopback.effective === true).advertise };
      }],
    ],
  },
];

/**
 * Older key names (#2775), each to the key that replaced it. They still read,
 * under the name asked for and with the same value, so a reader's key doesn't
 * vanish, but list_settings and a whole-section select show only the new names.
 * The saved files keep their own field names: this is the read boundary only.
 */
export const KEY_ALIASES: Readonly<Record<string, string>> = {
  'agent.cli.orchestrator': 'agent.cli.provider',
  'agent.orchestration.access': 'agent.orchestration.helper_access',
  'agent.orchestration.control': 'agent.orchestration.helper_approvals',
  'project.defaults.orchestrator': 'project.defaults.provider',
  'app.defaults.enabled_orchestrators': 'app.defaults.enabled_providers',
};

/** Each new key to its older name. */
const ALIAS_OF: ReadonlyMap<string, string> = new Map(Object.entries(KEY_ALIASES).map(([old, key]) => [key, old]));

function visible<C>(sections: ReadonlyArray<Section<C>>, actor: SettingsActor): ReadonlyArray<Section<C>> {
  return sections.filter((s) => !s.dispatcherOnly || actor.scope === 'all');
}

/**
 * Discovery: the sections and keys this actor can read now, and nothing else.
 * An agent with no saved config has no agent.* to read; one outside a
 * registered project has no project.*.
 */
export async function listSettings(actor: SettingsActor, schemaVersion?: number): Promise<SettingsList | SettingsDiscoveryV1> {
  if (schemaVersion !== undefined && schemaVersion !== 1) throw new SettingsReadError('invalid', 'Unsupported Settings discovery schema_version. Supported: 1.');
  const describe = <C>(sections: ReadonlyArray<Section<C>>) =>
    visible(sections, actor).map((s) => ({ section: s.name, keys: s.fields.map(([name]) => `${s.name}.${name}`) }));
  let hasAgent = true;
  let hasProject = true;
  if (actor.scope === 'own') {
    hasAgent = (await agentConfig.peekDurableConfigs(actor.projectPath)).some((a) => a.id === actor.agentId && !isDisposedAgent(a));
    hasProject = !!await findOwnProject(await projectStore.peekProjects(), actor.projectPath);
  }
  const result: SettingsList = {
    sections: [...(hasAgent ? describe(AGENT_SECTIONS) : []), ...(hasProject ? describe(PROJECT_SECTIONS) : []), ...describe(APP_SECTIONS)],
  };
  if (schemaVersion === undefined) return result;
  const keys = new Set(result.sections.flatMap(section => section.keys));
  const discovery: SettingsDiscoveryV1 = {
    schema_version: 1,
    coverage: 'generic-read-catalog',
    ...result,
    aliases: Object.fromEntries(Object.entries(KEY_ALIASES).filter(([, canonical]) => keys.has(canonical))),
    operations: {
      read: { tool: 'read_settings', select: 'listed-sections-or-keys' },
      preview: 'not-provided-by-generic-settings',
      write: 'not-provided-by-generic-settings',
      specialized: 'not-classified',
    },
  };
  if (!isSettingsDiscoveryV1(discovery)) throw new SettingsReadError('invalid', 'Settings discovery exceeds its version-1 contract.');
  return discovery;
}

/**
 * `select` narrowed to one target's fields, as full keys. An entry names a
 * section, a key or an older name for one, which reads under that older name.
 */
function pick<C>(sections: ReadonlyArray<Section<C>>, select: ReadonlySet<string>, used: Set<string>): Array<{ key: string; read: Field<C>[1] }> {
  const picked: Array<{ key: string; read: Field<C>[1] }> = [];
  for (const section of sections) {
    const whole = select.has(section.name);
    if (whole) used.add(section.name);
    for (const [name, read] of section.fields) {
      const key = `${section.name}.${name}`;
      if (select.has(key)) used.add(key);
      if (whole || select.has(key)) picked.push({ key, read });
      const old = ALIAS_OF.get(key);
      if (old && select.has(old)) {
        used.add(old);
        picked.push({ key: old, read });
      }
    }
  }
  return picked;
}

/** A value as it goes out: compact unless the caller asked for detail. */
function shown({ stored, ...compact }: SettingValue, detail: boolean | undefined) {
  return detail ? { stored, ...compact } : compact;
}

function readFields<C>(fields: Array<{ key: string; read: Field<C>[1] }>, ctx: C, detail: boolean | undefined, schemaVersion?: number, semanticsFor?: (key: string, value: SettingValue) => SettingsReadSemantics) {
  const settings: Record<string, ReturnType<typeof shown> & { semantics?: SettingsReadSemantics }> = {};
  const notApplicable: string[] = [];
  const capReceipts: DisplayReceipt[] = [];
  const chatReceipts: DisplayReceipt[] = [];
  for (const { key, read } of fields) {
    const idle = schemaVersion === 1 ? (ctx as AppContext).idleRead : undefined;
    const isIdle = key === 'app.defaults.idle_timeout_minutes' || key === 'agent.idle.idle_sleep';
    const projectSc = schemaVersion === 1 && key === 'project.defaults.source_control_provider' ? (ctx as ProjectContext).sourceControlRead : undefined;
    const mcp = schemaVersion === 1 && (key === 'project.defaults.default_mcps' || key === 'agent.mcp.mcp_ids') ? (ctx as AppContext).mcpRead : undefined;
    const cap = schemaVersion === 1 && key === 'app.defaults.global_helper_cap' ? orchestrationSettings.readGlobalHelperCapForSettings({ receipts: capReceipts }) : undefined;
    const chat = schemaVersion === 1 && (key === 'app.defaults.chat_enabled' || key === 'app.system.experimental_chat') ? experimentalSettings.readChatFlagForSettings({ receipts: chatReceipts }) : undefined;
    const selected = idle && isIdle ? idle : projectSc ?? mcp ?? cap ?? chat;
    const projected: SettingValue | undefined = idle && isIdle ? {
      stored: idle.stored, effective: idle.effective, source: idle.source,
      ...(key === 'agent.idle.idle_sleep' && !(ctx as unknown as AgentContext).view.settings.idleSleep.applies ? { applies: false as const } : {}),
    } : selected ? { stored: selected.stored, effective: selected.effective, source: selected.source } : undefined;
    const value = projected ?? read(ctx);
    if (value) settings[key] = { ...shown(value, detail), ...(schemaVersion === 1 && { semantics: value.applies === false
      ? { kind: 'inapplicable', provider_facts: 'not-reported' } as const
      : value.source === 'uncertain' ? { kind: 'uncertain', provider_facts: 'not-reported' } as const
        : selected ? { kind: selected.state === 'ok' ? 'configured-choice' : selected.state, provider_facts: 'not-reported' } as const
        : semanticsFor?.(key, value) ?? { kind: 'unclassified', provider_facts: 'not-reported' } as const }) };
    else notApplicable.push(key);
  }
  if (capReceipts.some(receipt => !receipt.current())) {
    const key = 'app.defaults.global_helper_cap';
    if (settings[key]) settings[key] = { ...settings[key], ...(detail && { stored: null }), effective: null, source: 'uncertain', semantics: { kind: 'uncertain', provider_facts: 'not-reported' } };
  }
  if (chatReceipts.some(receipt => !receipt.current())) {
    for (const key of ['app.defaults.chat_enabled', 'app.system.experimental_chat']) {
      if (settings[key]) settings[key] = { ...settings[key], ...(detail && { stored: null }), effective: null, source: 'uncertain', semantics: { kind: 'uncertain', provider_facts: 'not-reported' } };
    }
  }
  return { settings, ...(notApplicable.length > 0 && { not_applicable: notApplicable }) };
}

/** One target too big for a page on its own: as many of its settings as fit, naming the rest. */
function truncateRow(row: Record<string, unknown>, cap = MAX_PAGE_CHARS): Record<string, unknown> {
  const settings = { ...row.settings as Record<string, unknown> };
  const omitted: string[] = [];
  const size = () => JSON.stringify({ ...row, settings, truncated: true, omitted }).length;
  const keys = Object.keys(settings);
  while (keys.length > 0 && size() > cap) {
    const key = keys.pop()!;
    delete settings[key];
    omitted.unshift(key);
  }
  return { ...row, settings, truncated: true, omitted };
}

// ── Reading ──────────────────────────────────────────────────────────────

export interface ReadSettingsRequest {
  /** Opt-in read provenance contract; ordinary reads retain their existing JSON. */
  schemaVersion?: number;
  select: string[];
  agentIds?: string[];
  project?: string;
  allAgents?: boolean;
  allProjects?: boolean;
  limit?: number;
  cursor?: string;
  /** Add stored values, and each agent's name and project. */
  detail?: boolean;
}

interface Located { project: { id: string; path: string; name?: string; orchestrator?: string }; config: DurableAgentConfig }

async function readAgentTarget({ project, config }: Located, fields: ReturnType<typeof pick<AgentContext>>, files: AppFiles, detail: boolean | undefined, schemaVersion?: number) {
  const choiceKey = (key: string) => key === 'agent.cli.context_window' ? 'context_window' : key === 'agent.cli.effort' ? 'effort' : undefined;
  if (fields.every(field => choiceKey(field.key))) {
    const cliChoices = readCliChoiceSettings(project, config);
    return { target: 'agent' as const, id: config.id, ...(detail && { name: config.name, project_id: project.id }),
      ...readFields(fields, { files, cliChoices } as AgentContext, detail, schemaVersion, key => cliChoices[choiceKey(key)!].semantics) };
  }
  if (schemaVersion === 1 && fields.every(field => field.key === 'agent.mcp.mcp_ids')) {
    const mcpRead = readAgentMcpIdsForSettings(config.mcpIds, await readProjectMcpIdsForSettings(project.path));
    return { target: 'agent' as const, id: config.id, ...(detail && { name: config.name, project_id: project.id }),
      ...readFields(fields, { files, mcpRead } as AgentContext, detail, schemaVersion) };
  }
  const appIdle = schemaVersion === 1 ? readAppIdleSettings() : undefined;
  let idleRead = appIdle ? readAgentIdleSettings(config.idleSleep, appIdle) : undefined;
  const dispatcher = isDispatcherIdentityAgentId(config.id);
  const registration = schemaVersion === 1 ? agentRegistry.get(config.id) : undefined;
  const recordedRuntime = registration?.runtime;
  const [view, defaults, defaultMcps, projectOrchestrator] = await Promise.all([
    buildAgentSettings(project, config, agentRegistry.get(config.id) ? 'running' : undefined, { dispatcher, passiveContext: true, ...(appIdle && { passiveIdle: { minutes: appIdle.effective } }) }),
    readProjectAgentDefaults(project.path),
    schemaVersion === 1 ? Promise.resolve([]) : readDefaultMcps(project.path),
    readProjectOrchestrator(project.path),
  ]);
  if (idleRead && JSON.stringify(idleRead) !== JSON.stringify(readAgentIdleSettings(config.idleSleep, readAppIdleSettings()))) {
    idleRead = { stored: null, effective: null, source: 'uncertain', state: 'uncertain' };
  }
  const mcpRead = schemaVersion === 1 && fields.some(field => field.key === 'agent.mcp.mcp_ids') ? readAgentMcpIdsForSettings(config.mcpIds, await readProjectMcpIdsForSettings(project.path)) : undefined;
  const cliChoices = fields.some(field => choiceKey(field.key)) ? readCliChoiceSettings(project, config) : undefined;
  const semanticsFor = (requestedKey: string, value: SettingValue): SettingsReadSemantics => {
    const key = KEY_ALIASES[requestedKey] ?? requestedKey;
    const provider_facts = 'not-reported' as const;
    const choice = choiceKey(key);
    if (choice && cliChoices) return cliChoices[choice].semantics;
    if (key === 'agent.cli.provider' || key === 'agent.cli.model') return {
      kind: 'configured-choice', provider_facts,
      ...(key === 'agent.cli.model' && value.effective === 'default' && { resolution: 'provider-default-unresolved' as const }),
    };
    if (key === 'agent.cli.runtime') {
      // Registration is a local record, not evidence that a provider is running.
      // Capture before the setup awaits and refuse a stronger label if it changes.
      if (agentRegistry.get(config.id) !== registration || registration?.runtime !== recordedRuntime) return { kind: 'uncertain', provider_facts };
      if (!registration) return { kind: 'next-start-resolution', provider_facts };
      const expected = recordedRuntime === 'chat' ? 'chat' : recordedRuntime === 'pty' ? 'terminal' : undefined;
      return { kind: expected === undefined ? 'unavailable' : expected === value.effective ? 'recorded-registration' : 'uncertain', provider_facts };
    }
    return { kind: 'unclassified', provider_facts };
  };
  return {
    target: 'agent' as const, id: config.id,
    ...(detail && { name: config.name, project_id: project.id }),
    ...readFields(fields, { files, idleRead, mcpRead, cliChoices, path: project.path, config, view, defaults, defaultMcps, projectOrchestrator }, detail, schemaVersion, semanticsFor),
  };
}

async function readProjectTarget(project: Project, fields: ReturnType<typeof pick<ProjectContext>>, files: AppFiles, detail: boolean | undefined, schemaVersion?: number) {
  // The selected-field path must not call permissive readers that recover from
  // backups or consume an unbounded project file merely to report this choice.
  if (schemaVersion === 1 && fields.every(field => ['project.defaults.source_control_provider', 'project.defaults.default_mcps'].includes(field.key))) {
    const sourceControlRead = fields.some(field => field.key === 'project.defaults.source_control_provider') ? await readProjectSourceControlForSettings(project.path) : undefined;
    const mcpRead = fields.some(field => field.key === 'project.defaults.default_mcps') ? await readProjectMcpIdsForSettings(project.path) : undefined;
    return { target: 'project' as const, id: project.id, ...readFields(fields, { files, project, defaults: {}, defaultMcps: [], projectOrchestrator: undefined, sourceControlRead, mcpRead } as ProjectContext, detail, schemaVersion) };
  }
  const [defaults, defaultMcps, projectOrchestrator] = await Promise.all([
    readProjectAgentDefaults(project.path),
    schemaVersion === 1 ? Promise.resolve([]) : readDefaultMcps(project.path),
    readProjectOrchestrator(project.path),
  ]);
  const sourceControlRead = schemaVersion === 1 && fields.some(field => field.key === 'project.defaults.source_control_provider') ? await readProjectSourceControlForSettings(project.path) : undefined;
  const mcpRead = schemaVersion === 1 && fields.some(field => field.key === 'project.defaults.default_mcps') ? await readProjectMcpIdsForSettings(project.path) : undefined;
  return { target: 'project' as const, id: project.id, ...readFields(fields, { files, project, defaults, defaultMcps, projectOrchestrator, sourceControlRead, mcpRead }, detail, schemaVersion) };
}

/** Whether `ref` names this project, by id, name or path. Never looks at any other project. */
async function namesProject(project: Project, ref: string): Promise<boolean> {
  return ref === project.id || ref === (project.displayName || project.name) || agentConfig.isSameProject(project.path, ref);
}

/** Find an agent for the Dispatcher: its own folder, or where it runs, or the registered projects in turn. */
async function locateAgent(id: string, projects: Project[], only: Project | undefined): Promise<Located | null> {
  if (!only && isDispatcherChatAgentId(id)) {
    // The Dispatcher's chat (#3036), in its own folder.
    const path = getDispatcherChatPath();
    const config = (await agentConfig.peekDurableConfigs(path)).find((a) => a.id === id);
    return config ? { project: { id: DISPATCHER_PROJECT_ID, path }, config } : null;
  }
  if (!only && isDispatcherAgentId(id)) {
    const path = getDispatcherPath();
    const config = (await agentConfig.peekDurableConfigs(path)).find((a) => a.id === id) ?? getDispatcherState().config;
    return config ? { project: { id: DISPATCHER_PROJECT_ID, path }, config } : null;
  }
  const runningIn = agentRegistry.get(id)?.projectPath;
  const ordered = only ? [only] : [...projects].sort((a, b) => Number(b.path === runningIn) - Number(a.path === runningIn));
  for (const project of ordered) {
    const config = (await agentConfig.peekDurableConfigs(project.path)).find((a) => a.id === id);
    if (config && !isDisposedAgent(config)) return { project, config };
  }
  return null;
}

function pageOf(limit: number | undefined, cursor: string | undefined): { offset: number; size: number } {
  const size = limit ?? DEFAULT_PAGE;
  if (!Number.isInteger(size) || size < 1 || size > MAX_PAGE) throw new SettingsReadError('invalid', `limit must be a whole number from 1 to ${MAX_PAGE}.`);
  const offset = cursor === undefined ? 0 : Number(cursor);
  if (!Number.isInteger(offset) || offset < 0) throw new SettingsReadError('invalid', 'That cursor isn\'t one read_settings returned.');
  return { offset, size };
}

/** One page of targets, each with the selected settings. Throws SettingsReadError for a refused read. */
export async function readSettings(actor: SettingsActor, request: ReadSettingsRequest) {
  const { select, agentIds, project: projectRef, allAgents, allProjects, detail } = request;
  // The scope comes first, so a refusal doesn't depend on what else was asked or what exists.
  if (actor.scope === 'own') {
    if (allAgents || agentIds?.some((id) => id !== actor.agentId)) throw new SettingsReadError('out_of_scope', OWN_AGENT_ONLY);
    if (allProjects) throw new SettingsReadError('out_of_scope', OWN_PROJECT_ONLY);
  }

  if (request.schemaVersion !== undefined && request.schemaVersion !== 1) throw new SettingsReadError('invalid', 'Unsupported Settings read schema_version. Supported: 1.');
  if (select.length === 0 || select.length > MAX_SELECT) throw new SettingsReadError('invalid', `select takes 1 to ${MAX_SELECT} sections or keys. list_settings shows them.`);
  if (agentIds && agentIds.length > MAX_AGENT_IDS) throw new SettingsReadError('invalid', `agent_ids takes at most ${MAX_AGENT_IDS} ids.`);
  const { offset, size } = pageOf(request.limit, request.cursor);

  const wanted = new Set(select);
  const used = new Set<string>();
  const agentFields = pick(visible(AGENT_SECTIONS, actor), wanted, used);
  const projectFields = pick(visible(PROJECT_SECTIONS, actor), wanted, used);
  const appFields = pick(visible(APP_SECTIONS, actor), wanted, used);
  // Dispatcher-only keys read as unknown to everyone else, so the two refusals are the same.
  const unknown = select.filter((entry) => !used.has(entry));
  if (unknown.length > 0) throw new SettingsReadError('invalid', `Unknown setting: ${unknown.join(', ')}. list_settings shows what you can read.`);
  if ((agentIds || allAgents) && agentFields.length === 0) throw new SettingsReadError('invalid', 'agent_ids and all_agents need an agent.* entry in select.');
  if (allProjects && projectFields.length === 0) throw new SettingsReadError('invalid', 'all_projects needs a project.* entry in select.');
  if (allAgents && !projectRef) throw new SettingsReadError('invalid', 'all_agents needs a project.');

  const [projects, files] = await Promise.all([projectStore.peekProjects(), peekAppFiles()]);
  const needsProject = projectRef !== undefined || (projectFields.length > 0 && !allProjects);

  let named: Project | undefined;
  if (actor.scope === 'own') {
    if (needsProject) {
      const own = await findOwnProject(projects, actor.projectPath);
      if (projectRef !== undefined && !(own && await namesProject(own, projectRef))) throw new SettingsReadError('out_of_scope', OWN_PROJECT_ONLY);
      if (!own) throw new SettingsReadError('not_found', 'You aren\'t in a registered project.');
      named = own;
    }
  } else if (projectRef !== undefined) {
    named = await findProject(projects, projectRef).catch((err: unknown) => {
      if (err instanceof AppearanceError) throw new SettingsReadError(err.code === 'ambiguous_project' ? 'invalid' : 'not_found', err.message);
      throw err;
    });
  } else if (needsProject) {
    throw new SettingsReadError('invalid', 'Say which project, or set all_projects.');
  }

  // Every target as a promise-free thunk, so only the page asked for is read.
  const targets: Array<() => Promise<unknown>> = [];
  if (appFields.length > 0) targets.push(async () => ({ target: 'app', ...readFields(appFields, { files, ...(request.schemaVersion === 1 && { idleRead: readAppIdleSettings() }) }, detail, request.schemaVersion) }));
  if (projectFields.length > 0) {
    for (const project of allProjects ? projects : [named!]) targets.push(() => readProjectTarget(project, projectFields, files, detail, request.schemaVersion));
  }
  if (agentFields.length > 0) {
    if (actor.scope === 'own') {
      const config = (await agentConfig.peekDurableConfigs(actor.projectPath)).find((a) => a.id === actor.agentId);
      if (!config || isDisposedAgent(config)) throw new SettingsReadError('not_found', 'Only durable agents have saved settings.');
      const project = (await findOwnProject(projects, actor.projectPath)) ?? { id: '', path: actor.projectPath };
      targets.push(() => readAgentTarget({ project, config }, agentFields, files, detail, request.schemaVersion));
    } else if (allAgents) {
      for (const config of await agentConfig.peekDurableConfigs(named!.path)) {
        if (!isDisposedAgent(config)) targets.push(() => readAgentTarget({ project: named!, config }, agentFields, files, detail, request.schemaVersion));
      }
    } else {
      for (const id of new Set(agentIds ?? [actor.agentId])) {
        targets.push(async () => {
          const located = await locateAgent(id, projects, named);
          return located ? readAgentTarget(located, agentFields, files, detail, request.schemaVersion) : { target: 'agent', id, error: 'not_found' };
        });
      }
    }
  }

  // One at a time, stopping at the cap: what doesn't fit isn't read, and the cursor comes back to it.
  const rows: unknown[] = [];
  // Versioned envelopes count their wrapper too; ordinary page accounting is unchanged.
  const reserve = request.schemaVersion === 1 ? 128 : 0;
  let chars = reserve;
  let next = offset;
  for (const read of targets.slice(offset, offset + size)) {
    let row: Record<string, unknown>;
    try {
      row = await read() as Record<string, unknown>;
    } catch (err) {
      // telemetry-exempt: logged; one unreadable target must not hide the others
      appLog('core:mcp', 'warn', 'Could not read a target\'s settings', { meta: { error: err instanceof Error ? err.message : String(err) } });
      row = { error: 'unreadable' };
    }
    let length = JSON.stringify(row).length;
    if (chars + length > MAX_PAGE_CHARS) {
      if (rows.length > 0) break;
      row = truncateRow(row, MAX_PAGE_CHARS - reserve);
      length = JSON.stringify(row).length;
    }
    rows.push(row);
    chars += length;
    next++;
  }
  const result = { ...(request.schemaVersion === 1 && { schema_version: 1 as const }), targets: rows, total: targets.length, ...(next < targets.length && { next_cursor: String(next) }) };
  if (request.schemaVersion === 1 && !isSettingsReadV1(result, detail === true)) throw new SettingsReadError('invalid', 'Settings read exceeds its version-1 contract.');
  return result;
}
