import { describe, expect, it } from 'vitest';
import type { ChatSessionState } from '../../../shared/chat';
import { BUSY_STATES, isChatAgentBusy, isChatAgentMidTurn } from './chat-busy';

// Record forces additions to the union to extend this parent-behavior table.
const parent: Record<ChatSessionState, readonly [boolean, boolean]> = {
  starting: [true, false], idle: [false, false], running: [true, true],
  waiting_permission: [true, true], waiting_input: [true, true],
  sleeping: [false, false], error: [false, false],
};
const busySites = ['checkpoint operations', 'action delivery', 'action idle wait',
  'card delivery', 'helper batch flush guard', 'agent lifecycle', 'managed agent activity', 'provider quota'];
const midTurnSites = ['helper batch admission', 'group delivery', 'member observation',
  'restart work observation', 'chat runtime queue admission'];
describe('unchanged busy decisions from 3a5859ccd5424871c8a8ede1e0dd43a4ef363aba', () => {
  for (const state of Object.keys(parent) as ChatSessionState[]) {
    it(state, () => {
      const [busy, midTurn] = parent[state];
      expect(BUSY_STATES.has(state)).toBe(busy);
      for (const site of busySites) expect(isChatAgentBusy(state), site).toBe(busy);
      for (const site of midTurnSites) expect(isChatAgentMidTurn(state), site).toBe(midTurn);
    });
  }
  it('unknown and missing terminal observations do not prove activity', () => {
    for (const state of [undefined, 'unknown'] as const) {
      expect(isChatAgentBusy(state)).toBe(false);
      expect(isChatAgentMidTurn(state)).toBe(false);
    }
    // @ts-expect-error Null is outside the typed contract; malformed observations still fail closed.
    expect(isChatAgentBusy(null)).toBe(false);
    // @ts-expect-error Null is outside the typed contract; malformed observations still fail closed.
    expect(isChatAgentMidTurn(null)).toBe(false);
  });
});
