/**
 * #5115: the group-post wake through the real wake_agent lifecycle. Chat spawn
 * is simulated the way chat-spawn.ts orders it: the runtime is registered,
 * creation is fenced, the provider session opens (isRunning() turns true), and
 * only then is the first input fenced and sent.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GroupProjectChange } from '../../shared/group-project-types';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/clubhouse-test' }, BrowserWindow: { getAllWindows: () => [] } }));

interface FakeRuntime { kind: 'chat'; open: boolean; isRunning(): boolean; getState(): string }
const fakeRuntime = (open = false): FakeRuntime => ({ kind: 'chat', open, isRunning() { return this.open; }, getState: () => 'idle' });

const fx = vi.hoisted(() => ({
  gp: { id: 'g', metadata: {} as Record<string, unknown>, host: { machine: 'host' } },
  members: [{ address: 'dev', name: 'dev' }] as Array<{ address: string; name: string }>,
  memberReads: 0,
  bindings: [{ agentId: 'dev', targetKind: 'group-project', targetId: 'g' }] as Array<{ agentId: string; targetKind: string; targetId: string }>,
  listeners: new Set<(change: GroupProjectChange) => void>(),
  decision: 'allow',
  runtimes: new Map<string, { isRunning(): boolean; kind: string }>(),
  inputs: [] as string[],
  afterOpen: undefined as undefined | (() => void | Promise<void>),
  spawnOutcome: { runtime: 'chat', resumed: true } as Record<string, unknown>,
  reserveWake: vi.fn(async (_agent: string, _at?: number) => true),
  releaseWake: vi.fn(async (_agent: string, _at: number) => true),
  appLog: vi.fn(),
  broadcast: vi.fn(),
  spawnAgent: vi.fn(),
}));

// ── The wake lifecycle's own dependencies ─────────────────────────────────
vi.mock('./agent-system', () => ({
  isAgentStarting: () => false,
  isAgentStopping: () => false,
  waitForAgentStopped: async () => true,
  isAgentRunning: (id: string) => !!fx.runtimes.get(id)?.isRunning(),
  spawnAgent: fx.spawnAgent,
}));
vi.mock('./agent-runtime', () => ({
  getAgentRuntime: (id: string) => fx.runtimes.get(id),
  terminalProcessIdentity: () => undefined,
}));
vi.mock('./agent-registry', () => ({ agentRegistry: { get: () => undefined } }));
vi.mock('./agent-runtime/checkpoint-tracker', () => ({ BUSY_STATES: new Set(['running']) }));
vi.mock('./clubhouse-mcp/tools/helper-delivery', () => ({ deliverNow: vi.fn(async () => 'delivered') }));
vi.mock('./helper-index', () => ({ listHelpersEverywhere: async () => [] }));
const durable = { id: 'dev', name: 'dev', orchestrator: 'copilot-cli', model: 'default', lastSessionId: 'saved-session', worktreePath: '/p/wt', freeAgentMode: false };
vi.mock('./agent-config', () => ({
  listDurable: async () => [durable],
  peekDurableConfigs: async () => [durable],
  getDurableConfig: async () => durable,
  updateDurableConfig: async () => undefined,
}));
vi.mock('./provider-move-bootstrap', () => ({
  buildProviderMoveBootstrap: vi.fn(), formatPreservedQueueChunk: vi.fn(), formatPreservedQueuePrompt: vi.fn(),
  savePreservedQueue: vi.fn(), readPreservedQueue: async () => [], removePreservedQueueMessages: vi.fn(), clearPreservedQueue: vi.fn(),
}));
vi.mock('./project-store', () => ({ list: async () => [{ path: '/p' }] }));
vi.mock('../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: fx.broadcast }));
vi.mock('./log-service', () => ({ appLog: fx.appLog }));

// ── The group project ───────────────────────────────────────────────────────
vi.mock('./clubhouse-mcp/binding-manager', () => ({ bindingManager: {
  getBindingsForAgent: (agent: string) => fx.bindings.filter((b) => b.agentId === agent),
} }));
vi.mock('./group-project-host', () => ({ groupProjectHost: {
  get: async () => { fx.memberReads++; return fx.gp; },
  resolveMembers: async () => fx.members,
  localAgentId: (_g: unknown, a: string) => a === 'dev' || a === 'sender' ? a : null,
  onChange: (listener: (change: GroupProjectChange) => void) => { fx.listeners.add(listener); return () => { fx.listeners.delete(listener); }; },
} }));
vi.mock('./group-project-roles', () => ({ groupProjectMay: (_g: unknown, grant: string) => fx.gp.metadata[grant] !== 'off' }));
vi.mock('./clubhouse-mcp/grant-check', () => ({ decideGrant: () => ({ outcome: fx.decision }) }));
vi.mock('./group-project-notification-store', () => ({
  reserveWake: fx.reserveWake, releaseWake: fx.releaseWake, wakeBudgetAvailable: async () => true,
}));

import { wakeForGroupPost } from './group-project-wake';

const emit = (part: GroupProjectChange['part']) => { for (const l of [...fx.listeners]) l({ groupProjectId: 'g', seq: 1, part }); };
/** An urgent post to dev's inbox that also @mentions dev: one direct notice. */
const wakeForMention = (sender = 'sender') => wakeForGroupPost('g', 'dev', 'dev', '[URGENT] @dev please look at the build', [], [sender], ['post-1']);
/** Emit a change and wait until the wake's recheck has read the group project and settled. */
const emitAndSettle = async (part: GroupProjectChange['part']) => {
  const reads = fx.memberReads;
  const watched = fx.listeners.size > 0;
  emit(part);
  if (watched) await vi.waitFor(() => expect(fx.memberReads).toBe(reads + 1));
  for (let i = 0; i < 10; i++) await Promise.resolve();
};
const stages = () => fx.appLog.mock.calls.filter((c) => c[0] === 'core:group-project').map((c) => (c[3] as { meta: { stage: string } }).meta.stage);

beforeEach(() => {
  vi.clearAllMocks();
  fx.gp.metadata = {}; fx.decision = 'allow';
  fx.members = [{ address: 'dev', name: 'dev' }]; fx.memberReads = 0;
  fx.bindings = [{ agentId: 'dev', targetKind: 'group-project', targetId: 'g' }];
  fx.listeners.clear(); fx.runtimes.clear(); fx.inputs = [];
  fx.afterOpen = undefined; fx.spawnOutcome = { runtime: 'chat', resumed: true };
  fx.reserveWake.mockResolvedValue(true); fx.releaseWake.mockResolvedValue(true);
  fx.spawnAgent.mockImplementation(async (params: {
    agentId: string; mission?: string; beforeCreate?: (rt: unknown) => void; beforeInput?: () => void; onOutcome?: (o: unknown) => void;
  }) => {
    const runtime = fakeRuntime();
    fx.runtimes.set(params.agentId, runtime); // registerChatRuntime before start
    try {
      params.beforeCreate?.(runtime);
      runtime.open = true; // the saved provider session opened, resume honored
      await fx.afterOpen?.();
      if (params.mission) {
        params.beforeInput?.();
        if (fx.runtimes.get(params.agentId) !== runtime) throw new Error('The chat runtime changed before initial input.');
        fx.inputs.push(params.mission);
      }
      params.onOutcome?.(fx.spawnOutcome);
    } catch (error) {
      if (fx.runtimes.get(params.agentId) === runtime) fx.runtimes.delete(params.agentId);
      throw error;
    }
  });
});

describe('group-post wake through wake_agent (#5115)', () => {
  it('delivers the first input of an urgent inbox post with an explicit mention to a sleeping member with a resumable session', async () => {
    expect(await wakeForMention()).toBe(true);
    expect(fx.spawnAgent).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'dev', resume: true, sessionId: 'saved-session' }));
    expect(fx.inputs).toEqual(['[URGENT] @dev please look at the build']);
    expect(fx.releaseWake).not.toHaveBeenCalled();
    expect(fx.listeners.size).toBe(0);
  });

  it('keeps a safe correlation id through post accepted, wake admitted, provider opened and first input accepted', async () => {
    expect(await wakeForMention()).toBe(true);
    expect(stages()).toEqual(['post_accepted', 'wake_admitted', 'provider_opened', 'first_input_accepted']);
    const metas = fx.appLog.mock.calls.filter((c) => c[0] === 'core:group-project').map((c) => (c[3] as { meta: Record<string, unknown> }).meta);
    const ids = new Set(metas.map((m) => m.wakeId));
    expect(ids.size).toBe(1);
    expect([...ids][0]).toMatch(/^gpw_/);
    for (const meta of metas) expect(meta).toMatchObject({ groupProjectId: 'g', agentId: 'dev', postIds: ['post-1'] });
    expect(JSON.stringify(fx.appLog.mock.calls)).not.toContain('please look at the build');
  });

  it('a board post during the wake does not refuse it', async () => {
    fx.afterOpen = () => emit('board');
    expect(await wakeForMention()).toBe(true);
  });

  it('a record change that still admits the wake delivers once its recheck finished', async () => {
    fx.afterOpen = () => emitAndSettle('record');
    expect(await wakeForMention()).toBe(true);
  });

  describe('a genuine change after scheduling still blocks the first input', () => {
    const refusedBeforeInput = async () => {
      expect(await wakeForMention()).toBe(false);
      expect(fx.spawnAgent).toHaveBeenCalledOnce();
      expect(fx.inputs).toEqual([]);
    };

    it('membership removed (group event)', async () => {
      fx.afterOpen = () => { fx.members = []; fx.bindings = []; emit('membership'); };
      await refusedBeforeInput();
    });
    it('membership removed (connection removed, no group event yet)', async () => {
      fx.afterOpen = () => { fx.bindings = []; };
      await refusedBeforeInput();
    });
    it('membership removed and its recheck already finished', async () => {
      fx.afterOpen = () => { fx.members = []; return emitAndSettle('membership'); };
      await refusedBeforeInput();
    });
    it.each(['wake', 'deliver'])('the group project %s grant turned off', async (grant) => {
      fx.afterOpen = () => { fx.gp.metadata[grant] = 'off'; emit('record'); };
      await refusedBeforeInput();
    });
    it.each(['wake', 'deliver'])('the group project %s grant turned off and its recheck already finished', async (grant) => {
      fx.afterOpen = () => { fx.gp.metadata[grant] = 'off'; return emitAndSettle('record'); };
      await refusedBeforeInput();
    });
    it('the group project was deleted', async () => {
      fx.afterOpen = () => emit('deleted');
      await refusedBeforeInput();
    });
    it('an independently started turn replaced the runtime', async () => {
      fx.afterOpen = () => { fx.runtimes.set('dev', fakeRuntime(true)); };
      await refusedBeforeInput();
    });
    it('wake policy now holds a remote sender (wakeHoldReason)', async () => {
      fx.afterOpen = () => { fx.decision = 'ask'; };
      expect(await wakeForMention('sender@remote')).toBe(false);
      expect(fx.inputs).toEqual([]);
    });
  });

  it('a refusal says the group project wake was refused, not that a connection was revoked', async () => {
    fx.afterOpen = () => { fx.gp.metadata.wake = 'off'; emit('record'); };
    expect(await wakeForMention()).toBe(false);
    const failed = fx.broadcast.mock.calls.find((c) => c[0] === 'agent:agent-wake-failed');
    expect(failed?.[2]).toMatch(/group project wake was refused before its first input/);
    expect(failed?.[2]).not.toMatch(/connection was revoked/);
  });

  it('returns the reservation of a wake its own admission refused before input, and holds the notice', async () => {
    fx.afterOpen = () => { fx.bindings = []; };
    expect(await wakeForMention()).toBe(false);
    const reservedAt = fx.reserveWake.mock.calls[0][1];
    expect(fx.releaseWake).toHaveBeenCalledExactlyOnceWith('dev', reservedAt);
    expect(stages()).toContain('held');
    expect(fx.spawnAgent).toHaveBeenCalledOnce();
  });

  it('keeps the reservation when the start itself failed, so a failing provider is not retried without limit', async () => {
    fx.spawnAgent.mockImplementationOnce(async (params: { beforeCreate?: (rt: unknown) => void; onOutcome?: (o: unknown) => void }) => {
      params.beforeCreate?.(fakeRuntime());
      params.onOutcome?.({ runtime: 'not_started', notStarted: 'start_failed', failure: 'provider exited' });
    });
    expect(await wakeForMention()).toBe(false);
    expect(fx.releaseWake).not.toHaveBeenCalled();
    expect(fx.spawnAgent).toHaveBeenCalledOnce();
  });
});
