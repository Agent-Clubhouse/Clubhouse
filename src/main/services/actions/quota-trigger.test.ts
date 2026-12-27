import { describe, expect, it } from 'vitest';
import type { QuotaTrigger } from '../../../shared/actions';
import type { QuotaWindow } from '../../../shared/helper-routing';
import { evaluateQuotaTrigger } from './quota-trigger';

const now = 1_800_000_000_000;
const staleMs = 15 * 60_000;
const trigger: QuotaTrigger = { kind: 'quota', provider: 'claude-code', windowKey: 'fiveHour', thresholdPercent: 90 };
const reading = (resetsAt: number | undefined, usedPercent = 95): QuotaWindow => ({ name: '5h', usedPercent, asOf: now - 1_000, resetsAt });

describe('quota trigger windows', () => {
  it.each([now - 1, now])('does not fire a new Action on a fresh reading of a window that already reset (%i)', (resetsAt) => {
    expect(evaluateQuotaTrigger(trigger, [reading(resetsAt)], undefined, now, staleMs)).toEqual({
      fire: false, detail: 'No fresh cached quota for claude-code fiveHour.',
    });
  });

  it.each([now + 1, undefined])('fires on a window that has not reset, or has no known reset (%s)', (resetsAt) => {
    expect(evaluateQuotaTrigger(trigger, [reading(now - 1, 10), reading(resetsAt)], undefined, now, staleMs)).toMatchObject({ fire: true });
  });
});
