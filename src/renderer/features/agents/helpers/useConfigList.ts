import { useCallback, useEffect, useState } from 'react';
import { useRead } from '../../../hooks/useRead';

/** Agent configs `read` from main: again when a project's configs change that `concerns` this one, when `keys` change, and on the returned call. */
export function useConfigList<T>(projectPath: string | undefined, read: (projectPath: string) => Promise<unknown>, keys: unknown[],
  concerns: (changedPath: string, projectPath: string) => boolean = () => true): [T[] | null, () => void] {
  const [nonce, setNonce] = useState(0);
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  useEffect(() => {
    if (!projectPath) return;
    return window.clubhouse.agent.onConfigsChanged?.((changed) => { if (concerns(changed, projectPath)) reload(); });
  }, [projectPath]);
  // A failed read says there are no helpers rather than break details.
  const [list] = useRead<T[] | null>(!!projectPath, async () => {
    const found = await read(projectPath!);
    return Array.isArray(found) ? found as T[] : [];
  }, null, [projectPath, ...keys, nonce], []);
  return [list, reload];
}
