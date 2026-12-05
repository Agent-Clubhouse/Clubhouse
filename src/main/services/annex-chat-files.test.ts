import { describe, expect, it, vi } from 'vitest';
import { previewRemoteChatFile, resolveRemoteChatLink, statRemoteChatPaths, type ChatFilesTransport } from './annex-chat-files';
import { MOBILE_CONTENT_MAX_BYTES } from '../../shared/annex-binary-limits';

const reply = (status: number, body: unknown): ChatFilesTransport => vi.fn(async () => ({ status, body: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) }));
const pathOf = (transport: ChatFilesTransport) => vi.mocked(transport).mock.calls[0][1].path;

describe('file chips in a remote chat, from the host\'s /stat (#4668)', () => {
  it('asks the host about each path and answers in the asked order', async () => {
    const transport = reply(200, { version: 1, paths: [{ path: 'src/a.ts', exists: true, kind: 'text' }, { path: '/missing', exists: false }] });
    expect(await statRemoteChatPaths(transport, 'sat', 'agent_1', ['src/a.ts', '/missing'])).toEqual([
      { path: 'src/a.ts', exists: true, kind: 'text' }, { path: '/missing', exists: false },
    ]);
    expect(pathOf(transport)).toBe('/api/v1/mobile/agents/agent_1/stat?path=src%2Fa.ts&path=%2Fmissing');
  });

  it('refuses an answer for other paths, a different count, or an unknown kind', async () => {
    await expect(statRemoteChatPaths(reply(200, { version: 1, paths: [{ path: 'other', exists: true }] }), 'sat', 'a', ['src/a.ts'])).rejects.toThrow('Invalid answer');
    await expect(statRemoteChatPaths(reply(200, { version: 1, paths: [] }), 'sat', 'a', ['src/a.ts'])).rejects.toThrow('Invalid answer');
    await expect(statRemoteChatPaths(reply(200, { version: 1, paths: [{ path: 'src/a.ts', exists: true, kind: 'exe' }] }), 'sat', 'a', ['src/a.ts'])).rejects.toThrow('Invalid answer');
  });

  it('never sends more than the host\'s batch cap or an oversized path', async () => {
    const transport = reply(200, {});
    await expect(statRemoteChatPaths(transport, 'sat', 'a', Array.from({ length: 201 }, (_, i) => `f${i}`))).rejects.toThrow('Invalid paths');
    await expect(statRemoteChatPaths(transport, 'sat', 'a', ['x'.repeat(1025)])).rejects.toThrow('Invalid paths');
    expect(transport).not.toHaveBeenCalled();
  });

  it('reports a refusal without echoing the host\'s body', async () => {
    const error = await statRemoteChatPaths(reply(403, { error: '/Users/secret/path' }), 'sat', 'a', ['x']).catch((e: Error) => e);
    expect(String(error)).toContain('HTTP 403');
    expect(String(error)).not.toContain('secret');
  });
});

describe('a chip\'s preview, from the host\'s /content (#4668)', () => {
  it('rebuilds the preview, decoding the host\'s bytes', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const transport = reply(200, { kind: 'image', name: 'a.png', size: 4, mimeType: 'image/png', base64: png.toString('base64') });
    const preview = await previewRemoteChatFile(transport, 'sat', 'agent_1', '/work/a.png');
    expect(preview).toMatchObject({ kind: 'image', name: 'a.png', size: 4, mimeType: 'image/png' });
    expect(Buffer.from(preview.data!)).toEqual(png);
    expect(pathOf(transport)).toBe('/api/v1/mobile/agents/agent_1/content?path=%2Fwork%2Fa.png');
    expect(await previewRemoteChatFile(reply(200, { kind: 'text', name: 'a.ts', size: 3, text: 'abc', truncated: false }), 'sat', 'a', 'a.ts')).toEqual({ kind: 'text', name: 'a.ts', size: 3, text: 'abc', truncated: false });
    expect(await previewRemoteChatFile(reply(200, { kind: 'video', name: 'v.mp4', size: MOBILE_CONTENT_MAX_BYTES + 1, tooLarge: true }), 'sat', 'a', 'v.mp4')).toMatchObject({ tooLarge: true });
  });

  it('refuses malformed bytes or metadata, and a missing file', async () => {
    await expect(previewRemoteChatFile(reply(200, { kind: 'image', name: 'a.png', size: 4, base64: 'not base64!' }), 'sat', 'a', 'a.png')).rejects.toThrow('Invalid preview');
    await expect(previewRemoteChatFile(reply(200, { kind: 'binary', name: 'a', size: 1 }), 'sat', 'a', 'a')).rejects.toThrow('Invalid preview');
    await expect(previewRemoteChatFile(reply(200, { kind: 'text', name: 'a', size: -1 }), 'sat', 'a', 'a')).rejects.toThrow('Invalid preview');
    await expect(previewRemoteChatFile(reply(404, { error: 'content_unavailable' }), 'sat', 'a', 'a')).rejects.toThrow('isn’t available');
  });
});

describe('a Markdown link in a remote chat, from the host\'s /link (#4668)', () => {
  it('answers a file with the host\'s resolved path, to preview from there', async () => {
    const transport = reply(200, { version: 1, type: 'file', path: '/work/src/a.ts', name: 'a.ts', kind: 'text', size: 3 });
    expect(await resolveRemoteChatLink(transport, 'sat', 'agent_1', 'src/a.ts')).toEqual({ kind: 'file', path: '/work/src/a.ts' });
    expect(pathOf(transport)).toBe('/api/v1/mobile/agents/agent_1/link?href=src%2Fa.ts');
  });

  it('refuses a folder, a missing or refused target: revealing would open this computer\'s file manager', async () => {
    await expect(resolveRemoteChatLink(reply(200, { version: 1, type: 'directory', path: '/work', entries: [] }), 'sat', 'a', 'src')).rejects.toThrow('Folders on another computer');
    await expect(resolveRemoteChatLink(reply(200, { version: 1, type: 'missing', error: 'not_found' }), 'sat', 'a', 'nope')).rejects.toThrow('isn’t available');
    await expect(resolveRemoteChatLink(reply(200, { version: 1, type: 'not_allowed' }), 'sat', 'a', '//server/share')).rejects.toThrow('isn’t available');
    await expect(resolveRemoteChatLink(reply(400, { error: 'invalid_query' }), 'sat', 'a', 'x')).rejects.toThrow('HTTP 400');
  });

  it('refuses a malformed target before sending anything', async () => {
    const transport = reply(200, {});
    await expect(resolveRemoteChatLink(transport, '', 'a', 'x')).rejects.toThrow('Invalid remote chat');
    await expect(resolveRemoteChatLink(transport, 'sat', 'a\nb', 'x')).rejects.toThrow('Invalid remote chat');
    await expect(resolveRemoteChatLink(transport, 'sat', 'a', '')).rejects.toThrow('Invalid link');
    expect(transport).not.toHaveBeenCalled();
  });
});
