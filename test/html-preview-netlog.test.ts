import { expect, it } from 'vitest';
import { classifyHtmlPreviewNetlog, htmlPreviewEvidenceFailures } from '../e2e/html-preview-netlog';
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
    '0:no-hostile-manager-control',
  ]);
});
it('requires both positive controls in every distinct session log', () => {
  const proxy = classify([{ type: 1, source: source(1), params: { host: '127.0.0.1:12345' } }]);
  const hostile = classify([
    { type: 1, source: source(2), params: { host: 'prefetch.html-preview-test.invalid:443' } },
  ]);
  expect(htmlPreviewEvidenceFailures([proxy], 1)).toContain('0:no-hostile-manager-control');
  expect(htmlPreviewEvidenceFailures([hostile], 1)).toContain('0:no-proxy-control');
  expect(htmlPreviewEvidenceFailures([proxy, hostile], 2)).not.toEqual([]);
  const both = classify([
    { type: 1, source: source(1), params: { host: '127.0.0.1:12345' } },
    { type: 1, source: source(2), params: { host: 'prefetch.html-preview-test.invalid:443' } },
  ]);
  expect(htmlPreviewEvidenceFailures([both], 1)).toEqual([]);
  expect(htmlPreviewEvidenceFailures([both], 2)).toContain('session-log-count');
});
