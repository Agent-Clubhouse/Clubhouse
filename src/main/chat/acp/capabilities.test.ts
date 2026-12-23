import { describe, expect, it } from 'vitest';
import { acpChatCapabilities, negotiate, type AcpSessionFacts } from './capabilities';

const NO_FACTS: AcpSessionFacts = { configOptions: [], commands: false, usage: false };

describe('ACP capabilities', () => {
  it('reads omitted and null session capabilities as not advertised, {} as advertised', () => {
    const n = negotiate({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: null, close: {} } } });
    expect([n.resume, n.close, n.loadSession]).toEqual([false, true, false]);
  });

  it('offers questions only when the provider claims them', () => {
    const n = negotiate({ protocolVersion: 1 });
    expect(acpChatCapabilities(n, NO_FACTS, {}).questions).toBe(false);
    expect(acpChatCapabilities(n, NO_FACTS, { questions: true }).questions).toBe(true);
  });

  it('keeps mandatory protocol features and the login baseline regardless of advertised bits', () => {
    const caps = acpChatCapabilities(negotiate({ protocolVersion: 1, authMethods: [] }), NO_FACTS);
    expect(caps).toMatchObject({ interrupt: true, steer: false, queue: 'client', resume: 'none', images: false, login: 'terminal', liveLevels: [] });
  });
});
