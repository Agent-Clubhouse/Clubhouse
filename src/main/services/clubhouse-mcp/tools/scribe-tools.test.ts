import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../../../test/temp-dir';

const env = vi.hoisted(() => ({
  baseDir: '',
  userDataDir: '',
}));

vi.mock('electron', async (original) => {
  const actual = await original<typeof import('electron')>();
  return {
    ...actual,
    app: {
      ...actual.app,
      getPath: (name: Parameters<typeof actual.app.getPath>[0]) => {
        if (name === 'userData' && env.userDataDir) return env.userDataDir;
        if (name === 'home' && env.baseDir) return env.baseDir;
        return actual.app.getPath(name);
      },
    },
  };
});

vi.mock('../../base-dir', () => ({ getBaseDirPath: () => env.baseDir }));
vi.mock('../../plugin-manifest-registry', () => ({ getManifest: vi.fn(() => ({ permissions: ['mcp.tools'] })) }));
vi.mock('../../dispatcher/dispatcher-settings', async (original) => ({
  ...await original<typeof import('../../dispatcher/dispatcher-settings')>(),
  isDispatcherEnabled: () => true,
}));
vi.mock('../../log-service', () => ({ appLog: vi.fn() }));

import { resetAllSettingsStoresForTests } from '../../settings-store';
import { agentRegistry } from '../../agent-registry';
import { updateAgentGrantChanges } from '../../agent-grants-store';
import { bindingManager } from '../binding-manager';
import { setDispatcherAgent, setDispatcherChatAgent, _resetDispatcherGateForTesting } from '../dispatcher-gate';
import { mcpAdapter } from '../mcp-adapter';
import { setMcpCaller, _resetMcpCallGateForTesting } from '../mcp-call-gate';
import { _resetOrchestrationGateForTesting } from '../orchestration-gate';
import { callTool, getScopedToolList, _resetForTesting } from '../tool-registry';
import { registerClubhouseMcpTools } from './register-all';
import { _resetScribeStoreForTesting, getScribeStore } from '../../scribe/scribe-store';

const PROJECT = '/work/demo';
const SCRIBE_TOOL_NAMES = [
  'scribe_record_episode',
  'scribe_emit_finding',
  'scribe_update_finding',
  'scribe_search',
  'scribe_read_raw',
  'scribe_read_episodes',
  'scribe_list_findings',
] as const;

describe('Scribe MCP tools and agent.observe grant gating (#4754)', () => {
  beforeEach(() => {
    env.baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scribe-tools-base-'));
    env.userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scribe-tools-ud-'));
    resetAllSettingsStoresForTests();
    _resetScribeStoreForTesting();
    _resetForTesting();
    mcpAdapter._resetForTesting();
    bindingManager._resetForTesting();
    _resetMcpCallGateForTesting();
    _resetOrchestrationGateForTesting();
    _resetDispatcherGateForTesting();
    for (const id of [...agentRegistry.getAllRegistrations().keys()]) agentRegistry.untrack(id);

    registerClubhouseMcpTools();

    for (const id of ['dispatcher', 'chat', 'plain', 'judge', 'scribe-helper']) {
      agentRegistry.register(id, { projectPath: PROJECT, orchestrator: 'claude-code', runtime: 'chat' });
    }
    setMcpCaller('dispatcher', PROJECT, {});
    setDispatcherAgent('dispatcher', true);
    setMcpCaller('chat', PROJECT, {});
    setDispatcherChatAgent('chat', true);
    setMcpCaller('plain', PROJECT, {});
    setMcpCaller('judge', PROJECT, {});
    setMcpCaller('scribe-helper', PROJECT, { parentAgentId: 'dispatcher', scribe: true });
  });

  afterEach(() => {
    for (const id of [...agentRegistry.getAllRegistrations().keys()]) agentRegistry.untrack(id);
    _resetScribeStoreForTesting();
    resetAllSettingsStoresForTests();
    removeTestTempDirSync(env.baseDir);
    removeTestTempDirSync(env.userDataDir);
  });

  it('lists and allows Scribe tools for Dispatcher and scribe helpers, while refusing ordinary agents and Dispatcher chat by default', async () => {
    const dispatcherTools = getScopedToolList('dispatcher').map((t) => t.name);
    const scribeTools = getScopedToolList('scribe-helper').map((t) => t.name);
    const plainTools = getScopedToolList('plain').map((t) => t.name);
    const chatTools = getScopedToolList('chat').map((t) => t.name);

    for (const name of SCRIBE_TOOL_NAMES) {
      expect(dispatcherTools, `dispatcher should see ${name}`).toContain(name);
      expect(scribeTools, `scribe should see ${name}`).toContain(name);
      expect(plainTools, `plain agent must not see ${name}`).not.toContain(name);
      expect(chatTools, `dispatcher chat must not see ${name}`).not.toContain(name);
    }

    // Direct callTool fails closed with no_grant for plain and chat
    for (const caller of ['plain', 'chat']) {
      const searchRes = await callTool(caller, 'scribe_search', { query: 'anything' });
      expect(searchRes.isError, `${caller} scribe_search must fail closed`).toBe(true);
      expect(searchRes.content[0].text).toContain('agent.observe');
      const writeRes = await callTool(caller, 'scribe_record_episode', {
        schemaVersion: 1,
        scribeId: 's1',
        pass: 1,
        cursorFrom: 0,
        cursorTo: 1,
        summary: 'Unauthorized',
        observedCounts: { events: 1 },
        openThreads: [],
        evidenceRefs: [],
        findingIds: [],
      });
      expect(writeRes.isError, `${caller} scribe_record_episode must fail closed`).toBe(true);
    }
    // Zero scribe directory created from refused calls
    expect(fs.existsSync(path.join(env.baseDir, 'scribe'))).toBe(false);
  });

  it('allows an ordinary agent explicitly granted agent.observe on app without altering saved grants', async () => {
    await updateAgentGrantChanges('judge', () => ({
      changes: [{ action: 'agent.observe', target: { kind: 'app' }, mode: 'allow' }],
    }));

    expect(getScopedToolList('judge').map((t) => t.name)).toEqual(expect.arrayContaining([...SCRIBE_TOOL_NAMES]));
    const res = await callTool('judge', 'scribe_list_findings', {});
    expect(res.isError).toBeFalsy();
    expect(JSON.parse(res.content[0].text)).toMatchObject({ items: [] });

    // Revoking agent.observe closes access again
    await updateAgentGrantChanges('judge', () => ({
      changes: [{ action: 'agent.observe', target: { kind: 'app' }, mode: 'off' }],
    }));
    const refused = await callTool('judge', 'scribe_list_findings', {});
    expect(refused.isError).toBe(true);
  });

  it('executes full episode/finding/search round-trip via MCP tools and enforces scribe-helper scoping', async () => {
    const store = getScribeStore();
    await store.registerScribe({ id: 'scribe-1', title: 'Owned by helper', status: 'active', helperAgentId: 'scribe-helper' });
    await store.registerScribe({ id: 'scribe-2', title: 'Other scribe', status: 'active' });

    // Scribe helper can record an episode for its own scribe
    const epRes = await callTool('scribe-helper', 'scribe_record_episode', {
      schemaVersion: 1,
      scribeId: 'scribe-1',
      pass: 1,
      cursorFrom: 0,
      cursorTo: 3,
      summary: 'Observed 3 events with no errors',
      observedCounts: { events: 3, turns: 1 },
      openThreads: ['watch queue latency'],
      evidenceRefs: [{ eventSeq: 3, agentId: 'worker-1' }],
      findingIds: [],
    });
    expect(epRes.isError).toBeFalsy();
    const epBody = JSON.parse(epRes.content[0].text);
    expect(epBody.episode).toMatchObject({ scribeId: 'scribe-1', pass: 1, cursorTo: 3 });

    // Scribe helper CANNOT write to or read another scribe's data when scoped to scribe-1
    const crossWrite = await callTool('scribe-helper', 'scribe_record_episode', {
      schemaVersion: 1,
      scribeId: 'scribe-2',
      pass: 1,
      cursorFrom: 0,
      cursorTo: 1,
      summary: 'Cross-scribe attempt',
      observedCounts: { events: 1 },
      openThreads: [],
      evidenceRefs: [],
      findingIds: [],
    });
    expect(crossWrite.isError).toBe(true);

    const crossRead = await callTool('scribe-helper', 'scribe_read_episodes', { scribeId: 'scribe-2' });
    expect(crossRead.isError).toBe(true);

    // Emit and update a finding via MCP tools
    const emitRes = await callTool('scribe-helper', 'scribe_emit_finding', {
      scribeId: 'scribe-1',
      signatureKey: 'slow-queue',
      severity: 'warning',
      category: 'friction',
      confidence: 'hypothesis',
      sampleSize: 1,
      title: 'Queue latency rising',
      summary: 'Messages waited 45s before pickup',
      evidenceRefs: [{ eventSeq: 3, agentId: 'worker-1', provider: 'codex-cli', model: 'gpt-5.4' }],
    });
    expect(emitRes.isError).toBeFalsy();
    const emitted = JSON.parse(emitRes.content[0].text);
    expect(emitted.action).toBe('created');

    // Dispatcher can read across all scribes and update/close findings
    const updateRes = await callTool('dispatcher', 'scribe_update_finding', {
      findingId: emitted.finding.id,
      status: 'closed',
      correction: 'Verified resolved after worker restart',
    });
    expect(updateRes.isError).toBeFalsy();
    expect(JSON.parse(updateRes.content[0].text).finding.status).toBe('closed');

    const searchRes = await callTool('dispatcher', 'scribe_search', { query: 'latency', limit: 10 });
    expect(searchRes.isError).toBeFalsy();
    const searchBody = JSON.parse(searchRes.content[0].text);
    expect(searchBody.hits.length).toBeGreaterThanOrEqual(1);
  });
});
