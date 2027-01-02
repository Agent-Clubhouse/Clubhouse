import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../plugin-manifest-registry', () => ({ getManifest: vi.fn(() => ({ permissions: ['mcp.tools'] })) }));
const dispatcher = vi.hoisted(() => ({ enabled: true }));
vi.mock('../dispatcher/dispatcher-settings', async (original) => ({
  ...await original<typeof import('../dispatcher/dispatcher-settings')>(),
  isDispatcherEnabled: () => dispatcher.enabled,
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
const panelArtifacts = vi.hoisted(() => ({ publish: vi.fn(), list: vi.fn(), published: vi.fn((): unknown[] => []), agentData: vi.fn(), agentCommentsList: vi.fn(), agentCommentReply: vi.fn(), present: vi.fn(), report: vi.fn() }));
vi.mock('../agent-artifact/manager', () => ({ agentArtifactManager: () => panelArtifacts }));
const handOff = vi.hoisted(() => vi.fn(async (): Promise<unknown> => ({ outcome: 'delivered', requestId: 'req_1' })));
vi.mock('../dispatcher/dispatcher-channel', async (original) => ({
  ...await original<typeof import('../dispatcher/dispatcher-channel')>(),
  handOffToDispatcher: handOff,
  presentToDispatcherChat: panelArtifacts.present,
  deliverToChat: panelArtifacts.report,
}));

const reports = vi.hoisted(() => ({ fetch: vi.fn(), cache: vi.fn(), granted: false, configure: false }));
/** What a person saved on the Dispatcher's permissions page, which is under the controller's id. */
const saved = vi.hoisted(() => ({ controller: [] as GrantChange[], chat: [] as GrantChange[] }));
vi.mock('../annex-peer-reports', () => ({ fetchAnnexPeerReport: reports.fetch, getAnnexPeerReportCached: reports.cache }));
vi.mock('../agent-grants-store', async (original) => {
  const actual = await original<typeof import('../agent-grants-store')>();
  return { ...actual, listAgentsWithGrantChanges: () => ['someone-else', 'dispatcher'],
    getAgentGrantChanges: (id: string) => id === 'dispatcher' ? { changes: saved.controller }
    : id === 'chat' && saved.chat.length ? { changes: saved.chat }
    : id === 'chat' && reports.configure
    ? { changes: [{ action: 'agent.configure', target: { kind: 'any' }, mode: 'allow' }] }
    : id === 'report-reader'
    ? { changes: reports.granted ? [{ action: 'annex.read', target: { kind: 'app' }, mode: 'allow' }] : [] }
    : actual.getAgentGrantChanges(id) };
});

import type { GrantChange } from '../../../shared/agent-grant-changes';
import { paneState, resetAgentPanelBridgeForTesting, onPaneCommand } from '../agent-panel-mcp-bridge';
import { callTool, getScopedToolList, listToolGrants, refusalReasonOf, _resetForTesting } from './tool-registry';
import { toolGrantDeclarations } from './tool-grants';
import { registerClubhouseMcpTools } from './tools/register-all';
import { setMcpCaller, _resetMcpCallGateForTesting } from './mcp-call-gate';
import { _resetOrchestrationGateForTesting, setOrchestrationEnabled } from './orchestration-gate';
import {
  _resetDispatcherGateForTesting, isDispatcherAgent, isDispatcherChatAgent, isTrackedDispatcher, setDispatcherAgent, setDispatcherChatAgent, setDispatcherIdLookup,
} from './dispatcher-gate';
import { callerGrants } from './grant-check';
import * as durableConfig from '../agent-config';
import { agentRegistry } from '../agent-registry';
import { DISPATCHER_CHAT_INSTRUCTIONS, DISPATCHER_INSTRUCTIONS } from '../dispatcher/dispatcher-service';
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
  _resetMcpCallGateForTesting();
  _resetOrchestrationGateForTesting();
  _resetDispatcherGateForTesting();
  registerClubhouseMcpTools();
  setMcpCaller('chat', PROJECT, {});
  setMcpCaller('dispatcher', PROJECT, {});
  setDispatcherChatAgent('chat', true);
  setDispatcherAgent('dispatcher', true);
  handOff.mockImplementation(vi.fn(async () => ({ outcome: 'delivered', requestId: 'req_1' })));
  resetAgentPanelBridgeForTesting();
  panelArtifacts.publish.mockImplementation(vi.fn(async () => ({ artifactId: 'summary', version: 1, title: 'Plan' })));
  panelArtifacts.list.mockImplementation(vi.fn(() => [{ agentId: 'chat', artifactId: 'summary' }, { agentId: 'foreign', artifactId: 'secret' }]));
  panelArtifacts.agentData.mockImplementation(vi.fn(() => ({ untrusted: true, content: 'saved' })));
  panelArtifacts.agentCommentsList.mockImplementation(vi.fn(() => ({ untrusted: true, content: 'threads' })));
  panelArtifacts.agentCommentReply.mockImplementation(vi.fn(async () => ({ artifactId: 'summary', threadId: 't1', replyId: 'r1', createdAt: 1 })));
  panelArtifacts.present.mockImplementation(vi.fn(async () => ({ outcome: 'delivered' })));
  panelArtifacts.report.mockImplementation(vi.fn(async () => ({ outcome: 'delivered' })));
  saved.controller = []; saved.chat = [];
  reports.granted = false; reports.configure = false; reports.fetch.mockReset(); reports.cache.mockReset();
  reports.cache.mockReturnValue(null); reports.fetch.mockResolvedValue({ label: 'reported by Mini at time', fetchedAt: 'time' });
});

describe('the Dispatcher\'s chat', () => {
  it('teaches artifact creation and the Dispatcher decision on controller presentation messages', () => {
    for (const phrase of ['cross-project summary', 'interactive planning worksheet', 'artifact_show', 'pane_open', 'Browser and Artifacts only', 'mention it, or drop it', 'marked `shared`', 'A foreign folder path grants no access']) expect(DISPATCHER_CHAT_INSTRUCTIONS).toContain(phrase);
    for (const phrase of ['controller has no view', 'tell_user', 'present_url', 'present_artifact_path', 'present_artifact_id', '`message` (what to show and why)', 'It sends a message', 'mention it, or drop it']) expect(DISPATCHER_INSTRUCTIONS).toContain(phrase);
  });
  it('cannot cancel delivery through a stale tool list', async () => {
    const result = await callTool('chat', 'cancel_delivery', { delivery_id: 'another-delivery' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Dispatcher chat reads delivery status only');
  });
  it('is offered reading, own-panel tools and start_work, and nothing that acts on other agents', () => {
    // update_agent and update_project name their target in the arguments, so a listing can't
    // check it; the call is refused (below: the chat holds no agent.display or project.display).
    expect(names('chat')).toEqual(['artifact_comment_reply', 'artifact_comments_list', 'artifact_data_get', 'artifact_data_list', 'artifact_data_set', 'artifact_list', 'artifact_show', 'get_annex_link_health', 'get_annex_network_settings', 'get_annex_peer', 'get_annex_peer_report_cached', 'get_annex_status', 'get_annex_versions', 'get_delivery', 'get_telemetry_export', 'get_voice_settings', 'inspect_helper', 'list_abilities', 'list_agent_mcp_servers', 'list_agents', 'list_annex_discovered', 'list_annex_links', 'list_annex_peers', 'list_group_projects', 'list_other_dispatchers', 'list_projects', 'list_remote_mcp_servers', 'list_settings', 'pane_close', 'pane_open', 'pane_state', 'read_agent_config', 'read_helper_auto_rules', 'read_helper_presets', 'read_memory', 'read_provider_usage', 'read_settings', 'search_memory', 'start_work', 'update_agent', 'update_project']);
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
      // Using the Browser tabs of its own panel, and only those (below): the Dispatcher's own row.
      { action: 'browser.act', target: { kind: 'connected' }, mode: 'allow', source: 'every_agent' },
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
    const protectedTools = offered.filter((tool) => DISPATCHER_MENTIONED_TOOLS.has(tool) || isDispatcherCoreTool(tool));
    expect(fits).toBe(true);
    expect(own.length + protectedTools.length).toBeLessThanOrEqual(COPILOT_EAGER_TOOL_CEILING);
    const hidden = exclude.map((name) => name.replace(/^clubhouse-/, ''));
    expect(hidden.filter((tool) => DISPATCHER_MENTIONED_TOOLS.has(tool) || isDispatcherCoreTool(tool))).toEqual([]);
    for (const tool of ['tell_user', 'update_scribe']) {
      expect(protectedTools).toContain(tool);
      expect(hidden).not.toContain(tool);
    }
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


describe('own-panel authority for Dispatcher Chat, controller, scribes and helpers', () => {
  const paneTools = ['artifact_comment_reply', 'artifact_comments_list', 'artifact_data_get', 'artifact_data_list', 'artifact_data_set', 'artifact_list', 'artifact_show', 'pane_close', 'pane_open', 'pane_state'];
  beforeEach(() => {
    for (const id of ['chat', 'dispatcher', 'panel-scribe', 'panel-normal', 'dispatcher-helper']) {
      setMcpCaller(id, PROJECT, id === 'panel-scribe' ? { scribe: true } : {});
      agentRegistry.register(id, { projectPath: PROJECT, cwd: PROJECT, nonce: 'live', orchestrator: 'claude-code', runtime: 'chat' });
    }
  });
  afterEach(() => { for (const id of ['chat', 'dispatcher', 'panel-scribe', 'panel-normal', 'dispatcher-helper']) agentRegistry.untrack(id); });
  it('excludes controller and scribes from listings and stale calls before any panel/artifact access', async () => {
    const changed = vi.fn<(command: unknown) => void>();
    const stop = onPaneCommand(changed);
    try {
      for (const name of paneTools) {
        expect(names('chat')).toContain(name);
        expect(names('panel-normal')).toContain(name);
        expect(names('dispatcher-helper')).toContain(name);
        expect(listToolGrants().find(tool => tool.kind === 'global' && tool.name === name)?.grant).toEqual([]);
        for (const id of ['panel-scribe', 'dispatcher']) {
          expect(names(id)).not.toContain(name);
          const result = await callTool(id, name, name === 'pane_open' ? { surface: 'browser', url: 'https://example.com' } : {});
          expect(result.isError).toBe(true);
          expect(result.content[0].text).toContain('This caller does not have an agent panel.');
        }
      }
      expect(changed).not.toHaveBeenCalled();
      expect(panelArtifacts.publish).not.toHaveBeenCalled();
      expect(panelArtifacts.list).not.toHaveBeenCalled();
      expect(panelArtifacts.agentData).not.toHaveBeenCalled();
    } finally { stop(); }
  });
  it('allows zero-grant Chat state/open/close only for Browser and Artifacts, without targeting others', async () => {
    const untouched = paneState('panel-normal');
    expect((await callTool('chat', 'pane_state', {})).isError).not.toBe(true);
    for (const args of [{ surface: 'browser', url: 'https://example.com' }, { surface: 'artifacts', artifactId: 'summary', version: 1 }]) {
      const result = await callTool('chat', 'pane_open', args);
      expect(result.isError, result.content[0]?.text).not.toBe(true);
      expect(paneState('chat')).toMatchObject({ open: true, surface: args.surface });
    }
    for (const version of [0, -1, 1.5, '1', Number.MAX_SAFE_INTEGER + 1]) {
      const before = paneState('chat');
      const result = await callTool('chat', 'pane_open', { surface: 'artifacts', artifactId: 'summary', version });
      expect(result.isError).toBe(true);
      expect(paneState('chat')).toEqual(before);
    }
    for (const surface of ['files', 'changes', 'terminal']) {
      const before = paneState('chat');
      const result = await callTool('chat', 'pane_open', { surface, ...(surface === 'files' && { path: 'index.html' }) });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('PANE_REQUEST_REFUSED');
      expect(paneState('chat')).toEqual(before);
    }
    expect((await callTool('chat', 'pane_open', { surface: 'browser', agentId: 'panel-normal' })).isError).toBe(true);
    expect((await callTool('chat', 'pane_close', {})).isError).not.toBe(true);
    expect(paneState('chat').open).toBe(false);
    expect(paneState('panel-normal')).toEqual(untouched);
    for (const id of ['panel-normal', 'dispatcher-helper']) for (const surface of ['files', 'changes', 'terminal', 'browser', 'artifacts']) {
      expect((await callTool(id, 'pane_open', { surface, ...(surface === 'files' && { path: 'index.html' }) })).isError).not.toBe(true);
      expect(paneState(id).surface).toBe(surface);
    }
  });
  it('allows every artifact operation on Chat own identity with no grant', async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['artifact_show', { path: 'report', title: 'Plan' }], ['artifact_list', {}],
      ['artifact_data_list', { artifactId: 'summary' }], ['artifact_data_get', { artifactId: 'summary', key: 'plan' }],
      ['artifact_data_set', { artifactId: 'summary', key: 'plan', valueJson: 'true' }],
      ['artifact_comments_list', { artifactId: 'summary' }],
      ['artifact_comment_reply', { artifactId: 'summary', threadId: 't1', message: 'Updated.' }],
    ];
    for (const [name, args] of cases) expect((await callTool('chat', name, args)).isError).not.toBe(true);
    expect(panelArtifacts.publish).toHaveBeenCalledWith('chat', 'live', 'report', 'Plan', undefined);
    expect(panelArtifacts.agentData.mock.calls.every(call => call[0] === 'chat' && call[1] === 'live')).toBe(true);
    expect(paneState('chat')).toMatchObject({ open: true, surface: 'artifacts' });
    const listed = await callTool('chat', 'artifact_list', {});
    expect(JSON.parse(listed.content[0].text)).toEqual([{ agentId: 'chat', artifactId: 'summary' }]);
    expect((await callTool('chat', 'artifact_show', { path: 'report', title: 'Plan', agentId: 'foreign' })).isError).toBe(true);
  });
  it('offers controller-only tell_user presentation as a message and never commands a panel', async () => {
    const request = { url: 'https://example.com', artifactPath: '/controller/report', title: 'Plan', reason: 'Compare projects' };
    const args = { present_url: request.url, present_artifact_path: request.artifactPath, present_title: request.title, message: request.reason };
    const changed = vi.fn<(command: unknown) => void>();
    const stop = onPaneCommand(changed);
    const before = paneState('chat');
    try {
      expect(names('dispatcher')).toContain('tell_user');
      for (const id of ['chat', 'panel-scribe', 'panel-normal', 'dispatcher-helper']) {
        expect(names(id)).not.toContain('tell_user');
        expect((await callTool(id, 'tell_user', args)).isError).toBe(true);
      }
      expect((await callTool('dispatcher', 'tell_user', args)).isError).not.toBe(true);
      expect(panelArtifacts.present).toHaveBeenCalledExactlyOnceWith('dispatcher', request);
      expect(panelArtifacts.report).not.toHaveBeenCalled();
      expect(changed).not.toHaveBeenCalled(); expect(paneState('chat')).toEqual(before);
      setMcpCaller('dispatcher', PROJECT, { scribe: true });
      expect(names('dispatcher')).not.toContain('tell_user');
      expect((await callTool('dispatcher', 'tell_user', args)).isError).toBe(true);
      expect(panelArtifacts.present).toHaveBeenCalledTimes(1);
    } finally { stop(); }
  });
  it('passes a sealed artifact reference on, and refuses one that names an owner', async () => {
    const args = { present_artifact_id: 'report', present_artifact_version: 2, message: 'Ready to review' };
    expect((await callTool('dispatcher', 'tell_user', args)).isError).not.toBe(true);
    expect(panelArtifacts.present).toHaveBeenCalledExactlyOnceWith('dispatcher', { artifactId: 'report', artifactVersion: 2, reason: 'Ready to review' });
    expect((await callTool('dispatcher', 'tell_user', { ...args, owner: 'foreign' })).isError).toBe(true);
    expect((await callTool('chat', 'tell_user', args)).isError).toBe(true);
    expect(panelArtifacts.present).toHaveBeenCalledTimes(1);
  });
  it('keeps ordinary tell_user reports on the existing news channel', async () => {
    expect((await callTool('dispatcher', 'tell_user', { message: 'The plan is complete.', kind: 'answer', from: 'worker' })).isError).not.toBe(true);
    expect(panelArtifacts.report).toHaveBeenCalledExactlyOnceWith('dispatcher', { message: 'The plan is complete.', kind: 'answer', from: 'worker' });
    expect(panelArtifacts.present).not.toHaveBeenCalled();
  });
  it.each([{ present_url: 1, message: 'Plan' }, { present_title: false, message: 'Plan' }, { present_url: 'https://example.com' }, { present_url: 'https://example.com', message: ' ' }])('refuses malformed presentation fields before channel delivery: %j', async args => {
    expect((await callTool('dispatcher', 'tell_user', args)).isError).toBe(true);
    expect(panelArtifacts.present).not.toHaveBeenCalled();
    expect(panelArtifacts.report).not.toHaveBeenCalled();
  });
});

describe('Dispatcher Chat and Browser tabs', () => {
  const OWN = 'panel-browser:chat:tab-1';
  const READ = ['get_accessibility_tree', 'get_console', 'get_page_content', 'page_snapshot', 'screenshot'];
  const ACT = ['click', 'evaluate', 'navigate', 'scroll', 'type'];
  const bind = (targetId: string, agentId = 'chat') => bindingManager.bind(agentId, { targetId, targetKind: 'browser', label: 'Browser' });
  const browserTools = (agentId = 'chat') => names(agentId).filter((name) => name.startsWith('browser__')).map((name) => name.split('__')[2]);
  const tool = (targetId: string, suffix: string) => `browser__${targetId.replace(/[^a-zA-Z0-9]/g, '_')}__${suffix}`;
  const row = (action: 'browser.read' | 'browser.act', mode: 'allow' | 'ask' | 'off', target: GrantChange['target'] = { kind: 'connected' }): GrantChange => ({ action, target, mode });
  beforeEach(() => {
    bindingManager._resetForTesting();
    setDispatcherIdLookup((id) => id === 'dispatcher');
  });
  afterEach(() => { bindingManager._resetForTesting(); dispatcher.enabled = true; });

  it('offers every Browser tool on its own tab, and none without one', async () => {
    expect(browserTools()).toEqual([]);
    bind(OWN);
    expect(browserTools()).toEqual([...READ, ...ACT].sort());
    // Past the group, grant and tab checks: only the missing page stops it.
    expect((await callTool('chat', tool(OWN, 'page_snapshot'), {})).content[0].text).toContain('not found or not ready');
    expect((await callTool('chat', tool(OWN, 'scroll'), { direction: 'down' })).content[0].text).toContain('not found or not ready');
  });

  it.each([
    ['another agent\u2019s panel tab', 'panel-browser:panel-normal:tab-1'],
    ['the controller\u2019s id', 'panel-browser:dispatcher:tab-1'],
    ['a canvas browser', 'widget-1'],
    ['a malformed panel id', 'panel-browser:chat:tab-1:extra'],
    ['a look-alike id', 'panel-browser:chat2:tab-1'],
  ])('refuses %s even when it is bound and granted on everything', async (_what, targetId) => {
    saved.controller = [row('browser.read', 'allow', { kind: 'any' }), row('browser.act', 'allow', { kind: 'any' })];
    bind(targetId);
    expect(browserTools()).toEqual([]);
    for (const suffix of [...READ, ...ACT]) {
      const result = await callTool('chat', tool(targetId, suffix), {});
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe('Dispatcher chat can use only the Browser tabs in its own panel.');
    }
  });

  it('follows the Dispatcher\u2019s two Browser permissions, on the next list and call', async () => {
    bind(OWN);
    saved.controller = [row('browser.act', 'off')];
    expect(browserTools()).toEqual(READ);
    expect((await callTool('chat', tool(OWN, 'click'), { selector: 'a' })).content[0].text).toContain('browser.act');
    saved.controller = [row('browser.read', 'off')];
    expect(browserTools()).toEqual(ACT);
    expect((await callTool('chat', tool(OWN, 'page_snapshot'), {})).content[0].text).toContain('browser.read');
    saved.controller = [row('browser.read', 'off'), row('browser.act', 'off')];
    expect(browserTools()).toEqual([]);
    saved.controller = [row('browser.act', 'ask')];
    expect(callerGrants('chat').filter((g) => g.action === 'browser.act').map((g) => g.mode)).toEqual(['ask']);
    expect(browserTools()).toEqual([...READ, ...ACT].sort());
  });

  it('loses its own tab\u2019s tools while the Dispatcher is turned off, whatever is granted', async () => {
    bind(OWN);
    saved.controller = [row('browser.read', 'allow', { kind: 'any' }), row('browser.act', 'allow', { kind: 'any' })];
    expect(browserTools()).toEqual([...READ, ...ACT].sort());
    // Missing arguments are refused before permissions are looked at.
    const required: Record<string, Record<string, string>> = { evaluate: { expression: 'document.title' }, navigate: { url: 'https://example.com/' }, type: { selector: 'a', text: 'x' }, click: { selector: 'a' }, scroll: { direction: 'down' } };
    dispatcher.enabled = false;
    expect(browserTools()).toEqual([]);
    for (const suffix of [...READ, ...ACT]) {
      const result = await callTool('chat', tool(OWN, suffix), required[suffix] ?? {});
      expect(result.isError, suffix).toBe(true);
      expect(refusalReasonOf(result), suffix).toBe('no_grant');
    }
  });

  it('takes no Browser permission from a row saved under the chat\u2019s own id', () => {
    bind(OWN);
    saved.controller = [row('browser.read', 'off'), row('browser.act', 'off')];
    saved.chat = [row('browser.read', 'allow', { kind: 'any' }), row('browser.act', 'allow')];
    expect(browserTools()).toEqual([]);
  });

  it('gains nothing else from the controller\u2019s permissions', () => {
    saved.controller = [{ action: 'agent.dispose', target: { kind: 'any' }, mode: 'allow' }, { action: 'settings.app.write', target: { kind: 'app' }, mode: 'allow' }];
    const actions = callerGrants('chat').map((g) => g.action);
    expect(actions).not.toContain('agent.dispose');
    expect(actions).not.toContain('settings.app.write');
  });

  it('leaves ordinary agents and the controller with their canvas browsers', () => {
    setMcpCaller('ordinary', PROJECT, {});
    for (const id of ['ordinary', 'dispatcher']) {
      bind('widget-1', id);
      expect(browserTools(id)).toEqual([...READ, ...ACT].sort());
    }
  });
});
