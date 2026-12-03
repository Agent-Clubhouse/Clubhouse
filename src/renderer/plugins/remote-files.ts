import { attachRemoteWatch, remoteWatchCapability } from './remote-file-watch';
import { useSyncExternalStore } from 'react';
export { isRemoteProjectId, parseNamespacedId } from '../stores/remoteProjectStore';
import { useAgentStore } from '../stores/agentStore';
import { useChromeStore } from '../chrome/chromeStore';
import { useRemoteProjectStore } from '../stores/remoteProjectStore';
import type { FileNode } from '../../shared/types';
import type { FilesAPI } from '../../shared/plugin-types';
import { ANNEX_FILE_LIMITS as LIMIT, remoteLargeSaveUnavailableReason, type RemoteFileRequest, type RemoteFileResults, type RemoteSaveDisposition } from '../../shared/annex-files';

const SAVE_REVIEW = Symbol('remote-save-review');
export interface HostSaveReview { session: string; text: string; confirmNewIntent(): void; }
interface ReviewCapability { pending(path: string): string | undefined; reread(path: string): Promise<HostSaveReview>; }
const pendingListeners = new Set<() => void>();
const notifyPending = () => { for (const listener of pendingListeners) listener(); };
export function useRemoteSaveReview(files: object | undefined, path: string) {
  const capability = files && (files as { [SAVE_REVIEW]?: ReviewCapability })[SAVE_REVIEW];
  const session = useSyncExternalStore(listener => { pendingListeners.add(listener); return () => pendingListeners.delete(listener); }, () => capability?.pending(path));
  return { session, reread: capability ? () => capability.reread(path) : undefined };
}

const readVersions = new Map<string, { version: string; readToken: string }>();
const pendingSaves = new Map<string, { session: string; digest: string }>();
const saveNotices = new Map<string, string>();
const LARGE_SAVE_NOTICE = 'Large remote saves: up to 8 MiB; existing single-link text files without ACLs or extended attributes on supported hosts. Drafts remain open on failure. External changes can still race with replacement.';
export function remoteSaveNotice(projectId: string, root: string, file: string): string {
  return saveNotices.get(JSON.stringify([projectId, root, file])) ?? LARGE_SAVE_NOTICE;
}
const encoded = (bytes: Uint8Array) => {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
};

/** All paths stay on the selected host, including selected worktree roots. */
export function remoteFiles(satelliteId: string, projectId: string, root?: string, agentId?: string, watchPermission?: () => boolean | void): Omit<FilesAPI, 'dataDir'> {
  const displayRoot = root ?? '__remote__';
  const hostRoot = root === '__remote__' ? undefined : root;
  const hostPath = (value?: string) => value?.startsWith(`${displayRoot}/`) ? value.slice(displayRoot.length + 1) : value;
  const request = <K extends RemoteFileRequest['op']>(input: RemoteFileRequest & { op: K }): Promise<RemoteFileResults[K]> =>
    window.clubhouse.annexClient.fileOperation(satelliteId, projectId, { ...input, path: hostPath(input.path), destination: hostPath(input.destination), root: hostRoot, agentId });
  const keyOf = (p: string) => JSON.stringify([satelliteId, projectId, hostRoot, agentId, hostPath(p)]);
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
    const key = keyOf(path);
    if (readVersions.size >= 4096) readVersions.delete(readVersions.keys().next().value!);
    readVersions.set(key, { version: version!, readToken: session! });
    return result;
  };
  const capability: ReviewCapability = {
    pending: path => pendingSaves.get(keyOf(path))?.session,
    reread: async path => {
      const key = keyOf(path); const pending = pendingSaves.get(key);
      if (!pending) throw new Error('There is no unresolved save for this file.');
      const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(await bytes(path));
      const base = readVersions.get(key);
      if (!base?.readToken) throw new Error('The fresh host read could not be bound to a new save.');
      return { session: pending.session, text, confirmNewIntent: () => {
        if (pendingSaves.get(key)?.session !== pending.session) throw new Error('The unresolved save changed. Review the host again.');
        // Explicit human action retires the old intent. The editor draft is never replaced or submitted here.
        pendingSaves.delete(key); notifyPending(); readVersions.set(key, base);
      } };
    },
  };
  const api: Omit<FilesAPI, 'dataDir'> = {
    readTree: async (path = '.', options) => {
      const nodes = await request({ op: 'tree', path, ...options });
      const rebase = (items: FileNode[], parent: string): FileNode[] => items.map(n => ({ ...n, path: `${parent}/${n.name}`, ...(n.children && { children: rebase(n.children, `${parent}/${n.name}`) }) }));
      const relative = hostPath(path);
      return rebase(nodes, relative === '.' ? displayRoot : `${displayRoot}/${relative}`);
    },
    readFile: async path => {
      const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(await bytes(path));
      const noticeKey = JSON.stringify([`remote||${satelliteId}||${projectId}`, displayRoot, path]);
      try {
        const eligibility = await request({ op: 'saveCheck', path });
        saveNotices.set(noticeKey, eligibility?.supported ? LARGE_SAVE_NOTICE : `${LARGE_SAVE_NOTICE} Large save unavailable: ${remoteLargeSaveUnavailableReason(eligibility?.reason)}.`);
      } catch { saveNotices.set(noticeKey, `${LARGE_SAVE_NOTICE} Large save eligibility is unavailable.`); }
      return text;
    },
    readBinary: async path => {
      const data = await bytes(path);
      let binary = '';
      for (let i = 0; i < data.length; i += 8192) binary += String.fromCharCode(...data.subarray(i, i + 8192));
      const ext = path.split('.').pop()?.toLowerCase() ?? '';
      const mime: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', ico: 'image/x-icon', bmp: 'image/bmp', pdf: 'application/pdf', mp4: 'video/mp4', mp3: 'audio/mpeg', wav: 'audio/wav' };
      return `data:${mime[ext] ?? 'application/octet-stream'};base64,${btoa(binary)}`;
    },
    stat: path => request({ op: 'stat', path }),
    writeFile: async (path, content) => {
      const data = new TextEncoder().encode(content);
      const key = keyOf(path);
      if (data.length > LIMIT.stagedWriteBytes) throw new Error('Remote saves support up to 8 MiB. The host file is unchanged; keep the draft open to copy or reduce it.');
      const pending = pendingSaves.get(key);
      if (pending) {
        // A previous commit has an uncertain answer. Query only; never repeat the mutation.
        const status = await request({ op: 'saveStatus', path, session: pending.session });
        if (status.state !== 'committed') {
          if (status.state === 'failed' || status.state === 'aborted') { pendingSaves.delete(key); notifyPending(); }
          throw new Error(`Save ${pending.session}: ${status.state} (${status.reason === undefined ? 'query again after reconnecting' : remoteLargeSaveUnavailableReason(status.reason)}). Draft retained; no save was repeated.`);
        }
        const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data))).map(n => n.toString(16).padStart(2, '0')).join('');
        if (status.version) readVersions.set(key, { version: status.version, readToken: status.readToken ?? '' });
        if (digest !== pending.digest) throw new Error('The previous save committed, but this newer draft was not sent. Review the current host file to start a distinct save intent.');
        pendingSaves.delete(key); notifyPending();
        return;
      }
      if (data.length <= LIMIT.writeBytes) { await request({ op: 'write', path, content }); readVersions.delete(key); return; }
      const original = readVersions.get(key);
      if (!original?.readToken) throw new Error('Reopen this host file to bind a large save to its original version. Your draft remains open.');
      const eligibility = await request({ op: 'saveCheck', path });
      if (!eligibility?.supported) throw new Error(`Large save unavailable: ${remoteLargeSaveUnavailableReason(eligibility?.reason)}. Host file unchanged; draft retained.`);
      if (pendingSaves.size >= 128) throw new Error('Too many unresolved saves. Query or resolve earlier saves before starting another upload.');
      const session = crypto.randomUUID();
      const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data))).map(n => n.toString(16).padStart(2, '0')).join('');
      let committing = false;
      let status: RemoteSaveDisposition;
      try {
        await request({ op: 'saveBegin', path, session, total: data.length, digest, version: original.version, readToken: original.readToken });
        for (let offset = 0; offset < data.length; offset += LIMIT.chunkBytes) {
          await request({ op: 'saveChunk', path, session, offset, data: encoded(data.subarray(offset, offset + LIMIT.chunkBytes)) });
        }
        committing = true; pendingSaves.set(key, { session, digest }); notifyPending();
        status = await request({ op: 'saveCommit', path, session });
      } catch (error) {
        if (!committing) {
          try { await request({ op: 'saveAbort', path, session }); } catch { /* Host idle expiry owns cleanup after connection loss. */ }
          throw error;
        }
        try { status = await request({ op: 'saveStatus', path, session }); }
        catch { throw new Error(`Save outcome uncertain (${session}). Draft retained. Save again after reconnecting to query its status; the mutation will not be repeated.`); }
      }
      if (status.state !== 'committed') {
        if (status.state === 'failed' || status.state === 'aborted') { pendingSaves.delete(key); notifyPending(); }
        throw new Error(`Save ${session}: ${status.state} (${status.reason === undefined ? 'not committed' : remoteLargeSaveUnavailableReason(status.reason)}). Draft retained; no save was repeated.`);
      }
      pendingSaves.delete(key); notifyPending();
      if (status.version && status.readToken) readVersions.set(key, { version: status.version, readToken: status.readToken });
      else readVersions.delete(key);
    },
    mkdir: async path => { await request({ op: 'mkdir', path }); },
    delete: async path => { await request({ op: 'delete', path }); },
    rename: async (path, destination) => { await request({ op: 'rename', path, destination }); },
    copy: async (path, destination) => { await request({ op: 'copy', path, destination }); },
    search: (query, options) => request({ op: 'search', query, options }),
    showInFolder: async () => { throw new Error('not_supported'); },
    forRoot: () => { throw new Error('not_supported'); },
    watch: (glob, callback) => watch.watch(glob, callback),
  };
  const watch = attachRemoteWatch(api, satelliteId, { projectId, ...(hostRoot !== undefined && { root: hostRoot }), ...(agentId && { agentId }) }, displayRoot, watchPermission);
  Object.defineProperty(api, SAVE_REVIEW, { value: capability, enumerable: true });
  return api;
}

export function useSelectedRemoteFileScope(projectId: string | undefined) {
  const selectedId = useAgentStore(s => s.activeAgentId);
  const agent = useRemoteProjectStore(s => selectedId ? s.remoteAgents[selectedId] : undefined);
  const projectScopeId = useChromeStore(s => s.projectScopeId);
  return projectId && agent?.projectId === projectId && projectScopeId !== projectId
    ? { cwd: agent.worktreePath ?? '__remote__', agentId: agent.id, isWorktree: !!agent.worktreePath }
    : null;
}

/** Scope rebinding retains the captured plugin permission closure. */
export function rebindRemoteFiles(original: object, satelliteId: string, projectId: string, root?: string, agentId?: string) {
  return remoteFiles(satelliteId, projectId, root, agentId, remoteWatchCapability(original)?.permission);
}
