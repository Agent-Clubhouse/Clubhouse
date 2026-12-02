import { expect, it, vi } from 'vitest';
import { createAnnexAgentAppDefaultsRead } from './annex-agent-app-defaults-host';
import { captureAgentAppDefaults } from './remote-agent-app-defaults-source';
import { sendPrivateJson } from './annex-private-read';
it('checks authority before capture and never invents defaults for an unavailable source', () => {
  const capture = vi.fn(() => ({ current: () => false, snapshot: () => ({ version: 1 as const, state: 'unavailable' as const, reason: 'unreadable' as const }) }));
  const read = createAnnexAgentAppDefaultsRead(capture);
  expect(() => read(() => { throw new Error('retired'); })).toThrow('retired'); expect(capture).not.toHaveBeenCalled();
  const answer = read(() => {}); expect(answer.data).toEqual({ version: 1, state: 'unavailable', reason: 'unreadable' }); expect(answer.assertRecoveryCurrent).not.toThrow();
});
it('carries the recorded source witness through serialization to the final direct write', () => {
  const data = captureAgentAppDefaults().snapshot(); expect(data.state).toBe('recorded');
  let live = true;
  const answer = createAnnexAgentAppDefaultsRead(() => ({ current: () => live, snapshot: () => data }))(() => {});
  const response = { destroyed: false, statusCode: 0, setHeader: vi.fn(() => { live = false; }), end: vi.fn() };
  expect(sendPrivateJson(response, 200, answer.data, answer.assertRecoveryCurrent)).toBe(false);
  expect(response.end).toHaveBeenCalledExactlyOnceWith('{"error":"authorization_revoked"}');
});
