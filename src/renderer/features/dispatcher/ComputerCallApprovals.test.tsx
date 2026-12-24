/**
 * The call screen for a call to another computer's Dispatcher lists everything
 * the person can act on for that computer (its own approvals, its other agents'
 * prompts and questions, Clubhouse's requests that name it), oldest first with a
 * count, from the same hooks as Needs you. Only a click answers; another
 * computer's items never show.
 */
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent } from '../../../shared/types';
import type { GrantRequest } from '../../../shared/grant-requests';
import type { MobileGrantRequest } from '../../../shared/mobile-control';
import { createChatViewState, useChatStore, type PendingPermission, type PendingQuestion } from '../../stores/chatStore';
import { useAgentStore } from '../../stores/agentStore';
import { useProjectStore } from '../../stores/projectStore';
import { useGrantRequestStore } from '../../stores/grantRequestStore';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useRemoteProjectStore } from '../../stores/remoteProjectStore';
import { usePendingPermissionStore } from '../../stores/pendingPermissionStore';
import { useHelperDisposeRequestStore } from '../../stores/helperDisposeRequestStore';
import { NeedsYou } from '../../chrome/sidebar/NeedsYou';
import { useEveryHostNeedsAttention, useLocalNeedsAttention, computerWaitingEntries, waitingEntries } from '../../chrome/sidebar/useNeedsAttention';
import { useAgentStatuses } from '../agents/agent-status-store';
import { needsAttentionKey } from '../../chrome/sidebar/treeModel';
import { _resetRemoteApprovalsForTesting } from './remoteApprovalRows';
import { ComputerCallApprovals } from './VoiceCallApprovals';

vi.mock('../../plugins/renderer-logger', () => ({ rendererLog: vi.fn() }));

const MINI = 'MACMINI';
const LAPTOP = 'LAPTOP';
const ago = (minutes: number) => Date.now() - minutes * 60_000;

const agentOn = (sat: string, id: string, name: string): Agent => ({
  id: `remote||${sat}||${id}`, projectId: `remote||${sat}||p1`, name, kind: 'durable', status: 'running', color: 'teal',
}) as Agent;
const PERMISSION_AGENT = agentOn('sat-mini', 'a1', 'far-lynx');
const QUESTION_AGENT = agentOn('sat-mini', 'a2', 'wise-owl');
const LAPTOP_AGENT = agentOn('sat-laptop', 'a3', 'laptop-fox');
const LOCAL = { id: 'local_1', projectId: 'proj_1', name: 'brave-otter', kind: 'durable', status: 'running', color: 'teal' } as Agent;

const hostRequest = (requestId: string, requestedAt: string): MobileGrantRequest => ({
  requestId, kind: 'call', projectId: 'p1', agent: { agentId: 'docs', name: 'docs-agent' }, actions: ['settings.app.write'], actionLabels: ['Change app settings'],
  where: 'the app', toolName: 'set_app_setting', target: null, summary: 'Wants to change app settings.', detail: null,
  arguments: null, reason: null, allowEffect: null, requestedAt, expiresAt: '2099-01-01T00:00:00.000Z', answers: ['allow_once', 'decline'],
}) as unknown as MobileGrantRequest;

function satellite(id: string, alias: string, fingerprint: string, grantRequests: MobileGrantRequest[] = []) {
  return { id, alias, fingerprint, state: 'connected', needsPairing: false, snapshotReceipt: 'receipt-1', snapshot: { grantRequests } };
}

const permission = (requestId: string, ts: number): PendingPermission => ({
  requestId, title: `Run ${requestId}`, ts,
  options: [{ optionId: 'allow', kind: 'allow_once', label: 'Allow' }, { optionId: 'deny', kind: 'reject_once', label: 'Deny' }],
});
const question = (requestId: string, ts: number): PendingQuestion => ({
  requestId, ts, questions: [{ id: 'branch', prompt: 'Which branch?', options: [{ id: 'main', label: 'main' }], allowFreeText: false }],
});

/** The chat store's state for an agent that has already been read here. */
function chat(agentId: string, pending: { permissions?: PendingPermission[]; questions?: PendingQuestion[] }) {
  useChatStore.setState((s) => ({
    agents: { ...s.agents, [agentId]: { ...createChatViewState(agentId), sessionId: 's1', pendingPermissions: pending.permissions ?? [], pendingQuestions: pending.questions ?? [] } },
    live: { ...s.live, [agentId]: true },
    loaded: { ...s.loaded, [agentId]: true },
  }));
}

function appRequest(requestId: string, createdAt: number, extra: Partial<GrantRequest> = {}): GrantRequest {
  return {
    requestId, kind: 'call', agentId: '__app__', agentName: 'Project management', projectPath: '__app__',
    actions: ['project.add'], where: 'the app', toolName: 'add_project', detail: `Request ${requestId}.`,
    createdAt: new Date(createdAt).toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(), ...extra,
  } as unknown as GrantRequest;
}

/** Nothing waits on any agent or request here; only the satellites' own approvals remain. */
function clearAgentsAndRequests() {
  useRemoteProjectStore.setState({ remoteAgentDetailedStatus: {} });
  useChatStore.setState({ agents: {}, live: {}, loaded: {} });
  useGrantRequestStore.setState({ requests: {}, reviewing: null });
}

const respondPermission = vi.fn(async (_agentId: string, _requestId: string, _option: string) => undefined);

function seed() {
  const stamp = (m: number) => new Date(ago(m)).toISOString();
  useAnnexClientStore.setState({
    satellites: [
      satellite('sat-mini', 'Mac Mini', MINI, [hostRequest('gr_host', stamp(25))]),
      satellite('sat-laptop', 'Laptop', LAPTOP, [hostRequest('gr_laptop', stamp(45))]),
    ],
  } as never);
  useRemoteProjectStore.setState({
    satelliteProjects: { 'sat-mini': [{ id: PERMISSION_AGENT.projectId, name: 'docs' }], 'sat-laptop': [{ id: LAPTOP_AGENT.projectId, name: 'site' }] } as never,
    remoteAgents: { [PERMISSION_AGENT.id]: PERMISSION_AGENT, [QUESTION_AGENT.id]: QUESTION_AGENT, [LAPTOP_AGENT.id]: LAPTOP_AGENT },
    remoteAgentDetailedStatus: {
      [PERMISSION_AGENT.id]: { state: 'needs_permission', message: 'Needs permission', toolName: 'Bash', timestamp: ago(30) },
      [QUESTION_AGENT.id]: { state: 'needs_permission', message: 'Needs permission', toolName: 'AskUserQuestion', timestamp: ago(20) },
      [LAPTOP_AGENT.id]: { state: 'needs_permission', message: 'Needs permission', toolName: 'Bash', timestamp: ago(50) },
    },
  });
  chat(PERMISSION_AGENT.id, { permissions: [{ ...permission('req_p', ago(30)) }] });
  chat(QUESTION_AGENT.id, { questions: [question('q_1', ago(20))] });
  chat(LAPTOP_AGENT.id, { permissions: [permission('req_laptop', ago(50))] });
  // A local agent is waiting too, and a Clubhouse request from each computer and one from neither.
  useAgentStore.setState({ agents: { [LOCAL.id]: LOCAL }, agentDetailedStatus: { [LOCAL.id]: { state: 'needs_permission', message: 'Needs permission', toolName: 'Bash', timestamp: ago(60) } } });
  useProjectStore.setState({ projects: [{ id: 'proj_1', name: 'webshop', path: '/p/webshop' }] as never });
  useGrantRequestStore.setState({
    requests: {
      app_mini: appRequest('app_mini', ago(10), { remoteCreateReview: { machine: MINI.toLowerCase(), machineName: 'Mac Mini', name: 'Docs', scopeLabel: 'The whole app', membershipLabel: 'Everyone', excluded: [] } as never }),
      app_laptop: appRequest('app_laptop', ago(55), { remoteCaller: { machine: LAPTOP.toLowerCase() } }),
      app_local: appRequest('app_local', ago(65)),
    },
    reviewing: null,
  });
}

/** The sidebar's Needs you, fed by the hooks ChromeSidebar uses. */
function Rail() {
  const agents = useAgentStore((s) => s.agents);
  const projects = useProjectStore((s) => s.projects);
  const local = useLocalNeedsAttention(agents, useAgentStatuses(), new Set(projects.map((p) => p.id)), null);
  return <NeedsYou items={useEveryHostNeedsAttention(local)} projectNames={{}} activeAgentId={null} onSelectItem={() => undefined} />;
}

const shownKeys = (): string[] => {
  const seen: string[] = [];
  const total = Number(screen.getByTestId('voice-call-approval-count').textContent?.split(' of ')[1]);
  for (let i = 0; i < total; i += 1) {
    const el = screen.getByTestId('voice-call-approval');
    seen.push(el.getAttribute('data-agent-id') ?? `${el.getAttribute('data-reason')}:${el.getAttribute('data-request-id')}`);
    if (total > 1) fireEvent.click(screen.getByTestId('voice-call-approval-next'));
  }
  return seen;
};

beforeEach(() => {
  respondPermission.mockClear();
  _resetRemoteApprovalsForTesting();
  useHelperDisposeRequestStore.setState({ requests: {}, reviewing: null } as never);
  usePendingPermissionStore.setState({ byRequestId: {}, selectedTarget: null });
  useChatStore.setState({
    agents: {}, live: {}, loaded: {}, loading: {}, partial: {},
    respondPermission: respondPermission as unknown as ReturnType<typeof useChatStore.getState>['respondPermission'],
  });
  seed();
});

afterEach(() => {
  act(() => {
    useAnnexClientStore.setState({ satellites: [] });
    useRemoteProjectStore.setState({ satelliteProjects: {}, remoteAgents: {}, remoteAgentDetailedStatus: {} });
    useGrantRequestStore.setState({ requests: {}, reviewing: null });
    useAgentStore.setState({ agents: {}, agentDetailedStatus: {} });
  });
});

describe("a call to another computer's Dispatcher: the whole list for that computer", () => {
  it("lists its other agents' prompts and questions, its own approvals and Clubhouse's requests naming it, oldest first, with a count", () => {
    render(<ComputerCallApprovals machine={MINI} />);
    expect(screen.getByTestId('voice-call-approval-count')).toHaveTextContent('1 of 4');
    expect(shownKeys()).toEqual([PERMISSION_AGENT.id, 'remote_approval:gr_host', QUESTION_AGENT.id, '__app__']);
  });

  it("shows another agent's permission card and its question card, each answered by a click only", async () => {
    render(<ComputerCallApprovals machine={MINI} />);
    const first = screen.getByTestId('voice-call-approval');
    expect(first).toHaveAttribute('data-agent-id', PERMISSION_AGENT.id);
    expect(screen.getByTestId('voice-call-approval-project')).toHaveTextContent('docs on Mac Mini');
    expect(within(first).getByTestId('chat-permission')).toHaveTextContent('Run req_p');
    expect(respondPermission).not.toHaveBeenCalled();
    fireEvent.click(within(first).getByRole('button', { name: /Allow/ }), { detail: 1 });
    await vi.waitFor(() => expect(respondPermission).toHaveBeenCalledExactlyOnceWith(PERMISSION_AGENT.id, 'req_p', 'allow', undefined));
    fireEvent.click(screen.getByTestId('voice-call-approval-next'));
    fireEvent.click(screen.getByTestId('voice-call-approval-next'));
    expect(screen.getByTestId('voice-call-approval')).toHaveAttribute('data-reason', 'question');
    expect(within(screen.getByTestId('voice-call-approval')).getByTestId('chat-question')).toHaveTextContent('Which branch?');
  });

  it("matches what Needs you shows for that computer", () => {
    const { unmount } = render(<Rail />);
    const rail = [...screen.getByTestId('needs-you').querySelectorAll('[data-testid^="needs-you-row-"]')]
      .map((row) => row.getAttribute('data-agent-id'))
      .filter((id): id is string => !!id && id.startsWith('remote||sat-mini||'));
    unmount();
    render(<ComputerCallApprovals machine={MINI} />);
    const agentsOnScreen = shownKeys().filter((key) => key.startsWith('remote||sat-mini||'));
    expect(agentsOnScreen).toEqual(rail);
    expect(rail).toEqual([PERMISSION_AGENT.id, QUESTION_AGENT.id]);
  });

  it('computerWaitingEntries filters the one shared queue by computer and invents nothing', () => {
    const item = (agent: Agent, hostId?: string) => ({ agent, reason: 'permission' as const, message: 'm', at: 1, ...(hostId && { hostId, hostLabel: hostId }) });
    const queue = waitingEntries(
      [item(PERMISSION_AGENT, 'sat-mini'), item(LAPTOP_AGENT, 'sat-laptop'), item(LOCAL)],
      [appRequest('named', 2, { remoteCaller: { machine: 'macmini' } }), appRequest('other', 3, { remoteCaller: { machine: 'laptop' } }), appRequest('none', 4)],
    );
    const mini = { id: 'sat-mini', fingerprint: MINI };
    expect(computerWaitingEntries(queue, mini).map((e) => e.key)).toEqual([needsAttentionKey(item(PERMISSION_AGENT, 'sat-mini')), 'app:named']);
    expect(computerWaitingEntries(queue, null)).toEqual([]);
    expect(computerWaitingEntries(queue, { id: 'sat-unknown', fingerprint: 'NOBODY' })).toEqual([]);
  });

  it("never shows another computer's items, this computer's own agents, or requests that name no computer", () => {
    render(<ComputerCallApprovals machine={MINI} />);
    const keys = shownKeys();
    for (const leaked of [LAPTOP_AGENT.id, LOCAL.id, 'remote_approval:gr_laptop']) expect(keys).not.toContain(leaked);
    expect(document.body.textContent).not.toContain('Request app_laptop');
    expect(document.body.textContent).not.toContain('Request app_local');
    // The other computer's call gets only its own.
    document.body.innerHTML = '';
    render(<ComputerCallApprovals machine={LAPTOP} />);
    expect(shownKeys()).toEqual(['__app__', LAPTOP_AGENT.id, 'remote_approval:gr_laptop']);
  });

  it('lists a file offer from that computer for review, and not on a call to another computer', () => {
    clearAgentsAndRequests();
    useAnnexClientStore.setState({ satellites: [satellite('sat-mini', 'Mac Mini', MINI), satellite('sat-laptop', 'Laptop', LAPTOP)] } as never);
    // As main records it: Clubhouse's own request, naming the sending computer.
    const offer = appRequest('offer_mini', ago(5), {
      agentName: 'Clubhouse', actions: [], toolName: 'file_offer', detail: undefined,
      fileOfferReview: {
        offerId: 'offer_1', machine: MINI.toLowerCase(), machineName: 'Mac Mini', sender: { actor: 'human', name: 'Sam' },
        file: { name: 'notes.txt', size: 12, reportedType: 'text/plain' }, offerExpiresAt: '2099-01-01T00:00:00.000Z',
      },
    });
    useGrantRequestStore.setState({ requests: { offer_mini: offer }, reviewing: null });
    const { unmount } = render(<ComputerCallApprovals machine={MINI} />);
    expect(screen.getByTestId('voice-call-approval-count')).toHaveTextContent('1 of 1');
    expect(screen.getByTestId('voice-call-approval')).toHaveAttribute('data-request-id', 'offer_mini');
    expect(screen.getByTestId('voice-call-approval')).toHaveTextContent('notes.txt');
    expect(screen.getByTestId('grant-request-save-file')).toBeEnabled();
    unmount();
    render(<ComputerCallApprovals machine={LAPTOP} />);
    expect(screen.queryByTestId('voice-call-approval')).toBeNull();
  });

  it('shows nothing when nothing waits on that computer', () => {
    useAnnexClientStore.setState({ satellites: [satellite('sat-mini', 'Mac Mini', MINI)] } as never);
    clearAgentsAndRequests();
    render(<ComputerCallApprovals machine={MINI} />);
    expect(screen.queryByTestId('voice-call-approval')).toBeNull();
  });

  it("answers the computer's own approval with the usual click, once, and drops it from the list", async () => {
    const answer = vi.fn(async () => undefined);
    (window as unknown as { clubhouse: { dispatcher: Record<string, unknown> } }).clubhouse.dispatcher = { ...window.clubhouse.dispatcher, answerRemoteApproval: answer };
    // Only its own approval waits.
    clearAgentsAndRequests();
    render(<ComputerCallApprovals machine={MINI} />);
    expect(screen.getByTestId('voice-call-approval-count')).toHaveTextContent('1 of 1');
    expect(answer).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByTestId('voice-call-approval')).getByTestId('dispatcher-remote-approval-allow_once'), { detail: 1 });
    await vi.waitFor(() => expect(answer).toHaveBeenCalledExactlyOnceWith('macmini', 'gr_host', 'allow_once'));
    await vi.waitFor(() => expect(screen.queryByTestId('voice-call-approval')).toBeNull());
  });
});
