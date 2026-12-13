import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InstallationRef } from '../../../shared/mcp-installation';
import { Admissions, type HostApproval } from './admission';
import { projectResult, snapshotArguments } from './method-policy';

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
    recipient: 'recipient', registration: 'registration', resource: 'resource', binding: 'binding', family: 'family-1', routeApproved: true,
    tools: ['allow', 'deny', 'ask'].map(grant => ({
      name: grant, grant, schema: { type: 'object', version: 1, additionalProperties: false, fields: [
      { name: 'filter', optional: true, value: { type: 'object', additionalProperties: false, fields: [
        { name: 'tags', value: { type: 'array', maxItems: 4, items: { type: 'string', maxLength: 64 } } },
        { name: 'limit', value: { type: 'integer', min: 1, max: 20 } },
        { name: 'active', optional: true, value: { type: 'boolean' } },
      ] } },
    ] }, projection: { version: 1, type: 'text', maxItems: 2, maxItemBytes: 128, maxBytes: 160 }, actor: true, target: true, action: true, serviceScope: true,
    })),
  };
  const book = new Admissions({ read: () => approval as unknown as HostApproval, watch: () => () => {} }, boot);
  return { book, approval, plan, entry, open: () => book.reserve(approval.receipt.launch, signal) };
}

afterEach(() => { vi.useRealTimers(); });

describe('admission for per-agent MCP installations', () => {
  it('accepts bounded nested arguments without adding optional fields or retaining writable aliases', () => {
    const channel = setup().open();
    const method = channel.pin.methods[0];
    const input = { filter: { tags: ['blue'], limit: 3 } };
    const checked = snapshotArguments(method, input);
    expect(checked.json).toBe('{"filter":{"limit":3,"tags":["blue"]}}');
    expect(checked.args).toEqual(input);
    input.filter.tags[0] = 'changed';
    expect(checked.args).toEqual({ filter: { tags: ['blue'], limit: 3 } });
    expect(Object.isFrozen(method.schema.fields[0].value)).toBe(true);
    expect(Object.isFrozen(checked.args.filter)).toBe(true);
    expect(Object.isFrozen((checked.args.filter as typeof input.filter).tags)).toBe(true);
    channel.close();
  });

  it.each([
    '{"filter":{},"filter":{}}', '{"filter":{"tags":["x"],"limit":1}}', ' '.repeat(8192) + '{}',
    { ['__proto__']: {} }, { constructor: {} }, { filter: { tags: ['x'], limit: 1, extra: true } },
    { filter: null }, { filter: [] }, { filter: { tags: ['x'], limit: 1, ['t\u200bags']: ['y'] } },
  ].map(input => ({ input })))('refuses serialized input and unsafe or undeclared fields %#', ({ input }) => {
    const channel = setup().open();
    expect(() => snapshotArguments(channel.pin.methods[0], input)).toThrow('Unsupported tool data');
    channel.close();
  });

  it.each([
    'proof of delivery', 'revocation date', 'callback: tomorrow', 'authorization: pending',
    'attestation of employment', 'DPoP support', 'bearer certificate', 'Bearer 123456789012345',
    '👩\u200d💻', 'می\u200cروم', 'soft\u00adhyphen',
  ])('preserves business text in arguments and results %#', text => {
    const channel = setup().open();
    const method = channel.pin.methods[0];
    const args = { filter: { tags: [text], limit: 1 } };
    const content = [{ type: 'text', text }];
    expect(snapshotArguments(method, args).args).toEqual(args);
    expect(projectResult(method.projection, content)).toEqual({ content });
    channel.close();
  });

  it.each([
    'Bearer 0123456789abcdef', 'Authorization: bEaReR abcdefghij_-1234', 'DPoP abc.def.ghi',
    'DPoP: abc.def.ghi', 'proof=0123456789abcdef', 'token=synthetic', 'x\u0000y', 'x\ud800y',
    ...Array.from('\u{E0000}\u{E0061}\u{E007F}\u200B\uFEFF\u200E\u200F\u061C\u180E', char => 'x' + char + 'y'),
    ...Array.from('\u2060\u2061\u2062\u2063\u2064\uFFF9\uFFFA\uFFFB', char => 'x' + char + 'y'),
    ...Array.from('\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069', char => 'x' + char + 'y'),
  ])('rejects credential echoes and unsafe controls in both directions %#', text => {
    const channel = setup().open();
    const method = channel.pin.methods[0];
    expect(() => snapshotArguments(method, { filter: { tags: [text], limit: 1 } })).toThrow('Unsupported tool data');
    expect(() => projectResult(method.projection, [{ type: 'text', text }])).toThrow('Unsupported tool data');
    channel.close();
  });

  it.each(['open', 'unknown', 'default', 'routing', 'duplicate', 'version', 'projection', 'family'])(
    'rejects invalid profile data (%s)', reason => {
      const { approval, open } = setup();
      const { schema, projection } = approval.tools[0];
      if (reason === 'open') schema.additionalProperties = true;
      if (reason === 'unknown') schema.fields[0].value.type = 'unknown';
      if (reason === 'default') Object.assign(schema.fields[0], { default: {} });
      if (reason === 'routing') schema.fields[0].value.fields[0].name = 'endpoint';
      if (reason === 'duplicate') schema.fields.push(schema.fields[0]);
      if (reason === 'version') schema.version = 0;
      if (reason === 'projection') projection.maxBytes = 16385;
      if (reason === 'family') approval.family = '';
      expect(open).toThrow();
    });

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
