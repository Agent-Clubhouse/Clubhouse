import { removeTestTempDirSync } from '../../../../test/temp-dir';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig } from '../../../shared/types';
import { defaultGrants } from '../../../shared/default-grants';
import { applyGrantChanges, grantKey } from '../../../shared/agent-grant-changes';
import { evaluateGrant } from '../../../shared/agent-grants';

const state = vi.hoisted(() => ({
  userDataDir: '',
  dispatcherEnabled: true,
  dispatcherDir: '',
  hadDispatcherAgentsFile: false,
  prevDispatcherAgentsContent: '' as string | null,
}));

vi.mock('electron', async (original) => {
  const actual = await original<typeof import('electron')>();
  return {
    ...actual,
    app: {
      ...actual.app,
      getPath: (name: Parameters<typeof actual.app.getPath>[0]) => (name === 'userData' && state.userDataDir ? state.userDataDir : actual.app.getPath(name)),
    },
  };
});

vi.mock('../plugin-manifest-registry', () => ({ getManifest: vi.fn(() => ({ permissions: ['mcp.tools'] })) }));
vi.mock('../dispatcher/dispatcher-settings', async (original) => ({
  ...await original<typeof import('../dispatcher/dispatcher-settings')>(),
  isDispatcherEnabled: () => state.dispatcherEnabled,
}));
vi.mock('../dispatcher/dispatcher-service', async (original) => ({
  ...await original<typeof import('../dispatcher/dispatcher-service')>(),
  isDispatcherAgentId: (id: string) => id === 'dispatcher-ctrl',
  resolveDispatcherIdentity: (projectPath: string, agentId: string) => ({ projectPath, agentId }),
}));

import { callTool, dispatcherToolActions, getScopedToolList, invalidateToolListCache, _resetForTesting } from '../clubhouse-mcp/tool-registry';
import { mcpAdapter } from '../clubhouse-mcp/mcp-adapter';
import { registerClubhouseMcpTools } from '../clubhouse-mcp/tools/register-all';
import { agentRegistry } from '../agent-registry';
import { setMcpCaller, _resetMcpCallGateForTesting } from '../clubhouse-mcp/mcp-call-gate';
import { setOrchestrationEnabled, _resetOrchestrationGateForTesting } from '../clubhouse-mcp/orchestration-gate';
import { setDispatcherAgent, setDispatcherChatAgent, _resetDispatcherGateForTesting } from '../clubhouse-mcp/dispatcher-gate';
import { callerGrants, checkToolGrant } from '../clubhouse-mcp/grant-check';
import { updateAgentGrantChanges } from '../agent-grants-store';
import { effectiveAgentGrants, readAgentGrants, setAgentGrant } from '../agent-grants-service';
import { accessCeilingRefusal } from '../clubhouse-mcp/access-ceiling';
import { isCrossProjectAllowed } from '../orchestration-policy';
import { getDispatcherPath } from './dispatcher-paths';
import dispatcherInstructions from './dispatcher-instructions.md';
import toolProceduresSkill from './skills/work/tool-procedures/SKILL.md';

const HELPER_TOOLS = [
  'start_helper',
  'list_helpers',
  'sleep_helper',
  'wake_helper',
  'hand_off',
  'dispose_helper',
  'answer_helper_question',
  'list_models',
] as const;

beforeEach(() => {
  state.userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctrl-helper-gates-'));
  state.dispatcherEnabled = true;
  state.dispatcherDir = getDispatcherPath();
  const controllerConfig: DurableAgentConfig = {
    id: 'dispatcher-ctrl',
    name: 'Dispatcher',
    color: 'indigo',
    createdAt: '2026-12-01T00:00:00Z',
    orchestrator: 'claude-code',
  };
  const agentsFile = path.join(state.dispatcherDir, '.clubhouse', 'agents.json');
  state.hadDispatcherAgentsFile = fs.existsSync(agentsFile);
  state.prevDispatcherAgentsContent = state.hadDispatcherAgentsFile ? fs.readFileSync(agentsFile, 'utf-8') : null;
  fs.mkdirSync(path.dirname(agentsFile), { recursive: true });
  fs.writeFileSync(agentsFile, JSON.stringify([controllerConfig], null, 2));

  _resetForTesting();
  mcpAdapter._resetForTesting();
  _resetMcpCallGateForTesting();
  _resetOrchestrationGateForTesting();
  _resetDispatcherGateForTesting();
  registerClubhouseMcpTools();

  agentRegistry.register('dispatcher-ctrl', {
    projectPath: state.dispatcherDir,
    orchestrator: 'claude-code',
    runtime: 'chat',
    launchAccess: { access: 'auto_edit', freeAgentMode: false },
  });
  agentRegistry.register('dispatcher-chat', {
    projectPath: path.join(path.dirname(state.dispatcherDir), 'dispatcher-chat'),
    orchestrator: 'claude-code',
    runtime: 'chat',
    launchAccess: { access: 'ask', freeAgentMode: false },
  });
  setMcpCaller('dispatcher-ctrl', state.dispatcherDir, {});
  setMcpCaller('dispatcher-chat', path.join(path.dirname(state.dispatcherDir), 'dispatcher-chat'), {});
  setDispatcherAgent('dispatcher-ctrl', true);
  setDispatcherChatAgent('dispatcher-chat', true);
});

afterEach(() => {
  agentRegistry.untrack('dispatcher-ctrl');
  agentRegistry.untrack('dispatcher-chat');
  _resetMcpCallGateForTesting();
  _resetOrchestrationGateForTesting();
  _resetDispatcherGateForTesting();
  const agentsFile = path.join(state.dispatcherDir, '.clubhouse', 'agents.json');
  if (state.hadDispatcherAgentsFile && state.prevDispatcherAgentsContent !== null) {
    fs.writeFileSync(agentsFile, state.prevDispatcherAgentsContent);
  } else if (fs.existsSync(agentsFile)) {
    fs.rmSync(agentsFile, { force: true });
  }
  removeTestTempDirSync(state.userDataDir);
  state.userDataDir = '';
});

describe('PR 2: Dispatcher controller tool gates, grants, ceiling, and copy (#4749)', () => {
  it('opens orchestration and crossProject tool gates for the Dispatcher controller only', async () => {
    const controllerTools = getScopedToolList('dispatcher-ctrl').map((t) => t.name);
    for (const tool of HELPER_TOOLS) {
      expect(controllerTools, `controller should list ${tool}`).toContain(tool);
    }
    expect(controllerTools).toContain('list_projects');
    expect(dispatcherToolActions().has('models.read')).toBe(true);
    expect(await isCrossProjectAllowed(state.dispatcherDir, 'dispatcher-ctrl')).toBe(true);

    // Turning Dispatcher off immediately closes helper tools for the controller.
    state.dispatcherEnabled = false;
    invalidateToolListCache();
    const offTools = getScopedToolList('dispatcher-ctrl').map((t) => t.name);
    for (const tool of HELPER_TOOLS) {
      expect(offTools, `controller off should not list ${tool}`).not.toContain(tool);
    }
    const refusedWhenOff = await callTool('dispatcher-ctrl', 'list_helpers', {});
    expect(refusedWhenOff.isError).toBe(true);
  });

  it('strictly blocks dispatcherChat from listing or calling any helper tool even if orchestration gate is set', async () => {
    setOrchestrationEnabled('dispatcher-chat', true, { crossProject: true });
    invalidateToolListCache();

    const chatTools = getScopedToolList('dispatcher-chat').map((t) => t.name);
    for (const tool of [...HELPER_TOOLS, 'add_to_group_project', 'remove_from_group_project']) {
      expect(chatTools, `dispatcherChat must never list ${tool}`).not.toContain(tool);
      const res = await callTool('dispatcher-chat', tool, {
        name: 'h',
        task: 't',
        helper: 'h',
        how: 'copied',
        requestId: 'req-1',
        group_project: 'gp',
      });
      expect(res.isError, `dispatcherChat must be refused calling ${tool}`).toBe(true);
    }
  });

  it('gives the controller default Allow grants on my_helpers while preserving Ask on non-helper agent.dispose', async () => {
    const defaults = defaultGrants({ dispatcher: true, helper: false, orchestrates: true, crossProject: true });
    for (const action of ['agent.create', 'agent.dispose', 'agent.wake', 'agent.sleep', 'agent.message'] as const) {
      const found = defaults.find((g) => grantKey(g) === grantKey({ action, target: { kind: 'my_helpers' } }));
      expect(found, `${action} on my_helpers`).toMatchObject({ action, target: { kind: 'my_helpers' }, mode: 'allow', source: 'structural' });
    }
    // Non-helper agent disposal remains Ask first.
    expect(evaluateGrant(
      { caller: { kind: 'agent', agentId: 'dispatcher-ctrl' }, action: 'agent.dispose', target: { kind: 'agent', relations: [] } },
      defaults,
    ).outcome).toBe('ask');
    // Helper disposal defaults to Allow.
    expect(evaluateGrant(
      { caller: { kind: 'agent', agentId: 'dispatcher-ctrl' }, action: 'agent.dispose', target: { kind: 'agent', relations: ['my_helper'] } },
      defaults,
    ).outcome).toBe('allow');

    // agent-grants-service exposes orchestrates: true and the my_helpers Allow rows.
    const view = await readAgentGrants(state.dispatcherDir, 'dispatcher-ctrl');
    expect(view.dispatcher).toBe(true);
    expect(view.orchestrates).toBe(true);
    for (const action of ['agent.create', 'agent.dispose', 'agent.wake', 'agent.sleep', 'agent.message'] as const) {
      const row = view.rows.find((r) => r.action === action && r.target.kind === 'my_helpers');
      expect(row, `view row ${action}@my_helpers`).toMatchObject({ mode: 'allow', defaultMode: 'allow' });
    }
  });

  it('never overwrites a user-set grant Deny (mode off): saved Deny survives defaults and blocks tool calls', async () => {
    await setAgentGrant(state.dispatcherDir, 'dispatcher-ctrl', {
      action: 'agent.sleep',
      target: { kind: 'my_helpers' },
      mode: 'off',
    });
    await setAgentGrant(state.dispatcherDir, 'dispatcher-ctrl', {
      action: 'agent.wake',
      target: { kind: 'my_helpers' },
      mode: 'off',
    });
    await setAgentGrant(state.dispatcherDir, 'dispatcher-ctrl', {
      action: 'agent.message',
      target: { kind: 'my_helpers' },
      mode: 'off',
    });
    await setAgentGrant(state.dispatcherDir, 'dispatcher-ctrl', {
      action: 'agent.dispose',
      target: { kind: 'my_helpers' },
      mode: 'off',
    });
    await setAgentGrant(state.dispatcherDir, 'dispatcher-ctrl', {
      action: 'agent.create',
      target: { kind: 'my_helpers' },
      mode: 'off',
    });

    // Setting an unrelated grant must not clobber any saved Deny.
    await setAgentGrant(state.dispatcherDir, 'dispatcher-ctrl', {
      action: 'settings.app.write',
      target: { kind: 'app' },
      mode: 'allow',
    });

    const view = await readAgentGrants(state.dispatcherDir, 'dispatcher-ctrl');
    for (const action of ['agent.create', 'agent.dispose', 'agent.wake', 'agent.sleep', 'agent.message'] as const) {
      const row = view.rows.find((r) => r.action === action && r.target.kind === 'my_helpers');
      expect(row, `saved Deny must survive for ${action}@my_helpers`).toMatchObject({ mode: 'off', source: 'user' });
    }

    const effective = await effectiveAgentGrants(state.dispatcherDir, 'dispatcher-ctrl');
    const live = callerGrants('dispatcher-ctrl');
    for (const grants of [effective, live]) {
      for (const action of ['agent.wake', 'agent.sleep', 'agent.message'] as const) {
        expect(evaluateGrant(
          { caller: { kind: 'agent', agentId: 'dispatcher-ctrl' }, action, target: { kind: 'agent', relations: ['my_helper'] } },
          grants,
        )).toEqual({ outcome: 'refuse', reason: 'no_grant' });
      }
    }

    expect(checkToolGrant('dispatcher-ctrl', { actions: ['agent.sleep'], target: 'my_helpers' }, {}).ok).toBe(false);
    expect(checkToolGrant('dispatcher-ctrl', { actions: ['agent.wake'], target: 'my_helpers' }, {}).ok).toBe(false);
    expect(checkToolGrant('dispatcher-ctrl', { actions: ['agent.message'], target: 'my_helpers' }, {}).ok).toBe(false);

    // Pure applyGrantChanges check: user Deny on agent.create@my_helpers never reverts to Allow.
    const defaults = defaultGrants({ dispatcher: true, helper: false, orchestrates: true, crossProject: true });
    const deniedCreate = applyGrantChanges(defaults, {
      changes: [{ action: 'agent.create', target: { kind: 'my_helpers' }, mode: 'off', by: 'user' }],
    });
    expect(deniedCreate.some((g) => g.action === 'agent.create' && g.target.kind === 'my_helpers')).toBe(false);

    // Clean up saved changes
    await updateAgentGrantChanges('dispatcher-ctrl', () => undefined);
  });

  it('enforces Fixed Rule 2 (access-ceiling.ts): controller cannot spawn a helper above its own running Access', async () => {
    // Controller is registered at auto_edit; full_access and auto must both be refused.
    expect(accessCeilingRefusal('dispatcher-ctrl', 'full_access', 'start a helper')).toMatch(/never sets Access above its own/);
    expect(accessCeilingRefusal('dispatcher-ctrl', 'auto', 'start a helper')).toMatch(/never sets Access above its own/);
    expect(accessCeilingRefusal('dispatcher-ctrl', 'auto_edit', 'start a helper')).toBeNull();
    expect(accessCeilingRefusal('dispatcher-ctrl', 'ask', 'start a helper')).toBeNull();

    // End-to-end callTool('dispatcher-ctrl', 'start_helper', { access: 'full_access' }) refuses via Fixed Rule 2,
    // NOT via tool-group refusal.
    const res = await callTool('dispatcher-ctrl', 'start_helper', {
      name: 'too-privileged',
      task: 'investigate',
      access: 'full_access',
    });
    expect(res.isError).toBe(true);
    const text = res.content[0].type === 'text' ? res.content[0].text : '';
    expect(text).toMatch(/never sets Access above its own/i);
    expect(text).not.toMatch(/orchestration/i);

    // Grant evaluation also enforces Fixed Rule 2 on agent.grant.
    const defaults = defaultGrants({ dispatcher: true, helper: false, orchestrates: true, crossProject: true });
    expect(evaluateGrant(
      {
        caller: { kind: 'agent', agentId: 'dispatcher-ctrl', access: 'auto_edit' },
        action: 'agent.grant',
        target: { kind: 'agent', relations: ['my_helper'] },
        change: { access: 'full_access' },
      },
      defaults,
    )).toEqual({ outcome: 'refuse', reason: 'exceeds_caller' });
  });

  it('includes helper lifecycle and disposal guidance in dispatcher-instructions.md and tool-procedures coordinated with #4723', () => {
    expect(dispatcherInstructions).not.toContain('Agents write code and start helpers; you don\'t.');
    for (const doc of [dispatcherInstructions, toolProceduresSkill]) {
      expect(doc).toContain('start_helper');
      expect(doc).toContain('hand_off');
      expect(doc).toContain('dispose_helper');
    }
    expect(toolProceduresSkill).toMatch(/uncommitted or unpushed/i);
    expect(toolProceduresSkill).toMatch(/do not pile up/i);
  });
});
