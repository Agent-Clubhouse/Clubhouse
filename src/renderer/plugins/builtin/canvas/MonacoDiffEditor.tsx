import React, { useEffect } from 'react';
import { EDITOR_FONT, MonacoLoadState, useMonacoSurface } from '../files/monaco-surface';
import { languageFromPath } from './ReadOnlyMonacoEditor';

interface MonacoDiffEditorProps {
  original: string;
  modified: string;
  filePath: string;
}

export function MonacoDiffEditor({ original, modified, filePath }: MonacoDiffEditorProps) {
  const createModels = (m: any) => {
    const language = languageFromPath(filePath);
    return { original: m.editor.createModel(original, language), modified: m.editor.createModel(modified, language) };
  };

  const { containerRef, editorRef, monacoRef, loading, loadError } = useMonacoSurface({
    name: 'MonacoDiffEditor',
    create: (m, container, theme) => {
      const models = createModels(m);
      const editor = m.editor.createDiffEditor(container, {
        theme,
        readOnly: true,
        fontSize: 12,
        fontFamily: EDITOR_FONT,
        automaticLayout: true,
        scrollBeyondLastLine: false,
        padding: { top: 4 },
        fixedOverflowWidgets: false,
        renderSideBySide: true,
        ignoreTrimWhitespace: false,
        renderIndicators: true,
        originalEditable: false,
        domReadOnly: true,
        minimap: { enabled: false },
      });
      editor.setModel(models);
      return editor;
    },
    ownModels: (editor) => [editor.getModel()?.original, editor.getModel()?.modified],
  });

  // Update models when content or filePath changes
  useEffect(() => {
    if (!editorRef.current || !monacoRef.current) return;
    const editor = editorRef.current;
    const oldModel = editor.getModel();
    editor.setModel(createModels(monacoRef.current));
    oldModel?.original?.dispose();
    oldModel?.modified?.dispose();
  }, [filePath, original, modified]);

  return (
    <div ref={containerRef} className="w-full h-full" style={{ position: 'relative' }}>
      <MonacoLoadState loading={loading} loadError={loadError} loadingText="Loading diff…" what="diff viewer" />
    </div>
  );
}
