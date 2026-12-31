import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig, WorktreeStatus } from '../../../shared/types';
import type { ChatEvent } from '../../../shared/chat';
import type { AppEvent } from '../app-event-bus';

vi.mock('../log-service', () => ({ appLog: vi.fn() }));
// The real delivery and owner chain are covered in owner-delivery and helper-question-tools tests.
vi.mock('./owner-delivery', () => ({ deliverToOwner: vi.fn(), resolveHelperOwner: vi.fn() }));
// Anything that could act on an agent: none of it may be called.
const acts = vi.hoisted(() => ({ kill: vi.fn(), dispose: vi.fn(), remove: vi.fn(), respond: vi.fn() }));
vi.mock('../agent-system', () => ({ killAgent: acts.kill, sleepAgent: acts.kill }));
vi.mock('../agent-runtime', () => ({ getAgentRuntime: () => ({ isRunning: () => true, getState: () => 'idle', respondPermission: acts.respond }) }));

import {
  FINISHED_TAP_MS, SILENT_TAP_MS, TAP_BACKOFF_MS, TAP_REPEAT_MS, WAITING_TAP_MS,
  _setTapWatcherDepsForTesting, handleAppEvent, handleChatEvent, helperOwnershipStatus, helperTask, stopHelperTapWatcher, tapGap,
} from './helper-tap-watcher';
import { REROUTE_PROMPT_WINDOW_MS, _clearRerouteNotesForTesting, noteRerouteOnWake, rerouteOnWake } from './reroute-wake-notes';

const MIN = 60_000;
const helperConfig: DurableAgentConfig = {
  id: 'h1', name: 'Fixer', color: 'indigo', createdAt: '2026-12-01T00:00:00.000Z', parentAgentId: 'orch',
};

let config: DurableAgentConfig | null;
let live: string | null;
let routedOpen: boolean;
let worktree: WorktreeStatus | null;
let delivered: Array<{ ownerId: string; text: string }>;
let watched: Set<string>;

function ev(input: Record<string, unknown>): AppEvent {
  return { at: Date.now(), ...input } as AppEvent;
}

/** Let the async check (reads, delivery) finish after a timer fires. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  await settle();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-07T10:00:00Z'));
  config = { ...helperConfig };
  live = 'running';
  routedOpen = false;
  worktree = null;
  delivered = [];
  watched = new Set(['h1']);
  _setTapWatcherDepsForTesting({
    now: () => Date.now(),
    readHelper: async () => config,
    resolveOwner: async () => ({ ownerId: 'orch', ownerName: 'Orch' }),
    deliver: async (ownerId, text) => { delivered.push({ ownerId, text }); return 'delivered'; },
    liveState: () => live,
    hasOpenRoutedQuestion: () => routedOpen,
    worktreeStatus: async () => worktree,
    isWatchedHelper: (id) => watched.has(id),
  });
});

afterEach(() => {
  stopHelperTapWatcher();
  _clearRerouteNotesForTesting();
  _setTapWatcherDepsForTesting(null);
  vi.useRealTimers();
});

describe('thresholds and backoff', () => {
  it('backs off 5, 15, 45 min after the first tap, then every 2 h', () => {
    expect(TAP_BACKOFF_MS).toEqual([5 * MIN, 15 * MIN, 45 * MIN]);
    expect(TAP_REPEAT_MS).toBe(120 * MIN);
    expect([1, 2, 3, 4, 9].map(tapGap)).toEqual([5 * MIN, 15 * MIN, 45 * MIN, 120 * MIN, 120 * MIN]);
    expect([WAITING_TAP_MS, SILENT_TAP_MS, FINISHED_TAP_MS]).toEqual([5 * MIN, 15 * MIN, 10 * MIN]);
  });

  it('taps once a permission prompt has waited 5 min, then on the backoff, and never answers it', async () => {
    live = 'waiting_permission';
    handleAppEvent(ev({ type: 'agent.waiting', agentId: 'h1', via: 'chat', reason: 'permission' }));
    await advance(WAITING_TAP_MS - 1);
    expect(delivered).toEqual([]);
    await advance(1);
    expect(delivered).toHaveLength(1);
    expect(delivered[0].ownerId).toBe('orch');
    expect(delivered[0].text).toContain('Shoulder tap: your helper Fixer (h1) has been waiting on a permission prompt for 5 min');
    expect(delivered[0].text).toContain('Only a person can answer a permission prompt');
    expect(delivered[0].text).toMatch(/redirect .* send_message/);
    expect(delivered[0].text).toContain('hand_off and dispose_helper');

    // Backoff: +5, +15, +45, then every 2 h; no tap in between.
    for (const [gap, count] of [[5, 2], [15, 3], [45, 4], [120, 5], [120, 6]] as const) {
      await advance(gap * MIN - 1);
      expect(delivered).toHaveLength(count - 1);
      await advance(1);
      expect(delivered).toHaveLength(count);
    }
    expect(acts.respond).not.toHaveBeenCalled();
    expect(acts.kill).not.toHaveBeenCalled();
  });

  it('starts over when the state changes', async () => {
    live = 'waiting_permission';
    handleAppEvent(ev({ type: 'agent.waiting', agentId: 'h1', via: 'chat', reason: 'permission' }));
    await advance(WAITING_TAP_MS);
    expect(delivered).toHaveLength(1);
    // The person answered it: working again, so the next tap is a silence one 15 min later.
    live = 'running';
    handleChatEvent({ type: 'permission_resolved', agentId: 'h1', ts: Date.now(), data: { requestId: 'p', optionId: 'a', decision: 'allow', by: 'user' } } as unknown as ChatEvent);
    await advance(5 * MIN);
    expect(delivered).toHaveLength(1);
    await advance(SILENT_TAP_MS - 5 * MIN);
    expect(delivered).toHaveLength(2);
    expect(delivered[1].text).toContain('running for 15 min with no output');
  });

  it.each(['permission', 'question'])('keeps waiting on an open %s when another request is denied automatically', async (reason) => {
    live = reason === 'permission' ? 'waiting_permission' : 'waiting_input';
    handleAppEvent(ev({ type: 'agent.waiting', agentId: 'h1', via: 'chat', reason }));
    await advance(2 * MIN);
    handleChatEvent({ type: 'permission_resolved', agentId: 'h1', ts: Date.now(), data: { requestId: 'hidden', optionId: 'deny', decision: 'deny', by: 'mode', unattendedAutoDeny: true } } as unknown as ChatEvent);
    expect(helperOwnershipStatus('h1', true).state).toBe(reason === 'permission' ? 'waiting_permission' : 'waiting_owner');
    // The wait's own clock runs on.
    await advance(WAITING_TAP_MS - 2 * MIN);
    expect(delivered).toHaveLength(1);
  });

  it('taps about a question routed to its owner after 5 min, naming answer_helper_question and escalate', async () => {
    live = 'running';
    routedOpen = true;
    handleAppEvent(ev({ type: 'agent.waiting', agentId: 'h1', via: 'chat', reason: 'question' }));
    await advance(WAITING_TAP_MS);
    expect(delivered).toHaveLength(1);
    expect(delivered[0].text).toContain('waiting on a question for 5 min');
    expect(delivered[0].text).toContain('answer_helper_question');
    expect(delivered[0].text).toContain('escalate: true');
    expect(helperOwnershipStatus('h1', true)).toMatchObject({ state: 'waiting_owner', taps: 1 });
  });

  it('does not tap when the wait ended before the check', async () => {
    live = 'waiting_permission';
    handleAppEvent(ev({ type: 'agent.waiting', agentId: 'h1', via: 'chat', reason: 'permission' }));
    live = 'running';
    await advance(WAITING_TAP_MS);
    expect(delivered).toEqual([]);
  });
});

describe('a helper with no output', () => {
  it('taps after 15 min of silence, and output resets the clock and the backoff', async () => {
    handleAppEvent(ev({ type: 'turn.started', agentId: 'h1', via: 'chat' }));
    await advance(10 * MIN);
    handleChatEvent({ type: 'message_chunk', agentId: 'h1', ts: Date.now() } as unknown as ChatEvent);
    await advance(10 * MIN);
    expect(delivered).toEqual([]);
    await advance(5 * MIN);
    expect(delivered).toHaveLength(1);
    expect(helperOwnershipStatus('h1', true).state).toBe('stuck');
    handleChatEvent({ type: 'message_chunk', agentId: 'h1', ts: Date.now() } as unknown as ChatEvent);
    expect(helperOwnershipStatus('h1', true)).toMatchObject({ state: 'working', taps: 0 });
    await advance(SILENT_TAP_MS - 1);
    expect(delivered).toHaveLength(1);
    await advance(1);
    expect(delivered).toHaveLength(2);
  });
});

describe('a finished helper', () => {
  it('taps 10 min after helper.finished without a hand_off, and stops once it is handed off', async () => {
    handleAppEvent(ev({ type: 'turn.ended', agentId: 'h1', via: 'chat', outcome: 'completed' }));
    handleAppEvent(ev({ type: 'helper.finished', agentId: 'h1', parentAgentId: 'orch', projectPath: '/p' }));
    await advance(FINISHED_TAP_MS - 1);
    expect(delivered).toEqual([]);
    await advance(1);
    expect(delivered).toHaveLength(1);
    expect(delivered[0].text).toContain('finished 10 min ago and has no hand_off yet');
    config = { ...helperConfig, handoff: { how: 'merged', note: '', at: new Date().toISOString() } };
    await advance(TAP_BACKOFF_MS[0]);
    expect(delivered).toHaveLength(1);
  });

  it('does not tap a helper handed off before the check, or one disposed', async () => {
    handleAppEvent(ev({ type: 'helper.finished', agentId: 'h1', parentAgentId: 'orch', projectPath: '/p' }));
    config = { ...helperConfig, disposedAt: new Date().toISOString() };
    await advance(FINISHED_TAP_MS);
    expect(delivered).toEqual([]);
  });
});

describe('a helper that fell asleep', () => {
  it('taps at once when it sleeps with uncommitted or unpushed work, and never deletes, sleeps or disposes it', async () => {
    live = null;
    worktree = {
      isValid: true, branch: 'b', hasRemote: true,
      uncommittedFiles: [{ path: 'a.ts', status: 'M', staged: false }] as WorktreeStatus['uncommittedFiles'],
      unpushedCommits: [{ hash: 'x' }, { hash: 'y' }] as WorktreeStatus['unpushedCommits'],
    };
    handleAppEvent(ev({ type: 'agent.asleep', agentId: 'h1' }));
    await advance(0);
    expect(delivered).toHaveLength(1);
    expect(delivered[0].text).toContain('is asleep with 1 uncommitted file and 2 unpushed commits');
    expect(delivered[0].text).toContain('Nothing is deleted automatically');
    expect(helperOwnershipStatus('h1', false)).toMatchObject({ state: 'asleep', taps: 1 });
    expect(acts.kill).not.toHaveBeenCalled();
    expect(acts.dispose).not.toHaveBeenCalled();
    expect(acts.remove).not.toHaveBeenCalled();
  });

  it('taps for an unfinished Git operation in an otherwise clean worktree', async () => {
    live = null;
    worktree = { isValid: true, branch: 'b', hasRemote: true, uncommittedFiles: [], unpushedCommits: [], unfinished: 'rebase' };
    handleAppEvent(ev({ type: 'agent.asleep', agentId: 'h1' }));
    await advance(0);
    expect(delivered.map(({ text }) => text)).toEqual([expect.stringContaining('is asleep with an unfinished rebase.')]);
  });

  it('taps for work that is only in another Git worktree inside its folder, and names it', async () => {
    live = null;
    worktree = { isValid: true, branch: 'b', hasRemote: true, uncommittedFiles: [], unpushedCommits: [], nested: [{ path: '.clubhouse/tmp', dirty: 0, unpushed: 1 }] };
    handleAppEvent(ev({ type: 'agent.asleep', agentId: 'h1' }));
    await advance(0);
    expect(delivered.map(({ text }) => text)).toEqual([expect.stringContaining('is asleep with work in .clubhouse/tmp, a Git worktree inside its folder.')]);
  });

  it('stays quiet for a clean helper', async () => {
    live = null;
    worktree = { isValid: true, branch: 'b', hasRemote: true, uncommittedFiles: [], unpushedCommits: [] };
    handleAppEvent(ev({ type: 'agent.asleep', agentId: 'h1' }));
    await advance(5 * TAP_REPEAT_MS);
    expect(delivered).toEqual([]);
  });
});

describe('who is watched', () => {
  it('leaves project agents and the Dispatcher alone (no parent), and scribes', async () => {
    watched = new Set();
    live = 'waiting_permission';
    handleAppEvent(ev({ type: 'agent.waiting', agentId: 'proj', via: 'chat', reason: 'permission' }));
    handleAppEvent(ev({ type: 'agent.waiting', agentId: 'disp', via: 'chat', reason: 'permission' }));
    await advance(TAP_REPEAT_MS);
    expect(delivered).toEqual([]);
  });

  it('forgets a deleted helper', async () => {
    live = 'waiting_permission';
    handleAppEvent(ev({ type: 'agent.waiting', agentId: 'h1', via: 'chat', reason: 'permission' }));
    handleAppEvent(ev({ type: 'agent.deleted', agentId: 'h1', projectPath: '/p' }));
    await advance(TAP_REPEAT_MS);
    expect(delivered).toEqual([]);
  });

  it('remembers the first task it was given', () => {
    handleChatEvent({ type: 'user_message', agentId: 'h1', ts: Date.now(), data: { messageId: 'm', content: [{ type: 'text', text: 'Fix the\nflaky test' }], source: 'mcp', delivery: 'prompt' } } as unknown as ChatEvent);
    handleChatEvent({ type: 'user_message', agentId: 'h1', ts: Date.now(), data: { messageId: 'n', content: [{ type: 'text', text: 'later' }], source: 'mcp', delivery: 'prompt' } } as unknown as ChatEvent);
    expect(helperTask('h1')).toBe('Fix the flaky test');
  });
});

describe('a helper rerouted on wake (#5235)', () => {
  const DECIDED = '2026-12-07T10:00:00.000Z';
  const reroutedTo = (provider: string, decidedAt = DECIDED): DurableAgentConfig => ({
    ...helperConfig,
    orchestrator: provider as DurableAgentConfig['orchestrator'],
    routing: { mode: 'auto', reason: 'rerouted_on_wake', decidedAt } as DurableAgentConfig['routing'],
  });
  const wakeRerouted = (from = 'codex-cli', to = 'antigravity-cli') => {
    noteRerouteOnWake('h1', { from, to, decidedAt: DECIDED, at: Date.now() });
    handleAppEvent(ev({ type: 'agent.awake', agentId: 'h1' }));
  };
  const waitOnPermission = () => {
    live = 'waiting_permission';
    handleAppEvent(ev({ type: 'agent.waiting', agentId: 'h1', via: 'chat', reason: 'permission' }));
  };

  it('tells the parent at once, naming both CLIs, and only once', async () => {
    config = reroutedTo('antigravity-cli');
    wakeRerouted();
    await advance(3 * MIN);
    waitOnPermission();
    await settle();
    expect(delivered).toHaveLength(1);
    expect(delivered[0].ownerId).toBe('orch');
    expect(delivered[0].text).toContain('Your helper Fixer (h1) is waiting on a permission prompt, 3 min after it woke');
    expect(delivered[0].text).toContain('Smart routing moved it from Codex to Antigravity CLI');
    expect(delivered[0].text).toContain('start_helper with provider "codex-cli"');
    expect(rerouteOnWake('h1')).toBeUndefined();

    // Answered, then a second prompt in the same wake: no second notice.
    live = 'running';
    handleChatEvent({ type: 'permission_resolved', agentId: 'h1', ts: Date.now() } as unknown as ChatEvent);
    waitOnPermission();
    handleAppEvent(ev({ type: 'agent.waiting', agentId: 'h1', via: 'hook', reason: 'question' }));
    await settle();
    expect(delivered).toHaveLength(1);
    // The regular shoulder tap still follows on its own schedule.
    await advance(WAITING_TAP_MS);
    expect(delivered).toHaveLength(2);
    expect(delivered[1].text).toContain('Shoulder tap');
    expect(acts.respond).not.toHaveBeenCalled();
  });

  it('sends one notice when two prompts arrive together', async () => {
    config = reroutedTo('antigravity-cli');
    wakeRerouted();
    waitOnPermission();
    handleAppEvent(ev({ type: 'agent.waiting', agentId: 'h1', via: 'chat', reason: 'question' }));
    await settle();
    expect(delivered).toHaveLength(1);
  });

  it('also covers a needs-you question', async () => {
    config = reroutedTo('antigravity-cli');
    wakeRerouted();
    live = 'waiting_input';
    handleAppEvent(ev({ type: 'agent.waiting', agentId: 'h1', via: 'hook', reason: 'question' }));
    await settle();
    expect(delivered).toHaveLength(1);
    expect(delivered[0].text).toContain('is waiting for an answer');
    expect(delivered[0].text).toContain('from Codex to Antigravity CLI');
  });

  it('says nothing for a prompt after the window', async () => {
    config = reroutedTo('antigravity-cli');
    wakeRerouted();
    await advance(REROUTE_PROMPT_WINDOW_MS + 1);
    waitOnPermission();
    await settle();
    expect(delivered).toEqual([]);
    expect(rerouteOnWake('h1')).toBeUndefined();
  });

  it('says nothing for a prompt with no reroute', async () => {
    config = { ...helperConfig, orchestrator: 'antigravity-cli', routing: { mode: 'auto', reason: 'lower_pressure', decidedAt: DECIDED } as DurableAgentConfig['routing'] };
    handleAppEvent(ev({ type: 'agent.awake', agentId: 'h1' }));
    waitOnPermission();
    await settle();
    expect(delivered).toEqual([]);
  });

  it('says nothing when a later routing decision replaced the reroute', async () => {
    config = reroutedTo('antigravity-cli', '2026-12-07T10:01:00.000Z');
    wakeRerouted();
    waitOnPermission();
    await settle();
    expect(delivered).toEqual([]);
    expect(rerouteOnWake('h1')).toBeUndefined();
  });

  it('keeps no note when the CLI did not change', () => {
    noteRerouteOnWake('h1', { from: 'codex-cli', to: 'codex-cli', decidedAt: DECIDED, at: Date.now() });
    expect(rerouteOnWake('h1')).toBeUndefined();
  });

  it('ends with the rerouted run: a prompt on the next wake says nothing', async () => {
    config = reroutedTo('antigravity-cli');
    noteRerouteOnWake('h1', { from: 'codex-cli', to: 'antigravity-cli', decidedAt: DECIDED, at: Date.now() });
    // A late exit from the run before this wake does not end the note.
    handleAppEvent(ev({ type: 'agent.asleep', agentId: 'h1' }));
    expect(rerouteOnWake('h1')).toBeDefined();
    handleAppEvent(ev({ type: 'agent.awake', agentId: 'h1' }));
    // The rerouted run sleeps, and the next wake does not reroute.
    handleAppEvent(ev({ type: 'agent.asleep', agentId: 'h1' }));
    expect(rerouteOnWake('h1')).toBeUndefined();
    handleAppEvent(ev({ type: 'agent.awake', agentId: 'h1' }));
    waitOnPermission();
    await settle();
    expect(delivered).toEqual([]);
  });

  it('forgets a deleted helper\'s note', () => {
    noteRerouteOnWake('h1', { from: 'codex-cli', to: 'antigravity-cli', decidedAt: DECIDED, at: Date.now() });
    handleAppEvent(ev({ type: 'agent.deleted', agentId: 'h1', projectPath: '/p' }));
    expect(rerouteOnWake('h1')).toBeUndefined();
  });
});
