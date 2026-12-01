import { act, renderHook } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { remoteFiles } from './remote-files';
import { useFilesScope } from './builtin/files/filesScope';
import { createMockAPI } from './testing';
import { useAgentStore } from '../stores/agentStore';
import { useChromeStore } from '../chrome/chromeStore';
import { useRemoteProjectStore } from '../stores/remoteProjectStore';

beforeEach(() => {
  useChromeStore.setState({ projectScopeId: null });
  useAgentStore.setState({ activeAgentId: 'remote||host||a1' });
  useRemoteProjectStore.setState({ remoteAgents: {
    'remote||host||a1': { id: 'remote||host||a1', projectId: 'remote||host||p', worktreePath: '/host/worktree' },
    'remote||other||a1': { id: 'remote||other||a1', projectId: 'remote||other||p', worktreePath: '/other/worktree' },
  } as never });
  window.clubhouse.annexClient.fileOperation = vi.fn(async (_host, _project, request) => {
    if (request.op === 'read') return { data: btoa(request.agentId ? 'worktree' : 'root'), offset: 0, length: request.agentId ? 8 : 4, total: request.agentId ? 8 : 4, eof: true, version: 'v1' };
    return null;
  }) as typeof window.clubhouse.annexClient.fileOperation;
});
it('binds same-name files to the selected remote project/worktree and ignores another satellite', async () => {
  const api = createMockAPI({ context: { mode: 'project', projectId: 'remote||host||p', projectPath: '__remote__' } });
  const { result } = renderHook(() => useFilesScope(api));
  expect(result.current.key).toBe('agent:remote||host||a1');
  expect(await result.current.api.files.readFile('same.txt')).toBe('worktree');
  await result.current.api.files.writeFile('same.txt', 'worktree edit');
  expect(window.clubhouse.annexClient.fileOperation).toHaveBeenLastCalledWith('host', 'p', expect.objectContaining({ op: 'write', path: 'same.txt', agentId: 'a1', root: '/host/worktree' }));
  act(() => useChromeStore.setState({ projectScopeId: 'remote||host||p' }));
  expect(result.current.key).toBeNull();
  expect(await result.current.api.files.readFile('same.txt')).toBe('root');
  await result.current.api.files.writeFile('same.txt', 'root edit');
  expect(window.clubhouse.annexClient.fileOperation).toHaveBeenLastCalledWith('host', 'p', expect.objectContaining({ op: 'write', root: undefined, agentId: undefined }));
  act(() => { useChromeStore.setState({ projectScopeId: null }); useAgentStore.setState({ activeAgentId: 'remote||other||a1' }); });
  expect(result.current.key).toBeNull();
  await result.current.api.files.writeFile('same.txt', 'root edit');
  expect(window.clubhouse.annexClient.fileOperation).toHaveBeenLastCalledWith('host', 'p', expect.objectContaining({ root: undefined, agentId: undefined }));
});

it('surfaces oversized drafts before a host write is sent', async () => {
  const draft = 'é'.repeat(4194305);
  await expect(remoteFiles('host', 'p').writeFile('same.txt', draft)).rejects.toThrow('host file is unchanged');
  expect(window.clubhouse.annexClient.fileOperation).not.toHaveBeenCalled();
  expect(draft).toHaveLength(4194305);
});
