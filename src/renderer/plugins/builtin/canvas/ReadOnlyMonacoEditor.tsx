import React, { useEffect, useRef } from 'react';
import { FILE_EDITOR_OPTIONS, MonacoLoadState, useMonacoSurface } from '../files/monaco-surface';
import { EXT_TO_LANG } from '../files/file-icons';
import { revealLocation, type EditorLocation } from '../files/reveal-location';

/** Detect Monaco language from a file path's extension */
export function languageFromPath(filePath: string): string {
  const baseName = filePath.split('/').pop()?.toLowerCase() ?? '';
  const dot = baseName.lastIndexOf('.');
  const ext = dot > 0 ? baseName.slice(dot + 1) : '';
  // For dotfiles like .env or .gitignore, strip leading dot and check as extension
  const dotfileExt = baseName.startsWith('.') && dot === 0 ? baseName.slice(1) : '';
  return EXT_TO_LANG[ext] || EXT_TO_LANG[baseName] || EXT_TO_LANG[dotfileExt] || 'plaintext';
}

interface ReadOnlyMonacoEditorProps {
  value: string;
  filePath: string;
  readOnly?: boolean;
  onSave?: (content: string) => void | Promise<void>;
  /** A place to show and select: past the end it stops at the last line. */
  reveal?: EditorLocation;
  /** Unsaved text to open with in place of `value`, when the editor is created. */
  draft?: string;
  /** The editor's text after each edit. */
  onChange?: (content: string) => void;
}

export function ReadOnlyMonacoEditor({ value, filePath, readOnly = true, onSave, reveal, draft, onChange }: ReadOnlyMonacoEditorProps) {
  // Latest props for the async editor creation and the Cmd+S handler — props can
  // change while Monaco is loading, and the keybinding outlives the mount render.
  const latestPropsRef = useRef({ value, filePath, readOnly, onSave, reveal, draft, onChange });
  latestPropsRef.current = { value, filePath, readOnly, onSave, reveal, draft, onChange };
  /** File the editor's current model was created for. */
  const modelPathRef = useRef<string | null>(null);

  const { containerRef, editorRef, monacoRef, loading, loadError } = useMonacoSurface({
    name: 'ReadOnlyMonacoEditor',
    create: (m, container, theme) => {
      const latest = latestPropsRef.current;
      const model = m.editor.createModel(latest.draft ?? latest.value, languageFromPath(latest.filePath));
      modelPathRef.current = latest.filePath;
      return m.editor.create(container, {
        ...FILE_EDITOR_OPTIONS,
        model,
        theme,
        readOnly: latest.readOnly,
        fontSize: 12,
        padding: { top: 4 },
        fixedOverflowWidgets: false,
        stickyScroll: { enabled: true, maxLineCount: 3 },
        lineNumbers: 'on',
        lineNumbersMinChars: 3,
        domReadOnly: latest.readOnly,
      });
    },
    onReady: (editor, m) => {
      // Ctrl/Cmd+S to save when editable
      editor.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.KeyS, () => {
        const { onSave: save, filePath: currentPath, readOnly: isReadOnly } = latestPropsRef.current;
        // Never write a model's content to a different file than it was loaded from
        if (!save || isReadOnly || modelPathRef.current !== currentPath) return;
        const content = editor.getModel()?.getValue() ?? '';
        Promise.resolve(save(content)).catch((err) => {
          console.error('[ReadOnlyMonacoEditor] Save failed:', err);
        });
      });

      editor.onDidChangeModelContent?.(() => {
        const { onChange: changed, filePath: currentPath } = latestPropsRef.current;
        if (changed && modelPathRef.current === currentPath) changed(editor.getModel()?.getValue() ?? '');
      });

      if (latestPropsRef.current.reveal) revealLocation(editor, latestPropsRef.current.reveal);
    },
    ownModels: (editor) => [editor.getModel()],
  });

  // Toggle readOnly when prop changes
  useEffect(() => {
    if (!editorRef.current) return;
    editorRef.current.updateOptions({ readOnly, domReadOnly: readOnly });
  }, [readOnly]);

  // Update content & language when filePath or value changes
  useEffect(() => {
    if (!editorRef.current || !monacoRef.current) return;
    const m = monacoRef.current;
    const editor = editorRef.current;
    const oldModel = editor.getModel();
    // Already showing this text (it was just saved): keep the cursor, scroll and undo history.
    if (modelPathRef.current === filePath && oldModel?.getValue() === value) return;

    const language = languageFromPath(filePath);
    const newModel = m.editor.createModel(value, language);
    editor.setModel(newModel);
    modelPathRef.current = filePath;
    oldModel?.dispose();

    // Reset scroll position for new file
    editor.setScrollTop(0);
    editor.setScrollLeft(0);
    const target = latestPropsRef.current.reveal;
    if (target) revealLocation(editor, target);
  }, [filePath, value]);

  // A new place in the same file
  useEffect(() => {
    if (!editorRef.current || !reveal) return;
    revealLocation(editorRef.current, reveal);
  }, [reveal?.line, reveal?.column]);

  return (
    <div ref={containerRef} className="w-full h-full" style={{ position: 'relative' }}>
      <MonacoLoadState loading={loading} loadError={loadError} loadingText="Loading…" what="editor" />
    </div>
  );
}
