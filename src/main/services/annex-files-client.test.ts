import { describe, expect, it, vi } from 'vitest';
import { ANNEX_FILE_LIMITS } from '../../shared/annex-files';
import { fileCalls } from './annex-files-client';
import type { AnnexSend } from './annex-parity-call';

const project = 'a/b ?#';
const base = '/api/v1/projects/a%2Fb%20%3F%23/files';
const fourMiB = 4 * 1024 * 1024;

function endpoint(status: number, body: string) {
  const send = vi.fn<AnnexSend>().mockResolvedValue({ status, body: Buffer.from(body) });
  return { send, ...fileCalls(send) };
}

describe('requestFileOperation', () => {
  const request = { op: 'stat', path: 'café.md', agentId: 'agent' } as const;

  it('posts the entire JSON request and parses the result', async () => {
    const result = { size: 5, isFile: true, isDirectory: false, modifiedAt: 42, version: 'rév' };
    const { send, requestFileOperation } = endpoint(200, JSON.stringify(result));
    await expect(requestFileOperation('host', project, request)).resolves.toStrictEqual(result);
    expect(send).toHaveBeenCalledExactlyOnceWith('host', {
      method: 'POST', path: `${base}/operation`, headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request), timeoutMs: 30_000, maxResponseBytes: fourMiB,
    });
  });

  it.each([
    [404, '{"error":"ENOENT"}', 'ENOENT'],
    [404, '{"error":"unknown_route"}', 'not_supported'],
    [404, 'Not Found', 'not_supported'],
    [403, '{"error":"accès refusé"}', 'accès refusé'],
    [503, 'Unavailable', 'file_operation_failed'],
    [204, '{}', 'file_operation_failed'],
  ] as const)('maps %i %s to %s', async (status, body, error) => {
    await expect(endpoint(status, body).requestFileOperation('host', project, request)).rejects.toThrow(new Error(error));
  });
});

describe('requestFileTree', () => {
  it.each([
    [undefined, ''],
    [{ path: '', includeHidden: false, depth: 3 }, '?depth=3'],
    [{ path: 'lib/a & b', depth: 0, includeHidden: true }, '?path=lib%2Fa+%26+b&depth=0&includeHidden=true'],
  ] as const)('encodes the supplied options %j', async (options, suffix) => {
    const { send, requestFileTree } = endpoint(200, '[{"name":"árbol"}]');
    await expect(requestFileTree('host', project, options)).resolves.toStrictEqual([{ name: 'árbol' }]);
    expect(send).toHaveBeenCalledExactlyOnceWith('host', {
      method: 'GET', path: `${base}/tree${suffix}`, timeoutMs: 10_000, maxResponseBytes: fourMiB,
    });
  });

  it('checks the status before decoding and requires an array', async () => {
    await expect(endpoint(403, 'denied').requestFileTree('host', project)).rejects.toThrow('HTTP 403');
    await expect(endpoint(206, '[]').requestFileTree('host', project)).rejects.toThrow('HTTP 206');
    await expect(endpoint(200, '{}').requestFileTree('host', project)).rejects.toThrow('invalid_tree');
  });
});

describe('requestFileRead', () => {
  it('encodes the file separately and returns UTF-8 text verbatim, even if it looks like an error', async () => {
    const text = '{"error":"déjà vu"}\n';
    const { send, requestFileRead } = endpoint(200, text);
    await expect(requestFileRead('host', project, 'dir/a & b+?')).resolves.toBe(text);
    expect(send).toHaveBeenCalledExactlyOnceWith('host', {
      method: 'GET', path: `${base}/read?path=dir%2Fa%20%26%20b%2B%3F`, timeoutMs: 10_000,
      maxResponseBytes: ANNEX_FILE_LIMITS.reviewBytes,
    });
  });

  it.each([
    [404, '{"error":"ENOENT"}', 'ENOENT'],
    [409, '{"error":"modifié"}', 'modifié'],
    [206, 'partial', 'HTTP 206'],
    [403, '{"error":42}', 'HTTP 403'],
    [502, 'Bad gateway', 'HTTP 502'],
  ] as const)('extracts only string errors from %i %s', async (status, body, error) => {
    await expect(endpoint(status, body).requestFileRead('host', project, 'file')).rejects.toThrow(new Error(error));
  });
});

describe('requestShellBusy', () => {
  it('accepts an explicit idle response to the bounded session query', async () => {
    const { send, requestShellBusy } = endpoint(200, '{"busy":false}');
    await expect(requestShellBusy('host', 'shell/1 ?')).resolves.toBe(false);
    expect(send).toHaveBeenCalledExactlyOnceWith('host', {
      method: 'GET', path: '/api/v1/agents/shell%2F1%20%3F/shell-busy', timeoutMs: 10_000, maxResponseBytes: 1024,
    });
  });

  it.each([
    [404, '{"busy":false}'], [202, '{"busy":false}'], [200, '{"busy":true}'], [200, '{}'], [200, 'null'],
    [200, '{"busy":0}'], [200, '{"busy":"false"}'], [200, 'invalid'],
  ] as const)('keeps the shell for %i %s', async (status, body) => {
    await expect(endpoint(status, body).requestShellBusy('host', 'shell')).resolves.toBe(true);
  });

  it('keeps the shell when transport fails', async () => {
    const send = vi.fn<AnnexSend>().mockRejectedValue(new Error('offline'));
    await expect(fileCalls(send).requestShellBusy('host', 'shell')).resolves.toBe(true);
  });
});
