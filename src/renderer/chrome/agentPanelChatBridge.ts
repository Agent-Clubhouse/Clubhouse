import { useEffect, useMemo } from 'react';
import { create } from 'zustand';
import type { FileEvent, FilesAPI } from '../../shared/plugin-types';
import type { Agent, AgentHookEvent } from '../../shared/types';
import type { ChatEvent } from '../../shared/chat';
import { useAgentStore } from '../stores/agentStore';
import { useProjectStore } from '../stores/projectStore';
import { namespacedAgentId, namespacedProjectId, useRemoteProjectStore } from '../stores/remoteProjectStore';
import { onRemoteChatEvent, useAnnexClientStore, type SatelliteConnection } from '../stores/annexClientStore';
import { useChatStore, type ToolCallItem } from '../stores/chatStore';
import { remoteFiles } from '../plugins/remote-files';
import { tel } from '../telemetry';
import { isNewChromeEnabled } from './chromeFlag';
import { panelScopeKey, panelSurfaceAllowed, useAgentPanelStore, type AgentPanelScope, type ChangedLines } from './agentPanelStore';

export interface PanelTarget {
  scope: AgentPanelScope;
  root: string;
  projectId: string;
  agentId: string;
  satelliteId?: string;
  generation?: number;
}

/** Resolve the pinned host first, then require membership in this exact project. */
export function resolvePanelTarget(scope: AgentPanelScope): PanelTarget | null {
  if (scope.hostId === 'local') {
    const agent = useAgentStore.getState().agents[scope.agentId];
    const project = useProjectStore.getState().projects.find(p => p.id === scope.projectId);
    if (!agent || !project || agent.projectId !== project.id || agent.kind !== 'durable') return null;
    return { scope, root: agent.worktreePath ?? project.path, agentId: agent.id, projectId: project.id };
  }
  const satellite = useAnnexClientStore.getState().satellites.find(s => !!s.fingerprint && `remote:${s.fingerprint.toLowerCase()}` === scope.hostId);
  if (!satellite || satellite.state !== 'connected' || satellite.needsPairing) return null;
  const agentId = namespacedAgentId(satellite.id, scope.agentId);
  const projectId = namespacedProjectId(satellite.id, scope.projectId);
  const agent = useRemoteProjectStore.getState().remoteAgents[agentId];
  const project = useRemoteProjectStore.getState().satelliteProjects[satellite.id]?.find(p => p.id === projectId);
  if (!agent || !project || agent.projectId !== projectId || agent.kind !== 'durable' || !agent.worktreePath) return null;
  return { scope, root: agent.worktreePath, agentId, projectId, satelliteId: satellite.id, generation: satellite.connectionGeneration };
}

/** Open only the main window's current local durable agent, after main resolves the file action. */
export function openActiveAgentPanelFile(path: string, line?: number, column?: number, agentId?: string): boolean {
  if (!isNewChromeEnabled()) return false;
  const store = useAgentPanelStore.getState();
  const scope = store.activeScope;
  if (!scope || scope.hostId !== 'local' || !panelSurfaceAllowed(scope, 'files')
    || (agentId !== undefined && agentId !== scope.agentId)
    || scope.agentId !== useAgentStore.getState().activeAgentId
    || scope.projectId !== useProjectStore.getState().activeProjectId) return false;
  const target = resolvePanelTarget(scope);
  const relative = target ? relativePanelPath(target.root, path) : null;
  if (!relative) return false;
  store.openFile(scope, relative, line !== undefined ? { line, column } : undefined);
  store.update(scope, { open: true, surface: 'files' });
  return true;
}

export function usePanelTarget(scope: AgentPanelScope | null): PanelTarget | null {
  useAgentStore(s => s.agents);
  useProjectStore(s => s.projects);
  useRemoteProjectStore(s => s.remoteAgents);
  useRemoteProjectStore(s => s.satelliteProjects);
  useAnnexClientStore(s => s.satellites);
  const key = scope ? panelScopeKey(scope) : null;
  const target = scope ? resolvePanelTarget(scope) : null;
  // Status/snapshot refreshes preserve the same resources until the resolved route changes.
  return useMemo(() => target, [key, target?.root, target?.satelliteId, target?.generation]);
}

export function panelTargetCurrent(target: PanelTarget): boolean {
  const current = resolvePanelTarget(target.scope);
  return !!current && current.root === target.root && current.satelliteId === target.satelliteId && current.generation === target.generation;
}

function hasControlOrColon(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    if (value.charCodeAt(index) < 32 || value[index] === ':') return true;
  }
  return false;
}

/** Tool paths and persisted tabs are untrusted; only worktree-relative paths survive. */
export function relativePanelPath(root: string, value: string): string | null {
  const base = root.replace(/\\/g, '/').replace(/\/+$/, '');
  const path = value.replace(/\\/g, '/');
  const relative = path.startsWith(`${base}/`) ? path.slice(base.length + 1) : path;
  if (!relative || relative.startsWith('/') || hasControlOrColon(relative) || relative.split('/').some(p => !p || p === '.' || p === '..')) return null;
  return relative;
}

type PanelFiles = Pick<FilesAPI, 'readFile' | 'writeFile' | 'readTree' | 'stat' | 'watch'>;
export function panelFiles(target: PanelTarget): PanelFiles {
  const check = (path: string) => {
    if (!panelTargetCurrent(target)) throw new Error('The agent worktree selection changed.');
    const relative = relativePanelPath(target.root, path);
    if (!relative) throw new Error('File is outside this agent worktree.');
    return relative;
  };
  if (target.satelliteId) {
    const files = remoteFiles(target.satelliteId, target.scope.projectId, target.root, target.scope.agentId, () => panelTargetCurrent(target));
    const scoped: PanelFiles = {
      readFile: p => files.readFile(check(p)), writeFile: (p, text) => files.writeFile(check(p), text),
      stat: p => files.stat(check(p)), readTree: (p = '.', options) => {
        if (!panelTargetCurrent(target)) return Promise.reject(new Error('The host selection changed.'));
        return files.readTree(p === '.' ? p : check(p), options);
      },
      watch: (glob, callback) => files.watch(glob, events => { if (panelTargetCurrent(target)) callback(events); }),
    };
    // Preserve the shared editor's uncertain-save reconciliation capability.
    for (const symbol of Object.getOwnPropertySymbols(files)) Object.defineProperty(scoped, symbol, Object.getOwnPropertyDescriptor(files, symbol)!);
    return scoped;
  }
  const full = (p: string) => `${target.root}/${check(p)}`;
  return {
    readFile: p => window.clubhouse.file.read(full(p), { withinRoot: target.root }),
    writeFile: (p, text) => window.clubhouse.file.write(full(p), text, { withinRoot: target.root }),
    stat: p => window.clubhouse.file.stat(full(p), { withinRoot: target.root }),
    readTree: (p = '.', options) => {
      if (!panelTargetCurrent(target)) return Promise.reject(new Error('The worktree selection changed.'));
      return window.clubhouse.file.readTree(p === '.' ? target.root : full(p), { ...options, withinRoot: target.root });
    },
    watch: (glob, callback) => {
      const watchId = `agent-panel:${crypto.randomUUID()}`;
      let disposed = false;
      const handler = (_event: unknown, data: { watchId: string; events: FileEvent[] }) => {
        if (!disposed && data.watchId === watchId && panelTargetCurrent(target)) callback(data.events);
      };
      window.clubhouse.file.onWatchEvent(handler);
      const stop = () => window.clubhouse.file.watchStop(watchId).catch(error => tel.exception(error, { handled: true }));
      void window.clubhouse.file.watchStart(watchId, `${target.root}/${glob}`).then(() => { if (disposed) void stop(); })
        .catch(error => tel.exception(error, { handled: true }));
      return { dispose() { disposed = true; window.clubhouse.file.offWatchEvent(handler); void stop(); } };
    },
  };
}

/** The changed span when the provider supplies before/after text, without guessing a line. */
export function changedLineSpan(before: string, after: string): ChangedLines[] {
  const oldLines = before.split('\n'), newLines = after.split('\n');
  let first = 0, oldEnd = oldLines.length, newEnd = newLines.length;
  while (first < oldEnd && first < newEnd && oldLines[first] === newLines[first]) first++;
  if (first === oldEnd && first === newEnd) return [];
  while (oldEnd > first && newEnd > first && oldLines[oldEnd - 1] === newLines[newEnd - 1]) { oldEnd--; newEnd--; }
  return [{ startLine: Math.min(first + 1, newLines.length), endLine: Math.max(first + 1, newEnd) }];
}

export function changedLinesFromPatch(patch: string): ChangedLines[] {
  const lines: ChangedLines[] = [];
  let line: number | null = null;
  const add = () => {
    const previous = lines[lines.length - 1];
    if (previous && previous.endLine === line! - 1) previous.endLine = line!;
    else if (!previous || previous.endLine !== line) lines.push({ startLine: line!, endLine: line! });
  };
  for (const text of patch.split('\n')) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (hunk) { line = Math.max(1, Number(hunk[1])); continue; }
    if (line === null || text.startsWith('\\')) continue;
    if (text.startsWith('+')) { add(); line++; }
    else if (text.startsWith('-')) add();
    else if (text.startsWith(' ')) line++;
  }
  return lines;
}

interface EditedFile { path: string; lines: ChangedLines[]; fragment?: { before: string; after: string } }
function editedFiles(tool: ToolCallItem): EditedFile[] {
  if (tool.status !== 'completed' || !['edit', 'delete', 'move'].includes(tool.toolKind)) return [];
  const diffs = tool.content.filter(c => c.type === 'diff');
  if (diffs.length) return diffs.map(diff => {
    const lines: ChangedLines[] = [];
    if (diff.unifiedDiff) lines.push(...changedLinesFromPatch(diff.unifiedDiff));
    else if (tool.rawOutput && typeof tool.rawOutput === 'object' && 'structuredPatch' in tool.rawOutput && Array.isArray(tool.rawOutput.structuredPatch)) {
      for (const value of tool.rawOutput.structuredPatch) {
        const hunk = value as { newStart?: number; lines?: unknown[] };
        if (Number.isSafeInteger(hunk?.newStart) && hunk.newStart! >= 0 && Array.isArray(hunk.lines) && hunk.lines.every(line => typeof line === 'string')) {
          lines.push(...changedLinesFromPatch(`@@ -0,0 +${hunk.newStart} @@\n${hunk.lines.join('\n')}`));
        }
      }
    } else if (diff.newText !== undefined && /^(Edit|MultiEdit)$/i.test(tool.toolName ?? '')) {
      return { path: diff.path, lines, fragment: { before: diff.oldText ?? '', after: diff.newText } };
    } else if (diff.newText !== undefined) lines.push(...changedLineSpan(diff.oldText ?? '', diff.newText));
    return { path: diff.path, lines };
  });
  return (tool.locations ?? []).map(location => ({ path: location.path,
    lines: location.line ? [{ startLine: location.line, endLine: location.line }] : [] }));
}

/** Mounted by the shell even while closed; exactly one listener for the selected identity. */
export function useAgentPanelEditBridge(scope: AgentPanelScope | null): void {
  const key = scope ? panelScopeKey(scope) : null;
  const target = usePanelTarget(scope);
  useEffect(() => {
    if (!scope || !target) return;
    let active = true;
    const emit = (path: string, lines: ChangedLines[] = [], fragment?: EditedFile['fragment']) => {
      if (!active || !panelTargetCurrent(target)) return;
      const relative = relativePanelPath(target.root, path);
      if (!relative) return;
      useAgentPanelStore.getState().agentEdited(scope, relative, lines);
      if (!fragment?.after) return;
      const revision = useAgentPanelStore.getState().panels[key!]?.innerTabs.files?.tabs.find(tab => tab.id === relative)?.revision;
      void panelFiles(target).readFile(relative).then(text => {
        if (!active || !panelTargetCurrent(target)) return;
        const at = text.indexOf(fragment.after);
        // Repeated text gives no reliable line location; leave markers absent.
        if (at < 0 || text.indexOf(fragment.after, at + 1) >= 0) return;
        const offset = text.slice(0, at).split('\n').length - 1;
        const changedLines = changedLineSpan(fragment.before, fragment.after).map(span => ({ startLine: span.startLine + offset, endLine: span.endLine + offset }));
        const current = useAgentPanelStore.getState().panels[key!], files = current?.innerTabs.files;
        if (!files || files.tabs.find(tab => tab.id === relative)?.revision !== revision) return;
        useAgentPanelStore.getState().update(scope, { innerTabs: { ...current.innerTabs, files: { ...files,
          tabs: files.tabs.map(tab => tab.id === relative ? { ...tab, changedLines } : tab) } } });
      }).catch(error => tel.exception(error, { handled: true }));
    };
    const seen = new Set<string>();
    const calls = new Map<string, ToolCallItem>();
    const receive = (event: ChatEvent) => {
      if (!active || event.agentId !== scope.agentId || !panelTargetCurrent(target)) return;
      if (event.type === 'session_started') { calls.clear(); seen.clear(); return; }
      if (event.type !== 'tool_call' && event.type !== 'tool_call_update') return;
      const id = `${event.sessionId}:${event.data.toolCallId}`;
      let item: ToolCallItem | undefined;
      if (event.type === 'tool_call') item = { ...event.data, kind: 'tool_call', id, sessionId: event.sessionId,
        seq: event.seq, ts: event.ts, toolKind: event.data.kind, content: event.data.content ?? [] };
      else {
        const previous = calls.get(id) ?? useChatStore.getState().agents[target.agentId]?.items.find((entry): entry is ToolCallItem =>
          entry.kind === 'tool_call' && entry.toolCallId === event.data.toolCallId && entry.sessionId === event.sessionId);
        if (previous) item = { ...previous, ...event.data, content: event.data.content
          ? event.data.contentMode === 'append' ? [...previous.content, ...event.data.content] : event.data.content : previous.content,
          status: event.data.status ?? previous.status };
      }
      if (!item) return;
      calls.set(id, item);
      const signature = `${id}:${JSON.stringify([item.status, item.content])}`;
      if (item.status !== 'completed' || seen.has(signature)) return;
      seen.add(signature);
      for (const edit of editedFiles(item)) emit(edit.path, edit.lines, edit.fragment);
    };
    // Live events only: transcript hydration must never move the person's Files tab.
    const offChat = target.satelliteId
      ? onRemoteChatEvent((satelliteId, event) => { if (satelliteId === target.satelliteId) receive(event); })
      : window.clubhouse.chat.onEvent(receive);
    const hook = (event: Pick<AgentHookEvent, 'kind' | 'toolName' | 'toolInput'>) => {
      if (event.kind !== 'post_tool' || !/^(Edit|Write|MultiEdit|apply_patch|str_replace_editor)$/i.test(event.toolName ?? '')) return;
      const path = event.toolInput?.file_path ?? event.toolInput?.path;
      if (typeof path === 'string') {
        const before = event.toolInput?.old_string, after = event.toolInput?.new_string;
        const written = event.toolInput?.content;
        emit(path, /^Write$/i.test(event.toolName ?? '') && typeof written === 'string' ? changedLineSpan('', written) : [],
          typeof before === 'string' && typeof after === 'string' ? { before, after } : undefined);
      }
    };
    const offHook = target.satelliteId
      ? window.clubhouse.annexClient.onSatelliteEvent(event => {
        if (event.satelliteId !== target.satelliteId || event.type !== 'hook:event' || !panelTargetCurrent(target)) return;
        const payload = event.payload as { agentId?: string; event?: AgentHookEvent };
        if (payload.agentId === scope.agentId && payload.event) hook(payload.event);
      })
      : window.clubhouse.agent.onHookEvent((agentId, event) => { if (agentId === scope.agentId) hook(event as AgentHookEvent); });
    return () => { active = false; offChat(); offHook(); };
  }, [key, target?.root, target?.satelliteId, target?.generation]);
}

export interface PanelChatReference extends ChangedLines { path: string; id: string }
const EMPTY_REFERENCES: PanelChatReference[] = [];
export const referenceLabel = (reference: Pick<PanelChatReference, 'path' | 'startLine' | 'endLine'>): string =>
  `${reference.path}:L${reference.startLine}-L${reference.endLine}`;
export const usePanelChatBridge = create<{ references: Record<string, PanelChatReference[]>;
  add: (scope: AgentPanelScope, reference: Omit<PanelChatReference, 'id'>) => void;
  remove: (key: string, ids: string[]) => void;
}>((set) => ({
  references: {},
  add: (scope, reference) => {
    const target = resolvePanelTarget(scope);
    const path = target && relativePanelPath(target.root, reference.path);
    if (!path || !Number.isSafeInteger(reference.startLine)
      || !Number.isSafeInteger(reference.endLine) || reference.startLine < 1 || reference.endLine < reference.startLine) return;
    const key = panelScopeKey(scope);
    set(state => ({ references: { ...state.references, [key]: [...(state.references[key] ?? []), { ...reference, path, id: crypto.randomUUID() }] } }));
  },
  remove: (key, ids) => set(state => ({ references: { ...state.references, [key]: (state.references[key] ?? []).filter(r => !ids.includes(r.id)) } })),
}));

/** The composer is given its routing id; recover the full identity instead of using the active agent. */
export function usePanelChatReferences(agentId?: string) {
  const agents = useAgentStore(s => s.agents);
  const remoteAgents = useRemoteProjectStore(s => s.remoteAgents);
  const satellites = useAnnexClientStore(s => s.satellites);
  const scope = agentId ? composerPanelScope(agentId, agents ?? {}, remoteAgents ?? {}, satellites ?? []) : null;
  const key = scope ? panelScopeKey(scope) : '';
  const references = usePanelChatBridge(s => s.references[key] ?? EMPTY_REFERENCES);
  return { references, remove: (ids: string[]) => usePanelChatBridge.getState().remove(key, ids) };
}

function composerPanelScope(agentId: string, agents: Record<string, Agent>, remoteAgents: Record<string, Agent>, satellites: readonly SatelliteConnection[]): AgentPanelScope | null {
  const local = agents[agentId];
  if (local && !agentId.startsWith('remote||')) return { hostId: 'local', projectId: local.projectId, agentId };
  const remote = remoteAgents[agentId];
  if (!remote) return null;
  for (const host of satellites) {
    if (!host.fingerprint || !remote.projectId) continue;
    const prefix = `remote||${host.id}||`;
    if (agentId.startsWith(prefix) && remote.projectId.startsWith(prefix)) return {
      hostId: `remote:${host.fingerprint.toLowerCase()}`, projectId: remote.projectId.slice(prefix.length), agentId: agentId.slice(prefix.length),
    };
  }
  return null;
}
