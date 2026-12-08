/**
 * The count the call pill shows: what waits on the person in this computer's
 * Dispatcher chat, read from the same stores its cards read, and never answered.
 */
import { act, renderHook } from '@testing-library/react';
import type { DispatcherState } from '../../../shared/dispatcher-types';
import type { GrantRequest } from '../../../shared/grant-requests';
import { createChatViewState, useChatStore, type PendingPermission } from '../../stores/chatStore';
import { useGrantRequestStore } from '../../stores/grantRequestStore';
import { useDispatcherStore } from './dispatcherStore';
import { useDispatcherPendingCount } from './VoiceCallShell';

const CHAT = 'disp_chat';
const permission = (requestId: string) => ({ requestId, title: 'Run npm test', options: [], ts: Date.now() }) as unknown as PendingPermission;
const grant = (requestId: string, agentId: string) => ({ requestId, kind: 'grant', agentId, agentName: 'Dispatcher', projectPath: '/tmp', actions: [], where: 'the app', createdAt: new Date().toISOString() }) as unknown as GrantRequest;

beforeEach(() => {
  useDispatcherStore.getState().setState({ enabled: true, running: true, agentId: 'disp_ctl', chatAgentId: CHAT, chatPath: '/tmp/dispatcher' } as unknown as DispatcherState);
  useChatStore.setState((s) => ({ agents: { ...s.agents, [CHAT]: createChatViewState(CHAT) } }));
  useGrantRequestStore.setState({ requests: {} });
});

describe('useDispatcherPendingCount', () => {
  it('counts permission requests, questions and Clubhouse approvals for the Dispatcher chat only', () => {
    const respond = vi.fn();
    useChatStore.setState({ respondPermission: respond as never });
    const { result } = renderHook(() => useDispatcherPendingCount(CHAT));
    expect(result.current).toBe(0);
    act(() => {
      useChatStore.setState((s) => ({ agents: { ...s.agents, [CHAT]: { ...s.agents[CHAT], pendingPermissions: [permission('p1')], pendingQuestions: [{ requestId: 'q1', questions: [], ts: Date.now() }] as never } } }));
      useGrantRequestStore.setState({ requests: { g1: grant('g1', CHAT), g2: grant('g2', 'someone_else') } });
    });
    expect(result.current).toBe(3);
    expect(respond).not.toHaveBeenCalled();
    expect(Object.keys(useGrantRequestStore.getState().requests)).toEqual(['g1', 'g2']);
  });

  it('is 0 with no Dispatcher chat', () => {
    const { result } = renderHook(() => useDispatcherPendingCount(null));
    expect(result.current).toBe(0);
  });
});
