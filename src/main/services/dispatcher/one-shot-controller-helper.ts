/**
 * A controller helper that lives for one turn: a voice call's summary. This owns
 * its cap, creation, subscribed turn, and its stop and disposal, also of a spawn
 * that arrives late. The caller keeps routing, policy and reading the reply.
 */
import type { ChatEvent } from '../../../shared/chat';
import type { StartDurableCreationParams } from '../../../shared/types';
import * as agentConfig from '../agent-config';
import * as agentSystem from '../agent-system';
import * as grantCheck from '../clubhouse-mcp/grant-check';
import { appLog } from '../log-service';
import { checkControllerHelperLimitFor } from '../orchestration-policy';
import { getDispatcherPath } from './dispatcher-paths';

/** A missing my_helpers permission means Off; a broader project permission never stands in for it. */
export function mayCreateControllerHelper(controllerId: string): boolean {
  return grantCheck.callerGrants(controllerId).find((g) => g.action === 'agent.create' && g.target.kind === 'my_helpers')?.mode === 'allow';
}

export async function controllerHelperCapReached(controllerId: string): Promise<boolean> {
  return !(await checkControllerHelperLimitFor(controllerId, getDispatcherPath())).ok;
}

/** Cap, policy and routing checks and the creation share the app-wide helper lock. */
export async function createOneShotControllerHelper<T>(
  storePath: string,
  prepare: (create: (params: StartDurableCreationParams) => Promise<string>) => Promise<T>,
): Promise<T> {
  // Loaded at launch only, so that importing this doesn't load the MCP helper
  // tools. This is the SAME lock as start_helper.
  const { withStartLock } = await import('../clubhouse-mcp/tools/helper-tools');
  return withStartLock(() => prepare(async (params) => {
    const handle = await agentConfig.beginDurableCreation(storePath, params, { connectToDispatcher: false });
    return (await handle.done).id;
  }));
}

interface SpawnState {
  task: Promise<void>;
  spawned: boolean;
  disposed: boolean;
}

const spawns = new Map<string, SpawnState>();

/** Best effort: what can't be stopped is still disposed of. */
async function stop(helperId: string, storePath: string): Promise<void> {
  try {
    await agentSystem.killAgent(helperId, storePath);
  } catch {
    // telemetry-exempt: best-effort stop before disposal
  }
}

/**
 * Start the helper and collect its turn. Resolves promptly on a timeout; a spawn
 * still in progress then stays known here until it is stopped.
 */
export function runOneShotControllerHelper<T>(options: {
  helperId: string;
  spawn: agentSystem.SpawnAgentParams;
  subscribe: (listener: (event: ChatEvent) => void) => () => void;
  timeoutMs: number;
  timeoutResult: () => T;
  onEvent: (event: ChatEvent, finish: (result: T) => void) => void;
  onSpawnError: (err: unknown) => T;
  onSpawnSettled: (cancelled: boolean, failed: boolean) => void;
}): Promise<T> {
  const state: SpawnState = { task: Promise.resolve(), spawned: false, disposed: false };
  spawns.set(options.helperId, state);
  return new Promise<T>((resolve) => {
    let settled = false;
    let timedOut = false;
    let unsubscribe = () => {};
    const finish = (result: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe();
      resolve(result);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      finish(options.timeoutResult());
    }, options.timeoutMs);
    unsubscribe = options.subscribe((event) => {
      if (event.agentId === options.helperId && !settled) options.onEvent(event, finish);
    });
    // Kept before the spawn runs: turn events it emits at once may already ask for the disposal.
    state.task = Promise.resolve().then(() => agentSystem.spawnAgent(options.spawn)).then(async () => {
      state.spawned = true;
      options.onSpawnSettled(timedOut, false);
      // Disposal gave up waiting for this one, so it is stopped here.
      if (state.disposed) await stop(options.helperId, options.spawn.projectPath);
    }, (err: unknown) => {
      options.onSpawnSettled(timedOut, true);
      finish(options.onSpawnError(err));
    });
  });
}

/**
 * A helper that stays still counts toward the controller-helper cap, so say so.
 * A fixed line: a disposal's own message can name the folder and its files.
 */
function reportDisposalFailure(result: 'refused' | 'rejected'): void {
  appLog(
    'core:dispatcher',
    'warn',
    'A finished controller helper could not be deleted and may still count toward the helper limit. Back up any files in its folder and move them out, then delete the helper.',
    { meta: { result } },
  );
}

/** Wait a bounded time for a spawn in progress, then stop the helper and dispose of it. Never throws. */
export async function disposeOneShotControllerHelper(helperId: string, storePath: string, spawnWaitMs: number): Promise<void> {
  const state = spawns.get(helperId);
  if (state) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([state.task, new Promise<void>((resolve) => { timer = setTimeout(resolve, spawnWaitMs); })]);
    } catch {
      // telemetry-exempt: the launch already returned this failure
    } finally {
      clearTimeout(timer);
    }
    state.disposed = true;
    if (state.spawned) await stop(helperId, storePath);
  }
  if (agentSystem.isAgentRunning(helperId)) await stop(helperId, storePath);
  try {
    const disposal = await agentConfig.disposeHelper(storePath, helperId, { force: true });
    if (!disposal.ok) reportDisposalFailure('refused');
  } catch {
    // telemetry-exempt: best-effort disposal; a fixed line goes to the local log
    reportDisposalFailure('rejected');
  } finally {
    if (spawns.get(helperId) === state) spawns.delete(helperId);
  }
}
