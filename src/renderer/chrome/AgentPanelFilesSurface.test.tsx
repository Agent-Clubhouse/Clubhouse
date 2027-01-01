import { useState } from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent, AgentHookEvent, Project } from '../../shared/types';
import type { ChatEvent } from '../../shared/chat';
import { CHAT_CONTRACT_VERSION, MINIMAL_CHAT_CAPABILITIES } from '../../shared/chat';
import { useAgentStore } from '../stores/agentStore';
import { useProjectStore } from '../stores/projectStore';
import { useRemoteProjectStore } from '../stores/remoteProjectStore';
import { useAnnexClientStore } from '../stores/annexClientStore';
import { createChatViewState, useChatStore } from '../stores/chatStore';
import { tel } from '../telemetry';
import { Composer } from '../features/agents/chat/Composer';
import { promptSource } from '../features/agents/chat/prompt-editor.testing';
import { AgentPanelShell } from './AgentPanelShell';
import { panelScopeKey, useAgentPanelStore, type AgentPanelScope } from './agentPanelStore';
import { changedLinesFromPatch, relativePanelPath, resolvePanelTarget, openActiveAgentPanelFile, usePanelChatBridge, usePanelChatReferences } from './agentPanelChatBridge';

vi.mock('../plugins/builtin/files/MonacoEditor', async importOriginal => ({
  ...await importOriginal<typeof import('../plugins/builtin/files/MonacoEditor')>(),
  MonacoEditor: (props: { filePath: string; value: string; changedLines?: unknown; scrollTo?: { line: number; column?: number }; onUserEdit(): void;
    onDirtyChange(dirty: boolean): void; onCursorChange(line: number, column: number): void;
    onSave(text: string, normalizeTo?: 'LF' | 'CRLF'): Promise<boolean>; onLineSelection(lines: { startLine: number; endLine: number } | null): void }) => <div data-testid="shared-editor"
      data-file={props.filePath} data-lines={JSON.stringify(props.changedLines)} data-reveal={props.scrollTo?.line} data-column={props.scrollTo?.column}>
      {props.value}
      <button type="button" onClick={() => { props.onUserEdit(); props.onDirtyChange(true); }}>Type in file</button>
      <button type="button" onClick={() => props.onDirtyChange(false)}>Undo file edit</button>
      <button type="button" onClick={() => props.onCursorChange(props.scrollTo?.line ?? 1, props.scrollTo?.column ?? 1)}>Reveal cursor</button>
      <button type="button" onClick={() => { void props.onSave('unsaved draft'); }}>Save file</button>
      <button type="button" onClick={() => { void props.onSave('one\ntwo', 'LF'); }}>Save mixed file</button>
      <button type="button" onClick={() => props.onLineSelection({ startLine: 2, endLine: 4 })}>Select lines</button>
    </div>,
}));
vi.mock('./AgentPanelChangesSurface', () => ({ AgentPanelChangesSurface: () => <div>Shared changes</div> }));

const scope: AgentPanelScope = { hostId: 'local', projectId: 'project', agentId: 'agent' };
const agent = { id: 'agent', name: 'Agent', projectId: 'project', kind: 'durable', worktreePath: '/work/agent' } as Agent;
let receive: (event: ChatEvent) => void;
let hook: (id: string, event: AgentHookEvent) => void;
let satelliteEvent: (event: { satelliteId: string; type: string; payload: unknown }) => void;
let offChat: () => void;
let offHook: () => void;
let offSatellite: () => void;
let seq = 0;
const state = () => useAgentPanelStore.getState().panels[panelScopeKey(scope)];

function edited(path: string, agentId = 'agent') {
  const event: ChatEvent = { v: CHAT_CONTRACT_VERSION, agentId, sessionId: 'session', seq: ++seq, ts: seq,
    type: 'tool_call', data: { toolCallId: `edit-${seq}`, kind: 'edit', title: 'Edit', status: 'completed',
      content: [{ type: 'diff', path, unifiedDiff: '@@ -1,5 +1,5 @@\n context\n-old\n+new\n context\n context\n context' }] } };
  act(() => receive(event));
}

beforeEach(() => {
  localStorage.clear(); seq = 0;
  useAgentPanelStore.setState({ panels: {}, activeScope: null });
  usePanelChatBridge.setState({ references: {} });
  useAgentStore.setState({ agents: { agent }, activeAgentId: 'agent' });
  useProjectStore.setState({ projects: [{ id: 'project', name: 'Project', path: '/work' } as Project] });
  useRemoteProjectStore.setState({ remoteAgents: {}, satelliteProjects: {} });
  useAnnexClientStore.setState({ satellites: [] });
  useChatStore.setState({ agents: {} });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1000);
  offChat = vi.fn<() => void>(); offHook = vi.fn<() => void>(); offSatellite = vi.fn<() => void>();
  vi.spyOn(window.clubhouse.chat, 'onEvent').mockImplementation(callback => { receive = callback; return (): void => { offChat(); }; });
  vi.spyOn(window.clubhouse.agent, 'onHookEvent').mockImplementation(callback => { hook = callback; return (): void => { offHook(); }; });
  vi.spyOn(window.clubhouse.annexClient, 'onSatelliteEvent').mockImplementation(callback => { satelliteEvent = callback; return (): void => { offSatellite(); }; });
  vi.spyOn(window.clubhouse.file, 'readTree').mockResolvedValue([{ name: 'first.ts', path: '/work/agent/first.ts', isDirectory: false }]);
  vi.spyOn(window.clubhouse.file, 'stat').mockResolvedValue({ size: 20, isFile: true, isDirectory: false, modifiedAt: 1 });
  vi.spyOn(window.clubhouse.file, 'read').mockResolvedValue('one\ntwo\nthree\nfour\nfive');
  vi.spyOn(window.clubhouse.file, 'watchStart').mockResolvedValue(undefined);
  vi.spyOn(window.clubhouse.file, 'watchStop').mockResolvedValue(undefined);
  vi.spyOn(window.clubhouse.file, 'onWatchEvent');
  vi.spyOn(window.clubhouse.file, 'offWatchEvent');
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('agent panel Files host', () => {
  it('opens project-root agents at the requested location and exposes real dirty and cursor state', async () => {
    useProjectStore.setState({ activeProjectId: 'project' });
    useAgentStore.setState({ agents: { agent: { ...agent, worktreePath: undefined } } });
    render(<AgentPanelShell scope={scope}><div>Chat</div></AgentPanelShell>);
    act(() => { expect(openActiveAgentPanelFile('/work/first.ts', 3, 2, 'agent')).toBe(true); });
    const editor = await screen.findByTestId('shared-editor');
    expect(editor).toHaveAttribute('data-reveal', '3');
    expect(editor).toHaveAttribute('data-column', '2');
    expect(screen.getByTestId('files-active-path')).toHaveTextContent('first.ts');
    expect(window.clubhouse.file.read).toHaveBeenCalledWith('/work/first.ts', { withinRoot: '/work' });
    fireEvent.click(screen.getByRole('button', { name: /^Reveal cursor$/ }));
    expect(screen.getByTestId('files-cursor')).toHaveTextContent('Ln 3, Col 2');
    fireEvent.click(screen.getByRole('button', { name: /^Type in file$/ }));
    expect(screen.getByTitle('Unsaved changes')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: /^Undo file edit$/ }));
    expect(screen.queryByTitle('Unsaved changes')).toBeNull();
    act(() => useAgentPanelStore.getState().setFileFollow(scope, true));
    edited('/work/first.ts');
    expect(editor).toHaveAttribute('data-reveal', '2');
    expect(editor).not.toHaveAttribute('data-column');
    act(() => { expect(openActiveAgentPanelFile('first.ts', 2, 1, 'agent')).toBe(true); });
    expect(editor).toHaveAttribute('data-reveal', '2');
    expect(editor).toHaveAttribute('data-column', '1');
  });

  it('shows the tree or the file, never both squeezed, in a narrow panel', async () => {
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(300);
    render(<AgentPanelShell scope={scope}><textarea aria-label="Draft" /></AgentPanelShell>);
    act(() => { useAgentPanelStore.getState().toggle(scope, 'files'); useAgentPanelStore.getState().openFile(scope, 'src/a.ts'); });
    await screen.findByTestId('shared-editor');
    const tree = screen.getByTestId('files-tree-pane');
    const content = screen.getByTestId('files-content-pane');
    expect(tree).not.toBeVisible();
    expect(content).toBeVisible();
    fireEvent.click(screen.getByTestId('files-tree-toggle'));
    expect(tree).toBeVisible();
    expect(content).not.toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Back to file' }));
    expect(content).toBeVisible();
  });

  it('rejects chip navigation outside the active agent scope and preserves hidden panel state', () => {
    useProjectStore.setState({ activeProjectId: 'project' });
    useAgentPanelStore.setState({ activeScope: scope });
    expect(openActiveAgentPanelFile('/work/other/file.ts', 1, 1, 'agent')).toBe(false);
    expect(openActiveAgentPanelFile('first.ts', 1, 1, 'other')).toBe(false);
    useAgentPanelStore.setState({ activeScope: { ...scope, allowedSurfaces: ['browser', 'artifacts'] } });
    expect(openActiveAgentPanelFile('first.ts')).toBe(false);
    useAgentPanelStore.setState({ activeScope: null });
    expect(openActiveAgentPanelFile('first.ts')).toBe(false);
    expect(state()).toBeUndefined();
  });

  it('ignores unpinned satellite entries and remote agents without a project when resolving composer references', () => {
    const remoteId = 'remote||paired||agent';
    const remoteScope = { hostId: 'remote:pinned', projectId: 'project', agentId: 'agent' };
    const remoteAgent = { ...agent, id: remoteId, projectId: 'remote||paired||project' };
    useRemoteProjectStore.setState({ remoteAgents: { [remoteId]: remoteAgent },
      satelliteProjects: { paired: [{ id: remoteAgent.projectId, path: '/host/project' } as never] } });
    useAnnexClientStore.setState({ satellites: [{ id: 'paired', state: 'connected' } as never] });
    usePanelChatBridge.setState({ references: { [panelScopeKey(remoteScope)]: [{ id: 'reference', path: 'first.ts', startLine: 1, endLine: 2 }] } });
    const { result } = renderHook(() => usePanelChatReferences(remoteId));
    expect(result.current.references).toEqual([]);
    expect(resolvePanelTarget(remoteScope)).toBeNull();
    act(() => useAnnexClientStore.setState({ satellites: [{ id: 'paired', fingerprint: 'PINNED', state: 'connected' } as never] }));
    expect(result.current.references).toHaveLength(1);
    act(() => useRemoteProjectStore.setState({ remoteAgents: { [remoteId]: { ...remoteAgent, projectId: undefined } as never } }));
    expect(result.current.references).toEqual([]);
  });

  it('follows a completed live edit into a new tab and gives the shared editor changed lines', async () => {
    useAgentPanelStore.getState().toggle(scope, 'files');
    render(<AgentPanelShell scope={scope}><div>Chat</div></AgentPanelShell>);
    edited('/work/agent/src/changed.ts');
    const editor = await screen.findByTestId('shared-editor');
    expect(state().innerTabs.files?.activeTab).toBe('src/changed.ts');
    expect(editor).toHaveAttribute('data-lines', JSON.stringify([{ startLine: 2, endLine: 2 }]));
    expect(editor).toHaveAttribute('data-reveal', '2');
    expect(window.clubhouse.file.read).toHaveBeenCalledWith('/work/agent/src/changed.ts', { withinRoot: '/work/agent' });
    expect(window.clubhouse.file.stat).toHaveBeenCalledWith('/work/agent/src/changed.ts', { withinRoot: '/work/agent' });
    expect(screen.getByRole('switch', { name: /^Follow$/ })).toBeChecked();
  });

  it('lazy-loads nested files when the depth-one service response contains empty directory children', async () => {
    vi.mocked(window.clubhouse.file.readTree).mockImplementation(async path => path === '/work/agent'
      ? [{ name: 'src', path: '/work/agent/src', isDirectory: true, children: [] }]
      : [{ name: 'nested.ts', path: '/work/agent/src/nested.ts', isDirectory: false }]);
    useAgentPanelStore.getState().toggle(scope, 'files');
    render(<AgentPanelShell scope={scope}><div>Chat</div></AgentPanelShell>);
    fireEvent.click(await screen.findByText('src'));
    fireEvent.click(await screen.findByText('nested.ts'));
    await screen.findByTestId('shared-editor');
    expect(window.clubhouse.file.readTree).toHaveBeenCalledWith('/work/agent/src', { withinRoot: '/work/agent', depth: 1, includeHidden: true });
    expect(window.clubhouse.file.read).toHaveBeenCalledWith('/work/agent/src/nested.ts', { withinRoot: '/work/agent' });
    expect(state().innerTabs.files?.activeTab).toBe('src/nested.ts');
  });

  it('reports failed saves through the telemetry facade and preserves the editor draft contract', async () => {
    const failure = new Error('write denied');
    const report = vi.spyOn(tel, 'exception').mockImplementation(() => {});
    vi.spyOn(window.clubhouse.file, 'write').mockRejectedValue(failure);
    useAgentPanelStore.getState().toggle(scope, 'files');
    render(<AgentPanelShell scope={scope}><div>Chat</div></AgentPanelShell>);
    edited('/work/agent/first.ts');
    await screen.findByTestId('shared-editor');
    fireEvent.click(screen.getByRole('button', { name: /^Save file$/ }));
    await screen.findByText(/Could not save this file. Your editor draft is retained/);
    expect(report).toHaveBeenCalledWith(failure, { handled: true });
    expect(window.clubhouse.file.write).toHaveBeenCalledWith('/work/agent/first.ts', 'unsaved draft', { withinRoot: '/work/agent' });
    expect(screen.getByTestId('shared-editor')).toBeInTheDocument();
  });

  it('asks before a save that converts mixed line endings', async () => {
    const write = vi.spyOn(window.clubhouse.file, 'write').mockResolvedValue(undefined as never);
    useAgentPanelStore.getState().toggle(scope, 'files');
    render(<AgentPanelShell scope={scope}><div>Chat</div></AgentPanelShell>);
    edited('/work/agent/src/first.ts');
    await screen.findByTestId('shared-editor');
    const saveMixed = () => fireEvent.click(screen.getByRole('button', { name: /^Save mixed file$/ }));
    saveMixed();
    expect(await screen.findByTestId('plugin-dialog-message'))
      .toHaveTextContent('"first.ts" has mixed line endings. Saving will convert them to LF. Continue?');
    await act(async () => { fireEvent.click(screen.getByTestId('plugin-dialog-cancel')); });
    expect(write).not.toHaveBeenCalled();
    saveMixed();
    await act(async () => { fireEvent.click(await screen.findByTestId('plugin-dialog-confirm')); });
    await waitFor(() => expect(write).toHaveBeenCalledWith('/work/agent/src/first.ts', 'one\ntwo', { withinRoot: '/work/agent' }));
  });

  it.each([['is written', false], ['fails', true]])('keeps showing a file opened during the line endings question when the save %s', async (_name, fails) => {
    vi.spyOn(tel, 'exception').mockImplementation(() => {});
    const write = vi.spyOn(window.clubhouse.file, 'write');
    if (fails) write.mockRejectedValue(new Error('write denied'));
    else write.mockResolvedValue(undefined as never);
    useAgentPanelStore.getState().toggle(scope, 'files');
    render(<AgentPanelShell scope={scope}><div>Chat</div></AgentPanelShell>);
    edited('/work/agent/first.ts');
    await screen.findByTestId('shared-editor');
    fireEvent.click(screen.getByRole('button', { name: /^Save mixed file$/ }));
    await screen.findByTestId('plugin-dialog-message');
    act(() => useAgentPanelStore.getState().openFile(scope, 'second.ts'));
    await waitFor(() => expect(screen.getByTestId('shared-editor').dataset.file).toMatch(/second\.ts$/));
    await act(async () => { fireEvent.click(screen.getByTestId('plugin-dialog-confirm')); });
    expect(write).toHaveBeenCalledWith('/work/agent/first.ts', 'one\ntwo', { withinRoot: '/work/agent' });
    expect(screen.getByTestId('shared-editor').dataset.file).toMatch(/second\.ts$/);
    expect(screen.queryByText(/Could not save this file/)).toBeNull();
  });

  it.each(['Type in file', 'Select lines'])('%s disables Follow for this file; the header switch enables it again', async action => {
    useAgentPanelStore.getState().toggle(scope, 'files');
    render(<AgentPanelShell scope={scope}><div>Chat</div></AgentPanelShell>);
    edited('/work/agent/first.ts');
    await screen.findByTestId('shared-editor');
    fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${action}$`) }));
    expect(screen.getByRole('switch', { name: /^Follow$/ })).not.toBeChecked();
    act(() => useAgentPanelStore.getState().openFile(scope, 'second.ts'));
    await screen.findByTestId('shared-editor');
    edited('/work/agent/first.ts');
    expect(state().innerTabs.files?.activeTab).toBe('second.ts');
    expect(state().innerTabs.files?.tabs.find(tab => tab.id === 'first.ts')?.changed).toBe(true);
    fireEvent.click(screen.getByRole('tab', { name: /^first.ts/ }));
    await screen.findByTestId('shared-editor');
    fireEvent.click(screen.getByRole('switch', { name: /^Follow$/ }));
    expect(screen.getByRole('switch', { name: /^Follow$/ })).toBeChecked();
    act(() => useAgentPanelStore.getState().openFile(scope, 'second.ts'));
    edited('/work/agent/first.ts');
    expect(state().innerTabs.files?.activeTab).toBe('first.ts');
  });

  it('adds hidden edits as tab and rail dots without opening Files or stealing focus', () => {
    useAgentPanelStore.getState().openFile(scope, 'first.ts');
    render(<AgentPanelShell scope={scope}><textarea aria-label="Draft" /></AgentPanelShell>);
    const draft = screen.getByRole('textbox', { name: /^Draft$/ }); draft.focus();
    edited('/work/agent/second.ts');
    expect(state().open).toBe(false);
    expect(state().innerTabs.files?.activeTab).toBe('first.ts');
    expect(state().innerTabs.files?.tabs[1]).toMatchObject({ id: 'second.ts', changed: true });
    expect(within(screen.getByRole('button', { name: /^Files$/ })).getByLabelText('New activity')).toBeInTheDocument();
    expect(within(screen.getByRole('button', { name: /^Changes$/ })).getByLabelText('New activity')).toBeInTheDocument();
    expect(draft).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: /^Changes$/ }));
    expect(state().changed.changes).toBe(false);
  });

  it('adds an exact structured file:line chip to this composer, preserves draft, and sends its reference', async () => {
    const onSend = vi.fn();
    function Draft() {
      const [text, setText] = useState('Keep this draft');
      return <Composer agentName="Agent" attachmentAgentId="agent" capabilities={MINIMAL_CHAT_CAPABILITIES} running={false}
        model={null} effort={null} commands={[]} text={text} onTextChange={setText}
        onSend={onSend} onStop={vi.fn()} />;
    }
    useAgentPanelStore.getState().toggle(scope, 'files');
    render(<AgentPanelShell scope={scope}><Draft /></AgentPanelShell>);
    edited('/work/agent/first.ts');
    await screen.findByTestId('shared-editor');
    fireEvent.click(screen.getByRole('button', { name: /^Select lines$/ }));
    fireEvent.click(screen.getByRole('button', { name: /^Add to chat$/ }));
    expect(screen.getByTestId('chat-file-reference')).toHaveTextContent('first.ts:L2-L4');
    expect(screen.getByTestId('chat-file-reference')).toHaveAttribute('data-start-line', '2');
    expect(promptSource(screen.getByRole('textbox', { name: /^Message$/ }))).toBe('Keep this draft');
    fireEvent.click(screen.getByRole('button', { name: /^Send$/ }));
    expect(onSend).toHaveBeenCalledWith('Keep this draft\nfirst.ts:L2-L4', 'send');
    expect(screen.queryByTestId('chat-file-reference')).toBeNull();
  });

  it('ignores failed edits, paths outside the worktree, other agents, and hydrated transcript history', () => {
    render(<AgentPanelShell scope={scope}><div>Chat</div></AgentPanelShell>);
    edited('/work/other/file.ts'); edited('../escape.ts'); edited('/work/agent/file.ts', 'other');
    act(() => receive({ v: CHAT_CONTRACT_VERSION, agentId: 'agent', sessionId: 's', seq: 1, ts: 1, type: 'tool_call', data: { kind: 'edit', status: 'failed', title: 'Edit',
      toolCallId: 'failed', locations: [{ path: '/work/agent/failed.ts' }] } }));
    act(() => useChatStore.setState({ agents: { agent: { ...createChatViewState('agent'), items: [{ kind: 'tool_call', toolKind: 'edit', status: 'completed',
      content: [{ type: 'diff', path: '/work/agent/old.ts', newText: 'old' }] } as never] } } }));
    expect(state()).toBeUndefined();
  });

  it('follows terminal edit hooks and locates an Edit fragment within the actual file', async () => {
    useAgentPanelStore.getState().toggle(scope, 'files');
    vi.mocked(window.clubhouse.file.read).mockResolvedValue('header\nkeep\nnew\nfooter');
    render(<AgentPanelShell scope={scope}><div>Chat</div></AgentPanelShell>);
    act(() => hook('agent', { kind: 'post_tool', toolName: 'Edit', toolInput: { file_path: '/work/agent/first.ts', old_string: 'old', new_string: 'new' }, timestamp: 1 }));
    await waitFor(() => expect(state().innerTabs.files?.tabs[0].changedLines).toEqual([{ startLine: 3, endLine: 3 }]));
    expect(state().innerTabs.files?.activeTab).toBe('first.ts');
    act(() => hook('agent', { kind: 'post_tool', toolName: 'Write', toolInput: { file_path: '/work/agent/written.ts', content: 'first\nsecond' }, timestamp: 2 }));
    expect(state().innerTabs.files?.tabs[1].changedLines).toEqual([{ startLine: 1, endLine: 2 }]);
  });

  it('retires subscriptions and fences queued events on a local project and agent switch', () => {
    const nextScope = { hostId: 'local', projectId: 'project-2', agentId: 'agent-2' };
    useAgentStore.setState({ agents: { agent, 'agent-2': { ...agent, id: 'agent-2', projectId: 'project-2', worktreePath: '/work/second' } } });
    useProjectStore.setState({ projects: [...useProjectStore.getState().projects, { id: 'project-2', path: '/work/second' } as Project] });
    const view = render(<AgentPanelShell scope={scope}><div>Chat</div></AgentPanelShell>);
    const oldReceive = receive, oldHook = hook;
    view.rerender(<AgentPanelShell scope={nextScope}><div>Next chat</div></AgentPanelShell>);
    expect(offChat).toHaveBeenCalledOnce(); expect(offHook).toHaveBeenCalledOnce();
    act(() => oldHook('agent', { kind: 'post_tool', toolName: 'Write', toolInput: { path: '/work/agent/late.ts' }, timestamp: 1 }));
    act(() => oldReceive({ v: CHAT_CONTRACT_VERSION, agentId: 'agent', sessionId: 's', seq: 1, ts: 1, type: 'tool_call', data: { toolCallId: 'late', kind: 'edit', title: 'Edit', status: 'completed', locations: [{ path: '/work/agent/late.ts' }] } }));
    expect(state()).toBeUndefined();
    edited('/work/second/current.ts', 'agent-2');
    expect(useAgentPanelStore.getState().panels[panelScopeKey(nextScope)].innerTabs.files?.tabs[0].id).toBe('current.ts');
    expect(window.clubhouse.file.watchStop).toHaveBeenCalled();
  });

  it('retires local subscriptions on project/agent switch and scopes remote reads and watches to the pinned host', async () => {
    const remoteScope = { hostId: 'remote:pinned', projectId: 'project', agentId: 'agent' };
    useAnnexClientStore.setState({ satellites: [{ id: 'paired', fingerprint: 'PINNED', state: 'connected', connectionGeneration: 1 } as never] });
    useRemoteProjectStore.setState({ remoteAgents: { 'remote||paired||agent': { ...agent, id: 'remote||paired||agent', projectId: 'remote||paired||project', worktreePath: '/host/worktree' } },
      satelliteProjects: { paired: [{ id: 'remote||paired||project', path: '/host/project' } as never] } });
    const offWatch = vi.fn();
    vi.spyOn(window.clubhouse.annexClient, 'onFileWatchEvent').mockReturnValue(offWatch);
    vi.spyOn(window.clubhouse.annexClient, 'fileWatchStart').mockResolvedValue(undefined);
    vi.spyOn(window.clubhouse.annexClient, 'fileWatchStop').mockResolvedValue(undefined);
    vi.spyOn(window.clubhouse.annexClient, 'fileOperation').mockImplementation(async (_host, _project, request) => {
      if (request.op === 'stat') return { size: 5, isDirectory: false, isFile: true, modifiedAt: 1 } as never;
      if (request.op === 'tree') return [] as never;
      if (request.op === 'saveCheck') return { supported: true } as never;
      return { data: btoa('hello'), offset: 0, length: 5, total: 5, eof: true, version: 'v1', session: 'read1' } as never;
    });
    useAgentPanelStore.getState().toggle(scope, 'files');
    const view = render(<AgentPanelShell scope={scope}><div>Chat</div></AgentPanelShell>);
    const oldReceive = receive;
    useAgentPanelStore.getState().toggle(remoteScope, 'files');
    useAgentPanelStore.getState().openFile(remoteScope, 'host.ts');
    view.rerender(<AgentPanelShell scope={remoteScope}><div>Remote chat</div></AgentPanelShell>);
    await waitFor(() => expect(window.clubhouse.annexClient.fileOperation).toHaveBeenCalledWith('paired', 'project', expect.objectContaining({ op: 'read', root: '/host/worktree', agentId: 'agent', path: 'host.ts' })));
    expect(offChat).toHaveBeenCalled(); expect(offHook).toHaveBeenCalled();
    expect(window.clubhouse.annexClient.fileWatchStart).toHaveBeenCalledWith('paired', expect.any(String), expect.objectContaining({ target: { projectId: 'project', agentId: 'agent', root: '/host/worktree' } }));
    act(() => satelliteEvent({ satelliteId: 'wrong', type: 'hook:event', payload: { agentId: 'agent', event: { kind: 'post_tool', toolName: 'Write', toolInput: { path: '/host/worktree/wrong.ts' } } } }));
    expect(useAgentPanelStore.getState().panels[panelScopeKey(remoteScope)].innerTabs.files?.activeTab).toBe('host.ts');
    act(() => satelliteEvent({ satelliteId: 'paired', type: 'hook:event', payload: { agentId: 'agent', event: { kind: 'post_tool', toolName: 'Write', toolInput: { path: '/host/worktree/next.ts' } } } }));
    expect(useAgentPanelStore.getState().panels[panelScopeKey(remoteScope)].innerTabs.files?.activeTab).toBe('next.ts');
    view.rerender(<AgentPanelShell scope={null}><div>Settings</div></AgentPanelShell>);
    expect(offSatellite).toHaveBeenCalled(); expect(offWatch).toHaveBeenCalled();
    expect(window.clubhouse.annexClient.fileWatchStop).toHaveBeenCalled();
    // An already queued callback is fenced by the host lifetime even after disposal.
    act(() => useAnnexClientStore.setState({ satellites: [] }));
    act(() => oldReceive({ v: CHAT_CONTRACT_VERSION, agentId: 'agent', sessionId: 's', ts: 1, seq: 1, type: 'tool_call', data: { kind: 'edit', title: 'Edit', status: 'completed', toolCallId: 'late', locations: [{ path: '/work/agent/late.ts' }] } }));
    expect(state()?.innerTabs.files?.tabs.some(tab => tab.id === 'late.ts')).not.toBe(true);
    expect(resolvePanelTarget(remoteScope)).toBeNull();
  });

  it('uses worktree-relative paths and marks changed lines without including hunk context', () => {
    expect(relativePanelPath('/work/agent', '/work/agent/src/a.ts')).toBe('src/a.ts');
    for (const path of ['/work/agent2/a.ts', '/elsewhere/a.ts', '../a.ts', 'src/../../a.ts', 'C:\\elsewhere\\a.ts']) expect(relativePanelPath('/work/agent', path)).toBeNull();
    for (let code = 0; code < 32; code++) expect(relativePanelPath('/work/agent', `src/${String.fromCharCode(code)}name.ts`)).toBeNull();
    expect(relativePanelPath('/work/agent', 'src/name:stream.ts')).toBeNull();
    expect(changedLinesFromPatch('@@ -8,4 +8,4 @@\n same\n-old\n+new\n same\n same')).toEqual([{ startLine: 9, endLine: 9 }]);
  });

  it('the shared Monaco editor decorates changed lines, distinguishes user activity from reveals, and disposes listeners', async () => {
    const actual = await vi.importActual<typeof import('../plugins/builtin/files/MonacoEditor')>('../plugins/builtin/files/MonacoEditor');
    const theme = await import('../plugins/builtin/files/monaco-theme');
    const collection = { clear: vi.fn() };
    const selectionDisposed = vi.fn();
    let selection: (event: unknown) => void = () => {};
    let content: (event: unknown) => void = () => {};
    const model = { getValue: () => 'one\ntwo\nthree', getEOL: () => '\n', getLineCount: () => 3, getLineMaxColumn: () => 6, dispose: vi.fn() };
    const editor = {
      addCommand: vi.fn(), getModel: () => model, setModel: vi.fn(), getPosition: () => ({ lineNumber: 1, column: 1 }),
      getScrollTop: () => 0, getScrollLeft: () => 0, updateOptions: vi.fn(),
      setSelection: vi.fn(), revealLineInCenter: vi.fn(), focus: vi.fn(), dispose: vi.fn(),
      createDecorationsCollection: vi.fn(() => collection),
      onDidChangeModelContent: (callback: (event: unknown) => void) => { content = callback; return { dispose: vi.fn() }; },
      onDidChangeCursorPosition: () => ({ dispose: vi.fn() }),
      onDidChangeCursorSelection: (callback: (event: unknown) => void) => { selection = callback; return { dispose: selectionDisposed }; },
    };
    vi.spyOn(theme, 'ensureThemes').mockResolvedValue(undefined);
    vi.spyOn(theme, 'applyMonacoTheme').mockImplementation(() => {});
    vi.spyOn(theme, 'loadMonaco').mockResolvedValue({ Uri: { parse: (path: string) => path }, KeyMod: { CtrlCmd: 1, Alt: 2, Shift: 4 }, KeyCode: {},
      editor: { getModel: () => null, createModel: () => model, create: () => editor, setModelLanguage: vi.fn() } });
    const onUserEdit = vi.fn(), onLineSelection = vi.fn();
    const view = render(<actual.MonacoEditor filePath="panel-decoration-proof.ts" value={'one\ntwo\nthree'} language="typescript"
      onSave={vi.fn()} onDirtyChange={vi.fn()} onUserEdit={onUserEdit} onLineSelection={onLineSelection}
      changedLines={[{ startLine: 2, endLine: 3 }]} scrollTo={{ line: 2 }} canFocusEditor={() => false} />);
    await waitFor(() => expect(editor.createDecorationsCollection).toHaveBeenCalled());
    expect(editor.createDecorationsCollection).toHaveBeenCalledWith([expect.objectContaining({ range: {
      startLineNumber: 2, startColumn: 1, endLineNumber: 3, endColumn: 1,
    } })]);
    expect(editor.focus).not.toHaveBeenCalled();
    const selected = { startLineNumber: 2, endLineNumber: 3, isEmpty: () => false };
    act(() => { selection({ source: 'api', selection: selected }); content({ isFlush: true }); });
    expect(onLineSelection).not.toHaveBeenCalled(); expect(onUserEdit).not.toHaveBeenCalled();
    act(() => { selection({ source: 'mouse', selection: selected }); content({ isFlush: false }); });
    expect(onLineSelection).toHaveBeenCalledWith({ startLine: 2, endLine: 3 });
    expect(onUserEdit).toHaveBeenCalledOnce();
    view.unmount();
    expect(collection.clear).toHaveBeenCalled(); expect(selectionDisposed).toHaveBeenCalled();
    actual.disposeAllModels();
  });
});
