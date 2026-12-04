/**
 * CanvasDeleteDialog: confirms deleting a canvas that has something on it (#4467).
 * Cancel is focused first, so Enter or a stray click on the tab strip can't delete.
 */

import React, { useRef } from 'react';
import { Modal } from '../../../components/Modal';
import { Button } from '../../../components/Button';

interface CanvasDeleteDialogProps {
  canvasName: string;
  cardCount: number;
  terminalCount: number;
  connectionCount: number;
  /** False where this computer can't keep a copy (a canvas owned by another computer). */
  canUndo: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

export function CanvasDeleteDialog({ canvasName, cardCount, terminalCount, connectionCount, canUndo, onConfirm, onCancel }: CanvasDeleteDialogProps) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const parts = [`removes ${plural(cardCount, 'card', 'cards')}`];
  if (terminalCount > 0) parts.push(`closes ${plural(terminalCount, 'terminal', 'terminals')}`);
  if (connectionCount > 0) parts.push(`removes ${plural(connectionCount, 'connection', 'connections')}`);
  const summary = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0];
  return (
    // Stop mousedown here: React bubbles portal events through this tree, and
    // the canvas workspace would read a click in the dialog as a board click.
    <div onMouseDown={(e) => e.stopPropagation()}>
      <Modal
        open
        onClose={onCancel}
        title={`Delete ${canvasName}?`}
        width="w-[380px]"
        backdropTestId="canvas-delete-dialog"
        initialFocusRef={cancelRef}
        aria-describedby="canvas-delete-dialog-summary"
        footer={
          <>
            <Button kind="quiet" ref={cancelRef} onClick={onCancel} data-testid="canvas-delete-cancel">Cancel</Button>
            <Button kind="danger-solid" onClick={onConfirm} data-testid="canvas-delete-confirm">Delete canvas</Button>
          </>
        }
      >
        <p id="canvas-delete-dialog-summary" className="text-xs text-ctp-subtext1">
          Deleting this canvas {summary}.{' '}
          {canUndo
            ? (terminalCount > 0 ? 'You can undo it right after, but closed terminals are not restored.' : 'You can undo it right after.')
            : 'This canvas belongs to another computer and can’t be restored here.'}
        </p>
      </Modal>
    </div>
  );
}
