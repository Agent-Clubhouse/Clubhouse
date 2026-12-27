/** Read-only local preview, retired on every target/request lifetime. No automatic Save. */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { textRole } from '../../components/typography';
import type { LegacyPatchExportPreview } from '../../../shared/legacy-patch-export';
import { ipcErrorMessage } from '../../utils/ipc-error';
export function useLegacyPatchPreview(project: string | undefined, agent: string | undefined, enabled: boolean) {
  const [revision, update] = useState(0), target = useMemo(() => ({ project, agent, enabled, revision }), [project, agent, enabled, revision]);
  const [state, set] = useState<{ target: typeof target; preview?: LegacyPatchExportPreview; error?: string }>();
  useEffect(() => {
    let live = true;
    if (target.project && target.agent && target.enabled) {
      window.clubhouse.agent.previewDeletePatchExport(target.project, target.agent).then(preview => { if (live) set({ target, preview }); }, error => {
        if (live) set({ target, error: ipcErrorMessage(error) || 'The original export exclusions could not be verified; nothing was deleted.' });
      });
    }
    return () => { live = false; };
  }, [target]);
  return { preview: state?.target === target ? state.preview : undefined, error: state?.target === target ? state.error : undefined, refresh: useCallback(() => update(value => value + 1), []) };
}
export function LegacyIgnoredNotice({ preview, error }: { preview?: LegacyPatchExportPreview; error?: string }) {
  if (error) return <div role="status" className={`${textRole.compact} mt-1`}>{error}</div>;
  if (!preview) return <div role="status" className={`${textRole.compact} mt-1`}>Checking export exclusions…</div>;
  const ignored = preview.ignored;
  if (!ignored.files && !ignored.folders) return null;
  return <div className={`${textRole.compact} mt-1`} data-testid="legacy-ignored-notice">
    <div>Not saved: {ignored.files} ignored files and {ignored.folders} ignored folders.</div>
    {ignored.namedFiles.map(name => <div key={`file:${name}`}>{name}</div>)}
    {ignored.moreNamedFiles > 0 && <div>+{ignored.moreNamedFiles} more files</div>}
    {ignored.otherFiles > 0 && <div>{ignored.otherFiles} other ignored files</div>}
    {ignored.folderNames.map(name => <div key={`folder:${name}`}>{name}</div>)}
    {ignored.moreFolders > 0 && <div>+{ignored.moreFolders} more folders</div>}
    {ignored.folders > 0 && <div>folders listed are not saved, including everything inside them</div>}
  </div>;
}
