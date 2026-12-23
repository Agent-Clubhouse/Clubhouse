import React, { useEffect, useRef } from 'react';
import { EDITOR_FONT, MonacoLoadState, useMonacoSurface } from '../plugins/builtin/files/monaco-surface';

interface SettingsMonacoEditorProps {
  value: string;
  language: string;
  onChange: (value: string) => void;
  readOnly?: boolean;
  height?: string;
  /** Unique key to force editor re-creation */
  editorKey?: string;
}

export function SettingsMonacoEditor({
  value,
  language,
  onChange,
  readOnly = false,
  height = '240px',
  editorKey,
}: SettingsMonacoEditorProps) {
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const { containerRef, editorRef, loading, loadError } = useMonacoSurface({
    name: 'SettingsMonacoEditor',
    create: (m, container, theme) => m.editor.create(container, {
      value,
      language,
      theme,
      fontSize: 12,
      fontFamily: EDITOR_FONT,
      minimap: { enabled: false },
      wordWrap: 'on',
      automaticLayout: true,
      scrollBeyondLastLine: false,
      padding: { top: 6, bottom: 6 },
      lineNumbers: 'off',
      glyphMargin: false,
      folding: false,
      lineDecorationsWidth: 8,
      lineNumbersMinChars: 0,
      renderLineHighlight: 'none',
      overviewRulerBorder: false,
      scrollbar: {
        vertical: 'auto',
        horizontal: 'auto',
        verticalScrollbarSize: 6,
      },
      readOnly,
    }),
    onReady: (editor) => {
      editor.onDidChangeModelContent(() => {
        onChangeRef.current(editor.getValue());
      });
    },
  }, [editorKey, language]);

  // Sync value changes from outside
  useEffect(() => {
    if (editorRef.current && editorRef.current.getValue() !== value) {
      editorRef.current.setValue(value);
    }
  }, [value]);

  // Sync readOnly changes
  useEffect(() => {
    if (editorRef.current) {
      editorRef.current.updateOptions({ readOnly });
    }
  }, [readOnly]);

  return (
    <div
      ref={containerRef}
      className="w-full rounded-lg border border-surface-1 overflow-hidden"
      style={{ height, position: 'relative' }}
    >
      <MonacoLoadState loading={loading} loadError={loadError} loadingText="Loading editor…" what="editor" />
    </div>
  );
}
