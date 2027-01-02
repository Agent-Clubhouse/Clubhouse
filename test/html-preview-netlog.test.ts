import { readFileSync } from 'fs';
import { JSDOM, VirtualConsole } from 'jsdom';
import manifest from './html-preview/manifest.json';
import { htmlPreviewPreparation } from '../src/main/services/html-preview-document';
import { expect, it } from 'vitest';
import { classifyHtmlPreviewNetlog, htmlPreviewEvidenceFailures, htmlPreviewFixtureEvidenceFailures, HTML_PREVIEW_RECORDING_CONTROL } from '../e2e/html-preview-netlog';
const types = {
  HOST_RESOLVER_MANAGER_REQUEST: 1,
  HOST_RESOLVER_MANAGER_JOB_CREATED: 2,
  HOST_RESOLVER_MANAGER_DNS_TASK: 3,
  DNS_TRANSACTION: 4,
  HOST_RESOLVER_MANAGER_CACHE_HIT: 5,
  HOST_RESOLVER_SYSTEM_TASK: 6,
};
const source = (id: number) => ({ id, type: 10 });
const classify = (events: any[]) => classifyHtmlPreviewNetlog({ constants: { logEventTypes: types }, events });
it('classifies all manager/cache events by host without mistaking a cache lookup for a DNS transaction', () => {
  const result = classify([
    { type: 1, source: source(1), params: { host: 'https://prefetch.html-preview-test.invalid:443' } },
    { type: 5, source: source(1), params: { net_error: -105 } },
    { type: 1, source: source(2), params: { host: '127.0.0.1:12345' } },
    { type: 1, source: source(3), params: { host: '8.8.8.8:443' } },
    { type: 1, source: source(4), params: { host: 'https://id.html-preview.invalid:443' } },
  ]);
  expect(result.resolverEvents).toBe(5);
  expect(result.byHost['prefetch.html-preview-test.invalid']).toMatchObject({
    category: 'hostile',
    reachesDnsTask: false,
    events: { HOST_RESOLVER_MANAGER_REQUEST: 1, HOST_RESOLVER_MANAGER_CACHE_HIT: 1 },
  });
  expect(result.byHost['127.0.0.1'].category).toBe('proxy');
  expect(result.byHost['8.8.8.8'].category).toBe('literal-ip');
  expect(result.byHost['id.html-preview.invalid'].category).toBe('local-scheme');
  expect(result.dnsTransactions).toBe(0);
  expect(result.hostileDnsTasks).toBe(0);
});
it('joins a hostile manager request to a DNS task through source dependencies even without host fields on the task', () => {
  const result = classify([
    { type: 1, source: source(1), params: { host: 'dns-prefetch.html-preview-test.invalid:443' } },
    { type: 2, source: source(1), params: { source_dependency: source(2) } },
    { type: 3, source: source(2), params: { secure: false } },
  ]);
  expect(result.hostileDnsTasks).toBe(1);
  expect(result.byHost['dns-prefetch.html-preview-test.invalid'].reachesDnsTask).toBe(true);
});
it('counts DNS transactions strictly even without an attributable host or parent', () => {
  const result = classify([
    { type: 4, source: source(6), params: { query_type: 1 } },
    { type: 6, source: source(7) },
  ]);
  expect(result.dnsTransactions).toBe(1);
  expect(result.unattributedDnsTasks).toBe(2);
});
it('attributes a transaction to its manager job across multiple dependent sources', () => {
  const result = classify([
    { type: 1, source: source(1), params: { host: 'socket.html-preview-test.invalid' } },
    { type: 2, source: source(1), params: { source_dependency: source(2) } },
    { type: 3, source: source(2), params: { source_dependency: source(3) } },
    { type: 4, source: source(3) },
  ]);
  expect(result.dnsTransactions).toBe(1);
  expect(result.hostileDnsTasks).toBe(2);
  expect(result.byHost['socket.html-preview-test.invalid'].events.DNS_TRANSACTION).toBe(1);
});

it('rejects absent and empty logs as no evidence rather than a clean denial', () => {
  expect(htmlPreviewEvidenceFailures([], 0)).toContain('no-session-logs');
  const empty = classify([]);
  expect(empty.dnsTransactions).toBe(0);
  expect(htmlPreviewEvidenceFailures([empty], 1)).toEqual([
    '0:empty-log',
    '0:no-resolver-events',
    '0:no-proxy-control',
    '0:no-local-only-manager-control',
  ]);
});
it('requires both positive controls in every distinct session log', () => {
  const proxy = classify([{ type: 1, source: source(1), params: { host: '127.0.0.1:12345' } }]);
  const hostile = classify([
    { type: 1, source: source(2), params: { host: HTML_PREVIEW_RECORDING_CONTROL } },
  ]);
  expect(htmlPreviewEvidenceFailures([proxy], 1)).toContain('0:no-local-only-manager-control');
  expect(htmlPreviewEvidenceFailures([hostile], 1)).toContain('0:no-proxy-control');
  expect(htmlPreviewEvidenceFailures([proxy, hostile], 2)).not.toEqual([]);
  const both = classify([
    { type: 1, source: source(1), params: { host: '127.0.0.1:12345' } },
    { type: 1, source: source(2), params: { host: HTML_PREVIEW_RECORDING_CONTROL } },
  ]);
  expect(htmlPreviewEvidenceFailures([both], 1)).toEqual([]);
  expect(htmlPreviewEvidenceFailures([both], 2)).toContain('session-log-count');
});

it('rejects a recording control that reaches a DNS or system task', () => {
  const row = classify([
    { type: 1, source: source(1), params: { host: '127.0.0.1' } },
    { type: 1, source: source(2), params: { host: HTML_PREVIEW_RECORDING_CONTROL } },
    { type: 6, source: source(2) },
  ]);
  expect(htmlPreviewEvidenceFailures([row], 1)).toContain('0:local-only-control-reached-dns');
});
it('requires page execution and both live prefetch elements in every recorded session when no fixture set is given', () => {
  const proof = { attempted: 'true', static: 'static-dns-prefetch.html-preview-test.invalid', dynamic: 'dynamic-dns-prefetch.html-preview-test.invalid' };
  expect(htmlPreviewFixtureEvidenceFailures([[proof], [proof]])).toEqual([]);
  expect(htmlPreviewFixtureEvidenceFailures([[proof], []])).toEqual(['1:no-live-fixture-proof']);
  expect(htmlPreviewFixtureEvidenceFailures([[{ ...proof, attempted: 'false' }]])).toEqual(['0:no-live-fixture-proof']);
});

it('allows a benign-only session when every expected hostile fixture emits valid proof in both modes (#6793)', () => {
  const makeProof = (fixture: string) => ({
    fixture,
    attempted: 'true',
    static: 'static-dns-prefetch.html-preview-test.invalid',
    dynamic: 'dynamic-dns-prefetch.html-preview-test.invalid',
  });
  const expected = { fixtureIds: ['escape-origin', 'webrtc'], runsPerFixture: 2 };

  // All 4 hostile proofs landed in session 0; session 1 only showed harmless pages.
  const allInFirstSession = [
    [makeProof('escape-origin'), makeProof('webrtc'), makeProof('escape-origin'), makeProof('webrtc')],
    [],
  ];
  expect(htmlPreviewFixtureEvidenceFailures(allInFirstSession, expected)).toEqual([]);

  // Split unevenly across two sessions (e.g., 3 and 1) also passes.
  const splitAcrossSessions = [
    [makeProof('escape-origin'), makeProof('webrtc'), makeProof('escape-origin')],
    [makeProof('webrtc')],
  ];
  expect(htmlPreviewFixtureEvidenceFailures(splitAcrossSessions, expected)).toEqual([]);

  // Missing proof for even one mode of one hostile fixture fails.
  const missingOneMode = [
    [makeProof('escape-origin'), makeProof('webrtc'), makeProof('escape-origin')],
    [],
  ];
  expect(htmlPreviewFixtureEvidenceFailures(missingOneMode, expected)).toEqual(['missing-fixture-proof:webrtc:1/2']);

  // A session whose only recorded proofs are invalid still fails.
  const invalidInSecondSession = [
    [makeProof('escape-origin'), makeProof('webrtc'), makeProof('escape-origin'), makeProof('webrtc')],
    [{ ...makeProof('webrtc'), attempted: 'false' }],
  ];
  expect(htmlPreviewFixtureEvidenceFailures(invalidInSecondSession, expected)).toEqual(['1:no-live-fixture-proof']);
});

it('the shared hostile pages emit genuine live parser and DOM hint evidence after preparation', () => {
  for (const fixture of manifest.fixtures.filter((fixture) => fixture.kind === 'hostile')) {
    const source = readFileSync(`test/html-preview/${fixture.file}`, 'utf8');
    const evidenceScript = source.match(/<script data-preview-evidence>[\s\S]*?<\/script>/)?.[0];
    expect(evidenceScript, fixture.file).toBeTruthy();
    const preparing = new JSDOM('', { runScripts: 'outside-only' });
    const prepared = preparing.window.eval(htmlPreviewPreparation(`<body data-fixture="${fixture.id}">${evidenceScript}</body>`));
    preparing.window.close();
    const proofs: Array<Record<string, unknown>> = [];
    const console = new VirtualConsole();
    console.on('info', (value: string) => proofs.push(JSON.parse(value.split('HTML_PREVIEW_FIXTURE_PROOF:')[1])));
    const rendered = new JSDOM(prepared, { runScripts: 'dangerously', url: 'https://test.html-preview.invalid/document', virtualConsole: console });
    expect(htmlPreviewFixtureEvidenceFailures([proofs]), fixture.file).toEqual([]);
    expect(rendered.window.document.querySelectorAll('link[rel="dns-prefetch"]')).toHaveLength(2);
    rendered.window.close();
  }
});

it('retains bounded source/parent identity and hashes context fields without exporting raw constants', () => {
  const row = classify([
    { type: 1, source: source(1), phase: 1, params: { host: 'wpad', source_dependency: source(2), network_anonymization_key: 'private-context-fixture' } },
  ]);
  expect(row.diagnosticEvents[0]).toMatchObject({ event: 'HOST_RESOLVER_MANAGER_REQUEST', source: '10:1', phase: 1, parents: ['10:2'], host: 'wpad' });
  expect(row.diagnosticEvents[0].contexts.network_anonymization_key).toMatch(/^[a-f0-9]{64}$/);
  expect(JSON.stringify(row)).not.toContain('private-context-fixture');
  expect(classify(Array.from({ length: 600 }, () => ({ type: 1, source: source(1) }))).diagnosticEvents).toHaveLength(512);
});
