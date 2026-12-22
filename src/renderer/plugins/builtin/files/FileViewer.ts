import { useRemoteWatchStatus } from '../../remote-file-watch';
import { RemoteSaveReconciliation } from '../../RemoteSaveReconciliation';
import { remoteSaveNotice } from '../../remote-files';
import { ANNEX_FILE_LIMITS } from '../../../../shared/annex-files';
import React, { useState, useEffect, useCallback, useRef } from 'react';
import type { ChatFilePreview } from '../../../../shared/chat';
import { PreviewBody } from '../../../features/agents/chat/rich/FileChips';
import { absoluteViewPath, isFileScopeDenied } from '../../../utils/file-preview';
import { isRemoteProjectId } from '../../../stores/remoteProjectStore';
import type { FileEvent, PluginAPI } from '../../../../shared/plugin-types';
import { canWatchExactly, isInsideWatchNoiseDir } from '../../../../shared/file-watch-noise';
import { fileState, scopeId } from './state';
import type { Tab, ScrollState } from './state';
import type { EditorLocation } from './reveal-location';
import { TabBar } from './TabBar';
import { MonacoEditor, disposeModel, disposeCleanModels, updateSavedContent, getSaveContent, isModelDirty } from './MonacoEditor';
import { useFilesScope } from './filesScope';
import { PopupMenu, type MenuEntry } from '../../../components/PopupMenu';
import { MarkdownPreview } from './MarkdownPreview';
import { HtmlPreview } from '../../../components/HtmlPreview';
import { isHtmlFile } from '../../../utils/html-preview';
import { BINARY_EXTENSIONS, IMAGE_EXTENSIONS, EXT_TO_LANG } from './file-icons';
import { tel } from '../../../telemetry';

// ── Helpers ────────────────────────────────────────────────────────────

function getExtension(filename: string): string {
  const dot = filename.lastIndexOf('.');
  return dot > 0 ? filename.slice(dot + 1).toLowerCase() : '';
}

function getFileName(path: string): string {
  return path.split('/').pop() || path;
}

function getLanguage(ext: string): string {
  return EXT_TO_LANG[ext] || 'plaintext';
}

const MAX_TEXT_SIZE = 1_000_000; // 1 MB
const MAX_IMAGE_SIZE = 10_000_000; // 10 MB

/** An SVG's Preview is drawn from its text, so every new text needs a new URL. */
function svgDataUrl(text: string): string {
  return `data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(text)))}`;
}

type FileType = 'text' | 'binary' | 'image' | 'svg' | 'markdown' | 'html' | 'none' | 'too-large' | 'read-only';

// Per-tab loaded file data (cached to avoid reloading on tab switch)
interface LoadedFile {
  identity: string;
  filePath: string;
  content: string;
  binaryData: string;
  fileType: FileType;
  preview?: ChatFilePreview;
  error?: string;
}

/**
 * The key for a file in the caches below and in Monaco's model cache: the
 * checkout's directory plus the path. Paths are relative to the Files API's
 * root, and a worktree outside the project reuses the root's relative paths,
 * so the path alone would let one checkout's content or unsaved edits show
 * (and be saved) in another.
 */
export function fileKey(root: string, relativePath: string): string {
  return `${root.replace(/\\/g, '/').replace(/\/+$/, '')}/${relativePath}`;
}

/**
 * The open tabs a watch event is about. Events name files by full path with the
 * host's separator; tabs hold project-relative paths with either one.
 */
function tabsForEvent(eventPath: string, projectPath: string | undefined): Tab[] {
  const slashed = (value: string) => value.replace(/\\/g, '/');
  const root = slashed(projectPath || '').replace(/\/+$/, '');
  const full = slashed(eventPath);
  const relative = root && full.startsWith(`${root}/`) ? full.slice(root.length + 1) : full;
  return fileState.getOrderedTabs().filter((tab) => slashed(tab.filePath) === relative);
}

/**
 * Paths of open tabs the project-wide watch cannot report on (inside node_modules,
 * dist and the like) that can be watched by name, sorted so a change of tabs
 * compares equal when the set is the same. Separators are normalised, as in globs.
 */
function excludedTabPathsNow(): string[] {
  const paths = fileState.getOrderedTabs()
    .map((tab) => tab.filePath.replace(/\\/g, '/'))
    .filter((filePath) => isInsideWatchNoiseDir(filePath) && canWatchExactly(filePath));
  return [...new Set(paths)].sort();
}

// Module-level cache shared across component mounts; cleared on plugin deactivation.
const _fileCache = new Map<string, LoadedFile>();

// Track the mtime of the last file we saved, so watch events from our own writes are ignored.
const _savedMtimes = new Map<string, number>();

// Scopes whose saved tabs were read back this activation (see the restore effect).
const _restoredScopes = new Set<string>();

export function clearFileCache(): void {
  _fileCache.clear();
  _savedMtimes.clear();
  _restoredScopes.clear();
}

/** Where a scope's open tabs are saved. The project root keeps the original key. */
export function tabStateKey(scopeKey: string | null): string {
  return scopeKey ? `files:tabState:${scopeKey}` : 'files:tabState';
}

function isMac(): boolean {
  return typeof window !== 'undefined' && window.clubhouse?.platform === 'darwin';
}

/** The platform's name for revealing a file in the system file manager. */
export function revealLabel(): string {
  return isMac() ? 'Open in Finder' : 'Show in folder';
}

// ── Unsaved Changes Dialog ────────────────────────────────────────────

interface UnsavedDialogProps {
  fileName: string;
  onSave: () => void;
  onDiscard: () => void;
  onCancel: () => void;
}

function UnsavedDialog({ fileName, onSave, onDiscard, onCancel }: UnsavedDialogProps) {
  return React.createElement('div', {
    className: 'absolute inset-0 z-dropdown-backdrop flex items-center justify-center bg-ctp-crust/60 backdrop-blur-sm',
  },
    React.createElement('div', {
      className: 'bg-ctp-mantle border border-surface-1 rounded-xl shadow-2xl w-[360px] flex flex-col',
      onClick: (e: React.MouseEvent) => e.stopPropagation(),
    },
      // Header
      React.createElement('div', { className: 'px-4 py-3 border-b border-surface-0' },
        React.createElement('h3', { className: 'text-sm font-semibold text-ctp-text' }, 'Unsaved Changes'),
        React.createElement('p', { className: 'text-xs text-ctp-subtext0 mt-1' },
          `"${fileName}" has unsaved changes.`,
        ),
      ),
      // Actions
      React.createElement('div', { className: 'flex items-center justify-end gap-2 px-4 py-3' },
        React.createElement('button', {
          className: 'px-3 py-1.5 text-xs rounded-lg text-ctp-subtext0 hover:text-ctp-text hover:bg-surface-0 cursor-pointer transition-colors',
          onClick: onCancel,
        }, 'Cancel'),
        React.createElement('button', {
          className: 'px-3 py-1.5 text-xs rounded-lg text-ctp-red hover:bg-surface-0 cursor-pointer transition-colors',
          onClick: onDiscard,
        }, 'Discard'),
        React.createElement('button', {
          className: 'px-4 py-1.5 text-xs rounded-lg bg-ctp-accent text-ctp-on-accent hover:opacity-90 cursor-pointer transition-colors font-medium',
          onClick: onSave,
        }, 'Save'),
      ),
    ),
  );
}

// ── Open in Finder button ─────────────────────────────────────────────

function OpenInFinderButton({ api, relativePath }: { api: PluginAPI; relativePath: string }) {
  return React.createElement('button', {
    type: 'button',
    className: 'h-7 px-2.5 text-xs bg-surface-0 text-ctp-text rounded-md hover:bg-surface-1 transition-colors focus-ring',
    onClick: () => api.files.showInFolder(relativePath),
  }, revealLabel());
}

// ── Strip menu ────────────────────────────────────────────────────────

const MoreIcon = React.createElement('svg', {
  width: 14, height: 14, viewBox: '0 0 24 24', fill: 'currentColor',
},
  React.createElement('circle', { cx: 5, cy: 12, r: 1.6 }),
  React.createElement('circle', { cx: 12, cy: 12, r: 1.6 }),
  React.createElement('circle', { cx: 19, cy: 12, r: 1.6 }),
);

function FileMenuButton({ items }: { items: MenuEntry[] }) {
  const [position, setPosition] = useState<{ x: number; y: number } | null>(null);
  const ref = useRef<HTMLButtonElement>(null);
  return React.createElement(React.Fragment, null,
    React.createElement('button', {
      ref,
      type: 'button',
      className: 'w-7 h-7 flex-shrink-0 flex items-center justify-center rounded-md text-ctp-overlay1 hover:text-ctp-text hover:bg-surface-0 transition-colors focus-ring',
      title: 'File actions',
      'aria-label': 'File actions',
      'aria-haspopup': 'menu',
      'aria-expanded': position !== null,
      'data-testid': 'files-file-menu-btn',
      onClick: () => {
        const r = ref.current?.getBoundingClientRect();
        setPosition(position ? null : { x: (r?.right ?? 0) - 180, y: (r?.bottom ?? 0) + 4 });
      },
    }, MoreIcon),
    position
      ? React.createElement(PopupMenu, {
          items,
          position,
          label: 'File actions',
          testId: 'files-file-menu',
          onClose: () => { setPosition(null); ref.current?.focus(); },
        })
      : null,
  );
}

// ── FileViewer (MainPanel) ────────────────────────────────────────────

export function FileViewer({ api: rawApi }: { api: PluginAPI }) {
  // New chrome: files and saved tabs follow the sidebar selection (spec §4.5).
  const { api, key: scopeKey, root: scopeRoot } = useFilesScope(rawApi);
  const watchStatus = useRemoteWatchStatus(api.files);
  const projectId = api.context.projectId ?? null;
  // The latest handler of watch events, shared by the project-wide watch and the per-file ones.
  const watchEventsRef = useRef<((events: FileEvent[]) => Promise<void>) | null>(null);
  const checkoutRoot = `${isRemoteProjectId(api.context.projectId || '') ? `${api.context.projectId}\u0000` : ''}${api.context.projectPath || ''}`;
  const keyOf = useCallback((relativePath: string) => fileKey(checkoutRoot, relativePath), [checkoutRoot]);
  const [activeTab, setActiveTab] = useState<Tab | undefined>(fileState.getActiveTab());
  const [loadedFile, setLoadedFile] = useState<LoadedFile | null>(null);
  const [previewMode, setPreviewMode] = useState<'preview' | 'source'>('preview');
  const [loading, setLoading] = useState(false);
  const [unsavedDialog, setUnsavedDialog] = useState<{ tabId: string; pendingAction: () => void } | null>(null);
  // A place to go to in a file (search results, file chips in chat), until another file is shown.
  const [scrollTarget, setScrollTarget] = useState<({ filePath: string } & EditorLocation) | null>(null);
  const scrollTargetRef = useRef(scrollTarget);
  scrollTargetRef.current = scrollTarget;
  // Applied once: switching a markdown file to Preview and back doesn't jump there again.
  const clearScrollTarget = useCallback(() => {
    scrollTargetRef.current = null;
    setScrollTarget(null);
  }, []);
  const [cursorLine, setCursorLine] = useState(1);
  const [cursorColumn, setCursorColumn] = useState(1);

  // ── Subscribe to tab state changes ────────────────────────────────

  useEffect(() => {
    const sync = () => {
      const newActiveTab = fileState.getActiveTab();
      setActiveTab(newActiveTab ? { ...newActiveTab } : undefined);

      const target = fileState.scrollTarget;
      if (target) {
        fileState.clearScrollTarget();
        scrollTargetRef.current = target;
        setScrollTarget(target);
        // A line in a markdown or SVG file is in its source.
        setPreviewMode('source');
      } else if (scrollTargetRef.current && scrollTargetRef.current.filePath !== newActiveTab?.filePath) {
        scrollTargetRef.current = null;
        setScrollTarget(null);
      }
    };
    // A target may have been set before this panel mounted (opened from chat).
    if (fileState.scrollTarget) sync();
    return fileState.subscribe(sync);
  }, []);

  // ── Load file when active tab changes ─────────────────────────────

  const readTabFile = useCallback(async (relativePath: string): Promise<LoadedFile> => {
    const ext = getExtension(relativePath);
    const result: LoadedFile = {
      identity: keyOf(relativePath),
      filePath: relativePath,
      content: '',
      binaryData: '',
      fileType: 'none',
    };

    try {
      if (BINARY_EXTENSIONS.has(ext)) {
        result.fileType = 'binary';
      } else if (IMAGE_EXTENSIONS.has(ext)) {
        const stat = await api.files.stat(relativePath);
        if (stat.size > MAX_IMAGE_SIZE) {
          result.fileType = 'too-large';
        } else {
          result.binaryData = await api.files.readBinary(relativePath);
          result.fileType = 'image';
        }
      } else if (ext === 'svg') {
        const text = await api.files.readFile(relativePath);
        result.content = text;
        result.fileType = 'svg';
        result.binaryData = svgDataUrl(text);
      } else if (ext === 'md' || ext === 'mdx') {
        result.content = await api.files.readFile(relativePath);
        result.fileType = 'markdown';
      } else {
        const stat = await api.files.stat(relativePath);
        if (stat.size > (isRemoteProjectId(api.context.projectId || '') ? ANNEX_FILE_LIMITS.stagedWriteBytes : MAX_TEXT_SIZE)) {
          result.fileType = 'too-large';
        } else {
          result.content = await api.files.readFile(relativePath);
          result.fileType = isHtmlFile(relativePath) ? 'html' : 'text';
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // A scoped Files API can refuse a local file even though #2478 permits
      // viewing it (outside worktree or symlink). Only that policy denial gets
      // the read-only route; OS/read failures remain errors, remote paths stay remote.
      if (isFileScopeDenied(err) && !isRemoteProjectId(api.context.projectId || '')) {
        const absolute = absoluteViewPath(checkoutRoot, relativePath);
        try {
          const viewed = await window.clubhouse.file.preview(absolute);
          result.preview = viewed.preview;
          result.fileType = 'read-only';
        } catch (previewError) {
          result.error = previewError instanceof Error ? previewError.message : 'This file is not available.';
        }
      } else {
        result.error = message;
      }
    }

    return result;
  }, [api, keyOf, checkoutRoot]);

  const loadFile = useCallback(async (relativePath: string): Promise<LoadedFile> => (
    _fileCache.get(keyOf(relativePath)) ?? readTabFile(relativePath)
  ), [keyOf, readTabFile]);

  // Load file when active tab changes
  useEffect(() => {
    if (!activeTab) {
      setLoadedFile(null);
      return;
    }

    let cancelled = false;
    setLoading(true);

    loadFile(activeTab.filePath).then((loaded) => {
      if (!cancelled) {
        // A cancelled activation must not replace the entry a watcher is
        // reloading. Prefer any newer entry published while this load waited.
        const result = _fileCache.get(loaded.identity) ?? loaded;
        _fileCache.set(result.identity, result);
        setLoadedFile(result);
        // Reset preview mode for markdown/svg, unless a line in it was asked for
        if (result.fileType === 'markdown' || result.fileType === 'svg' || result.fileType === 'html') {
          setPreviewMode(scrollTargetRef.current?.filePath === result.filePath ? 'source' : 'preview');
        }
        setLoading(false);
      }
    });

    return () => { cancelled = true; };
  }, [activeTab?.filePath, loadFile]);

  // ── Tabs per scope ────────────────────────────────────────────────

  // Switch to this scope's tabs, reading its saved ones back the first time.
  // Saving waits until the read is done so an empty set never overwrites them.
  useEffect(() => {
    const restoreId = scopeId(projectId, scopeKey);
    const isCurrent = () => scopeId(fileState.projectId, fileState.scopeKey) === restoreId;
    // Claiming unowned tabs on the same scope switches nothing.
    const leavingProject = fileState.projectId !== null && fileState.projectId !== projectId;
    if (leavingProject || fileState.scopeKey !== scopeKey) {
      // Caches are keyed by checkout, so this only frees memory; the save
      // times are dropped so a stale one never hides an external change.
      _fileCache.clear();
      _savedMtimes.clear();
      disposeCleanModels();
    }
    fileState.setScope(scopeKey, projectId);
    if (_restoredScopes.has(restoreId)) return;
    let cancelled = false;
    async function restore() {
      try {
        const raw = await api.storage.project.read(tabStateKey(scopeKey));
        if (cancelled || !isCurrent()) return;
        if (raw && typeof raw === 'string') {
          const data = JSON.parse(raw);
          if (data && data.tabs && Array.isArray(data.tabs)) {
            _restoredScopes.add(restoreId);
            fileState.restore(data);
            return;
          }
        }
      } catch {
        // Fresh start — no persisted tabs
      }
      if (!cancelled) _restoredScopes.add(restoreId);
    }
    restore();
    return () => { cancelled = true; };
  }, [api, projectId, scopeKey]);

  useEffect(() => {
    const persist = () => {
      const key = fileState.scopeKey;
      // Never write another project's tabs into this project's storage.
      if (fileState.projectId !== projectId || !_restoredScopes.has(scopeId(projectId, key))) return;
      const data = fileState.serialize();
      api.storage.project.write(tabStateKey(key), JSON.stringify(data)).catch(() => {});
    };

    return fileState.subscribe(persist);
  }, [api, projectId]);

  // ── Tab close handler (with dirty check) ──────────────────────────

  const handleCloseTab = useCallback(async (tabId: string) => {
    const tab = fileState.getTab(tabId);
    if (!tab) return;

    // If pinned, unpin first (don't close)
    if (tab.isPinned) {
      fileState.unpinTab(tabId);
      return;
    }

    if (tab.isDirty) {
      setUnsavedDialog({
        tabId,
        pendingAction: () => {
          // Dispose the Monaco model for this file
          disposeModel(keyOf(tab.filePath));
          _fileCache.delete(keyOf(tab.filePath));
          fileState.closeTab(tabId);
        },
      });
      return;
    }

    disposeModel(keyOf(tab.filePath));
    _fileCache.delete(keyOf(tab.filePath));
    fileState.closeTab(tabId);
  }, [keyOf]);

  // ── Save file ─────────────────────────────────────────────────────

  // Record mtime so the file watcher can distinguish our write from external changes.
  // Best-effort: a failed stat after a successful write must not fail the save.
  const recordSavedMtime = useCallback(async (filePath: string) => {
    try {
      const stat = await api.files.stat(filePath);
      _savedMtimes.set(keyOf(filePath), stat.modifiedAt);
    } catch {
      _savedMtimes.delete(keyOf(filePath));
    }
  }, [api, keyOf]);

  const writeContent = useCallback(async (filePath: string, content: string, normalizeTo?: 'LF' | 'CRLF') => {
    try {
      if (normalizeTo && !await api.ui.showConfirm(
        `"${getFileName(filePath)}" has mixed line endings. Saving will convert them to ${normalizeTo}. Continue?`,
        { confirmLabel: 'Convert and save' },
      )) return false;
      await api.files.writeFile(filePath, content);
      return true;
    } catch (err) {
      api.ui.showError(`Failed to save: ${err}`);
      return false;
    }
  }, [api]);

  /** Write the editor content to disk. Returns false (and surfaces the error) on failure. */
  const saveFile = useCallback(async (filePath: string): Promise<boolean> => {
    const snapshot = getSaveContent(keyOf(filePath));
    if (snapshot === null) {
      api.ui.showError('Failed to save: editor content is unavailable');
      return false;
    }
    const { content, normalizeTo } = snapshot;
    if (!await writeContent(filePath, content, normalizeTo)) return false;
    await recordSavedMtime(filePath);
    updateSavedContent(keyOf(filePath), content);
    const tab = fileState.getTabByPath(filePath);
    if (tab) {
      fileState.setTabDirty(tab.id, false);
    }
    if (isHtmlFile(filePath)) { const cached = _fileCache.get(keyOf(filePath)); if (cached) cached.content = content; }
    fileState.triggerRefresh();
    return true;
  }, [api, recordSavedMtime, keyOf, writeContent]);

  // ── Dirty change handler ──────────────────────────────────────────

  const handleDirtyChange = useCallback((dirty: boolean) => {
    if (!activeTab) return;
    fileState.setTabDirty(activeTab.id, dirty);
  }, [activeTab?.id]);

  // ── Save from Monaco (Cmd+S) ─────────────────────────────────────

  // Resolves false on failure so MonacoEditor keeps the draft dirty.
  const handleSave = useCallback(async (newContent: string, normalizeTo?: 'LF' | 'CRLF'): Promise<boolean> => {
    if (!activeTab) return false;
    if (!await writeContent(activeTab.filePath, newContent, normalizeTo)) return false;
    await recordSavedMtime(activeTab.filePath);
    updateSavedContent(keyOf(activeTab.filePath), newContent);
    fileState.setTabDirty(activeTab.id, false);
    fileState.triggerRefresh();
    // Update cache
    const key = keyOf(activeTab.filePath);
    const cached = _fileCache.get(key);
    if (cached?.fileType === 'svg') {
      // A new object, so Preview redraws from the saved text.
      const saved = { ...cached, content: newContent, binaryData: svgDataUrl(newContent) };
      _fileCache.set(key, saved);
      setLoadedFile(current => current?.identity === key ? saved : current);
    } else if (cached) {
      cached.content = newContent;
    }
    return true;
  }, [writeContent, recordSavedMtime, keyOf, activeTab?.id, activeTab?.filePath]);

  // ── Scroll state handler ──────────────────────────────────────────

  const handleScrollStateChange = useCallback((scrollState: ScrollState) => {
    if (!activeTab) return;
    fileState.setTabScrollState(activeTab.id, scrollState);
  }, [activeTab?.id]);

  // ── Cursor change handler (status bar) ────────────────────────────

  const handleCursorChange = useCallback((line: number, column: number) => {
    setCursorLine(line);
    setCursorColumn(column);
  }, []);

  // ── External change detection ─────────────────────────────────────
  // Watch open tabs for changes made by agents or collaborators after a save.
  // When a change originates externally, update Monaco's saved baseline so the
  // dirty indicator reflects whether the editor content matches the new disk state.

  useEffect(() => {
    let active = true;
    // Separate watch batches can overlap. Only the latest reload of a given
    // open file may publish its content, mtime or saved baseline.
    const reloads = new Map<string, symbol>();
    const onEvents = async (events: FileEvent[]) => {
      if (!active) return;
      // A remote watch that lost events names the project itself: recheck every open file.
      const changed = isRemoteProjectId(api.context.projectId || '') && events.some(event => event.path === api.context.projectPath)
        ? fileState.getOrderedTabs()
        // 'created' too: saving by rename replaces an open file.
        : events.flatMap(event => event.type === 'deleted' ? [] : tabsForEvent(event.path, api.context.projectPath));
      for (const tab of changed) {
        if (!active) return;
        const { filePath } = tab;
        const key = keyOf(filePath);
        const reload = Symbol();
        reloads.set(key, reload);
        const isCurrent = () => active && reloads.get(key) === reload;
        try {
          const stat = await api.files.stat(filePath);
          if (!isCurrent()) continue;
          const cached = _fileCache.get(key);
          if (!cached) continue;
          const knownMtime = _savedMtimes.get(key);
          // If mtime matches our last save, this is our own write — skip.
          // A load error is always retried: its cause can clear without a new mtime.
          if (!cached.error && knownMtime !== undefined && stat.modifiedAt === knownMtime) continue;

          // Images and failed loads have no editor content to protect: read them afresh.
          if (cached.error || cached.fileType === 'image' || (cached.fileType === 'too-large' && IMAGE_EXTENSIONS.has(getExtension(filePath)))) {
            const reread = await readTabFile(filePath);
            if (!isCurrent() || _fileCache.get(key) !== cached) continue;
            // A failed re-read keeps the image already showing.
            if (reread.error && !cached.error) continue;
            _savedMtimes.set(key, stat.modifiedAt);
            _fileCache.set(key, reread);
            if (cached.error && fileState.getActiveTab()?.filePath === filePath) {
              setPreviewMode(scrollTargetRef.current?.filePath === filePath ? 'source' : 'preview');
            }
            setLoadedFile(current => current?.identity === key ? reread : current);
            continue;
          }
          if (cached.fileType !== 'text' && cached.fileType !== 'markdown' && cached.fileType !== 'html' && cached.fileType !== 'svg') continue;

          const newContent = await api.files.readFile(filePath);
          if (!isCurrent() || _fileCache.get(key) !== cached) continue;
          // Asked after the read, so edits typed during it count.
          const unsaved = isModelDirty(key, { ignorePendingReload: !tab.isDirty });
          if (tab.isDirty) tel.event('clubhouse.editor.save_conflict');
          _savedMtimes.set(key, stat.modifiedAt);
          updateSavedContent(key, newContent);
          // Monaco now shows dirty only when editor content differs from newContent.
          // Handing it the new content would replace unsaved edits and their undo history.
          if (unsaved) continue;
          const reloaded = { ...cached, content: newContent, binaryData: cached.fileType === 'svg' ? svgDataUrl(newContent) : cached.binaryData };
          _fileCache.set(key, reloaded);
          setLoadedFile(current => current?.identity === key ? reloaded : current);
        } catch {
          // File may have been deleted or be temporarily unreadable
        } finally {
          if (isCurrent()) reloads.delete(key);
        }
      }
    };
    watchEventsRef.current = onEvents;
    const disposable = api.files.watch('**/*', onEvents);
    return () => { active = false; watchEventsRef.current = null; disposable.dispose(); };
  }, [api, keyOf, readTabFile, watchStatus.revision]);

  // The watch above leaves out node_modules, dist, __pycache__ and the like, so an
  // open file inside one is watched by name, which watches its folder, not the project. Without
  // it the tab would show stale content, and Save would overwrite newer disk content.
  const [excludedTabPaths, setExcludedTabPaths] = useState<string[]>(excludedTabPathsNow);
  useEffect(() => {
    const sync = () => setExcludedTabPaths(prev => {
      const next = excludedTabPathsNow();
      return next.length === prev.length && next.every((value, i) => value === prev[i]) ? prev : next;
    });
    sync();
    return fileState.subscribe(sync);
  }, []);
  // Local projects only: a remote watch that fails (too many watches, a file that
  // is missing or whose folder is removed) pauses live updates for the whole panel.
  const remoteProject = isRemoteProjectId(api.context.projectId || '');
  useEffect(() => {
    if (remoteProject) return undefined;
    const disposables = excludedTabPaths.map(filePath => api.files.watch(filePath, events => { void watchEventsRef.current?.(events); }));
    return () => { for (const disposable of disposables) disposable.dispose(); };
  }, [api, watchStatus.revision, excludedTabPaths, remoteProject]);

  // ── Reveal in tree ────────────────────────────────────────────────

  const handleRevealInTree = useCallback((filePath: string) => {
    // The FileTree listens to selectedPath changes
    fileState.selectedPath = filePath;
    fileState.notify();
  }, []);

  // ── Unsaved dialog handlers ───────────────────────────────────────

  const handleDialogSave = useCallback(async () => {
    if (!unsavedDialog) return;
    const tab = fileState.getTab(unsavedDialog.tabId);
    const saved = tab ? await saveFile(tab.filePath) : true;
    const action = unsavedDialog.pendingAction;
    setUnsavedDialog(null);
    // A failed save keeps the tab open and dirty — closing would discard the draft
    if (saved) action();
  }, [unsavedDialog, saveFile]);

  const handleDialogDiscard = useCallback(() => {
    if (!unsavedDialog) return;
    const tab = fileState.getTab(unsavedDialog.tabId);
    if (tab) {
      fileState.setTabDirty(unsavedDialog.tabId, false);
    }
    const action = unsavedDialog.pendingAction;
    setUnsavedDialog(null);
    action();
  }, [unsavedDialog]);

  const handleDialogCancel = useCallback(() => {
    setUnsavedDialog(null);
  }, []);

  const watchNotice = watchStatus.paused ? React.createElement('div', { role: 'status', className: 'px-3 py-1 text-xs text-ctp-subtext0' }, 'Live updates paused. ', React.createElement('button', { type: 'button', onClick: watchStatus.retry }, 'Retry')) : null;

  // ── Render ──────────────────────────────────────────────────────────

  // No tabs open — empty state
  if (!activeTab || !loadedFile || loadedFile.identity !== keyOf(activeTab.filePath)) {
    return React.createElement('div', {
      className: 'flex flex-col h-full bg-ctp-base',
    },
      watchNotice,
      // Still show tab bar if there are tabs (loading state)
      fileState.openTabs.length > 0
        ? React.createElement(TabBar, { api, onCloseTab: handleCloseTab, onRevealInTree: handleRevealInTree })
        : null,
      React.createElement('div', {
        className: 'flex flex-col items-center justify-center flex-1 text-ctp-overlay1',
      },
        React.createElement('svg', {
          width: 40, height: 40, viewBox: '0 0 24 24', fill: 'none',
          stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round',
          className: 'mb-3 opacity-50',
        },
          React.createElement('path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }),
          React.createElement('polyline', { points: '14 2 14 8 20 8' }),
        ),
        React.createElement('p', { className: 'text-[13px] text-ctp-text' }, 'Select a file to view'),
        React.createElement('p', { className: 'text-xs mt-1' }, 'Click a file in the sidebar'),
      ),
    );
  }

  if (loading) {
    return React.createElement('div', {
      className: 'flex flex-col h-full bg-ctp-base',
    },
      watchNotice,
      React.createElement(TabBar, { api, onCloseTab: handleCloseTab, onRevealInTree: handleRevealInTree }),
      React.createElement('div', {
        className: 'flex items-center justify-center flex-1 text-ctp-overlay1 text-xs',
      }, 'Loading'),
    );
  }

  const fileName = getFileName(activeTab.filePath);
  const ext = getExtension(activeTab.filePath);
  const lang = getLanguage(ext);

  // True when the Monaco editor is the active view (drives the cursor position)
  const isEditorVisible = loadedFile.fileType === 'text' ||
    ((loadedFile.fileType === 'markdown' || loadedFile.fileType === 'svg' || loadedFile.fileType === 'html') && previewMode === 'source');

  // The path below the tree's root: a worktree's files without its folder prefix.
  const displayPath = scopeRoot && scopeRoot !== '.' && activeTab.filePath.startsWith(`${scopeRoot}/`)
    ? activeTab.filePath.slice(scopeRoot.length + 1)
    : activeTab.filePath;

  const segment = (mode: 'preview' | 'source', label: string) => React.createElement('button', {
    type: 'button',
    className: `h-6 px-2 rounded text-xs transition-colors ${previewMode === mode ? 'bg-surface-1 text-ctp-text' : 'text-ctp-subtext0 hover:text-ctp-text'}`,
    'aria-pressed': previewMode === mode,
    onClick: () => setPreviewMode(mode),
  }, label);

  const divider = React.createElement('span', { className: 'w-px h-3.5 bg-surface-1 flex-shrink-0', 'aria-hidden': true });

  // Right side of the tab strip: what the breadcrumb can't show
  const trailing = React.createElement(React.Fragment, null,
    (loadedFile.fileType === 'markdown' || loadedFile.fileType === 'svg' || loadedFile.fileType === 'html')
      ? React.createElement('div', { className: 'flex items-center gap-0.5 p-0.5 rounded-md bg-surface-0 flex-shrink-0' },
          segment('preview', 'Preview'),
          segment('source', 'Source'),
        )
      : null,
    React.createElement('span', {
      className: 'font-mono text-[11.5px] truncate min-w-0',
      title: activeTab.filePath,
      'data-testid': 'files-active-path',
    }, displayPath),
    isEditorVisible ? divider : null,
    isEditorVisible
      ? React.createElement('span', { className: 'flex-shrink-0 whitespace-nowrap', 'data-testid': 'files-cursor' }, `Ln ${cursorLine}, Col ${cursorColumn}`)
      : null,
    React.createElement(FileMenuButton, {
      items: [
        { id: 'reveal-os', label: revealLabel(), onSelect: () => { api.files.showInFolder(activeTab.filePath).catch(() => {}); } },
        { id: 'copy-path', label: 'Copy path', onSelect: () => { navigator.clipboard.writeText(activeTab.filePath).catch(() => {}); } },
        { id: 'reveal-tree', label: 'Reveal in file tree', onSelect: () => handleRevealInTree(activeTab.filePath) },
      ],
    }),
  );

  let body: React.ReactElement;

  switch (loadedFile.fileType) {
    case 'none':
      body = React.createElement('div', { role: 'alert', className: 'p-4 text-xs text-ctp-error' }, loadedFile.error || 'This file is not available.');
      break;

    case 'read-only':
      body = React.createElement('div', { className: 'flex flex-col flex-1 min-h-0' },
        React.createElement('div', { className: 'px-3 py-1 text-xs text-ctp-overlay1' }, 'Read-only preview'),
        loadedFile.preview ? React.createElement(PreviewBody, {
          preview: loadedFile.preview,
          htmlTarget: { path: activeTab.filePath, root: api.context.projectPath, projectId: api.context.projectId },
          allowHtmlPreview: true,
          identity: keyOf(activeTab.filePath),
          allowLocalFiles: !isRemoteProjectId(api.context.projectId || ''),
          showOpenHint: false,
          target: { path: activeTab.filePath, line: scrollTarget?.filePath === activeTab.filePath ? scrollTarget.line : undefined, col: scrollTarget?.column },
        }) : null,
      );
      break;

    case 'binary':
      body = React.createElement('div', {
        className: 'flex flex-col items-center justify-center flex-1 text-ctp-subtext0 gap-3',
      },
        React.createElement('p', { className: 'text-xs' }, 'Cannot display binary file'),
        React.createElement(OpenInFinderButton, { api, relativePath: activeTab.filePath }),
      );
      break;

    case 'too-large':
      body = React.createElement('div', {
        className: 'flex flex-col items-center justify-center flex-1 text-ctp-subtext0 gap-3',
      },
        React.createElement('p', { className: 'text-xs' }, 'File too large to display'),
        React.createElement(OpenInFinderButton, { api, relativePath: activeTab.filePath }),
      );
      break;

    case 'image':
      body = React.createElement('div', {
        className: 'flex items-center justify-center flex-1 p-4 overflow-auto',
      },
        React.createElement('img', {
          src: loadedFile.binaryData,
          alt: fileName,
          className: 'max-w-full max-h-full object-contain',
        }),
      );
      break;

    case 'svg':
      if (previewMode === 'preview') {
        body = React.createElement('div', {
          className: 'flex items-center justify-center flex-1 p-4 overflow-auto',
        },
          React.createElement('img', {
            src: loadedFile.binaryData,
            alt: fileName,
            className: 'max-w-full max-h-full object-contain',
          }),
        );
      } else {
        body = React.createElement('div', { className: 'flex-1 min-h-0' },
          React.createElement(MonacoEditor, {
            key: keyOf(activeTab.filePath),
            value: loadedFile.content,
            language: 'xml',
            onSave: handleSave,
            onDirtyChange: handleDirtyChange,
            filePath: keyOf(activeTab.filePath),
            initialScrollState: activeTab.scrollState,
            onScrollStateChange: handleScrollStateChange,
            scrollTo: scrollTarget?.filePath === activeTab.filePath ? scrollTarget : null,
            onScrolledTo: clearScrollTarget,
            onCursorChange: handleCursorChange,
          }),
        );
      }
      break;

    case 'html':
    case 'markdown':
      if (previewMode === 'preview') {
        body = React.createElement('div', { className: 'flex-1 min-h-0 overflow-auto' },
          loadedFile.fileType === 'html'
            ? React.createElement(HtmlPreview, { content: loadedFile.content, identity: keyOf(activeTab.filePath), target: { path: activeTab.filePath, root: api.context.projectPath, projectId: api.context.projectId } })
            : React.createElement(MarkdownPreview, { content: loadedFile.content, allowLocalFiles: !isRemoteProjectId(api.context.projectId || '') }),
        );
      } else {
        body = React.createElement('div', { className: 'flex-1 min-h-0' },
          React.createElement(MonacoEditor, {
            key: keyOf(activeTab.filePath),
            value: loadedFile.content,
            language: loadedFile.fileType === 'html' ? 'html' : 'markdown',
            onSave: handleSave,
            onDirtyChange: handleDirtyChange,
            filePath: keyOf(activeTab.filePath),
            initialScrollState: activeTab.scrollState,
            onScrollStateChange: handleScrollStateChange,
            scrollTo: scrollTarget?.filePath === activeTab.filePath ? scrollTarget : null,
            onScrolledTo: clearScrollTarget,
            onCursorChange: handleCursorChange,
          }),
        );
      }
      break;

    default: // text
      body = React.createElement('div', { className: 'flex-1 min-h-0' },
        React.createElement(MonacoEditor, {
          key: keyOf(activeTab.filePath),
          value: loadedFile.content,
          language: lang,
          onSave: handleSave,
          onDirtyChange: handleDirtyChange,
          filePath: keyOf(activeTab.filePath),
          initialScrollState: activeTab.scrollState,
          onScrollStateChange: handleScrollStateChange,
          scrollTo: scrollTarget?.filePath === activeTab.filePath ? scrollTarget : null,
          onScrolledTo: clearScrollTarget,
          onCursorChange: handleCursorChange,
        }),
      );
      break;
  }

  const dialogFileName = unsavedDialog
    ? getFileName(fileState.getTab(unsavedDialog.tabId)?.filePath || '')
    : '';

  return React.createElement('div', {
    className: 'flex flex-col h-full bg-ctp-base relative',
  },
    watchNotice,
    React.createElement(TabBar, { api, onCloseTab: handleCloseTab, onRevealInTree: handleRevealInTree, trailing }),
    isRemoteProjectId(api.context.projectId || '')
      ? React.createElement('div', { className: 'px-3 py-1 text-xs text-ctp-subtext0', role: 'note' }, remoteSaveNotice(api.context.projectId!, api.context.projectPath || '', activeTab?.filePath || ''))
      : null,
    activeTab ? React.createElement(RemoteSaveReconciliation, { key: keyOf(activeTab.filePath), files: api.files, filePath: activeTab.filePath }) : null,
    body,
    // Unsaved changes dialog
    unsavedDialog
      ? React.createElement(UnsavedDialog, {
          fileName: dialogFileName,
          onSave: handleDialogSave,
          onDiscard: handleDialogDiscard,
          onCancel: handleDialogCancel,
        })
      : null,
  );
}
