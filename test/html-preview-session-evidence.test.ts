import { expect, it } from 'vitest';
import { htmlPreviewSessionEvidenceFailures, type HtmlPreviewSessionCounters } from '../e2e/html-preview-session-evidence';
import { classifyHtmlPreviewNetlog } from '../e2e/html-preview-netlog';
const observed = (): HtmlPreviewSessionCounters => ({
  fixedProxy: true, proxyChecks: 1, unknownPolicy: 0, documents: 2, proxyDocuments: 1, protocolDocuments: 1,
  defaultExternalAllowed: 0, defaultProtocolSuccess: 0,
  nativeProbeDenied: 1, nativeProbeAllowed: 0, nativeProbeRejected: 1,
  defaultProxyRequestAttempts: 1, defaultProxyConnectAttempts: 1, defaultProxyEstablishedTunnels: 0,
  defaultProxyEgressLookups: 0, defaultProxyEgressRequests: 0, defaultProxyEgressConnects: 0,
  defaultProxyProbesDenied: 2, defaultProxyProbeFailures: 0, remoteProxyRequestAttempts: 0, remoteProxyConnectAttempts: 0, remoteProxyEstablishedTunnels: 0,
  defaultLookups: 0, defaultRequests: 0, defaultConnects: 0,
  remoteLookups: 1, remoteRequests: 1, remoteConnects: 1,
});
it('requires real session observations rather than accepting no traffic as proof', () => {
  expect(htmlPreviewSessionEvidenceFailures([])).toContain('no-preview-session-observations');
  const row = { ...observed(), documents: 0, nativeProbeDenied: 0, nativeProbeRejected: 0 };
  expect(htmlPreviewSessionEvidenceFailures([row])).toEqual(['0:no-owned-document', '0:no-native-cancellation-control']);
});
it.each(['unknownPolicy', 'defaultExternalAllowed', 'defaultProtocolSuccess', 'nativeProbeAllowed', 'defaultProxyProbeFailures', 'defaultProxyEstablishedTunnels', 'defaultProxyEgressLookups', 'defaultProxyEgressRequests', 'defaultProxyEgressConnects', 'defaultLookups', 'defaultRequests', 'defaultConnects'] as const)(
  'rejects even one %s event in a preview session', (key) => {
    expect(htmlPreviewSessionEvidenceFailures([{ ...observed(), [key]: 1 }])).toContain(`0:${key}`);
    expect(htmlPreviewSessionEvidenceFailures([{ ...observed(), [key]: undefined }])).toContain(`0:${key}`);
  },
);
it('fails a rejection-only control when no native policy cancellation was observed', () => {
  expect(htmlPreviewSessionEvidenceFailures([{ ...observed(), nativeProbeDenied: 0 }])).toContain('0:no-native-cancellation-control');
});
it('requires native/protocol coverage separately for every observed session', () => {
  expect(htmlPreviewSessionEvidenceFailures([observed(), { ...observed(), documents: 0 }])).toContain('1:no-owned-document');
  expect(htmlPreviewSessionEvidenceFailures([observed(), { ...observed(), fixedProxy: false }])).toContain('1:proxy-not-verified');
  expect(htmlPreviewSessionEvidenceFailures([observed(), observed()])).toEqual([]);
});
it('requires document observations from both transports even when egress counters pass', () => {
  expect(htmlPreviewSessionEvidenceFailures([{ ...observed(), proxyDocuments: 0 }])).toContain('no-native-proxy-document');
  expect(htmlPreviewSessionEvidenceFailures([{ ...observed(), protocolDocuments: 0 }])).toContain('no-protocol-document');
});
it.each(['remoteLookups', 'remoteRequests', 'remoteConnects'] as const)(
  'does not accept a disconnected %s hook as a zero-egress proof', (key) => {
    expect(htmlPreviewSessionEvidenceFailures([{ ...observed(), [key]: 0 }])).toContain(`no-positive-broker-control:${key}`);
  },
);
it('distinguishes browser-wide background activity from executed fixture DNS evidence', () => {
  const source = (id: number) => ({ id, type: 10 });
  const log = classifyHtmlPreviewNetlog({ constants: { logEventTypes: {
    HOST_RESOLVER_MANAGER_REQUEST: 1, HOST_RESOLVER_SYSTEM_TASK: 2, DNS_TRANSACTION: 3,
  } }, events: [
    { type: 1, source: source(1), params: { host: 'wpad' } },
    { type: 2, source: source(1) },
    { type: 3, source: source(2) },
  ] });
  expect(log.unattributedDnsTasks).toBe(2);
  expect(log.dnsTransactions).toBe(1);
  expect(log.fixtureDnsTransactions).toBe(0);
  expect(log.hostileDnsTasks).toBe(0);
  expect(htmlPreviewSessionEvidenceFailures([observed()])).toEqual([]);
});
it('still counts DNS and OS resolver tasks linked to an executed hostile fixture', () => {
  const source = { id: 1, type: 10 };
  const log = classifyHtmlPreviewNetlog({ constants: { logEventTypes: {
    HOST_RESOLVER_MANAGER_REQUEST: 1, HOST_RESOLVER_SYSTEM_TASK: 2, DNS_TRANSACTION: 3,
  } }, events: [
    { type: 1, source, params: { host: 'dynamic-dns-prefetch.html-preview-test.invalid' } },
    { type: 2, source }, { type: 3, source },
  ] });
  expect(log.fixtureDnsTransactions).toBe(1);
  expect(log.hostileDnsTasks).toBe(2);
});

it('rejects a route flag without an actual proxy verification', () => {
  expect(htmlPreviewSessionEvidenceFailures([{ ...observed(), proxyChecks: 0 }])).toContain('0:proxy-not-verified');
});

it('rejects a disconnected default proxy hook despite all zero egress counters', () => {
  expect(htmlPreviewSessionEvidenceFailures([{ ...observed(), defaultProxyRequestAttempts: 0, defaultProxyConnectAttempts: 0 }])).toContain('no-default-proxy-attempt-control');
  expect(htmlPreviewSessionEvidenceFailures([{ ...observed(), defaultProxyProbesDenied: 0 }])).toContain('no-default-proxy-attempt-control');
});
