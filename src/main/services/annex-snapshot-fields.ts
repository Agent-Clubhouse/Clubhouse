/** The snapshot's smaller fields: theme, CLIs, each project's pins and activity, finished quick agents, and one agent as it is sent. */
import { THEMES } from '../../renderer/themes';
import { minimalRouting } from '../../shared/helper-routing';
import { isProjectIdle } from '../../shared/project-state';
import { providerSessionHistory } from '../../shared/providers/descriptors';
import type { CompletedQuickAgent, ThemeColors, ThemeGradients } from '../../shared/types';
import { type AnnexTheme, getActiveTheme, resolveAnnexTheme } from './active-theme-store';
import * as agentConfig from './agent-config';
import { agentDisplayState } from './agent-display-state';
import { getAvailableOrchestrators } from './agent-system';
import * as annexIdentity from './annex-identity';
import * as annexSettings from './annex-settings';
import { getAgentExecutionMode, getDetailedStatus, isAgentRunning, lastActivityAt } from './annex-agent-status';
import { getFinishedQuickAgents, isFinishedQuickAgentsReady } from './finished-quick-agents-store';
import { agentAccess } from './free-agent-settings';
import { isLinkedProject } from './linked-project-state-service';
import { logFailure } from './log-failure';
import { mobileOrchestration } from './mobile-agents';
import { DISPATCHER_PROJECT_ID, dispatcherProject } from './mobile-dispatcher';
import { mobileProjectLinks } from './mobile-project-links';
import { resolveOrchestrationPolicies } from './orchestration-policy';
import { getProjectState, isProjectStateReady } from './project-state-store';
import { getProviderRecovery } from './provider-recovery';
import { checkedGradients } from '../../shared/theme-colors';
import { selectedThemeSide, themeSidePalette } from '../../shared/theme-pairs';
import { isGraduatedFlagOn } from '../../shared/graduated-flags';
import { getSettings as getExperimentalSettings } from './experimental-settings';
import { bootThemePack } from './theme-migration';
import * as themeService from './theme-service';

/** The selected theme, with the renderer's synced colors for plugin and custom themes. */
function getAnnexTheme(): AnnexTheme {
  const { themeId, themeType, paired } = themeService.getSettings();
  const reference = selectedThemeSide(themeId, paired);
  const gradientsOn = isGraduatedFlagOn(getExperimentalSettings(), 'themeGradients');
  if (reference?.palette) {
    // Authored sides are complete, like the built-ins. Keep their chosen emphasis on phones.
    const { colors, terminal } = reference.palette;
    const gradients = gradientsOn ? checkedGradients(reference.palette.gradients, colors.base) : undefined;
    return { colors, terminal, ...(gradients ? { gradients } : {}) };
  }
  const builtin = reference && THEMES[reference.id];
  const palette = reference && builtin && reference.colorOverrides ? themeSidePalette(reference, builtin) : undefined;
  const active = getActiveTheme();
  const runtime = active?.provisional ? (active.id === themeId ? bootThemePack(themeId) : undefined) : active;
  const synced = palette ?? (paired && Object.prototype.hasOwnProperty.call(THEMES, themeId) ? null : runtime);
  if (!gradientsOn) {
    return resolveAnnexTheme(themeId, synced, THEMES, themeType, false);
  }
  return resolveAnnexTheme(themeId, synced, THEMES, themeType);
}

/** The snapshot's `theme`: the colors plus, additively, `gradients` when the theme has any. */
export function getThemeColors(): ThemeColors & { gradients?: ThemeGradients } {
  const { colors, gradients } = getAnnexTheme();
  return { ...colors, ...(gradients ? { gradients } : {}) };
}

export function getTerminalColors(): import('../../shared/types').TerminalColors {
  return getAnnexTheme().terminal;
}

export function getOrchestratorsMap(): Record<string, { displayName: string; shortName: string; badge?: string }> {
  const result: Record<string, { displayName: string; shortName: string; badge?: string }> = {};
  for (const o of getAvailableOrchestrators()) {
    result[o.id] = { displayName: o.displayName, shortName: o.shortName, badge: o.badge };
  }
  return result;
}

/**
 * One project's pins, inactive mark and activity for a phone (#2458). `idle` is
 * the desktop's rule, so the phone doesn't re-implement it; the desktop's own
 * selection exemption doesn't apply to a phone.
 */
export function projectStateEntry(projectId: string, runningIds: ReadonlySet<string>, now = Date.now()) {
  const state = getProjectState();
  return {
    lastActivityAt: state.projectActivity[projectId] ?? null,
    pinned: state.pinnedProjectIds.includes(projectId),
    inactive: state.inactiveProjectIds.includes(projectId),
    idle: isProjectIdle(projectId, {
      activity: state.projectActivity, pinnedIds: state.pinnedProjectIds, inactiveIds: state.inactiveProjectIds,
      runningIds, activeProjectId: null, idleDays: state.idleDays, now,
    }),
    // Pinned and inactive are its linked group's, shared by every copy.
    ...(isLinkedProject(projectId) && { linked: true as const }),
  };
}

/** The snapshot's `projectState` and `idleDays`, or nothing before the state has moved into main. */
export function projectStateSnapshot(projectIds: string[], agents: Record<string, unknown[]>, quickAgents: Record<string, unknown[]>) {
  if (!isProjectStateReady()) return {};
  // Running as the sidebar counts it: a project with an agent whose status is running.
  const runningIds = new Set(projectIds.filter((id) => [...(agents[id] ?? []), ...(quickAgents[id] ?? [])]
    .some((a) => (a as { status?: string }).status === 'running')));
  const now = Date.now();
  return {
    projectState: Object.fromEntries(projectIds.map((id) => [id, projectStateEntry(id, runningIds, now)])),
    idleDays: getProjectState().idleDays,
  };
}

/**
 * One entry of the start page's "Finished, waiting on you" list for a phone
 * (#2467). No paths, transcripts or stderr: only what the list shows.
 */
function finishedQuickAgentEntry(r: CompletedQuickAgent) {
  return {
    agentId: r.id,
    name: r.name,
    prompt: r.mission,
    summary: r.summary,
    exitCode: r.exitCode,
    finishedAt: r.completedAt,
    ...(r.parentAgentId && { parentAgentId: r.parentAgentId }),
    ...(r.cancelled && { cancelled: true }),
  };
}

export function finishedQuickAgentList(projectId: string, all = getFinishedQuickAgents()) {
  return (all[projectId] ?? []).map(finishedQuickAgentEntry);
}

/** The snapshot's `finishedQuickAgents`, every project newest first, or nothing before the lists have moved into main. */
export function finishedQuickAgentsSnapshot(projectIds: string[]) {
  if (!isFinishedQuickAgentsReady()) return {};
  const all = getFinishedQuickAgents();
  return { finishedQuickAgents: Object.fromEntries(projectIds.map((id) => [id, finishedQuickAgentList(id, all)])) };
}

export type DurableConfigs = Awaited<ReturnType<typeof agentConfig.listDurable>>;

/** Each agent's orchestration policy for the catalog (#2228); none when it can't be read, so the list still loads. */
export async function catalogOrchestration(projectPath: string, durables: DurableConfigs) {
  try {
    return await resolveOrchestrationPolicies(projectPath, durables);
  } catch (err) {
    // telemetry-exempt: logged; the catalog loads without orchestration policies.
    logFailure('core:annex', 'Could not resolve orchestration policies for the mobile catalog', err);
    return new Map<string, never>();
  }
}

/** The Dispatcher as the snapshot, dispatcher:changed and the capabilities carry it: the same shape in all three. */
export function dispatcherAgentView(config: DurableConfigs[number]) {
  return { ...mapDurableAgent(config, DISPATCHER_PROJECT_ID, undefined, dispatcherProject().path), isDispatcher: true as const };
}

export function mapDurableAgent(d: DurableConfigs[number], projectId: string, policies?: Awaited<ReturnType<typeof catalogOrchestration>>, projectPath?: string) {
  const agentId = d.id;
  const isRunning = isAgentRunning(agentId);
  const status = agentDisplayState(d, isRunning).status;

  return {
    id: d.id,
    projectId,
    name: d.name,
    kind: 'durable' as const,
    color: d.color,
    /** The agent's emoji avatar, which the desktop draws in place of initials when set. */
    emoji: d.emoji || null,
    branch: d.branch || null,
    model: d.model || null,
    orchestrator: d.orchestrator || null,
    freeAgentMode: d.freeAgentMode ?? false,
    /** The saved Access level it starts at (#3207); `freeAgentMode` is its legacy on/off. */
    access: agentAccess(d, projectPath),
    icon: d.icon || null,
    status,
    ...(d.lastSleep ? { lastSleep: d.lastSleep } : {}),
    detailedStatus: isRunning ? getDetailedStatus(agentId) : null,
    executionMode: isRunning ? getAgentExecutionMode(agentId) : null,
    ...(getProviderRecovery(agentId) && { providerRecovery: getProviderRecovery(agentId) }),
    /** There's a CLI session to resume, so a controller's default Wake can ask for one. */
    hasSession: !!d.lastSessionId,
    /** Whether its CLI's own session transcripts can be read (the sessions and transcript routes). Absent when not known. */
    ...(providerSessionHistory(d.orchestrator) && { sessionHistory: providerSessionHistory(d.orchestrator) }),
    lastActivityAt: lastActivityAt(agentId, d.createdAt),
    /** The agent that started it, so a controller can tell a helper. Absent on a top-level agent. */
    ...(d.parentAgentId && { parentAgentId: d.parentAgentId }),
    /** What a helper's start decided, in codes (#2671). Details are in its settings. */
    ...(d.routing && { routing: minimalRouting(d.routing) }),
    /** The Orchestration card's policy; agent.update's `orchestration` changes it. */
    ...(policies?.has(agentId) && { orchestration: mobileOrchestration(policies.get(agentId)!) }),
  };
}

/** Optional display preferences cannot take down a phone's whole snapshot. */
export function snapshotProjectLinks(): ReturnType<typeof mobileProjectLinks> {
  try { return mobileProjectLinks(); }
  catch (error) { // telemetry-exempt: the snapshot remains usable without unreadable display links
    logFailure('core:annex', 'Project links could not be published', error);
    return { projectLinks: [] };
  }
}

/** This machine, as snapshots and addresses name it (#3063). */
export function thisMachine(): { machine?: { fingerprint: string; name: string } } {
  const identity = annexIdentity.getIdentity();
  if (!identity) return {};
  const settings = annexSettings.getSettings();
  return { machine: { fingerprint: identity.fingerprint.toLowerCase(), name: settings.alias || settings.deviceName || 'Clubhouse' } };
}
