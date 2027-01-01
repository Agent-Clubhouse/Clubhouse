import { useEffect, useMemo, useRef, useState } from 'react';
import { useElementWidth } from '../hooks/useElementWidth';
import { FileTreeView } from '../features/files/FileTreeView';
import { MonacoEditor } from '../plugins/builtin/files/MonacoEditor';
import { EXT_TO_LANG } from '../plugins/builtin/files/file-icons';
import { showConfirmDialog } from '../plugins/PluginDialog';
import { RemoteSaveReconciliation } from '../plugins/RemoteSaveReconciliation';
import { tel } from '../telemetry';
import { EmptyState } from '../components/EmptyState';
import { panelButton } from './agentPanelStyles';
import { panelFiles, panelTargetCurrent, relativePanelPath, usePanelChatBridge, usePanelTarget } from './agentPanelChatBridge';
import { DEFAULT_PANEL, agentPanelShortcutAllowed, panelScopeKey, useAgentPanelStore, type AgentPanelScope, type ChangedLines } from './agentPanelStore';

/** Narrower than this, the tree would leave the editor under about 280px, so the panel shows one at a time. */
export const FILES_SPLIT_MIN = 460;

/** Shared tree and cached Files editor; the host owns only agent routing and panel state. */
export function AgentPanelFilesSurface({ scope }: { scope: AgentPanelScope }) {
  const target = usePanelTarget(scope);
  const key = panelScopeKey(scope);
  const panel = useAgentPanelStore(s => s.panels[key] ?? DEFAULT_PANEL);
  const tab = panel.innerTabs.files?.tabs.find(t => t.id === panel.innerTabs.files?.activeTab);
  const path = target && tab ? relativePanelPath(target.root, tab.id) : null;
  const identity = target && path ? `${key}/${target.root}/${path}` : null;
  const files = useMemo(() => target ? panelFiles(target) : null,
    [key, target?.root, target?.satelliteId, target?.generation]);
  // A panel too narrow for the tree beside the editor shows one at a time.
  const split = useRef<HTMLDivElement>(null);
  const splitWidth = useElementWidth(split, !!files);
  const narrow = splitWidth > 0 && splitWidth < FILES_SPLIT_MIN;
  const [treeOpen, setTreeOpen] = useState(false);
  useEffect(() => { setTreeOpen(false); }, [path]);
  const showTree = !narrow || !path || treeOpen;
  const showContent = !narrow || !showTree;
  const [reload, setReload] = useState(0);
  const [loaded, setLoaded] = useState<{ identity: string; text?: string; error?: string } | null>(null);
  const [selection, setSelection] = useState<{ identity: string; lines: ChangedLines } | null>(null);
  const [dirty, setDirty] = useState(false);
  const [cursor, setCursor] = useState<{ identity: string; line: number; column: number } | null>(null);
  const [saveError, setSaveError] = useState<{ identity: string; text: string } | null>(null);

  useEffect(() => {
    if (!files || !target) return;
    const subscription = files.watch('**/*', events => {
      if (!path || events.some(event => relativePanelPath(target.root, event.path) === path || event.path === target.root)) setReload(value => value + 1);
    });
    return () => subscription.dispose();
  }, [files, path]);

  useEffect(() => {
    if (!identity || !files || !path) return;
    let active = true;
    setSaveError(null);
    files.stat(path).then(stat => {
      if (stat.size > 1_000_000) throw new Error('This file is too large for the text editor (over 1 MB).');
      return files.readFile(path);
    }).then(text => { if (active) setLoaded({ identity, text }); })
      .catch(error => {
        tel.exception(error, { handled: true });
        if (active) setLoaded({ identity, error: error instanceof Error ? error.message : 'Could not read this file.' });
      });
    return () => { active = false; };
  }, [files, identity, path, tab?.revision, reload]);

  const fileLoader = useMemo(() => files ? async (directory: string) => {
    const nodes = await files.readTree(directory || '.', { includeHidden: true, depth: 1 });
    return nodes.map(node => ({ name: node.name, isDirectory: node.isDirectory, path: directory ? `${directory}/${node.name}` : node.name }));
  } : undefined, [files]);
  const current = loaded?.identity === identity ? loaded : null;
  const selected = selection?.identity === identity ? selection.lines : null;
  const stopFollowing = () => useAgentPanelStore.getState().setFileFollow(scope, false);
  const reveal = useMemo(() => {
    if (!panel.open || panel.surface !== 'files') return null;
    return tab?.location ?? (tab?.follow !== false && tab?.changedLines?.length ? { line: tab.changedLines[0].startLine } : null);
  }, [panel.open, panel.surface, tab?.location, tab?.follow, tab?.changedLines]);
  const position = cursor && cursor.identity === identity ? cursor : { line: 1, column: 1 };
  const save = async (text: string, normalizeTo?: 'LF' | 'CRLF'): Promise<boolean> => {
    if (!files || !path || !target || !identity) return false;
    if (normalizeTo && !await showConfirmDialog(
      `"${path.slice(path.lastIndexOf('/') + 1)}" has mixed line endings. Saving will convert them to ${normalizeTo}. Continue?`,
      { confirmLabel: 'Convert and save' },
    ).promise) return false;
    if (!panelTargetCurrent(target)) return false;
    try {
      await files.writeFile(path, text);
      // Another file may be open by now; what it shows stays.
      if (panelTargetCurrent(target)) {
        setLoaded(shown => shown?.identity === identity ? { identity, text } : shown);
        setSaveError(null);
      }
      return true;
    } catch (error) {
      tel.exception(error, { handled: true });
      setSaveError({ identity, text: 'Could not save this file. Your editor draft is retained.' });
      return false;
    }
  };

  if (!target || !files) return <p role="status" className="p-3 text-xs text-ctp-subtext0">This agent worktree is unavailable. Reconnect to its host or select the agent again.</p>;
  return <div className="h-full min-h-0 flex flex-col">
    <div className="flex items-center gap-2 px-2 py-1 min-h-[34px] text-xs text-ctp-subtext0 border-b border-surface-0 bg-ctp-mantle">
      {narrow && path && <button type="button" className={`${panelButton} flex-shrink-0 text-ctp-text`} aria-pressed={treeOpen} data-testid="files-tree-toggle"
        onClick={() => setTreeOpen(open => !open)}>{treeOpen ? 'Back to file' : 'Files'}</button>}
      <span data-testid="files-active-path" className="truncate mr-auto">{path ?? 'Select a file in this agent worktree'}</span>
      {dirty && <span title="Unsaved changes">Unsaved</span>}
      {path && <span data-testid="files-cursor">Ln {position.line}, Col {position.column}</span>}
      {selected && path && <button type="button" className={`${panelButton} flex-shrink-0 text-ctp-text`} onClick={() => {
        usePanelChatBridge.getState().add(scope, { path, ...selected });
      }}>Add to chat</button>}
    </div>
    {saveError && saveError.identity === identity && <p role="alert" className="p-2 text-xs text-ctp-red">{saveError.text}</p>}
    {target.satelliteId && path && <RemoteSaveReconciliation key={identity!} files={files} filePath={path} />}
    <div ref={split} className="flex flex-1 min-h-0">
      <div data-testid="files-tree-pane" hidden={!showTree} className={narrow ? 'flex-1 min-w-0 overflow-auto' : 'w-44 min-w-[140px] overflow-auto border-r border-surface-0'}>
        <FileTreeView key={`${key}:${target.root}`} selectedPath={path} showHidden
          loadDir={fileLoader!} onSelectFile={file => {
            const relative = relativePanelPath(target.root, file);
            setTreeOpen(false);
            if (relative) useAgentPanelStore.getState().openFile(scope, relative);
          }} />
      </div>
      <div data-testid="files-content-pane" hidden={!showContent} className="flex-1 min-w-0 min-h-0">
        {current?.error ? <p role="alert" className="p-3 text-xs">{current.error}</p> : current?.text !== undefined && identity && path ?
          <MonacoEditor value={current.text} filePath={identity} language={EXT_TO_LANG[path.split('.').pop()?.toLowerCase() ?? ''] ?? 'plaintext'}
            onSave={save} onDirtyChange={setDirty} onUserEdit={stopFollowing}
            onCursorChange={(line, column) => setCursor({ identity, line, column })}
            onLineSelection={lines => {
              setSelection(lines ? { identity, lines } : null);
              useAgentPanelStore.getState().update(scope, { selection: lines ? { path, ...lines } : null });
              if (lines) stopFollowing();
            }} changedLines={tab?.changedLines}
            scrollTo={reveal} canFocusEditor={agentPanelShortcutAllowed} />
          : path ? <p role="status" className="p-3 text-xs text-ctp-subtext0">Loading file…</p>
          : <div role="status" className="h-full flex items-center justify-center p-3"><EmptyState
              icon={<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d="M6 3h8l4 4v14H6z" /><path d="M14 3v5h4" /></svg>}
              title="Select a file to view." description="Choose a file from the tree." /></div>}
      </div>
    </div>
  </div>;
}
