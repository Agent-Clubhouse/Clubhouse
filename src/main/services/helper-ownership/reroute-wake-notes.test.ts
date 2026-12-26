import { afterEach, describe, expect, it } from 'vitest';
import {
  _clearRerouteNotesForTesting, endRerouteOnSleep, forgetRerouteOnWake, markRerouteAwake,
  noteRerouteOnWake, REROUTE_PROMPT_WINDOW_MS, rerouteOnWake,
} from './reroute-wake-notes';

const move = { from: 'claude', to: 'codex', decidedAt: '2026-01-01T00:00:00Z', at: 1000 };

afterEach(_clearRerouteNotesForTesting);

describe('Smart routing wake notes', () => {
  it('attributes prompts for thirty minutes', () => {
    expect(REROUTE_PROMPT_WINDOW_MS).toBe(1_800_000);
  });

  it.each([{ from: '' }, { to: '' }, { to: move.from }])('ignores invalid moves with %j', fields => {
    noteRerouteOnWake('helper', move);
    noteRerouteOnWake('helper', { ...move, ...fields });
    noteRerouteOnWake('new', { ...move, ...fields });
    expect(rerouteOnWake('helper')).toStrictEqual(move);
    expect(rerouteOnWake('new')).toBeUndefined();
  });

  it('copies the routing decision before its caller can change it', () => {
    const input = { ...move };
    noteRerouteOnWake('helper', input);
    input.to = 'copilot';
    expect(rerouteOnWake('helper')).toStrictEqual(move);
  });

  it('survives the old run sleeping and expires when the rerouted run sleeps', () => {
    noteRerouteOnWake('helper', move);
    noteRerouteOnWake('other', move);
    endRerouteOnSleep('helper');
    expect(rerouteOnWake('helper')).toStrictEqual(move);
    markRerouteAwake('helper');
    expect(rerouteOnWake('helper')).toStrictEqual({ ...move, awake: true });
    endRerouteOnSleep('helper');
    expect(rerouteOnWake('helper')).toBeUndefined();
    expect(rerouteOnWake('other')).toStrictEqual(move);
  });

  it('replaces an awake decision with a new pending move', () => {
    noteRerouteOnWake('helper', move);
    markRerouteAwake('helper');
    const next = { from: move.to, to: 'copilot', decidedAt: '2026-01-02T00:00:00Z', at: 2000 };
    noteRerouteOnWake('helper', next);
    endRerouteOnSleep('helper');
    expect(rerouteOnWake('helper')).toStrictEqual(next);
  });

  it('ignores wake and sleep events for helpers without a note', () => {
    expect(() => markRerouteAwake('unknown')).not.toThrow();
    expect(() => endRerouteOnSleep('unknown')).not.toThrow();
    expect(rerouteOnWake('unknown')).toBeUndefined();
  });

  it('forgets pending and awake helpers independently', () => {
    noteRerouteOnWake('pending', move);
    noteRerouteOnWake('awake', move);
    markRerouteAwake('awake');
    forgetRerouteOnWake('pending');
    expect(rerouteOnWake('pending')).toBeUndefined();
    expect(rerouteOnWake('awake')).toStrictEqual({ ...move, awake: true });
    forgetRerouteOnWake('awake');
    expect(rerouteOnWake('awake')).toBeUndefined();
  });

  it('clears all helpers between tests', () => {
    noteRerouteOnWake('one', move);
    noteRerouteOnWake('two', move);
    _clearRerouteNotesForTesting();
    expect(rerouteOnWake('one')).toBeUndefined();
    expect(rerouteOnWake('two')).toBeUndefined();
  });
});
