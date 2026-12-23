import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../../../test/temp-dir';

type Handler = (callerId: string, args: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text?: string }> }>;

const h = vi.hoisted(() => ({
  dir: '',
  handlers: new Map<string, unknown>(),
  known: new Map<string, { projectPath: string; name?: string; scribe?: true; quick?: true }>(),
  /** Agents and projects the Dispatcher may not read. */
  hidden: new Set<string>(),
  rows: [] as unknown[],
  start: vi.fn(),
  update: vi.fn(),
  extend: vi.fn(),
  stop: vi.fn(),
  list: vi.fn(),
  addNote: vi.fn(),
  broadcast: vi.fn(),
}));

vi.mock('electron', async (original) => {
  const actual = await original<typeof import('electron')>();
  return { ...actual, app: { ...actual.app, getPath: () => h.dir } };
});
vi.mock('../../base-dir', () => ({ getBaseDirPath: () => h.dir }));
vi.mock('../../dispatcher/dispatcher-settings', async (original) => ({
  ...await original<typeof import('../../dispatcher/dispatcher-settings')>(),
  isDispatcherEnabled: () => true,
}));
vi.mock('../../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../../../util/ipc-broadcast', async (original) => ({
  ...await original<typeof import('../../../util/ipc-broadcast')>(), broadcastToAllWindows: h.broadcast,
}));
vi.mock('../../app-event-sources', async (original) => ({
  ...await original<typeof import('../../app-event-sources')>(), knownAgents: () => h.known,
}));
vi.mock('../../project-store', async (original) => ({
  ...await original<typeof import('../../project-store')>(),
  list: async () => [{ id: 'p1', name: 'one', displayName: 'One', path: '/one' }, { id: 'p2', name: 'two', path: '/two' }],
}));
vi.mock('../../annex-agent-call-peers', async (original) => ({
  ...await original<typeof import('../../annex-agent-call-peers')>(), isNetworkComputer: (machine: string) => machine === Array(32).fill('cc').join(':'),
}));
vi.mock('../../annex-identity', async (original) => ({
  ...await original<typeof import('../../annex-identity')>(), getIdentity: () => ({ fingerprint: Array(32).fill('aa').join(':') }),
}));
vi.mock('../../scribe/scribe-notes', () => ({ MAX_NOTE_CHARS: 4000, addScribeNote: h.addNote }));
vi.mock('../../scribe/scribe-service', () => ({
  ScribeError: class extends Error {},
  startScribe: h.start, updateScribe: h.update, extendScribe: h.extend, stopScribe: h.stop, listScribes: h.list,
}));
vi.mock('../../scribe/scribe-watch', async (original) => {
  const { isLiveScribe } = await original<typeof import('../../scribe/scribe-watch')>();
  return {
    isLiveScribe,
    storedScribes: async () => h.rows,
    mayWatch: (id: string, agent: { scribe?: true; quick?: true }) => !agent.scribe && !agent.quick && !h.hidden.has(id),
    dispatcherMayRead: (_action: string, target: { projectPath?: string }) => !h.hidden.has(target.projectPath ?? ''),
  };
});
// The handlers as well as the gate in front of them: arguments are tested on the first, callers on the second.
vi.mock('../tool-registry', async (original) => {
  const actual = await original<typeof import('../tool-registry')>();
  return { ...actual, registerGlobalTool: (...args: Parameters<typeof actual.registerGlobalTool>) => {
    h.handlers.set(args[0], args[2]);
    actual.registerGlobalTool(...args);
  } };
});

import { agentRegistry } from '../../agent-registry';
import { updateAgentGrantChanges } from '../../agent-grants-store';
import { resetAllSettingsStoresForTests } from '../../settings-store';
import { setDispatcherAgent, setDispatcherChatAgent, _resetDispatcherGateForTesting } from '../dispatcher-gate';
import { setMcpCaller, _resetMcpCallGateForTesting } from '../mcp-call-gate';
import { setOrchestrationEnabled, _resetOrchestrationGateForTesting } from '../orchestration-gate';
import { callTool, getScopedToolList, _resetForTesting } from '../tool-registry';
import { registerScribeTools } from './scribe-tools';

const PROJECT = '/one';
const OTHER_MACHINE = Array(32).fill('cc').join(':');
const FOR_DISPATCHER = ['start_scribe', 'update_scribe', 'extend_scribe', 'stop_scribe', 'list_scribes'];
const START = { title: 'Night', brief: 'Look for stalls', agents: ['a1'] };
const run = (tool: string, args: Record<string, unknown>, caller = 'dispatcher') => (h.handlers.get(tool) as Handler)(caller, args);
const refusal = async (tool: string, args: Record<string, unknown>) => {
  const result = await run(tool, args);
  expect(result.isError).toBe(true);
  return result.content[0].text;
};
const scribeRow = (id: string, endsAt = Date.now() + 60_000) => ({
  id, name: id, parentAgentId: 'dispatcher', scribe: true,
  scribeRun: { title: 'Night', brief: 'x', agentIds: ['a1'], projectIds: [], remoteAgents: [], wakeMinutes: 30, startedAt: 1, endsAt },
});
const untrackAll = () => { for (const id of [...agentRegistry.getAllRegistrations().keys()]) agentRegistry.untrack(id); };

beforeEach(() => {
  h.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scribe-tools-'));
  resetAllSettingsStoresForTests();
  _resetForTesting();
  _resetMcpCallGateForTesting();
  _resetOrchestrationGateForTesting();
  _resetDispatcherGateForTesting();
  untrackAll();
  h.handlers.clear();
  h.hidden.clear();
  h.known.clear();
  h.known.set('a1', { projectPath: '/one', name: 'Lead' });
  h.known.set('a2', { projectPath: '/one', name: 'Dev' });
  h.known.set('a3', { projectPath: '/two', name: 'dev' });
  h.known.set('a4', { projectPath: '/two', name: 'Dev' });
  h.known.set('q1', { projectPath: '/one', name: 'Quick', quick: true });
  h.known.set('w1', { projectPath: '/one', name: 'Watcher', scribe: true });
  h.rows = [scribeRow('scribe'), scribeRow('ended', 1)];
  for (const fn of [h.start, h.update, h.extend, h.stop, h.list, h.addNote, h.broadcast]) fn.mockReset();
  h.start.mockResolvedValue({ content: [{ type: 'text', text: 'started' }] });
  h.update.mockResolvedValue({ scribe: {}, notes: [] });
  h.extend.mockResolvedValue({ scribe: {}, notes: [] });
  h.stop.mockResolvedValue({ removed: true });
  h.list.mockResolvedValue([]);
  registerScribeTools();

  for (const id of ['dispatcher', 'chat', 'plain', 'orchestrator', 'helper', 'scribe', 'ended']) {
    agentRegistry.register(id, { projectPath: PROJECT, orchestrator: 'claude-code', runtime: 'chat' });
    setMcpCaller(id, PROJECT, id === 'helper' ? { parentAgentId: 'dispatcher' }
      : id === 'scribe' || id === 'ended' ? { parentAgentId: 'dispatcher', scribe: true } : {});
  }
  setDispatcherAgent('dispatcher', true);
  setDispatcherChatAgent('chat', true);
  setOrchestrationEnabled('orchestrator', true, { crossProject: true });
});
afterEach(() => {
  untrackAll();
  resetAllSettingsStoresForTests();
  removeTestTempDirSync(h.dir);
});

describe('who may call the Scribe tools', () => {
  it('is only the Dispatcher for its five, and only a Scribe for notes', async () => {
    const listed = (caller: string) => getScopedToolList(caller).map(({ name }) => name).filter((name) => h.handlers.has(name)).sort();
    expect([...h.handlers.keys()].sort()).toEqual([...FOR_DISPATCHER, 'add_scribe_note'].sort());
    expect(listed('dispatcher')).toEqual([...FOR_DISPATCHER].sort());
    expect(listed('scribe')).toEqual(['add_scribe_note']);
    for (const caller of ['chat', 'plain', 'orchestrator', 'helper']) expect(listed(caller), caller).toEqual([]);
  });

  it.each(['chat', 'plain', 'orchestrator', 'helper', 'scribe', 'unknown'])('refuses the Dispatcher\'s tools to %s, listed or not', async (caller) => {
    const calls: Array<[string, Record<string, unknown>]> = [
      ['start_scribe', START], ['update_scribe', { scribeId: 'scribe', brief: 'x' }], ['extend_scribe', { scribeId: 'scribe', addMinutes: 5 }],
      ['stop_scribe', { scribeId: 'scribe' }], ['list_scribes', {}],
    ];
    for (const [tool, args] of calls) expect((await callTool(caller, tool, args)).isError, tool).toBe(true);
    for (const fn of [h.start, h.update, h.extend, h.stop, h.list]) expect(fn).not.toHaveBeenCalled();
  });

  it.each(['dispatcher', 'chat', 'plain', 'orchestrator', 'helper', 'unknown'])('refuses a note from %s', async (caller) => {
    expect((await callTool(caller, 'add_scribe_note', { text: 'hello' })).isError).toBe(true);
    expect(h.addNote).not.toHaveBeenCalled();
  });

  it('lets the Dispatcher through, until a person takes its permission away', async () => {
    expect((await callTool('dispatcher', 'list_scribes', {})).isError).toBeFalsy();
    expect((await callTool('dispatcher', 'extend_scribe', { scribeId: 'scribe', addMinutes: 5 })).isError).toBeFalsy();
    expect(h.extend).toHaveBeenCalledWith('dispatcher', 'scribe', 5);
    await updateAgentGrantChanges('dispatcher', () => ({ changes: [{ action: 'agent.observe', target: { kind: 'any' }, mode: 'off' }] }));
    expect((await callTool('dispatcher', 'stop_scribe', { scribeId: 'scribe' })).isError).toBe(true);
    expect(h.stop).not.toHaveBeenCalled();
  });
});

describe('add_scribe_note', () => {
  it('writes to the caller\'s own file, whatever else the call names', async () => {
    const args = { text: 'Lead waits for a review.' };
    expect((await callTool('scribe', 'add_scribe_note', args)).isError).toBeFalsy();
    expect(h.addNote).toHaveBeenCalledWith('scribe', 'Night', args.text);
    expect(h.broadcast).toHaveBeenCalledWith('scribe:changed');
    await run('add_scribe_note', { ...args, scribeId: 'other', file: '../../x' }, 'scribe');
    expect(h.addNote).toHaveBeenLastCalledWith('scribe', 'Night', args.text);
  });

  it('is refused once the Scribe has ended or is gone, even while its agent still runs', async () => {
    expect((await callTool('ended', 'add_scribe_note', { text: 'late' })).content[0].text).toContain('Only a running Scribe can add notes');
    h.rows = [];
    expect((await callTool('scribe', 'add_scribe_note', { text: 'late' })).isError).toBe(true);
    expect(h.addNote).not.toHaveBeenCalled();
  });

  it('says why a note was not saved', async () => {
    h.addNote.mockRejectedValue(new Error('The notes file is full.'));
    expect((await run('add_scribe_note', { text: 'x' }, 'scribe'))).toMatchObject({ isError: true, content: [{ text: 'The notes file is full.' }] });
  });
});

describe('start_scribe', () => {
  it('fills in the times it was not given, and finds agents and projects by id, name or path', async () => {
    await run('start_scribe', { ...START, title: ' Night \n shift ', agents: ['Lead', 'a1', 'a2'], projects: ['one', '/two'] });
    expect(h.start).toHaveBeenCalledWith('dispatcher', {
      title: 'Night shift', brief: 'Look for stalls', agentIds: ['a1', 'a2'], projectIds: ['p1', 'p2'], remoteAgents: [], wakeMinutes: 30, durationMinutes: 240,
    }, undefined);
    await run('start_scribe', { ...START, wakeMinutes: 5, stallMinutes: 20, durationMinutes: 60, provider: 'codex-cli' });
    expect(h.start).toHaveBeenLastCalledWith('dispatcher', expect.objectContaining({ wakeMinutes: 5, stallMinutes: 20, durationMinutes: 60 }), 'codex-cli');
  });

  it.each([
    ['nothing to watch', { agents: [] }, 'at least one'],
    ['no title', { title: ' ' }, 'title and brief are required'],
    ['a long title', { title: 'x'.repeat(81) }, 'title can have at most 80'],
    ['a long brief', { brief: 'x'.repeat(4001) }, 'brief can have at most 4000'],
    ['too many targets', { agents: Array.from({ length: 15 }, (_, i) => `x${i}`), projects: Array.from({ length: 6 }, (_, i) => `p${i}`) }, 'at most 20'],
    ['a list that is not one', { agents: 'a1' }, 'agents must be a list'],
    ['a wake a schedule can\'t repeat', { wakeMinutes: 7 }, 'wakeMinutes must be one of'],
    ['a stall time below zero', { stallMinutes: -1 }, 'stallMinutes must be a whole number'],
    ['too short a time', { durationMinutes: 4 }, 'durationMinutes must be a whole number from 5'],
    ['too long a time', { durationMinutes: 7 * 24 * 60 + 1 }, 'to 10080'],
  ])('refuses %s', async (_what, args, reason) => {
    expect(await refusal('start_scribe', { ...START, ...args })).toContain(reason);
    expect(h.start).not.toHaveBeenCalled();
  });

  it('refuses a name two agents have, and an agent that can\'t be watched', async () => {
    expect(await refusal('start_scribe', { ...START, agents: ['Dev'] })).toBe('More than one agent is named "Dev". Use an id: a2, a4.');
    for (const ref of ['nobody', 'q1', 'Watcher']) expect(await refusal('start_scribe', { ...START, agents: [ref] })).toBe(`There is no agent "${ref}" you can have watched.`);
  });

  it('refuses what the Dispatcher itself may not read, and says no more than for one that isn\'t there', async () => {
    h.hidden.add('a1').add('/two');
    expect(await refusal('start_scribe', START)).toBe('There is no agent "a1" you can have watched.');
    expect(await refusal('start_scribe', { ...START, agents: [], projects: ['p2'] })).toBe('There is no project "p2" you can have watched.');
    expect(h.start).not.toHaveBeenCalled();
  });

  it('takes agents on paired computers only from this Annex Network', async () => {
    const far = `far@${OTHER_MACHINE}`;
    await run('start_scribe', { ...START, agents: undefined, remoteAgents: [far] });
    expect(h.start).toHaveBeenCalledWith('dispatcher', expect.objectContaining({ agentIds: [], remoteAgents: [far] }), undefined);
    expect(await refusal('start_scribe', { ...START, remoteAgents: ['a1'] })).toContain('is on this computer');
    expect(await refusal('start_scribe', { ...START, remoteAgents: [`a1@${Array(32).fill('aa').join(':')}`] })).toContain('is on this computer');
    expect(await refusal('start_scribe', { ...START, remoteAgents: [`far@${Array(32).fill('dd').join(':')}`] })).toContain('not in this Annex Network');
  });
});

describe('changing and stopping', () => {
  it('passes on only what the call gives, checked like a start', async () => {
    await run('update_scribe', { scribeId: 'scribe', brief: 'Loops', stallMinutes: 0, projects: [] });
    expect(h.update).toHaveBeenCalledWith('dispatcher', 'scribe', { brief: 'Loops', stallMinutes: 0, projectIds: [] });
    h.hidden.add('a1');
    expect(await refusal('update_scribe', { scribeId: 'scribe', agents: ['a1'] })).toContain('There is no agent');
    expect(await refusal('extend_scribe', { scribeId: 'scribe', addMinutes: 0 })).toContain('addMinutes must be a whole number');
    expect(h.update).toHaveBeenCalledTimes(1);
  });

  it('stops for the caller, and says when the agent goes only later', async () => {
    expect((await run('stop_scribe', { scribeId: 'scribe' })).content[0].text).not.toContain('note');
    expect(h.stop).toHaveBeenCalledWith('scribe', 'dispatcher');
    h.stop.mockResolvedValue({ removed: false });
    expect((await run('stop_scribe', { scribeId: 'scribe' })).content[0].text).toContain('tries again every minute');
  });
});
