import { useCallback, useEffect, useState } from 'react';
import { useRead } from '../../../hooks/useRead';

const anyProject = () => true;

/** Re-read on a relevant project change or an explicit reload. */
export function useConfigReload(projectPath: string | undefined, concerns: (changedPath: string, projectPath: string) => boolean) {
  const [nonce, setNonce] = useState(0);
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  useEffect(() => {
    if (!projectPath) return;
    return window.clubhouse.agent.onConfigsChanged?.((changed) => { if (concerns(changed, projectPath)) reload(); });
  }, [projectPath, concerns, reload]);
  return [nonce, reload] as const;
}

/** Helpers may belong to any project, including one outside the open rail. */
export function useConfigList<T>(projectPath: string | undefined, read: (projectPath: string) => Promise<unknown>, keys: unknown[]): [T[] | null, () => void] {
  const [nonce, reload] = useConfigReload(projectPath, anyProject);
  // A failed read says there are no helpers rather than break details.
  const [list] = useRead<T[] | null>(!!projectPath, async () => {
    const found = await read(projectPath!);
    return Array.isArray(found) ? found as T[] : [];
  }, null, [projectPath, ...keys, nonce], []);
  return [list, reload];
}
