/** Finding the project or agent a route or message names. */
import * as agentConfig from './agent-config';
import { getAgentRuntime } from './agent-runtime';
import { isAgentRunning } from './annex-agent-status';
import { sendJson } from './annex-http';
import { localQuickRuns, readLocalQuickProjects, reconcileLocalQuickAgents, untrackQuickAgent } from './annex-quick-agents';
import type { AnnexRouteContext } from './annex-route';
import { getDispatcherState } from './dispatcher/dispatcher-service';
import { groupProjectRegistry } from './group-project-registry';
import { appLog } from './log-service';
import { activeDispatcher } from './mobile-dispatcher';
import * as projectStore from './project-store';
import { knownQuickAgents } from './quick-agent-events';

/** The Dispatcher can't start while it is off, though its history can still be read. */
export function isDispatcherOffForStart(agentId: string): boolean {
  const state = getDispatcherState();
  return state.chatAgentId === agentId && !state.enabled;
}

/**
 * Poll until the agent is registered as running (PTY or headless).
 * spawnAgent() resolves after the process is launched but before runtime
 * registration completes, so a brief poll avoids the race where
 * broadcastSnapshotRefresh() builds a snapshot showing 'sleeping'.
 */
export async function waitForAgentRunning(agentId: string): Promise<void> {
  const maxAttempts = 10, intervalMs = 100;
  for (let i = 0; i < maxAttempts; i++) {
    if (isAgentRunning(agentId)) {
      return;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  // If the agent never registered, continue anyway — the snapshot will show
  // 'sleeping' which is better than blocking indefinitely.
  appLog('core:annex', 'warn', 'Agent did not register as running within timeout', {
    meta: { agentId, maxAttempts, intervalMs },
  });
}

export async function findProjectById(projectId: string) {
  const projects = await projectStore.list();
  return projects.find((p) => p.id === projectId);
}

/** The project a route names. When it isn't here the caller is told so, and there is none. */
export async function routeProject(ctx: AnnexRouteContext, projectId: string) {
  const project = await findProjectById(projectId);
  if (!project) sendJson(ctx.res, 404, { error: 'project_not_found' });
  return project;
}

/** The group project a route names, as `routeProject`. */
export async function routeGroupProject(ctx: AnnexRouteContext, id: string) {
  const project = await groupProjectRegistry.get(id);
  if (!project) sendJson(ctx.res, 404, { error: 'group_project_not_found' });
  return project;
}

/** Runs a route's work. What it throws is answered with the error's own message, or `fallback` without one. */
export async function answerFailure(ctx: AnnexRouteContext, fallback: string, work: () => Promise<void>, status = 500): Promise<void> {
  try { await work(); } catch (err) { sendJson(ctx.res, status, { error: err instanceof Error ? err.message : fallback }); /* telemetry-exempt: the failure is answered to the caller with its own message */ }
}

export type AgentLookupEntry = {
  config: Awaited<ReturnType<typeof agentConfig.listDurable>>[number];
  project: Awaited<ReturnType<typeof projectStore.list>>[number];
};

interface AgentLookupCache {
  generation: number;
  projectsSignature: string;
  builtAt: number;
  byId: Map<string, AgentLookupEntry>;
}

const AGENT_LOOKUP_CACHE_TTL_MS = 30_000;
let agentLookupCache: AgentLookupCache | null = null;
let agentLookupBuild: {
  generation: number;
  projectsSignature: string;
  promise: Promise<Map<string, AgentLookupEntry>>;
} | null = null;

export function clearAgentLookupCache(): void {
  agentLookupCache = null;
  agentLookupBuild = null;
}

function projectListSignature(projects: Awaited<ReturnType<typeof projectStore.list>>): string {
  return projects.map((p) => `${p.id}\0${p.path}\0${p.name ?? ''}\0${p.displayName ?? ''}\0${p.orchestrator ?? ''}`).join('\x01');
}

export async function findAgentAcrossProjects(agentId: string, projects?: Awaited<ReturnType<typeof projectStore.list>>): Promise<AgentLookupEntry | null> {
  const projectList = projects ?? await projectStore.list();
  const generation = agentConfig.agentConfigGeneration();
  const projectsSignature = projectListSignature(projectList);
  const now = Date.now();
  if (
    agentLookupCache
    && agentLookupCache.generation === generation
    && agentLookupCache.projectsSignature === projectsSignature
    && now - agentLookupCache.builtAt < AGENT_LOOKUP_CACHE_TTL_MS
  ) {
    return agentLookupCache.byId.get(agentId) ?? null;
  }
  let build = agentLookupBuild;
  if (!build || build.generation !== generation || build.projectsSignature !== projectsSignature) {
    const promise = (async () => {
      const byId = new Map<string, AgentLookupEntry>();
      for (const proj of projectList) {
        const durables = await agentConfig.peekDurableConfigs(proj.path);
        for (const agent of durables) {
          if (!byId.has(agent.id)) byId.set(agent.id, { config: agent, project: proj });
        }
      }
      if (agentConfig.agentConfigGeneration() === generation) {
        agentLookupCache = { generation, projectsSignature, builtAt: Date.now(), byId };
      }
      return byId;
    })().finally(() => {
      if (agentLookupBuild?.promise === promise) agentLookupBuild = null;
    });
    build = { generation, projectsSignature, promise };
    agentLookupBuild = build;
  }
  const byId = await build.promise;
  return byId.get(agentId) ?? null;
}

/**
 * findAgentAcrossProjects for phone routes and commands: the Dispatcher too
 * while it is on (#2533), with its folder as the project `__dispatcher__`.
 */
export async function findMobileAgent(agentId: string): ReturnType<typeof findAgentAcrossProjects> {
  // Ordinary durable lookups do not need a second inventory read.
  const targetRun = knownQuickAgents().get(agentId);
  const localRead = localQuickRuns.has(agentId) || targetRun ? readLocalQuickProjects() : undefined;
  if (!localRead) return activeDispatcher(agentId) ?? findAgentAcrossProjects(agentId);
  const localProjects = await localRead;
  const projects = await projectStore.list();
  const durable = activeDispatcher(agentId) ?? await findAgentAcrossProjects(agentId, projects);
  if (targetRun && knownQuickAgents().get(agentId) !== targetRun) {
    if (localQuickRuns.delete(agentId)) untrackQuickAgent(agentId);
    return durable;
  }
  reconcileLocalQuickAgents(localProjects.filter((local) => projects.some((project) => project.id === local.id && project.path === local.path)));
  return durable;
}

/** A live chat runtime's session id, for the helper identity check. */
export function liveChatSessionId(agentId: string): string | null {
  const runtime = getAgentRuntime(agentId);
  return runtime?.kind === 'chat' ? runtime.getSessionId?.() ?? null : null;
}
