import { describe, expect, it, vi } from 'vitest';
import type { Options, Query } from '@anthropic-ai/claude-agent-sdk';
import type { ProviderSessionReport } from '../../../shared/chat/provider-inventory';
import { closeLaunches, reopenLaunches } from '../launch-gate';
import {
  InstallationDelivery, carryInstallation, installationOf, type AppliedInstallation, type DeliveryHost, type LaunchRoute,
} from './launch-plan';

const route: LaunchRoute = { provider: 'claude-code', driver: 'claude_agent_sdk', mode: 'chat',
  kind: 'durable', projectPath: 'project', managed: true };
const report: ProviderSessionReport = {
  driver: 'claude_agent_sdk', nativeSessionId: 'session',
  inventory: { provider: 'claude-code', driver: 'claude_agent_sdk', source: 'system/init', nativeSessionId: 'session',
    mcpTools: ['mcp__test__lookup'] },
};
const binary = { pathToClaudeCodeExecutable: 'fixture' };
const sdk = { query: vi.fn() };
async function* prompt() { /* No model input in this fixture. */ }

function fixture() {
  const entry = { installationId: 'id', hostInstance: 'host', projectRegistration: 'project', agentIncarnation: 'owner',
    partId: 'part', partRevision: 2, revision: 4, generation: 1, appliedRevision: 3, enabled: true,
    brokerPolicyVersion: 1, profileRevision: 2 };
  const plan = { version: 1, provider: 'claude-code', driver: 'claude_agent_sdk', adapterBuild: 'build', mode: 'chat',
    launchPolicyRevision: 1, entries: [entry], epoch: { boot: 'boot', policy: 1, authorization: 1 } };
  const inventory: Record<string, unknown> = {
    native: [], project: [], agent: [], global: [], plugin: [], file: [], sdk: [], wrapper: [],
  };
  const receipt = { launch: 'launch', session: 'session', plan };
  const record = { kind: 'applied', alias: 'test', tools: ['lookup'], receipt, inventory };
  const open = vi.fn(() => ({}) as Query);
  const retire = vi.fn();
  const state = { enabled: true, admitted: false, approved: true };
  const host: DeliveryHost = {
    read: () => record as unknown as AppliedInstallation,
    owns: (_, project) => project === 'project',
    enabled: () => state.enabled, admitted: () => state.admitted, open, retire,
    binaryIdentity: () => 'identity',
    evidence: receipt => ({ receipt, binaryPath: 'fixture', identity: 'identity', expiresAt: performance.now() + 60_000,
      result: { handshakeOk: true, cliVersion: '2.1.300' } }),
    restartAllowed: () => state.approved,
  };
  const service = new InstallationDelivery();
  service.connect(host);
  const prepare = (change = {}) => {
    const launch = service.plan('agent', () => ({ ...route, ...change }))!;
    launch.probe('fixture');
    return launch;
  };
  return { service, host, state, prepare, open, retire, entry, inventory, receipt, plan };
}

describe('per-agent MCP installation plans', () => {
  it('requires the original live launch and current channel evidence for output', () => {
    const f = fixture();
    const plan = f.prepare();
    f.state.admitted = true;
    expect(plan.ownsOutput()).toBe(false);
    plan.open(sdk, prompt(), binary);
    expect(plan.ownsOutput()).toBe(true);
    f.state.admitted = false;
    expect(plan.ownsOutput()).toBe(false);
    f.state.admitted = true;
    vi.spyOn(f.host, 'admitted').mockImplementationOnce(() => { throw new Error('unavailable'); });
    expect(plan.ownsOutput()).toBe(false);
    expect(plan.ownsOutput()).toBe(true);
    expect(f.retire).not.toHaveBeenCalled();
    plan.close();
    expect(plan.ownsOutput()).toBe(false);
    f.receipt.launch = 'next';
    f.receipt.session = 'next-session';
    const next = f.prepare();
    next.open(sdk, prompt(), binary);
    expect(plan.ownsOutput()).toBe(false);
    expect(next.ownsOutput()).toBe(true);
    next.close();
  });

  it.each(['absent', 'expired', 'login', 'binary', 'identity', 'receipt', 'failed', 'unreadable'])(
    'refuses %s handshake evidence without spawning', reason => {
      const f = fixture();
      const read = f.host.evidence;
      f.host.evidence = receipt => {
        const proof = read(receipt);
        switch (reason) {
          case 'absent': return undefined;
          case 'expired': return { ...proof, expiresAt: 0 };
          case 'login': return { ...proof, result: { ...proof.result, needsLogin: true } };
          case 'binary': return { ...proof, binaryPath: 'other' };
          case 'identity': return { ...proof, identity: 'other' };
          case 'receipt': return { ...proof, receipt: { ...receipt, session: 'wrong' as typeof receipt.session } };
          case 'failed': return { ...proof, result: { handshakeOk: false } };
          default: throw new Error('synthetic provider detail');
        }
      };
      expect(() => f.prepare()).toThrow(/^MCP installation unavailable for this launch$/);
      expect(f.open).not.toHaveBeenCalled();
      expect(sdk.query).not.toHaveBeenCalled();
    });

  it('requires a checked binary and validates it again at query creation', () => {
    const f = fixture();
    const unchecked = f.service.plan('agent', () => route);
    expect(() => unchecked.open(sdk, prompt(), binary)).toThrow();
    const checked = f.prepare();
    f.host.binaryIdentity = () => 'replacement';
    expect(() => checked.open(sdk, prompt(), binary)).toThrow();
    expect(f.open).not.toHaveBeenCalled();
  });

  it('leaves setup, runtime selection and both restart phases alone before adoption', () => {
    const service = new InstallationDelivery();
    const inspect = vi.fn();
    expect(service.plan('agent', inspect)).toBeUndefined();
    service.require('agent');
    const restart = service.restart('agent', false);
    restart('stop');
    restart('start');
    expect(inspect).not.toHaveBeenCalled();
    expect(service.current('agent')).toBe(true);
    expect(Reflect.ownKeys(carryInstallation())).toEqual([]);
  });

  it.each(['wrapper', 'driver', 'provider', 'terminal', 'fallback'])('blocks a late %s without another launch', change => {
    const f = fixture();
    const plan = f.prepare();
    const effects: string[] = [];
    const attempt = () => {
      plan.route(change === 'provider' ? 'other' : 'claude-code', {
        mode: change === 'terminal' ? 'terminal' : 'chat',
        driver: change === 'driver' ? 'claude_stream_json' : 'claude_agent_sdk',
      }, change === 'wrapper');
      effects.push('materialized');
      if (change === 'fallback') plan.refuse();
      effects.push('spawned');
    };
    expect(attempt).toThrow();
    expect(effects).toEqual(change === 'fallback' ? ['materialized'] : []);
    expect(() => plan.open(sdk, prompt(), binary)).toThrow();
    expect(f.open).not.toHaveBeenCalled();
  });

  it('allows only reviewed server definitions, with isolated SDK options and no direct retry', () => {
    const f = fixture();
    const mcpServers = { clubhouse: { command: 'bridge' } };
    expect(() => f.prepare().open(sdk, prompt(), { ...binary, mcpServers })).toThrow();
    f.host.acceptsServers = (_, servers) => servers === mcpServers;
    const plan = f.prepare();
    f.open.mockImplementationOnce(() => { throw new Error('synthetic-detail'); });
    expect(() => plan.open(sdk, prompt(), { ...binary, mcpServers })).toThrow('MCP installation unavailable for this launch');
    expect(f.open).toHaveBeenCalledWith(plan.receipt, sdk, expect.anything(), {
      ...binary, mcpServers, strictMcpConfig: true, persistSession: false, settingSources: [], sessionId: 'session',
    });
    expect(() => f.prepare().open(sdk, prompt(), binary)).toThrow();
    expect(f.open).toHaveBeenCalledOnce();
    expect(f.retire).toHaveBeenCalledOnce();
    expect(sdk.query).not.toHaveBeenCalled();
  });

  it('never confirms a prepared, retired or replaced launch even when the host reports admission', () => {
    const f = fixture();
    const plan = f.prepare();
    f.state.admitted = true;
    expect(plan.inventory('session', ['mcp__test__lookup'])).toEqual([]);
    expect(f.service.current('agent', report)).toBe(false);
    plan.open(sdk, prompt(), binary);
    expect(f.service.current('agent', report)).toBe(true);
    plan.close();
    plan.close();
    expect(f.retire).toHaveBeenCalledOnce();
    expect(f.service.current('agent', report)).toBe(false);
    f.receipt.launch = 'replacement';
    expect(() => f.prepare().open(sdk, prompt(), binary)).toThrow();
    f.receipt.session = 'replacement-session';
    const next = f.prepare();
    next.open(sdk, prompt(), binary);
    expect(() => plan.inventory('session', ['mcp__test__lookup'])).toThrow();
    expect(f.service.current('agent', report)).toBe(false);
    next.check();
  });

  it('keeps a pre-shutdown plan fenced when launches reopen', () => {
    const f = fixture();
    const plan = f.prepare();
    closeLaunches('stopping');
    reopenLaunches();
    expect(() => plan.open(sdk, prompt(), binary)).toThrow();
    expect(f.open).not.toHaveBeenCalled();
  });

  it('preserves ordinary launches and requires an explicit gate for an applied installation', () => {
    const f = fixture();
    delete f.host.enabled;
    expect(() => f.prepare()).toThrow();
    f.host.read = () => ({ kind: 'blocked' });
    expect(() => f.service.require('agent')).toThrow();
    f.host.read = () => ({ kind: 'never' });
    const inspect = vi.fn();
    expect(f.service.plan('agent', inspect)).toBeUndefined();
    expect(inspect).not.toHaveBeenCalled();
    expect(f.open).not.toHaveBeenCalled();
  });

  it.each([{ mode: 'terminal' }, { mode: 'headless' }, { driver: 'claude_stream_json' }, { provider: 'other' },
    { kind: 'quick' }, { projectPath: 'other' }, { managed: false }, { resume: true }, { fork: true },
    { switching: true }, { fallback: true }, { headless: true }])('blocks %o before setup', change => {
    const f = fixture();
    expect(() => f.prepare(change)).toThrow();
    expect(f.open).not.toHaveBeenCalled();
  });

  it.each(['native', 'project', 'agent', 'global', 'plugin', 'file', 'sdk', 'wrapper'])('requires complete %s evidence', layer => {
    const f = fixture();
    for (const candidate of [
      { alias: 'TEST', access: 'independent' }, { alias: 'test..other', access: 'independent' },
      { alias: 'other', access: 'direct' }, { alias: 'other', access: 'unknown' },
    ]) {
      f.inventory[layer] = [candidate];
      expect(() => f.prepare()).toThrow();
    }
    delete f.inventory[layer];
    expect(() => f.prepare()).toThrow();
    expect(f.open).not.toHaveBeenCalled();
  });

  it('carries one frozen receipt outside the server map and refuses omission, copies and reuse', () => {
    const f = fixture();
    const launch = f.prepare();
    expect(Object.isFrozen(launch.receipt.plan.entries[0])).toBe(true);
    const carried = carryInstallation(launch);
    expect(installationOf(carried)).toBe(launch);
    expect(JSON.stringify(carried)).toBe('{}');
    expect(() => f.service.require('agent')).toThrow();
    expect(() => f.service.require('agent', { ...launch })).toThrow();
    expect(() => f.service.require('other', launch)).toThrow();
    launch.open(sdk, prompt(), binary);
    expect(() => f.prepare().open(sdk, prompt(), binary)).toThrow();
    expect(f.open).toHaveBeenCalledOnce();
    expect(sdk.query).not.toHaveBeenCalled();
  });

  it.each([{ resume: 'old' }, { forkSession: true }, { continue: true }, { sessionId: 'old' },
    { mcpServers: { test: { command: 'direct' } } }])('rejects a late substitution %o', options => {
    const f = fixture();
    expect(() => f.prepare().open(sdk, prompt(), { ...binary, ...options } as Options)).toThrow();
    expect(f.open).not.toHaveBeenCalled();
  });

  it('filters without inventing tools and checks the live receipt even after a matching init', () => {
    const f = fixture();
    const plan = f.prepare();
    plan.open(sdk, prompt(), binary);
    const names = ['mcp__test__lookup', 'mcp__test__unknown', 'mcp__ordinary__list'];
    expect(plan.inventory('session', names)).toEqual(['mcp__ordinary__list']);
    f.state.admitted = true;
    expect(plan.inventory('session', [])).toEqual([]);
    expect(plan.inventory('session', names)).toEqual([names[0], names[2]]);
    expect(plan.inventory('other', names)).toEqual([names[2]]);
    expect(f.service.current('agent', report)).toBe(true);
    expect(f.service.current('agent', { ...report, nativeSessionId: 'old' })).toBe(false);
    expect(f.service.current('agent', { ...report, inventory: { ...report.inventory, mcpTools: [names[1]] } })).toBe(false);
    f.entry.generation++;
    expect(f.service.current('agent', report)).toBe(false);
    expect(() => plan.check()).toThrow();
  });

  it('checks authority and version separately at stop and start', () => {
    const f = fixture();
    expect(() => f.service.restart('agent', false)('stop')).toThrow();
    const guard = f.service.restart('agent', true);
    const effects: string[] = [];
    const attempt = (phase: 'stop' | 'start') => { guard(phase); effects.push(phase); };
    f.state.approved = false;
    expect(() => attempt('stop')).toThrow();
    f.state.approved = true;
    attempt('stop');
    f.plan.epoch.authorization++;
    expect(() => attempt('start')).toThrow();
    expect(effects).toEqual(['stop']);
  });
});
