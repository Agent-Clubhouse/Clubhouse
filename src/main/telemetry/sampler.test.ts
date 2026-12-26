import { ROOT_CONTEXT, SpanKind, TraceFlags, trace } from '@opentelemetry/api';
import { SamplingDecision, TraceIdRatioBasedSampler, type Sampler } from '@opentelemetry/sdk-trace-base';
import { describe, expect, it } from 'vitest';
import { SDK_ATTRIBUTE_KEYS } from '../../shared/telemetry/attributes';
import { FlowSampler } from './sampler';

// Only the final 32 bits vary. The SDK puts these on opposite sides of the 50% cutoff.
const lowId = '00000000000000000000000000000001';
const highId = '000000000000000000000000ffffffff';

function sample(sampler: Sampler, traceId: string, context = ROOT_CONTEXT) {
  return sampler.shouldSample(context, traceId, 'flow', SpanKind.SERVER, { input: 'span attribute' }, []);
}

describe('FlowSampler', () => {
  it('defaults to sampling every valid root at 100 percent', () => {
    const sampler = new FlowSampler();
    expect(SDK_ATTRIBUTE_KEYS.sampleRate).toBe('microsoft.sample_rate');
    expect(sampler.sampleRate).toBe(1);
    expect(sampler.toString()).toBe('FlowSampler{rate=1}');
    expect(sample(sampler, highId)).toStrictEqual({
      decision: SamplingDecision.RECORD_AND_SAMPLED,
      attributes: { 'microsoft.sample_rate': 100 },
    });
  });

  it.each([
    [0.0001, 0.01],
    [0.12345, 12.35],
    [0.5, 50],
    [1, 100],
  ])('reports rate %s as %s percent on sampled spans', (rate, percent) => {
    const sampler = new FlowSampler(rate);
    expect(sampler.toString()).toBe(`FlowSampler{rate=${rate}}`);
    expect(sample(sampler, lowId)).toStrictEqual({
      decision: SamplingDecision.RECORD_AND_SAMPLED,
      attributes: { [SDK_ATTRIBUTE_KEYS.sampleRate]: percent },
    });
  });

  it.each([0, -0.5, 1.01, NaN, Infinity])('samples at 100 percent but retains the configured rate %s', (rate) => {
    const sampler = new FlowSampler(rate);
    expect(sampler.sampleRate).toBe(rate);
    expect(sampler.toString()).toBe(`FlowSampler{rate=${rate}}`);
    expect(sample(sampler, highId)).toStrictEqual({
      decision: SamplingDecision.RECORD_AND_SAMPLED,
      attributes: { [SDK_ATTRIBUTE_KEYS.sampleRate]: 100 },
    });
  });

  it('follows the SDK root decision and adds the percentage only to sampled results', () => {
    const sampler = new FlowSampler(0.5);
    const root = new TraceIdRatioBasedSampler(0.5);
    const kept = sample(root, lowId);
    const dropped = sample(root, highId);
    expect(kept.decision).toBe(SamplingDecision.RECORD_AND_SAMPLED);
    expect(dropped.decision).toBe(SamplingDecision.NOT_RECORD);
    expect(sample(sampler, lowId)).toStrictEqual({
      ...kept,
      attributes: { ...kept.attributes, [SDK_ATTRIBUTE_KEYS.sampleRate]: 50 },
    });
    expect(sample(sampler, highId)).toStrictEqual(dropped);
  });

  it('rounds the reported percentage without rounding the root sampling threshold', () => {
    // This ID falls just outside 1/8 but inside 0.12501. Both rates display as 12.5%.
    const traceId = '00000000000000000000000020000000';
    expect(sample(new TraceIdRatioBasedSampler(0.125), traceId).decision).toBe(SamplingDecision.NOT_RECORD);
    expect(sample(new FlowSampler(0.12501), traceId)).toStrictEqual({
      decision: SamplingDecision.RECORD_AND_SAMPLED,
      attributes: { [SDK_ATTRIBUTE_KEYS.sampleRate]: 12.5 },
    });
  });

  it('honors a sampled remote parent even when the root would be dropped', () => {
    const context = trace.setSpanContext(ROOT_CONTEXT, {
      traceId: highId, spanId: '1234567890abcdef', traceFlags: TraceFlags.SAMPLED, isRemote: true,
    });
    expect(sample(new FlowSampler(0.5), highId, context)).toStrictEqual({
      decision: SamplingDecision.RECORD_AND_SAMPLED,
      attributes: { [SDK_ATTRIBUTE_KEYS.sampleRate]: 50 },
    });
  });

  it('honors an unsampled remote parent without stamping a rate on an otherwise sampled trace', () => {
    const context = trace.setSpanContext(ROOT_CONTEXT, {
      traceId: lowId, spanId: '1234567890abcdef', traceFlags: TraceFlags.NONE, isRemote: true,
    });
    expect(sample(new FlowSampler(0.5), lowId, context)).toStrictEqual({ decision: SamplingDecision.NOT_RECORD });
  });
});
