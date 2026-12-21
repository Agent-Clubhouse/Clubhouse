import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../plugin-manifest-registry', () => ({
  getManifest: vi.fn(() => ({ permissions: ['mcp.tools'] })),
}));

import { GRANT_ACTIONS } from '../../../shared/agent-grants';
import { getAttributeSpec } from '../../../shared/telemetry/attributes';
import { buildToolName, dispatcherToolActions, grantToolMap, listToolGrants, registerToolTemplate, _resetForTesting } from './tool-registry';
import { bindingManager } from './binding-manager';
import { defaultGrants } from '../../../shared/default-grants';
import { mcpAdapter } from './mcp-adapter';
import { registerClubhouseMcpTools } from './tools/register-all';
import { describeToolGrant, isToolGrantPassThrough, toolGrantDeclarations, TOOL_GRANT_TARGETS } from './tool-grants';

/** Registers every tool the way the app does at startup (mcp-binding-handlers). */
function registerAll() {
  _resetForTesting();
  mcpAdapter._resetForTesting();
  registerClubhouseMcpTools();
  return listToolGrants();
}

describe('tool grant declarations (#2967)', () => {
  beforeEach(() => {
    _resetForTesting();
  });

  it('every tool the app registers declares its grant', () => {
    const tools = registerAll();
    expect(tools.length).toBeGreaterThan(60);
    const missing = tools.filter((t) => t.grant === undefined).map((t) => `${t.kind}:${t.name}`);
    expect(missing).toEqual([]);
  });

  it('all real agent/group wire templates and call_wire_tool fit the complete name budget (#3738)', () => {
    const tools = registerAll();
    bindingManager._resetForTesting();
    for (const kind of ['agent', 'group-project'] as const) {
      bindingManager.bind('caller', { targetId: kind, targetKind: kind, label: 'robin'.repeat(1000), projectName: 'application'.repeat(1000) });
      const binding = bindingManager.getBindingsForAgent('caller').find(b => b.targetKind === kind)!;
      const templates = tools.filter(t => t.kind === kind);
      expect(templates.length).toBeGreaterThan(0);
      expect(Math.max(...templates.map(t => t.name.length))).toBe(kind === 'agent' ? 18 : 16);
      for (const template of templates) {
        const name = buildToolName(binding, template.name);
        expect(name.length, template.name).toBeLessThanOrEqual(kind === 'agent' ? 64 : 58);
        expect(name, template.name).toMatch(/^[A-Za-z0-9_]+$/);
      }
    }
    expect(tools.find(t => t.name === 'call_wire_tool')?.kind).toBe('global');
    expect('call_wire_tool'.length).toBeLessThanOrEqual(64);
    bindingManager._resetForTesting();
  });

  it('every declaration names known actions and a known target', () => {
    for (const tool of registerAll()) {
      if (isToolGrantPassThrough(tool.grant)) continue;
      if (tool.kind === 'global' && ['pane_state', 'pane_open', 'pane_close', 'artifact_show', 'artifact_list', 'artifact_data_list', 'artifact_data_get', 'artifact_data_set'].includes(tool.name)) {
        expect(tool.grant).toEqual([]);
        continue;
      }
      const declarations = toolGrantDeclarations(tool.grant);
      expect(declarations.length, `${tool.kind}:${tool.name}`).toBeGreaterThan(0);
      for (const d of declarations) {
        expect(d.actions.length, `${tool.kind}:${tool.name}`).toBeGreaterThan(0);
        for (const action of d.actions) expect(GRANT_ACTIONS, `${tool.kind}:${tool.name}`).toContain(action);
        expect(TOOL_GRANT_TARGETS, `${tool.kind}:${tool.name}`).toContain(d.target);
        // A wire's target exists only for a template tool, and a template tool's target is its wire's.
        if (d.target === 'bound' || d.target === 'group_members') expect(tool.kind, tool.name).not.toBe('global');
      }
    }
  });

  it('limits connection.read to list_connections', () => {
    const flagged = registerAll().filter((tool) => toolGrantDeclarations(tool.grant).some((d) => d.actions.includes('connection.read')));
    expect(flagged.map((tool) => `${tool.kind}:${tool.name}`)).toEqual(['global:list_connections']);
  });

  it('the Dispatcher\'s abilities come from tools it can call (#3238)', () => {
    registerAll();
    const callable = dispatcherToolActions();
    expect(callable.has('project.add')).toBe(true);
    expect(callable.has('project.remove')).toBe(true);
    expect(callable.has('agent.watch')).toBe(true);
    // Its own tools and its chat's count; a helper's or a connected agent's are theirs.
    const defaults = defaultGrants({ dispatcher: true, helper: false, orchestrates: false, crossProject: false });
    const withoutTool = [...new Set(defaults.map((g) => g.action))].filter((a) => !callable.has(a)).sort();
    // Canvas-only actions the Dispatcher has no canvas for, and project defaults:
    // none of them is offered in "What else can you do?".
    expect(withoutTool).toEqual([
      'browser.act', 'browser.read', 'group_project.post', 'group_project.read', 'project.configure',
    ]);
  });

  it('every tool the app registers has its own telemetry name, and the list names no other tool (#3200)', () => {
    // A name missing from clubhouse.mcp.tool reports its tool_call spans as `other`.
    const names = new Set(registerAll().map((t) => t.name));
    const allowed = getAttributeSpec('clubhouse.mcp.tool')?.values ?? [];
    expect([...names].filter((n) => !allowed.includes(n))).toEqual([]);
    expect(allowed.filter((v) => v !== 'other' && !names.has(v))).toEqual([]);
  });

  it('only wire delegation, the remote Handoff alias and remote sleep and provider controls pass through to a separately checked tool', () => {
    const passThrough = registerAll().filter((t) => isToolGrantPassThrough(t.grant)).map((t) => `${t.name}: ${t.grant}`);
    // sleep_remote_agent and the provider pair (#4011): the receiving Dispatcher runs its own bound sleep_agent,
    // preview_provider or change_provider, which its registry checks.
    expect(passThrough).toEqual(['call_wire_tool: called_tool', 'sleep_remote_agent: called_tool', 'preview_remote_agent_provider: called_tool', 'change_remote_agent_provider: called_tool', 'offer_handoff_to_remote_dispatcher: called_tool']);
  });

  it('derives permission disclosures from every declaration, including conditional actions (#3275)', () => {
    registerAll();
    const tools = grantToolMap();
    expect(tools['agent.reset']).toEqual(['clear_agent', 'compact_agent']);
    expect(tools['agent.message']).toContain('send_message');
    expect(tools['agent.message']).toContain('send_file');
    expect(tools['agent.message']).toContain('wake_agent');
    expect(tools['agent.wake']).toEqual(['wake_agent', 'wake_helper']);
    expect(tools['browser.read']).toEqual(['get_accessibility_tree', 'get_console', 'get_page_content', 'screenshot']);
    expect(Object.values(tools).flat()).not.toContain('call_wire_tool');
    // Mutating a read-only IPC reply must not change the registry.
    tools['agent.reset']?.push('not_a_tool');
    expect(grantToolMap()['agent.reset']).toEqual(['clear_agent', 'compact_agent']);
  });

  it('plugin tools are marked as plugin tools, with no action', () => {
    registerToolTemplate('plugin', 'lookup', { description: 'Look up', inputSchema: { type: 'object', properties: {} } }, async () => ({ content: [] }), { grant: 'plugin' });
    expect(listToolGrants()).toEqual([{
      kind: 'plugin', name: 'lookup', grant: 'plugin',
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    }]);
  });

  it('no tool finishes a pairing: none pairs, takes a code or confirms a certificate (#3068)', () => {
    const names = registerAll().map((t) => t.name);
    expect(names.filter((n) => !['join_group_project', 'answer_group_project_auto_join_offer'].includes(n) && /pair|pin|certificate|confirm_device|join/i.test(n))).toEqual([]);
  });

  it('the whole map: every tool and its declaration', () => {
    const table = registerAll().map((t) => `${t.kind === 'global' ? '' : `${t.kind} `}${t.name}: ${describeToolGrant(t.grant)}`.trimEnd());
    expect(table.join('\n')).toMatchInlineSnapshot(`
      "agent preview_provider: agent.configure on bound
      agent change_provider: agent.configure on bound
      agent send_message: agent.message on bound
      agent get_status: agent.read on bound
      agent read_output: agent.read on bound
      agent check_connectivity: agent.read on bound
      agent send_file: agent.message on bound
      agent clear_agent: agent.reset on bound
      agent compact_agent: agent.reset on bound
      agent wake_agent: agent.wake on bound; agent.message on bound if message
      agent sleep_agent: agent.sleep on bound
      agent hand_off_request: agent.message on bound
      browser navigate: browser.act on bound
      browser screenshot: browser.read on bound
      browser get_console: browser.read on bound
      browser click: browser.act on bound
      browser type: browser.act on bound
      browser evaluate: browser.act on bound
      browser get_page_content: browser.read on bound
      browser get_accessibility_tree: browser.read on bound
      group-project list_members: group_project.read on bound
      group-project post_bulletin: group_project.post on bound
      group-project read_bulletin: group_project.read on bound
      group-project read_topic: group_project.read on bound
      group-project get_project_info: group_project.read on bound
      group-project wake_agent: group_project.lead on bound; agent.wake on group_members; agent.message on group_members if message
      group-project sleep_agent: group_project.lead on bound; agent.sleep on group_members
      group-project subscribe_topic: group_project.read on bound
      group-project read_message: group_project.read on bound
      group-project clear_topic: group_project.lead on bound
      group-project clear_agent: group_project.lead on bound; agent.reset on group_members
      group-project compact_agent: group_project.lead on bound; agent.reset on group_members
      group-project delete_messages: group_project.lead on bound
      group-project set_project_info: group_project.admin on bound
      read_provider_usage: settings.app.read on app
      set_agent_context_window: agent.configure on agent_arg
      probe_capacity: device.read on app
      check_handoff: agent.read on self
      prepare_handoff: agent.read on self
      offer_handoff: handoff.offer on handoff_peer
      respond_to_handoff: handoff.accept on handoff_peer
      get_handoff: agent.read on self
      list_handoffs: agent.read on self
      cancel_handoff: agent.read on self
      send_file_to_computer: handoff.send_file on app
      call_wire_tool: (called_tool)
      read_agent_config: agent.read on agent_arg
      list_remote_requests: agent.read on self
      triage_remote_request: agent.message on self
      report_remote_request: agent.message on self
      message_remote_dispatcher: agent.message on remote_dispatcher
      send_file_to_remote_dispatcher: agent.message on remote_dispatcher
      sleep_remote_agent: (called_tool)
      preview_remote_agent_provider: (called_tool)
      change_remote_agent_provider: (called_tool)
      offer_handoff_to_remote_dispatcher: (called_tool)
      pane_state:
      pane_open:
      pane_close:
      artifact_show:
      artifact_list:
      artifact_data_list:
      artifact_data_get:
      artifact_data_set:
      list_group_projects: settings.app.read on app
      open_group_project_directory: settings.app.read on app
      notify_user: user.notify on app
      hand_off: agent.dispose on my_helpers
      dispose_helper: agent.dispose on my_helpers
      start_helper: agent.create on project_arg; agent.grant on project_arg if template or addParts or removeParts or access
      list_helpers: agent.read on my_helpers
      sleep_helper: agent.sleep on my_helpers
      wake_helper: agent.wake on my_helpers; agent.message on my_helpers if message
      list_projects: project.read on all_projects
      message_parent: agent.message on parent
      write_helper_closeout: agent.read on agent_arg
      transfer_helper: connection.manage on agent_arg; agent.message on agent_arg
      list_models: models.read on app
      list_agents: agent.read on all_agents
      inspect_helper: agent.read on agent_arg
      start_work: agent.message on self
      read_memory: agent.read on self
      write_memory: memory.write on self
      list_abilities: agent.read on self
      tell_user: user.notify on app
      voice_call_context: agent.message on self
      voice_offer_floor: agent.message on self
      search_memory: agent.read on self
      update_project: project.display on project_arg
      update_agent: agent.display on agent_arg
      list_settings: agent.read on agent_arg if agent; settings.app.read on app
      read_settings: agent.read on agent_arg; project.read on project_arg; settings.app.read on app
      set_orchestrator_helpers: agent.configure on agent_arg
      connect_orchestrators: connection.manage on agent_arg
      disconnect_orchestrators: connection.manage on agent_arg
      list_orchestrator_controls: agent.read on connected
      list_other_dispatchers: agent.read on self
      delete_agents: agent.dispose on agent_arg
      list_agent_parts: library.read on library
      get_agent_part: library.read on library
      discover_agent_assets: agent.read on agent_arg; agent.read on project_arg if source
      import_agent_asset: agent.read on agent_arg; agent.read on project_arg if source; library.read, library.write on library
      create_agent_part: library.write on library
      update_agent_part: library.write on library
      fork_agent_part: library.write on library; agent.grant on agent_arg if agent
      delete_agent_part: library.write on library
      get_agent_setup: agent.read on agent_arg
      get_agent_activation: agent.read on agent_arg
      set_agent_setup: agent.grant, agent.configure on agent_arg
      switch_agent_to_managed: agent.grant on agent_arg; library.write on library
      preview_agent_setup: agent.read on agent_arg
      list_agent_templates: library.read on library
      save_agent_template: template.write on library
      push_agent_template: template.write on library; template.push, agent.configure on agent_arg
      delete_agent_template: template.write on library
      create_managed_agent: agent.create on project_arg; agent.grant on project_arg if settings or templateId; connection.bootstrap on created_by_me if connectToDispatcher is true
      restart_agent: agent.restart on agent_arg; agent.sleep on agent_arg if now is true
      delete_agent: agent.dispose on agent_arg
      list_mcp_installations: agent.read on agent_arg
      get_mcp_install_status: agent.read on agent_arg
      propose_mcp_install: agent.configure, agent.grant on agent_arg
      apply_mcp_install: agent.configure, agent.grant on agent_arg
      check_mcp_install_loaded: agent.read on agent_arg
      verify_mcp_install: agent.read, agent.configure on agent_arg
      disconnect_mcp_install: agent.configure, agent.grant on agent_arg
      reload_mcp_install: agent.restart, agent.sleep on agent_arg
      answer_helper_question: agent.message on my_helpers
      preview_group_project_create: group_project.admin on app
      create_group_project: group_project.admin on app
      get_group_project_management: group_project.admin on group_project_arg
      update_group_project: group_project.admin on group_project_arg
      preview_group_project_scope: group_project.admin on group_project_arg
      set_group_project_scope: group_project.admin on group_project_arg
      add_group_project_member: group_project.admin on group_project_arg
      exclude_group_project_member: group_project.admin on group_project_arg
      set_group_project_automatic_membership: group_project.admin on group_project_arg
      answer_group_project_auto_join_offer: group_project.admin on group_project_arg
      confirm_group_project_unlinked_members: group_project.admin on group_project_arg
      set_group_project_role: group_project.admin on group_project_arg
      set_group_project_own_grant: group_project.admin on group_project_arg
      set_group_project_default_tools: group_project.admin on group_project_arg
      set_group_project_member_settings: group_project.admin on group_project_arg
      set_group_project_topic_protection: group_project.lead on group_project_arg
      preview_group_project_retention: group_project.lead on group_project_arg
      set_group_project_retention: group_project.lead on group_project_arg
      clear_group_project_board: group_project.lead on group_project_arg
      dismiss_group_project_refusals: group_project.admin on group_project_arg
      preview_delete_group_project: group_project.admin on group_project_arg
      delete_group_project: group_project.admin on group_project_arg
      add_to_group_project: connection.manage on agent_arg
      remove_from_group_project: connection.manage on agent_arg
      join_group_project: connection.manage on agent_arg; connection.manage on group_project_arg
      leave_group_project: connection.manage on agent_arg; connection.manage on group_project_arg
      connect_agents: connection.manage on agent_arg
      disconnect_agents: connection.manage on agent_arg
      set_connection_tools: connection.manage on agent_arg
      list_connections: connection.read on agent_arg
      create_action: action.write on app; agent.watch on app if any-agent source; group_project.admin on group_project_arg if groupProjectId
      list_actions: action.read on app
      update_action: action.write on action_arg; group_project.admin on action_group_project; agent.watch on app if any-agent source
      delete_action: action.write on action_arg; group_project.admin on action_group_project
      run_action: action.run on action_arg; group_project.admin on action_group_project
      action_history: action.read on app
      subscribe: action.write on app; agent.watch on app if any-agent source
      read_helper_auto_rules: settings.app.read on app
      read_helper_presets: settings.app.read on app
      set_helper_presets: settings.app.write on app
      request_grant: grant.request, grant.self.write on self
      list_pending_approvals: agent.read on app
      update_my_card: agent.display on self
      list_devices: device.read on app
      rename_device: device.manage on app
      reconnect_device: device.manage on app
      remove_device: device.manage on app
      start_adding_device: device.manage on app
      add_project: project.add on project_arg
      preview_close_project: project.read on project_arg
      close_project: project.remove on project_arg
      list_project_links: project.read on all_projects
      link_projects: project.link on project_arg
      unlink_project: project.link on project_arg
      keep_projects_separate: project.link on project_arg
      preview_repository_import: project.add on project_arg
      import_repository: project.add on project_arg
      get_repository_import: project.read on all_projects
      cancel_repository_import: project.add on project_arg
      check_app_update: app.update on app
      request_app_update: app.update on app
      cancel_delivery: agent.read on self
      get_delivery: agent.read on self
      get_annex_network_settings: settings.app.read on app
      update_annex_network_settings: settings.app.write on app
      get_annex_status: annex.read on app
      list_annex_peers: annex.read on app
      get_annex_peer: annex.read on app
      list_annex_links: annex.read on app
      get_annex_link_health: annex.read on app
      get_annex_versions: annex.read on app
      list_annex_discovered: annex.read on app
      fetch_annex_peer_report: annex.read on app
      get_annex_peer_report_cached: annex.read on app
      set_theme: settings.app.write on app
      get_voice_settings: settings.app.read on app
      update_voice_settings: settings.app.write on app
      get_telemetry_export: settings.app.read on app
      update_telemetry_export: settings.app.write on app
      scribe_record_episode: agent.observe on app
      scribe_emit_finding: agent.observe on app
      scribe_update_finding: agent.observe on app
      scribe_search: agent.observe on app
      scribe_read_raw: agent.observe on app
      scribe_read_episodes: agent.observe on app
      scribe_list_findings: agent.observe on app
      start_scribe: agent.observe on app; agent.create on my_helpers
      update_scribe: agent.observe on app; agent.create on my_helpers
      extend_scribe: agent.observe on app; agent.create on my_helpers
      stop_scribe: agent.observe on app
      list_scribes: agent.observe on app
      scribe_calibration_summary: agent.observe on app
      scribe_run_synthesis: agent.observe on app; agent.create on my_helpers
      scribe_run_shadow: agent.observe on app; agent.create on my_helpers
      write_move_handoff: agent.read on self"
    `);
  });
});
