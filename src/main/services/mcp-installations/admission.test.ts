import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InstallationRef } from '../../../shared/mcp-installation';
import { Admissions, type HostApproval } from './admission';

const boot = 'boot' as InstallationRef<'boot'>;
const launch = 'launch' as InstallationRef<'launch'>;
const signal = new AbortController().signal;

function setup() {
  const entry = {
    installationId: 'one', hostInstance: 'host', projectRegistration: 'project', agentIncarnation: 'owner',
    partId: 'part', partRevision: 1, revision: 1, generation: 1, enabled: true, appliedRevision: 1,
    profileRevision: 1, brokerPolicyVersion: 1,
  };
  const plan = {
    version: 1, epoch: { boot, policy: 1, authorization: 1 }, provider: 'claude-code', driver: 'claude_agent_sdk',
    mode: 'chat', adapterBuild: 'build', launchPolicyRevision: 1, entries: [entry],
  };
  const approval = {
    receipt: { launch, session: 'session', plan }, alias: 'example', platform: 'darwin', start: 'fresh',
    recipient: 'recipient', registration: 'registration', resource: 'resource', binding: 'binding', routeApproved: true,
    tools: ['allow', 'deny', 'ask'].map(grant => ({
      name: grant, grant, schema: 'empty', actor: true, target: true, action: true, serviceScope: true,
    })),
  };
  const book = new Admissions({ read: () => approval as unknown as HostApproval, watch: () => () => {} }, boot);
  return { book, approval, plan, entry, open: () => book.reserve(approval.receipt.launch, signal) };
}

afterEach(() => { vi.useRealTimers(); });

describe('admission for per-agent MCP installations', () => {
  it.each([
    { mode: 'headless' }, { mode: 'terminal' }, { driver: 'claude_stream_json' }, { provider: 'other' },
    { driver: 'unknown' }, { launchPolicyRevision: 0 }, { entries: [] },
  ])('refuses an ineligible plan %o', change => {
    const { open, plan } = setup();
    Object.assign(plan, change);
    expect(open).toThrow('Installation unavailable');
  });

  it.each([
    { start: 'resume' }, { start: 'fork' }, { start: 'continue' }, { start: 'restart' },
    { platform: 'other' }, { routeApproved: false }, { alias: 'clubhouse' }, { alias: 'a__b' },
  ])('refuses before binding %o', change => {
    const { open, approval } = setup();
    Object.assign(approval, change);
    expect(open).toThrow();
  });

  it('consumes the launch once, binds one peer and rejects a wrong session', () => {
    const { open } = setup();
    const channel = open();
    const peer = {};
    const effect = vi.fn();
    expect(channel.pin.tools).toEqual(['allow']);
    expect(() => channel.commit(peer, 'session', 'allow', effect)).toThrow();
    expect(() => channel.bind(peer, 'wrong')).toThrow();
    channel.bind(peer, 'session');
    expect(() => channel.bind(peer, 'session')).toThrow();
    expect(() => channel.commit({}, 'session', 'allow', effect)).toThrow();
    expect(() => channel.commit(peer, 'wrong', 'allow', effect)).toThrow();
    expect(() => channel.commit(peer, 'session', 'ask', effect)).toThrow();
    expect(effect).not.toHaveBeenCalled();
    channel.commit(peer, 'session', 'allow', effect);
    expect(effect).toHaveBeenCalledOnce();
    channel.close();
    expect(open).toThrow();
  });

  it('excludes a second channel even under a new session or installation label', () => {
    const { open, approval, entry } = setup();
    const first = open();
    const peer = {};
    first.bind(peer, 'session');
    approval.receipt.launch = 'next' as typeof launch;
    approval.receipt.session = 'next';
    expect(open).toThrow();
    entry.installationId = 'two';
    expect(open).toThrow();
    first.close();
    const second = open();
    expect(() => second.bind(peer, 'next')).toThrow();
    second.close();
  });

  it('expires an unused reservation and refuses stale boot evidence', () => {
    vi.useFakeTimers();
    const { open, plan, approval } = setup();
    const pending = open();
    vi.advanceTimersByTime(30_000);
    expect(() => pending.bind({}, 'session')).toThrow();
    approval.receipt.launch = 'next' as typeof launch;
    approval.receipt.session = 'next';
    plan.epoch.boot = 'prior' as typeof boot;
    expect(open).toThrow();
  });
});
