export type PaneSurface = 'files' | 'changes' | 'terminal' | 'browser' | 'artifacts';
export interface PaneTab { id: string; title: string; changed?: boolean; follow?: boolean; artifactId?: string; version?: number; pendingVersion?: number; changedLines?: { startLine: number; endLine: number }[] }
export interface PaneState {
 backgroundOpen?: boolean;
 open: boolean; surface: string; follow: boolean;
 innerTabs: Partial<Record<string, { tabs: PaneTab[]; activeTab: string | null }>>;
 changed: Partial<Record<string, boolean>>;
 changesScope?: 'uncommitted' | 'branch' | 'turn';
 selection: { path: string; startLine: number; endLine: number } | null;
}
export interface PaneOpen { surface: PaneSurface; title?: string; path?: string; startLine?: number; endLine?: number; scope?: 'uncommitted' | 'branch' | 'turn'; url?: string; artifactId?: string; version?: number }
export interface PaneCommand { agentId: string; state: PaneState }
export interface QueuedPaneCommand { seq: number; request: PaneOpen | null }
export function applyPaneRequest(state: PaneState, request: PaneOpen | null): PaneState {
 return request ? openPane(state, request) : { ...state, open: false };
}
function hasControlCharacters(value: string): boolean {
 for (let index = 0; index < value.length; index += 1) {
  const code = value.charCodeAt(index);
  if (code < 32 || code === 127 || (code >= 128 && code <= 159)) return true;
 }
 return false;
}
export const emptyPane = (): PaneState => ({ open: false, surface: 'files', follow: true, innerTabs: {}, changed: {}, selection: null });
export function validatePaneOpen(args: Record<string, unknown>): PaneOpen {
 if (Object.keys(args).some(k => !['surface', 'path', 'startLine', 'endLine', 'scope', 'url', 'artifactId', 'version'].includes(k))) throw new Error('Only the calling agent’s own panel is allowed; targeting arguments refused');
 if (!['files', 'changes', 'terminal', 'browser', 'artifacts'].includes(String(args.surface))) throw new Error('Invalid surface');
 if (args.surface === 'files') {
  const path = args.path;
  if (typeof path !== 'string' || !path || path.length > 4096 || hasControlCharacters(path) || path.includes(':') || path.includes(String.fromCharCode(92)) || path.startsWith('/') || path.split('/').some(p => p === '..' || p === '.' || !p)) throw new Error('Expected a worktree-relative path without traversal');
  for (const k of ['startLine', 'endLine']) if (args[k] !== undefined && (!Number.isSafeInteger(args[k]) || (args[k] as number) < 1)) throw new Error('Invalid line number');
  if (args.endLine !== undefined && (args.startLine === undefined || (args.endLine as number) < (args.startLine as number))) throw new Error('Invalid line range');
 } else if (args.path !== undefined || args.startLine !== undefined || args.endLine !== undefined) throw new Error('File arguments require files');
 if (args.scope !== undefined && (args.surface !== 'changes' || !['uncommitted', 'branch', 'turn'].includes(String(args.scope)))) throw new Error('Invalid Changes scope');
 if (args.url !== undefined) {
  if (args.surface !== 'browser' || typeof args.url !== 'string' || args.url.length > 8192) throw new Error('Invalid URL');
  const url = new URL(args.url);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Expected HTTP(S) URL without credentials');
 }
 if (args.artifactId !== undefined && (args.surface !== 'artifacts' || typeof args.artifactId !== 'string' || !/^[a-zA-Z0-9_-]{1,256}$/.test(args.artifactId))) throw new Error('Invalid artifact ID');
 if (args.version !== undefined && (args.surface !== 'artifacts' || args.artifactId === undefined || !Number.isSafeInteger(args.version) || (args.version as number) < 1)) throw new Error('Invalid artifact version');
 return args as unknown as PaneOpen;
}
/** A missing or legacy ID-only title must not become the panel label. */
export function artifactPanelTitle(title?: string): string {
 const value = title?.trim();
 return value && !/^\{?[a-f\d]{8}-?[a-f\d]{4}-?[a-f\d]{4}-?[a-f\d]{4}-?[a-f\d]{12}\}?$/i.test(value) ? value : 'Artifact';
}
export function openPane(current: PaneState, request: PaneOpen): PaneState {
 const existing = current.innerTabs[request.surface] ?? { tabs: [], activeTab: null };
 const matchingBrowser = request.surface === 'browser' && request.url
  ? existing.tabs.find(t => t.title === request.url) : undefined;
 let nextBrowser = existing.tabs.length + 1;
 while (existing.tabs.some(t => t.id === 'pane-browser-' + nextBrowser)) nextBrowser += 1;
 const id = request.surface === 'browser' && request.url
  ? matchingBrowser?.id ?? 'pane-browser-' + nextBrowser
  : request.artifactId ?? request.path ?? existing.activeTab ?? request.surface;
 const previous = existing.tabs.find(t => t.id === id);
 const follow = current.follow && previous?.follow !== false;
 const tab: PaneTab = { ...previous, ...(request.artifactId ? { artifactId: request.artifactId, version: follow ? request.version : previous?.version ?? request.version, pendingVersion: follow ? undefined : request.version } : {}), id, title: request.surface === 'artifacts' ? artifactPanelTitle(request.title ?? previous?.title) : request.url ?? previous?.title ?? (request.surface === 'browser' ? 'Browser 1' : id), changed: !follow };
 if (request.startLine !== undefined) tab.changedLines = [{ startLine: request.startLine, endLine: request.endLine ?? request.startLine }];
 return { ...current, open: true, backgroundOpen: !follow, surface: follow ? request.surface : current.surface, changesScope: request.scope ?? current.changesScope,
 innerTabs: { ...current.innerTabs, [request.surface]: { tabs: previous ? existing.tabs.map(t => t.id === id ? tab : t) : [...existing.tabs, tab], activeTab: follow ? id : existing.activeTab } },
 changed: { ...current.changed, [request.surface]: !follow } };
}
