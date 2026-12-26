import React, { useCallback, useState, useRef, useLayoutEffect } from 'react';
import type { CanvasInstance } from './canvas-types';
import { PopupMenu, type MenuEntry } from '../../../components/PopupMenu';
import { Button } from '../../../components/Button';
import { Tooltip } from '../../../components/Tooltip';
import { moveTab } from '../../../components/radioGroup';
import { PopOutIcon } from '../../../features/agents/useAgentRowActions';
import { CanvasDeleteDialog } from './CanvasDeleteDialog';
import { isShellTerminalView } from './canvas-bindings';

/** 'copy_failed': the Undo copy couldn't be saved, so nothing was deleted. */
export type RemoveCanvasResult = 'deleted' | 'copy_failed';

interface CanvasTabBarProps {
  canvases: CanvasInstance[];
  activeCanvasId: string;
  onSelectCanvas: (canvasId: string) => void;
  onAddCanvas: () => void;
  /**
   * Deletes the canvas. Called at once for a canvas known to be empty, otherwise after the user confirms.
   * `withoutCopy` deletes with no Undo copy, after saving one failed.
   */
  onRemoveCanvas: (canvasId: string, options?: { withoutCopy?: boolean }) => void | Promise<RemoveCanvasResult>;
  onRenameCanvas: (canvasId: string, name: string) => void;
  onPopOutCanvas?: (canvasId: string, canvasName: string) => void;
  /** What deleting this canvas also removes, and whether it can be undone here. */
  describeDeletion?: (canvasId: string) => { connectionCount: number; canUndo: boolean; contentsKnown?: boolean };
}

const PlusIcon = (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
    <line x1="12" y1="5" x2="12" y2="19" />
    <line x1="5" y1="12" x2="19" y2="12" />
  </svg>
);

/**
 * The canvas strip (#2020): a 34px row of canvases styled like the title-bar
 * tabs, a labeled New canvas button, and pop out on the right.
 */
export function CanvasTabBar({
  canvases,
  activeCanvasId,
  onSelectCanvas,
  onAddCanvas,
  onRemoveCanvas,
  onRenameCanvas,
  onPopOutCanvas,
  describeDeletion,
}: CanvasTabBarProps) {
  const activeCanvas = canvases.find((c) => c.id === activeCanvasId);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<'saving' | 'copy_failed' | null>(null);
  const confirmingCanvas = confirming ? canvases.find((c) => c.id === confirming) : undefined;
  const tabList = useRef<HTMLDivElement>(null);
  const removing = useRef<string | null>(null);
  // Once the tab (and the dialog's return target) is gone, follow the store's selection.
  useLayoutEffect(() => {
    if (!removing.current || canvases.some((c) => c.id === removing.current)) return;
    removing.current = null;
    if (document.activeElement === document.body) {
      tabList.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
    }
  }, [canvases]);

  // An empty canvas has nothing to lose, so it goes in one click; anything else asks first.
  // Only a board this computer owns and has loaded can say it's empty: a controller's other tabs are stubs with no cards.
  const requestDelete = (canvas: CanvasInstance) => {
    removing.current = canvas.id;
    if (canvas.views.length === 0 && describeDeletion?.(canvas.id).contentsKnown === true) void onRemoveCanvas(canvas.id);
    else { setDeleting(null); setConfirming(canvas.id); }
  };
  const closeDialog = () => { setConfirming(null); setDeleting(null); };
  const confirmDelete = async (canvasId: string, options?: { withoutCopy?: boolean }) => {
    setDeleting('saving');
    const result = await (options ? onRemoveCanvas(canvasId, options) : onRemoveCanvas(canvasId));
    if (result === 'copy_failed') setDeleting('copy_failed');
    else closeDialog();
  };

  return (
    <div
      className="flex items-center gap-0.5 h-[34px] px-1.5 bg-ctp-base border-b border-surface-0 flex-shrink-0"
      data-testid="canvas-tab-bar"
    >
      {/* Tabs scroll on their own so the buttons on the right stay pinned. */}
      <div ref={tabList} role="tablist" aria-label="Canvases" onKeyDown={moveTab} className="flex items-center gap-0.5 overflow-x-auto min-w-0">
        {canvases.map((canvas) => (
          <CanvasTab
            key={canvas.id}
            canvas={canvas}
            active={canvas.id === activeCanvasId}
            canClose={canvases.length > 1}
            onSelect={() => onSelectCanvas(canvas.id)}
            onRemove={() => requestDelete(canvas)}
            onRename={(name) => onRenameCanvas(canvas.id, name)}
            onPopOut={onPopOutCanvas ? () => onPopOutCanvas(canvas.id, canvas.name) : undefined}
          />
        ))}
      </div>
      <Button
        kind="ghost"
        icon={PlusIcon}
        onClick={onAddCanvas}
        className="ml-1.5"
        data-testid="canvas-add-button"
      >
        New canvas
      </Button>
      <span className="flex-1" />
      {onPopOutCanvas && activeCanvas && (
        <Tooltip content="Pop out canvas">
          <Button
            kind="quiet"
            icon={<PopOutIcon />}
            onClick={() => onPopOutCanvas(activeCanvas.id, activeCanvas.name)}
            aria-label="Pop out canvas"
            data-testid="canvas-tab-popout"
          />
        </Tooltip>
      )}
      {confirmingCanvas && (
        <CanvasDeleteDialog
          canvasName={confirmingCanvas.name}
          cardCount={confirmingCanvas.views.length}
          terminalCount={confirmingCanvas.views.filter(isShellTerminalView).length}
          connectionCount={describeDeletion?.(confirmingCanvas.id).connectionCount ?? 0}
          canUndo={describeDeletion?.(confirmingCanvas.id).canUndo ?? false}
          contentsKnown={describeDeletion?.(confirmingCanvas.id).contentsKnown === true}
          busy={deleting === 'saving'}
          copyFailed={deleting === 'copy_failed'}
          onCancel={() => { removing.current = null; closeDialog(); }}
          onConfirm={() => { void confirmDelete(confirmingCanvas.id); }}
          onDeleteWithoutUndo={() => { void confirmDelete(confirmingCanvas.id, { withoutCopy: true }); }}
        />
      )}
    </div>
  );
}

// ── Individual tab ─────────────────────────────────────────────────────

interface CanvasTabProps {
  canvas: CanvasInstance;
  active: boolean;
  canClose: boolean;
  onSelect: () => void;
  onRemove: () => void;
  onRename: (name: string) => void;
  onPopOut?: () => void;
}

function CanvasTab({ canvas, active, canClose, onSelect, onRemove, onRename, onPopOut }: CanvasTabProps) {
  const [editing, setEditing] = useState(false);
  const [editValue, setEditValue] = useState(canvas.name);
  const tabRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const returnToTab = useRef(false);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null);

  useLayoutEffect(() => {
    if (editing && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    } else if (returnToTab.current) {
      returnToTab.current = false;
      tabRef.current?.focus();
    }
  }, [editing]);

  const startRename = useCallback(() => {
    setEditValue(canvas.name);
    setEditing(true);
  }, [canvas.name]);

  const handleDoubleClick = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    startRename();
  }, [startRename]);

  const commitRename = useCallback(() => {
    const trimmed = editValue.trim();
    if (trimmed && trimmed !== canvas.name) {
      onRename(trimmed);
    }
    setEditing(false);
  }, [editValue, canvas.name, onRename]);

  const handleRenameKey = useCallback((e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229 || (e.key !== 'Enter' && e.key !== 'Escape')) return;
    e.preventDefault();
    e.stopPropagation();
    returnToTab.current = true;
    if (e.key === 'Enter') commitRename();
    else setEditing(false);
  }, [commitRename]);

  const handleTabKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget || editing || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'F2') return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'F2') startRename();
    else onSelect();
  };

  const handleContextMenu = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setContextMenu({ x: e.clientX, y: e.clientY });
  }, []);

  const menuItems: MenuEntry[] = [
    { id: 'rename', label: 'Rename', onSelect: startRename },
    ...(onPopOut ? [{ id: 'popout', label: 'Pop out', onSelect: onPopOut }] : []),
    ...(canClose ? [{ id: 'delete', label: 'Delete canvas', danger: true, onSelect: onRemove }] : []),
  ];

  return (
    <>
      <div
        ref={tabRef}
        role="tab"
        aria-label={canvas.name}
        aria-selected={active}
        tabIndex={active && !editing ? 0 : -1}
        onKeyDown={handleTabKey}
        className={`group relative flex-shrink-0 max-w-[200px] h-7 px-2.5 rounded-md flex items-center gap-1.5 text-xs cursor-pointer select-none transition-colors duration-100 focus-ring-inset ${
          active ? 'bg-surface-0 text-ctp-text' : 'text-ctp-subtext0 hover:bg-surface-0 hover:text-ctp-text'
        }`}
        onClick={onSelect}
        onDoubleClick={handleDoubleClick}
        onContextMenu={handleContextMenu}
        data-testid={`canvas-tab-${canvas.id}`}
      >
        {editing ? (
          <input
            ref={inputRef}
            aria-label={`Rename ${canvas.name}`}
            value={editValue}
            onChange={(e) => setEditValue(e.target.value)}
            onBlur={commitRename}
            onKeyDown={handleRenameKey}
            onClick={(e) => e.stopPropagation()}
            className="bg-transparent focus-ring-inset rounded-sm text-xs text-ctp-text w-full min-w-[40px]"
            data-testid="canvas-tab-rename-input"
          />
        ) : (
          <span className="truncate">{canvas.name}</span>
        )}

        {!editing && canClose && (
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); onRemove(); }}
            // On an inactive tab the × only appears on hover; until then it
            // takes no clicks and no Tab stop (the tab menu has Delete canvas).
            tabIndex={active ? undefined : -1}
            className={`w-4 h-4 -mr-1 flex-shrink-0 flex items-center justify-center rounded text-ctp-overlay1 hover:bg-surface-1 hover:text-ctp-text focus-ring ${
              active ? '' : 'opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto'
            }`}
            aria-label={`Delete ${canvas.name}`}
            data-testid="canvas-tab-close"
          >
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        )}
      </div>

      {contextMenu && (
        <PopupMenu
          items={menuItems}
          position={contextMenu}
          label={canvas.name}
          testId="canvas-tab-menu"
          onClose={() => setContextMenu(null)}
        />
      )}
    </>
  );
}
