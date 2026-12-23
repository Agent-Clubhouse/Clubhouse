import { beforeEach, expect, it, vi } from 'vitest';
import { remoteFiles } from './remote-files';
import type { RemoteFileRequest } from '../../shared/annex-files';

const worktree = '/host/worktree';
const image = new Uint8Array([0, 255, 128, 66, 77, 0]);
const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const requests: RemoteFileRequest[] = [];

beforeEach(() => {
  requests.length = 0;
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

const worktreeFiles = () => remoteFiles('host', 'project', worktree, 'agent');

it.each([['BMP', 'image/bmp'], ['ico', 'image/x-icon']])('previews %s with local-equivalent MIME and intact paged bytes on the selected worktree', async (extension, mime) => {
  expect(await worktreeFiles().readBinary(`picture.${extension}`)).toBe(`data:${mime};base64,${encode(image)}`);
  expect(requests).toHaveLength(3);
  for (const request of requests) expect(request).toMatchObject({ op: 'read', root: worktree, agentId: 'agent' });
  expect(requests[1]).toMatchObject({ offset: 2, version: 'original-version', session: 'original-read' });
  expect(window.clubhouse.file.readBinary).not.toHaveBeenCalled();
});

it('routes the tree, full text and management calls to the original selected host', async () => {
  const files = worktreeFiles();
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

it('sends no worktree or agent for project-root files', async () => {
  const files = remoteFiles('host', 'project');
  await files.writeFile('same.txt', 'root edit');
  await files.readBinary('picture.ico');
  for (const request of requests) {
    expect(request.root).toBeUndefined();
    expect(request.agentId).toBeUndefined();
  }
});

it('surfaces a host read failure without falling back to controller files', async () => {
  vi.mocked(window.clubhouse.annexClient.fileOperation).mockRejectedValue(new Error('authorization_revoked'));
  await expect(worktreeFiles().readFile('same.txt')).rejects.toThrow('authorization_revoked');
  expect(window.clubhouse.file.read).not.toHaveBeenCalled();
});
