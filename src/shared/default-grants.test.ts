import { describe, expect, it } from 'vitest';
import { grantKey } from './agent-grant-changes';
import { controlFromGrantModes, controlGrantModes, defaultGrants, type GrantCallerFacts } from './default-grants';
import { evaluateGrant, GRANT_ACTIONS, type Grant, type GrantAction, type GrantCallTarget } from './agent-grants';
import { ORCHESTRATION_CONTROLS } from './orchestration-policy';
import { applyGrantChanges, grantRows, normalizeGrantChanges } from './agent-grant-changes';

describe('remote Dispatcher grants (#3348)', () => {
  it.each([
    { name: 'Dispatcher', dispatcher: true, dispatcherConnected: false, relations: ['self'] as const },
    { name: 'connected agent', dispatcher: false, dispatcherConnected: true, relations: ['connected'] as const },
    { name: 'unconnected agent', dispatcher: false, dispatcherConnected: false, relations: [] as const },
  ])('gives $name the same default messaging decision for an eligible paired remote Dispatcher as locally', ({ dispatcher, dispatcherConnected, relations }) => {
    const grants = defaultGrants({ dispatcher, dispatcherConnected, helper: false, orchestrates: false, crossProject: false });
    const caller = { kind: 'agent' } as const;
    const local = evaluateGrant({ caller, action: 'agent.message', target: { kind: 'agent', isDispatcher: true, relations } }, grants);
    const remote = evaluateGrant({ caller, action: 'agent.message', target: { kind: 'agent', isDispatcher: true, remoteDispatcher: true } }, grants);
    expect(remote.outcome).toBe(local.outcome);
  });

  it.each([[true, false, 'allow'], [false, true, 'allow'], [false, false, 'refuse']] as const)('defaults dispatcher=%s connected=%s to %s', (dispatcher, dispatcherConnected, expected) => {
    const grants = defaultGrants({ dispatcher, dispatcherConnected, helper: false, orchestrates: false, crossProject: false });
    expect(evaluateGrant({ caller: { kind: 'agent' }, action: 'agent.message', target: { kind: 'agent', remoteDispatcher: true } }, grants).outcome).toBe(expected);
    expect(evaluateGrant({ caller: { kind: 'agent' }, action: 'agent.message', target: { kind: 'agent' } }, grants).outcome).toBe('refuse');
  });
  it.each(['allow', 'ask', 'off'] as const)('preserves a saved remote %s without changing the local default or saved choice', (mode) => {
    const defaults = defaultGrants({ dispatcher: false, dispatcherConnected: true, helper: false, orchestrates: false, crossProject: false });
    const saved = { changes: [{ action: 'agent.message' as const, target: { kind: 'remote_dispatcher' as const }, mode, by: 'user' as const }] };
    const original = JSON.stringify(saved);
    const grants = applyGrantChanges(defaults, saved);
    expect(evaluateGrant({ caller: { kind: 'agent' }, action: 'agent.message', target: { kind: 'agent', remoteDispatcher: true } }, grants).outcome)
      .toBe(mode === 'off' ? 'refuse' : mode);
    expect(evaluateGrant({ caller: { kind: 'agent' }, action: 'agent.message', target: { kind: 'agent', isDispatcher: true, relations: ['connected'] } }, grants).outcome)
      .toBe('allow');
    expect(JSON.stringify(saved)).toBe(original);
  });
  it.each([[true, false, 'ask'], [false, true, 'ask'], [false, false, 'refuse']] as const)('keeps agreements under their own normal approval dispatcher=%s connected=%s', (dispatcher, dispatcherConnected, expected) => {
    const grants = defaultGrants({ dispatcher, dispatcherConnected, helper: false, orchestrates: false, crossProject: false });
    expect(evaluateGrant({ caller: { kind: 'agent' }, action: 'handoff.offer', target: { kind: 'agent', remoteDispatcher: true } }, grants).outcome).toBe(expected);
    if (expected === 'ask') expect(grantRows(grants, undefined)).toContainEqual(expect.objectContaining({ action: 'handoff.offer', target: { kind: 'remote_dispatcher' }, mode: 'ask' }));
  });
  it('exposes an Off row and preserves the person\'s grant without widening to other agents', () => {
    const defaults = defaultGrants({ dispatcher: false, helper: false, orchestrates: false, crossProject: false });
    expect(grantRows(defaults, undefined)).toContainEqual(expect.objectContaining({ action: 'agent.message', target: { kind: 'remote_dispatcher' }, mode: 'off' }));
    const saved = normalizeGrantChanges(JSON.parse(JSON.stringify({ changes: [{ action: 'agent.message', target: { kind: 'remote_dispatcher' }, mode: 'allow', by: 'user' }] })));
    const grants = applyGrantChanges(defaults, saved);
    expect(evaluateGrant({ caller: { kind: 'agent' }, action: 'agent.message', target: { kind: 'agent', remoteDispatcher: true } }, grants).outcome).toBe('allow');
    expect(evaluateGrant({ caller: { kind: 'agent' }, action: 'agent.message', target: { kind: 'agent', relations: ['connected'] } }, [{ action: 'agent.message', target: { kind: 'remote_dispatcher' }, mode: 'allow' }]).outcome).toBe('refuse');
  });
});

describe('connection management (#3336)', () => {
  it('asks before the Dispatcher connects an unconnected agent', () => {
    const grants = defaultGrants({ dispatcher: true, helper: false, orchestrates: false, crossProject: false });
    for (const relations of [[], ['connected']] as const) {
      expect(evaluateGrant({ caller: { kind: 'agent' }, action: 'connection.manage', target: { kind: 'agent', relations: [...relations] } }, grants).outcome).toBe(relations.length ? 'allow' : 'ask');
    }
  });
  it('asks to edit an unconnected setup, retains connected controls and respects saved Off choices', () => {
    const defaults = defaultGrants({ dispatcher: true, helper: false, orchestrates: false, crossProject: false });
    for (const action of ['connection.manage', 'agent.configure'] as const) {
      const call = { caller: { kind: 'agent' as const }, action, target: { kind: 'agent' as const, relations: [] } };
      expect(evaluateGrant(call, defaults).outcome).toBe('ask');
      const changes = { changes: [{ action, target: { kind: 'any' as const }, mode: 'off' as const }] };
      expect(evaluateGrant(call, applyGrantChanges(defaults, changes)).outcome).toBe('refuse');
      expect(changes.changes[0].mode).toBe('off');
    }
    for (const action of ['agent.message', 'agent.wake', 'agent.sleep', 'agent.reset'] as const) {
      expect(evaluateGrant({ caller: { kind: 'agent' }, action, target: { kind: 'agent', relations: [] } }, defaults).outcome).toBe('refuse');
    }
  });
  it('asks before ordinary agents manage their own connections without widening their reach', () => {
    for (const helper of [false, true]) {
      const grants = defaultGrants({ dispatcher: false, helper, orchestrates: false, crossProject: false });
      const caller = { kind: 'agent' as const, agentId: 'plain' };
      expect(evaluateGrant({ caller, action: 'connection.manage', target: { kind: 'agent', relations: ['self'] } }, grants).outcome).toBe('ask');
      expect(evaluateGrant({ caller, action: 'connection.manage', target: { kind: 'agent', relations: [] } }, grants).outcome).toBe('refuse');
    }
  });
});

describe('the approval setting as grant modes (#2970)', () => {
  it('maps each setting to start and dispose modes', () => {
    expect(controlGrantModes('hands-off')).toEqual({ create: 'allow', dispose: 'allow' });
    expect(controlGrantModes('ask-before-start')).toEqual({ create: 'ask', dispose: 'allow' });
    expect(controlGrantModes('ask-everything')).toEqual({ create: 'ask', dispose: 'ask' });
  });

  it('round-trips every setting', () => {
    for (const control of ORCHESTRATION_CONTROLS) expect(controlFromGrantModes(controlGrantModes(control))).toBe(control);
  });

  it('reads the pair with no setting of its own as asking for both', () => {
    expect(controlFromGrantModes({ create: 'allow', dispose: 'ask' })).toBe('ask-everything');
  });

  it('gives an orchestrator\'s start and dispose grants the setting\'s modes', () => {
    const base = { dispatcher: false, helper: false, orchestrates: true, crossProject: true };
    const mode = (control: Parameters<typeof controlGrantModes>[0] | undefined, key: string) =>
      defaultGrants({ ...base, control }).find((g) => grantKey(g) === key)?.mode;
    const create = grantKey({ action: 'agent.create', target: { kind: 'project', project: 'own' } });
    const createAny = grantKey({ action: 'agent.create', target: { kind: 'project', project: 'any' } });
    const dispose = grantKey({ action: 'agent.dispose', target: { kind: 'my_helpers' } });
    expect([mode(undefined, create), mode(undefined, dispose)]).toEqual(['allow', 'allow']);
    expect([mode('ask-before-start', create), mode('ask-before-start', createAny), mode('ask-before-start', dispose)]).toEqual(['ask', 'ask', 'allow']);
    expect([mode('ask-everything', create), mode('ask-everything', dispose)]).toEqual(['ask', 'ask']);
  });
});

describe('the Dispatcher\'s defaults (#3050, #3034)', () => {
  const dispatcher = defaultGrants({ dispatcher: true, helper: false, orchestrates: false, crossProject: false });
  it('only the Dispatcher asks to bootstrap an agent created in the same call (#3281)', () => {
    expect(dispatcher.filter((g) => g.action === 'connection.bootstrap')).toEqual([
      { action: 'connection.bootstrap', target: { kind: 'created_by_me' }, mode: 'ask', source: 'structural' },
    ]);
    for (const facts of [
      { dispatcher: false, helper: false, orchestrates: false, crossProject: false },
      { dispatcher: false, helper: true, orchestrates: false, crossProject: false },
      { dispatcher: false, helper: false, orchestrates: true, crossProject: true },
      { dispatcherChat: true, dispatcher: false, helper: false, orchestrates: false, crossProject: false },
    ]) expect(defaultGrants(facts).some((g) => g.action === 'connection.bootstrap')).toBe(false);
  });
  const mode = (grants: Grant[], action: Parameters<typeof grantKey>[0]['action'], target: Parameters<typeof grantKey>[0]['target']) =>
    grants.filter((g) => grantKey(g) === grantKey({ action, target })).map((g) => g.mode).sort().reverse()[0];
  const connected = { kind: 'connected' } as const;
  const anyProject = { kind: 'project', project: 'any' } as const;

  it('allows memory writes only for its controller by default', () => {
    expect(mode(dispatcher, 'memory.write', { kind: 'self' })).toBe('allow');
    for (const facts of [
      { dispatcher: false, helper: false, orchestrates: false, crossProject: false },
      { dispatcher: false, helper: true, orchestrates: false, crossProject: false },
      { dispatcher: false, helper: false, orchestrates: true, crossProject: true },
      { dispatcher: true, dispatcherChat: true, helper: false, orchestrates: false, crossProject: false },
    ]) expect(defaultGrants(facts).some((g) => g.action === 'memory.write')).toBe(false);
  });

  it('allows the Dispatcher to watch readable-agent activity; nobody else gets a default activity grant', () => {
    expect(mode(dispatcher, 'agent.watch', { kind: 'app' })).toBe('allow');
    for (const facts of [
      { dispatcher: false, helper: false, orchestrates: false, crossProject: false },
      { dispatcher: false, helper: true, orchestrates: false, crossProject: false },
      { dispatcher: false, helper: false, orchestrates: true, crossProject: true },
      { dispatcherChat: true, dispatcher: false, helper: false, orchestrates: false, crossProject: false },
    ]) expect(defaultGrants(facts).some((g) => g.action === 'agent.watch')).toBe(false);
  });

  it('asks before an agent changes its own remote MCP servers, and only the Dispatcher can ask for another agent\'s', () => {
    const other = { kind: 'agent' as const, relations: ['connected' as const, 'my_helper' as const, 'group_member' as const] };
    const own = { kind: 'agent' as const, relations: ['self' as const] };
    const base = { dispatcher: false, helper: false, orchestrates: false, crossProject: false };
    const outcome = (facts: Parameters<typeof defaultGrants>[0], target: typeof own | typeof other) =>
      evaluateGrant({ caller: { kind: 'agent' }, action: 'remote_mcp.manage', target }, defaultGrants(facts)).outcome;
    for (const facts of [base, { ...base, helper: true }, { ...base, orchestrates: true, crossProject: true }]) {
      expect(outcome(facts, own)).toBe('ask');
      expect(outcome(facts, other)).toBe('refuse');
    }
    for (const target of [own, other]) {
      expect(outcome({ ...base, dispatcher: true }, target)).toBe('ask');
      expect(outcome({ ...base, dispatcherChat: true }, target)).toBe('refuse');
      expect(outcome({ ...base, scribe: true }, target)).toBe('refuse');
    }
    const keys = defaultGrants({ ...base, dispatcher: true }).map((grant) => JSON.stringify([grant.action, grant.target]));
    expect(keys.filter((key) => key.includes('remote_mcp.manage'))).toHaveLength(2);
  });

  it('has broad power over connected agents, plus connections', () => {
    for (const action of ['agent.read', 'agent.message', 'agent.wake', 'agent.sleep', 'agent.reset', 'agent.display', 'agent.configure', 'connection.manage'] as const) {
      expect(mode(dispatcher, action, connected), action).toBe('allow');
    }
  });

  it('sees the Annex Network\'s devices, and asks before changing any; no other agent gets either (#3068)', () => {
    const app = { kind: 'app' } as const;
    expect(mode(dispatcher, 'annex.read', app)).toBe('allow');
    const chat = defaultGrants({ dispatcherChat: true, dispatcher: false, helper: false, orchestrates: false, crossProject: false });
    expect(mode(chat, 'annex.read', app)).toBe('allow');
    expect(mode(chat, 'device.read', app)).toBeUndefined();
    expect(mode(dispatcher, 'device.read', app)).toBe('allow');
    expect(mode(dispatcher, 'device.manage', app)).toBe('ask');
    for (const facts of [
      { dispatcher: false, helper: false, orchestrates: false, crossProject: false },
      { dispatcher: false, helper: true, orchestrates: false, crossProject: false },
      { dispatcher: false, helper: false, orchestrates: true, crossProject: true },
      { dispatcherChat: true, dispatcher: false, helper: false, orchestrates: false, crossProject: false },
    ]) {
      const grants = defaultGrants(facts);
      expect(grants.some((g) => g.action === 'device.read' || g.action === 'device.manage')).toBe(false);
    }
  });

  it('creates agents in any project and grants up to its own level', () => {
    expect(mode(dispatcher, 'agent.create', anyProject)).toBe('allow');
    expect(mode(dispatcher, 'agent.grant', { kind: 'any' })).toBe('allow');
  });

  it('asks first to add a project, change project defaults or change app settings', () => {
    expect(mode(dispatcher, 'project.add', anyProject)).toBe('ask');
    expect(mode(dispatcher, 'project.remove', anyProject)).toBe('ask');
    expect(mode(dispatcher, 'project.configure', anyProject)).toBe('ask');
    expect(mode(dispatcher, 'settings.app.write', { kind: 'app' })).toBe('ask');
  });

  it('only the Dispatcher gets a default update grant, and it asks first', () => {
    expect(mode(dispatcher, 'app.update', { kind: 'app' })).toBe('ask');
    for (const facts of [
      { dispatcher: false, helper: false, orchestrates: false, crossProject: false },
      { dispatcher: false, helper: true, orchestrates: true, crossProject: true },
      { dispatcher: true, dispatcherChat: true, helper: false, orchestrates: false, crossProject: false },
    ]) expect(defaultGrants(facts).some((g) => g.action === 'app.update')).toBe(false);
  });

  it('only the Dispatcher may restart itself, and it asks first', () => {
    expect(mode(dispatcher, 'dispatcher.restart', { kind: 'app' })).toBe('ask');
    for (const facts of [
      { dispatcher: false, helper: false, orchestrates: false, crossProject: false },
      { dispatcher: false, helper: true, orchestrates: true, crossProject: true },
      { dispatcher: true, dispatcherChat: true, helper: false, orchestrates: false, crossProject: false },
    ]) expect(defaultGrants(facts).some((g) => g.action === 'dispatcher.restart')).toBe(false);
  });

  it('asks first to delete any agent; no other agent deletes one outside its helpers (#3182)', () => {
    expect(mode(dispatcher, 'agent.dispose', { kind: 'any' })).toBe('ask');
    for (const facts of [
      { dispatcher: false, helper: false, orchestrates: false, crossProject: false },
      { dispatcher: false, helper: true, orchestrates: false, crossProject: false },
      { dispatcher: false, helper: false, orchestrates: true, crossProject: true },
      { dispatcherChat: true, dispatcher: false, helper: false, orchestrates: false, crossProject: false },
    ]) {
      const disposes = defaultGrants(facts).filter((g) => g.action === 'agent.dispose');
      expect(disposes.every((g) => g.target.kind === 'my_helpers'), JSON.stringify(facts)).toBe(true);
    }
  });

  it('creates, changes and runs Actions', () => {
    for (const action of ['action.read', 'action.write', 'action.run'] as const) expect(mode(dispatcher, action, { kind: 'any' }), action).toBe('allow');
  });

  it('no other agent adds projects by default', () => {
    for (const facts of [
      { dispatcher: false, helper: false, orchestrates: false, crossProject: false },
      { dispatcher: false, helper: true, orchestrates: false, crossProject: false },
      { dispatcher: false, helper: false, orchestrates: true, crossProject: true },
    ]) {
      expect(defaultGrants(facts).some((g) => g.action === 'project.remove'), JSON.stringify(facts)).toBe(false);
      expect(defaultGrants(facts).some((g) => g.action === 'project.add'), JSON.stringify(facts)).toBe(false);
    }
  });
});

describe('waking the Dispatcher by messaging it (#3037)', () => {
  const caller = { kind: 'agent' as const, agentId: 'a', projectPath: '/p' };
  const dispatcher: GrantCallTarget = { kind: 'agent', relations: ['connected'], isDispatcher: true };
  const peer: GrantCallTarget = { kind: 'agent', relations: ['connected'] };
  const facts = [
    { dispatcher: false, helper: false, orchestrates: false, crossProject: false },
    { dispatcher: false, helper: true, orchestrates: false, crossProject: false },
    { dispatcher: false, helper: false, orchestrates: true, crossProject: true },
  ];

  it.each(facts)('every agent may wake the Dispatcher it is connected to, and no other connected agent: %j', (f) => {
    const grants = defaultGrants(f);
    expect(evaluateGrant({ caller, action: 'agent.wake', target: dispatcher }, grants).outcome).toBe('allow');
    expect(evaluateGrant({ caller, action: 'agent.wake', target: peer }, grants).outcome).toBe('refuse');
  });

  it.each(facts)('every agent may wake a connected agent whose Wake it switch is on, and no other (#3215): %j', (f) => {
    const grants = defaultGrants(f);
    expect(evaluateGrant({ caller, action: 'agent.wake', target: { ...peer, wakeOn: true } }, grants).outcome).toBe('allow');
    expect(evaluateGrant({ caller, action: 'agent.wake', target: peer }, grants).outcome).toBe('refuse');
    // Sleep stays the Dispatcher's: no switch opens it.
    expect(evaluateGrant({ caller, action: 'agent.sleep', target: { ...peer, wakeOn: true } }, grants).outcome).toBe('refuse');
  });

  it('the Dispatcher wakes every connected agent as before, switch or not', () => {
    const grants = defaultGrants({ dispatcher: true, helper: false, orchestrates: false, crossProject: false });
    expect(evaluateGrant({ caller, action: 'agent.wake', target: peer }, grants).outcome).toBe('allow');
    expect(evaluateGrant({ caller, action: 'agent.sleep', target: peer }, grants).outcome).toBe('allow');
  });
});

describe('single-file artifact send', () => {
  it.each([false, true])('defaults to ordinary Ask first, Dispatcher=%s', dispatcher => {
    const grants = defaultGrants({ dispatcher, helper: false, orchestrates: false, crossProject: false });
    expect(grants.filter(g => g.action === 'handoff.send_file')).toEqual([{ action: 'handoff.send_file', target: { kind: 'app' }, mode: 'ask', source: 'every_agent' }]);
  });
  it('does not give Dispatcher chat a send grant', () => {
    expect(defaultGrants({ dispatcherChat: true, dispatcher: false, helper: false, orchestrates: false, crossProject: false }).some(g => g.action === 'handoff.send_file')).toBe(false);
  });
});

describe('agent.observe and facts.scribe minimal observe-only profile (#4750)', () => {
  it('gives only the Dispatcher controller structural agent.observe on any; defaults Off for ordinary, helper, orchestrator and dispatcherChat', () => {
    const dispatcher = defaultGrants({ dispatcher: true, helper: false, orchestrates: false, crossProject: false });
    expect(dispatcher.filter((g) => g.action === 'agent.observe')).toEqual([
      { action: 'agent.observe', target: { kind: 'any' }, mode: 'allow', source: 'structural' },
    ]);
    // agent.watch remains intact for backward compatibility.
    expect(dispatcher.filter((g) => g.action === 'agent.watch')).toEqual([
      { action: 'agent.watch', target: { kind: 'app' }, mode: 'allow', source: 'structural' },
    ]);
    for (const facts of [
      { dispatcher: false, helper: false, orchestrates: false, crossProject: false },
      { dispatcher: false, dispatcherConnected: true, helper: false, orchestrates: false, crossProject: false },
      { dispatcher: false, helper: true, orchestrates: false, crossProject: false },
      { dispatcher: false, helper: false, orchestrates: true, crossProject: false },
      { dispatcher: false, helper: false, orchestrates: true, crossProject: true },
      { dispatcherChat: true, dispatcher: false, helper: false, orchestrates: false, crossProject: false },
    ]) {
      expect(defaultGrants(facts).some((g) => g.action === 'agent.observe'), JSON.stringify(facts)).toBe(false);
    }
  });

  it('gives facts.scribe reading what it is connected to, and a message to its parent', () => {
    const scribeFacts: GrantCallerFacts = { dispatcher: false, helper: true, orchestrates: false, crossProject: false, scribe: true };
    const grants = defaultGrants(scribeFacts);
    expect(grants).toEqual([
      { action: 'agent.observe', target: { kind: 'connected' }, mode: 'allow', source: 'structural' },
      { action: 'agent.observe', target: { kind: 'app' }, mode: 'allow', source: 'structural' },
      { action: 'agent.read', target: { kind: 'connected' }, mode: 'allow', source: 'structural' },
      { action: 'agent.message', target: { kind: 'parent' }, mode: 'allow', source: 'structural' },
    ]);
  });

  it('structurally proves no action that mutates, answers, approves, starts, stops or sends is reachable under facts.scribe', () => {
    const allowedObserveRead = new Set<GrantAction>(['agent.observe', 'agent.read']);
    const caller = { kind: 'agent' as const, agentId: 'scribe-1', projectPath: '/work/repo', access: 'full_access' as const };
    const everyTarget: GrantCallTarget[] = [
      { kind: 'agent', agentId: 'scribe-1', relations: ['self'] },
      { kind: 'agent', agentId: 'parent-1', relations: ['parent'] },
      { kind: 'agent', agentId: 'helper-1', relations: ['my_helper'] },
      { kind: 'agent', agentId: 'peer-1', relations: ['connected'], wakeOn: true },
      { kind: 'agent', agentId: 'disp-1', relations: ['connected'], isDispatcher: true },
      { kind: 'agent', agentId: 'remote-disp', remoteDispatcher: true, isDispatcher: true },
      { kind: 'agent', agentId: 'member-1', relations: ['group_member'] },
      { kind: 'agent', agentId: 'new-1', relations: ['created_by_me'] },
      { kind: 'agent', agentId: 'any-1', projectPath: '/work/repo', relations: [] },
      { kind: 'browser', relations: ['connected'] },
      { kind: 'group_project', groupRole: 'admin', groupProjectId: 'gp-1' },
      { kind: 'project', projectPath: '/work/repo' },
      { kind: 'app' },
      { kind: 'library' },
      { kind: 'action', actionId: 'a-1', relations: ['self'] },
    ];
    // Even if every other fact flag is turned on alongside scribe: true, only agent.observe,
    // agent.read and a message to its parent are ever reachable.
    const combos: GrantCallerFacts[] = [
      { dispatcher: false, helper: true, orchestrates: false, crossProject: false, scribe: true },
      { dispatcher: false, dispatcherConnected: true, helper: true, orchestrates: true, crossProject: true, scribe: true },
      { dispatcher: true, dispatcherChat: true, helper: true, orchestrates: true, crossProject: true, scribe: true },
    ];
    for (const facts of combos) {
      const grants = defaultGrants(facts);
      expect(grants.every((g) => allowedObserveRead.has(g.action) || (g.action === 'agent.message' && g.target.kind === 'parent'))).toBe(true);
      for (const action of GRANT_ACTIONS) {
        if (allowedObserveRead.has(action)) continue;
        for (const target of everyTarget) {
          if (action === 'agent.message' && target.relations?.includes('parent')) {
            expect(evaluateGrant({ caller, action, target }, grants).outcome).toBe('allow');
            continue;
          }
          expect(evaluateGrant({ caller, action, target }, grants), `${action} on ${JSON.stringify(target)}`).toEqual({ outcome: 'refuse', reason: 'no_grant' });
        }
      }
    }
  });
});
