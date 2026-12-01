import type { FilesAPI } from '../../shared/plugin-types';
import type { RemoteFileRequest, RemoteFileResults } from '../../shared/annex-files';

/** All paths stay on the selected host, including selected worktree roots. */
export function remoteFiles(satelliteId: string, projectId: string, root?: string, agentId?: string): Omit<FilesAPI, 'dataDir'> {
  const request = <K extends RemoteFileRequest['op']>(input: RemoteFileRequest & { op: K }): Promise<RemoteFileResults[K]> =>
    window.clubhouse.annexClient.fileOperation(satelliteId, projectId, { ...input, root, agentId });
  const bytes = async (path: string) => {
    const chunks: Uint8Array[] = [];
    let offset = 0;
    let version: string | undefined;
    while (true) {
      const chunk = await request({ op: 'read', path, offset, version });
      if (chunk.offset !== offset || version !== undefined && chunk.version !== version || chunk.total > 64 * 1024 * 1024) throw new Error('changed');
      const data = Uint8Array.from(atob(chunk.data), c => c.charCodeAt(0));
      if (data.length !== chunk.length || !chunk.eof && !chunk.length) throw new Error('invalid_chunk');
      chunks.push(data); offset += data.length; version = chunk.version;
      if (chunk.eof) break;
    }
    const result = new Uint8Array(offset);
    let start = 0;
    for (const chunk of chunks) { result.set(chunk, start); start += chunk.length; }
    return result;
  };
  return {
    readTree: (path = '.', options) => request({ op: 'tree', path, ...options }),
    readFile: async path => new TextDecoder('utf-8').decode(await bytes(path)),
    readBinary: async path => {
      const data = await bytes(path);
      let binary = '';
      for (let i = 0; i < data.length; i += 8192) binary += String.fromCharCode(...data.subarray(i, i + 8192));
      const ext = path.split('.').pop()?.toLowerCase() ?? '';
      const mime: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', pdf: 'application/pdf', mp4: 'video/mp4', mp3: 'audio/mpeg', wav: 'audio/wav' };
      return `data:${mime[ext] ?? 'application/octet-stream'};base64,${btoa(binary)}`;
    },
    stat: path => request({ op: 'stat', path }),
    writeFile: async (path, content) => { await request({ op: 'write', path, content }); },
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
