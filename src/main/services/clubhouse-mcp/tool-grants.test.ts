import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../plugin-manifest-registry', () => ({
  getManifest: vi.fn(() => ({ permissions: ['mcp.tools'] })),
}));

import { GRANT_ACTIONS } from '../../../shared/agent-grants';
import { getAttributeSpec } from '../../../shared/telemetry/attributes';
import { agentRegistry } from '../agent-registry';
import { FEDERATION_MANAGEMENT_TOOLS, FEDERATION_READ_TOOLS } from '../dispatcher-federation-policy';
import { buildToolName, dispatcherToolActions, getScopedToolList, grantToolMap, listToolDefinitionsForTesting, listToolGrants, registerToolTemplate, setHandoffParticipantCheck, _resetForTesting, type ToolGroups } from './tool-registry';
import { bindingManager } from './binding-manager';
import { _resetMcpCallGateForTesting, setMcpCaller } from './mcp-call-gate';
import { _resetOrchestrationGateForTesting, setOrchestrationEnabled } from './orchestration-gate';
import { defaultGrants } from '../../../shared/default-grants';
import { registerClubhouseMcpTools } from './tools/register-all';
import { isToolGrantPassThrough, toolGrantDeclarations, TOOL_GRANT_TARGETS, type ToolGrant, type ToolGrantDeclaration } from './tool-grants';

/**
 * One line per grant, for the declaration table:
 * `agent.create on project_arg; agent.grant on project_arg if settings`.
 */
function describeToolGrant(grant: ToolGrant | undefined): string {
  if (grant === undefined) return '(none)';
  if (isToolGrantPassThrough(grant)) return `(${grant})`;
  return toolGrantDeclarations(grant)
    .map((d) => `${d.actions.join(', ')} on ${d.target}${d.ifArgs ? ` if ${d.ifArgs.join(' or ')}` : ''}${d.ifTrue ? ` if ${d.ifTrue.join(' or ')} is true` : ''}${d.ifAnyAgentSource ? ' if any-agent source' : ''}`)
    .join('; ');
}

/**
 * Full declaration formatting for the catalog snapshot (#4439): includes every
 * authorization-relevant field on ToolGrantDeclaration.
 */
function describeFullDeclaration(d: ToolGrantDeclaration): string {
  const head = `${d.actions.join(', ')} on ${d.target}`
    + `${d.ifArgs ? ` if ${d.ifArgs.join(' or ')}` : ''}`
    + `${d.ifTrue ? ` if ${d.ifTrue.join(' or ')} is true` : ''}`
    + `${d.ifAnyAgentSource ? ' if any-agent source' : ''}`;
  const flags: string[] = [];
  if (d.askHandledByTool) flags.push('ask=tool');
  if (d.strictTargets) flags.push('strict');
  if (d.allowRemote) flags.push('remote');
  if (d.requiresGroupMembership) flags.push('membership');
  if (d.from) {
    const fromParts: string[] = [`args=[${d.from.args.join(',')}]`];
    if (d.from.project !== undefined) fromParts.push(`project=${d.from.project}`);
    if (d.from.missing !== undefined) fromParts.push(`missing=${d.from.missing}`);
    if (d.from.all !== undefined) fromParts.push(`all=${d.from.all}`);
    if (d.from.names !== undefined) fromParts.push(`names=${d.from.names}`);
    flags.push(`from{${fromParts.join(',')}}`);
  }
  return flags.length > 0 ? `${head} [${flags.join(', ')}]` : head;
}

function describeFullToolGrant(grant: ToolGrant | undefined): string {
  if (grant === undefined) return '(none)';
  if (isToolGrantPassThrough(grant)) return `(${grant})`;
  const declarations = toolGrantDeclarations(grant);
  if (declarations.length === 0) return '(empty)';
  return declarations.map(describeFullDeclaration).join('; ');
}

function describeToolGroup(group: ToolGroups | undefined): string {
  if (group === undefined) return '-';
  return typeof group === 'string' ? group : [...group].sort().join(',');
}

function describeSchemaPropType(prop: unknown): string {
  if (!prop || typeof prop !== 'object') return 'unknown';
  const record = prop as { type?: unknown; enum?: unknown; anyOf?: unknown; oneOf?: unknown };
  if (typeof record.type === 'string') return record.type;
  if (Array.isArray(record.type)) return record.type.map(String).join('|');
  if (Array.isArray(record.anyOf)) return record.anyOf.map(describeSchemaPropType).join('|');
  if (Array.isArray(record.oneOf)) return record.oneOf.map(describeSchemaPropType).join('|');
  if (Array.isArray(record.enum)) return 'enum';
  return 'unknown';
}

function describeSchemaProps(properties: Record<string, unknown> | undefined): string {
  return Object.entries(properties ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, schema]) => `${name}:${describeSchemaPropType(schema)}`)
    .join(',');
}

/**
 * Every tool whose grant declaration sets `askHandledByTool: true` (#4439).
 * Adding `askHandledByTool` disables the registry's Ask first gate and trusts
 * the handler to ask itself; adding it to a new tool must be an explicit choice.
 */
const ASK_HANDLED_BY_TOOL_ALLOWLIST: Readonly<Record<string, string>> = {
  'global:cancel_repository_import': 'Shares IMPORT_GRANT; cancels only the caller\'s own owned import receipt.',
  'global:create_action': 'WATCH_ACTIVITY: Ask first cannot authorize unattended watching; rights.ts requires a saved Allow.',
  'global:create_managed_agent': 'Handler runs its own askFirst, isolation review, and import-link review before creation.',
  'global:dispose_helper': 'Handler asks with its own approval request under the orchestrator\'s approval setting.',
  'global:hand_off': 'Records a handoff receipt without prompting; a handed-off helper\'s work is already taken.',
  'global:import_repository': 'Handler enforces mandatory exact-plan human approval in Needs you via approveImportCall, even with Allow.',
  'global:preview_repository_import': 'Read-only preview sharing IMPORT_GRANT; no side effect, mandatory review happens on import_repository.',
  'global:push_agent_template': 'Preview/confirm flow handles per-consumer Needs you review and isolation/execution-policy checks.',
  'global:request_app_update': 'Handler raises its own Needs you update-restart approval request on the target computer and never applies updates.',
  'global:request_grant': 'Handler records a permission-change request in Needs you or applies governed self-narrowing.',
  'global:save_agent_template': 'Handler runs reviewIsolationChange before saving template settings.',
  'global:set_agent_setup': 'Handler resolves target and runs allowedOrAsked plus commit precondition re-check before saving setup.',
  'global:set_theme': 'Handler checks the grant and runs askFirst with a pre-write re-check before saving the theme.',
  'global:start_helper': 'Handler asks with its own approval request under the orchestrator\'s approval setting.',
  'global:start_scribe': 'Starts a Scribe helper through the helper creation flow with its own approval handling.',
  'global:subscribe': 'WATCH_ACTIVITY: Ask first cannot authorize unattended watching; rights.ts requires a saved Allow.',
  'global:update_action': 'WATCH_ACTIVITY: Ask first cannot authorize unattended watching; rights.ts requires a saved Allow.',
  'global:update_agent': 'Handler runs reviewIsolationChange / updateMcpIsolation before applying display or MCP-isolation changes.',
  'global:update_annex_network_settings': 'Handler validates expected_state and always runs askFirst with exact arguments before changing loopback exposure.',
  'global:update_telemetry_export': 'Handler validates plan and always runs askFirst with a host-only preview before applying export changes.',
  'global:update_voice_settings': 'Handler validates the change and runs askFirst with a pre-write re-check before saving voice settings.',
};

/** Registers every tool the way the app does at startup (mcp-binding-handlers). */
function registerAll() {
  _resetForTesting();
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
      if (tool.kind === 'global' && ['artifact_comment_reply', 'artifact_comments_list', 'artifact_data_get', 'artifact_data_list', 'artifact_data_set', 'artifact_list', 'artifact_show', 'pane_close', 'pane_open', 'pane_state'].includes(tool.name)) {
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
    expect(tools['browser.read']).toEqual(['get_accessibility_tree', 'get_console', 'get_page_content', 'page_snapshot', 'screenshot']);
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

  it('classifies pass-through grants and normalizes declarations directly', () => {
    expect(new Set(TOOL_GRANT_TARGETS).size).toBe(TOOL_GRANT_TARGETS.length);
    for (const pt of ['called_tool', 'plugin'] as const) {
      expect(isToolGrantPassThrough(pt)).toBe(true);
      expect(toolGrantDeclarations(pt)).toEqual([]);
    }
    const single = { actions: ['agent.read'] as const, target: 'self' as const };
    const second = { actions: ['agent.message'] as const, target: 'parent' as const };
    expect(isToolGrantPassThrough(single)).toBe(false);
    expect(isToolGrantPassThrough([single, second])).toBe(false);
    expect(isToolGrantPassThrough([])).toBe(false);
    expect(toolGrantDeclarations(single)).toEqual([single]);
    expect(toolGrantDeclarations([single, second])).toEqual([single, second]);
    expect(toolGrantDeclarations([])).toEqual([]);
  });

  it('no tool finishes a pairing: none pairs, takes a code or confirms a certificate (#3068)', () => {
    const names = registerAll().map((t) => t.name);
    expect(names.filter((n) => !['join_group_project', 'answer_group_project_auto_join_offer'].includes(n) && /pair|pin|certificate|confirm_device|join/i.test(n))).toEqual([]);
  });

  it('the whole map: every tool and its declaration', () => {
    const table = registerAll().map((t) => `${t.kind === 'global' ? '' : `${t.kind} `}${t.name}: ${describeToolGrant(t.grant)}`.trimEnd()).sort();
    expect(table.join('\n')).toMatchInlineSnapshot(`
      "action_history: action.read on app
      add_group_project_member: group_project.admin on group_project_arg
      add_project: project.add on project_arg
      add_scribe_note: agent.observe on app
      add_to_group_project: connection.manage on agent_arg
      agent change_provider: agent.configure on bound
      agent check_connectivity: agent.read on bound
      agent clear_agent: agent.reset on bound
      agent compact_agent: agent.reset on bound
      agent get_status: agent.read on bound
      agent hand_off_request: agent.message on bound
      agent preview_provider: agent.configure on bound
      agent read_output: agent.read on bound
      agent send_file: agent.message on bound
      agent send_message: agent.message on bound
      agent sleep_agent: agent.sleep on bound
      agent wake_agent: agent.wake on bound; agent.message on bound if message
      answer_group_project_auto_join_offer: group_project.admin on group_project_arg
      answer_helper_question: agent.message on my_helpers
      artifact_comment_reply:
      artifact_comments_list:
      artifact_data_get:
      artifact_data_list:
      artifact_data_set:
      artifact_list:
      artifact_show:
      browser click: browser.act on bound
      browser evaluate: browser.act on bound
      browser get_accessibility_tree: browser.read on bound
      browser get_console: browser.read on bound
      browser get_page_content: browser.read on bound
      browser navigate: browser.act on bound
      browser page_snapshot: browser.read on bound
      browser screenshot: browser.read on bound
      browser scroll: browser.act on bound
      browser type: browser.act on bound
      call_wire_tool: (called_tool)
      cancel_delivery: agent.read on self
      cancel_handoff: agent.read on self
      cancel_repository_import: project.add on project_arg
      change_remote_agent_provider: (called_tool)
      check_app_update: app.update on app
      check_handoff: agent.read on self
      clear_group_project_board: group_project.lead on group_project_arg
      close_project: project.remove on project_arg
      configure_remote_mcp_server: remote_mcp.manage on agent_arg
      confirm_group_project_unlinked_members: group_project.admin on group_project_arg
      connect_agents: connection.manage on agent_arg
      connect_orchestrators: connection.manage on agent_arg
      create_action: action.write on app; agent.watch on app if any-agent source; group_project.admin on group_project_arg if groupProjectId
      create_agent_part: library.write on library
      create_group_project: group_project.admin on app
      create_managed_agent: agent.create on project_arg; agent.grant on project_arg if settings or templateId; connection.bootstrap on created_by_me if connectToDispatcher is true
      delete_action: action.write on action_arg; group_project.admin on action_group_project
      delete_agent: agent.dispose on agent_arg
      delete_agent_part: library.write on library
      delete_agent_template: template.write on library
      delete_agents: agent.dispose on agent_arg
      delete_group_project: group_project.admin on group_project_arg
      disconnect_agents: connection.manage on agent_arg
      disconnect_orchestrators: connection.manage on agent_arg
      disconnect_remote_mcp_server: remote_mcp.manage on agent_arg
      discover_agent_assets: agent.read on agent_arg; agent.read on project_arg if source
      dismiss_group_project_refusals: group_project.admin on group_project_arg
      dispose_helper: agent.dispose on my_helpers
      exclude_group_project_member: group_project.admin on group_project_arg
      extend_scribe: agent.observe on app
      fetch_annex_peer_report: annex.read on app
      fork_agent_part: library.write on library; agent.grant on agent_arg if agent
      get_agent_activation: agent.read on agent_arg
      get_agent_part: library.read on library
      get_agent_setup: agent.read on agent_arg
      get_annex_link_health: annex.read on app
      get_annex_network_settings: settings.app.read on app
      get_annex_peer: annex.read on app
      get_annex_peer_report_cached: annex.read on app
      get_annex_status: annex.read on app
      get_annex_versions: annex.read on app
      get_delivery: agent.read on self
      get_group_project_management: group_project.admin on group_project_arg
      get_handoff: agent.read on self
      get_repository_import: project.read on all_projects
      get_telemetry_export: settings.app.read on app
      get_voice_settings: settings.app.read on app
      group-project clear_agent: group_project.lead on bound; agent.reset on group_members
      group-project clear_topic: group_project.lead on bound
      group-project compact_agent: group_project.lead on bound; agent.reset on group_members
      group-project delete_messages: group_project.lead on bound
      group-project get_project_info: group_project.read on bound
      group-project list_members: group_project.read on bound
      group-project post_bulletin: group_project.post on bound
      group-project read_bulletin: group_project.read on bound
      group-project read_message: group_project.read on bound
      group-project read_topic: group_project.read on bound
      group-project set_project_info: group_project.admin on bound
      group-project sleep_agent: group_project.lead on bound; agent.sleep on group_members
      group-project subscribe_topic: group_project.read on bound
      group-project wake_agent: group_project.lead on bound; agent.wake on group_members; agent.message on group_members if message
      hand_off: agent.dispose on my_helpers
      import_agent_asset: agent.read on agent_arg; agent.read on project_arg if source; library.read, library.write on library
      import_repository: project.add on project_arg
      inspect_helper: agent.read on agent_arg
      join_group_project: connection.manage on agent_arg; connection.manage on group_project_arg
      keep_projects_separate: project.link on project_arg
      leave_group_project: connection.manage on agent_arg; connection.manage on group_project_arg
      link_projects: project.link on project_arg
      list_abilities: agent.read on self
      list_actions: action.read on app
      list_agent_mcp_servers: agent.read on agent_arg
      list_agent_parts: library.read on library
      list_agent_templates: library.read on library
      list_agents: agent.read on all_agents
      list_annex_discovered: annex.read on app
      list_annex_links: annex.read on app
      list_annex_peers: annex.read on app
      list_connections: connection.read on agent_arg
      list_devices: device.read on app
      list_group_projects: settings.app.read on app
      list_handoffs: agent.read on self
      list_helpers: agent.read on my_helpers
      list_models: models.read on app
      list_orchestrator_controls: agent.read on connected
      list_other_dispatchers: agent.read on self
      list_pending_approvals: agent.read on app
      list_project_links: project.read on all_projects
      list_projects: project.read on all_projects
      list_remote_mcp_servers: agent.read on agent_arg
      list_remote_requests: agent.read on self
      list_scribes: agent.observe on app
      list_settings: agent.read on agent_arg if agent; settings.app.read on app
      message_parent: agent.message on parent
      message_remote_dispatcher: agent.message on remote_dispatcher
      notify_user: user.notify on app
      offer_handoff: handoff.offer on handoff_peer
      offer_handoff_to_remote_dispatcher: (called_tool)
      open_group_project_directory: settings.app.read on app
      pane_close:
      pane_open:
      pane_state:
      prepare_handoff: agent.read on self
      preview_agent_setup: agent.read on agent_arg
      preview_close_project: project.read on project_arg
      preview_delete_group_project: group_project.admin on group_project_arg
      preview_group_project_create: group_project.admin on app
      preview_group_project_retention: group_project.lead on group_project_arg
      preview_group_project_scope: group_project.admin on group_project_arg
      preview_remote_agent_provider: (called_tool)
      preview_repository_import: project.add on project_arg
      probe_capacity: device.read on app
      push_agent_template: template.write on library; template.push, agent.configure on agent_arg
      read_agent_config: agent.read on agent_arg
      read_helper_auto_rules: settings.app.read on app
      read_helper_presets: settings.app.read on app
      read_memory: agent.read on self
      read_move_transcript: agent.read on self
      read_provider_usage: settings.app.read on app
      read_settings: agent.read on agent_arg; project.read on project_arg; settings.app.read on app
      reconnect_device: device.manage on app
      remove_device: device.manage on app
      remove_from_group_project: connection.manage on agent_arg
      rename_device: device.manage on app
      report_remote_request: agent.message on self
      request_app_update: app.update on app
      request_grant: grant.request, grant.self.write on self
      respond_to_handoff: handoff.accept on handoff_peer
      restart_agent: agent.restart on agent_arg; agent.sleep on agent_arg if now is true
      restart_dispatcher: dispatcher.restart on app
      run_action: action.run on action_arg; group_project.admin on action_group_project
      save_agent_template: template.write on library
      search_memory: agent.read on self
      send_file_to_computer: handoff.send_file on app
      send_file_to_remote_dispatcher: agent.message on remote_dispatcher
      set_agent_context_window: agent.configure on agent_arg
      set_agent_setup: agent.grant, agent.configure on agent_arg
      set_connection_tools: connection.manage on agent_arg
      set_group_project_automatic_membership: group_project.admin on group_project_arg
      set_group_project_default_tools: group_project.admin on group_project_arg
      set_group_project_member_settings: group_project.admin on group_project_arg
      set_group_project_own_grant: group_project.admin on group_project_arg
      set_group_project_retention: group_project.lead on group_project_arg
      set_group_project_role: group_project.admin on group_project_arg
      set_group_project_scope: group_project.admin on group_project_arg
      set_group_project_topic_protection: group_project.lead on group_project_arg
      set_helper_presets: settings.app.write on app
      set_orchestrator_helpers: agent.configure on agent_arg
      set_theme: settings.app.write on app
      sleep_helper: agent.sleep on my_helpers
      sleep_remote_agent: (called_tool)
      start_adding_device: device.manage on app
      start_helper: agent.create on project_arg; agent.grant on project_arg if template or addParts or removeParts or access
      start_remote_mcp_sign_in: remote_mcp.manage on agent_arg
      start_scribe: agent.observe on app; agent.read on agent_arg if agents or remoteAgents; project.read on project_arg if projects; connection.manage on agent_arg if remoteAgents; agent.create on my_helpers
      start_work: agent.message on self
      stop_scribe: agent.observe on app
      subscribe: action.write on app; agent.watch on app if any-agent source
      switch_agent_to_managed: agent.grant on agent_arg; library.write on library
      tell_user: user.notify on app
      transfer_helper: connection.manage on agent_arg; agent.message on agent_arg
      triage_remote_request: agent.message on self
      unlink_project: project.link on project_arg
      update_action: action.write on action_arg; group_project.admin on action_group_project; agent.watch on app if any-agent source
      update_agent: agent.display on agent_arg; agent.configure on agent_arg if isolateMcps
      update_agent_part: library.write on library
      update_annex_network_settings: settings.app.write on app
      update_group_project: group_project.admin on group_project_arg
      update_my_card: agent.display on self
      update_project: project.display on project_arg
      update_scribe: agent.observe on app; agent.read on agent_arg if agents or remoteAgents; project.read on project_arg if projects; connection.manage on agent_arg if remoteAgents
      update_telemetry_export: settings.app.write on app
      update_voice_settings: settings.app.write on app
      voice_call_context: agent.message on self
      wake_helper: agent.wake on my_helpers; agent.message on my_helpers if message
      write_helper_closeout: agent.read on agent_arg
      write_memory: memory.write on self
      write_move_handoff: agent.read on self"
    `);
  });

  it('the full catalog: every tool, group, declaration, preGrantRefusal and input schema (#4439)', () => {
    const grants = registerAll();
    const defs = listToolDefinitionsForTesting();
    const defByKey = new Map(defs.map((d) => [`${d.kind}:${d.name}`, d]));
    expect(defs.length).toBe(grants.length);

    const lines = grants
      .map((t) => {
        const def = defByKey.get(`${t.kind}:${t.name}`);
        expect(def, `missing definition for ${t.kind}:${t.name}`).toBeDefined();
        const required = [...(def!.inputSchema.required ?? [])].sort().join(',');
        const props = describeSchemaProps(def!.inputSchema.properties);
        return [
          `${t.kind} ${t.name}`,
          describeToolGroup(t.group),
          describeFullToolGrant(t.grant),
          def!.preGrantRefusal ? 'preGrantRefusal' : '-',
          `required=[${required}]`,
          `props=${props}`,
        ].join(' | ');
      })
      .sort();

    expect(lines.join('\n')).toMatchSnapshot();
  });

  it('every askHandledByTool declaration belongs to the documented allow-list (#4439)', () => {
    const tools = registerAll();
    const flagged = tools
      .filter((t) => t.grant !== undefined && toolGrantDeclarations(t.grant).some((d) => d.askHandledByTool === true))
      .map((t) => `${t.kind}:${t.name}`)
      .sort();

    expect(flagged).toEqual(Object.keys(ASK_HANDLED_BY_TOOL_ALLOWLIST).sort());
    for (const [toolKey, reason] of Object.entries(ASK_HANDLED_BY_TOOL_ALLOWLIST)) {
      expect(reason.trim().length, `empty reason for ${toolKey}`).toBeGreaterThan(0);
    }
  });

  it('every argument name in from, ifArgs and ifTrue exists in that tool\'s inputSchema.properties (#4439)', () => {
    const grants = registerAll();
    const defs = listToolDefinitionsForTesting();
    const defByKey = new Map(defs.map((d) => [`${d.kind}:${d.name}`, d]));

    const mismatches: string[] = [];
    let checkedArgs = 0;
    for (const tool of grants) {
      if (tool.grant === undefined || isToolGrantPassThrough(tool.grant)) continue;
      const def = defByKey.get(`${tool.kind}:${tool.name}`);
      expect(def, `missing definition for ${tool.kind}:${tool.name}`).toBeDefined();
      const props = def!.inputSchema.properties ?? {};
      const seen = new Set<string>();
      const checkArg = (source: string, argName: string) => {
        checkedArgs++;
        if (Object.prototype.hasOwnProperty.call(props, argName)) return;
        const entry = `${tool.kind}:${tool.name} (${source}:${argName})`;
        if (!seen.has(entry)) {
          seen.add(entry);
          mismatches.push(entry);
        }
      };

      for (const d of toolGrantDeclarations(tool.grant)) {
        for (const arg of d.from?.args ?? []) checkArg('from.args', arg);
        if (d.from?.project !== undefined) checkArg('from.project', d.from.project);
        if (d.from?.all !== undefined) checkArg('from.all', d.from.all);
        for (const arg of d.ifArgs ?? []) checkArg('ifArgs', arg);
        for (const arg of d.ifTrue ?? []) checkArg('ifTrue', arg);
      }
    }

    expect(checkedArgs).toBeGreaterThan(50);
    expect(mismatches.sort()).toEqual([]);
  });

  it('pins list-time getScopedToolList schema edits for remote agent wires and non-Dispatcher callers (#4439)', () => {
    registerAll();
    const defs = listToolDefinitionsForTesting();
    const defByKey = new Map(defs.map((d) => [`${d.kind}:${d.name}`, d]));
    const callerId = 'catalog-schema-variant-caller';
    const projectPath = '/synthetic/catalog-schema-variant';
    const remotePeerId = 'remote-peer@00:11:22:33:44:55:66:77:88:99:aa:bb:cc:dd:ee:ff';

    bindingManager._resetForTesting();
    _resetMcpCallGateForTesting();
    _resetOrchestrationGateForTesting();
    try {
      agentRegistry.register(callerId, { projectPath, orchestrator: 'claude-code', runtime: 'chat' });
      setMcpCaller(callerId, projectPath, null);
      setOrchestrationEnabled(callerId, true, { crossProject: true });
      setHandoffParticipantCheck(() => true);
      bindingManager.bind(callerId, { targetId: remotePeerId, targetKind: 'agent', label: 'Remote Peer' });
      bindingManager.bind(callerId, { targetId: 'local-peer', targetKind: 'agent', label: 'Local Peer' });

      const listed = getScopedToolList(callerId);
      const binding = bindingManager.getBindingsForAgent(callerId).find((b) => b.targetId === remotePeerId)!;
      const localBinding = bindingManager.getBindingsForAgent(callerId).find((b) => b.targetId === 'local-peer')!;
      const localSend = listed.find((t) => t.name === buildToolName(localBinding, 'send_message'));
      expect(localSend?.inputSchema.properties).not.toHaveProperty('hold_if_sleeping');

      // 1. Remote ordinary agent wire schema additions vs registered agent templates.
      const remoteWireDiffs: string[] = [];
      for (const def of defs.filter((d) => d.kind === 'agent')) {
        const wireToolName = buildToolName(binding, def.name);
        const scopedTool = listed.find((t) => t.name === wireToolName);
        if (!scopedTool) continue;
        const baseProps = def.inputSchema.properties ?? {};
        const scopedProps = scopedTool.inputSchema.properties ?? {};
        const added = Object.entries(scopedProps)
          .filter(([k]) => !Object.prototype.hasOwnProperty.call(baseProps, k))
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => `${k}:${describeSchemaPropType(v)}`);
        const removed = Object.keys(baseProps)
          .filter((k) => !Object.prototype.hasOwnProperty.call(scopedProps, k))
          .sort();
        if (added.length > 0 || removed.length > 0) {
          remoteWireDiffs.push(`agent ${def.name} | +[${added.join(',')}] | -[${removed.join(',')}]`);
        }
      }
      remoteWireDiffs.sort();

      // 2. Non-Dispatcher caller schema removals on listed global tools (federation tools strip machine & idempotency_key).
      const federationTools = new Set([...FEDERATION_MANAGEMENT_TOOLS, ...FEDERATION_READ_TOOLS]);
      const nonDispatcherGlobalDiffs: string[] = [];
      for (const scopedTool of listed) {
        const baseDef = defByKey.get(`global:${scopedTool.name}`);
        if (!baseDef) continue;
        const baseProps = baseDef.inputSchema.properties ?? {};
        const scopedProps = scopedTool.inputSchema.properties ?? {};
        const added = Object.entries(scopedProps)
          .filter(([k]) => !Object.prototype.hasOwnProperty.call(baseProps, k))
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => `${k}:${describeSchemaPropType(v)}`);
        const removed = Object.keys(baseProps)
          .filter((k) => !Object.prototype.hasOwnProperty.call(scopedProps, k))
          .sort();
        if (added.length > 0 || removed.length > 0) {
          nonDispatcherGlobalDiffs.push(`global ${scopedTool.name} | +[${added.join(',')}] | -[${removed.join(',')}]`);
        }
      }
      nonDispatcherGlobalDiffs.sort();

      // Also verify every federation tool except list_projects declares machine/idempotency_key as expected,
      // and list_projects keeps its own machine property for non-Dispatcher callers.
      const listedProjects = listed.find((t) => t.name === 'list_projects');
      expect(listedProjects?.inputSchema.properties).toHaveProperty('machine');
      expect(nonDispatcherGlobalDiffs.every((line) => federationTools.has(line.split(' ')[1]))).toBe(true);

      expect([
        '# remote ordinary agent wire',
        ...remoteWireDiffs,
        '# non-Dispatcher global tools',
        ...nonDispatcherGlobalDiffs,
      ].join('\n')).toMatchSnapshot();
    } finally {
      agentRegistry.untrack(callerId);
      bindingManager._resetForTesting();
      _resetMcpCallGateForTesting();
      _resetOrchestrationGateForTesting();
    }
  });
});
