import * as path from 'path';
import { assertRemoteManagementAuthority, withRemoteManagementAuthority } from '../remote-management-authority';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockUpdateDurableConfig = vi.fn(async () => {});
vi.mock('../agent-config', () => ({ updateDurableConfig: (...a: unknown[]) => mockUpdateDurableConfig(...a) }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
const mockBroadcast = vi.fn();
vi.mock('../../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: (...a: unknown[]) => mockBroadcast(...a) }));

import { chatSleepInfo, noteKillRequest, recordSleep, sleepInfoForExit, takeKillRequest, terminalStartFailure } from './sleep-reason';
import { IPC } from '../../../shared/ipc-channels';
import { clearLastSleepReasons, forgetLastSleepReason, lastSleepReason } from './last-sleep-reason';

const AT = new Date('2026-10-18T03:01:06.000Z');

describe('terminal start failures (#4619)', () => {
  const base = { provider: 'claude-code', exitCode: 1, killed: false, connected: false, bridgeOffered: true };
  it('a CLI that exited with an error before it reached Clubhouse never started', () => {
    expect(terminalStartFailure({ ...base, buffer: 'Error: something went wrong' })).toBe('exited_before_ready');
  });
  it('names its own folder trust question when that was its last screen', () => {
    expect(terminalStartFailure({ ...base, buffer: '\x1b[1mDo you trust the files in this folder?\x1b[0m\n> 1. Yes\n  2. No' })).toBe('trust_prompt');
    expect(terminalStartFailure({ ...base, buffer: 'Is this a project you created or one you trust?' })).toBe('trust_prompt');
  });
  it.each([
    ['a clean exit', { exitCode: 0 }],
    ['a stop', { killed: true }],
    ['a CLI that connected', { connected: true }],
    ['a run without the Clubhouse MCP, which has nothing to connect to', { bridgeOffered: false }],
  ])('is not a start failure: %s', (_label, over) => {
    expect(terminalStartFailure({ ...base, buffer: 'trust this folder', ...over })).toBeUndefined();
  });
  it.each(['codex-cli', 'copilot-cli'])('says nothing for %s, which may connect after real work', (provider) => {
    expect(terminalStartFailure({ ...base, provider, buffer: 'did a lot of work\nError: exit' })).toBeUndefined();
    expect(terminalStartFailure({ ...base, provider, buffer: 'Do you trust the files in this folder?' })).toBeUndefined();
  });
  it('a trust phrase earlier in the output, not on the last screen, is no trust question', () => {
    const earlier = 'Do you trust the files in this folder?\n' + Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n') + '\nError: something else';
    expect(terminalStartFailure({ ...base, buffer: earlier })).toBe('exited_before_ready');
  });
  it('is carried on the crashed reason, and never on a stop', () => {
    expect(sleepInfoForExit(undefined, 1, AT, 'trust_prompt')).toEqual({ reason: 'crashed', at: AT.toISOString(), exitCode: 1, startFailure: 'trust_prompt' });
    expect(sleepInfoForExit({ trigger: 'user' }, 1, AT, 'trust_prompt')).toEqual({ reason: 'user', at: AT.toISOString() });
  });
});

describe('sleep reasons (#2104)', () => {
  beforeEach(() => { vi.clearAllMocks(); takeKillRequest('a1'); });

  it('keeps one pending kill request per agent until taken', () => {
    noteKillRequest('a1', { trigger: 'agent_tool', by: 'Clubhouse-PM' });
    expect(takeKillRequest('a1')).toEqual({ trigger: 'agent_tool', by: 'Clubhouse-PM' });
    expect(takeKillRequest('a1')).toBeUndefined();
  });

  it('labels an exit by who asked for it, or by the exit code', () => {
    expect(sleepInfoForExit({ trigger: 'user' }, 0, AT)).toEqual({ reason: 'user', at: AT.toISOString() });
    expect(sleepInfoForExit({ trigger: 'agent_tool', by: 'Clubhouse-PM' }, 1, AT)).toEqual({ reason: 'agent', at: AT.toISOString(), by: 'Clubhouse-PM' });
    expect(sleepInfoForExit(undefined, 0, AT)).toEqual({ reason: 'exited', at: AT.toISOString() });
    expect(sleepInfoForExit(undefined, 137, AT)).toEqual({ reason: 'crashed', at: AT.toISOString(), exitCode: 137 });
  });

  it('maps chat session end reasons', () => {
    expect(chatSleepInfo('idle_timeout', 0, undefined, 30 * 60_000, AT)).toEqual({ reason: 'idle', at: AT.toISOString(), idleMinutes: 30 });
    expect(chatSleepInfo('stopped', 0, { trigger: 'agent_tool', by: 'PM' }, undefined, AT)).toMatchObject({ reason: 'agent', by: 'PM' });
    // A stop nobody asked for (quitting, an interrupt falling back to stop) records nothing, as for the terminal.
    expect(chatSleepInfo('stopped', 0, undefined, undefined, AT)).toBeUndefined();
    expect(chatSleepInfo('process_exit', 0, undefined, undefined, AT)).toMatchObject({ reason: 'exited' });
    expect(chatSleepInfo('process_exit', 1, undefined, undefined, AT)).toMatchObject({ reason: 'crashed', exitCode: 1 });
    expect(chatSleepInfo('fallback', 0, undefined, undefined, AT)).toBeUndefined();
  });

  it('saves the reason on the durable config and tells the renderer', async () => {
    const info = { reason: 'idle' as const, at: AT.toISOString(), idleMinutes: 30 };
    await recordSleep('/p', 'a1', info);
    expect(mockUpdateDurableConfig).toHaveBeenCalledWith('/p', 'a1', { lastSleep: info });
    expect(mockBroadcast).toHaveBeenCalledWith(IPC.AGENT.AGENT_SLEEP_REASON, 'a1', info);
  });

  it('keeps the reason in memory for Actions (#5506), until the agent wakes', async () => {
    clearLastSleepReasons();
    await recordSleep('/p', 'a1', { reason: 'idle', at: AT.toISOString(), idleMinutes: 30 });
    expect(lastSleepReason('a1')).toBe('idle');
    await recordSleep('/p', 'a1', { reason: 'user', at: AT.toISOString() });
    expect(lastSleepReason('a1')).toBe('user');
    forgetLastSleepReason('a1');
    expect(lastSleepReason('a1')).toBeUndefined();
  });

  it('does not throw when saving fails', async () => {
    mockUpdateDurableConfig.mockRejectedValueOnce(new Error('disk full'));
    await expect(recordSleep('/p', 'a1', { reason: 'user', at: AT.toISOString() })).resolves.toBeUndefined();
  });
});

it('records an observed sleep after the originating remote scope closes', async () => {
  let release!: () => void, recorded: Promise<void> | undefined;
  let persisted = false;
  const event = new Promise<void>(resolve => { release = resolve; });
  const info = { reason: 'user' as const, at: AT.toISOString() };
  mockUpdateDurableConfig.mockImplementationOnce(async () => { assertRemoteManagementAuthority(); persisted = true; });
  await withRemoteManagementAuthority(() => {}, async () => {
    recorded = event.then(() => {
      expect(() => assertRemoteManagementAuthority()).toThrow('No further management effect');
      return recordSleep(path.resolve('project'), 'a1', info);
    });
  });
  release(); await recorded;
  expect(persisted).toBe(true);
  expect(mockUpdateDurableConfig).toHaveBeenCalledWith(path.resolve('project'), 'a1', { lastSleep: info });
});
