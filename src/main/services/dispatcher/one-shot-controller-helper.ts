/**
 * One-turn controller helper lifecycle. Callers keep routing, policy, result
 * parsing and persistence; this module owns admission, creation, the subscribed
 * turn, in-flight spawn custody and verified stop/disposal. Creation and disposal
 * are separate entry points so persisted Scribe helpers can be reaped on boot.
 *
 * Production dependencies resolve to the same services the callers historically
 * imported. The event subscription is injected to retain each caller's reviewed
 * installation-capture boundary (and its existing test bus).
 */
import type { ChatEvent } from '../../../shared/chat';
import type { StartDurableCreationParams } from '../../../shared/types';
import * as agentConfig from '../agent-config';
import * as agentSystem from '../agent-system';
import * as grantCheck from '../clubhouse-mcp/grant-check';
import { checkControllerHelperLimitFor } from '../orchestration-policy';
import { getDispatcherPath } from './dispatcher-paths';

export function decideControllerHelperCreateGrant(callerAgentId: string, isController: () => boolean): 'allow' | 'ask' | 'refuse' {
  const grant = grantCheck.callerGrants(callerAgentId).find((g) => g.action === 'agent.create' && g.target.kind === 'my_helpers');
  if (grant) return grant.mode;
  // A controller's missing my_helpers grant means Off. Never bypass it through
  // a broader project grant. Call summaries require this explicit grant too.
  if (isController()) return 'refuse';
  return grantCheck.decideGrant(callerAgentId, 'agent.create', { kind: 'agent', relations: ['my_helper'] }).outcome;
}

export async function checkControllerHelperCap(callerAgentId: string, options: {
  pendingReservedSpawns?: number;
  pendingCapMessage?: (count: number, max: number) => string;
} = {}): Promise<{ ok: true } | { ok: false; code: 'controller_helper_cap'; message: string }> {
  const limit = await checkControllerHelperLimitFor(callerAgentId, getDispatcherPath());
  if (limit.ok === false) return { ok: false, code: 'controller_helper_cap', message: limit.message };
  const pending = options.pendingReservedSpawns ?? 0;
  if (pending > 0 && limit.helperCount + pending >= limit.maxHelpers) {
    return {
      ok: false,
      code: 'controller_helper_cap',
      message: options.pendingCapMessage!(limit.helperCount + pending, limit.maxHelpers),
    };
  }
  return { ok: true };
}

export async function checkControllerHelperAllowed(callerAgentId: string, options: {
  askMessage: string;
  isController: () => boolean;
  checkCap?: boolean;
  pendingReservedSpawns?: number;
  pendingCapMessage?: (count: number, max: number) => string;
}): Promise<{ ok: true } | { ok: false; code: 'not_allowed' | 'controller_helper_cap'; message: string }> {
  const outcome = decideControllerHelperCreateGrant(callerAgentId, options.isController);
  if (outcome !== 'allow') {
    return {
      ok: false,
      code: 'not_allowed',
      message: outcome === 'ask' ? options.askMessage
        : "You don't have the Clubhouse permission agent.create on your helpers. Only the user can grant it; ask them if you need it.",
    };
  }
  return options.checkCap === false ? { ok: true } : checkControllerHelperCap(callerAgentId, options);
}

/** Cap/policy/routing checks and durable creation share the app-wide helper lock. */
export async function createOneShotControllerHelper<T>(
  storePath: string,
  prepare: (create: (params: StartDurableCreationParams) => Promise<string>) => Promise<T>,
): Promise<T> {
  // Load only at launch time: importing a Scribe parser must not initialize the
  // MCP helper-tool registration graph. This is the SAME lock as start_helper.
  const { withStartLock } = await import('../clubhouse-mcp/tools/helper-tools');
  return withStartLock(() => prepare(async (params) => {
    const handle = await agentConfig.beginDurableCreation(storePath, params, { connectToDispatcher: false });
    const helperId = (await handle.done).id;
    // Take custody before the caller's onHelperSpawned hook: stop may race
    // with that hook before runOneShotControllerHelper even starts.
    spawns.set(helperId, {
      task: Promise.resolve(), spawned: false, launched: false, disposed: false, cancelled: false, storePath,
    });
    return helperId;
  }));
}

export interface OneShotClock {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const nativeClock: OneShotClock = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

interface SpawnState {
  task: Promise<void>;
  spawned: boolean;
  launched: boolean;
  disposed: boolean;
  cancelled: boolean;
  storePath: string;
}

const spawns = new Map<string, SpawnState>();

type DisposeOptions = Parameters<typeof agentConfig.disposeHelper>[2];
type DisposeResult = Awaited<ReturnType<typeof agentConfig.disposeHelper>>;

/** Stop errors are best-effort; disposal errors/results retain caller policy. */
async function stopAndDispose(helperId: string, storePath: string, options: {
  forceStop?: boolean;
  recheckAfterStop?: boolean;
  disposeOptions?: DisposeOptions;
  ignoreDisposeErrors?: boolean;
  onDisposeResult?: (result: DisposeResult) => void;
}): Promise<void> {
  const stop = async (force = false) => {
    try {
      if (force || agentSystem.isAgentRunning(helperId)) await agentSystem.killAgent(helperId, storePath);
    } catch {
      // telemetry-exempt: best-effort stop before disposal
    }
  };
  await stop(options.forceStop);
  if (options.forceStop && options.recheckAfterStop) await stop();
  try {
    // Preserve the two-argument call for Scribe's existing store boundaries.
    const result = options.disposeOptions === undefined
      ? await agentConfig.disposeHelper(storePath, helperId)
      : await agentConfig.disposeHelper(storePath, helperId, options.disposeOptions);
    options.onDisposeResult?.(result);
  } catch (err) {
    if (!options.ignoreDisposeErrors) throw err;
    // telemetry-exempt: caller explicitly requests best-effort disposal of an ephemeral helper
  }
}

/**
 * Collect one helper turn. Event hooks own reply/nonce semantics; external usage
 * hooks may abort the signal mid-turn. Resolves promptly on abort/timeout while
 * retaining spawn custody until disposal's bounded wait and any late cleanup.
 */
export function runOneShotControllerHelper<T>(options: {
  helperId: string;
  spawn: agentSystem.SpawnAgentParams;
  subscribe: (listener: (event: ChatEvent) => void) => () => void;
  timeoutMs: number;
  timeoutResult: () => T;
  signal?: AbortSignal;
  abortResult?: () => T;
  onEvent: (event: ChatEvent, finish: (result: T) => void) => void;
  onSpawnError: (err: unknown) => T;
  onSpawnSettled?: (cancelled: boolean, failed: boolean) => void;
  /** Summaries historically only kill a spawn completing after bounded disposal. */
  lateSpawn?: 'stop' | 'dispose';
  clock?: OneShotClock;
}): Promise<T> {
  const clock = options.clock ?? nativeClock;
  const state: SpawnState = spawns.get(options.helperId) ?? {
    task: Promise.resolve(), spawned: false, launched: false, disposed: false, cancelled: false, storePath: options.spawn.projectPath,
  };
  // A stop requested during the creation callback wins over spawn.
  if (state.cancelled && !state.launched) return Promise.resolve(options.abortResult ? options.abortResult() : options.timeoutResult());
  spawns.set(options.helperId, state);
  return new Promise<T>((resolve) => {
    let settled = false;
    let timer: unknown;
    let unsubscribe = () => {};
    const finish = (result: T) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clock.clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      unsubscribe();
      resolve(result);
    };
    const onAbort = () => {
      state.cancelled = true;
      finish(options.abortResult ? options.abortResult() : options.timeoutResult());
    };
    unsubscribe = options.subscribe((event) => {
      if (event.agentId === options.helperId && !settled) options.onEvent(event, finish);
    });
    timer = clock.setTimeout(() => {
      state.cancelled = true;
      finish(options.timeoutResult());
    }, options.timeoutMs);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    // Publish the tracked promise before invoking spawn: synchronous usage or
    // turn events emitted by spawn may themselves request disposal.
    state.task = Promise.resolve().then(async () => {
      // Recheck at the actual spawn boundary, including a stop which arrived
      // after the subscription was installed but before this microtask ran.
      if (state.cancelled || options.signal?.aborted) {
        onAbort();
        return false;
      }
      state.launched = true;
      await agentSystem.spawnAgent(options.spawn);
      return true;
    }).then(async (didSpawn) => {
      if (!didSpawn) return;
      state.spawned = true;
      options.onSpawnSettled?.(state.cancelled, false);
      // A late spawn retains custody even after a bounded dispose gave up.
      // An aborted in-flight judge launch also stops/disposes immediately,
      // before its tracked spawn settles (the persisted reaper then verifies).
      if (options.signal?.aborted || state.disposed) {
        if (options.lateSpawn === 'stop') {
          try {
            await agentSystem.killAgent(options.helperId, state.storePath);
          } catch {
            // telemetry-exempt: best-effort stop of a late summary spawn
          }
        } else {
          await stopAndDispose(options.helperId, state.storePath, { forceStop: true, ignoreDisposeErrors: true });
        }
      }
    }, (err: unknown) => {
      options.onSpawnSettled?.(state.cancelled, true);
      finish(options.onSpawnError(err));
    });
  });
}

/** Bounded spawn-settle, caller-specific verification, stop, then disposal. */
export async function disposeOneShotControllerHelper(helperId: string, storePath: string, options: {
  spawnWaitMs: number;
  clock?: OneShotClock;
  verify?: () => Promise<boolean>;
  stopAfterSpawn?: boolean;
  recheckAfterStop?: boolean;
  disposeOptions?: DisposeOptions;
  ignoreDisposeErrors?: boolean;
  onDisposeResult?: (result: DisposeResult) => void;
}): Promise<void> {
  const state = spawns.get(helperId);
  if (state) {
    if (!state.launched) state.cancelled = true;
    const clock = options.clock ?? nativeClock;
    let timer: unknown;
    try {
      await Promise.race([state.task, new Promise<void>((resolve) => {
        timer = clock.setTimeout(resolve, options.spawnWaitMs);
      })]);
    } catch {
      // telemetry-exempt: spawn failures are already returned by the launcher's failure hook
    } finally {
      if (timer !== undefined) clock.clearTimeout(timer);
    }
  }
  if (options.verify && !await options.verify()) {
    if (spawns.get(helperId) === state) spawns.delete(helperId);
    return;
  }
  if (state) state.disposed = true;
  try {
    await stopAndDispose(helperId, storePath, {
      ...options,
      forceStop: options.stopAfterSpawn && state?.spawned,
    });
  } finally {
    if (spawns.get(helperId) === state) spawns.delete(helperId);
  }
}
