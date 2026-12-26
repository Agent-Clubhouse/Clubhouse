import { describe, expect, it } from 'vitest';
import type { AgentCardView } from './dispatcher-agent-card';
import {
  ASKING_TEXT, NO_DESCRIPTION_TEXT, cardStatus, cardSummary, connectedSummary, dispatcherName,
} from './dispatcher-card-presentation';
import { DEFAULT_DISPATCHER_NAME, type DispatcherState } from './dispatcher-types';
import type { DurableAgentConfig } from './types';

describe('dispatcherName', () => {
  const config: DurableAgentConfig = {
    id: 'dispatcher', name: '  River  Song\t', color: 'blue', createdAt: '2026-01-01T00:00:00Z',
  };

  it('uses the working name before the Dispatcher has a saved config', () => {
    expect(dispatcherName(null)).toBe(DEFAULT_DISPATCHER_NAME);
    expect(dispatcherName(undefined)).toBe(DEFAULT_DISPATCHER_NAME);
    expect(dispatcherName({ config: null })).toBe(DEFAULT_DISPATCHER_NAME);
  });

  it('tolerates partial state missing the config or its name', () => {
    expect(dispatcherName({} as Pick<DispatcherState, 'config'>)).toBe(DEFAULT_DISPATCHER_NAME);
    expect(dispatcherName({ config: {} as DurableAgentConfig })).toBe(DEFAULT_DISPATCHER_NAME);
  });

  it('trims outer whitespace and falls back for an empty or blank name', () => {
    expect(dispatcherName({ config })).toBe('River  Song');
    expect(dispatcherName({ config: { ...config, name: '' } })).toBe(DEFAULT_DISPATCHER_NAME);
    expect(dispatcherName({ config: { ...config, name: ' \n\t ' } })).toBe(DEFAULT_DISPATCHER_NAME);
  });
});

describe('connectedSummary', () => {
  it.each([DEFAULT_DISPATCHER_NAME, DEFAULT_DISPATCHER_NAME.toLowerCase(), DEFAULT_DISPATCHER_NAME.toUpperCase()])(
    'avoids repeating the role for %s', name => {
      expect(connectedSummary(name)).toBe('connected');
    },
  );

  it('keeps the full custom name even when it contains the role', () => {
    const name = `Night ${DEFAULT_DISPATCHER_NAME}`;
    expect(connectedSummary(name)).toBe(`${name}, your ${DEFAULT_DISPATCHER_NAME.toLowerCase()}`);
  });
});

describe('cardStatus', () => {
  const ready: AgentCardView = { state: 'ready', card: { purpose: 'Review changes' } };
  const asking: AgentCardView = { state: 'asking', card: null };
  const none: AgentCardView = { state: 'none', card: null, waitingToAsk: true };

  it('gives the off switch priority over a card or a pending switch change', () => {
    expect(cardStatus(false, ready, false)).toBe('off');
    expect(cardStatus(false, ready, true)).toBe('off');
    expect(cardStatus(false, asking, true)).toBe('off');
    expect(cardStatus(false, null, true)).toBe('off');
  });

  it('shows a ready card even while turning on', () => {
    expect(cardStatus(true, ready, false)).toBe('ready');
    expect(cardStatus(true, ready, true)).toBe('ready');
  });

  it('shows asking for an open question or while turning on without a ready card', () => {
    expect(cardStatus(true, asking, false)).toBe('asking');
    expect(cardStatus(true, asking, true)).toBe('asking');
    expect(cardStatus(true, none, true)).toBe('asking');
    expect(cardStatus(true, null, true)).toBe('asking');
  });

  it('shows none for an absent card or a question still waiting to be sent', () => {
    expect(cardStatus(true, null, false)).toBe('none');
    expect(cardStatus(true, none, false)).toBe('none');
  });
});

describe('cardSummary', () => {
  it('uses the shared status wording until ready', () => {
    expect(ASKING_TEXT).toBe('Asking what it does…');
    expect(NO_DESCRIPTION_TEXT).toBe('No description yet');
    expect(cardSummary('off', 'River')).toBe('not connected');
    expect(cardSummary('asking', 'River')).toBe(ASKING_TEXT);
    expect(cardSummary('none', 'River')).toBe(NO_DESCRIPTION_TEXT);
  });

  it('uses the connection summary once ready', () => {
    expect(cardSummary('ready', DEFAULT_DISPATCHER_NAME)).toBe('connected');
    expect(cardSummary('ready', 'River')).toBe(`River, your ${DEFAULT_DISPATCHER_NAME.toLowerCase()}`);
  });
});
