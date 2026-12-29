/**
 * What each Copilot launch path puts in the child env. Spawn and the SDK are
 * faked. process.env is synthetic throughout, so a failure prints no real value.
 */
import { spawn, type ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import * as os from 'os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatDriverStartOptions } from '../../../shared/chat/runtime';
import { INHERITED_AGENT_ENV_VARS } from '../../util/shell';

const fake = vi.hoisted(() => ({ authenticated: true, configs: [] as any[] }));
vi.mock('child_process', async (importOriginal) => ({ ...(await importOriginal<typeof import('child_process')>()), spawn: vi.fn() }));
// A fake child has no PID. Give its group a stop that reaches the fake kill
// without ever signalling a process on the host.
vi.mock('./process-group', () => ({
  ownProcessGroup: (child: ChildProcess) => ({ stop: async () => { child.kill(); } }),
}));
vi.mock('./sdk-loader', () => ({
  loadCopilotSdk: async () => ({
    RuntimeConnection: { forTcp: () => ({}) },
    CopilotClient: class {
      start = async () => {};
      getStatus = async () => ({ version: 'fixture' });
      getAuthStatus = async () => ({ isAuthenticated: fake.authenticated });
      listModels = async () => [] as const;
      createSession = async (config: unknown) => {
        fake.configs.push(config);
        return {
          sessionId: 'fake-session',
          rpc: { mode: { set: async () => {} }, model: { getCurrent: async () => ({ modelId: 'fake' }) }, commands: { list: async () => ({ commands: [] as const }) } },
          disconnect: async () => {},
        };
      };
      stop = async () => {};
      forceStop = async () => {};
    },
  }),
}));

import { CopilotSdkChatDriver, listCopilotSdkModels } from './driver';

const HOST_SESSION_KEYS = ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_MESSAGING_SOCKET'];
const PROVIDER = { COPILOT_PROVIDER_BASE_URL: 'http://127.0.0.1:0/v1', COPILOT_MODEL: 'fake-model' };

/** Clubhouse's own env, as when it runs under another agent's session. */
function parentEnv(): NodeJS.ProcessEnv {
  const tmp = os.tmpdir();
  return {
    TMPDIR: tmp, TMP: tmp, TEMP: tmp,
    ...Object.fromEntries(HOST_SESSION_KEYS.map((key) => [key, 'parent-host'])),
    ...Object.fromEntries(INHERITED_AGENT_ENV_VARS.map((key) => [key, 'parent-agent'])),
    COPILOT_CONNECTION_TOKEN: 'parent-token',
    SYNTHETIC_PARENT_ONLY: 'parent',
  };
}

/** A launch env as callers build it, with a marker of its own that must not pass. */
const launchEnv = () => ({
  PATH: 'synthetic-path',
  SYNTHETIC_PROFILE: 'profile',
  CLAUDECODE: 'carried-by-caller',
  COPILOT_CONNECTION_TOKEN: 'caller-token',
});

const startOptions = (overrides: Partial<ChatDriverStartOptions> = {}): ChatDriverStartOptions => ({
  agentId: 'fixture', provider: 'copilot-cli', cwd: '/synthetic', binaryPath: 'fake-copilot', level: 'ask', ...overrides,
});

function childEnv(): NodeJS.ProcessEnv {
  expect(spawn).toHaveBeenCalledTimes(1);
  return vi.mocked(spawn).mock.calls[0][2]!.env!;
}

function expectNoParentOnlyMarkers(env: NodeJS.ProcessEnv): void {
  for (const key of HOST_SESSION_KEYS) expect(env[key], key).toBeUndefined();
  expect(env.COPILOT_CONNECTION_TOKEN).toMatch(/^[0-9a-f]{64}$/);
}

let originalEnv: NodeJS.ProcessEnv;
const closed = vi.fn();

beforeEach(() => {
  originalEnv = process.env;
  process.env = parentEnv();
  fake.authenticated = true;
  fake.configs.length = 0;
  vi.mocked(spawn).mockReset().mockImplementation((() => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(), stderr: new EventEmitter(), exitCode: null as number | null, signalCode: null, pid: undefined,
      kill: () => {
        if (child.exitCode != null) return false;
        child.exitCode = 0;
        child.emit('exit', 0, null);
        child.emit('close', 0, null);
        return true;
      },
    });
    child.once('close', closed);
    queueMicrotask(() => child.stdout.emit('data', Buffer.from('listening on port 1234')));
    return child;
  }) as unknown as typeof spawn);
});

afterEach(() => {
  process.env = originalEnv;
  expect(closed).toHaveBeenCalledTimes(vi.mocked(spawn).mock.calls.length);
});

const LAUNCHES: Array<[string, (env: Record<string, string>) => Promise<void>]> = [
  ['chat', async (env) => { await (await new CopilotSdkChatDriver().start(startOptions({ env: { ...env, ...PROVIDER } }))).close(); }],
  ['probe', async (env) => { expect((await new CopilotSdkChatDriver().probe('fake-copilot', env)).handshakeOk).toBe(true); }],
  ['model list', async (env) => { await listCopilotSdkModels('fake-copilot', env, { cwd: '/synthetic' }); }],
];

describe('Copilot child environment', () => {
  it.each(LAUNCHES)('%s: passes the launch env and a fresh token, with nothing from the parent underneath', async (_path, launch) => {
    const env = { ...launchEnv(), CLUBHOUSE_AGENT_ID: 'own-agent', CLUBHOUSE_SCRATCH_DIR: '/own/scratch', CLUBHOUSE_HOOK_NONCE: 'own-nonce', CLUBHOUSE_MCP_PORT: '1111' };
    await launch(env);
    const child = childEnv();
    expectNoParentOnlyMarkers(child);
    expect(child.PATH).toBe('synthetic-path');
    expect(child.SYNTHETIC_PROFILE).toBe('profile');
    expect(child.CLUBHOUSE_AGENT_ID).toBe('own-agent');
    expect(child.CLUBHOUSE_SCRATCH_DIR).toBe('/own/scratch');
    expect(child.CLUBHOUSE_HOOK_NONCE).toBe('own-nonce');
    expect(child.CLUBHOUSE_MCP_PORT).toBe('1111');
    expect(child.CLUBHOUSE_HOOK_PORT).toBeUndefined();
    expect(child.SYNTHETIC_PARENT_ONLY).toBeUndefined();
    // The caller's object is left as it was.
    expect(env.CLAUDECODE).toBe('carried-by-caller');
  });

  it.each([
    ['chat', async () => { process.env = { ...process.env, ...PROVIDER }; await (await new CopilotSdkChatDriver().start(startOptions())).close(); }],
    ['probe', async () => { expect((await new CopilotSdkChatDriver().probe('fake-copilot')).handshakeOk).toBe(true); }],
  ])('%s without a launch env: inherits the parent env, cleaned', async (_path, launch) => {
    await launch();
    const child = childEnv();
    expectNoParentOnlyMarkers(child);
    for (const key of INHERITED_AGENT_ENV_VARS) expect(child[key], key).toBeUndefined();
    expect(child.SYNTHETIC_PARENT_ONLY).toBe('parent');
  });

  it('forwards MCP values from the env the CLI gets', async () => {
    const session = await new CopilotSdkChatDriver().start(startOptions({
      env: { ...PROVIDER, SYNTHETIC_OWN: 'own' },
      mcpServers: { local: { command: 'tool', env_vars: ['SYNTHETIC_OWN', 'SYNTHETIC_PARENT_ONLY', 'CLUBHOUSE_HOOK_NONCE', 'CLAUDECODE'] } },
    }));
    expect(fake.configs[0].mcp.servers.local.env).toEqual({ SYNTHETIC_OWN: 'own' });
    await session.close();
  });

  it('counts a provider as the login only when the CLI gets it', async () => {
    fake.authenticated = false;
    process.env = { ...process.env, ...PROVIDER };
    const driver = new CopilotSdkChatDriver();
    expect((await driver.probe('fake-copilot', launchEnv())).needsLogin).toBe(true);
    await expect(driver.start(startOptions({ env: launchEnv() }))).rejects.toThrow(/not logged in/i);
    expect((await driver.probe('fake-copilot')).needsLogin).toBeUndefined();
  });
});
