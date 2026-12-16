import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { CHAT_CONTRACT_VERSION, type ChatEvent, type ChatPendingAsksSnapshot } from '../../../shared/chat';
import { AcpUpdateMapper } from '../../../main/chat/acp/mapper';
import { CodexChatEventMapper } from '../../../main/orchestrators/adapters/codex-chat-events';
import { commandApprovalRequest, fileChangeApprovalRequest } from '../../../main/orchestrators/adapters/codex-protocol/__fixtures__/app-server-session';
vi.mock('../../../main/services/clubhouse-mcp/injection', () => ({ isInjectedClubhouseBridge: () => false }));
import { ControllerAskCard, ControllerAskView } from './ControllerAskView';
import { usePendingPermissionStore } from '../../stores/pendingPermissionStore';
import { useControllerAskStore } from './controllerAsks';
import { useDispatcherStore } from './dispatcherStore';
import { DISPATCHER_OFF } from '../../../shared/dispatcher-types';
import { useChatStore } from '../../stores/chatStore';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}
function providerFixture(request = 1, itemId = 'patch-1', path = 'src/math.ts', empty = false) {
  const mapper = new CodexChatEventMapper();
  const tool = mapper.mapNotification({ method: 'item/started', params: { threadId: 'thread', turnId: 'turn', startedAtMs: 1, item: { type: 'fileChange', id: itemId, status: 'inProgress', changes: [{ path, kind: empty ? { type: 'add' } : { type: 'update', move_path: null }, diff: empty ? '' : '-oldValue\n+newValue\n' }] } } });
  const drafts = mapper.mapServerRequest({ ...fileChangeApprovalRequest, id: request, params: { ...fileChangeApprovalRequest.params, threadId: 'thread', turnId: 'turn', itemId } })!;
  const permission = drafts.find((draft) => draft.type === 'permission_request');
  if (!permission || permission.type !== 'permission_request') throw new Error('Synthetic permission missing');
  const events = [...tool, ...drafts].map((draft, index) => ({ ...draft, v: CHAT_CONTRACT_VERSION, agentId: 'controller', sessionId: 'session', seq: index + 2, ts: index + 2 })) as ChatEvent[];
  return { permission: { ...permission.data, ts: 3 }, events };
}
const fixture = providerFixture();
function snapshot(runId = 'fixture-run', permission = fixture.permission): ChatPendingAsksSnapshot { return { runId, sessionId: 'session', permissions: [permission], questions: [] }; }
function card(data = snapshot()) { return <ControllerAskCard key={`${data.runId}:${data.permissions[0].requestId}`} agentId="controller" snapshot={data} kind="permission" requestId={data.permissions[0].requestId} name="Dispatcher" />; }
const allow = () => within(screen.getByTestId('chat-permission')).getByRole('button', { name: /^1\s*Allow\b/ });
const deny = () => within(screen.getByTestId('chat-permission')).getByRole('button', { name: /^3\s*Deny/ });
beforeEach(() => {
  useDispatcherStore.getState().setState({ ...DISPATCHER_OFF, enabled: true, running: true, workRunning: true, agentId: 'controller', chatAgentId: 'chat', chatPath: '/tmp/synthetic-chat' });
  useControllerAskStore.setState({ agentId: 'controller', snapshot: snapshot() });
});
afterEach(() => { cleanup(); usePendingPermissionStore.getState().selectTarget(null); vi.restoreAllMocks(); useDispatcherStore.getState().setState(DISPATCHER_OFF); });

it('loads a provider-shaped file change preview locally before enabling Allow', async () => {
  const details = deferred<ChatEvent[]>();
  const read = vi.spyOn(window.clubhouse.chat, 'readTranscript').mockReturnValue(details.promise);
  const writes = vi.spyOn(useChatStore, 'setState');
  const send = vi.spyOn(window.clubhouse.chat, 'respondPermission').mockResolvedValue(undefined);
  render(card());
  expect(allow()).toBeDisabled();
  expect(deny()).toBeEnabled();
  expect(screen.getByRole('status')).toHaveTextContent('Loading request details');
  fireEvent.keyDown(screen.getByTestId('chat-permission'), { key: '1' });
  expect(send).not.toHaveBeenCalled();
  await act(async () => { details.resolve(fixture.events); });
  expect(read).toHaveBeenCalledWith('controller', expect.any(Number), 'session');
  expect(screen.getByTestId('chat-permission-diff')).toHaveTextContent('src/math.ts');
  expect(allow()).toBeEnabled();
  await act(async () => { fireEvent.click(allow()); });
  expect(send).toHaveBeenCalledWith('controller', fixture.permission.requestId, 'accept', undefined, 'session', 'fixture-run');
  expect(writes).not.toHaveBeenCalled();
});

it('keeps Deny available while details are loading', async () => {
  const details = deferred<ChatEvent[]>();
  vi.spyOn(window.clubhouse.chat, 'readTranscript').mockReturnValue(details.promise);
  const send = vi.spyOn(window.clubhouse.chat, 'respondPermission').mockResolvedValue(undefined);
  const view = render(card());
  try {
    await act(async () => { fireEvent.click(deny()); });
    expect(send).toHaveBeenCalledWith('controller', fixture.permission.requestId, 'decline', undefined, 'session', 'fixture-run');
  } finally { view.unmount(); details.resolve([]); }
});

it('keeps Allow disabled until the details are found, and retries a failed or empty read', async () => {
  const retry = deferred<ChatEvent[]>();
  const read = vi.spyOn(window.clubhouse.chat, 'readTranscript').mockRejectedValueOnce(new Error('synthetic read failure')).mockReturnValueOnce(retry.promise).mockResolvedValueOnce(fixture.events);
  render(card());
  await act(async () => {});
  expect(screen.getByText(/Couldn’t load the request details\./)).toBeInTheDocument();
  expect(allow()).toBeDisabled();
  expect(deny()).toBeEnabled();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(allow()).toBeDisabled();
  await act(async () => { retry.resolve([]); });
  expect(read).toHaveBeenCalledTimes(2);
  expect(screen.getByText(/No matching call in recent history\. Earlier details may be missing\./)).toBeInTheDocument();
  expect(allow()).toBeDisabled();
  expect(deny()).toBeEnabled();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
  expect(read).toHaveBeenCalledTimes(3);
  expect(screen.getByTestId('chat-permission-diff')).toHaveTextContent('src/math.ts');
  expect(allow()).toBeEnabled();
});

it.each([
  ['another tool call', () => providerFixture(1, 'patch-other').events],
  ['another session', () => fixture.events.map((event) => ({ ...event, sessionId: 'earlier' }))],
  ['only an update of the call', () => [{ ...fixture.events[0], type: 'tool_call_update', data: { toolCallId: 'patch-1', status: 'in_progress' } } as ChatEvent]],
])('keeps Allow and its key off when the read returns %s', async (_name, events) => {
  vi.spyOn(window.clubhouse.chat, 'readTranscript').mockResolvedValue(events());
  const send = vi.spyOn(window.clubhouse.chat, 'respondPermission').mockResolvedValue(undefined);
  render(card());
  await act(async () => {});
  expect(allow()).toBeDisabled();
  fireEvent.keyDown(screen.getByTestId('chat-permission'), { key: '1' });
  fireEvent.keyDown(screen.getByTestId('chat-permission'), { key: 'Enter' });
  expect(send).not.toHaveBeenCalled();
  expect(deny()).toBeEnabled();
  expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
});

it('offers to try again when a details read never finishes', async () => {
  vi.useFakeTimers();
  try {
    vi.spyOn(window.clubhouse.chat, 'readTranscript').mockReturnValue(new Promise(() => {}));
    render(card());
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    act(() => { vi.advanceTimersByTime(10_000); });
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(allow()).toBeDisabled();
  } finally { vi.useRealTimers(); }
});

const ALLOW_OPTIONS = [{ optionId: 'yes', kind: 'allow_once' as const, label: 'Approve' }, { optionId: 'no', kind: 'reject_once' as const, label: 'Keep planning' }];

it.each([
  ['exit_plan_mode', undefined],
  ['ExitPlanMode', 'plan-call'],
])('shows the whole plan of a %s request before it can be approved', async (toolName, toolCallId) => {
  const read = vi.spyOn(window.clubhouse.chat, 'readTranscript').mockResolvedValue([]);
  const data = snapshot('fixture-run', { requestId: 'plan', ts: 3, title: 'Plan ready for review', description: 'Short summary', toolName, toolCallId, rawInput: { plan: 'First step\n\nRemove the old table' }, options: ALLOW_OPTIONS });
  useControllerAskStore.setState({ snapshot: data });
  render(card(data));
  expect(screen.getByTestId('chat-plan-document')).toHaveTextContent('Remove the old table');
  if (toolCallId) {
    expect(screen.getByRole('button', { name: /^1\s*Approve\b/ })).toBeDisabled();
    await act(async () => {});
    expect(read).toHaveBeenCalledOnce();
  } else expect(read).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: /^1\s*Approve\b/ })).toBeEnabled();
});

it('shows the full scope of a request that has no preview', async () => {
  vi.spyOn(window.clubhouse.chat, 'readTranscript').mockResolvedValue([]);
  const data = snapshot('fixture-run', { requestId: 'scope', ts: 3, title: 'Allow additional filesystem access', toolName: 'permissions', toolCallId: 'scope-call', rawInput: { fileSystem: { entries: [{ path: '/synthetic/area', access: 'write' }] } }, options: ALLOW_OPTIONS });
  useControllerAskStore.setState({ snapshot: data });
  render(card(data));
  await act(async () => {});
  const full = screen.getByTestId('controller-ask-full-request');
  expect(full).toHaveAttribute('open');
  expect(full).toHaveTextContent('/synthetic/area');
  expect(screen.getByRole('button', { name: /^1\s*Approve\b/ })).toBeEnabled();
});

it('keeps the list and the selected card in one scrolling area', async () => {
  vi.spyOn(window.clubhouse.chat, 'readTranscript').mockResolvedValue(fixture.events);
  usePendingPermissionStore.getState().selectTarget({ agentId: 'controller', runId: 'fixture-run', kind: 'permission', source: 'chat', requestId: fixture.permission.requestId, chatRequestId: fixture.permission.requestId });
  render(<ControllerAskView agentId="controller" />);
  await act(async () => {});
  const area = screen.getByTestId('controller-ask-scroll');
  expect(area).toHaveClass('overflow-y-auto', 'min-h-0');
  expect(area).toContainElement(screen.getByTestId('controller-ask-list'));
  expect(area).toContainElement(screen.getByTestId('chat-permission'));
});

it.each(['request', 'attachment'] as const)('discards a late detail read for a replaced %s', async (change) => {
  const old = deferred<ChatEvent[]>();
  const next = deferred<ChatEvent[]>();
  vi.spyOn(window.clubhouse.chat, 'readTranscript').mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
  const view = render(card());
  const fresh = providerFixture(change === 'request' ? 2 : 1, change === 'request' ? 'patch-2' : 'patch-1', 'src/new.ts');
  if (change === 'attachment') fresh.permission.requestId = fixture.permission.requestId;
  const data = snapshot(change === 'attachment' ? 'replacement' : 'fixture-run', fresh.permission);
  act(() => { useControllerAskStore.setState({ snapshot: data }); });
  view.rerender(card(data));
  await act(async () => { old.resolve(fixture.events); });
  expect(allow()).toBeDisabled();
  expect(screen.queryByTestId('chat-permission-diff')).toBeNull();
  await act(async () => { next.resolve(fresh.events); });
  expect(screen.getByTestId('chat-permission-diff')).toHaveTextContent('src/new.ts');
  expect(allow()).toBeEnabled();
});

function commandFixture() {
  const mapper = new CodexChatEventMapper();
  const [request] = mapper.mapServerRequest({ ...commandApprovalRequest, params: { ...commandApprovalRequest.params, command: null, commandActions: [], proposedExecpolicyAmendment: null, proposedNetworkPolicyAmendments: null } })!;
  if (request.type !== 'permission_request') throw new Error('Synthetic request missing');
  const permission = { ...request.data, ts: 3 };
  const tool: ChatEvent = { v: CHAT_CONTRACT_VERSION, agentId: 'controller', sessionId: 'session', seq: 2, ts: 2, type: 'tool_call', data: { toolCallId: permission.toolCallId!, kind: 'execute', title: 'Command', status: 'in_progress', rawInput: { command: ['printf', 'synthetic'] } } };
  return { permission, events: [tool] };
}

it.each(['held', 'empty', 'failed', 'empty call'] as const)('keeps command Allow and its keys off for a %s lookup', async (state) => {
  const command = commandFixture();
  const pending = deferred<ChatEvent[]>();
  vi.spyOn(window.clubhouse.chat, 'readTranscript').mockReturnValue(pending.promise);
  const data = snapshot('fixture-run', command.permission);
  useControllerAskStore.setState({ snapshot: data });
  const send = vi.spyOn(window.clubhouse.chat, 'respondPermission').mockResolvedValue(undefined);
  const view = render(card(data));
  try {
    expect(allow()).toBeDisabled();
    if (state === 'empty') await act(async () => { pending.resolve([]); });
    if (state === 'failed') await act(async () => { pending.reject(new Error('Synthetic failure')); });
    if (state === 'empty call') await act(async () => { pending.resolve(command.events.map((event) => event.type === 'tool_call' ? { ...event, data: { ...event.data, rawInput: {} } } : event)); });
    expect(allow()).toBeDisabled();
    expect(deny()).toBeEnabled();
    fireEvent.keyDown(screen.getByTestId('chat-permission'), { key: '1' });
    expect(send).not.toHaveBeenCalled();
    if (state === 'held') {
      await act(async () => { pending.resolve(command.events); });
      expect(allow()).toBeEnabled();
      expect(screen.getByTestId('chat-permission')).toHaveTextContent('printf synthetic');
    } else expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  } finally { view.unmount(); pending.resolve([]); }
});

it('loads the earlier call for a linked title-only ACP request', async () => {
  const permission = { requestId: 'acp-title', toolCallId: 'earlier-call', title: 'Run the chosen action', ts: 3, options: fixture.permission.options };
  const data = snapshot('fixture-run', permission);
  useControllerAskStore.setState({ snapshot: data });
  const pending = deferred<ChatEvent[]>();
  vi.spyOn(window.clubhouse.chat, 'readTranscript').mockReturnValue(pending.promise);
  render(card(data));
  expect(allow()).toBeDisabled();
  await act(async () => { pending.resolve([{ v: CHAT_CONTRACT_VERSION, agentId: 'controller', sessionId: 'session', seq: 1, ts: 1, type: 'tool_call', data: { toolCallId: 'earlier-call', kind: 'other', title: 'Earlier action', status: 'pending', rawInput: { scope: 'synthetic scope' } } }]); });
  expect(screen.getByTestId('controller-ask-full-request')).toHaveTextContent('synthetic scope');
  expect(allow()).toBeEnabled();
});

it('opens the full request when a preview also carries extra scope', async () => {
  const data = snapshot('fixture-run', { ...fixture.permission, rawInput: { grantRoot: '/synthetic/whole-directory' } });
  useControllerAskStore.setState({ snapshot: data });
  vi.spyOn(window.clubhouse.chat, 'readTranscript').mockResolvedValue(fixture.events);
  render(card(data));
  await act(async () => {});
  expect(screen.getByTestId('chat-permission-diff')).toBeInTheDocument();
  expect(screen.getByTestId('controller-ask-full-request')).toHaveAttribute('open');
  expect(screen.getByTestId('controller-ask-full-request')).toHaveTextContent('/synthetic/whole-directory');
});

it.each([undefined, {}, { id: 'synthetic-routing-id' }])('allows a generic tool with all its available input shown: %j', (rawInput) => {
  const data = snapshot('fixture-run', { requestId: 'no-details', title: 'Synthetic request', toolName: 'synthetic_tool', ts: 3, rawInput, options: fixture.permission.options });
  useControllerAskStore.setState({ snapshot: data });
  render(card(data));
  expect(allow()).toBeEnabled();
  if (rawInput === undefined) expect(screen.getByText('The CLI gave no more details.')).toBeInTheDocument();
  else expect(screen.getByTestId('controller-ask-full-request')).toHaveTextContent(JSON.stringify(rawInput, null, 2).replace(/\s+/g, ' '));
});

it.each(['permission', 'question'] as const)('refuses a stale %s card while the replacement stays open', async (kind) => {
  const permission = { ...fixture.permission, toolCallId: undefined, toolName: 'Bash', rawInput: { command: 'printf first' } };
  const question = { requestId: 'question-old', ts: 3, questions: [{ id: 'choice', prompt: 'Synthetic first choice?', options: [{ id: 'yes', label: 'Yes' }], allowFreeText: false, multiSelect: false }] };
  const old: ChatPendingAsksSnapshot = { runId: 'old-run', sessionId: 'session', permissions: kind === 'permission' ? [permission] : [], questions: kind === 'question' ? [question] : [] };
  const current: ChatPendingAsksSnapshot = { ...old, runId: 'replacement', permissions: kind === 'permission' ? [{ ...permission, rawInput: { command: 'printf second' } }] : [], questions: kind === 'question' ? [{ ...question, questions: [{ ...question.questions[0], prompt: 'Synthetic second choice?' }] }] : [] };
  useControllerAskStore.setState({ snapshot: old });
  const reply = vi.spyOn(window.clubhouse.chat, kind === 'permission' ? 'respondPermission' : 'answerQuestion').mockResolvedValue(undefined);
  render(<ControllerAskCard agentId="controller" snapshot={old} kind={kind} requestId={kind === 'permission' ? permission.requestId : question.requestId} name="Dispatcher" />);
  act(() => { useControllerAskStore.setState({ snapshot: current }); });
  await act(async () => {
    if (kind === 'permission') fireEvent.click(allow());
    else fireEvent.click(within(screen.getByTestId('chat-question')).getByRole('button', { name: /^1\s*Yes\b/ }));
  });
  expect(reply).not.toHaveBeenCalled();
  expect(useControllerAskStore.getState().snapshot).toBe(current);
});

it.each(['execute', 'edit'] as const)('shows the earlier ACP %s proposal before allowing an id-only request', async (kind) => {
  const mapper = new AcpUpdateMapper('antigravity_acp');
  const drafts = mapper.map({ sessionUpdate: 'tool_call', toolCallId: 'earlier', title: 'Earlier proposal', kind, status: 'pending', ...(kind === 'execute' ? { rawInput: { command: 'printf synthetic' } } : { content: [{ type: 'diff', path: '/synthetic/file', oldText: 'old', newText: 'new' }] }) }).drafts;
  const events = drafts.map((draft) => ({ ...draft, v: CHAT_CONTRACT_VERSION, agentId: 'controller', sessionId: 'session', seq: 1, ts: 1 })) as ChatEvent[];
  const data = snapshot('fixture-run', { requestId: 'acp-id-only', title: 'Permission requested', toolCallId: 'earlier', ts: 3, options: fixture.permission.options });
  useControllerAskStore.setState({ snapshot: data });
  const read = deferred<ChatEvent[]>();
  vi.spyOn(window.clubhouse.chat, 'readTranscript').mockReturnValue(read.promise);
  render(card(data));
  expect(allow()).toBeDisabled();
  await act(async () => { read.resolve(events); });
  expect(screen.getByTestId('chat-permission')).toHaveTextContent(kind === 'execute' ? 'printf synthetic' : '/synthetic/file');
  expect(allow()).toBeEnabled();
});

it('allows an explicitly empty Codex file change once its call has loaded', async () => {
  const empty = providerFixture(1, 'patch-1', 'empty.txt', true);
  const events = empty.events;
  const data = snapshot('fixture-run', empty.permission);
  useControllerAskStore.setState({ snapshot: data });
  vi.spyOn(window.clubhouse.chat, 'readTranscript').mockResolvedValue(events);
  render(card(data));
  expect(allow()).toBeDisabled();
  await act(async () => {});
  expect(screen.getByTestId('chat-permission')).toHaveTextContent('empty.txt');
  expect(allow()).toBeEnabled();
});

it.each(['inline', 'linked'] as const)('keeps Allow off when %s ACP content cannot be shown', async (where) => {
  const data = snapshot('fixture-run', { requestId: 'acp-content', title: 'Synthetic action', ts: 3, toolCallId: where === 'linked' ? 'earlier' : undefined, contentUnavailable: where === 'inline', options: fixture.permission.options });
  useControllerAskStore.setState({ snapshot: data });
  const drafts = new AcpUpdateMapper('antigravity_acp').map({ sessionUpdate: 'tool_call', toolCallId: 'earlier', title: 'Synthetic action', kind: 'other', content: [{ type: 'content', content: { type: 'image', data: 'synthetic', mimeType: 'image/png' } }] }).drafts;
  vi.spyOn(window.clubhouse.chat, 'readTranscript').mockResolvedValue(drafts.map((draft) => ({ ...draft, v: CHAT_CONTRACT_VERSION, agentId: 'controller', sessionId: 'session', seq: 1, ts: 1 })) as ChatEvent[]);
  const send = vi.spyOn(window.clubhouse.chat, 'respondPermission').mockResolvedValue(undefined);
  render(card(data));
  await act(async () => {});
  expect(screen.getByText(/Part of this request can’t be shown/)).toBeInTheDocument();
  expect(allow()).toBeDisabled();
  fireEvent.keyDown(screen.getByTestId('chat-permission'), { key: '1' });
  expect(send).not.toHaveBeenCalled();
  expect(deny()).toBeEnabled();
});

it.each(['empty', 'update only'] as const)('keeps an id-only request off when recent history is %s', async (history) => {
  const permission = { requestId: 'missing-call', title: 'Synthetic request', toolCallId: 'earlier', toolCallReported: true, ts: 3, options: fixture.permission.options };
  const data = snapshot('fixture-run', permission);
  useControllerAskStore.setState({ snapshot: data });
  const events: ChatEvent[] = history === 'empty' ? [] : [{ v: CHAT_CONTRACT_VERSION, agentId: 'controller', sessionId: 'session', seq: 1, ts: 1, type: 'tool_call_update', data: { toolCallId: 'earlier', status: 'in_progress' } }];
  const read = vi.spyOn(window.clubhouse.chat, 'readTranscript').mockResolvedValue(events);
  render(card(data));
  await act(async () => {});
  expect(allow()).toBeDisabled();
  expect(screen.getByText(/No matching call in recent history\. Earlier details may be missing\./)).toBeInTheDocument();
  expect(screen.queryByText('The CLI gave no more details.')).toBeNull();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
  expect(read).toHaveBeenCalledTimes(2);
  expect(deny()).toBeEnabled();
});

it.each(['execute', 'edit', 'other'] as const)('uses the kind of a never-reported ACP %s request', (toolKind) => {
  const data = snapshot('fixture-run', { requestId: 'never-reported', title: 'Synthetic request', toolCallId: 'new-id', toolCallReported: false, toolKind, ts: 3, options: fixture.permission.options });
  useControllerAskStore.setState({ snapshot: data });
  const read = vi.spyOn(window.clubhouse.chat, 'readTranscript');
  render(card(data));
  expect(read).not.toHaveBeenCalled();
  if (toolKind === 'other') {
    expect(allow()).toBeEnabled();
    expect(screen.getByText('The CLI gave no more details.')).toBeInTheDocument();
  } else {
    expect(allow()).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  }
});

it.each([
  ['execute', { cwd: '/synthetic' }],
  ['execute', { Cwd: '/synthetic', workingDirectory: '/synthetic' }],
  ['edit', { file_path: '/synthetic/file.txt', TargetFile: '/synthetic/file.txt' }],
  ['edit', { path: '/synthetic/file.txt' }],
] as const)('keeps Allow off for an %s request that only says where it applies', (toolKind, rawInput) => {
  const data = snapshot('fixture-run', { requestId: 'scope-only', title: 'Synthetic request', toolCallId: 'new-id', toolCallReported: false, toolKind, rawInput, ts: 3, options: fixture.permission.options });
  useControllerAskStore.setState({ snapshot: data });
  render(card(data));
  expect(allow()).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
});

it.each([true, false])('allows a complete inline edit whose call only sent updates once the update is read (%s)', async (found) => {
  const mapper = new AcpUpdateMapper('antigravity_acp');
  const { drafts } = mapper.map({ sessionUpdate: 'tool_call_update', toolCallId: 'earlier', status: 'in_progress' });
  const data = snapshot('fixture-run', { requestId: 'update-only', title: 'Synthetic edit', toolCallId: 'earlier', toolCallReported: mapper.reportedToolCall('earlier'), toolKind: 'edit',
    content: [{ type: 'diff', path: '/synthetic/file.txt', oldText: '', newText: 'synthetic' }], ts: 3, options: fixture.permission.options });
  useControllerAskStore.setState({ snapshot: data });
  vi.spyOn(window.clubhouse.chat, 'readTranscript').mockResolvedValue((found ? drafts : []).map((draft) => ({ ...draft, v: CHAT_CONTRACT_VERSION, agentId: 'controller', sessionId: 'session', seq: 1, ts: 1 })) as ChatEvent[]);
  render(card(data));
  expect(allow()).toBeDisabled();
  await act(async () => {});
  if (found) expect(allow()).toBeEnabled(); else expect(allow()).toBeDisabled();
});

it.each([
  ['NotebookEdit', 'edit', { notebook_path: '/synthetic/notebook.ipynb', cell_id: 'cell-1', new_source: '' }],
  ['KillShell', 'execute', { shell_id: 'synthetic-shell' }],
] as const)('allows %s with its own visible input even without a diff or command', async (toolName, toolKind, rawInput) => {
  const data = snapshot('fixture-run', { requestId: 'own-input', title: 'Synthetic request', toolCallId: 'earlier', toolKind, toolName, rawInput, ts: 3, options: fixture.permission.options });
  useControllerAskStore.setState({ snapshot: data });
  vi.spyOn(window.clubhouse.chat, 'readTranscript').mockResolvedValue([]);
  render(card(data));
  expect(allow()).toBeDisabled();
  await act(async () => {});
  expect(allow()).toBeEnabled();
  expect(screen.getByTestId('controller-ask-full-request')).toHaveTextContent(toolName === 'NotebookEdit' ? '/synthetic/notebook.ipynb' : 'synthetic-shell');
});
