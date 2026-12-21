import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../plugin-manifest-registry', () => ({ getManifest: vi.fn(() => ({ permissions: ['mcp.tools'] })) }));
vi.mock('../dispatcher/dispatcher-settings', async (original) => ({
  ...await original<typeof import('../dispatcher/dispatcher-settings')>(),
  isDispatcherEnabled: () => true,
}));
vi.mock('./mcp-call-gate', async (original) => ({ ...await original<typeof import('./mcp-call-gate')>(), mcpCallAccess: () => 'open' }));
// list_projects (#3913): registered projects, one of them with no agents at all.
const registered = vi.hoisted(() => [
  { id: 'proj_goobers', name: 'goobers', path: '/work/goobers' },
  { id: 'proj_kaizen', name: 'kaizen', displayName: 'Kaizen', path: '/work/kaizen' },
]);
vi.mock('../project-store', async (original) => ({ ...await original<typeof import('../project-store')>(), list: async () => [...registered] }));
vi.mock('../git-service', async (original) => ({
  ...await original<typeof import('../git-service')>(),
  findGitCommonDir: async (dir: string) => `${dir}/.git`,
  getDefaultBranch: async () => 'main',
}));
vi.mock('../agent-config', async (original) => ({
  ...await original<typeof import('../agent-config')>(),
  getDurableConfig: async (_projectPath: string, id: string) => ({ id, name: id }),
  isSameProject: async (a: string, b: string) => a === b,
}));
// start_work's one effect: filing the request with the Dispatcher (#3578).
const handOff = vi.hoisted(() => vi.fn(async (): Promise<unknown> => ({ outcome: 'delivered', requestId: 'req_1' })));
vi.mock('../dispatcher/dispatcher-channel', async (original) => ({
  ...await original<typeof import('../dispatcher/dispatcher-channel')>(),
  handOffToDispatcher: handOff,
}));

const reports = vi.hoisted(() => ({ fetch: vi.fn(), cache: vi.fn(), granted: false, configure: false }));
vi.mock('../annex-peer-reports', () => ({ fetchAnnexPeerReport: reports.fetch, getAnnexPeerReportCached: reports.cache }));
vi.mock('../agent-grants-store', async (original) => {
  const actual = await original<typeof import('../agent-grants-store')>();
  return { ...actual, getAgentGrantChanges: (id: string) => id === 'chat' && reports.configure
    ? { changes: [{ action: 'agent.configure', target: { kind: 'any' }, mode: 'allow' }] }
    : id === 'report-reader'
    ? { changes: reports.granted ? [{ action: 'annex.read', target: { kind: 'app' }, mode: 'allow' }] : [] }
    : actual.getAgentGrantChanges(id) };
});

import { callTool, getScopedToolList, listToolGrants, _resetForTesting } from './tool-registry';
import { toolGrantDeclarations } from './tool-grants';
import { mcpAdapter } from './mcp-adapter';
import { registerClubhouseMcpTools } from './tools/register-all';
import { setMcpCaller, _resetMcpCallGateForTesting } from './mcp-call-gate';
import { _resetOrchestrationGateForTesting, setOrchestrationEnabled } from './orchestration-gate';
import {
  _resetDispatcherGateForTesting, isDispatcherAgent, isDispatcherChatAgent, isTrackedDispatcher, setDispatcherAgent, setDispatcherChatAgent,
} from './dispatcher-gate';
import { callerGrants } from './grant-check';
import * as durableConfig from '../agent-config';
import { agentRegistry } from '../agent-registry';
import { DISPATCHER_CHAT_INSTRUCTIONS } from '../dispatcher/dispatcher-service';
import { DISPATCHER_CORE_TOOLS, DISPATCHER_MENTIONED_TOOLS, isDispatcherCoreTool } from '../dispatcher/dispatcher-internal-tools';
import { COPILOT_EAGER_TOOL_CEILING, copilotCeilingExclusions } from '../../chat/copilot/driver';
import { bindingManager } from './binding-manager';

/**
 * The Dispatcher's chat (#3036) reads, and hands work to the Dispatcher; it
 * never acts on agents. These are the tools it is offered, from the real
 * registrations through the real groups and grant check.
 */

const PROJECT = '/p';

function names(agentId: string): string[] {
  return getScopedToolList(agentId).map((t) => t.name).sort();
}

beforeEach(() => {
  _resetForTesting();
  mcpAdapter._resetForTesting();
  _resetMcpCallGateForTesting();
  _resetOrchestrationGateForTesting();
  _resetDispatcherGateForTesting();
  registerClubhouseMcpTools();
  setMcpCaller('chat', PROJECT, {});
  setMcpCaller('dispatcher', PROJECT, {});
  setDispatcherChatAgent('chat', true);
  setDispatcherAgent('dispatcher', true);
  handOff.mockClear();
  reports.granted = false; reports.configure = false; reports.fetch.mockReset(); reports.cache.mockReset();
  reports.cache.mockReturnValue(null); reports.fetch.mockResolvedValue({ label: 'reported by Mini at time', fetchedAt: 'time' });
});

describe('the Dispatcher\'s chat', () => {
  it('cannot cancel delivery through a stale tool list', async () => {
    const result = await callTool('chat', 'cancel_delivery', { delivery_id: 'another-delivery' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Dispatcher chat reads delivery status only');
  });
  it('is offered reading tools and start_work, and nothing that acts', () => {
    // update_agent and update_project name their target in the arguments, so a listing can't
    // check it; the call is refused (below: the chat holds no agent.display or project.display).
    expect(names('chat')).toEqual(['get_annex_link_health', 'get_annex_network_settings', 'get_annex_peer', 'get_annex_peer_report_cached', 'get_annex_status', 'get_annex_versions', 'get_delivery', 'get_telemetry_export', 'get_voice_settings', 'inspect_helper', 'list_abilities', 'list_agents', 'list_annex_discovered', 'list_annex_links', 'list_annex_peers', 'list_group_projects', 'list_other_dispatchers', 'list_projects', 'list_settings', 'read_agent_config', 'read_helper_auto_rules', 'read_helper_presets', 'read_memory', 'read_provider_usage', 'read_settings', 'search_memory', 'start_work', 'update_agent', 'update_project', 'voice_offer_floor']);
    expect(names('dispatcher')).toContain('voice_call_context');
    expect(names('chat')).not.toContain('fetch_annex_peer_report');
    expect(names('chat')).not.toContain('update_telemetry_export');
    expect(names('dispatcher')).toContain('fetch_annex_peer_report');
    expect(names('chat')).toContain('get_annex_peer_report_cached');
    expect(names('chat')).not.toContain('probe_capacity');
    expect(names('chat')).not.toContain('list_devices');
    expect(names('chat')).not.toContain('open_group_project_directory');
    for (const name of ['get_annex_status', 'list_annex_peers', 'get_annex_peer', 'list_annex_links', 'get_annex_link_health', 'get_annex_versions', 'list_annex_discovered']) {
      expect(names('dispatcher')).toContain(name);
    }
    for (const name of ['update_agent', 'update_project']) {
      const tool = listToolGrants().find((t) => t.kind === 'global' && t.name === name)!;
      const actions = toolGrantDeclarations(tool.grant!).flatMap((d) => d.actions);
      expect(actions.some((action) => callerGrants('chat').some((g) => g.action === action)), name).toBe(false);
    }
  });

  it('withholds Context writes and refuses stale calls even if chat retains a configure grant', async () => {
    reports.configure = true;
    expect(names('chat')).not.toContain('set_agent_context_window');
    expect(names('dispatcher')).toContain('set_agent_context_window');
    const write = vi.spyOn(durableConfig, 'updateDurableConfig');
    try {
      const result = await callTool('chat', 'set_agent_context_window', { agent: 'target', context_window: 'long_context' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Dispatcher chat cannot configure agents');
      expect(write).not.toHaveBeenCalled();
    } finally { write.mockRestore(); }
  });

  it('lists the rule reader only, and cannot call any rule write even with a stale tool list', async () => {
    const reader = listToolGrants().find((tool) => tool.name === 'read_helper_auto_rules')!;
    expect(reader.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, openWorldHint: true });
    expect(toolGrantDeclarations(reader.grant!).flatMap((declaration) => declaration.actions)).toEqual(['settings.app.read']);
    const offered = names('chat');
    expect(offered).not.toContain('set_helper_presets');
    for (const operation of ['create', 'update', 'delete']) {
      expect(offered).not.toContain(`${operation}_helper_auto_rule`);
      const result = await callTool('chat', 'set_helper_presets', { revision: 'r1', autoRule: { operation, id: 'r', provider: 'codex-cli', startMs: 1000, endMs: 2000, zone: 'UTC' } });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('settings.app.write');
    }
  });

  it('refuses a stale fetch call from chat without traffic and permits only its cache reader', async () => {
    const peer_id = Array(16).fill('aa').join(':');
    expect((await callTool('chat', 'fetch_annex_peer_report', { peer_id })).isError).toBe(true);
    expect(reports.fetch).not.toHaveBeenCalled();
    const cached = await callTool('chat', 'get_annex_peer_report_cached', { peer_id });
    expect(cached.isError).toBeFalsy();
    expect(cached.content[0].text).toContain('none fetched yet');
    expect(reports.fetch).not.toHaveBeenCalled();
  });
  it('lets an ordinary annex.read agent fetch, then refuses its stale tool after revocation before source access', async () => {
    setMcpCaller('report-reader', PROJECT, {});
    const peer_id = Array(16).fill('aa').join(':');
    expect((await callTool('report-reader', 'fetch_annex_peer_report', { peer_id })).isError).toBe(true);
    expect(reports.fetch).not.toHaveBeenCalled();
    reports.granted = true;
    expect(names('report-reader')).toContain('fetch_annex_peer_report');
    expect((await callTool('report-reader', 'fetch_annex_peer_report', { peer_id })).isError).toBeFalsy();
    expect(reports.fetch).toHaveBeenCalledTimes(1);
    reports.fetch.mockClear(); reports.granted = false;
    expect((await callTool('report-reader', 'fetch_annex_peer_report', { peer_id })).isError).toBe(true);
    expect(reports.fetch).not.toHaveBeenCalled();
  });

  it('never gets the orchestration tools, whatever its policy says', () => {
    setOrchestrationEnabled('chat', true, { crossProject: true });
    expect(names('chat')).not.toContain('start_helper');
  });

  it('has no grant that acts on an agent, a project, an Action or a setting', () => {
    const acting = callerGrants('chat').filter((g) => !g.action.endsWith('.read') && g.mode !== 'off');
    expect(acting).toEqual([
      { action: 'agent.message', target: { kind: 'self' }, mode: 'allow', source: 'structural' },
      // Waking the Dispatcher alone, for a hand-off to a sleeping one (#3037).
      { action: 'agent.wake', target: { kind: 'connected', onlyDispatcher: true }, mode: 'allow', source: 'structural' },
    ]);
  });

  it('is tracked apart from the Dispatcher, and both lose their tools when untracked', () => {
    expect(isDispatcherChatAgent('chat')).toBe(true);
    expect(isDispatcherAgent('chat')).toBe(false);
    expect(isTrackedDispatcher('chat')).toBe(true);
    setDispatcherAgent('chat', false);
    expect(isTrackedDispatcher('chat')).toBe(false);
    expect(names('chat')).not.toContain('start_work');
  });
});

describe('the Dispatcher\'s chat and project questions (#3913)', () => {
  it('lists a registered project that has no agents, with names, paths and branches only', async () => {
    agentRegistry.register('chat', { projectPath: PROJECT, orchestrator: 'claude-code', runtime: 'chat' });
    expect(names('chat')).toContain('list_projects');
    const result = await callTool('chat', 'list_projects', {});
    expect(result.isError).toBeFalsy();
    // No agent is connected to the chat, yet both projects are listed.
    expect(JSON.parse(result.content[0].text)).toEqual({
      projects: [
        { name: 'goobers', path: '/work/goobers', defaultBranch: 'main' },
        { name: 'Kaizen', path: '/work/kaizen', defaultBranch: 'main' },
      ],
    });
    // It reads with project.read, which the chat holds; no write or display grant comes with it.
    const tool = listToolGrants().find((t) => t.kind === 'global' && t.name === 'list_projects')!;
    expect(toolGrantDeclarations(tool.grant!).flatMap((d) => d.actions)).toEqual(['project.read']);
  });

  it('is told that list_agents is not a project list', () => {
    expect(DISPATCHER_CHAT_INSTRUCTIONS).toContain('`list_projects`');
    expect(DISPATCHER_CHAT_INSTRUCTIONS).toMatch(/list_agents. lists agents, not projects/);
  });
});

describe('the Dispatcher', () => {
  it('keeps its own tools, gets tell_user, and is not offered start_work', () => {
    const tools = names('dispatcher');
    expect(tools).toEqual(expect.arrayContaining(['list_agents', 'inspect_helper', 'tell_user', 'create_action', 'search_memory', 'read_memory', 'write_memory']));
    expect(tools).not.toContain('start_work');
    expect(names('chat')).not.toContain('write_memory');
    setMcpCaller('ordinary', PROJECT, {});
    expect(names('ordinary')).not.toContain('write_memory');
  });

  it('is offered every one of its core tools, and its connection tools all count as core (#3641)', () => {
    const offered = new Set([...names('dispatcher'), ...names('chat')]);
    expect([...DISPATCHER_CORE_TOOLS].filter((tool) => !offered.has(tool))).toEqual([]);
    // Over the Copilot ceiling only tools outside the core set are hidden: the core set must leave room.
    expect(names('dispatcher').filter(isDispatcherCoreTool).length).toBeLessThan(40);
    bindingManager.bind('dispatcher', { targetId: 'worker-3641', targetKind: 'agent', label: 'worker', targetName: 'worker' });
    try {
      const wires = names('dispatcher').filter((tool) => tool.includes('__'));
      expect(wires.length).toBeGreaterThan(0);
      expect(wires.filter((tool) => !isDispatcherCoreTool(tool))).toEqual([]);
    } finally {
      bindingManager.unbind('dispatcher', 'worker-3641');
    }
  });

  it('keeps every tool its instructions and skills name when over the Copilot ceiling at idle (#3641)', () => {
    const offered = names('dispatcher');
    // The CLI's own tools, generously, and none of the user's.
    const own = Array.from({ length: 30 }, (_, i) => ({ name: `builtin_${i}` }));
    const catalog = [...own, ...offered.map((tool) => ({ name: `clubhouse-${tool}`, mcpServerName: 'clubhouse', mcpToolName: tool }))];
    const { total, exclude, fits } = copilotCeilingExclusions(catalog);
    expect(total).toBeGreaterThan(COPILOT_EAGER_TOOL_CEILING);
    expect(fits).toBe(true);
    const hidden = exclude.map((name) => name.replace(/^clubhouse-/, ''));
    expect(hidden.filter((tool) => DISPATCHER_MENTIONED_TOOLS.has(tool) || isDispatcherCoreTool(tool))).toEqual([]);
    // What the text names is a real part of the list, not an accident of matching.
    expect(offered.filter((tool) => DISPATCHER_MENTIONED_TOOLS.has(tool)).length).toBeGreaterThan(20);
  });

  it('is not offered tell_user once it is tracked as the chat instead', () => {
    setDispatcherChatAgent('dispatcher', true);
    expect(isDispatcherAgent('dispatcher')).toBe(false);
    expect(names('dispatcher')).not.toContain('tell_user');
  });
});

describe('a relayed merge or release go-ahead (#3578)', () => {
  // What the Auto classifier refused: the chat relaying the user's approval for a merge and a release.
  const relay = 'The user said yes, merge #517, then tag 1.0 and publish the release notes.';

  it('goes from the chat through Clubhouse\'s group and grant check, and only files a request with the Dispatcher', async () => {
    const result = await callTool('chat', 'start_work', { request: relay });
    expect(result.isError).toBeFalsy();
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining('Request req_1 is under way') });
    expect(handOff).toHaveBeenCalledExactlyOnceWith('chat', relay, undefined);
    // Its grant is a message to its own Dispatcher, nothing that merges, releases or changes an agent.
    const startWork = listToolGrants().find((t) => t.kind === 'global' && t.name === 'start_work')!;
    expect(toolGrantDeclarations(startWork.grant!)).toEqual([{ actions: ['agent.message'], target: 'self' }]);
  });

  it('is refused by Clubhouse for any agent but the chat, whatever its CLI allows', async () => {
    setMcpCaller('ordinary', PROJECT, {});
    for (const caller of ['ordinary', 'dispatcher']) {
      expect((await callTool(caller, 'start_work', { request: relay })).isError, caller).toBe(true);
    }
    expect(handOff).not.toHaveBeenCalled();
  });

  it('leaves the acting to the Dispatcher, whose tools still need its own connections and grants', async () => {
    await callTool('chat', 'start_work', { request: relay });
    // Reaching a project agent takes a wire the user made: with none, the Dispatcher's message is refused.
    const refused = await callTool('dispatcher', 'clubhouse__release_lead__send_message', { message: relay });
    expect(refused.isError).toBe(true);
    expect(refused.content[0]).toMatchObject({ text: expect.stringContaining('No connection found') });
    // And the chat itself has no wire tools to act with.
    expect((await callTool('chat', 'clubhouse__release_lead__send_message', { message: relay })).isError).toBe(true);
  });
});


describe('own-panel tools require a caller with an agent panel', () => {
  it('excludes scribes and Dispatcher chat from listings and stale calls while retaining zero-grant normal access', async () => {
    const paneTools = ['pane_state', 'pane_open', 'pane_close', 'artifact_show', 'artifact_list', 'artifact_data_list', 'artifact_data_get', 'artifact_data_set'];
    setMcpCaller('panel-scribe', PROJECT, { scribe: true });
    setMcpCaller('panel-normal', PROJECT, {});
    for (const id of ['panel-scribe', 'panel-normal']) {
      agentRegistry.register(id, { projectPath: PROJECT, orchestrator: 'claude-code', runtime: 'chat' });
    }
    try {
      for (const name of paneTools) {
        expect(names('panel-scribe')).not.toContain(name);
        expect(names('chat')).not.toContain(name);
        expect(names('panel-normal')).toContain(name);
        expect(listToolGrants().find(tool => tool.kind === 'global' && tool.name === name)?.grant).toEqual([]);
        for (const id of ['panel-scribe', 'chat']) {
          const result = await callTool(id, name, name === 'pane_open' ? { surface: 'terminal' } : {});
          expect(result.isError).toBe(true);
          expect(result.content[0].text).toContain('This caller does not have an agent panel.');
        }
        if (name.startsWith('artifact_')) continue; // Full authenticated operation coverage lives in artifact-tools.test.ts.
        const result = await callTool('panel-normal', name, name === 'pane_open' ? { surface: 'terminal' } : {});
        expect(result.isError).not.toBe(true);
      }
    } finally {
      agentRegistry.untrack('panel-scribe');
      agentRegistry.untrack('panel-normal');
    }
  });
});
