import type * as http from 'http';
import { describe, expect, it, vi } from 'vitest';
import { sendEncodedJson, sendJson } from './annex-http';

function response() {
  const res = { getHeader: vi.fn(), writeHead: vi.fn(), end: vi.fn() };
  return { res, answer: res as unknown as http.ServerResponse };
}
const req = { headers: { 'accept-encoding': 'br, gzip' } } as unknown as http.IncomingMessage;
const large = { text: 'x'.repeat(4_000) };

describe('answers without a body', () => {
  it.each([103, 204, 304])('%i is never given one, or a header that describes one', (status) => {
    for (const send of [
      (res: http.ServerResponse) => sendJson(res, status, large),
      (res: http.ServerResponse) => sendJson(res, status, large, req),
      (res: http.ServerResponse) => sendEncodedJson(req, res, status, JSON.stringify(large), { ETag: 'W/"1"' }),
    ]) {
      const { res, answer } = response();
      send(answer);
      const [sent, headers = {}] = res.writeHead.mock.calls[0];
      expect(sent).toBe(status);
      for (const name of ['Content-Type', 'Content-Length', 'Content-Encoding']) expect(headers).not.toHaveProperty(name);
      expect(res.end).toHaveBeenCalledWith();
    }
  });

  it('still compresses the same answer with a status that has one', () => {
    const { res, answer } = response();
    sendJson(answer, 200, large, req);
    expect(res.writeHead.mock.calls[0][1]).toMatchObject({ 'Content-Encoding': 'br' });
  });
});
