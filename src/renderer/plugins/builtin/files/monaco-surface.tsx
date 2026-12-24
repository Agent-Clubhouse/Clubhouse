import React, { useEffect, useRef, useState } from 'react';
import { loadMonaco, ensureThemes, applyMonacoTheme, monacoThemeName } from './monaco-theme';
import { useThemeStore } from '../../../stores/themeStore';

export const EDITOR_FONT = 'SF Mono, Fira Code, JetBrains Mono, monospace';

/** What the file editor and the file viewer have in common. */
export const FILE_EDITOR_OPTIONS = {
  fontFamily: EDITOR_FONT,
  bracketPairColorization: { enabled: true },
  minimap: {
    enabled: true,
    renderCharacters: true,
    maxColumn: 80,
    showSlider: 'mouseover',
  },
  wordWrap: 'off',
  automaticLayout: true,
  scrollBeyondLastLine: false,
  folding: true,
  showFoldingControls: 'mouseover',
  guides: {
    indentation: true,
    highlightActiveIndentation: true,
    bracketPairs: 'active',
  },
  renderWhitespace: 'selection',
};

interface MonacoSurface {
  /** Component name, for the console. */
  name: string;
  create: (monaco: any, container: HTMLDivElement, theme: string) => any;
  /** Commands and listeners, once `editorRef` holds the editor. May return what ends them. */
  onReady?: (editor: any, monaco: any) => (() => void) | void;
  /** Models the editor made for itself; read before the editor goes, disposed after it. */
  ownModels?: (editor: any) => any[];
}

/** Loads Monaco, makes one editor in `containerRef` and keeps it on the app's theme. */
export function useMonacoSurface(surface: MonacoSurface, recreateOn: React.DependencyList = []) {
  const containerRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<any>(null);
  const monacoRef = useRef<any>(null);
  // The applied theme, not the selection: they differ while a plugin theme is unregistered.
  const themeId = useThemeStore((s) => s.theme.id);
  const themeIdRef = useRef(themeId);
  themeIdRef.current = themeId;
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    if (!containerRef.current) return;
    let disposed = false;
    let endListeners: (() => void) | undefined;

    loadMonaco().then(async (m) => {
      if (disposed || !containerRef.current) return;
      monacoRef.current = m;
      await ensureThemes(m);

      const editor = surface.create(m, containerRef.current, monacoThemeName(themeIdRef.current));
      editorRef.current = editor;
      const end = surface.onReady?.(editor, m);
      if (typeof end === 'function') endListeners = end;
      setLoading(false);
    }).catch((err) => {
      if (disposed) return;
      console.error(`[${surface.name}] Monaco failed to initialise:`, err);
      setLoadError(err instanceof Error ? err.message : String(err));
      setLoading(false);
    });

    return () => {
      disposed = true;
      endListeners?.();
      const editor = editorRef.current;
      if (!editor) return;
      const models = surface.ownModels?.(editor) ?? [];
      editor.dispose();
      for (const model of models) model?.dispose();
      editorRef.current = null;
    };
  }, recreateOn);

  useEffect(() => {
    if (!editorRef.current || !monacoRef.current) return;
    applyMonacoTheme(monacoRef.current, themeId);
  }, [themeId]);

  return { containerRef, editorRef, monacoRef, loading, loadError };
}

/** Drawn over the editor's container until it is there, or in its place when it failed. */
export function MonacoLoadState({ loading, loadError, loadingText, what }: {
  loading: boolean;
  loadError: string | null;
  loadingText: string;
  what: 'editor' | 'diff viewer';
}) {
  return (
    <>
      {loading && (
        <div className="absolute inset-0 flex items-center justify-center text-ctp-subtext0 text-xs">
          {loadingText}
        </div>
      )}
      {loadError && (
        <div className="absolute inset-0 flex items-center justify-center p-4 text-center text-ctp-error text-xs">
          {`Could not load the ${what}: ${loadError}`}
        </div>
      )}
    </>
  );
}
