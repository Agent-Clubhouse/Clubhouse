import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../services/dispatcher/dispatcher-settings', async (original) => ({
  ...await original<typeof import('../services/dispatcher/dispatcher-settings')>(),
  isDispatcherEnabled: () => true,
}));

import fixture from '../../../specs/fixtures/side-panel-behavior.json';
import { emptyPane, openPane, validatePaneOpen, type PaneState } from '../../shared/agent-panel-mcp';
import { DISPATCHER_PANEL_SURFACES, PANEL_SURFACES } from '../../renderer/chrome/agentPanelStore';
import { agentRegistry } from '../services/agent-registry';
import { onPaneCommand, paneState, publishPaneState, resetAgentPanelBridgeForTesting } from '../services/agent-panel-mcp-bridge';
import { _resetDispatcherGateForTesting, setDispatcherChatAgent } from '../services/clubhouse-mcp/dispatcher-gate';
import { _resetMcpCallGateForTesting, setMcpCaller } from '../services/clubhouse-mcp/mcp-call-gate';
import { callTool, _resetForTesting } from '../services/clubhouse-mcp/tool-registry';
import { registerPaneTools } from '../services/clubhouse-mcp/tools/pane-tools';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const read = (file: string) => fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
const PROJECT = '/project';
const AGENTS = [fixture.dispatcherChat.agentId, ...fixture.fullPanel.agentIds, fixture.ownPanel.otherAgentId];

/** pane_open arguments that are valid for each surface. */
const open = (surface: string) => ({ surface, ...(surface === 'files' && { path: 'src/app.ts' }) });

describe('specs/side-panel-behavior.feature executable contract', () => {
  beforeEach(() => {
    _resetForTesting();
    _resetMcpCallGateForTesting();
    _resetDispatcherGateForTesting();
    resetAgentPanelBridgeForTesting();
    registerPaneTools();
    for (const id of AGENTS) {
      setMcpCaller(id, PROJECT, id === 'helper' ? { parentAgentId: 'worker' } : {});
      agentRegistry.register(id, { projectPath: PROJECT, orchestrator: 'claude-code', runtime: 'chat' });
    }
    setDispatcherChatAgent(fixture.dispatcherChat.agentId, true);
  });
  afterEach(() => {
    for (const id of AGENTS) agentRegistry.untrack(id);
    resetAgentPanelBridgeForTesting();
    _resetDispatcherGateForTesting();
    _resetMcpCallGateForTesting();
    _resetForTesting();
  });

  it('matches the feature scenarios one to one, and every feature is linked in specs/INDEX.md', () => {
    const scenarios = [...read('specs/side-panel-behavior.feature').matchAll(/^\s*Scenario: (.+?)\r?$/gm)].map((m) => m[1]);
    expect(fixture.schemaVersion).toBe(1);
    expect([
      fixture.routineWork.scenario, fixture.followOn.scenario, fixture.followOff.scenario,
      fixture.dispatcherChat.scenario, fixture.fullPanel.scenario, fixture.ownPanel.scenario,
    ]).toEqual(scenarios);
    const features = fs.readdirSync(path.join(REPO_ROOT, 'specs')).filter((name) => name.endsWith('.feature')).sort();
    const linked = [...new Set([...read('specs/INDEX.md').matchAll(/\(([a-z0-9-]+\.feature)\)/g)].map((m) => m[1]))].sort();
    expect(linked).toEqual(features);
  });

  it('states the same five guiding principles in the feature and the index', () => {
    expect(fixture.principles).toHaveLength(5);
    for (const file of ['specs/side-panel-behavior.feature', 'specs/INDEX.md']) {
      const text = read(file);
      fixture.principles.forEach((principle, index) => expect(text, file).toContain(`${index + 1}. ${principle}`));
      expect(text, file).toContain('Sidebar MCP contract');
    }
  });

  it(fixture.routineWork.scenario, async () => {
    const commands: unknown[] = [];
    const stop = onPaneCommand((command) => commands.push(command));
    try {
      const result = await callTool(fixture.routineWork.agentId, 'pane_state', {});
      expect(result.isError).toBeFalsy();
      expect(JSON.parse(result.content[0].text!)).toMatchObject({ open: false, innerTabs: {}, changed: {} });
      expect(commands).toEqual([]);
    } finally { stop(); }
  });

  it(fixture.followOn.scenario, () => {
    for (const request of fixture.followOn.requests) {
      const next = openPane(emptyPane(), validatePaneOpen(request));
      expect(next).toMatchObject({ open: true, surface: request.surface, backgroundOpen: false });
      expect(next.changed[request.surface]).toBe(false);
    }
  });

  it(fixture.followOff.scenario, () => {
    const viewing: PaneState = { ...emptyPane(), open: true, surface: fixture.followOff.viewing, follow: false };
    for (const request of fixture.followOn.requests) {
      const next = openPane(viewing, validatePaneOpen(request));
      expect(next).toMatchObject({ surface: fixture.followOff.viewing, backgroundOpen: true });
      expect(next.changed[request.surface]).toBe(true);
      expect(next.innerTabs[request.surface]?.tabs[0].changed).toBe(true);
    }
  });

  it(fixture.dispatcherChat.scenario, async () => {
    const { agentId, allowed, refused } = fixture.dispatcherChat;
    expect([...DISPATCHER_PANEL_SURFACES]).toEqual(allowed);
    for (const surface of allowed) {
      expect((await callTool(agentId, 'pane_open', open(surface))).isError).toBeFalsy();
      expect(paneState(agentId).surface).toBe(surface);
    }
    const before = paneState(agentId);
    for (const surface of refused) {
      const result = await callTool(agentId, 'pane_open', open(surface));
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Dispatcher Chat supports only Browser and Artifacts');
      expect(paneState(agentId)).toEqual(before);
    }
  });

  it(fixture.fullPanel.scenario, async () => {
    expect([...PANEL_SURFACES]).toEqual(fixture.fullPanel.surfaces);
    for (const agentId of fixture.fullPanel.agentIds) {
      for (const surface of fixture.fullPanel.surfaces) {
        expect((await callTool(agentId, 'pane_open', open(surface))).isError, `${agentId} ${surface}`).toBeFalsy();
        expect(paneState(agentId)).toMatchObject({ open: true, surface });
      }
    }
  });

  it(fixture.ownPanel.scenario, async () => {
    const { agentId, otherAgentId, refusalCode } = fixture.ownPanel;
    publishPaneState(otherAgentId, { ...emptyPane(), open: true, surface: 'changes' });
    const other = paneState(otherAgentId);
    expect((await callTool(agentId, 'pane_open', open('browser'))).isError).toBeFalsy();
    const mine = paneState(agentId);
    for (const [tool, args] of [['pane_open', open('browser')], ['pane_state', {}], ['pane_close', {}]] as const) {
      const result = await callTool(agentId, tool, { ...args, agentId: otherAgentId });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(refusalCode);
      expect(paneState(agentId)).toEqual(mine);
    }
    expect((await callTool(agentId, 'pane_close', {})).isError).toBeFalsy();
    expect(paneState(agentId).open).toBe(false);
    expect(paneState(otherAgentId)).toEqual(other);
  });
});
