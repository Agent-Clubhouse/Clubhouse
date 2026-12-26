import { describe, expect, it } from 'vitest';
import { PREVIEW_CAPACITY, type PreviewItem, PreviewTee } from './preview-tee';

function item(time: number): PreviewItem {
  return { signal: 'logs', name: `event-${time}`, time, attributes: { sequence: time } };
}

describe('PreviewTee', () => {
  it('keeps the last 200 exports by default', () => {
    expect(PREVIEW_CAPACITY).toBe(200);
    const tee = new PreviewTee();
    const entries = Array.from({ length: 201 }, (_, i) => item(i));
    for (const entry of entries.slice(0, 200)) tee.push(entry);
    expect(tee.snapshot()).toEqual(entries.slice(0, 200));
    tee.push(entries[200]);
    expect(tee.snapshot()).toEqual(entries.slice(1));
  });

  it('returns independent arrays before and at capacity', () => {
    const tee = new PreviewTee(3);
    expect(tee.snapshot()).toEqual([]);
    tee.push(item(2));
    tee.push(item(1));
    const partial = tee.snapshot();
    expect(partial).toEqual([item(2), item(1)]);
    partial.pop();
    expect(tee.snapshot()).toEqual([item(2), item(1)]);

    tee.push(item(3));
    const full = tee.snapshot();
    full.reverse();
    expect(tee.snapshot()).toEqual([item(2), item(1), item(3)]);
  });

  it('lists the oldest remaining export first after every wrap', () => {
    const tee = new PreviewTee(3);
    const history: PreviewItem[] = [];
    for (let i = 0; i < 11; i++) {
      const entry = item(i);
      history.push(entry);
      tee.push(entry);
      expect(tee.snapshot()).toEqual(history.slice(-3));
    }
  });

  it('retains only the latest export with capacity one', () => {
    const tee = new PreviewTee(1);
    for (const entry of [item(1), item(2), item(3)]) {
      tee.push(entry);
      expect(tee.snapshot()).toEqual([entry]);
    }
  });

  it('refills in order after clearing a partially overwritten ring', () => {
    const tee = new PreviewTee(3);
    for (const i of [1, 2, 3, 4]) tee.push(item(i));
    tee.clear();
    expect(tee.snapshot()).toEqual([]);
    tee.push(item(5));
    expect(tee.snapshot()).toEqual([item(5)]);
    tee.push(item(6));
    tee.push(item(7));
    expect(tee.snapshot()).toEqual([item(5), item(6), item(7)]);
    tee.push(item(8));
    expect(tee.snapshot()).toEqual([item(6), item(7), item(8)]);
  });
});
