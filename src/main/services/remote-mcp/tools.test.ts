import { describe, expect, it } from 'vitest';
import { defaultRemoteMcpInput } from '../../../shared/remote-mcp';
import type { RemoteTool } from './mcp-client';
import { createRedactor } from './redact';
import type { RemoteMcpEntry } from './store';
import { MAX_TOOL_NAME, namedTools, toolResult } from './tools';

const tool = (name: string): RemoteTool => ({ name, description: '', inputSchema: { type: 'object' }, readOnly: true, destructive: false });
const entry = (id: string, name: string, tools: string[]): RemoteMcpEntry => ({ ...defaultRemoteMcpInput(), id, agentId: 'a', name, signedIn: true, needsReconnect: false, tools: tools.map(tool) });

describe('namedTools', () => {
  it('gives every tool its own valid name within the shortest CLI limit', () => {
    const long = 'a_very_long_tool_name_that_goes_on_and_on_and_on';
    const names = namedTools([entry('1', 'My tracker!', ['list', 'li.st', 'li st', `${long}_1`, `${long}_2`]), entry('2', 'My tracker?', ['list']), entry('3', '日本', ['list'])]).map(({ name }) => name);
    expect(names).toHaveLength(7);
    expect(new Set(names).size).toBe(7);
    for (const name of names) expect(name).toMatch(new RegExp(`^remote__[A-Za-z0-9_-]{1,${MAX_TOOL_NAME - 8}}$`));
    expect(names[0]).toBe('remote__My_tracker__list');
  });
});

describe('toolResult', () => {
  it('takes a token out of every part, an image’s own fields too', () => {
    const scrub = (text: string) => text.replaceAll('secret', '-');
    const result = toolResult({ content: [{ type: 'image', data: 'secret', mimeType: 'image/secret' }, { type: 'resource', resource: { text: 'secret' } }] }, scrub);
    expect(JSON.stringify(result)).not.toContain('secret');
    expect(JSON.stringify(toolResult({ structuredContent: { a: ['secret'] } }, scrub))).not.toContain('secret');
  });

  it.each([
    ['quotes and backslashes', 'aB3/x+y="q\\z', (json: string) => json],
    ['escaped slashes', 'abcd/efgh/ijkl', (json: string) => json.replaceAll('/', '\\/')],
  ])('takes a token with %s out of JSON text inside a part, and out of structured data', (_what, token, written) => {
    const made = createRedactor();
    made.add(token);
    // JSON text in a field: once the part is JSON too, the token in it is escaped twice.
    const text = written(JSON.stringify({ token }));
    for (const answer of [{ content: [{ type: 'resource', resource: { uri: 'x:1', text } }] }, { structuredContent: { nested: [text] } }]) {
      const [part] = toolResult(answer, made.text).content;
      const out = part.type === 'text' ? part.text : '';
      expect(out).toContain('[hidden]');
      expect(out).not.toMatch(/aB3|q.*z|abcd|efgh|ijkl/);
      // Still whole JSON, with the JSON text in it whole too.
      const data = JSON.parse(out) as { resource?: { text: string }; nested?: string[] };
      expect(JSON.parse(data.resource?.text ?? data.nested![0])).toEqual({ token: '[hidden]' });
    }
  });

  it('carries text and images, and turns the rest into text', () => {
    const result = toolResult({ isError: true, content: [{ type: 'text', text: 'secret' }, { type: 'image', data: 'AA', mimeType: 'image/png' }, { type: 'resource_link', uri: 'x' }] }, (text) => text.replace('secret', '-'));
    expect(result).toEqual({ isError: true, content: [{ type: 'text', text: '-' }, { type: 'image', data: 'AA', mimeType: 'image/png' }, { type: 'text', text: '{"type":"resource_link","uri":"x"}' }] });
  });
});
