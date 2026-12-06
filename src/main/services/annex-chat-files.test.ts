import { describe, expect, it, vi } from 'vitest';
import {
  importRemoteChatImage,
  previewRemoteChatFile,
  resolveRemoteChatLink,
  retryRemoteChatHandshake,
  statRemoteChatPaths,
  type ChatFilesTransport,
} from './annex-chat-files';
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

describe('local image import in a remote chat, from the host\'s /import-local-image (#4668)', () => {
  const validRef = `${'a'.repeat(64)}.png`;

  it('posts { src } and returns the exact local ChatLocalImageResult shape', async () => {
    const transport = reply(200, { version: 1, ok: true, mediaRef: validRef, mimeType: 'image/png', width: 64, height: 32 });
    expect(await importRemoteChatImage(transport, 'sat', 'agent_1', './plot.png')).toEqual({
      ok: true, mediaRef: validRef, mimeType: 'image/png', width: 64, height: 32,
    });
    expect(transport).toHaveBeenCalledWith('sat', expect.objectContaining({
      method: 'POST',
      path: '/api/v1/mobile/agents/agent_1/import-local-image',
      body: Buffer.from(JSON.stringify({ src: './plot.png' }), 'utf8'),
    }));
    expect(await importRemoteChatImage(reply(200, { version: 1, ok: false, reason: 'too-large' }), 'sat', 'agent_1', './big.png'))
      .toEqual({ ok: false, reason: 'too-large' });
  });

  it('rejects malformed response shapes, oversized replies and never echoes error bodies', async () => {
    await expect(importRemoteChatImage(reply(200, { version: 2, ok: true, mediaRef: validRef, mimeType: 'image/png' }), 'sat', 'a', 'x.png')).rejects.toThrow('Invalid answer');
    await expect(importRemoteChatImage(reply(200, { version: 1, ok: true, mediaRef: '../../bad.png', mimeType: 'image/png' }), 'sat', 'a', 'x.png')).rejects.toThrow('Invalid answer');
    await expect(importRemoteChatImage(reply(200, { version: 1, ok: true, mediaRef: validRef, mimeType: 'application/octet-stream' }), 'sat', 'a', 'x.png')).rejects.toThrow('Invalid answer');
    await expect(importRemoteChatImage(reply(200, { version: 1, ok: true, mediaRef: validRef, mimeType: 'image/png', width: -1, height: 10 }), 'sat', 'a', 'x.png')).rejects.toThrow('Invalid answer');
    await expect(importRemoteChatImage(reply(200, { version: 1, ok: false, reason: 'unknown' }), 'sat', 'a', 'x.png')).rejects.toThrow('Invalid answer');
    await expect(importRemoteChatImage(reply(200, 'x'.repeat(20_000)), 'sat', 'a', 'x.png')).rejects.toThrow('too large');

    const err403 = await importRemoteChatImage(reply(403, { error: '/Users/secret/private.png' }), 'sat', 'a', 'x.png').catch((e: Error) => e);
    expect(String(err403)).toContain('HTTP 403');
    expect(String(err403)).not.toContain('secret');

    const err409 = await importRemoteChatImage(reply(409, { error: 'authorization_revoked', committed: true }), 'sat', 'a', 'x.png').catch((e: Error) => e);
    expect(String(err409)).toContain('finished on the other computer');
  });

  it('refuses invalid path or target before calling transport', async () => {
    const transport = reply(200, {});
    await expect(importRemoteChatImage(transport, 'sat', 'a', '')).rejects.toThrow('Invalid path');
    await expect(importRemoteChatImage(transport, 'sat', 'a', 'x'.repeat(1025))).rejects.toThrow('Invalid path');
    await expect(importRemoteChatImage(transport, '', 'a', 'x.png')).rejects.toThrow('Invalid remote chat');
    expect(transport).not.toHaveBeenCalled();
  });
});

describe('remote chat handshake retry, from the host\'s /retry-handshake (#4668)', () => {
  it('posts {} and returns the exact local ChatHandshakeRetryResult shape', async () => {
    const transport = reply(200, {
      version: 1, status: 'passed', driver: 'codex_app_server', cliVersion: '0.166.0', contextId: 'deadbeef',
      message: 'Handshake passed for this check.',
    });
    expect(await retryRemoteChatHandshake(transport, 'sat', 'agent_1')).toEqual({
      status: 'passed', driver: 'codex_app_server', cliVersion: '0.166.0', contextId: 'deadbeef',
      message: 'Handshake passed for this check.',
    });
    expect(transport).toHaveBeenCalledWith('sat', expect.objectContaining({
      method: 'POST',
      path: '/api/v1/mobile/agents/agent_1/retry-handshake',
      body: Buffer.from('{}', 'utf8'),
    }));
  });

  it('rejects invalid shapes, handles 409 committed and never echoes error bodies', async () => {
    await expect(retryRemoteChatHandshake(reply(200, { version: 1, status: 'bogus', message: 'ok' }), 'sat', 'a')).rejects.toThrow('Invalid answer');
    await expect(retryRemoteChatHandshake(reply(200, { version: 1, status: 'passed', driver: 'unknown_driver', message: 'ok' }), 'sat', 'a')).rejects.toThrow('Invalid answer');
    await expect(retryRemoteChatHandshake(reply(200, { version: 1, status: 'passed', message: '' }), 'sat', 'a')).rejects.toThrow('Invalid answer');
    await expect(retryRemoteChatHandshake(reply(200, { version: 1, status: 'passed', message: 'ok', contextId: 'NOT-HEX!' }), 'sat', 'a')).rejects.toThrow('Invalid answer');
    await expect(retryRemoteChatHandshake(reply(200, 'x'.repeat(20_000)), 'sat', 'a')).rejects.toThrow('too large');

    const err403 = await retryRemoteChatHandshake(reply(403, { error: '/opt/secret/bin' }), 'sat', 'a').catch((e: Error) => e);
    expect(String(err403)).toContain('HTTP 403');
    expect(String(err403)).not.toContain('secret');

    const err409 = await retryRemoteChatHandshake(reply(409, { error: 'authorization_revoked', committed: true }), 'sat', 'a').catch((e: Error) => e);
    expect(String(err409)).toContain('finished on the other computer');
  });
});
