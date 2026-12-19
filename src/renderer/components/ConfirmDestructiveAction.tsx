import { Button } from './Button';
import { Modal } from './Modal';

interface Props {
  open: boolean;
  title: string;
  description: string;
  confirmLabel?: string;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDestructiveAction({
  open,
  title,
  description,
  confirmLabel = 'Remove',
  onConfirm,
  onCancel,
}: Props) {
  return (
    <Modal
      open={open}
      onClose={onCancel}
      title={title}
      footer={
        <>
          <Button
            kind="ghost"
            onClick={onCancel}
            data-testid="confirm-destructive-cancel"
          >
            Cancel
          </Button>
          <Button
            kind="danger-solid"
            onClick={onConfirm}
            data-testid="confirm-destructive-confirm"
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      <p className="text-sm text-ctp-subtext1">{description}</p>
    </Modal>
  );
}
