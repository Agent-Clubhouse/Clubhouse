import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IPC } from '../../shared/ipc-channels';
import { resolveHelperAccess } from '../../shared/orchestration-policy';
import { errorTypeOf } from '../telemetry/types';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { noteAgentAwake } from './agent-display-state';
import {
  announceAwake, assertDispatcherCanStart, capHelperLaunch, prepareMcpBridge,
  runtimePreference, unverifiedPolicyError,
} from './agent-launch-checks';
import { clearLastSleepReasons, lastSleepReason, noteLastSleepReason } from './agent-runtime/last-sleep-reason';
import { publishAppEvent } from './app-event-bus';
import { getSettings, isChatEnabled } from './chat-runtime-settings';
import { waitReady } from './clubhouse-mcp/bridge-server';
import { getDispatcherChatPath, getDispatcherPath } from './dispatcher/dispatcher-paths';
import { dispatcherEnablement } from './dispatcher/dispatcher-settings';
import { savedLimits } from './helper-granted-level';
import { findParent } from './helper-index';
import { logFailure } from './log-failure';
import { appLog } from './log-service';
import { ensureMcpBridge } from './mcp-bridge-starter';
import { resolveHelperLaunchSettings } from './orchestration-policy';
import { deferred } from './timing';

vi.mock('../telemetry/facade', () => import('../telemetry/types'));
vi.mock('../util/ipc-broadcast', () => ({ broadcastToAllWindows: vi.fn() }));
vi.mock('./agent-display-state', () => ({ noteAgentAwake: vi.fn() }));
vi.mock('./app-event-bus', () => ({ publishAppEvent: vi.fn() }));
vi.mock('./base-dir', () => ({ getBaseDirPath: () => path.resolve('base') }));
vi.mock('./chat-runtime-settings', () => ({ getSettings: vi.fn(), isChatEnabled: vi.fn() }));
vi.mock('./clubhouse-mcp/bridge-server', () => ({ waitReady: vi.fn() }));
vi.mock('./dispatcher/dispatcher-settings', () => ({ dispatcherEnablement: vi.fn() }));
vi.mock('./helper-granted-level', () => ({ orchestratorAtGrant: vi.fn(), stoppedOrchestratorLimits: vi.fn(), policyAtLevel: vi.fn(), savedLimits: vi.fn() }));
vi.mock('./helper-index', () => ({ findParent: vi.fn() }));
vi.mock('./log-failure', () => ({ logFailure: vi.fn() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./mcp-bridge-starter', () => ({ ensureMcpBridge: vi.fn() }));
vi.mock('./orchestration-policy', () => ({ resolveHelperLaunchSettings: vi.fn() }));

const project = path.resolve('work');
const parent = { id: 'parent', name: 'Parent', color: 'blue', createdAt: '2026-01-01' };
const helper = { ...parent, id: 'child', parentAgentId: parent.id, parentProjectPath: path.resolve('elsewhere') };
const full = { freeAgentMode: true, permissionMode: 'skip-all', access: 'full_access' } as const;

afterEach(() => {
  clearLastSleepReasons();
  vi.resetAllMocks();
});

describe('launch preflight', () => {
  it('logs the underlying policy failure but gives the user recovery instructions', () => {
    const cause = new Error('private config detail');
    const error = unverifiedPolicyError(helper.id, 'reading saved settings', cause);
    expect(logFailure).toHaveBeenCalledWith('core:agent', 'reading saved settings', cause, { agentId: helper.id }, 'error');
    expect(error.message).toMatch(/^Cannot verify the saved execution policy.*Restore saved backup.*\.clubhouse\/agents\.json/);
    expect(error.message).not.toContain(cause.message);
    expect(errorTypeOf(error)).toBe('preflight_failed');
  });

  it('rechecks the switch and tags refusals for durable launches in both Dispatcher folders', () => {
    const params = { agentId: 'd', kind: 'durable', projectPath: getDispatcherPath(), cwd: project } as const;
    vi.mocked(dispatcherEnablement).mockReturnValueOnce({ enabled: true, savedOn: true, reason: null })
      .mockReturnValue({ enabled: false, savedOn: false, reason: 'switch_off' });
    assertDispatcherCanStart(params);
    expect(() => assertDispatcherCanStart(params)).toThrow('The Dispatcher is turned off.');
    const chatStart = vi.fn(() => assertDispatcherCanStart({ ...params, projectPath: getDispatcherChatPath() }));
    expect(chatStart).toThrow('The Dispatcher is turned off.');
    expect(errorTypeOf(chatStart.mock.results[0].value)).toBe('preflight_failed');
  });

  it('leaves quick launches and ordinary projects independent of the Dispatcher', () => {
    const params = { agentId: 'a', cwd: getDispatcherPath() };
    assertDispatcherCanStart({ ...params, kind: 'quick', projectPath: getDispatcherPath() });
    assertDispatcherCanStart({ ...params, kind: 'durable', projectPath: project });
    expect(dispatcherEnablement).not.toHaveBeenCalled();
  });

  it('retries the bridge even when no helper needs it', async () => {
    await prepareMcpBridge(null);
    await prepareMcpBridge(parent);
    expect(ensureMcpBridge).toHaveBeenCalledTimes(2);
    expect(waitReady).not.toHaveBeenCalled();
  });

  it('starts the bridge before waiting and lets the helper proceed once ready', async () => {
    const ready = deferred<number>();
    vi.mocked(waitReady).mockReturnValue(ready.promise);
    const proceed = vi.fn();
    const pending = prepareMcpBridge(helper).then(proceed);
    await Promise.resolve();
    expect(proceed).not.toHaveBeenCalled();
    ready.resolve(8765);
    await pending;
    expect(proceed).toHaveBeenCalledOnce();
    expect(ensureMcpBridge).toHaveBeenCalledBefore(vi.mocked(waitReady));
  });

  it.each([new Error('bind failed'), 'bind failed'])('tags a helper bridge refusal from %j', async cause => {
    vi.mocked(waitReady).mockRejectedValue(cause);
    const failure = await prepareMcpBridge(helper).catch((error: unknown) => error);
    expect(failure).toEqual(new Error("This helper needs Clubhouse MCP to report to its orchestrator, and it couldn't be set up: bind failed"));
    expect(errorTypeOf(failure)).toBe('preflight_failed');
  });
});

describe('helper launch ceiling', () => {
  const plan = { freeAgentMode: false, permissionMode: 'auto', access: 'plan' } as const;
  beforeEach(() => {
    vi.mocked(findParent).mockResolvedValue({ projectPath: helper.parentProjectPath, config: parent });
  });

  it('uses the parent project and the helper’s saved request when waking at full access', async () => {
    const saved = { ...helper, requestedAccess: 'auto' as const };
    vi.mocked(resolveHelperLaunchSettings).mockResolvedValue(resolveHelperAccess(full, 'same', 'codex-cli'));
    expect(await capHelperLaunch(project, helper.id, saved, 'codex-cli', full)).toStrictEqual({
      freeAgentMode: true, permissionMode: 'auto', ceiling: 'auto', ceilingAccess: 'auto',
    });
    expect(findParent).toHaveBeenCalledWith(project, saved);
    expect(resolveHelperLaunchSettings).toHaveBeenCalledWith(helper.parentProjectPath, parent.id, { helperProvider: 'codex-cli', countsAs: expect.any(Function) });
    expect(appLog).toHaveBeenCalledWith('core:orchestration', 'info', expect.any(String), {
      meta: { agentId: helper.id, orchestratorId: parent.id, asked: 'bypass', level: 'auto' },
    });
  });

  it('ranks both the Auto cap and the caller’s flags for Copilot', async () => {
    // Copilot cannot grant Auto and still grants tools for skip-all with free agent mode off.
    vi.mocked(resolveHelperLaunchSettings).mockResolvedValue(resolveHelperAccess(full, 'same', 'copilot-cli'));
    const saved = { ...helper, requestedAccess: 'auto' as const };
    const asked = { freeAgentMode: false, permissionMode: 'skip-all' } as const;
    expect(await capHelperLaunch(project, helper.id, saved, 'copilot-cli', asked)).toStrictEqual({
      freeAgentMode: false, permissionMode: 'auto', ceiling: 'standard', ceilingAccess: 'ask',
    });
  });

  it('preserves Plan when the parent settings cannot be read and both legacy ranks are standard', async () => {
    const cause = new Error('cannot read parent');
    vi.mocked(resolveHelperLaunchSettings).mockRejectedValue(cause);
    expect(await capHelperLaunch(project, helper.id, helper, 'codex-cli', plan)).toStrictEqual({
      ...plan, ceiling: 'standard', ceilingAccess: 'ask',
    });
    expect(logFailure).toHaveBeenCalledWith('core:orchestration', expect.any(String), cause,
      { agentId: helper.id, orchestratorId: parent.id });
    expect(appLog).not.toHaveBeenCalled();
  });

  it('keeps a lower caller request while reporting the live ceiling', async () => {
    vi.mocked(resolveHelperLaunchSettings).mockResolvedValue(resolveHelperAccess(full, 'same', 'claude-code'));
    expect(await capHelperLaunch(project, helper.id, helper, 'claude-code', plan)).toStrictEqual({
      ...plan, ceiling: 'bypass', ceilingAccess: 'full_access',
    });
    expect(appLog).not.toHaveBeenCalled();
  });

  it('stops walking up a chain whose lookups never return the agent asked for (#6894)', async () => {
    const self = { ...parent, id: 'someone-else', parentAgentId: parent.id };
    let lookups = 0;
    vi.mocked(findParent).mockImplementation(async () => {
      // Without its own loop check the walk would run out of memory.
      if (++lookups > 5) throw new Error('walked too far');
      return { projectPath: helper.parentProjectPath, config: self };
    });
    vi.mocked(savedLimits).mockReturnValue({ level: 'full_access' });
    vi.mocked(resolveHelperLaunchSettings).mockImplementation(async (_project, _id, options) => {
      await options!.countsAs!(self, undefined);
      return resolveHelperAccess(undefined, 'same', 'codex-cli');
    });
    await capHelperLaunch(project, helper.id, helper, 'codex-cli', full);
    expect(lookups).toBe(2);
  });

  it('falls back to Ask first when the parent is missing', async () => {
    vi.mocked(findParent).mockResolvedValue(null);
    expect(await capHelperLaunch(project, helper.id, helper, 'codex-cli', full)).toStrictEqual({
      freeAgentMode: false, permissionMode: 'auto', ceiling: 'standard', ceilingAccess: 'ask',
    });
    expect(resolveHelperLaunchSettings).not.toHaveBeenCalled();
    expect(logFailure).toHaveBeenCalledWith('core:orchestration', expect.any(String), new Error('Orchestrator not found'),
      { agentId: helper.id, orchestratorId: parent.id });
  });
});

describe('runtime and wake notifications', () => {
  it('does not borrow a provider setting without a provider', () => {
    vi.mocked(isChatEnabled).mockReturnValue(true);
    expect(runtimePreference('', undefined)).toStrictEqual({ mode: 'chat' });
    expect(runtimePreference('', 'terminal')).toStrictEqual({ mode: 'terminal' });
    vi.mocked(isChatEnabled).mockReturnValue(false);
    expect(runtimePreference('', 'chat')).toStrictEqual({ mode: 'terminal' });
    expect(getSettings).not.toHaveBeenCalled();
  });

  it('uses the named provider’s driver and agent override', () => {
    vi.mocked(isChatEnabled).mockReturnValue(true);
    vi.mocked(getSettings).mockReturnValue({ 'codex-cli': { mode: 'terminal', driver: 'codex_app_server' } });
    expect(runtimePreference('codex-cli', 'chat')).toStrictEqual({ mode: 'chat', driver: 'codex_app_server' });
  });

  it('publishes the awake state with the previous sleep reason cleared', () => {
    noteLastSleepReason(helper.id, 'idle');
    vi.mocked(broadcastToAllWindows).mockImplementation(() => {
      expect(noteAgentAwake).toHaveBeenCalledWith(helper.id);
      expect(lastSleepReason(helper.id)).toBeUndefined();
    });
    announceAwake(helper.id);
    expect(broadcastToAllWindows).toHaveBeenCalledWith(IPC.AGENT.AGENT_AWOKE, helper.id);
    expect(publishAppEvent).toHaveBeenCalledWith({ type: 'agent.awake', agentId: helper.id });
  });
});
