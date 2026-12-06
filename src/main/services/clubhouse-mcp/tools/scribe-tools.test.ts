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
import { checkToolGrant } from '../grant-check';
import { registerClubhouseMcpTools } from './register-all';
import { _resetScribeStoreForTesting, getScribeStore } from '../../scribe/scribe-store';
import { _resetScribeRuntimeForTesting } from '../../scribe/scribe-runtime';
import { _resetScribeJudgeEngineForTesting } from '../../scribe/scribe-judge';
import { getScribeSettings, isScribeEnabled } from '../../scribe/scribe-settings';
import { _resetScribeEventCollectorForTesting } from '../../scribe/event-collector';
import { _resetScribeInactivityEngineForTesting, createInactivityWaitStorage } from '../../scribe/inactivity-alerts';

vi.mock('../../helper-routing', async (original) => ({
  ...await original<typeof import('../../helper-routing')>(),
  resolveAutoLevel: vi.fn(async (provider: string) => ({
    ok: true,
    provider,
    level: 'minimum',
    model: provider === 'codex-cli' ? 'gpt-5-mini' : 'claude-haiku-4-5',
    effort: 'low',
    source: 'builtin_mapping',
    fallback: 'none',
  })),
}));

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
    _resetScribeRuntimeForTesting();
    _resetScribeJudgeEngineForTesting();
    _resetScribeInactivityEngineForTesting();
    _resetScribeEventCollectorForTesting();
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

  afterEach(async () => {
    for (const id of [...agentRegistry.getAllRegistrations().keys()]) agentRegistry.untrack(id);
    _resetScribeRuntimeForTesting();
    _resetScribeJudgeEngineForTesting();
    _resetScribeInactivityEngineForTesting();
    _resetScribeEventCollectorForTesting();
    await getScribeStore().flush().catch((): void => undefined);
    await createInactivityWaitStorage().flush?.().catch((): void => undefined);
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

  it('exposes Scribe lifecycle tools exclusively to the Dispatcher controller and runs start/list/update/extend/stop (#4755)', async () => {
    const lifecycleTools = ['start_scribe', 'update_scribe', 'extend_scribe', 'stop_scribe', 'list_scribes'] as const;

    const dispNames = new Set(getScopedToolList('dispatcher').map((t) => t.name));
    for (const name of lifecycleTools) {
      expect(dispNames.has(name), `dispatcher should see ${name}`).toBe(true);
    }

    for (const nonController of ['chat', 'plain', 'scribe-helper'] as const) {
      const names = new Set(getScopedToolList(nonController).map((t) => t.name));
      for (const name of lifecycleTools) {
        expect(names.has(name), `${nonController} must not see ${name}`).toBe(false);
      }
      const refused = await callTool(nonController, 'start_scribe', {
        brief: 'Attempt unauthorized start',
        targets: [{ kind: 'all_readable' }],
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      });
      expect(refused.isError).toBe(true);
    }

    const startRes = await callTool('dispatcher', 'start_scribe', {
      id: 'mcp-watch-1',
      title: 'MCP Watch',
      brief: 'Watch connected agents for stalls.',
      targets: [{ kind: 'agent', agentId: 'worker-1' }],
      expiresAt: new Date(Date.now() + 2 * 3600_000).toISOString(),
      wakePolicy: { mode: 'coalesce', coalesceSeconds: 90 },
      inactivityAlerts: [{ id: 'stall', kind: 'no_progress', thresholdMinutes: 20 }],
      createdBy: 'dispatcher',
    });
    expect(startRes.isError, startRes.content[0]?.text).toBeFalsy();
    const started = JSON.parse(startRes.content[0].text);
    expect(started.id).toBe('mcp-watch-1');
    expect(started.status).toBe('active');

    const listRes = await callTool('dispatcher', 'list_scribes', { status: 'active' });
    expect(listRes.isError).toBeFalsy();
    expect(JSON.parse(listRes.content[0].text).total).toBe(1);

    const updRes = await callTool('dispatcher', 'update_scribe', {
      scribeId: 'mcp-watch-1',
      brief: 'Updated brief watching worker-1.',
    });
    expect(updRes.isError).toBeFalsy();
    expect(JSON.parse(updRes.content[0].text).brief).toBe('Updated brief watching worker-1.');

    const extRes = await callTool('dispatcher', 'extend_scribe', {
      scribeId: 'mcp-watch-1',
      addMinutes: 30,
    });
    expect(extRes.isError).toBeFalsy();
    expect(Date.parse(JSON.parse(extRes.content[0].text).expiresAt)).toBeGreaterThan(Date.parse(started.expiresAt));

    const stopRes = await callTool('dispatcher', 'stop_scribe', { scribeId: 'mcp-watch-1' });
    expect(stopRes.isError).toBeFalsy();
    expect(JSON.parse(stopRes.content[0].text).status).toBe('stopped');
  });

  it('refuses start_scribe when agent.create on my_helpers is Off or Ask first while still allowing stop_scribe and list_scribes (#4755)', async () => {
    // First start a scribe while agent.create on my_helpers is Allow.
    const started = await callTool('dispatcher', 'start_scribe', {
      id: 'grant-watch-1',
      brief: 'Watch agents.',
      targets: [{ kind: 'all_readable' }],
      expiresAt: new Date(Date.now() + 2 * 3600_000).toISOString(),
    });
    expect(started.isError, started.content[0]?.text).toBeFalsy();

    // Turning agent.create on my_helpers to Off blocks start_scribe, but list_scribes and stop_scribe still work.
    await updateAgentGrantChanges('dispatcher', () => ({
      changes: [{ action: 'agent.create', target: { kind: 'my_helpers' }, mode: 'off' }],
    }));

    const refusedOff = await callTool('dispatcher', 'start_scribe', {
      id: 'grant-watch-2',
      brief: 'Blocked while off.',
      targets: [{ kind: 'all_readable' }],
      expiresAt: new Date(Date.now() + 2 * 3600_000).toISOString(),
    });
    expect(refusedOff.isError).toBe(true);
    expect(refusedOff.content[0].text).toContain('agent.create');

    const listed = await callTool('dispatcher', 'list_scribes', {});
    expect(listed.isError).toBeFalsy();
    const stopped = await callTool('dispatcher', 'stop_scribe', { scribeId: 'grant-watch-1' });
    expect(stopped.isError).toBeFalsy();

    // Setting agent.create on my_helpers to Ask first refuses up front with not_allowed
    // across start_scribe, update_scribe, and extend_scribe without raising a dead-end approval prompt.
    await updateAgentGrantChanges('dispatcher', () => ({
      changes: [{ action: 'agent.create', target: { kind: 'my_helpers' }, mode: 'ask' }],
    }));
    // Tool-level grant check lets Ask first reach the tool handler (no ask_first prompt) where it refuses cleanly.
    const askGrantCheck = checkToolGrant(
      'dispatcher',
      [
        { actions: ['agent.observe'], target: 'app' },
        { actions: ['agent.create'], target: 'my_helpers', askHandledByTool: true },
      ],
      {},
    );
    expect(askGrantCheck).toEqual({ ok: true });

    const refusedAsk = await callTool('dispatcher', 'start_scribe', {
      id: 'grant-watch-3',
      brief: 'Blocked while ask first.',
      targets: [{ kind: 'all_readable' }],
      expiresAt: new Date(Date.now() + 2 * 3600_000).toISOString(),
    });
    expect(refusedAsk.isError).toBe(true);
    expect(JSON.parse(refusedAsk.content[0].text).error.code).toBe('not_allowed');

    const refusedUpdateAsk = await callTool('dispatcher', 'update_scribe', {
      scribeId: 'grant-watch-1',
      brief: 'Blocked update while ask first.',
    });
    expect(refusedUpdateAsk.isError).toBe(true);
    expect(JSON.parse(refusedUpdateAsk.content[0].text).error.code).toBe('not_allowed');

    const refusedExtendAsk = await callTool('dispatcher', 'extend_scribe', {
      scribeId: 'grant-watch-1',
      addMinutes: 15,
    });
    expect(refusedExtendAsk.isError).toBe(true);
    expect(JSON.parse(refusedExtendAsk.content[0].text).error.code).toBe('not_allowed');
  });

  it('refuses MCP start_scribe with scribe_disabled when enabled is false while allowing extend_scribe and preserving saved settings (#4878)', async () => {
    // Absent `enabled` defaults to enabled and allows start_scribe.
    expect(isScribeEnabled()).toBe(true);
    const started = await callTool('dispatcher', 'start_scribe', {
      id: 'setting-watch-1',
      brief: 'Watch agents before toggle off.',
      targets: [{ kind: 'agent', agentId: 'worker-1' }],
      expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    });
    expect(started.isError, started.content[0]?.text).toBeFalsy();

    // Persist `enabled: false` directly on disk as the user's saved setting and reset settings cache.
    const settingsFile = path.join(env.userDataDir, 'scribe-settings.json');
    const savedPayload = JSON.stringify({ enabled: false, rawMaxBytes: 60 * 1024 * 1024, episodesMaxBytes: 20 * 1024 * 1024 });
    fs.writeFileSync(settingsFile, savedPayload, 'utf8');
    resetAllSettingsStoresForTests();

    expect(isScribeEnabled()).toBe(false);
    expect(getScribeSettings().enabled).toBe(false);

    // MCP start_scribe refuses cleanly with error.code === 'scribe_disabled'.
    const refused = await callTool('dispatcher', 'start_scribe', {
      id: 'setting-watch-2',
      brief: 'Should be blocked when Scribe is off.',
      targets: [{ kind: 'all_readable' }],
      expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    });
    expect(refused.isError).toBe(true);
    const parsedErr = JSON.parse(refused.content[0].text);
    expect(parsedErr.error.code).toBe('scribe_disabled');

    // Saved scribe-settings.json must never be rewritten or deleted on read/refusal.
    expect(fs.readFileSync(settingsFile, 'utf8')).toBe(savedPayload);

    // extend_scribe is still allowed while Scribe is turned off.
    const extended = await callTool('dispatcher', 'extend_scribe', {
      scribeId: 'setting-watch-1',
      addMinutes: 30,
    });
    expect(extended.isError, extended.content[0]?.text).toBeFalsy();
    expect(Date.parse(JSON.parse(extended.content[0].text).expiresAt)).toBeGreaterThan(
      Date.parse(JSON.parse(started.content[0].text).expiresAt),
    );
  });

  it('exposes Tier 2 calibration, synthesis, and shadow tools exclusively to the Dispatcher and refuses spending when toggles are off even if initiatedBy:user is passed (#4758 PR B)', async () => {
    const dispTools = getScopedToolList('dispatcher');
    const dispByName = new Map(dispTools.map((t) => [t.name, t]));
    expect(dispByName.has('scribe_calibration_summary')).toBe(true);
    expect(dispByName.has('scribe_run_synthesis')).toBe(true);
    expect(dispByName.has('scribe_run_shadow')).toBe(true);

    // Neither spending tool schema may expose a model-supplied initiatedBy argument or no-op maxTurns.
    const synthProps = (dispByName.get('scribe_run_synthesis')?.inputSchema?.properties ?? {}) as Record<string, unknown>;
    const shadowProps = (dispByName.get('scribe_run_shadow')?.inputSchema?.properties ?? {}) as Record<string, unknown>;
    expect(synthProps).not.toHaveProperty('initiatedBy');
    expect(shadowProps).not.toHaveProperty('initiatedBy');
    const synthBudgetProps = ((synthProps.budget as { properties?: Record<string, unknown> })?.properties) ?? {};
    expect(synthBudgetProps).not.toHaveProperty('maxTurns');

    for (const nonController of ['chat', 'plain', 'scribe-helper'] as const) {
      const names = new Set(getScopedToolList(nonController).map((t) => t.name));
      for (const toolName of ['scribe_calibration_summary', 'scribe_run_synthesis', 'scribe_run_shadow']) {
        expect(names.has(toolName), `${nonController} must not see ${toolName}`).toBe(false);
      }
      expect((await callTool(nonController, 'scribe_calibration_summary', {})).isError).toBe(true);
      expect((await callTool(nonController, 'scribe_run_synthesis', {})).isError).toBe(true);
      expect(
        (await callTool(nonController, 'scribe_run_shadow', {
          hypothesis: 'Unauthorized shadow call',
          candidateA: { provider: 'codex-cli', model: 'gpt-5.4' },
          candidateB: { provider: 'claude-code', model: 'claude-sonnet-4-6' },
        })).isError,
      ).toBe(true);
    }

    // Zero-token calibration summary succeeds cleanly for Dispatcher.
    const calRes = await callTool('dispatcher', 'scribe_calibration_summary', {});
    expect(calRes.isError, calRes.content[0]?.text).toBeFalsy();
    const calBody = JSON.parse(calRes.content[0].text);
    expect(calBody).toMatchObject({
      applyMode: 'proposal_only',
      autoApplied: false,
      memoryMutated: false,
    });

    // Spending toggles are OFF by default: even if Dispatcher passes initiatedBy:'user', BOTH MUST refuse!
    const refusedSynth = await callTool('dispatcher', 'scribe_run_synthesis', {
      initiatedBy: 'user',
    });
    expect(refusedSynth.isError).toBe(true);
    expect(JSON.parse(refusedSynth.content[0].text).error.code, refusedSynth.content[0].text).toBe('synthesis_disabled');

    const refusedShadow = await callTool('dispatcher', 'scribe_run_shadow', {
      initiatedBy: 'user',
      hypothesis: 'Compare codex-cli/gpt-5.4 against claude-code/claude-sonnet-4-6',
      candidateA: { provider: 'codex-cli', model: 'gpt-5.4' },
      candidateB: { provider: 'claude-code', model: 'claude-sonnet-4-6' },
    });
    expect(refusedShadow.isError).toBe(true);
    expect(JSON.parse(refusedShadow.content[0].text).error.code).toBe('shadow_runs_disabled');

    // Even when Settings toggles are turned ON, Ask first on agent.create for my_helpers refuses up front without prompting!
    const settingsFile = path.join(env.userDataDir, 'scribe-settings.json');
    fs.writeFileSync(
      settingsFile,
      JSON.stringify({ enabled: true, synthesisEnabled: true, shadowRunsEnabled: true }),
      'utf8',
    );
    resetAllSettingsStoresForTests();
    await updateAgentGrantChanges('dispatcher', () => ({
      changes: [{ action: 'agent.create', target: { kind: 'my_helpers' }, mode: 'ask' }],
    }));

    const refusedSynthAsk = await callTool('dispatcher', 'scribe_run_synthesis', {});
    expect(refusedSynthAsk.isError).toBe(true);
    expect(JSON.parse(refusedSynthAsk.content[0].text).error.code).toBe('not_allowed');

    const refusedShadowAsk = await callTool('dispatcher', 'scribe_run_shadow', {
      hypothesis: 'Compare two candidates',
      candidateA: { provider: 'codex-cli', model: 'gpt-5.4' },
      candidateB: { provider: 'claude-code', model: 'claude-sonnet-4-6' },
    });
    expect(refusedShadowAsk.isError).toBe(true);
    expect(JSON.parse(refusedShadowAsk.content[0].text).error.code).toBe('not_allowed');
  });

  it('gives Scribe judge helpers zero scribe_* tool surface and refuses scribe_update_finding, scribe_record_episode, and scribe_read_raw (#4897 review #1)', async () => {
    // Register a judge helper exactly as defaultLaunchJudgeHelper does: scribe:true, scribeJudge:true, scribeTargets:[].
    const judgeId = 'scribe-judge-test-1';
    agentRegistry.register(judgeId, { projectPath: PROJECT, orchestrator: 'codex-cli', runtime: 'chat' });
    setMcpCaller(judgeId, PROJECT, {
      parentAgentId: 'dispatcher',
      scribe: true,
      scribeJudge: true,
      scribeTargets: [],
    });

    const judgeTools = getScopedToolList(judgeId).map((t) => t.name);
    for (const toolName of [...SCRIBE_TOOL_NAMES, 'scribe_calibration_summary', 'scribe_run_synthesis', 'scribe_run_shadow']) {
      expect(judgeTools, `judge must not see ${toolName}`).not.toContain(toolName);
    }

    const updRefused = await callTool(judgeId, 'scribe_update_finding', {
      findingId: 'fnd-1',
      status: 'dismissed',
    });
    expect(updRefused.isError).toBe(true);

    const epRefused = await callTool(judgeId, 'scribe_record_episode', {
      schemaVersion: 1,
      scribeId: 's1',
      pass: 1,
      cursorFrom: 0,
      cursorTo: 1,
      summary: 'Attempted write',
      observedCounts: { events: 1 },
      openThreads: [],
      evidenceRefs: [],
      findingIds: [],
    });
    expect(epRefused.isError).toBe(true);

    const rawRefused = await callTool(judgeId, 'scribe_read_raw', {});
    expect(rawRefused.isError).toBe(true);

    // Defense in depth: even if a judge somehow had scribeTargets:[{kind:'any'}], scribeJudge:true STILL refuses all scribe_* handlers.
    const judgeBroadId = 'scribe-judge-broad-2';
    agentRegistry.register(judgeBroadId, { projectPath: PROJECT, orchestrator: 'codex-cli', runtime: 'chat' });
    setMcpCaller(judgeBroadId, PROJECT, {
      parentAgentId: 'dispatcher',
      scribe: true,
      scribeJudge: true,
      scribeTargets: [{ kind: 'any' }],
    });

    const broadUpd = await callTool(judgeBroadId, 'scribe_update_finding', { findingId: 'fnd-1', status: 'dismissed' });
    expect(broadUpd.isError).toBe(true);
    expect(JSON.parse(broadUpd.content[0].text).error.code).toBe('not_allowed');

    const broadEp = await callTool(judgeBroadId, 'scribe_record_episode', {
      schemaVersion: 1,
      scribeId: 's1',
      pass: 1,
      cursorFrom: 0,
      cursorTo: 1,
      summary: 'Attempted write',
      observedCounts: { events: 1 },
      openThreads: [],
      evidenceRefs: [],
      findingIds: [],
    });
    expect(broadEp.isError).toBe(true);
    expect(JSON.parse(broadEp.content[0].text).error.code).toBe('not_allowed');

    const broadRaw = await callTool(judgeBroadId, 'scribe_read_raw', {});
    expect(broadRaw.isError).toBe(true);
    expect(JSON.parse(broadRaw.content[0].text).error.code).toBe('not_allowed');
  });
});
