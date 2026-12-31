import type { ExecutionPolicy } from '../../shared/execution-policy';
import * as path from 'path';
import { ACCESS_LEVELS as FIVE_LEVELS, type AccessLevel } from '../../shared/agent-access';
import * as fsp from 'fs/promises';
import { getProvider, OrchestratorId, OrchestratorProvider } from '../orchestrators';
import { appLog } from './log-service';
import type { FreeAgentPermissionMode } from '../../shared/types';
import { ACCESS_LEVELS, accessLevelOf, fiveLevelOf, launchAccessFor } from '../../shared/orchestration-policy';
import { setOrchestrationEnabled } from './clubhouse-mcp/orchestration-gate';
import { setDispatcherAgent } from './clubhouse-mcp/dispatcher-gate';
import { forgetMcpCaller } from './clubhouse-mcp/mcp-call-gate';
import { dropRunningSnapshot } from './managed-agents/delivery-records';
import { sameExactFileIdentity, type ExactFileIdentity } from '../util/exact-file-identity';

export const DEFAULT_ORCHESTRATOR: OrchestratorId = 'claude-code';

export type AgentRuntime = 'pty' | 'headless' | 'chat';

export interface AgentRegistration {
  projectPath: string;
  /** Worktree path for the agent — where hook/MCP configs are written. */
  cwd?: string;
  orchestrator: OrchestratorId;
  runtime: AgentRuntime;
  /** Live active model id for the running agent, or `null` when explicitly unknown/default. */
  model?: string | null;
  nonce?: string;
  /**
   * What the agent runs with now (#2228): Free Agent Mode plus the resolved
   * permission mode, the ceiling for its helpers. Unset means unknown, which
   * reads as standard access. Written only through setLaunchCap,
   * setUserLaunchAccess and reportLaunchAccess.
   */
  launchAccess?: LaunchAccess;
  /** What the agent was spawned with (#2228). Set once per registration and never raised. */
  launchCap?: Readonly<LaunchAccess>;
  /** The last level the user set in chat (#2228); the only thing that may lift the record above `launchCap`. */
  userAccess?: Readonly<LaunchAccess>;
}

export interface LaunchAccess extends ExecutionPolicy {
  freeAgentMode: boolean;
  permissionMode?: FreeAgentPermissionMode;
  /** The five-level Access level, when known (#3000). */
  access?: AccessLevel;
}

function rankOf(access: LaunchAccess | undefined): number {
  return ACCESS_LEVELS.indexOf(accessLevelOf(access));
}

/** One registration's time in its folder. */
interface FolderRun {
  /** The folder itself, however its path is written; null when it can't be told. */
  folder: Promise<ExactFileIdentity | null>;
  endedAt: number;
  /** Runs of other agents of this provider that overlapped this one, except those known to be in another folder. */
  beside: Set<FolderRun>;
}

function startFolderRun(folder: string): FolderRun {
  const identity = Promise.resolve().then(() => fsp.stat(folder, { bigint: true })).then(({ dev, ino }) => ({ dev, ino }));
  return {
    // telemetry-exempt: a folder that can't be read counts as shared
    folder: identity.catch((): null => null),
    endedAt: Infinity,
    beside: new Set(),
  };
}

async function mayShareFolder(a: FolderRun, b: FolderRun): Promise<boolean> {
  const [one, two] = await Promise.all([a.folder, b.folder]);
  const known = sameExactFileIdentity(one, one) && sameExactFileIdentity(two, two);
  return !known || sameExactFileIdentity(one, two);
}

/** Called when an agent's nonce changes or it is untracked. */
export type AgentAuthListener = (agentId: string) => void;

class AgentRegistry {
  private readonly registrations = new Map<string, AgentRegistration>();
  private readonly authListeners = new Set<AgentAuthListener>();

  /** Listen for nonce changes and untracking; returns an unsubscribe. */
  onAuthChange(listener: AgentAuthListener): () => void {
    this.authListeners.add(listener);
    return () => { this.authListeners.delete(listener); };
  }

  private emitAuthChange(agentId: string): void {
    for (const listener of [...this.authListeners]) listener(agentId);
  }

  /** When each registration was made, keyed by the registration itself so a respawn gets its own time. */
  private readonly registeredTimes = new WeakMap<AgentRegistration, number>();

  private readonly folderRuns = new WeakMap<AgentRegistration, FolderRun>();

  register(agentId: string, registration: AgentRegistration): void {
    this.endFolderRun(this.registrations.get(agentId));
    this.registrations.set(agentId, registration);
    this.registeredTimes.set(registration, Date.now());
    const run = startFolderRun(registration.cwd ?? registration.projectPath);
    this.folderRuns.set(registration, run);
    for (const [id, other] of this.registrations) {
      const otherRun = id !== agentId && other.orchestrator === registration.orchestrator && this.folderRuns.get(other);
      if (!otherRun) continue;
      run.beside.add(otherRun);
      otherRun.beside.add(run);
      void mayShareFolder(run, otherRun).then((may) => {
        if (may) return;
        run.beside.delete(otherRun);
        otherRun.beside.delete(run);
      });
    }
  }

  private endFolderRun(registration: AgentRegistration | undefined): void {
    const run = registration && this.folderRuns.get(registration);
    if (run) run.endedAt = Date.now();
  }

  /**
   * Whether another agent of the same provider was in this one's folder at any time since then (epoch ms), one that
   * has ended since included. Also true when that can't be told. Works after this agent has ended too.
   */
  async sharedFolderSince(registration: AgentRegistration, since: number): Promise<boolean> {
    const run = this.folderRuns.get(registration);
    if (!run) return true;
    const others = [...run.beside].filter(({ endedAt }) => endedAt >= since);
    return (await Promise.all(others.map((other) => mayShareFolder(run, other)))).includes(true);
  }

  /** When the running agent last started a new conversation in place (a clear), keyed like registeredTimes. */
  private readonly conversationTimes = new WeakMap<AgentRegistration, number>();

  /**
   * When the agent's current registration was made (its spawn, in this app
   * run), or null when it isn't registered.
   */
  registeredAt(agentId: string): number | null {
    const registration = this.registrations.get(agentId);
    return registration ? this.registeredTimes.get(registration) ?? null : null;
  }

  /** The running agent started a new conversation without a respawn (clearContext). */
  markConversationStart(agentId: string): void {
    const registration = this.registrations.get(agentId);
    if (registration) this.conversationTimes.set(registration, Date.now());
  }

  /**
   * When the agent's current conversation started, as far as this app run
   * knows: the later of its spawn and its last clear. Null when it isn't
   * registered. A respawn that resumes an earlier conversation counts from the
   * respawn, so what that conversation read before it isn't counted. The
   * Dispatcher inspector (#3912) uses this as the session start.
   */
  conversationStartedAt(agentId: string): number | null {
    const registration = this.registrations.get(agentId);
    if (!registration) return null;
    const times = [this.registeredTimes.get(registration), this.conversationTimes.get(registration)].filter((t): t is number => t !== undefined);
    return times.length ? Math.max(...times) : null;
  }

  get(agentId: string): AgentRegistration | undefined {
    return this.registrations.get(agentId);
  }

  setNonce(agentId: string, nonce: string): void {
    const registration = this.registrations.get(agentId);
    if (!registration) return;
    const changed = registration.nonce !== nonce;
    registration.nonce = nonce;
    if (changed) this.emitAuthChange(agentId);
  }

  setRuntime(agentId: string, runtime: AgentRuntime): void {
    const registration = this.registrations.get(agentId);
    if (!registration) return;
    registration.runtime = runtime;
  }

  setModel(agentId: string, model: string | null | undefined): void {
    const registration = this.registrations.get(agentId);
    if (!registration) return;
    if (model === undefined) {
      registration.model = undefined;
      return;
    }
    const trimmed = typeof model === 'string' ? model.trim() : '';
    registration.model = trimmed && trimmed.toLowerCase() !== 'default' ? trimmed : null;
  }

  /**
   * The spawn-time launch access (#2228): the cap, and the starting record.
   * Set once per registration; a later call is ignored, so nothing the agent
   * does after spawn can lift its cap.
   */
  setLaunchCap(agentId: string, access: LaunchAccess): void {
    const registration = this.registrations.get(agentId);
    if (!registration || registration.launchCap) return;
    registration.launchCap = Object.freeze({ ...access });
    registration.launchAccess = { ...access };
  }

  /**
   * A level the user chose (chat setLevel), which may lift the record above
   * the spawn cap. `undefined` forgets it (a new session starts at the spawn
   * level again).
   */
  setUserLaunchAccess(agentId: string, access: LaunchAccess | undefined): void {
    const registration = this.registrations.get(agentId);
    if (!registration) return;
    registration.userAccess = access ? Object.freeze({ ...access }) : undefined;
    if (access) registration.launchAccess = { ...access };
  }

  /**
   * A level the agent or its CLI reported (hook payload, driver mode event).
   * Recorded as reported when it's at or below max(spawn cap, the user's
   * last level), else clamped to that bound: a report can lower the record
   * or restore it, never lift it on the agent's own word.
   */
  reportLaunchAccess(agentId: string, access: LaunchAccess): void {
    const registration = this.registrations.get(agentId);
    if (!registration) return;
    const bound = Math.max(rankOf(registration.launchCap), rankOf(registration.userAccess));
    if (rankOf(access) <= bound) {
      // Within a rank a report stands, five-level level included: below Free Agent Mode a
      // change of mode is the person's (approving a plan, Shift+Tab), never the agent's own.
      registration.launchAccess = { ...access };
      return;
    }
    // Above the bound: clamped to it, at the five-level level the bound was set at (#3000).
    const capAccess = [registration.launchCap, registration.userAccess]
      .filter((a): a is Readonly<LaunchAccess> => !!a && rankOf(a) === bound).map((a) => fiveLevelOf(a));
    const top = capAccess.length > 0 ? capAccess.reduce((a, b) => (FIVE_LEVELS.indexOf(a) >= FIVE_LEVELS.indexOf(b) ? a : b)) : undefined;
    registration.launchAccess = { ...launchAccessFor(ACCESS_LEVELS[bound]), ...(top && { access: top }) };
  }

  untrack(agentId: string): void {
    this.endFolderRun(this.registrations.get(agentId));
    if (!this.registrations.delete(agentId)) return;
    // A gone agent keeps no orchestration tools (#2228); the next spawn re-syncs.
    setOrchestrationEnabled(agentId, false);
    setDispatcherAgent(agentId, false);
    forgetMcpCaller(agentId);
    this.emitAuthChange(agentId);
  }

  getAllRegistrations(): Map<string, AgentRegistration> {
    return new Map(this.registrations);
  }
}

export const agentRegistry = new AgentRegistry();

export function getAgentProjectPath(agentId: string): string | undefined {
  return agentRegistry.get(agentId)?.projectPath;
}

export function getAgentOrchestrator(agentId: string): OrchestratorId | undefined {
  return agentRegistry.get(agentId)?.orchestrator;
}

export function getAgentNonce(agentId: string): string | undefined {
  return agentRegistry.get(agentId)?.nonce;
}

export function getAgentCwd(agentId: string): string | undefined {
  return agentRegistry.get(agentId)?.cwd;
}

export function untrackAgent(agentId: string): void {
  agentRegistry.untrack(agentId);
  // Its session ended: what Preview showed as "Running now" isn't running any more.
  dropRunningSnapshot(agentId);
}

/**
 * The project's "Agents run on" CLI (#2975). Project settings save it in
 * projects.json, so that comes first. A value in the project's own
 * .clubhouse/settings.json, which nothing writes now, is the fallback.
 */
export async function readProjectOrchestrator(projectPath: string): Promise<OrchestratorId | undefined> {
  return (await readRegisteredOrchestrator(projectPath)) ?? (await readProjectFileOrchestrator(projectPath));
}

const unknownProjectClis = new Set<string>();

async function readRegisteredOrchestrator(projectPath: string): Promise<OrchestratorId | undefined> {
  try {
    // Loaded on use: project-store pulls in settings services that load this module.
    const { peekProjects } = await import('./project-store');
    const target = path.resolve(projectPath);
    const project = (await peekProjects()).find((p) => path.resolve(p.path) === target);
    const id = project?.orchestrator || undefined;
    // A CLI that was removed (OpenCode, #1004) can still be saved there. It
    // was never read before #2975, so it mustn't stop agents starting now.
    if (id && !getProvider(id as OrchestratorId)) {
      if (!unknownProjectClis.has(id)) {
        unknownProjectClis.add(id);
        appLog('core:agent', 'warn', 'Project "Agents run on" names a CLI this app does not have; using the default', { meta: { orchestratorId: id } });
      }
      return undefined;
    }
    return id as OrchestratorId | undefined;
  } catch {
    // telemetry-exempt: an unreadable list falls back like a project with no setting
    return undefined;
  }
}

async function readProjectFileOrchestrator(projectPath: string): Promise<OrchestratorId | undefined> {
  try {
    const settingsPath = path.join(projectPath, '.clubhouse', 'settings.json');
    const raw = JSON.parse(await fsp.readFile(settingsPath, 'utf-8'));
    return (raw.orchestrator || undefined) as OrchestratorId | undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolve which orchestrator to use with cascading priority:
 * 1. Agent-level override (if provided)
 * 2. The project's "Agents run on" (readProjectOrchestrator)
 * 3. App default ('claude-code')
 */
export async function resolveOrchestrator(
  projectPath: string,
  agentOrchestrator?: OrchestratorId
): Promise<OrchestratorProvider> {
  const id = agentOrchestrator
    || await readProjectOrchestrator(projectPath)
    || DEFAULT_ORCHESTRATOR;

  const provider = getProvider(id);
  if (!provider) {
    appLog('core:agent', 'error', `Unknown orchestrator requested: ${id}`, {
      meta: { orchestratorId: id, projectPath },
    });
    throw new Error(`Unknown orchestrator: ${id}`);
  }
  return provider;
}
