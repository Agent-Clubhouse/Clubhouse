import { describe, expect, it } from 'vitest';
import type { GrantChangeMode, GrantRow } from './agent-grant-changes';
import { CONNECTED_TARGET, DISPATCHER_REACH, reachRows, reachSummary, type ReachRow } from './dispatcher-card-model';

function grant(
  action: GrantRow['action'],
  target: GrantRow['target'],
  mode: GrantChangeMode,
  source: GrantRow['source'] = 'structural',
): GrantRow {
  return { action, target, mode, source, defaultMode: 'off', fixed: false };
}

const anyAgent = { kind: 'any' } as const;

describe('Dispatcher reach', () => {
  it('shows the eleven actions in card order, all editable and off without grants', () => {
    expect(CONNECTED_TARGET).toStrictEqual({ kind: 'connected' });
    const actions = [
      ['agent.message', 'message it', 'Message'],
      ['agent.wake', 'wake it', 'Wake'],
      ['agent.sleep', 'put it to sleep', 'Put to sleep'],
      ['agent.reset', 'clear its context', 'Clear its context'],
      ['agent.restart', 'restart it', 'Restart'],
      ['agent.read', 'see its status and output', 'See status and output'],
      ['agent.display', 'change its name and look', 'Change name and look'],
      ['agent.configure', 'change its model', 'Change CLI and model'],
      ['agent.grant', 'change its setup and permissions', 'Change setup and permissions'],
      ['connection.read', 'view its connections', 'View connections'],
      ['connection.manage', 'connect it to other agents', 'Make connections'],
    ].map(([action, verb, label]) => ({ action, verb, label }));
    expect(DISPATCHER_REACH).toStrictEqual(actions);
    const rows = reachRows({ rows: [] });
    expect(rows).toStrictEqual(actions.map(item => item.action === 'connection.read'
      ? { ...item, mode: 'off', everyAgent: false, followsConnections: false }
      : { ...item, mode: 'off', everyAgent: false }));
  });

  it('looks past restricted groups and unrelated targets to the plain connected grant', () => {
    const rows = reachRows({ rows: [
      grant('agent.wake', { kind: 'connected', onlyDispatcher: true }, 'allow'),
      grant('agent.wake', { kind: 'connected', excludeDispatcher: true }, 'allow'),
      grant('agent.wake', { kind: 'connected', wakeOn: true }, 'allow'),
      grant('agent.wake', { kind: 'parent' }, 'allow'),
      grant('agent.wake', CONNECTED_TARGET, 'ask'),
      grant('agent.message', anyAgent, 'allow'),
    ] });
    expect(rows.filter(row => row.mode !== 'off')).toStrictEqual([
      { ...DISPATCHER_REACH[0], mode: 'allow', everyAgent: true },
      { ...DISPATCHER_REACH[1], mode: 'ask', everyAgent: false },
    ]);
  });

  it.each([
    ['off', 'off', 'off', false],
    ['off', 'ask', 'ask', true],
    ['ask', 'ask', 'ask', true],
    ['ask', 'allow', 'allow', true],
    ['allow', 'ask', 'allow', false],
    ['allow', 'allow', 'allow', true],
  ] as const)('connected %s and every agent %s give %s (locked %s)', (connected, wider, mode, everyAgent) => {
    const rows = reachRows({ rows: [
      grant('agent.reset', CONNECTED_TARGET, connected),
      grant('agent.reset', anyAgent, wider),
    ] });
    expect(rows.find(row => row.action === 'agent.reset')).toMatchObject({ mode, everyAgent });
  });
});

describe('viewing connections', () => {
  function readRow(source: GrantRow['source'], wider: GrantChangeMode, connected: GrantChangeMode = 'ask') {
    return reachRows({ rows: [
      { ...grant('connection.read', CONNECTED_TARGET, connected), followsConnections: true },
      grant('connection.read', anyAgent, wider, source),
    ] }).find(row => row.action === 'connection.read');
  }

  it.each(['user', 'dispatcher', 'self', 'template'] as const)('locks an explicit Allow from %s', source => {
    expect(readRow(source, 'allow')).toMatchObject({ mode: 'allow', everyAgent: true, followsConnections: false });
  });

  it.each(['none', 'structural', 'every_agent'] as const)('ignores inherited reach from %s', source => {
    expect(readRow(source, 'allow')).toMatchObject({ mode: 'ask', everyAgent: false, followsConnections: true });
  });

  it('an explicit Ask supersedes following without locking the row, unless connected is stronger', () => {
    expect(readRow('user', 'ask', 'off')).toMatchObject({ mode: 'ask', everyAgent: false, followsConnections: false });
    expect(readRow('user', 'ask', 'ask')).toMatchObject({ mode: 'ask', everyAgent: false, followsConnections: false });
    expect(readRow('user', 'ask', 'allow')).toMatchObject({ mode: 'allow', everyAgent: false, followsConnections: true });
  });

  it('does not infer following from a connected grant alone', () => {
    const rows = reachRows({ rows: [grant('connection.read', CONNECTED_TARGET, 'allow', 'user')] });
    expect(rows.find(row => row.action === 'connection.read')).toMatchObject({
      mode: 'allow', everyAgent: false, followsConnections: false,
    });
  });
});

describe('reachSummary', () => {
  function row(verb: string, mode: GrantChangeMode = 'allow'): ReachRow {
    return { ...DISPATCHER_REACH[0], verb, mode, everyAgent: false };
  }

  it('distinguishes no reach, an empty verb and a single action', () => {
    expect(reachSummary([row('wake', 'off')])).toBe('Nothing on this agent.');
    expect(reachSummary([row('')])).toBe('.');
    expect(reachSummary([row('see its status')])).toBe('See its status.');
  });

  it('shows four in full, then the first three and a count, preserving the order of each list', () => {
    const four = [row('wake'), row('read'), row('reset'), row('restart')];
    expect(reachSummary(four)).toBe('Wake, read, reset and restart.');
    expect(reachSummary([...four, row('message')])).toBe('Wake, read, reset and 2 more.');
    expect(reachSummary([row('sleep', 'ask'), ...four, row('message'), row('connect'), row('edit', 'ask')]))
      .toBe('Wake, read, reset and 3 more. Asks you first to sleep and edit.');
  });

  it('lists every action requiring approval, even when the list is long', () => {
    expect(reachSummary([row('wake it', 'ask')])).toBe('Asks you first to wake it.');
    const asks = ['wake', 'read', 'reset', 'restart', 'message'].map(verb => row(verb, 'ask'));
    expect(reachSummary(asks)).toBe('Asks you first to wake, read, reset, restart and message.');
  });
});
