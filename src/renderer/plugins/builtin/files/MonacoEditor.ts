import React, { useEffect, useRef, useCallback } from 'react';
import { FILE_EDITOR_OPTIONS, MonacoLoadState, useMonacoSurface } from './monaco-surface';
import { revealLocation, type EditorLocation } from './reveal-location';
import { registerUnsavedDraftSource } from '../../../features/files/unsavedFilesGuard';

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

  // Callers pass a checkout-qualified key (`<checkout>/<path>`), so models of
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

/** Free the cached models, except one an editor shows and one with unsaved edits. */
export function disposeIdleModels(): void {
  for (const [filePath, cached] of modelCache) {
    if (cached.model.isAttachedToEditor() || isModelDirty(filePath)) continue;
    cached.model.dispose();
    modelCache.delete(filePath);
  }
}

/** For tests. */
export function disposeAllModels(): void {
  for (const cached of modelCache.values()) cached.model.dispose();
  modelCache.clear();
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

/** The disk form of the draft, including characters hidden by Monaco. */
function getSaveContent(filePath: string): SaveContent | null {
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

export function isModelDirty(filePath: string): boolean {
  const cached = modelCache.get(filePath);
  return !!cached && differs(cached, cached.savedContent);
}

const dirtyPaths = () => [...modelCache.keys()].filter(isModelDirty);

// Guarded whether or not the file is on screen: its model keeps the edits.
registerUnsavedDraftSource({
  names: () => dirtyPaths().map((filePath) => filePath.slice(filePath.lastIndexOf('/') + 1)),
  discard: () => {
    for (const filePath of dirtyPaths()) {
      const { model, savedContent } = modelCache.get(filePath)!;
      model.setValue(savedContent);
    }
  },
});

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
  /** When set, go to this place and highlight it (also once the editor is ready, if it isn't yet) */
  scrollTo?: EditorLocation | null;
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
  scrollTo, onCursorChange, onLineSelection, onUserEdit, changedLines, canFocusEditor,
}: MonacoEditorProps) {
  const onSaveRef = useRef(onSave);
  const onDirtyChangeRef = useRef(onDirtyChange);
  const onCursorChangeRef = useRef(onCursorChange);
  const filePathRef = useRef(filePath);
  // Latest props for the async editor creation — props can change while Monaco is loading
  const latestPropsRef = useRef({ filePath, value, language });
  latestPropsRef.current = { filePath, value, language };
  const scrollToRef = useRef(scrollTo);
  scrollToRef.current = scrollTo;
  const wordWrapRef = useRef<'off' | 'on'>('off');
  const hostCallbacks = useRef({ onLineSelection, onUserEdit, canFocusEditor });
  hostCallbacks.current = { onLineSelection, onUserEdit, canFocusEditor };

  onSaveRef.current = onSave;
  onDirtyChangeRef.current = onDirtyChange;
  onCursorChangeRef.current = onCursorChange;

  const checkDirty = useCallback(() => {
    const dirty = isModelDirty(filePathRef.current);
    onDirtyChangeRef.current(dirty);
  }, []);

  // One editor for the component's life; the effect below swaps models on filePath change.
  const { containerRef, editorRef, monacoRef, loading, loadError } = useMonacoSurface({
    name: 'MonacoEditor',
    create: (m, container, theme) => {
      const latest = latestPropsRef.current;
      filePathRef.current = latest.filePath;
      return m.editor.create(container, {
        ...FILE_EDITOR_OPTIONS,
        model: getOrCreateModel(m, latest.filePath, latest.value, latest.language).model,
        theme,
        fontSize: 13,
        padding: { top: 8 },
        fixedOverflowWidgets: true,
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
    },
    onReady: (editor, m) => {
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

      const { CtrlCmd, Shift, Alt } = m.KeyMod;
      const { KeyF, KeyH, KeyG, KeyD, KeyL } = m.KeyCode;
      const bindings: [number, string][] = [
        [CtrlCmd | KeyF, 'actions.find'],
        [CtrlCmd | KeyH, 'editor.action.startFindReplaceAction'],
        [CtrlCmd | Alt | KeyF, 'editor.action.startFindReplaceAction'],
        [CtrlCmd | KeyG, 'editor.action.nextMatchFindAction'],
        [CtrlCmd | Shift | KeyG, 'editor.action.previousMatchFindAction'],
        [CtrlCmd | KeyD, 'editor.action.addSelectionToNextFindMatch'],
        [CtrlCmd | Shift | KeyL, 'editor.action.selectHighlights'],
      ];
      for (const [keys, action] of bindings) {
        editor.addCommand(keys, () => editor.trigger('keyboard', action, null));
      }

      // Alt+Z — Toggle word wrap
      editor.addCommand(m.KeyMod.Alt | m.KeyCode.KeyZ, () => {
        wordWrapRef.current = wordWrapRef.current === 'off' ? 'on' : 'off';
        editor.updateOptions({ wordWrap: wordWrapRef.current });
      });

      // The editor's own events, so they follow it from model to model.
      const contentListener = editor.onDidChangeModelContent((event: { isFlush?: boolean }) => {
        checkDirty();
        if (!event?.isFlush) hostCallbacks.current.onUserEdit?.();
      });
      const selectionListener = editor.onDidChangeCursorSelection?.((event: { source: string; selection: { startLineNumber: number; endLineNumber: number; isEmpty(): boolean } }) => {
        if (event.source !== 'mouse' && event.source !== 'keyboard') return;
        const selection = event.selection;
        hostCallbacks.current.onLineSelection?.(selection.isEmpty() ? null : {
          startLine: selection.startLineNumber, endLine: selection.endLineNumber,
        });
      });

      // Track the cursor for the status bar
      const cursorListener = editor.onDidChangeCursorPosition(() => {
        const pos = editor.getPosition();
        if (pos && onCursorChangeRef.current) {
          onCursorChangeRef.current(pos.lineNumber, pos.column);
        }
      });

      if (scrollToRef.current) {
        revealLocation(editor, scrollToRef.current);
        if (hostCallbacks.current.canFocusEditor?.() !== false) editor.focus();
      }
      checkDirty();
      return () => {
        contentListener.dispose();
        cursorListener.dispose();
        selectionListener?.dispose();
      };
    },
  });

  // Swap model when filePath changes (tab switch). Not on a new value: the sync
  // effect below applies that.
  useEffect(() => {
    if (!editorRef.current || !monacoRef.current) return;

    filePathRef.current = filePath;
    const m = monacoRef.current;
    const { value } = latestPropsRef.current;
    const cached = getOrCreateModel(m, filePath, value, language);

    // Swap the model
    editorRef.current.setModel(cached.model);

    // Check initial dirty state
    checkDirty();
  }, [filePath, language, checkDirty]);

  // When value prop changes externally (e.g., file reloaded from disk), update model.
  // A remount with the value the model was last synced to (e.g. switching back to
  // a tab) must not clobber unsaved edits.
  useEffect(() => {
    const cached = modelCache.get(filePath);
    if (!cached || cached.syncedValue === value) return;
    if (cached.model.getValue() !== value) {
      // Unsaved edits stay, measured from now on against the new content.
      // syncedValue stays behind so a later remount can take that content once
      // they are gone. Edits differ from both, since savedContent may be ahead.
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

  // Go to a place when asked (file chips in chat)
  useEffect(() => {
    if (!scrollTo || !editorRef.current) return;
    revealLocation(editorRef.current, scrollTo);
    if (hostCallbacks.current.canFocusEditor?.() !== false) editorRef.current.focus();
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
    React.createElement(MonacoLoadState, { loading, loadError, loadingText: 'Loading editor\u2026', what: 'editor' }),
  );
}
