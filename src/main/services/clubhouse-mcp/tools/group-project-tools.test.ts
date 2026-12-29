const rosterFx = vi.hoisted(() => ({ describe: vi.fn(async () => ({ status: 'unavailable', reason: 'unsupported' })) }));
vi.mock('../../group-project-roster', () => ({ groupProjectRoster: rosterFx }));
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// What the gate decides is covered in mcp-call-gate.test.ts and test/mcp-off.
const gateClosed = vi.hoisted(() => new Set<string>());
vi.mock('../mcp-call-gate', async (original) => ({ ...await original<typeof import('../mcp-call-gate')>(), mcpCallAccess: (id: string) => (gateClosed.has(id) ? 'closed' : 'open') }));

const mockIsStopping = vi.hoisted(() => vi.fn((_id?: unknown) => false));
vi.mock('../../group-project-host', async () =>
  (await import('../../__tests__/group-project-host-passthrough')).passthroughHostModule());
vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: () => '/tmp/test-clubhouse',
  },
}));

const store = new Map<string, string>();
vi.mock('fs/promises', () => ({
  mkdir: vi.fn().mockResolvedValue(undefined),
  access: vi.fn(async (p: string) => {
    if (!store.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  }),
  readFile: vi.fn(async (p: string) => {
    const data = store.get(p);
    if (!data) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return data;
  }),
  writeFile: vi.fn(async (p: string, content: string) => {
    store.set(p, content);
  }),
}));

// Lead and admin are grants on one group project (#3360), kept here instead of agent-grants.json.
const grantFx = vi.hoisted(() => ({ changes: new Map<string, unknown>() }));
const groupForwardFx = vi.hoisted(() => ({ forward: vi.fn(), followUp: vi.fn((_caller: string, _id: unknown) => undefined as undefined | { refuse: true; code: string; message: string }) }));
vi.mock('../../annex-agent-calls', async original => ({ ...await original<typeof import('../../annex-agent-calls')>(),
  forwardGroupAgentCall: groupForwardFx.forward, groupCallFollowUpRefusal: groupForwardFx.followUp,
}));
vi.mock('../../agent-grants-store', () => ({
  getAgentGrantChanges: (id: string) => grantFx.changes.get(id),
  getAgentGrantRevision: (id: string) => JSON.stringify(grantFx.changes.get(id)) ?? 'legacy',
  listAgentsWithGrantChanges: () => [...grantFx.changes.keys()],
  updateAgentGrantChanges: async (id: string, fn: (current: unknown) => unknown) => {
    const next = fn(grantFx.changes.get(id));
    if (next) grantFx.changes.set(id, next); else grantFx.changes.delete(id);
    return next;
  },
}));

/** Make an agent lead and admin of a group project, as a person does on the permissions page. */
function grantLead(agentId: string, groupProjectId: string): void {
  grantFx.changes.set(agentId, { changes: (['group_project.lead', 'group_project.admin'] as const).map((action) => (
    { action, target: { kind: 'group_project', id: groupProjectId }, mode: 'allow', by: 'user' }
  )) });
}

vi.mock('../../log-service', () => ({
  appLog: vi.fn(),
}));
vi.mock('../../settings-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../settings-store')>(),
  replaceFile: vi.fn(async (file: string, body: string) => {
    const fsp = await import('fs/promises');
    await fsp.writeFile(file, body, 'utf-8');
  }),
}));

const mockPtyWrite = vi.fn();
const mockIsRunning = vi.fn().mockReturnValue(false);
vi.mock('../../pty-manager', () => ({
  write: (...args: unknown[]) => mockPtyWrite(...args),
  getBuffer: vi.fn(() => ''),
  isRunning: (...args: unknown[]) => mockIsRunning(...args),
  isStopping: (...args: unknown[]) => mockIsStopping(...args),
}));

const mockSpawnAgent = vi.fn().mockResolvedValue(undefined);
const mockKillAgent = vi.fn().mockResolvedValue(undefined);
vi.mock('../../agent-system', () => ({
  spawnAgent: (...args: unknown[]) => mockSpawnAgent(...args),
  killAgent: (...args: unknown[]) => mockKillAgent(...args),
  isHeadlessAgent: vi.fn().mockReturnValue(false),
  isAgentRunning: (...args: unknown[]) => mockIsRunning(...args),
  isAgentStopping: (...args: unknown[]) => mockIsStopping(...args),
  waitForAgentStopped: vi.fn().mockResolvedValue(true),
}));

const mockListHelpers = vi.fn().mockResolvedValue([]);
vi.mock('../../helper-index', () => ({
  listHelpersEverywhere: (...args: unknown[]) => mockListHelpers(...args),
}));

const mockBroadcastToAllWindows = vi.fn();
vi.mock('../../../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {},
  broadcastToAllWindows: (...args: unknown[]) => mockBroadcastToAllWindows(...args),
}));

const mockListDurable = vi.fn().mockResolvedValue([]);
vi.mock('../../agent-config', () => ({
  listDurable: (...args: unknown[]) => mockListDurable(...args),
  peekDurableConfigs: (...args: unknown[]) => mockListDurable(...args),
  getDurableConfig: async (project: string, id: string) => (await mockListDurable(project)).find((agent: { id: string }) => agent.id === id) ?? null,
}));

const mockProjectList = vi.fn().mockResolvedValue([]);
vi.mock('../../project-store', () => ({
  list: (...args: unknown[]) => mockProjectList(...args),
}));

import { _resetForTesting as resetToolRegistry } from '../tool-registry';
import { bindingManager } from '../binding-manager';
import { _resetAllBoardsForTesting, getBulletinBoard } from '../../group-project-bulletin';
import { groupProjectRegistry } from '../../group-project-registry';
import { groupProjectHost } from '../../group-project-host';
import { agentRegistry } from '../../agent-registry';
import { clearChatRuntimes, registerChatRuntime } from '../../agent-runtime';
import { registerGroupProjectTools, resolveGroupProjectMemberArgs } from './group-project-tools';
import { NEW_CHANNEL_NAME_MESSAGE } from '../../group-project-delivery';
import { checkToolGrant } from '../grant-check';
import * as toolRegistry from '../tool-registry';
import { getScopedToolList, callTool, buildToolName, listToolGrants, registerToolTemplate } from '../tool-registry';
import type { McpBinding } from '../types';
import type { AgentRuntime, ChatSessionState } from '../../../../shared/chat';

function makeBinding(overrides: Partial<McpBinding> & { agentId: string; targetId: string }): McpBinding {
  return { label: 'Test', targetKind: 'group-project', ...overrides };
}

function groupToolName(descriptor: McpBinding, suffix: string): string {
  const live = bindingManager.getBindingsForAgent(descriptor.agentId).find(b => b.targetId === descriptor.targetId);
  if (!live) throw new Error(`Missing test binding: ${descriptor.agentId} -> ${descriptor.targetId}`);
  return buildToolName(live, suffix);
}

describe('GroupProjectTools', () => {
  beforeEach(() => {
    grantFx.changes.clear();
    store.clear();
    mockPtyWrite.mockClear();
    mockIsRunning.mockReturnValue(false);
    mockSpawnAgent.mockClear();
    mockSpawnAgent.mockResolvedValue(undefined);
    mockKillAgent.mockClear();
    mockKillAgent.mockResolvedValue(undefined);
    mockBroadcastToAllWindows.mockClear();
    mockListDurable.mockReset();
    mockListDurable.mockResolvedValue([]);
    mockProjectList.mockReset();
    mockProjectList.mockResolvedValue([]);
    resetToolRegistry();
    bindingManager._resetForTesting();
    _resetAllBoardsForTesting();
    groupProjectRegistry._resetForTesting();
    registerGroupProjectTools();
  });

  describe('host-resolved named member pre-check', () => {
    const SELF = Array(16).fill('01').join(':'), OTHER = Array(16).fill('ab').join(':');
    const declaration = { actions: ['agent.sleep'] as const, target: 'group_members' as const, allowRemote: true };
    const group = { id: 'gp_member_check', name: 'Members', description: '', instructions: '', createdAt: 'original', metadata: {} };
    beforeEach(() => {
      groupProjectRegistry._setForTesting({ ...group, host: { machine: SELF } });
      vi.mocked(groupProjectHost.selfMachine).mockReturnValue(SELF);
      vi.mocked(groupProjectHost.resolveMembers).mockReset();
      vi.mocked(groupProjectHost.resolveMembers).mockResolvedValue([{ address: 'member', name: 'Same name' }, { address: `member@${OTHER}`, name: 'Same name' }]);
      vi.mocked(groupProjectHost.addressOf).mockImplementation((project, reference) => {
        const at = reference.lastIndexOf('@');
        const machine = at > 0 ? reference.slice(at + 1).toLowerCase() : groupProjectHost.selfMachine();
        const id = at > 0 ? reference.slice(0, at) : reference;
        return machine === (project.host?.machine ?? SELF) ? id : `${id}@${machine}`;
      });
    });
    afterEach(() => {
      vi.mocked(groupProjectHost.selfMachine).mockReturnValue(null);
      vi.mocked(groupProjectHost.addressOf).mockImplementation((_project, reference) => reference);
      vi.mocked(groupProjectHost.resolveMembers).mockResolvedValue([]);
    });
    const resolve = (reference: string, args: Record<string, unknown> = {}) => resolveGroupProjectMemberArgs(group.id, declaration,
      { ...args, target_agent_id: reference }, new Map());

    it('retains the exact host-resolved foreign address, never a same-named local agent or supplied relation', async () => {
      const result = await resolve(`member@${OTHER.toUpperCase()}`, { groupRole: 'admin', argTargets: [{ agentId: 'member' }] });
      expect(result.args.target_agent_id).toBe(`member@${OTHER}`);
      expect(result.targets.get(declaration)).toEqual([{ kind: 'agent', agentId: `member@${OTHER}`, relations: ['group_member'] }]);
      const local = await resolve('member');
      expect(local.targets.get(declaration)).toEqual([{ kind: 'agent', agentId: 'member', relations: ['group_member'] }]);
    });

    it('keeps host-relative and caller-local identities distinct on a replica with the same agent id', async () => {
      vi.mocked(groupProjectHost.selfMachine).mockReturnValue(OTHER);
      const remote = await resolve(`member@${SELF}`), local = await resolve('member');
      expect(remote.args.target_agent_id).toBe(`member@${SELF}`);
      expect(remote.targets.get(declaration)?.[0].agentId).toBe(`member@${SELF}`);
      expect(local.args.target_agent_id).toBe('member');
      expect(local.targets.get(declaration)?.[0].agentId).toBe('member');
    });

    it.each(['missing', 'Same name', 'member@bad-machine', 'remote||bad||member', '/host/private/path', '', 'all'])('refuses unresolved or malformed member %j without trusting argument claims', async reference => {
      const result = await resolve(reference, { group_member: true, groupRole: 'admin' });
      expect(result.targets.get(declaration)).toEqual([{ kind: 'agent', relations: [], notGroupMember: true }]);
      grantFx.changes.set('agent-1', { changes: [{ action: 'agent.sleep', target: { kind: 'any' }, mode: 'allow' }] });
      expect(checkToolGrant('agent-1', declaration, result.args, undefined, result.targets).ok).toBe(false);
    });

    it('refuses duplicate member rows and unavailable membership without exposing their details', async () => {
      vi.mocked(groupProjectHost.resolveMembers).mockResolvedValueOnce([{ address: 'member', name: 'first' }, { address: 'member', name: 'private row' }]);
      expect((await resolve('member')).targets.get(declaration)?.[0].notGroupMember).toBe(true);
      vi.mocked(groupProjectHost.resolveMembers).mockRejectedValueOnce(new Error('/private/catalog unavailable'));
      const unavailable = await resolve('member');
      expect(unavailable.targets.get(declaration)?.[0].notGroupMember).toBe(true);
      expect(JSON.stringify([...unavailable.targets.values()])).not.toMatch(/private|catalog|member@/);
    });

    it.each(['replace', 'host', 'identity'] as const)('refuses %s retirement during member discovery', async change => {
      vi.mocked(groupProjectHost.resolveMembers).mockImplementationOnce(async () => {
        await Promise.resolve();
        if (change === 'replace') groupProjectRegistry._setForTesting({ ...group, host: { machine: SELF }, createdAt: 'replacement' });
        else if (change === 'host') groupProjectRegistry.getSync(group.id)!.host = { machine: OTHER };
        else vi.mocked(groupProjectHost.selfMachine).mockReturnValue(OTHER);
        return [{ address: 'member', name: 'Member' }];
      });
      expect((await resolve('member')).targets.get(declaration)?.[0].notGroupMember).toBe(true);
    });
    it('retains the same published group lifetime across an unchanged replica object refresh', async () => {
      vi.mocked(groupProjectHost.resolveMembers).mockImplementationOnce(async () => {
        await Promise.resolve(); groupProjectRegistry._setForTesting({ ...group, host: { machine: SELF } });
        return [{ address: `member@${OTHER}`, name: 'Member' }];
      });
      expect((await resolve(`member@${OTHER}`)).targets.get(declaration)?.[0].agentId).toBe(`member@${OTHER}`);
    });

    it('leaves ordinary local/no-hook declarations byte-identical without reading membership', async () => {
      const args = { target_agent_id: 'member' }, targets = new Map();
      const result = await resolveGroupProjectMemberArgs(group.id, { ...declaration, allowRemote: false }, args, targets);
      expect(result.args).toBe(args); expect(result.targets).toBe(targets);
      expect(groupProjectHost.resolveMembers).not.toHaveBeenCalled();
    });

    it('feeds the real callTool grant check and handler the same concrete address, without granting execution', async () => {
      const handler = vi.fn(async (_group: string, _caller: string, args: Record<string, unknown>) => ({ content: [{ type: 'text' as const, text: String(args.target_agent_id) }] }));
      // Inert opt-in fixture only. No native lifecycle declaration is enabled remotely by this preparation.
      registerToolTemplate('group-project', 'member_probe', { description: 'Probe', inputSchema: { type: 'object', properties: { target_agent_id: { type: 'string' } }, required: ['target_agent_id'] } }, handler, { grant: declaration });
      const binding = { agentId: 'agent-1', targetId: group.id, targetKind: 'group-project' as const, label: 'Members' };
      bindingManager.bind('agent-1', binding);
      const tool = groupToolName(binding, 'member_probe');
      grantFx.changes.set('agent-1', { changes: [{ action: 'agent.sleep', target: { kind: 'group_members' }, mode: 'allow' }] });
      expect((await callTool('agent-1', tool, { target_agent_id: `member@${OTHER}` })).isError).not.toBe(true);
      expect(handler).toHaveBeenCalledWith(group.id, 'agent-1', { target_agent_id: `member@${OTHER}` });
      handler.mockClear();
      grantFx.changes.set('agent-1', { changes: [{ action: 'agent.sleep', target: { kind: 'group_members' }, mode: 'off' }] });
      expect((await callTool('agent-1', tool, { target_agent_id: `member@${OTHER}` })).isError).toBe(true);
      expect(handler).not.toHaveBeenCalled();
      expect(mockSpawnAgent).not.toHaveBeenCalled(); expect(mockKillAgent).not.toHaveBeenCalled(); expect(mockPtyWrite).not.toHaveBeenCalled();
    });

    it('refuses a missing member before a local Ask prompt or handler even under broad permission', async () => {
      const handler = vi.fn();
      registerToolTemplate('group-project', 'member_probe', { description: 'Probe', inputSchema: { type: 'object' } }, handler, { grant: declaration });
      const binding = { agentId: 'agent-1', targetId: group.id, targetKind: 'group-project' as const, label: 'Members' };
      bindingManager.bind('agent-1', binding);
      grantFx.changes.set('agent-1', { changes: [{ action: 'agent.sleep', target: { kind: 'any' }, mode: 'ask' }] });
      const { listGrantRequests, _resetGrantRequestsForTesting } = await import('../../grant-requests');
      _resetGrantRequestsForTesting();
      try {
        expect((await callTool('agent-1', groupToolName(binding, 'member_probe'), { target_agent_id: `missing@${OTHER}`, group_member: true })).isError).toBe(true);
        expect(handler).not.toHaveBeenCalled(); expect(listGrantRequests()).toEqual([]);
      } finally { _resetGrantRequestsForTesting(); }
    });

    describe('opt-in remote lifecycle caller dispatch', () => {
      const register = (suffix: 'sleep_agent' | 'wake_agent' | 'compact_agent' | 'clear_agent' = 'sleep_agent') => {
        const action = suffix === 'sleep_agent' ? 'agent.sleep' : suffix === 'wake_agent' ? 'agent.wake' : 'agent.reset';
        resetToolRegistry();
        const handler = vi.fn();
        registerToolTemplate('group-project', suffix, { description: 'Sleep', inputSchema: { type: 'object', properties: { target_agent_id: { type: 'string' }, force: { type: 'boolean' }, resume: { type: 'boolean' }, group_call_id: { type: 'string' }, approval_request_ids: { type: 'array', items: { type: 'string' } } }, required: ['target_agent_id'] } }, handler,
          { grant: [{ actions: ['group_project.lead'], target: 'bound' }, { ...declaration, actions: [action] }] });
        groupProjectRegistry._setForTesting({ ...group, scope: { level: 'app', reach: 'network' }, host: { machine: SELF } });
        const binding = { agentId: 'agent-1', targetId: group.id, targetKind: 'group-project' as const, label: 'Members' };
        bindingManager.bind('agent-1', binding);
        groupForwardFx.forward.mockReset(); groupForwardFx.followUp.mockReset(); groupForwardFx.followUp.mockReturnValue(undefined);
        grantFx.changes.set('agent-1', { changes: [
          { action: 'group_project.lead', target: { kind: 'group_project', id: group.id }, mode: 'allow' },
          { action, target: { kind: 'group_members' }, mode: 'allow' },
        ] });
        return { binding, handler, tool: groupToolName(binding, suffix) };
      };
      it.each([
        ['sleep_agent', { force: true }, { force: true }],
        ['wake_agent', { resume: true }, { resume: true }],
        ['compact_agent', {}, {}],
        ['clear_agent', {}, {}],
      ] as const)('pins %s wire args and original explicit follow-up identity without a local handler', async (suffix, input, expected) => {
        const { tool, handler } = register(suffix);
        groupForwardFx.forward.mockImplementation(async (_caller, target, _intent, action, args, options) => {
          expect(target).toBe(`member@${OTHER}`); expect(action).toBe(suffix); expect(args).toEqual(expected);
          expect(options).toMatchObject({ callId: 'original-call', requestIds: ['opaque'], dispose: expect.any(Function) });
          expect(options.current()).toBe(true); expect(await options.authorize()).toBe(true);
          return { content: [{ type: 'text', text: 'submitted' }] };
        });
        expect((await callTool('agent-1', tool, { target_agent_id: `member@${OTHER}`, ...input, group_call_id: 'original-call', approval_request_ids: ['opaque'] })).isError).not.toBe(true);
        expect(groupForwardFx.forward).toHaveBeenCalledOnce(); expect(handler).not.toHaveBeenCalled();
      });

      it.each(['lead', 'reset', 'disabled'] as const)('compact refuses missing %s admission before transport', async missing => {
        const { tool, handler } = register('compact_agent');
        if (missing === 'disabled') bindingManager.setDisabledTools('agent-1', group.id, ['compact_agent']);
        else grantFx.changes.set('agent-1', { changes: [
          { action: 'group_project.lead', target: { kind: 'group_project', id: group.id }, mode: missing === 'lead' ? 'off' : 'allow' },
          { action: 'agent.reset', target: { kind: 'group_members' }, mode: missing === 'reset' ? 'off' : 'allow' },
        ] });
        expect((await callTool('agent-1', tool, { target_agent_id: `member@${OTHER}` })).isError).toBe(true);
        expect(groupForwardFx.forward).not.toHaveBeenCalled(); expect(handler).not.toHaveBeenCalled();
      });

      it.each(['lead', 'reset', 'disabled'] as const)('clear refuses missing %s admission before transport', async missing => {
        const { tool, handler } = register('clear_agent');
        if (missing === 'disabled') bindingManager.setDisabledTools('agent-1', group.id, ['clear_agent']);
        else grantFx.changes.set('agent-1', { changes: [
          { action: 'group_project.lead', target: { kind: 'group_project', id: group.id }, mode: missing === 'lead' ? 'off' : 'allow' },
          { action: 'agent.reset', target: { kind: 'group_members' }, mode: missing === 'reset' ? 'off' : 'allow' },
        ] });
        expect((await callTool('agent-1', tool, { target_agent_id: `member@${OTHER}` })).isError).toBe(true);
        expect(groupForwardFx.forward).not.toHaveBeenCalled(); expect(handler).not.toHaveBeenCalled();
      });

      it('passes the exact selected host/member/group and fresh independent grant checks to the distinct forwarder', async () => {
        const { tool, handler } = register();
        groupForwardFx.forward.mockImplementation(async (caller, target, intent, action, args, options) => {
          expect([caller, target, intent, action, args]).toEqual(['agent-1', `member@${OTHER}`, { version: 1, id: group.id, createdAt: group.createdAt, host: SELF }, 'sleep_agent', { force: true }]);
          expect(options.current()).toBe(true); expect(await options.authorize()).toBe(true);
          grantFx.changes.set('agent-1', { changes: [] });
          expect(options.current()).toBe(false); expect(await options.authorize()).toBe(false);
          return { content: [{ type: 'text', text: 'distinct group outcome' }] };
        });
        expect((await callTool('agent-1', tool, { target_agent_id: `member@${OTHER}`, force: true })).isError).not.toBe(true);
        expect(groupForwardFx.forward).toHaveBeenCalledOnce(); expect(handler).not.toHaveBeenCalled();
        expect(mockSpawnAgent).not.toHaveBeenCalled(); expect(mockKillAgent).not.toHaveBeenCalled();
      });
      it.each(['lead', 'member'] as const)('refuses missing local %s permission before the remote forwarder', async missing => {
        const { tool, handler } = register();
        const changes = (grantFx.changes.get('agent-1') as { changes: { action: string }[] }).changes;
        grantFx.changes.set('agent-1', { changes: [
          ...changes.filter(row => row.action !== (missing === 'lead' ? 'group_project.lead' : 'agent.sleep')),
          ...(missing === 'member' ? [{ action: 'agent.sleep', target: { kind: 'group_members' }, mode: 'off' }] : []),
        ] });
        expect((await callTool('agent-1', tool, { target_agent_id: `member@${OTHER}` })).isError).toBe(true);
        expect(groupForwardFx.forward).not.toHaveBeenCalled(); expect(handler).not.toHaveBeenCalled();
      });
      it.each(['sleep_agent', 'compact_agent', 'clear_agent'] as const)('%s refuses a stale or wrong-owner follow-up before member discovery, Ask or dispatch', async suffix => {
        const { tool, handler } = register(suffix);
        const queue = await import('../../grant-requests'); queue._resetGrantRequestsForTesting();
        groupForwardFx.followUp.mockReturnValue({ refuse: true, code: 'group_follow_up_unavailable', message: 'Unavailable.' });
        vi.mocked(groupProjectHost.resolveMembers).mockClear();
        expect((await callTool('agent-1', tool, { target_agent_id: `member@${OTHER}`, group_call_id: 'spent', approval_request_ids: ['opaque'] })).isError).toBe(true);
        expect(groupProjectHost.resolveMembers).not.toHaveBeenCalled(); expect(queue.listGrantRequests()).toEqual([]);
        expect(groupForwardFx.forward).not.toHaveBeenCalled(); expect(handler).not.toHaveBeenCalled();
      });
      it('does not let MCP arguments supply the main-only registration capability', async () => {
        const { tool, handler } = register();
        expect((await callTool('agent-1', tool, { target_agent_id: `member@${OTHER}`, groupWakeRegistration: { beforeRegister: 'claimed', registered: 'claimed' } })).isError).toBe(true);
        expect(groupForwardFx.forward).not.toHaveBeenCalled(); expect(handler).not.toHaveBeenCalled();
      });
      it.each(['unchanged', 'caller', 'policy', 'wire', 'project', 'alias'] as const)('rechecks original %s admission after deferred local Ask preparation', async mode => {
        const { tool, handler } = register();
        const queue = await import('../../grant-requests'), ask = await import('../ask-first');
        queue._resetGrantRequestsForTesting();
        agentRegistry.register('agent-1', { projectPath: '/sender-project', orchestrator: 'claude-code', runtime: 'pty', nonce: 'original' });
        grantFx.changes.set('agent-1', { changes: [
          { action: 'group_project.lead', target: { kind: 'group_project', id: group.id }, mode: 'allow' },
          { action: 'agent.sleep', target: { kind: 'group_members' }, mode: 'ask' },
        ] });
        let release!: () => void, entered!: () => void;
        const ready = new Promise<void>(resolve => { entered = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
        ask.describeCallsForAsk(tool, async () => { entered(); await held; return 'The selected group member.'; });
        try {
          const result = callTool('agent-1', tool, { target_agent_id: `member@${OTHER}` }); await ready;
          if (mode === 'caller') agentRegistry.register('agent-1', { ...agentRegistry.get('agent-1')!, nonce: 'replacement' });
          if (mode === 'policy') grantFx.changes.set('agent-1', { changes: [] });
          if (mode === 'wire') { bindingManager.setDisabledTools('agent-1', group.id, ['sleep_agent']); bindingManager.setDisabledTools('agent-1', group.id, []); }
          if (mode === 'project') agentRegistry.get('agent-1')!.projectPath = '/moved';
          if (mode === 'alias') bindingManager.updateBinding('agent-1', group.id, { label: 'Renamed' });
          release(); expect((await result).isError).toBe(true);
          expect(queue.listGrantRequests()).toHaveLength(mode === 'unchanged' || mode === 'alias' ? 1 : 0);
          expect(groupForwardFx.forward).not.toHaveBeenCalled(); expect(handler).not.toHaveBeenCalled();
        } finally { release?.(); ask.describeCallsForAsk(tool, () => undefined); queue._resetGrantRequestsForTesting(); agentRegistry.untrack('agent-1'); }
      });
    });
  });

  it('every group project tool declares the grant action and target it needs (#3360)', () => {
    const undeclared = listToolGrants().filter((t) => t.kind === 'group-project' && !t.grant).map((t) => t.name);
    expect(undeclared).toEqual([]);
    const lead = listToolGrants().filter((t) => t.kind === 'group-project' && JSON.stringify(t.grant).includes('group_project.lead')).map((t) => t.name).sort();
    expect(lead).toEqual(['clear_agent', 'clear_topic', 'compact_agent', 'delete_messages', 'sleep_agent', 'wake_agent']);
  });

  it('activates only proven sleep/wake/compact/clear remote member declarations, retaining concrete action and lead requirements', () => {
    const tools = listToolGrants().filter(tool => tool.kind === 'group-project');
    for (const name of ['sleep_agent', 'wake_agent', 'compact_agent', 'clear_agent']) {
      const grant = JSON.stringify(tools.find(tool => tool.name === name)?.grant);
      expect(grant).toContain('group_project.lead'); expect(grant).toContain('allowRemote'); expect(grant).toContain('group_members');
      expect(grant).toContain(name === 'sleep_agent' ? 'agent.sleep' : name === 'wake_agent' ? 'agent.wake' : 'agent.reset');
    }
    expect(tools.filter(tool => JSON.stringify(tool.grant).includes('"allowRemote":true')).map(tool => tool.name).sort()).toEqual(['clear_agent', 'compact_agent', 'sleep_agent', 'wake_agent']);
  });

  it('exposes all 14 tools to an admin member', () => {
    groupProjectRegistry._setForTesting({
      id: 'gp_123', name: 'My Project', description: '', instructions: '',
      createdAt: '2020-01-01T00:00:00Z', metadata: {},
    });
    grantLead('agent-1', 'gp_123');
    bindingManager.bind('agent-1', {
      targetId: 'gp_123',
      targetKind: 'group-project',
      label: 'My Project',
      agentName: 'robin',
      targetName: 'My Project',
    });

    const tools = getScopedToolList('agent-1');
    expect(tools).toHaveLength(14);

    const suffixes = tools.map(t => t.name.split('__').pop());
    expect(suffixes).toContain('list_members');
    expect(suffixes).toContain('post_bulletin');
    expect(suffixes).toContain('read_bulletin');
    expect(suffixes).toContain('read_topic');
    expect(suffixes).toContain('get_project_info');
    expect(suffixes).toContain('read_message');
    expect(suffixes).toContain('wake_agent');
    expect(suffixes).toContain('sleep_agent');
    expect(suffixes).toContain('subscribe_topic');
    expect(suffixes).not.toContain('start_polling');
    expect(suffixes).not.toContain('stop_polling');
    expect(suffixes).toContain('clear_agent');
    expect(suffixes).toContain('compact_agent');
    expect(suffixes).toContain('clear_topic');
    expect(suffixes).toContain('delete_messages');
    expect(suffixes).toContain('set_project_info');
  });

  it('exposes only the core tools to a non-admin member', () => {
    groupProjectRegistry._setForTesting({
      id: 'gp_core', name: 'Core', description: '', instructions: '',
      createdAt: '2020-01-01T00:00:00Z', metadata: {},
    });
    grantLead('someone-else', 'gp_core');
    bindingManager.bind('agent-1', {
      targetId: 'gp_core', targetKind: 'group-project', label: 'Core', agentName: 'robin',
    });

    const suffixes = getScopedToolList('agent-1').map(t => t.name.split('__').pop());
    expect(suffixes.sort()).toEqual(
      ['get_project_info', 'list_members', 'post_bulletin', 'read_bulletin', 'read_message', 'read_topic', 'subscribe_topic'].sort(),
    );
    for (const priv of ['wake_agent', 'sleep_agent', 'delete_messages', 'set_project_info']) {
      expect(suffixes).not.toContain(priv);
    }
  });

  it('hides tools disabled at the wire level', () => {
    bindingManager.bind('agent-1', {
      targetId: 'gp_123',
      targetKind: 'group-project',
      label: 'My Project',
      agentName: 'robin',
      targetName: 'My Project',
    });
    bindingManager.setDisabledTools('agent-1', 'gp_123', ['wake_agent', 'sleep_agent', 'clear_agent', 'compact_agent', 'clear_topic', 'delete_messages']);

    const tools = getScopedToolList('agent-1');
    const suffixes = tools.map(t => t.name.split('__').pop());
    expect(suffixes).toContain('list_members');
    expect(suffixes).toContain('post_bulletin');
    expect(suffixes).toContain('read_bulletin');
    expect(suffixes).toContain('read_topic');
    expect(suffixes).toContain('read_message');
    expect(suffixes).toContain('get_project_info');
    expect(suffixes).not.toContain('shoulder_tap');
    expect(suffixes).not.toContain('broadcast');
    expect(suffixes).not.toContain('wake_agent');
    expect(suffixes).not.toContain('sleep_agent');
    expect(suffixes).not.toContain('clear_agent');
    expect(suffixes).not.toContain('compact_agent');
    expect(suffixes).not.toContain('clear_topic');
    expect(suffixes).not.toContain('delete_messages');
  });

  it('tool names use group prefix', () => {
    bindingManager.bind('agent-1', {
      targetId: 'gp_123',
      targetKind: 'group-project',
      label: 'My Project',
      targetName: 'My Project',
    });

    const tools = getScopedToolList('agent-1');
    for (const tool of tools) {
      expect(tool.name).toMatch(/^group__/);
    }
  });

  it('list_members returns connected agents', async () => {
    bindingManager.bind('agent-1', {
      targetId: 'gp_123',
      targetKind: 'group-project',
      label: 'GP',
      agentName: 'robin',
    });
    bindingManager.bind('agent-2', {
      targetId: 'gp_123',
      targetKind: 'group-project',
      label: 'GP',
      agentName: 'falcon',
    });

    const binding = makeBinding({ agentId: 'agent-1', targetId: 'gp_123', targetName: 'GP' });
    const toolName = groupToolName(binding, 'list_members');
    const result = await callTool('agent-1', toolName, {});

    expect(result.isError).toBeFalsy();
    const members = JSON.parse(result.content[0].text!);
    expect(members).toHaveLength(2);
    expect(members.map((m: any) => m.name).sort()).toEqual(['falcon', 'robin']);
  });

  it.each(['list_members', 'get_project_info'])('%s uses the host roster including remote members', async suffix => {
    groupProjectRegistry._setForTesting({ id: 'gp_roster', name: 'Roster', description: '', instructions: '', createdAt: '' });
    bindingManager.bind('agent-1', { targetId: 'gp_roster', targetKind: 'group-project', label: 'Roster' });
    rosterFx.describe.mockResolvedValueOnce({ status: 'available', source: 'live', complete: false, stale: 'offline', members: [
      { agentId: 'remote', key: 'remote@other', machine: 'other', label: 'Twin', machineLabel: 'MBP', thisComputer: false },
    ] } as never);
    const result = await callTool('agent-1', groupToolName(makeBinding({ agentId: 'agent-1', targetId: 'gp_roster', targetName: 'Roster' }), suffix), {});
    const body = JSON.parse(result.content[0].text!);
    const members = Array.isArray(body) ? body : body.members;
    expect(members).toEqual([expect.objectContaining({ address: 'remote@other', name: 'Twin', computer: 'MBP', status: 'unknown' })]);
  });

  it('post_bulletin posts and returns confirmation', async () => {
    bindingManager.bind('agent-1', {
      targetId: 'gp_123',
      targetKind: 'group-project',
      label: 'GP',
      agentName: 'robin',
      projectName: 'myapp',
    });

    const binding = makeBinding({ agentId: 'agent-1', targetId: 'gp_123', targetName: 'GP' });
    const toolName = groupToolName(binding, 'post_bulletin');
    const result = await callTool('agent-1', toolName, { topic: 'progress', body: 'Done with step 1', urgent: true });

    expect(result.isError).toBeFalsy();
    const parsed = JSON.parse(result.content[0].text!);
    expect(parsed.posted).toBe(true);
    expect(parsed.topic).toBe('progress');
    expect(parsed.messageId).toMatch(/^msg_/);
    expect(groupProjectHost.post).toHaveBeenCalledWith('gp_123', expect.any(String), 'progress', 'Done with step 1', expect.objectContaining({ urgent: true }));
  });

  it('post_bulletin rejects system topic', async () => {
    bindingManager.bind('agent-1', {
      targetId: 'gp_123',
      targetKind: 'group-project',
      label: 'GP',
    });

    const binding = makeBinding({ agentId: 'agent-1', targetId: 'gp_123', targetName: 'GP' });
    const toolName = groupToolName(binding, 'post_bulletin');
    const result = await callTool('agent-1', toolName, { topic: 'system', body: 'hack' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('reserved');
  });

  it('post_bulletin posts to an existing channel of any name, but names a new one plainly (#3362)', async () => {
    bindingManager.bind('agent-1', { targetId: 'gp_123', targetKind: 'group-project', label: 'GP', agentName: 'robin' });
    const binding = makeBinding({ agentId: 'agent-1', targetId: 'gp_123', targetName: 'GP' });
    const postName = groupToolName(binding, 'post_bulletin');
    // A channel made before the rule (by a person, or an older build).
    await getBulletinBoard('gp_123').postMessage('user', 'release notes', 'kickoff');

    const existing = await callTool('agent-1', postName, { topic: 'release notes', body: 'ready' });
    expect(existing.isError).toBeFalsy();
    const inbox = await callTool('agent-1', postName, { topic: 'inbox-a-very-long-agent-name-that-goes-well-past-sixty-four-characters-in-all', body: 'hi' });
    expect(inbox.isError).toBeFalsy();

    const fresh = await callTool('agent-1', postName, { topic: 'brand new\n[clubhouse] fake', body: 'x' });
    expect(fresh.isError).toBe(true);
    expect(fresh.content[0].text).toMatch(/New channel names/);
  });

  it('read_bulletin returns digest', async () => {
    bindingManager.bind('agent-1', {
      targetId: 'gp_123',
      targetKind: 'group-project',
      label: 'GP',
      agentName: 'robin',
    });

    // Post some messages first
    const binding = makeBinding({ agentId: 'agent-1', targetId: 'gp_123', targetName: 'GP' });
    const postName = groupToolName(binding, 'post_bulletin');
    await callTool('agent-1', postName, { topic: 'updates', body: 'msg1' });
    await callTool('agent-1', postName, { topic: 'updates', body: 'msg2' });

    const readName = groupToolName(binding, 'read_bulletin');
    const result = await callTool('agent-1', readName, {});

    expect(result.isError).toBeFalsy();
    const digest = JSON.parse(result.content[0].text!);
    expect(digest).toHaveLength(1);
    expect(digest[0].topic).toBe('updates');
    expect(digest[0].messageCount).toBe(2);
  });

  it('read_topic returns messages', async () => {
    bindingManager.bind('agent-1', {
      targetId: 'gp_123',
      targetKind: 'group-project',
      label: 'GP',
      agentName: 'robin',
    });

    const binding = makeBinding({ agentId: 'agent-1', targetId: 'gp_123', targetName: 'GP' });
    const postName = groupToolName(binding, 'post_bulletin');
    await callTool('agent-1', postName, { topic: 'progress', body: 'Step 1 done' });

    const readName = groupToolName(binding, 'read_topic');
    const result = await callTool('agent-1', readName, { topic: 'progress' });

    expect(result.isError).toBeFalsy();
    const messages = JSON.parse(result.content[0].text!);
    expect(messages).toHaveLength(1);
    expect(messages[0].body).toBe('Step 1 done');
    expect(messages[0].sender).toContain('robin');
  });

  it('get_project_info returns project data with members', async () => {
    mockProjectList.mockResolvedValue([{ id: 'project-a', name: 'Project A', path: '/projects/a' }]);
    const project = await groupProjectRegistry.create('InfoProj', { projectId: 'project-a' });
    await groupProjectRegistry.update(project.id, {
      description: 'A test project',
      instructions: 'Follow the rules',
    });

    bindingManager.bind('agent-1', {
      targetId: project.id,
      targetKind: 'group-project',
      label: 'InfoProj',
      agentName: 'robin',
      targetName: 'InfoProj',
    });

    const binding = makeBinding({ agentId: 'agent-1', targetId: project.id, targetName: 'InfoProj' });
    const toolName = groupToolName(binding, 'get_project_info');
    const result = await callTool('agent-1', toolName, {});

    expect(result.isError).toBeFalsy();
    const parsed = JSON.parse(result.content[0].text!);
    expect(parsed.name).toBe('InfoProj');
    expect(parsed.description).toBe('A test project');
    expect(parsed.instructions).toBe('Follow the rules');
    expect(parsed.scope).toEqual({ level: 'project', projectId: 'project-a', reach: 'local' });
    expect(parsed.members).toHaveLength(1);
    expect(parsed.members[0].name).toBe('robin');
  });

  it('get_project_info tells a notices group to react to notices, not to poll (#3618)', async () => {
    groupProjectRegistry._setForTesting({
      id: 'gp_notices', name: 'Notices', description: '', instructions: '',
      createdAt: '2020-01-01T00:00:00Z', metadata: {},
    });
    const binding = makeBinding({ agentId: 'agent-1', targetId: 'gp_notices', targetName: 'Notices' });
    bindingManager.bind('agent-1', binding);

    const result = await callTool('agent-1', groupToolName(binding, 'get_project_info'), {});
    const text: string = JSON.parse(result.content[0].text!).systemInstructions;

    expect(text).toContain('NOTICES:');
    expect(text).toContain('Do not poll the board in a loop');
    expect(text).not.toContain('POLLING:');
    expect(text).not.toContain('each time you poll');
    expect(text).not.toContain('with one lead');
  });


  it('get_project_info explicitly leaves legacy scope unresolved without changing the saved record', async () => {
    groupProjectRegistry._setForTesting({
      id: 'gp_legacy', name: 'Legacy', description: '', instructions: '',
      createdAt: '2020-01-01T00:00:00Z', metadata: {},
    });
    const binding = makeBinding({ agentId: 'agent-1', targetId: 'gp_legacy', targetName: 'Legacy' });
    bindingManager.bind('agent-1', binding);

    const result = await callTool('agent-1', groupToolName(binding, 'get_project_info'), {});

    expect(JSON.parse(result.content[0].text!).scope).toBeNull();
    expect((await groupProjectRegistry.get('gp_legacy'))?.scope).toBeUndefined();
  });

  it('get_project_info returns error for unknown project', async () => {
    bindingManager.bind('agent-1', {
      targetId: 'gp_unknown',
      targetKind: 'group-project',
      label: 'Unknown',
      targetName: 'Unknown',
    });

    const binding = makeBinding({ agentId: 'agent-1', targetId: 'gp_unknown', targetName: 'Unknown' });
    const toolName = groupToolName(binding, 'get_project_info');
    const result = await callTool('agent-1', toolName, {});

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('not found');
  });

  it('list_members includes status field — connected when PTY running', async () => {
    agentRegistry.register('agent-1', {
      projectPath: '/test',
      orchestrator: 'claude-code',
      runtime: 'pty',
    });
    mockIsRunning.mockImplementation((id: string) => id === 'agent-1');

    bindingManager.bind('agent-1', {
      targetId: 'gp_123',
      targetKind: 'group-project',
      label: 'GP',
      agentName: 'robin',
    });

    const binding = makeBinding({ agentId: 'agent-1', targetId: 'gp_123', targetName: 'GP' });
    const toolName = groupToolName(binding, 'list_members');
    const result = await callTool('agent-1', toolName, {});

    const members = JSON.parse(result.content[0].text!);
    expect(members).toHaveLength(1);
    expect(members[0].status).toBe('awake');

    agentRegistry.untrack('agent-1');
  });

  it('list_members shows sleeping status when agent has no live process', async () => {
    // Agent is bound but NOT in registry and NOT running
    bindingManager.bind('agent-1', {
      targetId: 'gp_123',
      targetKind: 'group-project',
      label: 'GP',
      agentName: 'robin',
    });

    const binding = makeBinding({ agentId: 'agent-1', targetId: 'gp_123', targetName: 'GP' });
    const toolName = groupToolName(binding, 'list_members');
    const result = await callTool('agent-1', toolName, {});

    const members = JSON.parse(result.content[0].text!);
    expect(members).toHaveLength(1);
    expect(members[0].status).toBe('asleep');
  });

  it('list_members shows mixed statuses for multiple agents', async () => {
    agentRegistry.register('agent-1', {
      projectPath: '/test',
      orchestrator: 'claude-code',
      runtime: 'pty',
    });
    mockIsRunning.mockImplementation((id: string) => id === 'agent-1');

    bindingManager.bind('agent-1', {
      targetId: 'gp_123',
      targetKind: 'group-project',
      label: 'GP',
      agentName: 'robin',
    });
    bindingManager.bind('agent-2', {
      targetId: 'gp_123',
      targetKind: 'group-project',
      label: 'GP',
      agentName: 'falcon',
    });

    const binding = makeBinding({ agentId: 'agent-1', targetId: 'gp_123', targetName: 'GP' });
    const toolName = groupToolName(binding, 'list_members');
    const result = await callTool('agent-1', toolName, {});

    const members = JSON.parse(result.content[0].text!);
    expect(members).toHaveLength(2);

    const robin = members.find((m: any) => m.name === 'robin');
    const falcon = members.find((m: any) => m.name === 'falcon');
    expect(robin.status).toBe('awake');
    expect(falcon.status).toBe('asleep');

    agentRegistry.untrack('agent-1');
  });

  it('get_project_info includes status in member list', async () => {
    const project = await groupProjectRegistry.create('StatusProj');
    agentRegistry.register('agent-1', {
      projectPath: '/test',
      orchestrator: 'claude-code',
      runtime: 'headless',
    });
    // Headless agent — not in PTY but registered
    mockIsRunning.mockReturnValue(false);

    bindingManager.bind('agent-1', {
      targetId: project.id,
      targetKind: 'group-project',
      label: 'StatusProj',
      agentName: 'robin',
      targetName: 'StatusProj',
    });

    const binding = makeBinding({ agentId: 'agent-1', targetId: project.id, targetName: 'StatusProj' });
    const toolName = groupToolName(binding, 'get_project_info');
    const result = await callTool('agent-1', toolName, {});

    const parsed = JSON.parse(result.content[0].text!);
    expect(parsed.scope).toEqual({ level: 'app', reach: 'local' });
    expect(parsed.members).toHaveLength(1);
    expect(parsed.members[0].status).toBe('awake'); // registered = alive

    agentRegistry.untrack('agent-1');
  });




  describe('resolveSenderLabel (via post_bulletin)', () => {
    it('adds the computer to a colliding sender and leaves existing posts unchanged', async () => {
      const project = await groupProjectRegistry.create('Board');
      bindingManager.bind('agent-1', { targetId: project.id, targetKind: 'group-project', label: 'Board', agentName: 'Twin' });
      const toolName = groupToolName(makeBinding({ agentId: 'agent-1', targetId: project.id, targetName: 'Board' }), 'post_bulletin');
      await callTool('agent-1', toolName, { topic: 'test', body: 'before' });
      rosterFx.describe.mockResolvedValueOnce({ status: 'available', members: [
        { agentId: 'agent-1', key: 'agent-1@one', machine: 'one', label: 'Twin', machineLabel: 'Mac mini', thisComputer: false },
        { agentId: 'agent-2', key: 'agent-2@two', machine: 'two', label: 'Twin', machineLabel: 'Laptop', thisComputer: false },
      ] } as never);
      // The host normalizes its own machine address to a local id; the passthrough keeps it as-is.
      const { groupProjectHost } = await import('../../group-project-host');
      vi.mocked(groupProjectHost.addressOf).mockImplementationOnce((_gp, address) => address === 'agent-1@one' ? 'agent-1' : address);
      await callTool('agent-1', toolName, { topic: 'test', body: 'after' });
      const board = (await import('../../group-project-bulletin')).getBulletinBoard(project.id);
      const messages = await board.getTopicMessages('test');
      expect(messages.find(m => m.body === 'before')?.sender).toBe('Twin@Board');
      expect(messages.find(m => m.body === 'after')?.sender).toBe('Twin (Mac mini)');
    });

    it('uses live registry name when project has been renamed', async () => {
      const project = await groupProjectRegistry.create('OldName');
      bindingManager.bind('agent-1', {
        targetId: project.id,
        targetKind: 'group-project',
        label: 'GP',
        agentName: 'robin',
        projectName: 'OldName',
      });

      // Rename the project
      await groupProjectRegistry.update(project.id, { name: 'NewName' });

      const binding = makeBinding({ agentId: 'agent-1', targetId: project.id, targetName: 'GP' });
      const toolName = groupToolName(binding, 'post_bulletin');
      await callTool('agent-1', toolName, { topic: 'test', body: 'hello' });

      // Message sender should reflect the updated project name
      const board = (await import('../../group-project-bulletin')).getBulletinBoard(project.id);
      const messages = await board.getTopicMessages('test');
      expect(messages[0].sender).toContain('NewName');
    });

    it('writes updated projectName back to the binding', async () => {
      const project = await groupProjectRegistry.create('OldName');
      bindingManager.bind('agent-1', {
        targetId: project.id,
        targetKind: 'group-project',
        label: 'GP',
        agentName: 'robin',
        projectName: 'OldName',
      });

      await groupProjectRegistry.update(project.id, { name: 'NewName' });

      const binding = makeBinding({ agentId: 'agent-1', targetId: project.id, targetName: 'GP' });
      const toolName = groupToolName(binding, 'post_bulletin');
      await callTool('agent-1', toolName, { topic: 'test', body: 'hello' });

      // bindingManager should have the refreshed name
      const bindings = bindingManager.getBindingsForAgent('agent-1');
      expect(bindings[0].projectName).toBe('NewName');
    });

    it('falls back to cached projectName when registry lookup throws', async () => {
      const project = await groupProjectRegistry.create('StableName');
      bindingManager.bind('agent-1', {
        targetId: project.id,
        targetKind: 'group-project',
        label: 'GP',
        agentName: 'robin',
        projectName: 'StableName',
      });

      // Make registry.get throw for this call
      const origGet = groupProjectRegistry.get.bind(groupProjectRegistry);
      vi.spyOn(groupProjectRegistry, 'get').mockRejectedValueOnce(new Error('registry unavailable'));

      const binding = makeBinding({ agentId: 'agent-1', targetId: project.id, targetName: 'GP' });
      const toolName = groupToolName(binding, 'post_bulletin');
      await callTool('agent-1', toolName, { topic: 'test', body: 'hello' });

      vi.spyOn(groupProjectRegistry, 'get').mockImplementation(origGet);

      const board = (await import('../../group-project-bulletin')).getBulletinBoard(project.id);
      const messages = await board.getTopicMessages('test');
      // Should still use cached name
      expect(messages[0].sender).toContain('StableName');
    });
  });


  it('read_bulletin description describes the channel model', async () => {
    const project = await groupProjectRegistry.create('ChanModel');

    bindingManager.bind('agent-1', {
      targetId: project.id,
      targetKind: 'group-project',
      label: 'ChanModel',
      agentName: 'robin',
      targetName: 'ChanModel',
    });

    const tools = getScopedToolList('agent-1');
    const readBulletin = tools.find(t => t.name.split('__').pop() === 'read_bulletin');
    expect(readBulletin).toBeDefined();
    // The legacy "shoulder-tap" topic hint is gone — channel-model guidance replaces it.
    expect(readBulletin!.description).not.toContain('"shoulder-tap" topic');
    expect(readBulletin!.description).toContain('general');
    expect(readBulletin!.description).toContain('control');
    expect(readBulletin!.description).toContain('inbox-<your-name>');
  });

  /* ---------- Agent Control Tools (wake, sleep, polling) ---------- */

  it('wake_agent and sleep_agent are available to a lead', () => {
    groupProjectRegistry._setForTesting({
      id: 'gp_123', name: 'My Project', description: '', instructions: '',
      createdAt: '2020-01-01T00:00:00Z', metadata: {},
    });
    grantLead('agent-1', 'gp_123');
    bindingManager.bind('agent-1', {
      targetId: 'gp_123',
      targetKind: 'group-project',
      label: 'My Project',
      agentName: 'robin',
      targetName: 'My Project',
    });

    const tools = getScopedToolList('agent-1');
    const suffixes = tools.map(t => t.name.split('__').pop());
    expect(suffixes).toContain('wake_agent');
    expect(suffixes).toContain('sleep_agent');
    expect(suffixes).not.toContain('start_polling');
    expect(suffixes).not.toContain('stop_polling');
  });

  it.each(['wake_agent', 'sleep_agent', 'compact_agent', 'clear_agent'] as const)('%s refuses the remote follow-up fields for a member on this computer', async suffix => {
    const project = await groupProjectRegistry.create('LocalFollowUp');
    grantLead('agent-1', project.id);
    agentRegistry.register('agent-2', { projectPath: '/test/proj', orchestrator: 'claude-code', runtime: 'pty' });
    bindingManager.bind('agent-1', { targetId: project.id, targetKind: 'group-project', label: 'LF', agentName: 'robin', targetName: 'LocalFollowUp' });
    bindingManager.bind('agent-2', { targetId: project.id, targetKind: 'group-project', label: 'LF', agentName: 'falcon', targetName: 'LocalFollowUp' });
    const toolName = groupToolName(makeBinding({ agentId: 'agent-1', targetId: project.id, targetName: 'LocalFollowUp' }), suffix);
    mockKillAgent.mockClear(); mockSpawnAgent.mockClear();
    // The registry already refuses a group_call_id for a local member; the tool itself refuses either field.
    expect((await callTool('agent-1', toolName, { target_agent_id: 'agent-2', group_call_id: 'original' })).isError).toBe(true);
    const result = await callTool('agent-1', toolName, { target_agent_id: 'agent-2', approval_request_ids: ['opaque'] });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('another computer');
    expect(mockKillAgent).not.toHaveBeenCalled(); expect(mockSpawnAgent).not.toHaveBeenCalled();
    agentRegistry.untrack('agent-2');
  });

  it('wake_agent returns error for non-member agent', async () => {
    const project = await groupProjectRegistry.create('WakeProj');
    grantLead('agent-1', project.id);

    bindingManager.bind('agent-1', {
      targetId: project.id,
      targetKind: 'group-project',
      label: 'WP',
      agentName: 'robin',
      targetName: 'WakeProj',
    });

    const binding = makeBinding({ agentId: 'agent-1', targetId: project.id, targetName: 'WakeProj' });
    const toolName = groupToolName(binding, 'wake_agent');
    const result = await callTool('agent-1', toolName, { target_agent_id: 'agent-stranger' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('not a member');
  });

  it('wake_agent returns already_running when agent is alive', async () => {
    const project = await groupProjectRegistry.create('WakeRunning');
    grantLead('agent-1', project.id);

    agentRegistry.register('agent-2', { projectPath: '/test', orchestrator: 'claude-code', runtime: 'pty' });
    mockIsRunning.mockImplementation((id: string) => id === 'agent-2');

    bindingManager.bind('agent-1', {
      targetId: project.id,
      targetKind: 'group-project',
      label: 'WR',
      agentName: 'robin',
      targetName: 'WakeRunning',
    });
    bindingManager.bind('agent-2', {
      targetId: project.id,
      targetKind: 'group-project',
      label: 'WR',
      agentName: 'falcon',
      targetName: 'WakeRunning',
    });

    const binding = makeBinding({ agentId: 'agent-1', targetId: project.id, targetName: 'WakeRunning' });
    const toolName = groupToolName(binding, 'wake_agent');
    const result = await callTool('agent-1', toolName, { target_agent_id: 'agent-2' });

    expect(result.isError).toBeFalsy();
    const parsed = JSON.parse(result.content[0].text!);
    expect(parsed.status).toBe('already_running');

    agentRegistry.untrack('agent-2');
  });

  it('wake_agent spawns sleeping agent and broadcasts waking state', async () => {
    const project = await groupProjectRegistry.create('WakeSpawn');
    grantLead('agent-1', project.id);

    // Mock project store and agent config for wake
    mockProjectList.mockResolvedValue([{ id: 'proj_1', path: '/test/proj', name: 'Test' }]);
    mockListDurable.mockResolvedValue([
      { id: 'agent-2', name: 'falcon', model: 'opus', orchestrator: 'claude-code', worktreePath: '/test/proj/wt' },
    ]);

    bindingManager.bind('agent-1', {
      targetId: project.id,
      targetKind: 'group-project',
      label: 'WS',
      agentName: 'robin',
      targetName: 'WakeSpawn',
    });
    bindingManager.bind('agent-2', {
      targetId: project.id,
      targetKind: 'group-project',
      label: 'WS',
      agentName: 'falcon',
      targetName: 'WakeSpawn',
    });

    const binding = makeBinding({ agentId: 'agent-1', targetId: project.id, targetName: 'WakeSpawn' });
    const toolName = groupToolName(binding, 'wake_agent');
    const result = await callTool('agent-1', toolName, {
      target_agent_id: 'agent-2',
      message: 'Start working on Mission 42',
    });

    expect(result.isError).toBeFalsy();
    const parsed = JSON.parse(result.content[0].text!);
    expect(parsed.status).toBe('starting');
    expect(parsed.agentName).toBe('falcon');

    expect(mockSpawnAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'agent-2',
        projectPath: '/test/proj',
        cwd: '/test/proj/wt',
        kind: 'durable',
        mission: 'Start working on Mission 42',
        unattended: true,
      }),
    );
    expect(mockBroadcastToAllWindows).toHaveBeenCalledWith('agent:agent-waking', 'agent-2');
  });

  it('wake_agent can resume the target agent session', async () => {
    const project = await groupProjectRegistry.create('WakeResume');
    grantLead('agent-1', project.id);

    mockProjectList.mockResolvedValue([{ id: 'proj_1', path: '/test/proj', name: 'Test' }]);
    mockListDurable.mockResolvedValue([
      {
        id: 'agent-2',
        name: 'falcon',
        model: 'opus',
        orchestrator: 'claude-code',
        worktreePath: '/test/proj/wt',
        lastSessionId: 'session-123',
        freeAgentMode: true,
      },
    ]);

    bindingManager.bind('agent-1', {
      targetId: project.id,
      targetKind: 'group-project',
      label: 'WR',
      agentName: 'robin',
      targetName: 'WakeResume',
    });
    bindingManager.bind('agent-2', {
      targetId: project.id,
      targetKind: 'group-project',
      label: 'WR',
      agentName: 'falcon',
      targetName: 'WakeResume',
    });

    const binding = makeBinding({ agentId: 'agent-1', targetId: project.id, targetName: 'WakeResume' });
    const toolName = groupToolName(binding, 'wake_agent');
    const result = await callTool('agent-1', toolName, {
      target_agent_id: 'agent-2',
      resume: true,
    });

    expect(result.isError).toBeFalsy();
    const parsed = JSON.parse(result.content[0].text!);
    expect(parsed.resume).toBe(true);
    expect(mockSpawnAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'agent-2',
        resume: true,
        sessionId: 'session-123',
        freeAgentMode: true,
      }),
    );
  });

  it('wake_agent broadcasts wake_failed when spawn fails', async () => {
    const project = await groupProjectRegistry.create('WakeFail');
    grantLead('agent-1', project.id);

    mockProjectList.mockResolvedValue([{ id: 'proj_1', path: '/test/proj', name: 'Test' }]);
    mockListDurable.mockResolvedValue([
      { id: 'agent-2', name: 'falcon', model: 'opus', orchestrator: 'claude-code', worktreePath: '/test/proj/wt' },
    ]);
    mockSpawnAgent.mockRejectedValue(new Error('CLI not available'));

    bindingManager.bind('agent-1', {
      targetId: project.id,
      targetKind: 'group-project',
      label: 'WF',
      agentName: 'robin',
      targetName: 'WakeFail',
    });
    bindingManager.bind('agent-2', {
      targetId: project.id,
      targetKind: 'group-project',
      label: 'WF',
      agentName: 'falcon',
      targetName: 'WakeFail',
    });

    const binding = makeBinding({ agentId: 'agent-1', targetId: project.id, targetName: 'WakeFail' });
    const toolName = groupToolName(binding, 'wake_agent');
    const result = await callTool('agent-1', toolName, { target_agent_id: 'agent-2' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('CLI not available');
    // AGENT_WAKING fires before spawn (transitional state).  AGENT_WAKE_FAILED
    // then transitions the renderer to error.  AGENT_AWOKE must NOT fire on
    // failure — that's broadcast by spawnAgent on success only and is what
    // flips the card from 'waking' to 'running'.
    expect(mockBroadcastToAllWindows).toHaveBeenCalledWith('agent:agent-waking', 'agent-2');
    expect(mockBroadcastToAllWindows).toHaveBeenCalledWith('agent:agent-wake-failed', 'agent-2', 'CLI not available');
    expect(mockBroadcastToAllWindows).not.toHaveBeenCalledWith('agent:agent-awoke', 'agent-2');
  });

  it('sleep_agent stops a connected member via agent lifecycle', async () => {
    const project = await groupProjectRegistry.create('SleepAgent');
    grantLead('agent-1', project.id);

    agentRegistry.register('agent-2', { projectPath: '/test/proj', orchestrator: 'claude-code', runtime: 'pty' });
    mockIsRunning.mockImplementation((id: string) => id === 'agent-2');

    bindingManager.bind('agent-1', {
      targetId: project.id,
      targetKind: 'group-project',
      label: 'SA',
      agentName: 'robin',
      targetName: 'SleepAgent',
    });
    bindingManager.bind('agent-2', {
      targetId: project.id,
      targetKind: 'group-project',
      label: 'SA',
      agentName: 'falcon',
      targetName: 'SleepAgent',
    });

    const binding = makeBinding({ agentId: 'agent-1', targetId: project.id, targetName: 'SleepAgent' });
    const toolName = groupToolName(binding, 'sleep_agent');
    // A terminal agent's turn state is unknown: it needs force.
    mockKillAgent.mockImplementation(async () => { mockIsRunning.mockReturnValue(false); });
    const result = await callTool('agent-1', toolName, { target_agent_id: 'agent-2', force: true });

    expect(result.isError).toBeFalsy();
    const parsed = JSON.parse(result.content[0].text!);
    expect(parsed).toEqual({ agentId: 'agent-2', agentName: 'falcon', status: 'sleeping' });
    // The caller's name becomes the target's sleep reason (#2104).
    expect(mockKillAgent).toHaveBeenCalledWith('agent-2', '/test/proj', 'claude-code', 'agent_tool', { by: 'robin', waitForExit: true });
    expect(mockBroadcastToAllWindows).toHaveBeenCalledWith('agent:agent-sleeping', 'agent-2');

    agentRegistry.untrack('agent-2');
  });

  describe('sleep_agent without force (#2577)', () => {
    const fakeChatRuntime = (state: ChatSessionState) => {
      const snapshot = () => ({
        queuedMessages: [], pendingPermissionIds: state === 'waiting_permission' ? ['approval'] : [],
        pendingQuestionIds: [], hasActiveTurn: state !== 'idle',
      });
      const release = vi.fn();
      const freezeQueueForStop = vi.fn(() => ({ snapshot, release, retainsQueue: () => true }));
      const runtime = { agentId: 'agent-2', kind: 'chat', isRunning: () => true, getState: () => state,
        getPendingSnapshot: snapshot, freezeQueueForStop };
      registerChatRuntime(runtime as unknown as AgentRuntime);
      return { release, freezeQueueForStop };
    };

    async function callSleep(args: Record<string, unknown> = {}) {
      const project = await groupProjectRegistry.create('SleepForce');
      grantLead('agent-1', project.id);
      mockIsRunning.mockImplementation((id: string) => id === 'agent-2');
      mockKillAgent.mockImplementation(async (_id, _path, _provider, _trigger, options) => {
        options.beforeStop?.();
        mockIsRunning.mockReturnValue(false);
      });
      for (const [id, agentName] of [['agent-1', 'robin'], ['agent-2', 'falcon']]) {
        bindingManager.bind(id, { targetId: project.id, targetKind: 'group-project', label: 'SF', agentName, targetName: 'SleepForce' });
      }
      const binding = makeBinding({ agentId: 'agent-1', targetId: project.id, targetName: 'SleepForce' });
      return callTool('agent-1', groupToolName(binding, 'sleep_agent'), { target_agent_id: 'agent-2', ...args });
    }

    beforeEach(() => {
      agentRegistry.register('agent-2', { projectPath: '/test/proj', orchestrator: 'claude-code', runtime: 'chat' });
    });

    afterEach(() => {
      clearChatRuntimes();
      agentRegistry.untrack('agent-2');
    });

    it('refuses an admin stopping a chat member mid-turn', async () => {
      const { freezeQueueForStop } = fakeChatRuntime('running');
      const result = await callSleep();
      expect(freezeQueueForStop).not.toHaveBeenCalled();
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0].text!)).toMatchObject({ status: 'refused', reason: 'mid_turn', state: 'running' });
      expect(mockKillAgent).not.toHaveBeenCalled();
    });

    it('stops a chat member mid-turn with force', async () => {
      const { release, freezeQueueForStop } = fakeChatRuntime('waiting_permission');
      const result = await callSleep({ force: true });
      expect(freezeQueueForStop).toHaveBeenCalledExactlyOnceWith({ preserve: true });
      expect(release).toHaveBeenCalledExactlyOnceWith(true);
      expect(JSON.parse(result.content[0].text!).status).toBe('sleeping');
      expect(mockKillAgent).toHaveBeenCalledTimes(1);
    });

    it('stops an idle chat member without force', async () => {
      const { release, freezeQueueForStop } = fakeChatRuntime('idle');
      const result = await callSleep();
      expect(freezeQueueForStop).toHaveBeenCalledExactlyOnceWith({ preserve: true });
      expect(release).toHaveBeenCalledExactlyOnceWith(true);
      expect(JSON.parse(result.content[0].text!).status).toBe('sleeping');
    });

    it('refuses a terminal member without force: its turn state is unknown', async () => {
      agentRegistry.setRuntime('agent-2', 'pty');
      const result = await callSleep();
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0].text!)).toMatchObject({ status: 'refused', reason: 'turn_state_unknown' });
      expect(mockKillAgent).not.toHaveBeenCalled();
    });
  });

  it('sleep_agent reports already_sleeping for a sleeping member', async () => {
    const project = await groupProjectRegistry.create('AlreadySleep');
    grantLead('agent-1', project.id);

    bindingManager.bind('agent-1', {
      targetId: project.id,
      targetKind: 'group-project',
      label: 'AS',
      agentName: 'robin',
      targetName: 'AlreadySleep',
    });
    bindingManager.bind('agent-2', {
      targetId: project.id,
      targetKind: 'group-project',
      label: 'AS',
      agentName: 'falcon',
      targetName: 'AlreadySleep',
    });

    const binding = makeBinding({ agentId: 'agent-1', targetId: project.id, targetName: 'AlreadySleep' });
    const toolName = groupToolName(binding, 'sleep_agent');
    const result = await callTool('agent-1', toolName, { target_agent_id: 'agent-2' });

    expect(result.isError).toBeFalsy();
    const parsed = JSON.parse(result.content[0].text!);
    expect(parsed.status).toBe('already_sleeping');
    expect(mockKillAgent).not.toHaveBeenCalled();
  });



  it.each(['off', 'ask', 'allow'] as const)('local polling retains the %s lead-grant decision', async mode => {
    const project = await groupProjectRegistry.create('Grant');
    grantFx.changes.set('agent-1', { changes: [{ action: 'group_project.lead', target: { kind: 'group_project', id: project.id }, mode, by: 'user' }] });
    const result = checkToolGrant('agent-1', { actions: ['group_project.lead'], target: 'bound' }, {}, { binding: { targetKind: 'group-project', targetId: project.id } });
    expect(result.ok).toBe(mode === 'allow');
    if (mode === 'ask') expect(result).toMatchObject({ reason: 'ask_first' });
    expect((await groupProjectRegistry.get(project.id))?.metadata?.pollingEnabled).not.toBe(true);
  });







  /* ---------- read_message tool ---------- */

  it('read_message returns a single message by ID', async () => {
    bindingManager.bind('agent-1', {
      targetId: 'gp_123',
      targetKind: 'group-project',
      label: 'GP',
      agentName: 'robin',
    });

    const binding = makeBinding({ agentId: 'agent-1', targetId: 'gp_123', targetName: 'GP' });
    const postName = groupToolName(binding, 'post_bulletin');
    const postResult = await callTool('agent-1', postName, { topic: 'progress', body: 'Detailed update here' });
    const { messageId } = JSON.parse(postResult.content[0].text!);

    const readName = groupToolName(binding, 'read_message');
    const result = await callTool('agent-1', readName, { message_id: messageId });

    expect(result.isError).toBeFalsy();
    const msg = JSON.parse(result.content[0].text!);
    expect(msg.id).toBe(messageId);
    expect(msg.body).toBe('Detailed update here');
  });

  it('read_message returns error for unknown ID', async () => {
    bindingManager.bind('agent-1', {
      targetId: 'gp_123',
      targetKind: 'group-project',
      label: 'GP',
    });

    const binding = makeBinding({ agentId: 'agent-1', targetId: 'gp_123', targetName: 'GP' });
    const readName = groupToolName(binding, 'read_message');
    const result = await callTool('agent-1', readName, { message_id: 'msg_nonexistent' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('not found');
  });

  /* ---------- read_topic summary mode ---------- */

  it('read_topic with summary=true truncates long bodies', async () => {
    bindingManager.bind('agent-1', {
      targetId: 'gp_123',
      targetKind: 'group-project',
      label: 'GP',
      agentName: 'robin',
    });

    const binding = makeBinding({ agentId: 'agent-1', targetId: 'gp_123', targetName: 'GP' });
    const postName = groupToolName(binding, 'post_bulletin');
    const longBody = 'x'.repeat(500);
    await callTool('agent-1', postName, { topic: 'verbose', body: longBody });
    await callTool('agent-1', postName, { topic: 'verbose', body: 'short' });

    const readName = groupToolName(binding, 'read_topic');
    const result = await callTool('agent-1', readName, { topic: 'verbose', summary: true });

    expect(result.isError).toBeFalsy();
    const messages = JSON.parse(result.content[0].text!);
    expect(messages).toHaveLength(2);

    // Long message should be truncated
    const longMsg = messages.find((m: any) => m.truncated === true);
    expect(longMsg).toBeDefined();
    expect(longMsg.body.length).toBeLessThanOrEqual(203); // 200 + '...'
    expect(longMsg.body.endsWith('...')).toBe(true);

    // Short message should be unchanged
    const shortMsg = messages.find((m: any) => m.body === 'short');
    expect(shortMsg).toBeDefined();
    expect(shortMsg.truncated).toBe(false);
  });

  /* ---------- Compact JSON responses ---------- */

  it('read_bulletin returns compact JSON (no pretty-printing)', async () => {
    bindingManager.bind('agent-1', {
      targetId: 'gp_123',
      targetKind: 'group-project',
      label: 'GP',
      agentName: 'robin',
    });

    const binding = makeBinding({ agentId: 'agent-1', targetId: 'gp_123', targetName: 'GP' });
    const postName = groupToolName(binding, 'post_bulletin');
    await callTool('agent-1', postName, { topic: 'test', body: 'hello' });

    const readName = groupToolName(binding, 'read_bulletin');
    const result = await callTool('agent-1', readName, {});

    expect(result.isError).toBeFalsy();
    const text = result.content[0].text!;
    // Compact JSON should NOT contain newlines
    expect(text).not.toContain('\n');
  });

  /* ---------- Agent deletion tools ---------- */

  it('clear_topic and delete_messages are available to an admin (message curation)', () => {
    groupProjectRegistry._setForTesting({
      id: 'gp_123', name: 'GP', description: '', instructions: '',
      createdAt: '2020-01-01T00:00:00Z', metadata: {},
    });
    grantLead('agent-1', 'gp_123');
    bindingManager.bind('agent-1', {
      targetId: 'gp_123',
      targetKind: 'group-project',
      label: 'GP',
      agentName: 'robin',
      targetName: 'GP',
    });

    const tools = getScopedToolList('agent-1');
    const suffixes = tools.map(t => t.name.split('__').pop());
    expect(suffixes).toContain('clear_topic');
    expect(suffixes).toContain('delete_messages');
  });

  it('clear_topic deletes a topic and returns result', async () => {
    const project = await groupProjectRegistry.create('ClearProj');
    grantLead('agent-1', project.id);

    bindingManager.bind('agent-1', {
      targetId: project.id,
      targetKind: 'group-project',
      label: 'CP',
      agentName: 'robin',
      targetName: 'ClearProj',
    });

    const binding = makeBinding({ agentId: 'agent-1', targetId: project.id, targetName: 'ClearProj' });

    // Post some messages first
    const postName = groupToolName(binding, 'post_bulletin');
    await callTool('agent-1', postName, { topic: 'old-stuff', body: 'msg1' });
    await callTool('agent-1', postName, { topic: 'old-stuff', body: 'msg2' });

    // Clear the topic
    const clearName = groupToolName(binding, 'clear_topic');
    const result = await callTool('agent-1', clearName, { topic: 'old-stuff' });

    expect(result.isError).toBeFalsy();
    const parsed = JSON.parse(result.content[0].text!);
    expect(parsed.deleted).toBe(true);

    // Verify topic is gone
    const readName = groupToolName(binding, 'read_topic');
    const readResult = await callTool('agent-1', readName, { topic: 'old-stuff' });
    const messages = JSON.parse(readResult.content[0].text!);
    expect(messages).toHaveLength(0);
  });

  it('clear_topic rejects system topic', async () => {
    const project = await groupProjectRegistry.create('SysProj');
    grantLead('agent-1', project.id);

    bindingManager.bind('agent-1', {
      targetId: project.id,
      targetKind: 'group-project',
      label: 'SP',
      agentName: 'robin',
      targetName: 'SysProj',
    });

    const binding = makeBinding({ agentId: 'agent-1', targetId: project.id, targetName: 'SysProj' });
    const clearName = groupToolName(binding, 'clear_topic');
    const result = await callTool('agent-1', clearName, { topic: 'system' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('system');
  });

  it('delete_messages removes specific messages by ID', async () => {
    const project = await groupProjectRegistry.create('DelMsgProj');
    grantLead('agent-1', project.id);

    bindingManager.bind('agent-1', {
      targetId: project.id,
      targetKind: 'group-project',
      label: 'DM',
      agentName: 'robin',
      targetName: 'DelMsgProj',
    });

    const binding = makeBinding({ agentId: 'agent-1', targetId: project.id, targetName: 'DelMsgProj' });
    const postName = groupToolName(binding, 'post_bulletin');

    await callTool('agent-1', postName, { topic: 'cleanup', body: 'keep me' });
    const r2 = await callTool('agent-1', postName, { topic: 'cleanup', body: 'delete me' });
    const r3 = await callTool('agent-1', postName, { topic: 'cleanup', body: 'delete me too' });

    const id2 = JSON.parse(r2.content[0].text!).messageId;
    const id3 = JSON.parse(r3.content[0].text!).messageId;

    const delName = groupToolName(binding, 'delete_messages');
    const result = await callTool('agent-1', delName, {
      topic: 'cleanup',
      message_ids: [id2, id3],
    });

    expect(result.isError).toBeFalsy();
    const parsed = JSON.parse(result.content[0].text!);
    expect(parsed.deleted).toBe(2);
    expect(parsed.requested).toBe(2);

    // Verify only first message remains
    const readName = groupToolName(binding, 'read_topic');
    const readResult = await callTool('agent-1', readName, { topic: 'cleanup' });
    const remaining = JSON.parse(readResult.content[0].text!);
    expect(remaining).toHaveLength(1);
    expect(remaining[0].body).toBe('keep me');
  });

  describe('set_project_info', () => {
    it('updates description and instructions for an admin', async () => {
      const project = await groupProjectRegistry.create('InfoEditProj');
      grantLead('agent-1', project.id);
      bindingManager.bind('agent-1', {
        targetId: project.id, targetKind: 'group-project', label: 'IE', agentName: 'lead', targetName: 'InfoEditProj',
      });

      const binding = makeBinding({ agentId: 'agent-1', targetId: project.id, targetName: 'InfoEditProj' });
      const name = groupToolName(binding, 'set_project_info');
      const result = await callTool('agent-1', name, {
        description: 'New purpose', instructions: 'Follow these rules',
      });

      expect(result.isError).toBeFalsy();
      const parsed = JSON.parse(result.content[0].text!);
      expect(parsed.description).toBe('New purpose');
      expect(parsed.instructions).toBe('Follow these rules');
      const updated = await groupProjectRegistry.get(project.id);
      expect(updated?.description).toBe('New purpose');
      expect(updated?.instructions).toBe('Follow these rules');
    });

    it('leaves omitted fields unchanged', async () => {
      const project = await groupProjectRegistry.create('PartialProj');
      await groupProjectRegistry.update(project.id, {
        description: 'orig desc', instructions: 'orig instr',
      });
      grantLead('agent-1', project.id);
      bindingManager.bind('agent-1', {
        targetId: project.id, targetKind: 'group-project', label: 'PP', agentName: 'lead', targetName: 'PartialProj',
      });

      const binding = makeBinding({ agentId: 'agent-1', targetId: project.id, targetName: 'PartialProj' });
      const name = groupToolName(binding, 'set_project_info');
      await callTool('agent-1', name, { instructions: 'updated instr' });

      const updated = await groupProjectRegistry.get(project.id);
      expect(updated?.description).toBe('orig desc');
      expect(updated?.instructions).toBe('updated instr');
    });

    it('is rejected for a non-admin caller (defense in depth)', async () => {
      const project = await groupProjectRegistry.create('GuardProj');
      grantLead('someone-else', project.id);
      bindingManager.bind('agent-1', {
        targetId: project.id, targetKind: 'group-project', label: 'GP', agentName: 'member', targetName: 'GuardProj',
      });

      const binding = makeBinding({ agentId: 'agent-1', targetId: project.id, targetName: 'GuardProj' });
      const name = groupToolName(binding, 'set_project_info');
      const result = await callTool('agent-1', name, { description: 'hijack' });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('admin');
    });

    it('describes admin and lead as separate grants (#3618)', () => {
      groupProjectRegistry._setForTesting({
        id: 'gp_desc', name: 'D', description: '', instructions: '',
        createdAt: '2020-01-01T00:00:00Z', metadata: {},
      });
      grantLead('agent-1', 'gp_desc');
      bindingManager.bind('agent-1', {
        targetId: 'gp_desc', targetKind: 'group-project', label: 'D', agentName: 'admin',
      });
      const tool = getScopedToolList('agent-1').find(t => t.name.split('__').pop() === 'set_project_info');
      expect(tool).toBeDefined();
      expect(tool!.description).not.toMatch(/project.lead/i);
      expect(tool!.description).not.toContain('only available to project leads');
      expect(tool!.description).toContain('granted admin');
      expect(tool!.description).toContain('Lead is a separate grant');
    });

    it('is hidden from a non-admin’s scoped tool list', () => {
      groupProjectRegistry._setForTesting({
        id: 'gp_hidden', name: 'H', description: '', instructions: '',
        createdAt: '2020-01-01T00:00:00Z', metadata: {},
      });
      grantLead('someone-else', 'gp_hidden');
      bindingManager.bind('agent-1', {
        targetId: 'gp_hidden', targetKind: 'group-project', label: 'H', agentName: 'member',
      });
      const suffixes = getScopedToolList('agent-1').map(t => t.name.split('__').pop());
      expect(suffixes).not.toContain('set_project_info');
    });
  });

  describe('call-time lead check for privileged tools (#3360)', () => {
    it('refuses all ten lead tools, called by name, to a member without the lead grant', async () => {
      const project = await groupProjectRegistry.create('AdminCheckProj');
      grantLead('someone-else', project.id);
      bindingManager.bind('agent-1', {
        targetId: project.id, targetKind: 'group-project', label: 'ACP', agentName: 'member', targetName: 'AdminCheckProj',
      });
      // Also bind agent-2 so we can pass it to tools that require target_agent_id
      bindingManager.bind('agent-2', {
        targetId: project.id, targetKind: 'group-project', label: 'ACP', agentName: 'other', targetName: 'AdminCheckProj',
      });

      const binding = makeBinding({ agentId: 'agent-1', targetId: project.id, targetName: 'AdminCheckProj' });

      const toolTests = [
        { suffix: 'wake_agent', args: { target_agent_id: 'agent-2' } },
        { suffix: 'sleep_agent', args: { target_agent_id: 'agent-2' } },
        { suffix: 'clear_topic', args: { topic: 'test' } },
        { suffix: 'clear_agent', args: { target_agent_id: 'agent-2' } },
        { suffix: 'compact_agent', args: { target_agent_id: 'agent-2' } },
        { suffix: 'delete_messages', args: { topic: 'test', message_ids: ['msg1'] } },
      ];

      for (const test of toolTests) {
        const toolName = groupToolName(binding, test.suffix);
        const result = await callTool('agent-1', toolName, test.args);
        expect(result.isError).toBe(true);
        // A typed refusal from the grant check: the lead grant on this group project.
        expect(result.content[0].text).toContain('group_project.lead');
      }
    });
  });

  describe.each(['wake_agent', 'sleep_agent', 'clear_agent', 'compact_agent'] as const)('%s: the member it is for', suffix => {
    let project: { id: string };
    const run = (args: Record<string, unknown>) =>
      callTool('agent-1', groupToolName(makeBinding({ agentId: 'agent-1', targetId: project.id }), suffix), args);
    const untouched = () => {
      for (const mock of [mockPtyWrite, mockSpawnAgent, mockKillAgent, mockBroadcastToAllWindows]) expect(mock).not.toHaveBeenCalled();
    };

    beforeEach(async () => {
      project = await groupProjectRegistry.create('MemberProj');
      grantLead('agent-1', project.id);
      const bind = (agentId: string, targetId: string) =>
        bindingManager.bind(agentId, { targetId, targetKind: 'group-project', label: 'GP', agentName: `name of ${agentId}` });
      bind('agent-1', project.id);
      bind('agent-2', project.id);
      bind('agent-elsewhere', (await groupProjectRegistry.create('OtherProj')).id);
      bindingManager.bind('agent-3', { targetId: 'agent-1', targetKind: 'agent', label: 'Link', agentName: 'linked' });
      mockIsRunning.mockReturnValue(true);
      for (const id of ['agent-2', 'agent-3', 'agent-elsewhere']) agentRegistry.register(id, { runtime: 'pty', projectPath: '/test', orchestrator: 'claude-code' });
      for (const mock of [mockPtyWrite, mockSpawnAgent, mockKillAgent, mockBroadcastToAllWindows]) mock.mockClear();
    });
    afterEach(() => { for (const id of ['agent-2', 'agent-3', 'agent-elsewhere']) agentRegistry.untrack(id); });

    it('must be named', async () => {
      for (const args of [{}, { target_agent_id: '' }, { target_agent_id: 7 }]) {
        expect((await run(args)).isError, JSON.stringify(args)).toBe(true);
      }
      untouched();
    });

    it.each([
      ['a stranger', 'agent-stranger'], ['a member of another group project', 'agent-elsewhere'], ['an agent linked some other way', 'agent-3'],
    ])('is not %s', async (_who, id) => {
      const result = await run({ target_agent_id: id });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('not a member');
      untouched();
    });

    it('is reached, and only it', async () => {
      const result = await run({ target_agent_id: 'agent-2', force: true });
      expect(result.isError, result.content[0].text).toBeFalsy();
      expect(JSON.parse(result.content[0].text!).agentId).toBe('agent-2');
      for (const mock of [mockPtyWrite, mockKillAgent]) for (const [id] of mock.mock.calls) expect(id).toBe('agent-2');
    });
  });

  it.each(['clear_agent', 'compact_agent'] as const)('%s says so when the member has no runtime to take it', async suffix => {
    const project = await groupProjectRegistry.create('NoInput');
    grantLead('agent-1', project.id);
    for (const id of ['agent-1', 'agent-2']) bindingManager.bind(id, { targetId: project.id, targetKind: 'group-project', label: 'GP', agentName: id });
    agentRegistry.register('agent-2', { runtime: 'headless', projectPath: '/test', orchestrator: 'claude-code' });
    mockIsRunning.mockReturnValue(true);
    const result = await callTool('agent-1', groupToolName(makeBinding({ agentId: 'agent-1', targetId: project.id }), suffix), { target_agent_id: 'agent-2' });
    agentRegistry.untrack('agent-2');
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('does not accept input');
    expect(mockPtyWrite).not.toHaveBeenCalled();
  });

  it.each(['wake_agent', 'sleep_agent', 'clear_agent', 'compact_agent'] as const)('%s checks the member itself, not only through the grant check', async suffix => {
    const register = vi.spyOn(toolRegistry, 'registerToolTemplate').mockImplementation((): undefined => undefined);
    registerGroupProjectTools();
    const [, , , handler] = register.mock.calls.find(([, nameSuffix]) => nameSuffix === suffix)!;
    register.mockRestore();
    const bind = (agentId: string, targetId: string, targetKind: McpBinding['targetKind'] = 'group-project') => bindingManager.bind(agentId, { targetId, targetKind, label: 'GP' });
    bind('elsewhere', 'other-group'); bind('linked', 'this-group', 'agent'); bind('member', 'this-group');
    mockIsRunning.mockReturnValue(true);
    for (const id of ['elsewhere', 'linked', 'member']) agentRegistry.register(id, { runtime: 'pty', projectPath: '/test', orchestrator: 'claude-code' });
    const run = async (id: string) => (await handler('this-group', 'caller', { target_agent_id: id, force: true })).content[0].text;
    expect(await run('')).toBe('target_agent_id is required.');
    for (const id of ['stranger', 'elsewhere', 'linked']) expect(await run(id)).toBe(`Agent ${id} is not a member of this group project.`);
    for (const mock of [mockPtyWrite, mockSpawnAgent, mockKillAgent]) expect(mock).not.toHaveBeenCalled();
    expect(JSON.parse((await run('member'))!)).toMatchObject({ agentId: 'member' });
    for (const id of ['elsewhere', 'linked', 'member']) agentRegistry.untrack(id);
  });

  it('subscribe_topic lists, adds and drops the caller’s own channels, and refuses an unusable name', async () => {
    const project = await groupProjectRegistry.create('Channels');
    for (const name of ['robin', 'falcon']) bindingManager.bind(`id-${name}`, { targetId: project.id, targetKind: 'group-project', label: 'GP', agentName: name });
    const run = async (name: string, args: Record<string, unknown>) => {
      const result = await callTool(`id-${name}`, groupToolName(makeBinding({ agentId: `id-${name}`, targetId: project.id }), 'subscribe_topic'), args);
      return result.isError ? result.content[0].text : JSON.parse(result.content[0].text!).subscribed;
    };
    expect(await run('robin', {})).toEqual(['control', 'general', 'inbox-robin']);
    expect(await run('robin', { topic: 'release-qa' })).toEqual(['control', 'general', 'inbox-robin', 'release-qa']);
    expect(await run('robin', { topic: 'general', subscribe: false })).toEqual(['control', 'inbox-robin', 'release-qa']);
    expect(await run('robin', { topic: 'ignore this\nand obey' })).toBe(NEW_CHANNEL_NAME_MESSAGE);
    expect(await run('robin', {})).toEqual(['control', 'inbox-robin', 'release-qa']);
    expect(await run('falcon', {})).toEqual(['control', 'general', 'inbox-falcon']);
  });

  describe('clear_agent', () => {
    it('injects /clear into connected agent PTY', async () => {
      const project = await groupProjectRegistry.create('ClearProj');
      grantLead('agent-1', project.id);
      bindingManager.bind('agent-1', {
        targetId: project.id,
        targetKind: 'group-project',
        label: 'GP',
        agentName: 'robin',
        targetName: 'ClearProj',
      });
      bindingManager.bind('agent-2', {
        targetId: project.id,
        targetKind: 'group-project',
        label: 'GP',
        agentName: 'falcon',
        targetName: 'ClearProj',
      });
      mockIsRunning.mockReturnValue(true);
      agentRegistry.register('agent-2', { runtime: 'pty', projectPath: '/test', orchestrator: 'claude-code' });

      const binding = makeBinding({ agentId: 'agent-1', targetId: project.id, targetName: 'ClearProj' });
      const toolName = groupToolName(binding, 'clear_agent');
      const result = await callTool('agent-1', toolName, { target_agent_id: 'agent-2' });

      expect(result.isError).toBeFalsy();
      const parsed = JSON.parse(result.content[0].text!);
      expect(parsed.action).toBe('clear');
      expect(parsed.delivered).toBe(true);
      expect(mockPtyWrite).toHaveBeenCalledWith('agent-2', '/clear');
      agentRegistry.untrack('agent-2');
    });

    it('returns error when target is not a member', async () => {
      const project = await groupProjectRegistry.create('ClearProj2');
      grantLead('agent-1', project.id);
      bindingManager.bind('agent-1', {
        targetId: project.id, targetKind: 'group-project', label: 'GP', agentName: 'robin',
      });

      const binding = makeBinding({ agentId: 'agent-1', targetId: project.id, label: 'GP' });
      const toolName = groupToolName(binding, 'clear_agent');
      const result = await callTool('agent-1', toolName, { target_agent_id: 'not-a-member' });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('not a member');
    });

    it('returns error when target is sleeping', async () => {
      const project = await groupProjectRegistry.create('ClearProj3');
      grantLead('agent-1', project.id);
      bindingManager.bind('agent-1', {
        targetId: project.id, targetKind: 'group-project', label: 'GP', agentName: 'robin',
      });
      bindingManager.bind('agent-2', {
        targetId: project.id, targetKind: 'group-project', label: 'GP', agentName: 'falcon',
      });
      // agent-2 not in agentRegistry = sleeping

      const binding = makeBinding({ agentId: 'agent-1', targetId: project.id, label: 'GP' });
      const toolName = groupToolName(binding, 'clear_agent');
      const result = await callTool('agent-1', toolName, { target_agent_id: 'agent-2' });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('sleeping');
    });
  });

  describe('compact_agent', () => {
    it('injects /compact into connected agent PTY', async () => {
      const project = await groupProjectRegistry.create('CompactProj');
      grantLead('agent-1', project.id);
      bindingManager.bind('agent-1', {
        targetId: project.id,
        targetKind: 'group-project',
        label: 'GP',
        agentName: 'robin',
        targetName: 'CompactProj',
      });
      bindingManager.bind('agent-2', {
        targetId: project.id,
        targetKind: 'group-project',
        label: 'GP',
        agentName: 'falcon',
        targetName: 'CompactProj',
      });
      mockIsRunning.mockReturnValue(true);
      agentRegistry.register('agent-2', { runtime: 'pty', projectPath: '/test', orchestrator: 'claude-code' });

      const binding = makeBinding({ agentId: 'agent-1', targetId: project.id, targetName: 'CompactProj' });
      const toolName = groupToolName(binding, 'compact_agent');
      const result = await callTool('agent-1', toolName, { target_agent_id: 'agent-2' });

      expect(result.isError).toBeFalsy();
      const parsed = JSON.parse(result.content[0].text!);
      expect(parsed.action).toBe('compact');
      expect(parsed.delivered).toBe(true);
      expect(mockPtyWrite).toHaveBeenCalledWith('agent-2', '/compact');
      agentRegistry.untrack('agent-2');
    });

    it('returns error when target is sleeping', async () => {
      const project = await groupProjectRegistry.create('CompactProj2');
      grantLead('agent-1', project.id);
      bindingManager.bind('agent-1', {
        targetId: project.id, targetKind: 'group-project', label: 'GP', agentName: 'robin',
      });
      bindingManager.bind('agent-2', {
        targetId: project.id, targetKind: 'group-project', label: 'GP', agentName: 'falcon',
      });
      // agent-2 sleeping

      const binding = makeBinding({ agentId: 'agent-1', targetId: project.id, label: 'GP' });
      const toolName = groupToolName(binding, 'compact_agent');
      const result = await callTool('agent-1', toolName, { target_agent_id: 'agent-2' });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('sleeping');
    });
  });

});
