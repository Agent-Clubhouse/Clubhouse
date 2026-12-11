import { describe, expect, it } from 'vitest';
import {
  REMOTE_PTY_MAX_CELLS, REMOTE_PTY_MAX_COLS, REMOTE_PTY_MAX_ROWS, REMOTE_PTY_MAX_SIZE,
  capRemotePtySize, isSupportedRemotePtySize,
} from './terminal-geometry';

describe('remote terminal size limits', () => {
  it('are the agreed numbers', () => {
    expect([REMOTE_PTY_MAX_COLS, REMOTE_PTY_MAX_ROWS, REMOTE_PTY_MAX_CELLS]).toEqual([1000, 500, 250_000]);
    expect(REMOTE_PTY_MAX_SIZE).toEqual({ cols: 1000, rows: 500, cells: 250_000 });
    expect(Object.isFrozen(REMOTE_PTY_MAX_SIZE)).toBe(true);
  });

  it('accepts whole sizes within every limit, and nothing else', () => {
    for (const size of [{ cols: 1, rows: 1 }, { cols: 80, rows: 24 }, { cols: 1000, rows: 250 }, { cols: 500, rows: 500 }]) {
      expect(isSupportedRemotePtySize(size)).toBe(true);
    }
    for (const size of [
      { cols: 1001, rows: 1 }, { cols: 1, rows: 501 }, { cols: 1000, rows: 251 }, { cols: 501, rows: 500 },
      { cols: 0, rows: 24 }, { cols: 80, rows: 0 }, { cols: -1, rows: 24 }, { cols: 80.5, rows: 24 },
      { cols: Number.NaN, rows: 24 }, { cols: Number.POSITIVE_INFINITY, rows: 24 }, { cols: '80', rows: 24 },
    ]) {
      expect(isSupportedRemotePtySize(size as never)).toBe(false);
    }
    expect(isSupportedRemotePtySize(null)).toBe(false);
    expect(isSupportedRemotePtySize({ cols: 80 })).toBe(false);
  });

  it('leaves a size within the limits as it is', () => {
    expect(capRemotePtySize({ cols: 80, rows: 24 })).toEqual({ cols: 80, rows: 24 });
    expect(capRemotePtySize({ cols: 1000, rows: 250 })).toEqual({ cols: 1000, rows: 250 });
    expect(capRemotePtySize({ cols: 500, rows: 500 })).toEqual({ cols: 500, rows: 500 });
    expect(capRemotePtySize({ cols: 1, rows: 1 })).toEqual({ cols: 1, rows: 1 });
  });

  it('caps columns and rows at their limits, one above each', () => {
    expect(capRemotePtySize({ cols: 1001, rows: 24 })).toEqual({ cols: 1000, rows: 24 });
    expect(capRemotePtySize({ cols: 80, rows: 501 })).toEqual({ cols: 80, rows: 500 });
  });

  it('takes rows down to keep within the cell limit', () => {
    expect(capRemotePtySize({ cols: 1000, rows: 251 })).toEqual({ cols: 1000, rows: 250 });
    expect(capRemotePtySize({ cols: 501, rows: 500 })).toEqual({ cols: 501, rows: 499 });
    expect(capRemotePtySize({ cols: 5000, rows: 5000 })).toEqual({ cols: 1000, rows: 250 });
    expect(capRemotePtySize({ cols: 999, rows: 400 })).toEqual({ cols: 999, rows: 250 });
  });

  it('always gives a size the limits accept', () => {
    for (const cols of [1, 2, 499, 500, 501, 777, 999, 1000, 1001, 4000]) {
      for (const rows of [1, 2, 249, 250, 251, 499, 500, 501, 3000]) {
        const capped = capRemotePtySize({ cols, rows })!;
        expect(isSupportedRemotePtySize(capped)).toBe(true);
        expect(capped.cols).toBe(Math.min(cols, 1000));
        expect(capped.rows).toBeLessThanOrEqual(rows);
      }
    }
  });

  it('keeps within a smaller limit it is given, cell limit included', () => {
    expect(capRemotePtySize({ cols: 100, rows: 100 }, { cols: 50, rows: 40, cells: 1000 })).toEqual({ cols: 50, rows: 20 });
    expect(capRemotePtySize({ cols: 100, rows: 100 }, { cols: 50, rows: 40, cells: 10 })).toEqual({ cols: 10, rows: 1 });
  });

  it('gives no size for one that is not a whole, positive, finite pair', () => {
    for (const size of [
      { cols: 0, rows: 24 }, { cols: 80, rows: 0 }, { cols: -80, rows: 24 }, { cols: 80, rows: -1 },
      { cols: 80.5, rows: 24 }, { cols: 80, rows: 23.9 },
      { cols: Number.NaN, rows: 24 }, { cols: 80, rows: Number.NaN },
      { cols: Number.POSITIVE_INFINITY, rows: 24 }, { cols: 80, rows: Number.NEGATIVE_INFINITY },
    ]) {
      expect(capRemotePtySize(size)).toBeNull();
    }
  });
});
