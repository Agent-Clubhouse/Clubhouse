export { isRemoteProjectId, parseNamespacedId } from '../stores/remoteProjectStore';
import { useAgentStore } from '../stores/agentStore';
import { useChromeStore } from '../chrome/chromeStore';
import { useRemoteProjectStore } from '../stores/remoteProjectStore';
import type { FileNode } from '../../shared/types';
import type { FilesAPI } from '../../shared/plugin-types';
import type { RemoteFileRequest, RemoteFileResults } from '../../shared/annex-files';

/** All paths stay on the selected host, including selected worktree roots. */
export function remoteFiles(satelliteId: string, projectId: string, root?: string, agentId?: string): Omit<FilesAPI, 'dataDir'> {
  const displayRoot = root ?? '__remote__';
  const hostRoot = root === '__remote__' ? undefined : root;
  const hostPath = (value?: string) => value?.startsWith(`${displayRoot}/`) ? value.slice(displayRoot.length + 1) : value;
  const request = <K extends RemoteFileRequest['op']>(input: RemoteFileRequest & { op: K }): Promise<RemoteFileResults[K]> =>
    window.clubhouse.annexClient.fileOperation(satelliteId, projectId, { ...input, path: hostPath(input.path), destination: hostPath(input.destination), root: hostRoot, agentId });
  const bytes = async (path: string) => {
    const chunks: Uint8Array[] = [];
    let offset = 0;
    let version: string | undefined;
    let session: string | undefined;
    while (true) {
      const chunk = await request({ op: 'read', path, offset, version, session });
      if (chunk.offset !== offset || version !== undefined && chunk.version !== version || chunk.total > 64 * 1024 * 1024) throw new Error('changed');
      const data = Uint8Array.from(atob(chunk.data), c => c.charCodeAt(0));
      if (data.length !== chunk.length || !chunk.eof && !chunk.length) throw new Error('invalid_chunk');
      chunks.push(data); offset += data.length; version = chunk.version; session = chunk.session;
      if (chunk.eof) break;
    }
    const result = new Uint8Array(offset);
    let start = 0;
    for (const chunk of chunks) { result.set(chunk, start); start += chunk.length; }
    return result;
  };
  return {
    readTree: async (path = '.', options) => {
      const nodes = await request({ op: 'tree', path, ...options });
      const rebase = (items: FileNode[], parent: string): FileNode[] => items.map(n => ({ ...n, path: `${parent}/${n.name}`, ...(n.children && { children: rebase(n.children, `${parent}/${n.name}`) }) }));
      const relative = hostPath(path);
      return rebase(nodes, relative === '.' ? displayRoot : `${displayRoot}/${relative}`);
    },
    readFile: async path => new TextDecoder('utf-8', { ignoreBOM: true }).decode(await bytes(path)),
    readBinary: async path => {
      const data = await bytes(path);
      let binary = '';
      for (let i = 0; i < data.length; i += 8192) binary += String.fromCharCode(...data.subarray(i, i + 8192));
      const ext = path.split('.').pop()?.toLowerCase() ?? '';
      const mime: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', pdf: 'application/pdf', mp4: 'video/mp4', mp3: 'audio/mpeg', wav: 'audio/wav' };
      return `data:${mime[ext] ?? 'application/octet-stream'};base64,${btoa(binary)}`;
    },
    stat: path => request({ op: 'stat', path }),
    writeFile: async (path, content) => {
      if (new TextEncoder().encode(content).byteLength > 512 * 1024) throw new Error('Remote saves support up to 512 KiB. The host file is unchanged; your draft remains open for copying or reducing.');
      await request({ op: 'write', path, content });
    },
    mkdir: async path => { await request({ op: 'mkdir', path }); },
    delete: async path => { await request({ op: 'delete', path }); },
    rename: async (path, destination) => { await request({ op: 'rename', path, destination }); },
    copy: async (path, destination) => { await request({ op: 'copy', path, destination }); },
    search: (query, options) => request({ op: 'search', query, options }),
    showInFolder: async () => { throw new Error('not_supported'); },
    forRoot: () => { throw new Error('not_supported'); },
    watch: () => ({ dispose() {} }),
  };
}

export function useSelectedRemoteFileScope(projectId: string | undefined) {
  const selectedId = useAgentStore(s => s.activeAgentId);
  const agent = useRemoteProjectStore(s => selectedId ? s.remoteAgents[selectedId] : undefined);
  const projectScopeId = useChromeStore(s => s.projectScopeId);
  return projectId && agent?.projectId === projectId && projectScopeId !== projectId
    ? { cwd: agent.worktreePath ?? '__remote__', agentId: agent.id, isWorktree: !!agent.worktreePath }
    : null;
}
