import { beforeEach, describe, expect, it } from 'vitest';
import type { ActionTrigger } from '../../../shared/actions';
import type { AccessLevel } from '../../../shared/agent-access';
import type { Grant } from '../../../shared/agent-grants';
import { applyGrantChanges, type AgentGrantChanges } from '../../../shared/agent-grant-changes';
import { defaultGrants } from '../../../shared/default-grants';
import { MAX_ACTIONS, createGrantRights } from './rights';

let dispatcherId: string | undefined = 'disp';
let remoteRefusal: string | null = 'Remote agent observation is unavailable.';
let remoteConnected = false;
let leadAccess: AccessLevel = 'full_access';
const saved = new Map<string, AgentGrantChanges>();
/** Connections with Wake it on, as "from>to" (#3215). */
const wakeOn = new Set<string>();
const projectPaths: Record<string, string> = { p1: '/p1', p2: '/p2' };
const agentProject = (id: string) => (id === 'other' ? 'p2' : 'p1');
const rights = createGrantRights({
  remoteSourceRefusal: () => remoteRefusal,
  agentName: (id) => ({ lead: 'release-lead', h1: 'helper-1', qa: 'qa', pm: 'pm' } as Record<string, string>)[id],
  parentOf: (id) => (id === 'h1' || id === 'quick-owned' ? 'lead' : undefined),
  isConnected: (from, to) => (remoteConnected && to.includes('@')) || (from === 'lead' && (to === 'pm' || to === 'other')) || (from === 'disp' && (to === 'lead' || to === 'pm')),
  wakeOn: (from, to) => wakeOn.has(`${from}>${to}`),
  agentProjectId: agentProject,
  dispatcherAgentId: () => dispatcherId,
  // Only release-lead may start helpers.
  canStartAgents: (id) => id === 'lead',
  agentAccess: (id) => (id === 'lead' ? leadAccess : 'ask'),
  // The real defaults for what each agent is, with any saved changes.
  grantsOf: (id): Grant[] => applyGrantChanges(defaultGrants({
    dispatcher: id === dispatcherId,
    helper: id === 'h1',
    orchestrates: id === 'lead',
    crossProject: false,
  }), saved.get(id)),
  agentProjectPath: (id) => projectPaths[agentProject(id)],
  projectPath: (id) => projectPaths[id],
});
beforeEach(() => {
  remoteRefusal = 'Remote agent observation is unavailable.';
  remoteConnected = false;
  leadAccess = 'full_access';
  dispatcherId = 'disp';
  saved.clear();
  wakeOn.clear();
});
const lead = { kind: 'agent', agentId: 'lead' } as const;
const pm = { kind: 'agent', agentId: 'pm' } as const;
const helper = { kind: 'agent', agentId: 'h1', helper: true } as const;
const dispatcher = { kind: 'dispatcher' } as const;
const user = { kind: 'user' } as const;

const watchAgent = (agentId: string): ActionTrigger => ({ kind: 'event', event: 'agent.slept', source: { kind: 'agent', agentId } });
const watchProject = (projectId: string): ActionTrigger => ({ kind: 'event', event: 'git.commit', source: { kind: 'project', projectId } });
const appStarts: ActionTrigger = { kind: 'event', event: 'app.started', source: { kind: 'app' } };
const projectAdded = (projectId: string): ActionTrigger => ({ kind: 'event', event: 'project.added', source: { kind: 'project', projectId } });
const daily: ActionTrigger = { kind: 'schedule', preset: 'daily', cron: '0 9 * * *', missed: 'skip' };

it('checks the group project’s own grants and membership at each call', () => {
  let deliver = true, wake = false, actions = true;
  const group = { kind: 'group_project', groupProjectId: 'gp1' } as const;
  const groupRights = createGrantRights({
    agentName: () => undefined, parentOf: () => undefined, isConnected: () => false, agentProjectId: () => undefined,
    dispatcherAgentId: () => undefined, canStartAgents: () => false, agentAccess: () => 'ask', grantsOf: () => [], agentProjectPath: () => undefined, projectPath: () => undefined,
    groupProject: (id) => id === 'gp1' ? { members: new Set(['pm']), actions, deliver, wake, projectIds: new Set(['p1']) } : undefined,
  });
  expect(groupRights.checkStep(group, { kind: 'message', agentId: 'pm', text: 'hello' })).toBeNull();
  expect(groupRights.checkStep(group, { kind: 'message', agentId: 'other', text: 'hello' })).toMatch(/only on its members/);
  expect(groupRights.checkStep(group, { kind: 'wake', agentId: 'pm' })).toMatch(/wake members/);
  wake = true;
  expect(groupRights.checkStep(group, { kind: 'wake', agentId: 'pm' })).toBeNull();
  deliver = false;
  expect(groupRights.checkStep(group, { kind: 'wake', agentId: 'pm', prompt: 'hello' })).toMatch(/deliver/);
  expect(groupRights.checkStep(group, { kind: 'quick', projectId: 'p2', prompt: 'hello' })).toMatch(/only in its own project/);
  expect(groupRights.checkSource(group, { kind: 'event', event: 'group_project.member_joined', source: { kind: 'group_project', groupProjectId: 'gp1' } })).toBeNull();
  expect(groupRights.checkSource(group, { kind: 'event', event: 'group_project.member_joined', source: { kind: 'group_project', groupProjectId: 'gp2' } })).toMatch(/only its own board/);
  actions = false;
  expect(groupRights.checkStep(group, { kind: 'group_post', topic: 'general', text: 'hello' })).toMatch(/permission to run Actions/);
  expect(groupRights.checkSource(group, daily)).toMatch(/permission to run Actions/);
});

it('reuses device.read for device sources with no unattended Ask first grant', () => {
  const trigger: ActionTrigger = { kind: 'event', event: 'device.online', source: { kind: 'device', deviceKind: 'phone' } };
  expect(rights.checkSource(user, trigger)).toBeNull();
  expect(rights.checkSource(dispatcher, trigger)).toBeNull();
  expect(rights.checkSource(lead, trigger)).toContain('device.read');
  saved.set('lead', { changes: [{ action: 'device.read', target: { kind: 'app' }, mode: 'allow' }] });
  expect(rights.checkSource(lead, trigger)).toBeNull();
  saved.set('lead', { changes: [{ action: 'device.read', target: { kind: 'app' }, mode: 'ask' }] });
  expect(rights.checkSource(lead, trigger)).toContain('Ask first');
  saved.set('disp', { changes: [{ action: 'device.read', target: { kind: 'app' }, mode: 'off' }] });
  expect(rights.checkSource(dispatcher, trigger)).toContain('device.read');
});

it('requires persistent Allow for quota watches and provider settings changes', () => {
  const trigger = { kind: 'quota', provider: 'claude-code', windowKey: 'weekly', onLimitReached: true } as const;
  const editRule = { kind: 'helper_auto_rule', operation: 'expire_provider', provider: 'codex-cli' } as const;
  expect(rights.checkSource(user, trigger)).toBeNull();
  expect(rights.checkSource({ kind: 'group_project', groupProjectId: 'gp1' }, trigger)).toContain('cannot watch');
  expect(rights.checkStep(dispatcher, editRule)).toContain('Ask first');
  saved.set('disp', { changes: [{ action: 'settings.app.write', target: { kind: 'app' }, mode: 'allow' }] });
  expect(rights.checkStep(dispatcher, editRule)).toBeNull();
  saved.set('lead', { changes: [{ action: 'settings.app.read', target: { kind: 'app' }, mode: 'ask' }] });
  expect(rights.checkSource(lead, trigger)).toContain('Ask first');
  saved.set('lead', { changes: [{ action: 'settings.app.read', target: { kind: 'app' }, mode: 'allow' }] });
  expect(rights.checkSource(lead, trigger)).toBeNull();
});

it('requires both Configure and Restart to fail over an agent', () => {
  const step = { kind: 'failover_provider', target: { kind: 'agent', agentId: 'pm' }, fallbackProviders: ['codex-cli'], allowLossyHandoff: true } as const;
  expect(rights.checkStep(lead, { ...step, fallbackProviders: [...step.fallbackProviders],
    target: { kind: 'dispatcher' } })).toContain('Only the user or Dispatcher');
  const input = { ...step, fallbackProviders: [...step.fallbackProviders] };
  expect(rights.checkStep(lead, input)).toContain('agent.configure');
  saved.set('lead', { changes: [{ action: 'agent.configure', target: { kind: 'connected' }, mode: 'allow' }] });
  expect(rights.checkStep(lead, input)).toContain('agent.restart');
  saved.set('lead', { changes: [
    { action: 'agent.configure', target: { kind: 'connected' }, mode: 'allow' },
    { action: 'agent.restart', target: { kind: 'connected' }, mode: 'allow' },
  ] });
  expect(rights.checkStep(lead, input)).toBeNull();
});

describe('an action does what its owner may (#2960, D131): steps', () => {
  it('lets people do anything, any Access level included', () => {
    expect(rights.checkStep(user, { kind: 'wake', agentId: 'qa' })).toBeNull();
    expect(rights.checkStep(user, { kind: 'quick', projectId: 'p2', prompt: 'x', access: 'full_access' })).toBeNull();
  });

  it('an agent reminds, wakes and sleeps itself, acts on its helpers, and messages agents it is connected to', () => {
    expect(rights.checkStep(lead, { kind: 'wake', agentId: 'lead' })).toBeNull();
    expect(rights.checkStep(lead, { kind: 'message', agentId: 'lead', text: 'x' })).toBeNull();
    expect(rights.checkStep(lead, { kind: 'message', agentId: 'h1', text: 'x' })).toBeNull();
    expect(rights.checkStep(lead, { kind: 'sleep', agentId: 'h1' })).toBeNull();
    expect(rights.checkStep(lead, { kind: 'message', agentId: 'pm', text: 'x' })).toBeNull();
    expect(rights.checkStep(lead, { kind: 'notify', text: 'x' })).toBeNull();
  });

  it('waking a connected agent needs that permission, and the refusal names it; granted, it goes', () => {
    expect(rights.checkStep(lead, { kind: 'wake', agentId: 'pm' })).toBe('release-lead doesn’t have the Clubhouse permission agent.wake on that agent. Change it on its Clubhouse permissions page.');
    saved.set('lead', { changes: [{ action: 'agent.wake', target: { kind: 'connected' }, mode: 'allow' }] });
    expect(rights.checkStep(lead, { kind: 'wake', agentId: 'pm' })).toBeNull();
  });

  it('waking a connected agent follows its Wake it switch, and the switch never opens sleep (#3215)', () => {
    expect(rights.checkStep(lead, { kind: 'wake', agentId: 'pm' })).toMatch(/agent\.wake on that agent/);
    wakeOn.add('lead>pm');
    expect(rights.checkStep(lead, { kind: 'wake', agentId: 'pm' })).toBeNull();
    expect(rights.checkStep(lead, { kind: 'wake', agentId: 'pm', prompt: 'Go' })).toBeNull();
    expect(rights.checkStep(lead, { kind: 'sleep', agentId: 'pm' })).toMatch(/agent\.sleep on that agent/);
    // Per direction, and only where connected.
    expect(rights.checkStep(lead, { kind: 'wake', agentId: 'qa' })).toMatch(/agent\.wake/);
    saved.set('lead', { changes: [{ action: 'agent.wake', target: { kind: 'connected', wakeOn: true }, mode: 'ask' }] });
    expect(rights.checkStep(lead, { kind: 'wake', agentId: 'pm' })).toMatch(/set to Ask first/);
  });

  it('a wake with a prompt also needs to message the agent', () => {
    expect(rights.checkStep(lead, { kind: 'wake', agentId: 'h1', prompt: 'Go' })).toBeNull();
    saved.set('lead', { changes: [{ action: 'agent.message', target: { kind: 'my_helpers' }, mode: 'off' }] });
    expect(rights.checkStep(lead, { kind: 'wake', agentId: 'h1' })).toBeNull();
    expect(rights.checkStep(lead, { kind: 'wake', agentId: 'h1', prompt: 'Go' })).toMatch(/agent\.message on that agent/);
  });

  it('a refusal reads the same whether or not the agent exists', () => {
    expect(rights.checkStep(lead, { kind: 'message', agentId: 'qa', text: 'x' })).toBe(rights.checkStep(lead, { kind: 'message', agentId: 'nobody', text: 'x' }));
  });

  it('a permission set to Ask first counts as no: nobody is there to ask', () => {
    saved.set('lead', { changes: [{ action: 'agent.message', target: { kind: 'my_helpers' }, mode: 'ask' }] });
    expect(rights.checkStep(lead, { kind: 'message', agentId: 'h1', text: 'x' })).toMatch(/Ask first, and an action runs with nobody there to ask/);
  });

  it('turning a permission off reaches the owner\'s actions', () => {
    saved.set('lead', { changes: [{ action: 'user.notify', target: { kind: 'app' }, mode: 'off' }] });
    expect(rights.checkStep(lead, { kind: 'notify', text: 'x' })).toMatch(/user\.notify/);
  });

  it('keeps an agent\'s quick agents in its own project, and only for an agent at Full access (D140)', () => {
    expect(rights.checkStep(lead, { kind: 'quick', projectId: 'p1', prompt: 'x' })).toBeNull();
    expect(rights.checkStep(lead, { kind: 'quick', projectId: 'p2', prompt: 'x' })).toBe('release-lead can’t start agents in that project.');
    expect(rights.checkStep(lead, { kind: 'quick', projectId: 'p1', worktreeAgentId: 'other', prompt: 'x' })).toBe('release-lead can’t use that agent’s worktree.');
    expect(rights.checkStep(lead, { kind: 'quick', projectId: 'p1', worktreeAgentId: 'pm', prompt: 'x' })).toBeNull();
    expect(rights.checkStep(lead, { kind: 'quick', projectId: 'p1', worktreeAgentId: 'h1', prompt: 'x' })).toBeNull();
    expect(rights.checkStep(lead, { kind: 'quick', projectId: 'p1', worktreeAgentId: 'lead', prompt: 'x' })).toBeNull();
    // Only the worktree of an agent it works with, and the refusal reads the same for one that doesn't exist.
    expect(rights.checkStep(lead, { kind: 'quick', projectId: 'p1', worktreeAgentId: 'qa', prompt: 'x' })).toBe('release-lead can’t use that agent’s worktree.');
    expect(rights.checkStep(lead, { kind: 'quick', projectId: 'p1', worktreeAgentId: 'nobody', prompt: 'x' })).toBe('release-lead can’t use that agent’s worktree.');
    leadAccess = 'auto_edit';
    expect(rights.checkStep(lead, { kind: 'quick', projectId: 'p1', prompt: 'x' })).toBe('Agent steps run with Full access, and release-lead runs at Auto-accept edits, so its actions can’t start quick agents.');
    // Starting agents in its project is a permission too.
    leadAccess = 'full_access';
    saved.set('lead', { changes: [{ action: 'agent.create', target: { kind: 'project', project: 'own' }, mode: 'off' }] });
    expect(rights.checkStep(lead, { kind: 'quick', projectId: 'p1', prompt: 'x' })).toMatch(/agent\.create in that project/);
  });

  it('starts quick agents only for an owner that may start helpers', () => {
    expect(rights.checkStep(pm, { kind: 'quick', projectId: 'p1', prompt: 'x' })).toMatch(/can’t start agents/);
  });

  it('a helper acts on itself and reports to its orchestrator, and starts no quick agents', () => {
    expect(rights.checkStep(helper, { kind: 'message', agentId: 'h1', text: 'x' })).toBeNull();
    // A helper always reaches its orchestrator to report.
    expect(rights.checkStep(helper, { kind: 'message', agentId: 'lead', text: 'x' })).toBeNull();
    expect(rights.checkStep(helper, { kind: 'wake', agentId: 'lead' })).toMatch(/agent\.wake/);
    expect(rights.checkStep(helper, { kind: 'quick', projectId: 'p1', prompt: 'x' })).toMatch(/can’t start agents/);
    expect(rights.checkStep(helper, { kind: 'notify', text: 'x' })).toBeNull();
  });

  it('the Dispatcher reaches agents connected to it, starts no quick agents, and never puts itself to sleep', () => {
    expect(rights.checkStep(dispatcher, { kind: 'wake', agentId: 'lead' })).toBeNull();
    expect(rights.checkStep(dispatcher, { kind: 'sleep', agentId: 'pm' })).toBeNull();
    expect(rights.checkStep(dispatcher, { kind: 'message', agentId: 'qa', text: 'x' })).toMatch(/agent\.message on that agent/);
    expect(rights.checkStep(dispatcher, { kind: 'quick', projectId: 'p1', prompt: 'x' })).toMatch(/can’t start quick agents/);
    expect(rights.checkStep(dispatcher, { kind: 'notify', text: 'x' })).toBeNull();
    // Telling itself (#3042).
    expect(rights.checkStep(dispatcher, { kind: 'message', agentId: 'disp', text: 'x' })).toBeNull();
    expect(rights.checkStep(dispatcher, { kind: 'wake', agentId: 'disp' })).toBeNull();
    expect(rights.checkStep(dispatcher, { kind: 'sleep', agentId: 'disp' })).toBe('The Dispatcher’s actions can’t put it to sleep.');
    dispatcherId = undefined;
    expect(rights.checkStep(dispatcher, { kind: 'wake', agentId: 'lead' })).toBe('The Dispatcher can’t act on that agent.');
  });

  it('an agent\'s actions reach the Dispatcher only over a wire to it, like any agent', () => {
    expect(rights.checkStep(lead, { kind: 'message', agentId: 'disp', text: 'x' })).toMatch(/agent\.message on that agent/);
  });
});

describe('an action does what its owner may: what it watches', () => {
  it('uses agent.read on quick identities with the existing parent relation, not the parent connection', () => {
    const finish = (agentId: string): ActionTrigger => ({ kind: 'event', event: 'agent.quick_finished', source: { kind: 'agent', agentId } });
    expect(rights.checkSource(user, finish('qa'))).toBeNull();
    expect(rights.checkSource(lead, finish('quick-owned'))).toBeNull();
    expect(rights.checkSource(pm, finish('quick-owned'))).toMatch(/agent\.read/);
    expect(rights.checkSource(lead, finish('qa'))).toMatch(/agent\.read/);
    saved.set('lead', { changes: [{ action: 'agent.read', target: { kind: 'my_helpers' }, mode: 'ask' }] });
    expect(rights.checkSource(lead, finish('quick-owned'))).toMatch(/agent\.read.*Ask first/);
    saved.set('lead', { changes: [{ action: 'agent.read', target: { kind: 'my_helpers' }, mode: 'off' }] });
    expect(rights.checkSource(lead, finish('quick-owned'))).toMatch(/agent\.read/);
  });
  it('requires an explicit activity grant independently of each watched agent read permission', () => {
    const any: ActionTrigger = { kind: 'event', event: 'agent.turn_ended', source: { kind: 'any' } };
    expect(rights.checkSource(user, any)).toBeNull();
    expect(rights.checkSource(dispatcher, any)).toBeNull();
    saved.set('disp', { changes: [{ action: 'agent.watch', target: { kind: 'app' }, mode: 'ask' }] });
    expect(rights.checkSource(dispatcher, any)).toMatch(/agent\.watch.*Ask first/);
    saved.set('disp', { changes: [{ action: 'agent.watch', target: { kind: 'app' }, mode: 'off' }] });
    expect(rights.checkSource(dispatcher, any)).toMatch(/agent\.watch/);
    expect(rights.checkSource(lead, any)).toMatch(/agent\.watch/);
    saved.set('lead', { changes: [{ action: 'agent.watch', target: { kind: 'app' }, mode: 'allow' }] });
    expect(rights.checkSource(lead, any)).toBeNull();
    expect(rights.checkSource(lead, watchAgent('qa'))).toMatch(/agent\.read/);
    expect(rights.checkSource(lead, watchAgent('pm'))).toBeNull();
    saved.set('lead', { changes: [{ action: 'agent.watch', target: { kind: 'app' }, mode: 'ask' }] });
    expect(rights.checkSource(lead, any)).toMatch(/Ask first/);
  });

  it('ignores schedules and one-time actions, and lets people watch anything', () => {
    expect(rights.checkSource(lead, daily)).toBeNull();
    expect(rights.checkSource(user, watchAgent('qa'))).toBeNull();
    expect(rights.checkSource(user, watchProject('p2'))).toBeNull();
  });

  it('an agent watches itself, its helpers, connected agents, its own project and app events', () => {
    expect(rights.checkSource(lead, watchAgent('lead'))).toBeNull();
    expect(rights.checkSource(lead, watchAgent('h1'))).toBeNull();
    expect(rights.checkSource(lead, watchAgent('pm'))).toBeNull();
    expect(rights.checkSource(lead, watchAgent('qa'))).toMatch(/agent\.read on that agent/);
    expect(rights.checkSource(lead, watchProject('p1'))).toBeNull();
    expect(rights.checkSource(lead, watchProject('p2'))).toMatch(/project\.read on that project/);
    expect(rights.checkSource(lead, appStarts)).toBeNull();
  });

  it('a helper watches itself and its own project, as its permissions allow', () => {
    expect(rights.checkSource(helper, watchAgent('h1'))).toBeNull();
    expect(rights.checkSource(helper, watchAgent('pm'))).toMatch(/agent\.read/);
    expect(rights.checkSource(helper, watchProject('p1'))).toBeNull();
  });

  it('the Dispatcher watches any agent it may read, app events and any project', () => {
    expect(rights.checkSource(dispatcher, watchAgent('lead'))).toBeNull();
    expect(rights.checkSource(dispatcher, watchAgent('qa'))).toBeNull();
    expect(rights.checkSource(dispatcher, appStarts)).toBeNull();
    expect(rights.checkSource(dispatcher, projectAdded('p2'))).toBeNull();
  });
});

describe('how many actions', () => {
  it('limits agents, helpers and the Dispatcher, not people', () => {
    expect(rights.maxActions(lead)).toBe(MAX_ACTIONS.agent);
    expect(rights.maxActions(helper)).toBe(MAX_ACTIONS.helper);
    expect(rights.maxActions(dispatcher)).toBe(MAX_ACTIONS.dispatcher);
    expect(rights.maxActions(user)).toBeNull();
    expect(MAX_ACTIONS).toEqual({ agent: 20, helper: 5, dispatcher: 50 });
  });
});

it('refuses remote wake/sleep and fails closed without remote observation facts', () => {
  const agentId = `worker@${'aa:'.repeat(15)}aa`;
  expect(rights.checkStep(user, { kind: 'message', agentId, text: 'hi' })).toMatch(/agent or Dispatcher/);
  expect(rights.checkStep(lead, { kind: 'wake', agentId })).toMatch(/message steps/);
  expect(rights.checkStep(lead, { kind: 'sleep', agentId })).toMatch(/message steps/);
  expect(rights.checkSource(user, watchAgent(agentId))).toMatch(/Remote agent observation/);
});

// #3672: a member agent or a bound Dispatcher may watch its own board, as the board read tools allow.
describe('board sources for agent and Dispatcher owners (#3672)', () => {
  type Mode = 'allow' | 'ask';
  let members = new Set<string>();
  let read: Record<string, Mode> = {};
  let byId = new Set<string>();
  let onHost = true;
  const boardRights = createGrantRights({
    agentName: (id) => id, parentOf: () => undefined, isConnected: () => false, agentProjectId: () => 'p1',
    dispatcherAgentId: () => 'disp', canStartAgents: () => false, agentAccess: () => 'ask',
    agentProjectPath: () => '/p1', projectPath: () => '/p1',
    grantsOf: (id): Grant[] => [
      ...(read[id] ? [{ action: 'group_project.read', target: { kind: 'group_project', role: 'member' }, mode: read[id] } as Grant] : []),
      ...(byId.has(id) ? [{ action: 'group_project.read', target: { kind: 'group_project', id: 'gp1' }, mode: 'allow' } as Grant] : []),
    ],
    groupProject: (id) => (onHost && id === 'gp1' ? { members, actions: true, deliver: true, wake: false, projectIds: new Set(['p1']) } : undefined),
  });
  const board = (groupProjectId: string): ActionTrigger => ({ kind: 'event', event: 'group_project.message_posted', source: { kind: 'group_project', groupProjectId } });
  const a = { kind: 'agent', agentId: 'a' } as const;
  const b = { kind: 'agent', agentId: 'b' } as const;
  beforeEach(() => { members = new Set(['a']); read = { a: 'allow' }; byId = new Set(); onHost = true; });

  it('allows a current member on the host holding read (control 1)', () => {
    expect(boardRights.checkSource(a, board('gp1'))).toBeNull();
  });
  it('refuses Ask first and Off (controls 2, 3)', () => {
    read.a = 'ask';
    expect(boardRights.checkSource(a, board('gp1'))).toMatch(/Ask first.*nobody there to ask/);
    delete read.a;
    expect(boardRights.checkSource(a, board('gp1'))).toMatch(/group_project\.read/);
  });
  it('refuses a non-member, with a by-id grant or role read (controls 4, 5)', () => {
    byId.add('b');
    expect(boardRights.checkSource(b, board('gp1'))).toMatch(/can’t watch that group project’s board/);
    byId.clear();
    read.b = 'allow';
    expect(boardRights.checkSource(b, board('gp1'))).toMatch(/can’t watch that group project’s board/);
  });
  it('reads the same for another group, an unknown one and off the host (controls 6, 7)', () => {
    const other = boardRights.checkSource(a, board('gp2'));
    expect(other).toMatch(/can’t watch that group project’s board/);
    onHost = false;
    expect(boardRights.checkSource(a, board('gp1'))).toBe(other);
  });
  it('lets a person watch a board hosted here, never Clubhouse (control 9)', () => {
    expect(boardRights.checkSource({ kind: 'user' }, board('gp1'))).toBeNull();
    // Another group, an unknown one, or one off this computer: as Settings sees it, not there.
    expect(boardRights.checkSource({ kind: 'user' }, board('gp2'))).toBe('That group project isn\u2019t on this computer.');
    expect(boardRights.checkSource({ kind: 'app' }, board('gp1'))).toBe('Only that group project can own an Action watching its board.');
    onHost = false;
    expect(boardRights.checkSource({ kind: 'user' }, board('gp1'))).toBe('That group project isn\u2019t on this computer.');
    expect(boardRights.checkSource({ kind: 'app' }, board('gp1'))).toBe('Only that group project can own an Action watching its board.');
  });
  it('the Dispatcher: refused unbound even with a by-id grant, allowed bound with read', () => {
    byId.add('disp');
    expect(boardRights.checkSource({ kind: 'dispatcher' }, board('gp1'))).toMatch(/can’t watch that group project’s board/);
    members.add('disp');
    read.disp = 'allow';
    byId.clear();
    expect(boardRights.checkSource({ kind: 'dispatcher' }, board('gp1'))).toBeNull();
  });
  it('steps that act as the group stay the group’s (control 11)', () => {
    expect(boardRights.checkStep(a, { kind: 'group_post', topic: 'general', text: 'x' })).toBe('Only a group project may run this step.');
  });
});

describe('remote agent sources use host read authority and owner grants', () => {
  const target = `worker@${'aa:'.repeat(15)}aa`;
  it('admits human/app owners only after target verification and requires agent.read for agents and Dispatcher', () => {
    remoteRefusal = null;
    remoteConnected = true;
    expect(rights.checkSource(user, watchAgent(target))).toBeNull();
    expect(rights.checkSource({ kind: 'app' }, watchAgent(target))).toBeNull();
    expect(rights.checkSource(lead, watchAgent(target))).toBeNull();
    expect(rights.checkSource(dispatcher, watchAgent(target))).toBeNull();
    for (const mode of ['off', 'ask'] as const) {
      saved.set('lead', { changes: [{ action: 'agent.read', target: { kind: 'connected' }, mode }] });
      expect(rights.checkSource(lead, watchAgent(target))).toContain('agent.read');
      saved.set('disp', { changes: [{ action: 'agent.read', target: { kind: 'connected' }, mode }, { action: 'agent.read', target: { kind: 'any' }, mode }] });
      expect(rights.checkSource(dispatcher, watchAgent(target))).toContain('agent.read');
    }
  });
  it('does not let a broad grant bypass the host connection refusal', () => {
    saved.set('lead', { changes: [{ action: 'agent.read', target: { kind: 'any' }, mode: 'allow' }] });
    remoteRefusal = 'This Action needs an active connection from its local owner to the remote agent.';
    expect(rights.checkSource(lead, watchAgent(target))).toContain('connection');
    remoteRefusal = 'The target computer is unknown or no longer in the Annex Network.';
    expect(rights.checkSource(user, watchAgent(target))).toContain('unknown');
  });
});
