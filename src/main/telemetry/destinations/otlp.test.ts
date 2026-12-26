import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as http from 'node:http';
import * as https from 'node:https';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { AggregationTemporalityPreference, OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-http';
import {
  createAgentFactory, createOtlpExporters, createOtlpExportersWith, pinnedLoopbackLookup, signalUrl,
} from './otlp';

// Inspect the options at the SDK boundary, without exporting any telemetry.
vi.mock('@opentelemetry/exporter-trace-otlp-http', () => ({ OTLPTraceExporter: vi.fn(class {}) }));
vi.mock('@opentelemetry/exporter-logs-otlp-http', () => ({ OTLPLogExporter: vi.fn(class {}) }));
vi.mock('@opentelemetry/exporter-metrics-otlp-http', async importOriginal => ({
  ...await importOriginal<typeof import('@opentelemetry/exporter-metrics-otlp-http')>(),
  OTLPMetricExporter: vi.fn(class {}),
}));

const agents: http.Agent[] = [];
function track<T extends http.Agent>(agent: T): T {
  agents.push(agent);
  return agent;
}

// A protocol mix-up must never reach a real socket.
beforeEach(() => {
  vi.spyOn(https.Agent.prototype, 'createConnection').mockReturnValue(undefined);
});

afterEach(() => {
  for (const agent of agents.splice(0)) agent.destroy();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('pinnedLoopbackLookup', () => {
  it('answers the callback-only overload asynchronously with IPv4', async () => {
    const done = vi.fn();
    pinnedLoopbackLookup('LOCALHOST', done);
    expect(done).not.toHaveBeenCalled();
    await setImmediate();
    expect(done).toHaveBeenCalledExactlyOnceWith(null, '127.0.0.1', 4);
  });

  it('handles literal addresses, bracketed IPv6 and both IPv6 family spellings', async () => {
    const v4 = vi.fn();
    const v6 = vi.fn();
    const all = vi.fn();
    pinnedLoopbackLookup('127.0.0.1', { all: true }, v4);
    pinnedLoopbackLookup('[::1]', { family: 6 }, v6);
    pinnedLoopbackLookup('::1', { family: 'IPv6', all: true }, all);
    await setImmediate();
    expect(v4).toHaveBeenCalledExactlyOnceWith(null, [{ address: '127.0.0.1', family: 4 }]);
    expect(v6).toHaveBeenCalledExactlyOnceWith(null, '::1', 6);
    expect(all).toHaveBeenCalledExactlyOnceWith(null, [{ address: '::1', family: 6 }]);
  });

  it.each([
    ['localhost.example', false], ['127.0.0.2', true], ['::2', false],
  ] as const)('refuses %s without returning an address', async (host, all) => {
    const done = vi.fn();
    pinnedLoopbackLookup(host, { all }, done);
    expect(done).not.toHaveBeenCalled();
    await setImmediate();
    expect(done).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: 'ENOTFOUND' }), all ? [] : '');
  });
});

describe('createAgentFactory', () => {
  it('pins only plaintext requests and enables keepalive for both protocols', () => {
    const factory = createAgentFactory();
    const plain = track(factory('http:'));
    const secure = track(factory('https:'));
    expect(plain).toMatchObject({ protocol: 'http:', options: { keepAlive: true, lookup: pinnedLoopbackLookup } });
    expect(secure).toBeInstanceOf(https.Agent);
    expect(secure).toMatchObject({ options: { keepAlive: true } });
    expect(secure).not.toHaveProperty('options.lookup');
  });

  it('checks reservations on every connection and reports only the blocked port', async () => {
    const base = vi.spyOn(http.Agent.prototype, 'createConnection').mockReturnValue(undefined);
    let ports: number[] = [];
    const agent = track(createAgentFactory(() => ports)('http:'));
    ports = [1234, 4318];
    const done = vi.fn();
    const request = { port: '4318', headers: { authorization: 'private-token' } };
    expect(agent.createConnection(request, done)).toBeUndefined();
    expect(done).not.toHaveBeenCalled();
    await setImmediate();
    expect(done).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: expect.stringContaining('4318') }));
    expect(done.mock.calls[0][0].message).not.toContain('private-token');
    expect(base).not.toHaveBeenCalled();
    ports = [];
    const retry = vi.fn();
    agent.createConnection(request, retry);
    expect(base).toHaveBeenCalledExactlyOnceWith(request, retry);
  });

  it.each([
    { reason: 'no reservation list', port: 4318, reserved: undefined },
    { reason: 'zero is a placeholder', port: 0, reserved: () => [0, 1234] },
    { reason: 'different port reserved', port: 4318, reserved: () => [1234] },
  ])('delegates with original options, callback and socket ($reason)', ({ port, reserved }) => {
    const socket = new PassThrough();
    try {
      const base = vi.spyOn(http.Agent.prototype, 'createConnection').mockReturnValue(socket);
      const agent = track(createAgentFactory(reserved)('http:'));
      const opts = { host: 'localhost', port };
      const done = vi.fn();
      expect(agent.createConnection(opts, done)).toBe(socket);
      expect(base).toHaveBeenCalledExactlyOnceWith(opts, done);
    } finally {
      socket.destroy();
    }
  });
});

describe('OTLP exporters', () => {
  it('preserves base paths and removes only trailing slashes', () => {
    expect(signalUrl('https://collector.example/a//b///', 'logs')).toBe('https://collector.example/a//b/v1/logs');
    expect(signalUrl('http://localhost:4318', 'traces')).toBe('http://localhost:4318/v1/traces');
  });

  it('snapshots headers and creates all three exporters with cumulative metrics by default', () => {
    const headers = { authorization: 'test-token' };
    const exporters = createOtlpExporters({ endpoint: 'https://collector.example/base/', headers });
    headers.authorization = 'changed';
    expect(exporters.spanExporter).toBeInstanceOf(OTLPTraceExporter);
    expect(exporters.metricExporter).toBeInstanceOf(OTLPMetricExporter);
    expect(exporters.logExporter).toBeInstanceOf(OTLPLogExporter);
    const common = { headers: { authorization: 'test-token' }, httpAgentOptions: expect.any(Function) };
    expect(OTLPTraceExporter).toHaveBeenCalledExactlyOnceWith({ ...common, url: 'https://collector.example/base/v1/traces' });
    expect(OTLPMetricExporter).toHaveBeenCalledExactlyOnceWith({
      ...common, url: 'https://collector.example/base/v1/metrics',
      temporalityPreference: AggregationTemporalityPreference.CUMULATIVE,
    });
    expect(OTLPLogExporter).toHaveBeenCalledExactlyOnceWith({ ...common, url: 'https://collector.example/base/v1/logs' });
  });

  it('carries delta, empty headers and live port protection to every signal', async () => {
    const base = vi.spyOn(http.Agent.prototype, 'createConnection').mockReturnValue(undefined);
    let ports: number[] = [];
    createOtlpExporters({ endpoint: 'http://localhost:1', temporality: 'delta', reservedPorts: () => ports });
    const metrics = vi.mocked(OTLPMetricExporter).mock.calls[0][0];
    expect(metrics.temporalityPreference).toBe(AggregationTemporalityPreference.DELTA);
    ports = [1];
    for (const options of [
      vi.mocked(OTLPTraceExporter).mock.calls[0][0], metrics, vi.mocked(OTLPLogExporter).mock.calls[0][0],
    ]) {
      expect(options.headers).toStrictEqual({});
      const factory = options.httpAgentOptions;
      if (typeof factory !== 'function') throw new Error('Missing HTTP agent factory');
      const agent = track(await factory('http:'));
      const done = vi.fn();
      agent.createConnection({ port: 1 }, done);
      await setImmediate();
      expect(done).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: expect.stringContaining('port 1') }));
    }
    expect(base).not.toHaveBeenCalled();
  });

  it('passes through per-signal URLs and lazy headers without fetching credentials', () => {
    const headers = { traces: vi.fn(), metrics: vi.fn(), logs: vi.fn() };
    createOtlpExportersWith({
      options: signal => ({ url: 'https://adapter.example/' + signal, headers: headers[signal] }),
      temporality: 'delta',
    });
    const options = { httpAgentOptions: expect.any(Function) };
    expect(OTLPTraceExporter).toHaveBeenCalledWith({ ...options, url: 'https://adapter.example/traces', headers: headers.traces });
    expect(OTLPMetricExporter).toHaveBeenCalledWith({
      ...options, url: 'https://adapter.example/metrics', headers: headers.metrics,
      temporalityPreference: AggregationTemporalityPreference.DELTA,
    });
    expect(OTLPLogExporter).toHaveBeenCalledWith({ ...options, url: 'https://adapter.example/logs', headers: headers.logs });
    for (const getHeaders of Object.values(headers)) expect(getHeaders).not.toHaveBeenCalled();
  });
});
