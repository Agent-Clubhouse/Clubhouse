import { describe, expect, it } from 'vitest';
import {
  GRANT_ACTIONS, GRANT_REFUSAL_MESSAGES, SCRIBE_ALLOWED_ACTIONS, evaluateGrant, isGrantAction, targetCovers, widerOrSame,
  type Grant, type GrantCall, type GrantCallTarget, type GrantCaller,
} from './agent-grants';

const agent: GrantCaller = { kind: 'agent', agentId: 'me', projectPath: '/p', access: 'auto' };
const call = (action: GrantCall['action'], target: GrantCallTarget, extra: Partial<GrantCall> = {}): GrantCall =>
  ({ caller: agent, action, target, ...extra });
const allow = (action: Grant['action'], target: Grant['target']): Grant => ({ action, target, mode: 'allow' });
const ask = (action: Grant['action'], target: Grant['target']): Grant => ({ action, target, mode: 'ask' });

describe('agent grants (#2966)', () => {
  describe('targets', () => {
    const cases: Array<[Grant['target'], GrantCallTarget, boolean]> = [
      [{ kind: 'self' }, { kind: 'agent', relations: ['self'] }, true],
      [{ kind: 'self' }, { kind: 'agent', relations: ['connected'] }, false],
      [{ kind: 'parent' }, { kind: 'agent', relations: ['parent'] }, true],
      [{ kind: 'parent' }, { kind: 'agent', relations: ['connected'] }, false],
      [{ kind: 'my_helpers' }, { kind: 'agent', relations: ['my_helper'] }, true],
      [{ kind: 'my_helpers' }, { kind: 'agent', relations: [] }, false],
      [{ kind: 'created_by_me' }, { kind: 'agent', relations: ['created_by_me'] }, true],
      [{ kind: 'created_by_me' }, { kind: 'agent', relations: ['connected'] }, false],
      [{ kind: 'created_by_me' }, { kind: 'agent', relations: ['my_helper'] }, false],
      [{ kind: 'created_by_me' }, { kind: 'agent', relations: ['created_by_me'], isDispatcher: true }, false],
      [{ kind: 'created_by_me' }, { kind: 'project', relations: ['created_by_me'] }, false],
      [{ kind: 'connected' }, { kind: 'agent', relations: ['connected'] }, true],
      [{ kind: 'connected' }, { kind: 'agent', relations: ['parent'] }, false],
      // Waking the Dispatcher by messaging it (#3037): the Dispatcher alone.
      [{ kind: 'connected', onlyDispatcher: true }, { kind: 'agent', relations: ['connected'], isDispatcher: true }, true],
      [{ kind: 'connected', onlyDispatcher: true }, { kind: 'agent', relations: ['connected'] }, false],
      [{ kind: 'connected', onlyDispatcher: true }, { kind: 'agent', relations: ['parent'], isDispatcher: true }, false],
      [{ kind: 'connected', excludeDispatcher: true }, { kind: 'agent', relations: ['connected'], isDispatcher: true }, false],
      // Wake it on the connection (#3215): only where the caller's switch is on.
      [{ kind: 'connected', wakeOn: true }, { kind: 'agent', relations: ['connected'], wakeOn: true }, true],
      [{ kind: 'connected', wakeOn: true }, { kind: 'agent', relations: ['connected'] }, false],
      [{ kind: 'connected', wakeOn: true }, { kind: 'agent', relations: ['parent'], wakeOn: true }, false],
      [{ kind: 'connected' }, { kind: 'agent', relations: ['connected'], wakeOn: true }, true],
      [{ kind: 'group_members' }, { kind: 'agent', relations: ['group_member'] }, true],
      [{ kind: 'project', project: 'own' }, { kind: 'project', projectPath: '/p/' }, true],
      [{ kind: 'project', project: 'own' }, { kind: 'project', projectPath: '/q' }, false],
      [{ kind: 'project', project: 'own' }, { kind: 'agent', projectPath: '/p' }, true],
      [{ kind: 'project', project: 'any' }, { kind: 'project', projectPath: '/q' }, true],
      [{ kind: 'project', project: { path: '/q' } }, { kind: 'project', projectPath: '/q' }, true],
      [{ kind: 'project', project: { path: '/q' } }, { kind: 'project', projectPath: '/p' }, false],
      [{ kind: 'project', project: 'any' }, { kind: 'app' }, false],
      [{ kind: 'group_project', role: 'member' }, { kind: 'group_project', groupRole: 'member' }, true],
      [{ kind: 'group_project', role: 'member' }, { kind: 'group_project', groupRole: 'admin' }, true],
      [{ kind: 'group_project', role: 'admin' }, { kind: 'group_project', groupRole: 'member' }, false],
      [{ kind: 'group_project', role: 'member' }, { kind: 'group_project', groupRole: null }, false],
      [{ kind: 'app' }, { kind: 'app' }, true],
      [{ kind: 'app' }, { kind: 'project', projectPath: '/p' }, false],
      [{ kind: 'any' }, { kind: 'agent', relations: [] }, true],
      [{ kind: 'any' }, { kind: 'library' }, true],
      [{ kind: 'action', id: 'a1' }, { kind: 'action', actionId: 'a1' }, true],
      [{ kind: 'action', id: 'a1' }, { kind: 'action', actionId: 'a2' }, false],
      [{ kind: 'self' }, { kind: 'action', actionId: 'a1', relations: ['self'] }, true],
      [{ kind: 'app' }, { kind: 'action', actionId: 'a1' }, false],
      // Remote dispatcher targets (#remote_dispatcher) and project isolation.
      [{ kind: 'remote_dispatcher' }, { kind: 'agent', remoteDispatcher: true }, true],
      [{ kind: 'remote_dispatcher' }, { kind: 'agent', remoteDispatcher: false }, false],
      [{ kind: 'remote_dispatcher' }, { kind: 'agent' }, false],
      [{ kind: 'remote_dispatcher' }, { kind: 'project', remoteDispatcher: true }, false],
      [{ kind: 'project', project: 'any' }, { kind: 'agent', remoteDispatcher: true, projectPath: '/p' }, false],
      [{ kind: 'project', project: 'own' }, { kind: 'agent', remoteDispatcher: true, projectPath: '/p' }, false],
      // Project targets without a projectPath never match own or explicit path.
      [{ kind: 'project', project: 'own' }, { kind: 'project' }, false],
      [{ kind: 'project', project: { path: '/p' } }, { kind: 'project' }, false],
      // Windows trailing backslash normalization in samePath.
      [{ kind: 'project', project: { path: 'C:\\repo\\' } }, { kind: 'project', projectPath: 'C:\\repo' }, true],
      // group_project target requires target.kind === 'group_project' and non-empty id.
      [{ kind: 'group_project', role: 'member' }, { kind: 'agent', groupRole: 'member' }, false],
      [{ kind: 'group_project', id: 'gp1' }, { kind: 'agent', groupProjectId: 'gp1' }, false],
      [{ kind: 'group_project', id: 'gp1' }, { kind: 'group_project' }, false],
    ];
    it.each(cases)('%j covers %j: %s', (grant, target, covered) => {
      expect(targetCovers(grant, agent, target)).toBe(covered);
    });

    it('refuses project own target when caller has no projectPath', () => {
      const noProjectCaller: GrantCaller = { kind: 'agent', agentId: 'orphan' };
      expect(targetCovers({ kind: 'project', project: 'own' }, noProjectCaller, { kind: 'project', projectPath: '/p' })).toBe(false);
    });
  });

  describe('project.add (#3050)', () => {
    const folder: GrantCallTarget = { kind: 'project', projectPath: '/new/repo' };
    it.each<[Grant['target'], GrantCallTarget, boolean]>([
      [{ kind: 'project', project: 'any' }, folder, true],
      [{ kind: 'project', project: 'any' }, { kind: 'project' }, true],
      [{ kind: 'project', project: { path: '/new/repo/' } }, folder, true],
      [{ kind: 'project', project: { path: '/other' } }, folder, false],
      [{ kind: 'project', project: { path: '/new/repo' } }, { kind: 'project' }, false],
      // Its own project is already added; an agent target isn't a folder to add.
      [{ kind: 'project', project: 'own' }, { kind: 'project', projectPath: '/p' }, false],
      [{ kind: 'project', project: 'any' }, { kind: 'agent', projectPath: '/p' }, false],
      [{ kind: 'app' }, folder, false],
      [{ kind: 'any' }, folder, true],
    ])('%j covers %j: %s', (grant, target, covered) => {
      expect(targetCovers(grant, agent, target, 'project.add')).toBe(covered);
    });

    it('sits next to project.read, and asks first on an Ask first grant', () => {
      expect(GRANT_ACTIONS.indexOf('project.add')).toBe(GRANT_ACTIONS.indexOf('project.read') + 1);
      expect(evaluateGrant(call('project.add', folder), [ask('project.add', { kind: 'project', project: 'any' })]).outcome).toBe('ask');
      expect(evaluateGrant(call('project.add', folder), [allow('project.read', { kind: 'project', project: 'any' })]))
        .toEqual({ outcome: 'refuse', reason: 'no_grant' });
    });
  });

  describe('modes', () => {
    it('refuses what no grant covers, with no word on whether the target exists', () => {
      expect(evaluateGrant(call('agent.reset', { kind: 'agent', relations: ['parent'] }), [allow('agent.message', { kind: 'parent' })]))
        .toEqual({ outcome: 'refuse', reason: 'no_grant' });
      expect(GRANT_REFUSAL_MESSAGES.no_grant).not.toMatch(/exist|not found/i);
    });

    it('allows on an Allow grant and asks on an Ask first grant', () => {
      const target: GrantCallTarget = { kind: 'project', projectPath: '/p' };
      expect(evaluateGrant(call('agent.create', target), [allow('agent.create', { kind: 'project', project: 'own' })]).outcome).toBe('allow');
      expect(evaluateGrant(call('agent.create', target), [ask('agent.create', { kind: 'project', project: 'own' })]).outcome).toBe('ask');
    });

    it('lets Allow win over Ask first when both cover the call', () => {
      const grants = [ask('settings.app.write', { kind: 'app' }), allow('settings.app.write', { kind: 'any' })];
      expect(evaluateGrant(call('settings.app.write', { kind: 'app' }), grants)).toMatchObject({ outcome: 'allow', grant: grants[1] });
    });

    it('only matches the same action', () => {
      expect(evaluateGrant(call('agent.wake', { kind: 'agent', relations: ['connected'] }), [allow('agent.sleep', { kind: 'connected' })]).outcome).toBe('refuse');
    });

    it('a removed grant refuses the next call', () => {
      const target: GrantCallTarget = { kind: 'agent', relations: ['connected'] };
      const grants = [allow('agent.read', { kind: 'connected' })];
      expect(evaluateGrant(call('agent.read', target), grants).outcome).toBe('allow');
      expect(evaluateGrant(call('agent.read', target), [])).toEqual({ outcome: 'refuse', reason: 'no_grant' });
    });
  });

  describe('fixed rules', () => {
    it('1: no raising yourself, even with a grant that covers it', () => {
      expect(evaluateGrant(call('agent.grant', { kind: 'agent', relations: ['self'] }), [allow('agent.grant', { kind: 'any' })]))
        .toEqual({ outcome: 'refuse', reason: 'raise_self' });
    });

    it('2: no Access above your own', () => {
      const grants = [allow('agent.grant', { kind: 'connected' })];
      const target: GrantCallTarget = { kind: 'agent', relations: ['connected'] };
      expect(evaluateGrant(call('agent.grant', target, { change: { access: 'full_access' } }), grants))
        .toEqual({ outcome: 'refuse', reason: 'exceeds_caller' });
      expect(evaluateGrant(call('agent.grant', target, { change: { access: 'auto' } }), grants).outcome).toBe('allow');
      expect(evaluateGrant(call('agent.grant', target, { change: { access: 'plan' } }), grants).outcome).toBe('allow');
      // An unknown caller level reads as Ask first (can grant plan/ask, refused for auto_edit+).
      const unknownCaller: GrantCaller = { kind: 'agent', agentId: 'x' };
      expect(evaluateGrant({ caller: unknownCaller, action: 'agent.grant', target, change: { access: 'plan' } }, grants).outcome).toBe('allow');
      expect(evaluateGrant({ caller: unknownCaller, action: 'agent.grant', target, change: { access: 'ask' } }, grants).outcome).toBe('allow');
      expect(evaluateGrant({ caller: unknownCaller, action: 'agent.grant', target, change: { access: 'auto_edit' } }, grants))
        .toEqual({ outcome: 'refuse', reason: 'exceeds_caller' });
    });

    it('2: agent.grant without change and non-agent.grant with change are handled without false refusal', () => {
      const target: GrantCallTarget = { kind: 'agent', relations: ['connected'] };
      expect(evaluateGrant(call('agent.grant', target), [allow('agent.grant', { kind: 'connected' })]).outcome).toBe('allow');
      expect(evaluateGrant(call('agent.read', target, { change: { access: 'full_access' } }), [allow('agent.read', { kind: 'connected' })]).outcome).toBe('allow');
    });

    it('2: no grant you don\'t hold yourself', () => {
      const held = [allow('agent.grant', { kind: 'connected' }), allow('agent.read', { kind: 'connected' }), ask('agent.wake', { kind: 'any' })];
      const target: GrantCallTarget = { kind: 'agent', relations: ['connected'] };
      const give = (g: Grant) => evaluateGrant(call('agent.grant', target, { change: { grants: [g] } }), held);
      expect(give(allow('agent.read', { kind: 'connected' })).outcome).toBe('allow');
      expect(give(allow('agent.reset', { kind: 'connected' })).outcome).toBe('refuse');
      // Mixed batch: a single unheld grant alongside a held grant must refuse the entire call.
      expect(evaluateGrant(call('agent.grant', target, {
        change: { grants: [allow('agent.read', { kind: 'connected' }), allow('agent.reset', { kind: 'connected' })] },
      }), held)).toEqual({ outcome: 'refuse', reason: 'exceeds_caller' });
      expect(evaluateGrant(call('agent.grant', target, {
        change: { grants: [allow('agent.reset', { kind: 'connected' }), allow('agent.read', { kind: 'connected' })] },
      }), held)).toEqual({ outcome: 'refuse', reason: 'exceeds_caller' });
      // Separate `held` argument constrains Rule 2 independently from `grants`.
      expect(evaluateGrant(call('agent.grant', target, {
        change: { grants: [allow('agent.read', { kind: 'connected' })] },
      }), [allow('agent.grant', { kind: 'connected' })], [])).toEqual({ outcome: 'refuse', reason: 'exceeds_caller' });
      // Ask first held can't be given as Allow, only as Ask first.
      expect(give(allow('agent.wake', { kind: 'my_helpers' })).outcome).toBe('refuse');
      expect(give(ask('agent.wake', { kind: 'my_helpers' })).outcome).toBe('allow');
      // A narrower held target doesn't cover a wider one.
      expect(give(allow('agent.read', { kind: 'any' })).outcome).toBe('refuse');
    });

    it('2: a wider held target covers a narrower given one', () => {
      const target: GrantCallTarget = { kind: 'agent', relations: ['connected'] };
      const give = (held: Grant[], g: Grant) => evaluateGrant(call('agent.grant', target, { change: { grants: [g] } }), [allow('agent.grant', { kind: 'connected' }), ...held]).outcome;
      expect(give([allow('agent.reset', { kind: 'connected' })], allow('agent.reset', { kind: 'connected', excludeDispatcher: true }))).toBe('allow');
      expect(give([allow('agent.reset', { kind: 'connected', excludeDispatcher: true })], allow('agent.reset', { kind: 'connected' }))).toBe('refuse');
      // The Dispatcher alone is narrower than every connected agent, and not part of "all but the Dispatcher" (#3037).
      expect(give([allow('agent.wake', { kind: 'connected' })], allow('agent.wake', { kind: 'connected', onlyDispatcher: true }))).toBe('allow');
      expect(give([allow('agent.wake', { kind: 'connected', onlyDispatcher: true })], allow('agent.wake', { kind: 'connected' }))).toBe('refuse');
      expect(give([allow('agent.wake', { kind: 'connected', excludeDispatcher: true })], allow('agent.wake', { kind: 'connected', onlyDispatcher: true }))).toBe('refuse');
      // Connected agents with Wake it on are narrower than every connected agent (#3215).
      expect(give([allow('agent.wake', { kind: 'connected' })], allow('agent.wake', { kind: 'connected', wakeOn: true }))).toBe('allow');
      expect(give([allow('agent.wake', { kind: 'connected', wakeOn: true })], allow('agent.wake', { kind: 'connected' }))).toBe('refuse');
      expect(give([allow('agent.wake', { kind: 'connected', wakeOn: true })], allow('agent.wake', { kind: 'connected', onlyDispatcher: true }))).toBe('refuse');
      expect(give([allow('agent.create', { kind: 'project', project: 'any' })], allow('agent.create', { kind: 'project', project: 'own' }))).toBe('allow');
      expect(give([allow('agent.create', { kind: 'project', project: 'own' })], allow('agent.create', { kind: 'project', project: 'any' }))).toBe('refuse');
    });

    it('4: the user is above every agent', () => {
      expect(evaluateGrant({ caller: { kind: 'user' }, action: 'agent.grant', target: { kind: 'agent', relations: ['self'] }, change: { access: 'full_access' } }, []))
        .toEqual({ outcome: 'allow' });
    });
  });

  it('knows its actions, including the builder ones and restart', () => {
    for (const a of ['agent.restart', 'library.write', 'template.push', 'grant.request', 'settings.app.write']) expect(isGrantAction(a)).toBe(true);
    expect(isGrantAction('agent.delete')).toBe(false);
    expect(new Set(GRANT_ACTIONS).size).toBe(GRANT_ACTIONS.length);
  });
});

describe('grants on one group project (#3360)', () => {
  const caller = { kind: 'agent' as const, agentId: 'a' };
  const target = (groupProjectId: string) => ({ kind: 'group_project' as const, groupRole: 'member' as const, groupProjectId });
  const lead = { action: 'group_project.lead' as const, target: { kind: 'group_project' as const, id: 'gp1' }, mode: 'allow' as const };

  it('covers that group project and no other', () => {
    expect(evaluateGrant({ caller, action: 'group_project.lead', target: target('gp1') }, [lead]).outcome).toBe('allow');
    expect(evaluateGrant({ caller, action: 'group_project.lead', target: target('gp2') }, [lead]).outcome).toBe('refuse');
  });

  it('the old admin role covers nothing: no group role is admin any more', () => {
    const admin = { action: 'group_project.admin' as const, target: { kind: 'group_project' as const, role: 'admin' as const }, mode: 'allow' as const };
    expect(evaluateGrant({ caller, action: 'group_project.admin', target: target('gp1') }, [admin]).outcome).toBe('refuse');
  });

  it('one group project\'s grant is only as wide as itself, and role/action/connected widening follows exact partial order', () => {
    expect(widerOrSame({ kind: 'group_project', id: 'gp1' }, { kind: 'group_project', id: 'gp1' })).toBe(true);
    expect(widerOrSame({ kind: 'group_project', id: 'gp1' }, { kind: 'group_project', id: 'gp2' })).toBe(false);
    expect(widerOrSame({ kind: 'group_project', role: 'member' }, { kind: 'group_project', id: 'gp1' })).toBe(false);
    expect(widerOrSame({ kind: 'group_project', id: 'gp1' }, { kind: 'group_project', role: 'member' })).toBe(false);
    expect(widerOrSame({ kind: 'group_project', role: 'member' }, { kind: 'group_project', role: 'member' })).toBe(true);
    expect(widerOrSame({ kind: 'group_project', role: 'member' }, { kind: 'group_project', role: 'admin' })).toBe(true);
    expect(widerOrSame({ kind: 'group_project', role: 'admin' }, { kind: 'group_project', role: 'admin' })).toBe(true);
    expect(widerOrSame({ kind: 'group_project', role: 'admin' }, { kind: 'group_project', role: 'member' })).toBe(false);
    expect(widerOrSame({ kind: 'action', id: 'act-1' }, { kind: 'action', id: 'act-1' })).toBe(true);
    expect(widerOrSame({ kind: 'action', id: 'act-1' }, { kind: 'action', id: 'act-2' })).toBe(false);
    expect(widerOrSame({ kind: 'connected', onlyDispatcher: true }, { kind: 'connected', onlyDispatcher: true })).toBe(true);
    expect(widerOrSame({ kind: 'connected', onlyDispatcher: true }, { kind: 'connected', excludeDispatcher: true })).toBe(false);
    expect(widerOrSame({ kind: 'connected', wakeOn: true }, { kind: 'connected', wakeOn: true })).toBe(true);
    expect(widerOrSame({ kind: 'project', project: { path: '/p' } }, { kind: 'project', project: { path: '/p' } })).toBe(true);
    expect(widerOrSame({ kind: 'project', project: { path: '/p' } }, { kind: 'project', project: { path: '/q' } })).toBe(false);
    expect(widerOrSame({ kind: 'remote_dispatcher' }, { kind: 'remote_dispatcher' })).toBe(true);
    expect(SCRIBE_ALLOWED_ACTIONS).toEqual(new Set(['agent.observe', 'agent.read']));
  });
});

describe('agent.observe grant action and Fixed Rule 2 (#4750)', () => {
  it('registers agent.observe as a valid GRANT_ACTIONS entry', () => {
    expect(isGrantAction('agent.observe')).toBe(true);
    expect(GRANT_ACTIONS).toContain('agent.observe');
  });

  it('allows holding agent.observe on any to grant scoped targets under Fixed Rule 2, while app does not cover non-app targets', () => {
    const target: GrantCallTarget = { kind: 'agent', relations: ['my_helper'] };
    const heldAny: Grant[] = [
      allow('agent.grant', { kind: 'any' }),
      allow('agent.observe', { kind: 'any' }),
    ];
    const scopedTargets: Grant['target'][] = [
      { kind: 'app' },
      { kind: 'connected' },
      { kind: 'my_helpers' },
      { kind: 'project', project: 'own' },
      { kind: 'project', project: 'any' },
      { kind: 'project', project: { path: '/work/repo' } },
      { kind: 'any' },
    ];
    for (const given of scopedTargets) {
      expect(
        evaluateGrant(call('agent.grant', target, { change: { grants: [allow('agent.observe', given)] } }), heldAny).outcome,
        JSON.stringify(given),
      ).toBe('allow');
    }
    const heldApp: Grant[] = [
      allow('agent.grant', { kind: 'any' }),
      allow('agent.observe', { kind: 'app' }),
    ];
    expect(evaluateGrant(call('agent.grant', target, { change: { grants: [allow('agent.observe', { kind: 'app' })] } }), heldApp).outcome).toBe('allow');
    for (const nonApp of scopedTargets.filter((t) => t.kind !== 'app')) {
      expect(
        evaluateGrant(call('agent.grant', target, { change: { grants: [allow('agent.observe', nonApp)] } }), heldApp).outcome,
        JSON.stringify(nonApp),
      ).toBe('refuse');
    }
  });
});
