import { expect, it, vi } from 'vitest';
import { sendPrivateJson } from './annex-private-read';
const sink = () => ({ destroyed: false, statusCode: 0, setHeader: vi.fn(), end: vi.fn() });

it('checks after serialization and invokes the direct body write in the same turn', async () => {
  const response = sink(); let serialized = false, live = true;
  response.end.mockImplementation(() => { expect(serialized).toBe(true); expect(live).toBe(true); });
  const assertion = vi.fn(() => { expect(serialized).toBe(true); queueMicrotask(() => { live = false; }); });
  expect(sendPrivateJson(response, 200, { toJSON() { serialized = true; return { text: 'original private file' }; } }, assertion)).toBe(true);
  expect(response.end).toHaveBeenCalledExactlyOnceWith('{"text":"original private file"}');
  await Promise.resolve(); expect(live).toBe(false);
});
it('publishes only a bounded refusal if the final assertion fails', () => {
  const response = sink();
  expect(sendPrivateJson(response, 200, { text: 'never disclosed' }, () => { throw new Error('private failure details'); })).toBe(false);
  expect(response.statusCode).toBe(403); expect(response.end).toHaveBeenCalledExactlyOnceWith('{"error":"authorization_revoked"}');
  expect(JSON.stringify(response.end.mock.calls)).not.toContain('never disclosed');
  expect(JSON.stringify(response.end.mock.calls)).not.toContain('private failure details');
});
it('does not write or retain work for an already destroyed response', () => {
  const response = { ...sink(), destroyed: true }, assertion = vi.fn();
  expect(sendPrivateJson(response, 200, { text: 'not written' }, assertion)).toBe(false);
  expect(assertion).not.toHaveBeenCalled(); expect(response.end).not.toHaveBeenCalled();
});
it('checks after header preparation too, without committing headers via writeHead', () => {
  const response = sink(); let live = true;
  response.setHeader.mockImplementation(() => { live = false; });
  expect(sendPrivateJson(response, 200, { text: 'not written' }, () => { if (!live) throw new Error('retired'); })).toBe(false);
  expect(response.statusCode).toBe(403); expect(response.end).toHaveBeenCalledExactlyOnceWith('{"error":"authorization_revoked"}');
});

it('withholds private text if an opted-in caller supplies no publication assertion', () => {
  const response = sink();
  expect(sendPrivateJson(response, 200, { text: 'missing guard secret' }, undefined as never)).toBe(false);
  expect(response.statusCode).toBe(403); expect(response.end).toHaveBeenCalledExactlyOnceWith('{"error":"authorization_revoked"}');
});

it.each(['serialization', 'assertion'] as const)('withholds writes when cancellation arrives during %s', stage => {
  const response = sink();
  const body = { toJSON() { if (stage === 'serialization') response.destroyed = true; return { text: 'cancelled private text' }; } };
  const assertion = vi.fn(() => { if (stage === 'assertion') response.destroyed = true; });
  expect(sendPrivateJson(response, 200, body, assertion)).toBe(false);
  expect(response.end).not.toHaveBeenCalled();
});
