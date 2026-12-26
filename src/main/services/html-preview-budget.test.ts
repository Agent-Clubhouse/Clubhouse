import { describe, expect, it } from 'vitest';
import { HTML_PREVIEW_LIMITS as LIMIT } from '../../shared/html-preview';
import { HtmlPreviewBudget, type HtmlPreviewSample } from './html-preview-budget';

const sample: HtmlPreviewSample = { pid: 42, ownerPid: 12, now: 1_000, cpuSeconds: 0, memoryKiB: 1024 };
const unavailable = 'HTML Preview resource limits are unavailable on this host.';
const cpuError = 'HTML Preview exceeded its CPU budget.';

describe('HtmlPreviewBudget renderer and resources', () => {
  it.each([0, -1, sample.ownerPid])('requires a separate renderer for pid %i', (pid) => {
    expect(new HtmlPreviewBudget().sample({ ...sample, pid })).toBe('HTML Preview could not establish a separate renderer process.');
  });

  it.each([undefined, NaN, Infinity, -Infinity, -1])('rejects CPU seconds of %s', (cpuSeconds) => {
    expect(new HtmlPreviewBudget().sample({ ...sample, cpuSeconds })).toBe(unavailable);
  });

  it.each([undefined, NaN, Infinity, -Infinity, 0, -1])('rejects memory in KiB of %s', (memoryKiB) => {
    expect(new HtmlPreviewBudget().sample({ ...sample, memoryKiB })).toBe(unavailable);
  });

  it('allows zero CPU and the memory limit, but rejects one KiB over', () => {
    const budget = new HtmlPreviewBudget();
    expect(budget.sample({ ...sample, memoryKiB: LIMIT.memoryKiB })).toBeUndefined();
    expect(budget.sample({ ...sample, memoryKiB: LIMIT.memoryKiB + 1 })).toBe('HTML Preview exceeded its memory budget.');
  });

  it('accepts the smallest positive renderer pid and memory reading', () => {
    expect(new HtmlPreviewBudget().sample({ ...sample, pid: 1, memoryKiB: 1 })).toBeUndefined();
  });
});

describe('HtmlPreviewBudget CPU accounting', () => {
  const limit = LIMIT.cpuSeconds;
  const windowMs = LIMIT.cpuWindowMs;

  it('charges the entire first reading even when it already exceeds the budget', () => {
    expect(new HtmlPreviewBudget().sample({ ...sample, cpuSeconds: limit + 0.001 })).toBe(cpuError);
  });

  it('adds only the increase for the same pid and allows exactly the budget', () => {
    const budget = new HtmlPreviewBudget();
    expect(budget.sample({ ...sample, cpuSeconds: limit / 4 })).toBeUndefined();
    expect(budget.sample({ ...sample, now: sample.now + 1, cpuSeconds: limit / 2 })).toBeUndefined();
    expect(budget.sample({ ...sample, now: sample.now + 2, cpuSeconds: limit })).toBeUndefined();
    expect(budget.sample({ ...sample, now: sample.now + 3, cpuSeconds: limit + 0.001 })).toBe(cpuError);
  });

  it('grants no credit for a falling counter and measures subsequent increases from the lower reading', () => {
    const budget = new HtmlPreviewBudget();
    expect(budget.sample({ ...sample, cpuSeconds: limit })).toBeUndefined();
    expect(budget.sample({ ...sample, now: sample.now + 1, cpuSeconds: 1 })).toBeUndefined();
    expect(budget.sample({ ...sample, now: sample.now + 2, cpuSeconds: 2 })).toBe(cpuError);
  });

  it('charges a replacement renderer in full while retaining recent usage', () => {
    const budget = new HtmlPreviewBudget();
    const replacement = { ...sample, pid: 43 };
    expect(budget.sample({ ...sample, cpuSeconds: limit - 1 })).toBeUndefined();
    expect(budget.sample({ ...replacement, now: sample.now + 1, cpuSeconds: 1 })).toBeUndefined();
    expect(budget.sample({ ...replacement, now: sample.now + 2, cpuSeconds: 2 })).toBe(cpuError);
  });

  it('retains the first charge one millisecond before the window boundary', () => {
    const budget = new HtmlPreviewBudget();
    expect(budget.sample({ ...sample, cpuSeconds: limit })).toBeUndefined();
    expect(budget.sample({ ...sample, now: sample.now + windowMs - 1, cpuSeconds: limit + 1 })).toBe(cpuError);
  });

  it('expires only the oldest charge at the window boundary, retaining newer deltas', () => {
    const budget = new HtmlPreviewBudget();
    const boundary = sample.now + windowMs;
    expect(budget.sample({ ...sample, cpuSeconds: limit / 2 })).toBeUndefined();
    expect(budget.sample({ ...sample, now: sample.now + 2, cpuSeconds: limit })).toBeUndefined();
    expect(budget.sample({ ...sample, now: boundary, cpuSeconds: 1.5 * limit })).toBeUndefined();
    expect(budget.sample({ ...sample, now: boundary + 1, cpuSeconds: 1.5 * limit + 1 })).toBe(cpuError);
  });

  it('keeps independent windows for previews running at the same time', () => {
    const first = new HtmlPreviewBudget();
    const second = new HtmlPreviewBudget();
    expect(first.sample({ ...sample, cpuSeconds: limit })).toBeUndefined();
    expect(second.sample({ ...sample, pid: 43, cpuSeconds: limit })).toBeUndefined();
    expect(first.sample({ ...sample, now: sample.now + 1, cpuSeconds: limit })).toBeUndefined();
  });
});
