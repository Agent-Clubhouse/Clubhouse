/**
 * One main-process path for starting a quick agent (#2951). Annex's phone and
 * controller starts and Actions (#2918) use it. The agent shows in the
 * desktop sidebar like any quick agent, and observers (Annex, for phones)
 * hear about it as it starts.
 */

import { legacyFreeAgentMode, type AccessLevel } from '../../shared/agent-access';
import { IPC } from '../../shared/ipc-channels';
import { generateQuickAgentId } from '../../shared/agent-id';
import { generateQuickName } from '../../shared/name-generator';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { isChatAgent } from './agent-runtime';
import { isHeadlessAgent, spawnAgent } from './agent-system';
import type { QuickAgentOwner } from '../../shared/types';

export interface QuickAgentEntry {
  id: string;
  name: string;
  kind: 'quick';
  status: string;
  prompt: string;
  model: string | null;
  orchestrator: string | null;
  freeAgentMode: boolean;
  parentAgentId: string | null;
  projectId: string;
  spawnedAt: number;
}

export interface QuickAgentObserver {
  /** Before the spawn, with status 'starting'. */
  starting?(entry: QuickAgentEntry): void;
  /** After a successful spawn. The entry is the same object, now 'running'. */
  started?(entry: QuickAgentEntry): void;
  /** The spawn failed. */
  failed?(entry: QuickAgentEntry, err: unknown): void;
}

const observers = new Set<QuickAgentObserver>();

/** Hear about every quick agent started through this service. Returns the unsubscribe. */
export function observeQuickAgents(observer: QuickAgentObserver): () => void {
  observers.add(observer);
  return () => { observers.delete(observer); };
}

function tell<K extends keyof QuickAgentObserver>(method: K, ...args: Parameters<NonNullable<QuickAgentObserver[K]>>): void {
  for (const o of observers) {
    try {
      (o[method] as ((...a: unknown[]) => void) | undefined)?.(...args);
    } catch {
      // telemetry-exempt: an observer's failure must not fail the start
    }
  }
}

export interface StartQuickAgentParams {
  project: { id: string; path: string };
  /** Defaults to the project root. */
  cwd?: string;
  prompt: string;
  orchestrator: string;
  model?: string;
  effort?: string;
  freeAgentMode?: boolean;
  /** Access level (#2761). Unset: spawnAgent applies the project's default. */
  access?: AccessLevel;
  systemPrompt?: string;
  parentAgentId?: string | null;
  /** Defaults to a generated quick-agent name. */
  name?: string;
  /** A run someone will follow and talk to: chat or terminal, never headless. */
  interactive?: boolean;
  /** No one is watching: headless whatever the project's spawn mode, or fail (#3033). */
  headless?: boolean;
  /** Main-owned dependency declaration; helpers cannot opt out of their parent's tools. */
  requiresClubhouseTools?: boolean;
  quickOwner?: QuickAgentOwner;
  chain?: string[];
  /**
   * Checked again just before the agent's runtime is created, after the
   * spawn's own awaits (provider, config): throwing stops it there (#3613).
   */
  beforeCreate?: () => void;
}

/** Start a quick agent. Resolves once it has spawned; rejects if it couldn't. */
export async function startQuickAgent(p: StartQuickAgentParams): Promise<QuickAgentEntry> {
  const entry: QuickAgentEntry = {
    id: generateQuickAgentId(),
    name: p.name ?? generateQuickName(),
    kind: 'quick',
    status: 'starting',
    prompt: p.prompt,
    model: p.model || null,
    orchestrator: p.orchestrator || null,
    // The legacy field phones read; spawnAgent goes by the level.
    freeAgentMode: p.freeAgentMode ?? (p.access ? legacyFreeAgentMode(p.access) : false),
    parentAgentId: p.parentAgentId || null,
    projectId: p.project.id,
    spawnedAt: Date.now(),
  };
  tell('starting', entry);
  try {
    await spawnAgent({
      agentId: entry.id,
      projectPath: p.project.path,
      cwd: p.cwd || p.project.path,
      kind: 'quick',
      name: entry.name,
      ...(p.parentAgentId && { parentAgentId: p.parentAgentId }),
      quickOwner: p.quickOwner ?? { kind: 'user' },
      ...(p.chain && { chain: p.chain }),
      model: p.model,
      ...(p.effort && { effort: p.effort }),
      mission: p.prompt,
      ...(p.systemPrompt && { systemPrompt: p.systemPrompt }),
      orchestrator: p.orchestrator,
      // Only when the caller gave it: a default false would override the app's Default access.
      ...(p.freeAgentMode !== undefined && { freeAgentMode: p.freeAgentMode }),
      ...(p.access && { access: p.access }),
      ...(p.interactive && { interactive: true }),
      ...(p.headless && { headless: true }),
      ...(typeof p.requiresClubhouseTools === 'boolean' && { requiresClubhouseTools: p.requiresClubhouseTools }),
      ...(p.beforeCreate && { beforeCreate: p.beforeCreate }),
    });
  } catch (err) {
    entry.status = 'failed';
    tell('failed', entry, err);
    throw err;
  }
  entry.status = 'running';
  tell('started', entry);
  // The desktop sidebar picks it up from this.
  broadcastToAllWindows(IPC.ANNEX.AGENT_SPAWNED, {
    ...entry,
    headless: !isChatAgent(entry.id) && isHeadlessAgent(entry.id),
  });
  return entry;
}
