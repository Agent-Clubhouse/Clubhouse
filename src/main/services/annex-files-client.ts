/** Another computer's project files, and whether a shell on it is busy. */
import { ANNEX_FILE_LIMITS, type RemoteFileRequest, type RemoteFileResults } from '../../shared/annex-files';
import type { AnnexSend } from './annex-parity-call';

export function fileCalls(send: AnnexSend) {
  async function requestFileOperation<K extends RemoteFileRequest['op']>(fingerprint: string, projectId: string, request: RemoteFileRequest & { op: K }): Promise<RemoteFileResults[K]> {
    const response = await send(fingerprint, {
      method: 'POST', path: `/api/v1/projects/${encodeURIComponent(projectId)}/files/operation`,
      body: JSON.stringify(request), headers: { 'content-type': 'application/json' },
      timeoutMs: 30_000, maxResponseBytes: 4 * 1024 * 1024,
    });
    if (response.status !== 200) {
      let code = 'file_operation_failed';
      try { code = JSON.parse(response.body.toString('utf8')).error ?? code; } catch { /* telemetry-exempt: a legacy refusal need not be JSON; the default code stands. */ }
      throw new Error(response.status === 404 && code !== 'ENOENT' ? 'not_supported' : code);
    }
    return JSON.parse(response.body.toString('utf8')) as RemoteFileResults[K];
  }

  function requestFileTree(fingerprint: string, projectId: string, options?: { path?: string; depth?: number; includeHidden?: boolean }): Promise<unknown[]> {
    const params = new URLSearchParams();
    if (options?.path) params.set('path', options.path);
    if (options?.depth !== undefined) params.set('depth', String(options.depth));
    if (options?.includeHidden) params.set('includeHidden', 'true');
    const qs = params.toString() ? `?${params.toString()}` : '';
    return send(fingerprint, { method: 'GET', path: `/api/v1/projects/${encodeURIComponent(projectId)}/files/tree${qs}`, timeoutMs: 10_000, maxResponseBytes: 4 * 1024 * 1024 }).then(response => {
      if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
      const value: unknown = JSON.parse(response.body.toString('utf8'));
      if (!Array.isArray(value)) throw new Error('invalid_tree');
      return value;
    });
  }

  /**
   * The existing whole-text read contract, including peers without file operations.
   * Editors that need chunk/version/root binding use requestFileOperation instead.
   */
  function requestFileRead(fingerprint: string, projectId: string, path: string): Promise<string> {
    return send(fingerprint, {
      method: 'GET', path: `/api/v1/projects/${encodeURIComponent(projectId)}/files/read?path=${encodeURIComponent(path)}`,
      timeoutMs: 10_000, maxResponseBytes: ANNEX_FILE_LIMITS.reviewBytes,
    }).then((response) => {
      if (response.status !== 200) {
        let code = `HTTP ${response.status}`;
        try {
          const error: unknown = JSON.parse(response.body.toString('utf8'));
          if (error && typeof error === 'object' && 'error' in error && typeof error.error === 'string') code = error.error;
        } catch { /* telemetry-exempt: a legacy refusal need not be JSON; preserve the HTTP failure. */ }
        throw new Error(code);
      }
      return response.body.toString('utf8');
    });
  }

  /**
   * Whether a shell on a satellite is running a command (#4669). Anything short of
   * the host saying it isn't, an older host included, counts as running one.
   */
  async function requestShellBusy(fingerprint: string, sessionId: string): Promise<boolean> {
    try {
      const response = await send(fingerprint, {
        method: 'GET', path: `/api/v1/agents/${encodeURIComponent(sessionId)}/shell-busy`, timeoutMs: 10_000, maxResponseBytes: 1024,
      });
      return response.status !== 200 || (JSON.parse(response.body.toString('utf8')) as { busy?: unknown } | null)?.busy !== false;
    } catch {
      // telemetry-exempt: unreachable or unreadable keeps the shell, as an unknown foreground process does.
      return true;
    }
  }

  return {
    requestFileOperation, requestFileTree, requestFileRead, requestShellBusy,
  };
}
