import React, { useEffect, useRef, useCallback, useState } from 'react';
import { loadMonaco, ensureThemes, applyMonacoTheme, monacoThemeName } from './monaco-theme';
import { useThemeStore } from '../../../stores/themeStore';
import type { ScrollState } from './state';
import { revealLocation, type EditorLocation } from './reveal-location';

// ── Model Cache ──────────────────────────────────────────────────────
// Maintain one ITextModel per file path for efficient tab switching.
// This is the VS Code approach: models persist in memory, editor swaps them.

interface CachedModel {
  model: any;           // monaco.editor.ITextModel
  savedContent: string; // Content at last save (for dirty detection)
  /** Last `value` prop applied to the model; a remount with the same value keeps unsaved edits. */
  syncedValue: string;
  language: string;
}

const modelCache = new Map<string, CachedModel>();

export function getOrCreateModel(
  monaco: any,
  filePath: string,
  content: string,
  language: string,
): CachedModel {
  const existing = modelCache.get(filePath);
  if (existing) {
    // Update language if changed
    if (existing.language !== language) {
      monaco.editor.setModelLanguage(existing.model, language);
      existing.language = language;
    }
    return existing;
  }

  // Files passes a checkout-qualified key (`<checkout>/<path>`), so models of
  // the same relative path in two checkouts get different URIs.
  const uri = monaco.Uri.parse(`file:///${filePath.replace(/^\/+/, '')}`);
  // Check if a model already exists at this URI (e.g., from a previous session)
  let model = monaco.editor.getModel(uri);
  if (!model) {
    model = monaco.editor.createModel(content, language, uri);
  } else {
    // Model exists but might have stale content
    if (model.getValue() !== content) {
      model.setValue(content);
    }
    monaco.editor.setModelLanguage(model, language);
  }

  const cached: CachedModel = { model, savedContent: content, syncedValue: content, language };
  modelCache.set(filePath, cached);
  return cached;
}

/**
 * `text` as the model would hold it: a model drops the BOM and keeps one line
 * ending, so file text must be compared with its content in this form.
 */
function asModelText(model: CachedModel['model'], text: string): string {
  return text.replace(/^\uFEFF/, '').replace(/\r\n?|\n/g, model.getEOL());
}

/** Whether the model holds something other than `text`, however `text` was written. */
function differs(cached: CachedModel, text: string): boolean {
  return cached.model.getValue() !== asModelText(cached.model, text);
}

export function disposeModel(filePath: string): void {
  const cached = modelCache.get(filePath);
  if (cached) {
    cached.model.dispose();
    modelCache.delete(filePath);
  }
}

export function disposeAllModels(): void {
  for (const [, cached] of modelCache) {
    cached.model.dispose();
  }
  modelCache.clear();
}

/**
 * Dispose every model without unsaved edits. Files calls this when the scope
 * changes, since a worktree outside the project reuses the same relative paths
 * as the root and a cached model would show the other checkout's content.
 */
export function disposeCleanModels(): void {
  for (const [filePath, cached] of modelCache) {
    if (differs(cached, cached.savedContent)) continue;
    cached.model.dispose();
    modelCache.delete(filePath);
  }
}

export function updateSavedContent(filePath: string, content: string): void {
  const cached = modelCache.get(filePath);
  if (cached) {
    cached.savedContent = content;
  }
}

/** Commit a successful save as both the dirty baseline and the synced disk value. */
function commitSavedContent(filePath: string, content: string): void {
  const cached = modelCache.get(filePath);
  if (cached) {
    cached.savedContent = content;
    cached.syncedValue = content;
  }
}

export function getModelContent(filePath: string): string | null {
  const cached = modelCache.get(filePath);
  return cached ? cached.model.getValue() : null;
}

interface SaveContent {
  content: string;
  normalizeTo?: 'LF' | 'CRLF';
}

/** Both save commands need the disk form, including characters hidden by Monaco. */
export function getSaveContent(filePath: string): SaveContent | null {
  const cached = modelCache.get(filePath);
  if (!cached) return null;
  const { model, savedContent } = cached;
  const draft: string = model.getValue();
  if (draft === asModelText(model, savedContent)) return { content: savedContent };

  const bom = savedContent.startsWith('\uFEFF') ? '\uFEFF' : '';
  const endings = savedContent.match(/\r\n?|\n/g);
  if (!endings) return { content: bom + draft };
  if (endings.every(ending => ending === endings[0])) {
    return { content: bom + draft.replace(/\r\n?|\n/g, endings[0]) };
  }

  // Preserve mixed separators by line number. When lines were added or
  // removed we can't map them reliably, so ask before normalizing.
  let index = 0;
  const restored = draft.replace(/\r\n?|\n/g, ending => endings[index++] ?? ending);
  // An emptied line between a lone CR and LF would merge them into one break.
  if (index === endings.length && asModelText(model, bom + restored) === draft) {
    return { content: bom + restored };
  }
  return { content: bom + draft, normalizeTo: model.getEOL() === '\n' ? 'LF' : 'CRLF' };
}

export function isModelDirty(filePath: string, options?: { ignorePendingReload: boolean }): boolean {
  const cached = modelCache.get(filePath);
  if (!cached || !differs(cached, cached.savedContent)) return false;
  // A detached model still has the last applied text while its disk baseline
  // advances. The watcher must distinguish that lag from edits to the model.
  if (!options?.ignorePendingReload || cached.syncedValue === cached.savedContent) return true;
  return differs(cached, cached.syncedValue);
}

// ── Editor Component ─────────────────────────────────────────────────

interface MonacoEditorProps {
  value: string;
  language: string;
  /**
   * Persist the content. Resolve `false` (or reject) when the write failed —
   * the editor then keeps its dirty state so the draft is not lost.
   */
  onSave: (content: string, normalizeTo?: SaveContent['normalizeTo']) => boolean | void | Promise<boolean | void>;
  onDirtyChange: (dirty: boolean) => void;
  filePath: string;
  initialScrollState?: ScrollState | null;
  onScrollStateChange?: (state: ScrollState) => void;
  /** When set, go to this place and highlight it (also once the editor is ready, if it isn't yet) */
  scrollTo?: EditorLocation | null;
  /** Called once `scrollTo` has been applied, so a later remount doesn't apply it again */
  onScrolledTo?: () => void;
  /** Called when the cursor position changes (line, column) */
  onCursorChange?: (line: number, column: number) => void;
  /** Optional panel host controls. Programmatic reveals never count as a user selection. */
  onLineSelection?: (selection: { startLine: number; endLine: number } | null) => void;
  onUserEdit?: () => void;
  changedLines?: { startLine: number; endLine: number }[];
  /** A background host must respect any modal above it before taking focus. */
  canFocusEditor?: () => boolean;
}

export function MonacoEditor({
  value, language, onSave, onDirtyChange, filePath,
  initialScrollState, onScrollStateChange, scrollTo, onScrolledTo, onCursorChange,
  onLineSelection, onUserEdit, changedLines, canFocusEditor,
}: MonacoEditorProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<any>(null);
  const monacoRef = useRef<any>(null);
  const onSaveRef = useRef(onSave);
  const onDirtyChangeRef = useRef(onDirtyChange);
  const onScrollStateChangeRef = useRef(onScrollStateChange);
  const onCursorChangeRef = useRef(onCursorChange);
  const filePathRef = useRef(filePath);
  // Latest props for the async editor creation — props can change while Monaco is loading
  const latestPropsRef = useRef({ filePath, value, language, initialScrollState });
  latestPropsRef.current = { filePath, value, language, initialScrollState };
  const scrollToRef = useRef(scrollTo);
  scrollToRef.current = scrollTo;
  const onScrolledToRef = useRef(onScrolledTo);
  onScrolledToRef.current = onScrolledTo;
  const wordWrapRef = useRef<'off' | 'on'>('off');
  // The applied theme, not the selection: they differ while a plugin theme is unregistered.
  const themeId = useThemeStore((s) => s.theme.id);
  const themeIdRef = useRef(themeId);
  themeIdRef.current = themeId;
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const contentChangeDisposableRef = useRef<any>(null);
  const cursorChangeDisposableRef = useRef<any>(null);
  const selectionDisposableRef = useRef<any>(null);
  const hostCallbacks = useRef({ onLineSelection, onUserEdit, canFocusEditor });
  hostCallbacks.current = { onLineSelection, onUserEdit, canFocusEditor };

  onSaveRef.current = onSave;
  onDirtyChangeRef.current = onDirtyChange;
  onScrollStateChangeRef.current = onScrollStateChange;
  onCursorChangeRef.current = onCursorChange;

  const checkDirty = useCallback(() => {
    const dirty = isModelDirty(filePathRef.current);
    onDirtyChangeRef.current(dirty);
  }, []);

  // Save scroll/cursor state for current file
  const saveScrollState = useCallback(() => {
    if (!editorRef.current || !onScrollStateChangeRef.current) return;
    const position = editorRef.current.getPosition();
    const scrollTop = editorRef.current.getScrollTop();
    const scrollLeft = editorRef.current.getScrollLeft();
    onScrollStateChangeRef.current({
      scrollTop,
      scrollLeft,
      cursorLine: position?.lineNumber ?? 1,
      cursorColumn: position?.column ?? 1,
    });
  }, []);

  // Create editor once, swap models on filePath change
  useEffect(() => {
    if (!containerRef.current) return;

    let disposed = false;

    loadMonaco().then(async (m) => {
      if (disposed || !containerRef.current) return;
      monacoRef.current = m;
      await ensureThemes(m);

      const latest = latestPropsRef.current;
      filePathRef.current = latest.filePath;
      const cached = getOrCreateModel(m, latest.filePath, latest.value, latest.language);

      const editor = m.editor.create(containerRef.current, {
        model: cached.model,
        theme: monacoThemeName(themeIdRef.current),
        fontSize: 13,
        fontFamily: 'SF Mono, Fira Code, JetBrains Mono, monospace',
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
        padding: { top: 8 },
        fixedOverflowWidgets: true,
        folding: true,
        showFoldingControls: 'mouseover',
        guides: {
          indentation: true,
          highlightActiveIndentation: true,
          bracketPairs: 'active',
        },
        renderWhitespace: 'selection',
        stickyScroll: { enabled: true, maxLineCount: 5 },
        cursorSmoothCaretAnimation: 'on',
        cursorBlinking: 'smooth',
        find: {
          addExtraSpaceOnTop: false,
          seedSearchStringFromSelection: 'selection',
          autoFindInSelection: 'multiline',
          loop: true,
        },
      });

      editorRef.current = editor;

      // Cmd+S / Ctrl+S keybinding — the saved baseline only moves once the
      // write succeeds, so a failed save leaves the tab dirty.
      editor.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.KeyS, () => {
        const path = filePathRef.current;
        const snapshot = getSaveContent(path);
        if (!snapshot) return;
        const { content, normalizeTo } = snapshot;
        const save = onSaveRef.current;
        Promise.resolve()
          .then(() => normalizeTo ? save(content, normalizeTo) : save(content))
          .then((result) => {
            if (result === false) return;
            commitSavedContent(path, content);
            if (filePathRef.current === path) checkDirty();
          })
          .catch((err) => {
            console.error('[MonacoEditor] Save failed:', err);
          });
      });

      // Cmd+F — Open find widget
      editor.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.KeyF, () => {
        editor.trigger('keyboard', 'actions.find', null);
      });

      // Cmd+H — Open find and replace widget
      editor.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.KeyH, () => {
        editor.trigger('keyboard', 'editor.action.startFindReplaceAction', null);
      });

      // Cmd+Option+F — Open find and replace widget (alternative)
      editor.addCommand(m.KeyMod.CtrlCmd | m.KeyMod.Alt | m.KeyCode.KeyF, () => {
        editor.trigger('keyboard', 'editor.action.startFindReplaceAction', null);
      });

      // Cmd+G — Next match
      editor.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.KeyG, () => {
        editor.trigger('keyboard', 'editor.action.nextMatchFindAction', null);
      });

      // Cmd+Shift+G — Previous match
      editor.addCommand(m.KeyMod.CtrlCmd | m.KeyMod.Shift | m.KeyCode.KeyG, () => {
        editor.trigger('keyboard', 'editor.action.previousMatchFindAction', null);
      });

      // Cmd+D — Add selection to next find match
      editor.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.KeyD, () => {
        editor.trigger('keyboard', 'editor.action.addSelectionToNextFindMatch', null);
      });

      // Cmd+Shift+L — Select all occurrences of find match
      editor.addCommand(m.KeyMod.CtrlCmd | m.KeyMod.Shift | m.KeyCode.KeyL, () => {
        editor.trigger('keyboard', 'editor.action.selectHighlights', null);
      });

      // Alt+Z — Toggle word wrap
      editor.addCommand(m.KeyMod.Alt | m.KeyCode.KeyZ, () => {
        wordWrapRef.current = wordWrapRef.current === 'off' ? 'on' : 'off';
        editor.updateOptions({ wordWrap: wordWrapRef.current });
      });

      // Track dirty state
      contentChangeDisposableRef.current = editor.onDidChangeModelContent((event: { isFlush?: boolean }) => {
        checkDirty();
        if (!event?.isFlush) hostCallbacks.current.onUserEdit?.();
      });
      selectionDisposableRef.current = editor.onDidChangeCursorSelection?.((event: { source: string; selection: { startLineNumber: number; endLineNumber: number; isEmpty(): boolean } }) => {
        if (event.source !== 'mouse' && event.source !== 'keyboard') return;
        const selection = event.selection;
        hostCallbacks.current.onLineSelection?.(selection.isEmpty() ? null : {
          startLine: selection.startLineNumber, endLine: selection.endLineNumber,
        });
      });

      // Track cursor/scroll for state preservation and status bar
      cursorChangeDisposableRef.current = editor.onDidChangeCursorPosition(() => {
        saveScrollState();
        const pos = editor.getPosition();
        if (pos && onCursorChangeRef.current) {
          onCursorChangeRef.current(pos.lineNumber, pos.column);
        }
      });

      // Restore scroll state if provided
      const scrollState = latest.initialScrollState;
      if (scrollState) {
        editor.setScrollTop(scrollState.scrollTop);
        editor.setScrollLeft(scrollState.scrollLeft);
        editor.setPosition({
          lineNumber: scrollState.cursorLine,
          column: scrollState.cursorColumn,
        });
      }
      // A place asked for while Monaco was loading wins over the restored one.
      if (scrollToRef.current) {
        revealLocation(editor, scrollToRef.current);
        if (hostCallbacks.current.canFocusEditor?.() !== false) editor.focus();
        onScrolledToRef.current?.();
      }
      checkDirty();
      setLoading(false);
    }).catch((err) => {
      if (disposed) return;
      console.error('[MonacoEditor] Monaco failed to initialise:', err);
      setLoadError(err instanceof Error ? err.message : String(err));
      setLoading(false);
    });

    return () => {
      disposed = true;
      // Save scroll state before unmounting
      saveScrollState();
      contentChangeDisposableRef.current?.dispose();
      cursorChangeDisposableRef.current?.dispose();
      selectionDisposableRef.current?.dispose();
      if (editorRef.current) {
        editorRef.current.dispose();
        editorRef.current = null;
      }
    };
  // Only recreate editor on mount/unmount — model swapping handles file changes
  }, []);

  // Swap model when filePath changes (tab switch). Not on a new value or scroll
  // state: this saves the scroll state and reports dirtiness, which hands the
  // editor a new scroll state, so running on those would never stop. The sync
  // effect below applies a new value.
  useEffect(() => {
    if (!editorRef.current || !monacoRef.current) return;

    // Save scroll state for the previous file
    saveScrollState();

    filePathRef.current = filePath;
    const m = monacoRef.current;
    const { value, initialScrollState } = latestPropsRef.current;
    const cached = getOrCreateModel(m, filePath, value, language);

    // Swap the model
    editorRef.current.setModel(cached.model);

    // Restore scroll state
    if (initialScrollState) {
      // Use requestAnimationFrame to ensure the model is fully loaded
      requestAnimationFrame(() => {
        if (!editorRef.current) return;
        editorRef.current.setScrollTop(initialScrollState.scrollTop);
        editorRef.current.setScrollLeft(initialScrollState.scrollLeft);
        editorRef.current.setPosition({
          lineNumber: initialScrollState.cursorLine,
          column: initialScrollState.cursorColumn,
        });
      });
    }

    // Re-attach content change listener for the new model
    contentChangeDisposableRef.current?.dispose();
    contentChangeDisposableRef.current = editorRef.current.onDidChangeModelContent((event: { isFlush?: boolean }) => {
      checkDirty();
      if (!event?.isFlush) hostCallbacks.current.onUserEdit?.();
    });

    // Check initial dirty state
    checkDirty();
  }, [filePath, language, checkDirty, saveScrollState]);

  // React to theme changes
  useEffect(() => {
    if (!editorRef.current || !monacoRef.current) return;
    applyMonacoTheme(monacoRef.current, themeId);
  }, [themeId]);

  // When value prop changes externally (e.g., file reloaded from disk), update model.
  // A remount with the value the model was last synced to (e.g. switching back to
  // a tab) must not clobber unsaved edits.
  useEffect(() => {
    const cached = modelCache.get(filePath);
    if (!cached || cached.syncedValue === value) return;
    if (cached.model.getValue() !== value) {
      // Unsaved edits stay, measured from now on against the new content.
      // syncedValue stays behind so a later remount can take that content once
      // they are gone. Edits differ from both: a disk change moves savedContent
      // under an untouched model, and not every save moves syncedValue.
      if (differs(cached, cached.syncedValue) && differs(cached, cached.savedContent)) {
        cached.savedContent = value;
        onDirtyChangeRef.current(differs(cached, value));
        return;
      }
      // setValue resets the cursor. Restore all selections on the showing
      // editor only. Monaco clamps both ends to the new model in setSelections.
      const editor = editorRef.current;
      const selections = editor?.getModel() === cached.model ? editor.getSelections() : null;
      cached.model.setValue(value);
      if (selections?.length) editor.setSelections(selections);
      cached.savedContent = value;
      onDirtyChangeRef.current(false);
    }
    cached.syncedValue = value;
  }, [value, filePath]);

  // Go to a place when asked (search results, file chips in chat)
  useEffect(() => {
    if (!scrollTo || !editorRef.current) return;
    revealLocation(editorRef.current, scrollTo);
    if (hostCallbacks.current.canFocusEditor?.() !== false) editorRef.current.focus();
    onScrolledToRef.current?.();
  }, [scrollTo]);

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || !changedLines) return;
    const decorations = editor.createDecorationsCollection(changedLines.map(lines => ({
      range: { startLineNumber: lines.startLine, startColumn: 1, endLineNumber: lines.endLine, endColumn: 1 },
      options: { isWholeLine: true, linesDecorationsClassName: 'border-l-2 border-ctp-success',
        overviewRuler: { color: 'var(--ctp-green)', position: 1 } },
    })));
    return () => decorations.clear();
  }, [changedLines, filePath, loading]);

  return React.createElement('div', {
    ref: containerRef,
    className: 'w-full h-full',
    style: { position: 'relative' },
  },
    loading
      ? React.createElement('div', {
          className: 'absolute inset-0 flex items-center justify-center text-ctp-subtext0 text-xs',
        }, 'Loading editor\u2026')
      : null,
    loadError
      ? React.createElement('div', {
          className: 'absolute inset-0 flex items-center justify-center p-4 text-center text-ctp-error text-xs',
        }, `Could not load the editor: ${loadError}`)
      : null,
  );
}
