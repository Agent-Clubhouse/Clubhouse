import { describe, expect, it } from 'vitest';
import { judgeSnapshot } from './group-project-copies';

const A = 'a'.repeat(32), B = 'b'.repeat(32);

describe('judgeSnapshot', () => {
  it.each([
    ['a first copy', { seq: 0 }, { seq: 7, boardIncarnation: A }, 'next'],
    ['a first copy from a host that names no board yet', { seq: 0 }, { seq: 7 }, 'next'],
    ['the board of a copy that knew no identity yet', { seq: 5 }, { seq: 5, boardIncarnation: A }, 'next'],
    ['newer changes', { seq: 5, boardIncarnation: A }, { seq: 6, boardIncarnation: A }, 'next'],
    ['the same state again', { seq: 5, boardIncarnation: A }, { seq: 5, boardIncarnation: A }, 'next'],
    ['a cleared board', { seq: 5, boardIncarnation: A }, { seq: 6, boardIncarnation: B }, 'cleared'],
    ['a cleared board, for a copy that asked for everything again', { seq: 0, boardIncarnation: A }, { seq: 1, boardIncarnation: B }, 'cleared'],
    ['an older state of the same board', { seq: 5, boardIncarnation: A }, { seq: 4, boardIncarnation: A }, 'older'],
    ['an older state, for a copy that knew no identity', { seq: 5 }, { seq: 4, boardIncarnation: A }, 'older'],
    ['an older state of another board', { seq: 5, boardIncarnation: A }, { seq: 4, boardIncarnation: B }, 'older'],
    ['another board with the same number', { seq: 5, boardIncarnation: A }, { seq: 5, boardIncarnation: B }, 'other_board'],
    ['another board, before anything was numbered', { seq: 0, boardIncarnation: A }, { seq: 0, boardIncarnation: B }, 'other_board'],
    ['a board without the identity the copy knows', { seq: 5, boardIncarnation: A }, { seq: 6 }, 'no_identity'],
    ['an older state without that identity', { seq: 5, boardIncarnation: A }, { seq: 4 }, 'no_identity'],
  ] as const)('%s', (_what, held, snapshot, verdict) => {
    expect(judgeSnapshot(held, snapshot)).toBe(verdict);
  });
});
