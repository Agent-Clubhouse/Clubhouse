import { afterEach, describe, expect, it, vi } from 'vitest';
import { streamAnswer } from './mcp-client';

const answer = JSON.stringify({ jsonrpc: '2.0', id: 7, result: { ok: 'é' } });
const comma = answer.indexOf(',') + 1;
const notice = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message' });
/** A comment, another message, then the answer over two data lines. */
const stream = (end: string): string => [': hi', `data: ${notice}`, '', 'event: message', `data: ${answer.slice(0, comma)}`, `data:${answer.slice(comma)}`, '', ''].join(end);

afterEach(() => { vi.restoreAllMocks(); });

describe('streamAnswer', () => {
  it.each([['LF', '\n'], ['CRLF', '\r\n'], ['CR', '\r']])('finds the answer wherever the stream is cut (%s)', (_name, end) => {
    const text = stream(end);
    for (let cut = 0; cut <= text.length; cut++) {
      const reader = streamAnswer(7);
      reader.push(text.slice(0, cut));
      reader.push(text.slice(cut));
      expect(reader.finish()).toEqual({ result: { ok: 'é' } });
    }
    const reader = streamAnswer(7);
    expect([...text].some((letter) => reader.push(letter))).toBe(true);
  });

  it('takes a last event with no blank line after it, and nothing meant for another request', () => {
    const reader = streamAnswer(7);
    expect(reader.push(`data: ${answer}`)).toBe(false);
    expect(reader.finish()).toEqual({ result: { ok: 'é' } });
    const other = streamAnswer(8);
    other.push(stream('\n'));
    expect(other.finish()).toBeUndefined();
  });

  it('reads each event once however small the pieces are', () => {
    const parse = vi.spyOn(JSON, 'parse');
    const reader = streamAnswer(7);
    const events = 200;
    for (const letter of `data: ${notice}\n\n`.repeat(events)) reader.push(letter);
    // A long event that is still arriving is not tried at all.
    for (const letter of `data: ${'x'.repeat(20_000)}`) reader.push(letter);
    expect(parse).toHaveBeenCalledTimes(events);
  });
});
