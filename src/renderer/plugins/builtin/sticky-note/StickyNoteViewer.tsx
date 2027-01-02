import React, { useMemo } from 'react';
import { renderMarkdownSafe } from '../../../utils/safe-markdown';
import type { NoteColor } from './StickyNoteCanvasWidget';

// Full class names spelled out so Tailwind includes them in the build.
const COLOR_DOT_CLASSES: Record<NoteColor, string> = {
  yellow: 'bg-ctp-warning/60 border-ctp-warning',
  blue:   'bg-ctp-accent/60 border-ctp-accent',
  green:  'bg-ctp-success/60 border-ctp-success',
  pink:   'bg-ctp-error/60 border-ctp-error',
};

interface StickyNoteViewerProps {
  content: string;
  color: NoteColor;
  noteColors: NoteColor[];
  onEdit: () => void;
  onColorChange: (color: NoteColor) => void;
}

export function StickyNoteViewer({ content, color, noteColors, onEdit, onColorChange }: StickyNoteViewerProps) {
  const html = useMemo(() => renderMarkdownSafe(content), [content]);

  return (
    <div className="flex flex-col h-full" data-testid="sticky-note-viewer">
      <div className="flex items-center justify-end gap-1.5 px-2 py-1 border-b border-surface-1 shrink-0">
        {noteColors.map((c) => (
          <button
            key={c}
            title={c}
            className={`w-4 h-4 rounded-full border ${COLOR_DOT_CLASSES[c]} ${
              c === color ? 'ring-1 ring-ctp-text ring-offset-1 ring-offset-transparent' : ''
            }`}
            onClick={() => onColorChange(c)}
            data-testid={`sticky-note-color-${c}`}
          />
        ))}
      </div>
      <div
        className="flex-1 overflow-auto p-3 text-xs text-ctp-text sticky-note-prose cursor-text"
        dangerouslySetInnerHTML={{ __html: html }}
        onClick={onEdit}
        data-testid="sticky-note-content"
      />
    </div>
  );
}
