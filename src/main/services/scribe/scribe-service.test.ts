import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionInput } from '../../../shared/actions';
import type { ScribeRun, ScribeStart } from '../../../shared/scribe';
import type { DurableAgentConfig } from '../../../shared/types';

type Named = ActionInput & { name: string };

// The service over in-memory rows and actions. What a Scribe may read is scribe-watch.test.ts;
// the actions engine itself, with a Scribe that hangs, is in actions/index.test.ts.
const h = vi.hoisted(() => ({
  rows: [] as unknown[],
  actions: new Map<string, unknown>(),
  actionsReady: true,
  refuse: new Map<string, string>(),
  enabled: true,
  running: new Set<string>(),
  spawning: new Set<string>(),
  disposeFails: false,
  identity: { fingerprint: 'AA:BB' } as { fingerprint: string } | null,
  /** What happened, in order. */
  did: [] as string[],
  links: vi.fn(),
  rebuild: vi.fn(async () => {}),
  register: vi.fn(),
  start: vi.fn(),
  log: vi.fn(),
  broadcast: vi.fn(),
  oldEnded: vi.fn(async () => {}),
}));

const rows = () => h.rows as DurableAgentConfig[];
vi.mock('../actions', () => ({
  actionsReady: () => h.actionsReady,
  dispatcherActionNames: (prefix: string) => [...h.actions.keys()].filter((name) => name.startsWith(prefix)),
  setDispatcherActions: (prefix: string, wanted: Named[]) => {
    h.did.push(wanted.length ? 'set actions' : 'remove actions');
    for (const name of [...h.actions.keys()]) if (name.startsWith(prefix)) h.actions.delete(name);
    const refused = new Map<string, string>();
    for (const action of wanted) {
      const reason = h.refuse.get(action.name);
      if (reason) refused.set(action.name, reason);
      else h.actions.set(action.name, action);
    }
    return refused;
  },
}));
vi.mock('../agent-config', () => ({
  setHelperStartFields: async (_store: string, id: string, { scribeRun, guard }: { scribeRun: ScribeRun; guard: { parentAgentId?: string } }) => {
    const row = rows().find((r) => r.id === id);
    if (!row || row.parentAgentId !== guard.parentAgentId) return false;
    row.scribeRun = scribeRun;
    return true;
  },
  disposeHelper: async (_store: string, id: string) => {
    if (h.disposeFails) return { ok: false, message: 'busy' };
    h.did.push('dispose');
    h.rows = rows().filter((r) => r.id !== id);
    return { ok: true };
  },
}));
vi.mock('../agent-system', () => ({
  isAgentRunning: (id: string) => h.running.has(id),
  killAgent: async (id: string) => { h.did.push('kill'); h.running.delete(id); },
}));
vi.mock('../agent-grants-service', () => ({}));
vi.mock('../project-store', () => ({}));
vi.mock('../annex-identity', () => ({ getIdentity: () => h.identity }));
vi.mock('../app-event-sources', () => ({ settleAgentDiffs: async () => {} }));
vi.mock('../connection-grants', async () => {
  const { parseAgentAddress } = await vi.importActual<typeof import('../../../shared/agent-address')>('../../../shared/agent-address');
  return {
    connectionEnd: (id: string) => {
      const { agentId, machine } = parseAgentAddress(id);
      return { agentId, ...(machine && { machineId: machine }) };
    },
    forgetConnectionAgent: async () => { h.did.push('forget connections'); },
  };
});
vi.mock('../connection-grants-store', () => ({ updateAgentNetworkLinks: h.links }));
vi.mock('../dispatcher/dispatcher-paths', () => ({ getDispatcherHelpersPath: () => '/helpers' }));
vi.mock('../dispatcher/dispatcher-service', () => ({ dispatcherDisplayName: () => 'Rosie', getDispatcherAgentId: () => 'disp' }));
vi.mock('../helper-activity', () => ({ isHelperSpawning: (id: string) => h.spawning.has(id) }));
vi.mock('../log-service', () => ({ appLog: h.log }));
vi.mock('../persisted-bindings', () => ({
  bindingSignature: (binding: object) => JSON.stringify(binding),
  rebuildPersistedBindings: h.rebuild,
  registerPersistedBindingSource: h.register,
}));
vi.mock('../../util/ipc-broadcast', () => ({ broadcastToAllWindows: h.broadcast }));
vi.mock('./scribe-notes', () => ({ existingScribeNotes: async (id: string) => (id === 's1' ? '/notes/s1.md' : null) }));
vi.mock('./scribe-settings', () => ({ isScribeEnabled: () => h.enabled, setScribeEnabled: async (on: boolean) => { h.enabled = on; } }));
vi.mock('./scribe-upgrade', () => ({ endOldScribes: h.oldEnded }));
vi.mock('./scribe-watch', async (original) => {
  const { isLiveScribe, SCRIBE_READ_TOOLS } = await original<typeof import('./scribe-watch')>();
  return {
    isLiveScribe, SCRIBE_READ_TOOLS,
    scribeBindingSource: { id: 'scribes' },
    storedScribes: async () => rows().filter((row) => row.scribe && !row.disposedAt).map((row) => structuredClone(row)),
    scribeBindings: async () => rows().filter((row) => isLiveScribe(row)).flatMap((row) => row.scribeRun!.agentIds.map((targetId) => ({ agentId: row.id, targetId }))),
  };
});
vi.mock('../helper-routing', () => ({ readHelperAuto: async () => ({ effective: true }) }));
vi.mock('../clubhouse-mcp/tools/helper-tools', () => ({ startHelperWith: h.start }));

import {
  abandonScribe, armScribe, extendScribe, listScribes, scribeInstructions, scribeOverview, startScribe, startScribes, stopScribe, switchScribes, updateScribe,
} from './scribe-service';

const MINUTE = 60_000;
const NOW = Date.parse('2026-12-23T10:00:00Z');
const REMOTE = `far@${'cc'.repeat(32)}`;
const run = (over: Partial<ScribeRun> = {}): ScribeRun => ({
  title: 'Night', brief: 'Look for stalls', agentIds: ['lead'], projectIds: [], remoteAgents: [], wakeMinutes: 30, startedAt: NOW, endsAt: NOW + 60 * MINUTE, ...over,
});
function addScribe(id: string, over: Partial<ScribeRun> = {}, row: Partial<DurableAgentConfig> = {}): void {
  rows().push({ id, name: `scribe-${id}`, parentAgentId: 'disp', controllerHelper: true, scribe: true, scribeRun: run(over), ...row } as DurableAgentConfig);
  h.running.add(id);
}
const action = (name: string) => h.actions.get(name) as Named;
const ids = () => rows().map(({ id }) => id);
const settle = () => vi.advanceTimersByTimeAsync(0);
let stopService: (() => void) | undefined;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  Object.assign(h, { rows: [], actionsReady: true, enabled: true, disposeFails: false, identity: { fingerprint: 'AA:BB' }, did: [] });
  for (const set of [h.actions, h.refuse, h.running, h.spawning]) set.clear();
  h.links.mockResolvedValue(undefined);
  h.register.mockReturnValue(vi.fn());
  h.start.mockResolvedValue({ content: [] });
  // The next check outlives a test, so take it back as a quit does.
  startScribes()();
  await settle();
  for (const fn of [h.links, h.rebuild, h.register, h.start, h.log, h.broadcast, h.oldEnded]) fn.mockClear();
});
afterEach(() => { stopService?.(); stopService = undefined; vi.useRealTimers(); });

/** Clubhouse starts, with these Scribes on disk. */
async function boot(): Promise<void> {
  stopService = startScribes();
  await settle();
}

describe('starting a Scribe', () => {
  const start: ScribeStart = { title: 'Night — Watch!', brief: 'Look for stalls', agentIds: ['lead'], projectIds: [], remoteAgents: [], wakeMinutes: 30, durationMinutes: 60 };

  it('uses the ordinary helper start, as an easy task on whichever CLI Auto picks', async () => {
    await startScribe('disp', start);
    expect(h.start).toHaveBeenCalledWith('disp', { name: 'scribe-night-watch', task: scribeInstructions(start), difficulty: 'easy', cli: 'auto', scribe: start });
    await startScribe('disp', { ...start, title: '!!!' }, 'codex-cli');
    expect(h.start).toHaveBeenLastCalledWith('disp', expect.objectContaining({ name: 'scribe-notes', cli: 'codex-cli' }));
  });

  it('is refused while Scribes are off or actions aren\'t ready', async () => {
    h.enabled = false;
    await expect(startScribe('disp', start)).rejects.toThrow('turned off in Settings');
    Object.assign(h, { enabled: true, actionsReady: false });
    await expect(startScribe('disp', start)).rejects.toThrow('still starting');
    expect(h.start).not.toHaveBeenCalled();
  });

  it('gives it its connections, a wake that repeats its instructions, and alerts that tell the Dispatcher', async () => {
    addScribe('s1', { projectIds: ['p1'], stallMinutes: 20 });
    expect(await armScribe('s1')).toEqual([]);
    const endsAt = NOW + 60 * MINUTE;
    expect(action('Scribe s1 wake')).toMatchObject({
      trigger: { kind: 'schedule', cron: '*/30 * * * *', missed: 'skip' }, overlap: 'skip', endsAt,
      steps: [{ kind: 'message', agentId: 's1', text: expect.stringContaining('What to watch for: Look for stalls'), latestOnly: true }],
    });
    expect(action('Scribe s1 stall lead')).toMatchObject({
      trigger: { kind: 'event', event: 'agent.no_progress', source: { kind: 'agent', agentId: 'lead' }, delayMinutes: 20 }, endsAt,
      steps: [{ kind: 'message', agentId: 'disp' }],
    });
    expect(action('Scribe s1 stall p1')).toMatchObject({ trigger: { source: { kind: 'project', projectId: 'p1' } } });
    expect(h.actions.size).toBe(3);
    expect(h.rebuild).toHaveBeenCalled();
  });

  it.each([[5, '*/5 * * * *'], [60, '0 * * * *'], [240, '0 */4 * * *']] as const)('wakes it every %i minutes', async (wakeMinutes, cron) => {
    addScribe('s1', { wakeMinutes });
    await armScribe('s1');
    expect(action('Scribe s1 wake').trigger).toMatchObject({ cron });
    expect(h.actions.size).toBe(1);
  });

  it('connects it to agents on paired computers with only the read tools on', async () => {
    addScribe('s1', { agentIds: [], remoteAgents: [REMOTE], stallMinutes: 20 });
    await armScribe('s1');
    const [pairs, owner, kind, off] = h.links.mock.calls[0];
    expect(pairs).toEqual([{ from: { agentId: 's1' }, to: { agentId: 'far', machineId: 'cc'.repeat(32) } }]);
    expect(owner).toEqual({ agentId: 'disp', machineId: 'aa:bb', name: 'Rosie' });
    expect(kind).toBe('add');
    expect([...off[0]].sort()).toEqual(['clear_agent', 'compact_agent', 'send_file', 'send_message', 'wake_agent']);
    // A paired computer reports waiting, not missing progress.
    expect(action('Scribe s1 stall far@cccccccc')).toMatchObject({ trigger: { event: 'agent.waiting', source: { agentId: REMOTE } } });
  });

  it('says which alert could not be set, but doesn\'t run without a wake', async () => {
    addScribe('s1', { stallMinutes: 20 });
    h.refuse.set('Scribe s1 stall lead', 'No permission.');
    expect(await armScribe('s1')).toEqual(['No stall alert for lead: No permission.']);
    h.refuse.set('Scribe s1 wake', 'Too many actions.');
    await expect(armScribe('s1')).rejects.toThrow('could not be woken on a schedule. Too many actions.');
  });

  it('is refused past 10 at once, when it was removed meanwhile, and without an identity to reach other computers', async () => {
    for (let i = 1; i <= 10; i++) addScribe(`s${i}`);
    await expect(armScribe('s10')).resolves.toEqual([]);
    addScribe('s11');
    await expect(armScribe('s11')).rejects.toThrow('at most 10 Scribes');
    await expect(armScribe('gone')).rejects.toThrow('removed while it was starting');
    h.rows = [];
    h.identity = null;
    addScribe('s1', { remoteAgents: [REMOTE] });
    await expect(armScribe('s1')).rejects.toThrow('no Annex identity');
    expect(h.links).not.toHaveBeenCalled();
  });

  it('leaves nothing of one that could not start', async () => {
    addScribe('s1');
    await armScribe('s1');
    await abandonScribe('s1');
    expect(ids()).toEqual([]);
    expect(h.actions.size).toBe(0);
  });
});

describe('the end of a Scribe', () => {
  it('comes at its end time: its actions and connections go first, then the agent', async () => {
    addScribe('s1', { stallMinutes: 20 });
    addScribe('s2', { endsAt: NOW + 600 * MINUTE });
    await armScribe('s1');
    await armScribe('s2');
    await boot();
    h.did = [];
    await vi.advanceTimersByTimeAsync(60 * MINUTE - 1);
    expect(ids()).toEqual(['s1', 's2']);
    await vi.advanceTimersByTimeAsync(1);
    expect(ids()).toEqual(['s2']);
    expect(h.did).toEqual(['remove actions', 'forget connections', 'kill', 'dispose']);
    expect([...h.actions.keys()]).toEqual(['Scribe s2 wake']);
    expect(h.log).toHaveBeenCalledWith('core:scribe', 'info', 'A Scribe ended', { meta: { scribeId: 's1', why: 'time is up' } });
    expect(h.broadcast).toHaveBeenCalledWith('scribe:changed');
  });

  it('comes at once when it is stopped, by its own Dispatcher or in Settings', async () => {
    addScribe('s1');
    addScribe('s2');
    await expect(stopScribe('s1', 'someone')).rejects.toThrow('No running Scribe');
    expect(await stopScribe('s1', 'disp')).toEqual({ removed: true });
    expect(await stopScribe('s2')).toEqual({ removed: true });
    expect(ids()).toEqual([]);
    await expect(stopScribe('s1', 'disp')).rejects.toThrow('No running Scribe');
  });

  it('takes its actions and time away even when the agent can\'t be removed, and tries again every minute', async () => {
    addScribe('s1');
    await armScribe('s1');
    h.disposeFails = true;
    expect(await stopScribe('s1', 'disp')).toEqual({ removed: false });
    expect(h.actions.size).toBe(0);
    expect(rows()[0].scribeRun!.endsAt).toBeLessThanOrEqual(Date.now());
    expect(await listScribes()).toEqual([]);
    h.disposeFails = false;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(ids()).toEqual([]);
  });

  it('waits for an agent that is just starting, and ends it then', async () => {
    addScribe('s1');
    h.spawning.add('s1');
    expect(await stopScribe('s1', 'disp')).toEqual({ removed: false });
    expect(ids()).toEqual(['s1']);
    h.spawning.clear();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(ids()).toEqual([]);
  });

  it('comes for all of them when Scribes are turned off, and none starts until they are on again', async () => {
    addScribe('s1');
    addScribe('s2');
    await switchScribes(false);
    expect(ids()).toEqual([]);
    addScribe('s3');
    await expect(armScribe('s3')).rejects.toThrow('turned off in Settings');
    await expect(updateScribe('disp', 's3', { title: 'x' })).rejects.toThrow('turned off in Settings');
  });
});

describe('changing a Scribe', () => {
  it('saves the change and sets its actions again', async () => {
    addScribe('s1');
    const { scribe, notes } = await updateScribe('disp', 's1', { brief: 'Look for loops', stallMinutes: 5, agentIds: ['dev'] });
    expect(scribe).toMatchObject({ scribeId: 's1', brief: 'Look for loops', agentIds: ['dev'], endsAt: '2026-12-23T11:00:00.000Z' });
    expect(notes).toEqual([]);
    expect(rows()[0].scribeRun).toMatchObject({ brief: 'Look for loops', stallMinutes: 5, agentIds: ['dev'], title: 'Night' });
    expect([...h.actions.keys()].sort()).toEqual(['Scribe s1 stall dev', 'Scribe s1 wake']);
    expect(JSON.stringify(action('Scribe s1 wake').steps)).toContain('Look for loops');
  });

  it('is only for its own Dispatcher, and must leave it something to watch', async () => {
    addScribe('s1');
    await expect(updateScribe('someone', 's1', { title: 'x' })).rejects.toThrow('No running Scribe');
    await expect(extendScribe('someone', 's1', 5)).rejects.toThrow('No running Scribe');
    await expect(updateScribe('disp', 's1', { agentIds: [] })).rejects.toThrow('at least one agent or project');
    expect(rows()[0].scribeRun).toEqual(run());
  });

  it('disconnects a paired computer\'s agent it stops watching before it connects a new one', async () => {
    const other = `new@${'dd'.repeat(32)}`;
    addScribe('s1', { remoteAgents: [REMOTE] });
    await updateScribe('disp', 's1', { remoteAgents: [other] });
    expect(h.links.mock.calls.map(([pairs, , kind]) => [kind, pairs[0].to.agentId])).toEqual([['remove', 'far'], ['add', 'new']]);
  });

  it('is not saved when a new agent on a paired computer can\'t be connected', async () => {
    addScribe('s1');
    h.links.mockRejectedValue(new Error('not paired'));
    await expect(updateScribe('disp', 's1', { remoteAgents: [REMOTE] })).rejects.toThrow('not paired');
    expect(rows()[0].scribeRun).toEqual(run());
  });

  it('gives more time, at most 7 days from now, and both of two changes in a row count', async () => {
    addScribe('s1');
    await boot();
    await Promise.all([extendScribe('disp', 's1', 30), extendScribe('disp', 's1', 30)]);
    expect(rows()[0].scribeRun!.endsAt).toBe(NOW + 120 * MINUTE);
    expect(action('Scribe s1 wake').endsAt).toBe(NOW + 120 * MINUTE);
    await vi.advanceTimersByTimeAsync(119 * MINUTE);
    expect(ids()).toEqual(['s1']);
    const { scribe } = await extendScribe('disp', 's1', 7 * 24 * 60);
    expect(Date.parse(scribe.endsAt)).toBe(Date.now() + 7 * 24 * 60 * MINUTE);
  });
});

describe('when Clubhouse starts', () => {
  it('goes on with a Scribe that has time left, and ends one whose time passed meanwhile', async () => {
    addScribe('s1', { stallMinutes: 20 });
    addScribe('s2', { endsAt: NOW - 1 });
    h.running.clear();
    h.actions.set('Scribe s2 wake', {});
    h.actions.set('Scribe durable_gone wake', {});
    await boot();
    expect(ids()).toEqual(['s1']);
    // Its actions are put back if they were lost; those of Scribes that are gone are removed.
    expect([...h.actions.keys()].sort()).toEqual(['Scribe s1 stall lead', 'Scribe s1 wake']);
    expect(h.register).toHaveBeenCalledWith({ id: 'scribes' });
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(ids()).toEqual([]);
    expect(h.actions.size).toBe(0);
  });

  it('ends what the first version left before anything else, and its helpers with it', async () => {
    addScribe('old', {}, { scribeRun: undefined });
    await boot();
    expect(h.oldEnded).toHaveBeenCalledTimes(1);
    expect(ids()).toEqual([]);
    expect(h.log).toHaveBeenCalledWith('core:scribe', 'info', 'A Scribe ended', { meta: { scribeId: 'old', why: 'left from an earlier version' } });
  });

  it('leaves one alone that is still being created', async () => {
    addScribe('s1', { endsAt: NOW - 1 }, { creation: { state: 'creating', startedAt: '' } as DurableAgentConfig['creation'] });
    await boot();
    expect(ids()).toEqual(['s1']);
  });

  it('doesn\'t bring back an action a person deleted while it runs', async () => {
    addScribe('s1', { stallMinutes: 20 });
    await boot();
    h.actions.delete('Scribe s1 stall lead');
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect([...h.actions.keys()]).toEqual(['Scribe s1 wake']);
  });

  it('leaves a person\'s own action alone, whatever its name', async () => {
    h.actions.set('Scribe weekly wake', {});
    h.actions.set('Scribe the minutes', {});
    await boot();
    expect(h.actions.size).toBe(2);
  });

  it('follows what may be watched every minute, and does nothing more once stopped', async () => {
    addScribe('s1');
    await boot();
    const before = h.rebuild.mock.calls.length;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(h.rebuild).toHaveBeenCalledTimes(before);
    rows()[0].scribeRun!.agentIds = ['dev'];
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(h.rebuild).toHaveBeenCalledTimes(before + 1);
    stopService!();
    stopService = undefined;
    await vi.advanceTimersByTimeAsync(120 * MINUTE);
    expect(ids()).toEqual(['s1']);
  });
});

describe('what is shown', () => {
  it('lists running Scribes with their notes, for the Dispatcher and for Settings', async () => {
    addScribe('s1');
    addScribe('s2', { title: 'Day' });
    addScribe('ended', { endsAt: NOW - 1 });
    expect(await listScribes()).toEqual([
      expect.objectContaining({ scribeId: 's1', title: 'Night', agentIds: ['lead'], endsAt: '2026-12-23T11:00:00.000Z', notesFile: '/notes/s1.md' }),
      expect.objectContaining({ scribeId: 's2', notesFile: null }),
    ]);
    expect(await scribeOverview()).toEqual({ enabled: true, scribes: [
      { id: 's1', title: 'Night', endsAt: NOW + 60 * MINUTE, hasNotes: true },
      { id: 's2', title: 'Day', endsAt: NOW + 60 * MINUTE, hasNotes: false },
    ] });
  });
});
