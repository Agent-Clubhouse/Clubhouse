import React, { useEffect, useRef, useState } from 'react';
import { loadMonaco, ensureThemes, applyMonacoTheme, definePairedMonacoTheme, monacoThemeName } from './monaco-theme';
import { useThemeStore } from '../../../stores/themeStore';
import { selectedThemeSide } from '../../../../shared/theme-pairs';

export const EDITOR_FONT = 'SF Mono, Fira Code, JetBrains Mono, monospace';

function checkedMonoFont(value: unknown): string | undefined {
  // Match the bounded font-family characters accepted by bootThemePack.
  if (typeof value === 'string' && value.length <= 256 && value.trim() && !/[^\w "' ,.-]/.test(value)) return value;
  return undefined;
}

function bindEditorFont(editor: any): (font: string | undefined) => void {
  const panes = editor.getOriginalEditor
    ? [editor.getOriginalEditor(), editor.getModifiedEditor()]
    : [editor];
  const appliedFonts: Array<string | undefined> = [];
  return (font) => {
    for (const [index, pane] of panes.entries()) {
      const previous = appliedFonts[index];
      if (!font && !previous) continue;
      const current = pane.getRawOptions().fontFamily ?? EDITOR_FONT;
      // A caller can choose its own font at creation or while the editor is open.
      if (current !== (previous ?? EDITOR_FONT)) continue;
      const next = font ?? EDITOR_FONT;
      if (next !== current) pane.updateOptions({ fontFamily: next });
      appliedFonts[index] = font;
    }
  };
}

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
  const updateFontRef = useRef<((font: string | undefined) => void) | undefined>(undefined);
  const theme = useThemeStore((s) => s.theme);
  const paired = useThemeStore((s) => s.paired);
  const experimentalGradients = useThemeStore((s) => s.experimentalGradients);
  const font = experimentalGradients ? checkedMonoFont(theme.fonts?.mono) : undefined;
  const reference = selectedThemeSide(theme.id, paired);
  const pairId = reference?.palette || reference?.colorOverrides ? paired?.pairId : undefined;
  const side = pairId ? paired?.side : undefined;
  const appearanceRef = useRef({ theme, pairId, side, font });
  appearanceRef.current = { theme, pairId, side, font };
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

      if (disposed || !containerRef.current) return;
      const current = appearanceRef.current;
      const name = current.pairId && current.side
        ? definePairedMonacoTheme(m, current.pairId, current.side, current.theme)
        : monacoThemeName(current.theme.id);
      const editor = surface.create(m, containerRef.current, name);
      editorRef.current = editor;
      updateFontRef.current = bindEditorFont(editor);
      updateFontRef.current(current.font);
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
      updateFontRef.current = undefined;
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
    const m = monacoRef.current;
    if (pairId && side) m.editor.setTheme(definePairedMonacoTheme(m, pairId, side, theme));
    else applyMonacoTheme(m, theme.id, theme);
  }, [theme, pairId, side]);

  useEffect(() => {
    updateFontRef.current?.(font);
  }, [font]);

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
