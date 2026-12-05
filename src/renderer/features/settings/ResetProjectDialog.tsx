import { useState, useEffect, useCallback } from 'react';
import { Modal } from '../../components/Modal';
import { Spinner } from '../../components/Spinner';
import { settingsInput, settingsLabel } from './SettingsLayout';
import { Button } from '../../components/Button';
import { PROJECT_RESET_EFFECTS } from '../../../shared/remote-project-management';

interface ResetProjectDialogProps {
  projectName: string;
  projectPath: string;
  /** Resolves false when .clubhouse could not be deleted; the dialog then stays open and says so. */
  onConfirm: () => Promise<boolean>;
  onCancel: () => void;
}

export function ResetProjectDialog({ projectName, projectPath, onConfirm, onCancel }: ResetProjectDialogProps) {
  const [files, setFiles] = useState<string[]>([]);
  const [confirmText, setConfirmText] = useState('');
  const [loading, setLoading] = useState(true);
  const [listFailed, setListFailed] = useState(false);
  const [deleteFailed, setDeleteFailed] = useState(false);

  const loadFiles = useCallback(() => {
    setLoading(true);
    return window.clubhouse.project.listClubhouseFiles(projectPath).then(
      (result: string[]) => { setFiles(result); setListFailed(false); },
      // telemetry-exempt: show a fixed line; project paths and raw IPC errors stay private.
      () => setListFailed(true),
    ).finally(() => setLoading(false));
  }, [projectPath]);

  useEffect(() => { void loadFiles(); }, [loadFiles]);

  const canConfirm = confirmText === projectName;

  const handleConfirm = async () => {
    setDeleteFailed(false);
    if (await onConfirm()) return;
    setDeleteFailed(true);
    // The delete may have stopped partway, so list what is on disk now.
    await loadFiles();
  };

  return (
    <Modal open={true} onClose={onCancel} title="Reset project" width="w-[440px] max-w-[calc(100vw-2rem)]" footer={
      <>
        <Button onClick={onCancel} kind="ghost">
          Cancel
        </Button>
        <Button onClick={() => void handleConfirm()} disabled={!canConfirm} kind="danger-solid">
          Delete .clubhouse/ and close
        </Button>
      </>
    }>
      <div className="space-y-4">
        <p className="text-[13px] text-ctp-subtext1">{PROJECT_RESET_EFFECTS}</p>

        {/* File list */}
        <div>
          <div className={settingsLabel}>{deleteFailed ? 'Files left in .clubhouse/' : 'Files to delete in .clubhouse/'}</div>
          <div className="max-h-40 overflow-y-auto rounded-md bg-ctp-crust border border-surface-0 px-2.5 py-2">
            {loading ? (
              <span className="flex items-center gap-2 text-xs text-ctp-overlay1"><Spinner size="xs" />Loading…</span>
            ) : listFailed ? (
              <span className="text-xs text-ctp-overlay1">Couldn't list the files.</span>
            ) : files.length === 0 ? (
              <span className="text-xs text-ctp-overlay1">{deleteFailed ? 'No files could be listed in .clubhouse/' : 'No .clubhouse/ directory found'}</span>
            ) : (
              <ul className="space-y-0.5">
                {files.map((f) => (
                  <li key={f} className="text-xs font-mono text-ctp-subtext1">{f}</li>
                ))}
              </ul>
            )}
          </div>
        </div>

        {/* Confirmation input */}
        <div>
          <label htmlFor="reset-project-confirm" className={settingsLabel}>
            Type <span className="font-mono text-ctp-text">{projectName}</span> to confirm
          </label>
          <input
            id="reset-project-confirm"
            type="text"
            value={confirmText}
            onChange={(e) => setConfirmText(e.target.value)}
            placeholder={projectName}
            className={`${settingsInput} w-full`}
            autoFocus
          />
        </div>

        {deleteFailed && (
          <p role="alert" className="text-[13px] text-ctp-error">
            Couldn't delete .clubhouse, so the project was not closed. Some files may already be deleted.
          </p>
        )}
      </div>

    </Modal>
  );
}
