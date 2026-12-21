import { beforeEach, describe, expect, it } from 'vitest';
import { PluginMcpGovernance, pluginMcpExecutionDigest, type PluginMcpGovernanceInput } from './plugin-mcp-governance';
import { canonicalHash } from '../asset-catalog/canonical-hash';
import { INSTALLATION_ROUTES } from '../mcp-installations/policy';

function input(): PluginMcpGovernanceInput {
  return {
    owner: { hostInstance: 'host', projectRegistration: 'project', agentIncarnation: 'incarnation' },
    agentId: 'agent', session: 'session', provider: 'provider', runtime: 'chat', driver: 'claude_agent_sdk', authorizationDigest: canonicalHash('grants'),
    pluginId: 'plugin', pluginRevision: 1, pluginSha256: canonicalHash('plugin'), constituentKey: 'child',
    childId: 'mcp', childRevision: 1, childSha256: canonicalHash('mcp'),
    definition: { serverKey: 'search', transport: 'stdio', command: 'node', args: ['server.js'], env: { NON_SECRET: 'literal' }, envVars: ['TOKEN'] },
    bindingVersions: { TOKEN: 'slot-version-1' }, enabled: true, excluded: false, current: () => {},
  };
}
let ledger: PluginMcpGovernance;
beforeEach(() => { ledger = new PluginMcpGovernance(); });

describe('host-issued bundled MCP governance', () => {
  it('proposes and reviews pins while verification and admission remain explicitly disabled', () => {
    const host = input();
    expect(ledger.status(host)).toMatchObject({ state: 'unapproved', recordId: null, admission: 'blocked' });
    const proposal = ledger.propose(host);
    expect(proposal).toMatchObject({ state: 'proposed', review: 'not_requested', consent: 'needs_you' });
    expect(proposal.recordId).toMatch(/^[0-9a-f-]{36}$/);
    expect(ledger.review(host, proposal.recordId!, proposal.digest)).toMatchObject({ review: 'route_unavailable', route: 'installation_route_disabled', verification: 'unavailable', admission: 'blocked' });
    expect(() => ledger.verify(host)).toThrow('installation_route_disabled');
    expect(() => ledger.admit(host)).toThrow('installation_route_disabled');
    expect(Object.values(INSTALLATION_ROUTES).every(route => route === 'DISABLED' || route === 'Unsupported')).toBe(true);
  });

  it('retires revoked records, refuses token reuse, and issues a fresh proposal on explicit re-review', () => {
    const host = input(), proposal = ledger.propose(host);
    expect(ledger.revoke(host, proposal.recordId!)).toMatchObject({ state: 'retired', review: 'revoked', admission: 'blocked' });
    expect(() => ledger.review(host, proposal.recordId!, proposal.digest)).toThrow('Propose again');
    const next = ledger.propose(host);
    expect(next.recordId).not.toBe(proposal.recordId);
    expect(() => ledger.review(host, proposal.recordId!, proposal.digest)).toThrow('Propose again');
  });

  const mutations: Array<[string, (host: PluginMcpGovernanceInput) => PluginMcpGovernanceInput]> = [
    ['command', host => ({ ...host, definition: { ...host.definition, command: 'other' } })],
    ['arguments', host => ({ ...host, definition: { ...host.definition, args: ['changed'] } })],
    ['environment keys', host => ({ ...host, definition: { ...host.definition, env: { OTHER: 'literal' } } })],
    ['environment values', host => ({ ...host, definition: { ...host.definition, env: { NON_SECRET: 'changed' } } })],
    ['secret binding versions', host => ({ ...host, bindingVersions: { TOKEN: 'slot-version-2' } })],
    ['header binding versions', host => ({ ...host, bindingVersions: { Authorization: 'header-version-2' } })],
    ['transport and URL', host => ({ ...host, definition: { ...host.definition, transport: 'http', url: 'https://service.example/mcp' } })],
    ['forwarded names', host => ({ ...host, definition: { ...host.definition, envVars: ['OTHER_TOKEN'] } })],
    ['plugin revision', host => ({ ...host, pluginRevision: 2 })],
    ['plugin content', host => ({ ...host, pluginSha256: canonicalHash('changed') })],
    ['child revision', host => ({ ...host, childRevision: 2 })],
    ['child content', host => ({ ...host, childSha256: canonicalHash('changed') })],
    ['provider', host => ({ ...host, provider: 'destination' })],
    ['runtime', host => ({ ...host, runtime: 'terminal' })],
    ['driver', host => ({ ...host, driver: 'claude_stream_json' })],
    ['authorization', host => ({ ...host, authorizationDigest: canonicalHash('revoked') })],
    ['agent identity', host => ({ ...host, agentId: 'other-agent' })],
  ];
  it.each(mutations)('requires re-review after changed %s', (_name, mutate) => {
    const host = input(), proposal = ledger.propose(host), changed = mutate(host);
    expect(pluginMcpExecutionDigest(changed)).not.toBe(proposal.digest);
    expect(ledger.status(changed)).toMatchObject({ state: 'review_required', review: 'stale', admission: 'blocked' });
    expect(() => ledger.review(changed, proposal.recordId!, proposal.digest)).toThrow('Propose again');
    expect(() => ledger.verify(changed)).toThrow('installation_route_disabled');
    expect(() => ledger.admit(changed)).toThrow('installation_route_disabled');
  });

  it('normalizes object order and forwarded key sets without changing command or argument semantics', () => {
    const host = input();
    host.definition.env = { A: 'a', B: 'b' }; host.definition.envVars = ['A', 'B']; host.bindingVersions = { A: '1', B: '2' };
    const reordered = { ...host, definition: { ...host.definition, env: { B: 'b', A: 'a' }, envVars: ['B', 'A', 'A'] }, bindingVersions: { B: '2', A: '1' } };
    expect(pluginMcpExecutionDigest(reordered)).toBe(pluginMcpExecutionDigest(host));
  });

  it('invalidates synchronously on grant/policy witness changes and never accepts a stale record', () => {
    let current = true;
    const host = input(); host.current = () => { if (!current) throw new Error('private grant evidence'); };
    const proposal = ledger.propose(host);
    current = false;
    const refreshed = { ...host, current: () => {} };
    expect(ledger.status(refreshed)).toMatchObject({ state: 'review_required', review: 'stale' });
    expect(() => ledger.review(refreshed, proposal.recordId!, proposal.digest)).toThrow('Propose again');
  });

  it('isolates owners, projects, hosts, sessions, plugin copies and writer boots', () => {
    const host = input(), proposal = ledger.propose(host);
    const copies: PluginMcpGovernanceInput[] = [
      { ...host, owner: { ...host.owner, hostInstance: 'other-host' } },
      { ...host, owner: { ...host.owner, projectRegistration: 'other-project' } },
      { ...host, owner: { ...host.owner, agentIncarnation: 'other-agent' } },
      { ...host, session: 'other-session' }, { ...host, pluginId: 'personal-fork' },
    ];
    for (const copy of copies) {
      expect(ledger.status(copy)).toMatchObject({ state: 'unapproved', recordId: null });
      expect(() => ledger.review(copy, proposal.recordId!, proposal.digest)).toThrow('Propose again');
      expect(pluginMcpExecutionDigest(copy)).not.toBe(proposal.digest);
    }
    expect(new PluginMcpGovernance().status(host).recordId).toBeNull();
  });

  it('retires removal, disabling and exclusion without changing another owner', () => {
    const host = input(), other = { ...host, owner: { ...host.owner, agentIncarnation: 'other' } };
    ledger.propose(host); ledger.propose(other);
    ledger.retire(host.owner);
    expect(ledger.status(host).state).toBe('retired');
    expect(ledger.status(other).state).toBe('proposed');
    ledger.retirePlugin(host.pluginId);
    expect(ledger.status(other).state).toBe('retired');
    ledger.propose(host);
    expect(ledger.status({ ...host, enabled: false }).state).toBe('retired');
    ledger.propose(host);
    expect(ledger.status({ ...host, excluded: true }).state).toBe('retired');
  });

  it('bounds pending records and releases retired capacity without transferring a prior handle', () => {
    const host = input();
    let firstRecord: string | null = null;
    for (let index = 0; index < 64; index++) {
      const proposal = ledger.propose({ ...host, pluginId: `plugin-${index}` });
      if (index === 0) firstRecord = proposal.recordId;
    }
    expect(() => ledger.propose(host)).toThrow('capacity is unavailable');
    ledger.retirePlugin('plugin-0');
    const next = ledger.propose(host);
    expect(next.recordId).not.toBe(firstRecord);
    expect(next.admission).toBe('blocked');
  });

  it('redacts private diagnostics when a current host witness fails', () => {
    const host = input();
    ledger.propose(host);
    host.current = () => { throw new Error('private-secret-witness-path'); };
    expect(() => ledger.status(host)).toThrow('Bundled MCP governance evidence is unavailable.');
    expect(ledger.status({ ...host, current: () => {} })).toMatchObject({ state: 'retired', admission: 'blocked' });
  });

  it('projects only safe metadata, even when host input contains secret-bearing arguments, URLs or environment', () => {
    const host = input(), secret = 'private-secret-canary';
    host.definition = { ...host.definition, command: secret, args: [secret], url: `https://user:${secret}@example.com/?token=${secret}`, env: { TOKEN: secret } };
    host.bindingVersions = { TOKEN: 'binding-2' };
    const proposal = ledger.propose(host);
    const publicText = JSON.stringify([proposal, ledger.review(host, proposal.recordId!, proposal.digest)]);
    expect(publicText).not.toContain(secret);
    expect(publicText).not.toContain('binding-2');
    expect(publicText).not.toContain('hostInstance');
    expect(publicText).not.toContain('command');
    expect(publicText).not.toContain('url');
    expect(publicText).not.toContain('env');
  });
});
