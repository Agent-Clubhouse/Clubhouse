import { act, renderHook } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { useFilesScope } from './builtin/files/filesScope';
import { createMockAPI } from './testing';
import { useAgentStore } from '../stores/agentStore';
import { useChromeStore } from '../chrome/chromeStore';
import { useRemoteProjectStore } from '../stores/remoteProjectStore';
import type { RemoteFileRequest } from '../../shared/annex-files';

const projectId = 'remote||host||project';
const worktree = '/host/worktree';
const image = new Uint8Array([0, 255, 128, 66, 77, 0]);
const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const requests: RemoteFileRequest[] = [];

beforeEach(() => {
  requests.length = 0;
  useChromeStore.setState({ projectScopeId: null });
  useAgentStore.setState({ activeAgentId: 'remote||host||agent' });
  useRemoteProjectStore.setState({ remoteAgents: {
    'remote||host||agent': { id: 'remote||host||agent', projectId, worktreePath: worktree },
    'remote||other||agent': { id: 'remote||other||agent', projectId: 'remote||other||project', worktreePath: '/other/worktree' },
  } as never });
  vi.spyOn(window.clubhouse.file, 'read').mockRejectedValue(new Error('controller-local read forbidden'));
  vi.spyOn(window.clubhouse.file, 'readBinary').mockRejectedValue(new Error('controller-local binary forbidden'));
  vi.spyOn(window.clubhouse.file, 'write').mockRejectedValue(new Error('controller-local write forbidden'));
  window.clubhouse.annexClient.fileOperation = vi.fn(async (_host, _project, request: RemoteFileRequest) => {
    requests.push(request);
    if (request.op === 'tree') return [{ name: 'picture.BMP', path: '/ignored/host/path', isDirectory: false }];
    if (request.op === 'read') {
      const data = request.path?.match(/\.(bmp|ico)$/i) ? image : new TextEncoder().encode('a€z');
      const offset = request.offset ?? 0;
      // Split inside a UTF-8 character, as binary paging is allowed to do.
      const end = Math.min(offset + 2, data.length);
      return { data: encode(data.subarray(offset, end)), offset, length: end - offset, total: data.length,
        eof: end === data.length, version: 'original-version', session: 'original-read', encoding: 'base64' };
    }
    if (request.op === 'saveCheck') return { supported: false, reason: 'fixture', maximumBytes: 0 };
    if (request.op === 'search') return { results: [{ filePath: 'same.txt', line: 1, column: 1, match: 'a' }], truncated: false };
    return null;
  }) as typeof window.clubhouse.annexClient.fileOperation;
});

function openFiles() {
  const api = createMockAPI({ context: { mode: 'project', projectId, projectPath: '__remote__' } });
  return renderHook(() => useFilesScope(api));
}

it.each([['BMP', 'image/bmp'], ['ico', 'image/x-icon']])('previews %s with local-equivalent MIME and intact paged bytes on the selected worktree', async (extension, mime) => {
  const { result } = openFiles();
  expect(result.current.key).toBe('agent:remote||host||agent');
  expect(await result.current.api.files.readBinary(`picture.${extension}`)).toBe(`data:${mime};base64,${encode(image)}`);
  expect(requests).toHaveLength(3);
  for (const request of requests) expect(request).toMatchObject({ op: 'read', root: worktree, agentId: 'agent' });
  expect(requests[1]).toMatchObject({ offset: 2, version: 'original-version', session: 'original-read' });
  expect(window.clubhouse.file.readBinary).not.toHaveBeenCalled();
});

it('routes the normal Files scope tree, full text and management calls to the original selected host', async () => {
  const { result } = openFiles();
  const files = result.current.api.files;
  expect(await files.readTree('.')).toEqual([{ name: 'picture.BMP', path: `${worktree}/picture.BMP`, isDirectory: false }]);
  expect(await files.readFile('same.txt')).toBe('a€z');
  await files.writeFile('same.txt', 'edit');
  await files.writeFile('new.txt', 'create');
  await files.mkdir('folder');
  await files.rename('new.txt', 'renamed.txt');
  await files.copy('same.txt', 'copied.txt');
  await files.delete('renamed.txt');
  await files.search('needle', { maxResults: 20 });
  expect(requests.map(request => request.op)).toEqual(['tree', 'read', 'read', 'read', 'saveCheck', 'write', 'write', 'mkdir', 'rename', 'copy', 'delete', 'search']);
  expect(requests).toContainEqual(expect.objectContaining({ op: 'rename', path: 'new.txt', destination: 'renamed.txt' }));
  for (const request of requests) expect(request).toMatchObject({ root: worktree, agentId: 'agent' });
  for (const [host, project] of vi.mocked(window.clubhouse.annexClient.fileOperation).mock.calls) expect([host, project]).toEqual(['host', 'project']);
  expect(window.clubhouse.file.read).not.toHaveBeenCalled();
  expect(window.clubhouse.file.write).not.toHaveBeenCalled();
});

it('selects project-root edits explicitly and excludes an agent belonging to another host', async () => {
  const { result } = openFiles();
  act(() => useChromeStore.setState({ projectScopeId: projectId }));
  expect(result.current.key).toBeNull();
  await result.current.api.files.writeFile('same.txt', 'root edit');
  act(() => {
    useChromeStore.setState({ projectScopeId: null });
    useAgentStore.setState({ activeAgentId: 'remote||other||agent' });
  });
  await result.current.api.files.readBinary('picture.ico');
  for (const request of requests) {
    expect(request.root).toBeUndefined();
    expect(request.agentId).toBeUndefined();
  }
});

it('surfaces a host read failure without falling back to controller files', async () => {
  vi.mocked(window.clubhouse.annexClient.fileOperation).mockRejectedValue(new Error('authorization_revoked'));
  const { result } = openFiles();
  await expect(result.current.api.files.readFile('same.txt')).rejects.toThrow('authorization_revoked');
  expect(window.clubhouse.file.read).not.toHaveBeenCalled();
});
