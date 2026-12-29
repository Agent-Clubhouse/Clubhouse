import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KnownAgent } from './app-event-sources';
import {
  clearHelperSpawning,
  hasActiveHelpers,
  isHelperSpawning,
  isRunByAnotherAgent,
  markHelperSpawning,
  resetHelperSpawning,
} from './helper-activity';

const { knownAgents, getAgentRuntime } = vi.hoisted(() => ({
  knownAgents: vi.fn<() => ReadonlyMap<string, KnownAgent>>(),
  getAgentRuntime: vi.fn<(id: string) => { isRunning(): boolean } | undefined>(),
}));
vi.mock('./app-event-sources', () => ({ knownAgents }));
vi.mock('./agent-runtime/registry', () => ({ getAgentRuntime }));

beforeEach(() => {
  knownAgents.mockReturnValue(new Map());
});
afterEach(resetHelperSpawning);

describe('helper spawning', () => {
  it('tracks each helper and clears only that helper from its parent', () => {
    markHelperSpawning('one', 'parent');
    markHelperSpawning('two', 'other');
    expect(isHelperSpawning('one')).toBe(true);
    expect(isHelperSpawning('parent')).toBe(false);
    expect(hasActiveHelpers('parent')).toBe(true);
    expect(hasActiveHelpers('other')).toBe(true);
    clearHelperSpawning('one');
    expect(isHelperSpawning('one')).toBe(false);
    expect(hasActiveHelpers('parent')).toBe(false);
    expect(isHelperSpawning('two')).toBe(true);
  });

  it('uses the latest parent when a helper is marked again', () => {
    markHelperSpawning('one', 'first');
    markHelperSpawning('one', 'second');
    expect(hasActiveHelpers('first')).toBe(false);
    expect(hasActiveHelpers('second')).toBe(true);
  });

  it('resets every pending spawn', () => {
    markHelperSpawning('one', 'parent');
    markHelperSpawning('two', 'parent');
    resetHelperSpawning();
    expect(hasActiveHelpers('parent')).toBe(false);
  });
});

describe('hasActiveHelpers', () => {
  const helper = { projectPath: '/project', parentAgentId: 'parent' };

  it('checks beyond stopped helpers for a running durable helper of this parent', () => {
    markHelperSpawning('starting', 'unrelated');
    knownAgents.mockReturnValue(new Map([['stopped', helper], ['running', helper]]));
    getAgentRuntime.mockImplementation((id) => ({ isRunning: () => id === 'running' }));
    expect(hasActiveHelpers('parent')).toBe(true);
    expect(hasActiveHelpers('other')).toBe(false);
  });

  it('ignores quick agents, missing runtimes and stopped helpers', () => {
    knownAgents.mockReturnValue(new Map<string, KnownAgent>([
      ['quick', { ...helper, quick: true }],
      ['missing', helper],
      ['stopped', helper],
    ]));
    getAgentRuntime.mockImplementation((id) => id === 'missing' ? undefined : { isRunning: () => id === 'quick' });
    expect(hasActiveHelpers('parent')).toBe(false);
  });
});

describe('isRunByAnotherAgent', () => {
  it('uses the live parent even when a saved association is missing or stale', () => {
    const agents = new Map<string, KnownAgent>();
    knownAgents.mockReturnValue(agents);
    agents.set('one', { projectPath: '/project', parentAgentId: 'parent' });
    expect(isRunByAnotherAgent('one', undefined)).toBe(true);
    agents.set('one', { projectPath: '/project' });
    expect(isRunByAnotherAgent('one', 'parent')).toBe(false);
  });

  it('falls back to the saved parent while the agent is unknown', () => {
    knownAgents.mockReturnValue(new Map([['unrelated', { projectPath: '/project' }]]));
    expect(isRunByAnotherAgent('new', 'parent')).toBe(true);
    expect(isRunByAnotherAgent('new', '')).toBe(false);
    expect(isRunByAnotherAgent('new', undefined)).toBe(false);
  });
});
