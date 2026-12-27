import { useState, useEffect, useCallback } from 'react';
import { textRole } from '../../components/typography';
import { Modal } from '../../components/Modal';
import { Spinner } from '../../components/Spinner';
import { settingsInput, settingsLabel } from './SettingsLayout';
import { Button } from '../../components/Button';

interface ResetProjectDialogProps {
  projectName: string;
  title: string;
  /** What the reset deletes, shown above the file list. */
  effects: string;
  confirmLabel: string;
  failureMessage: string;
  /** Lists what is in .clubhouse now. Read again whenever this function changes, so keep it stable. */
  listFiles: () => Promise<string[]>;
  /** Resolves false when .clubhouse could not be deleted; the dialog then stays open and says so. */
  onConfirm: () => Promise<boolean>;
  onCancel: () => void;
  /** Blocks every control until the reset answers. Leave it off when `onConfirm` may never settle. */
  lockWhileResetting?: boolean;
}

/** Confirms deleting a project's .clubhouse folder, here or on a paired computer. */
export function ResetProjectDialog({
  projectName, title, effects, confirmLabel, failureMessage, listFiles, onConfirm, onCancel, lockWhileResetting = false,
}: ResetProjectDialogProps) {
  const [files, setFiles] = useState<string[]>([]);
  const [confirmText, setConfirmText] = useState('');
  const [loading, setLoading] = useState(true);
  const [resetting, setResetting] = useState(false);
  const [listFailed, setListFailed] = useState(false);
  const [deleteFailed, setDeleteFailed] = useState(false);

  const loadFiles = useCallback(() => {
    setLoading(true);
    return listFiles().then(
      (result: string[]) => { setFiles(result); setListFailed(false); },
      // telemetry-exempt: show a fixed line; project paths and raw IPC errors stay private.
      () => setListFailed(true),
    ).finally(() => setLoading(false));
  }, [listFiles]);

  useEffect(() => { void loadFiles(); }, [loadFiles]);

  const locked = lockWhileResetting && resetting;
  const canConfirm = !locked && confirmText === projectName;

  const handleConfirm = async () => {
    setResetting(true);
    setDeleteFailed(false);
    if (!(await onConfirm())) {
      setDeleteFailed(true);
      // The delete may have stopped partway, so list what is on disk now.
      await loadFiles();
    }
    setResetting(false);
  };

  return (
    <Modal open={true} busy={locked} onClose={onCancel} title={title} width="w-[440px] max-w-[calc(100vw-2rem)]" footer={
      <>
        <Button onClick={onCancel} disabled={locked} kind="ghost">
          Cancel
        </Button>
        <Button onClick={() => void handleConfirm()} disabled={!canConfirm} kind="danger-solid">
          {confirmLabel}
        </Button>
      </>
    }>
      <div className="space-y-4">
        <p className={`${textRole.body} text-ctp-subtext1`}>{effects}</p>

        {/* File list */}
        <div>
          <div className={settingsLabel}>{deleteFailed ? 'Files left in .clubhouse/' : 'Files to delete in .clubhouse/'}</div>
          <div className="max-h-40 overflow-y-auto rounded-md bg-ctp-crust border border-surface-0 px-2.5 py-2">
            {loading ? (
              <span className={`flex items-center gap-2 ${textRole.help}`}><Spinner size="xs" />Loading…</span>
            ) : listFailed ? (
              <span className={textRole.help}>Couldn't list the files.</span>
            ) : files.length === 0 ? (
              <span className={textRole.help}>{deleteFailed ? 'No files could be listed in .clubhouse/' : 'No .clubhouse/ directory found'}</span>
            ) : (
              <ul className="space-y-0.5">
                {files.map((f) => (
                  <li key={f} className={`${textRole.caption} font-mono`}>{f}</li>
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
            disabled={locked}
            onChange={(e) => setConfirmText(e.target.value)}
            placeholder={projectName}
            className={`${settingsInput} w-full`}
            autoFocus
          />
        </div>

        {deleteFailed && (
          <p role="alert" className={textRole.error}>
            {failureMessage}
          </p>
        )}
      </div>

    </Modal>
  );
}
