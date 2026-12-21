import { readFileSync } from 'node:fs';
import path from 'node:path';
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
    expect(isChatAgentBusy(undefined)).toBe(false);
    expect(isChatAgentBusy('unknown')).toBe(false);
  });
});

// Bind the exhaustive table to the production choices, without importing services
// (which would initialize Electron and unrelated delivery infrastructure).
it('keeps every migrated production decision bound to the intended predicate', () => {
  const sites: Array<readonly [string, string]> = [
    ['agent-runtime/checkpoint-tracker.ts', 'isChatAgentBusy(runtime.getState())'],
    ['actions/steps.ts', 'isChatAgentBusy(runtime.getState())'],
    ['actions/steps.ts', 'isChatAgentBusy(state)'],
    ['dispatcher/dispatcher-agent-cards-watch.ts', 'isChatAgentBusy(runtime.getState())'],
    ['clubhouse-mcp/tools/helper-delivery.ts', 'isChatAgentMidTurn(runtime.getState())'],
    ['clubhouse-mcp/tools/helper-delivery.ts', '!isChatAgentBusy(state)'],
    ['group-project-delivery.ts', 'isChatAgentMidTurn(runtime.getState())'],
    ['group-project-member-status.ts', 'isChatAgentMidTurn(state)'],
    ['restart-session-service.ts', 'isChatAgentMidTurn(runtime.getState())'],
    ['agent-runtime/chat-runtime.ts', 'isChatAgentMidTurn(this.state)'],
    ['clubhouse-mcp/tools/agent-lifecycle.ts', 'isChatAgentBusy(state)'],
    ['managed-agents/index.ts', 'isChatAgentBusy(runtime.getState())'],
    ['provider-quota.ts', '!isChatAgentBusy(state)'],
  ];
  for (const [file, decision] of sites) {
    expect(readFileSync(path.resolve(__dirname, '..', file), 'utf8'), file).toContain(decision);
  }
});
