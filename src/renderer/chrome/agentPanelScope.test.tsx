import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { cleanup, renderHook } from '@testing-library/react';
import { useAgentPanelScope } from './agentPanelScope';
import { useChromeStore } from './chromeStore';
import { useUIStore } from '../stores/uiStore';
import { useProjectStore } from '../stores/projectStore';
import { useAgentStore } from '../stores/agentStore';
import { useQuickAgentStore } from '../stores/quickAgentStore';
import { useRemoteProjectStore } from '../stores/remoteProjectStore';
import { useAnnexClientStore } from '../stores/annexClientStore';
import { useWelcomeTourStore } from '../features/welcome-tour/welcomeTourStore';
beforeEach(() => {
  useUIStore.setState({ explorerTab: 'agents', dispatcherOpen: false, activeHostId: null });
  useProjectStore.setState({ activeProjectId: 'p' });
  useAgentStore.setState({ activeAgentId: 'a', agentSettingsOpenFor: null, agents: { a: { id: 'a', projectId: 'p', kind: 'durable' } as never } });
  useChromeStore.setState({ projectScopeId: null, newAgent: null });
  useQuickAgentStore.setState({ selectedCompletedId: null });
  useWelcomeTourStore.setState({ open: false });
  useRemoteProjectStore.setState({ remoteAgents: {} });
  useAnnexClientStore.setState({ satellites: [] });
});
afterEach(cleanup);
describe('agent panel eligibility and identity', () => {
  it('supports never-networked local installs without depending on activeHostId', () => {
    useUIStore.setState({ activeHostId: 'unrelated-host' });
    expect(renderHook(() => useAgentPanelScope()).result.current).toEqual({ hostId: 'local', projectId: 'p', agentId: 'a' });
  });
  it.each(['settings', 'help', 'plugin:canvas', 'plugin:app:canvas', 'plugin:app:group-projects'])('hides panel actions on %s', explorerTab => {
    useUIStore.setState({ explorerTab });
    expect(renderHook(() => useAgentPanelScope()).result.current).toBeNull();
  });
  it('keeps Quick Agent and completed quick-agent views unchanged', () => {
    useAgentStore.setState({ agents: { a: { id: 'a', projectId: 'p', kind: 'quick' } as never } });
    expect(renderHook(() => useAgentPanelScope()).result.current).toBeNull();
    useAgentStore.setState({ agents: { a: { id: 'a', projectId: 'p', kind: 'durable' } as never } });
    useQuickAgentStore.setState({ selectedCompletedId: 'quick' });
    expect(renderHook(() => useAgentPanelScope()).result.current).toBeNull();
  });
  it('hides on project root, agent Settings and New agent pages', () => {
    useChromeStore.setState({ projectScopeId: 'p' });
    expect(renderHook(() => useAgentPanelScope()).result.current).toBeNull();
    useChromeStore.setState({ projectScopeId: null });
    useAgentStore.setState({ agentSettingsOpenFor: 'a' });
    expect(renderHook(() => useAgentPanelScope()).result.current).toBeNull();
    useAgentStore.setState({ agentSettingsOpenFor: null });
    useChromeStore.setState({ newAgent: { seq: 1, kind: 'durable' } as never });
    expect(renderHook(() => useAgentPanelScope()).result.current).toBeNull();
  });
  it('uses the pinned satellite identity and original ids, refusing missing or mismatched host identity', () => {
    useProjectStore.setState({ activeProjectId: 'remote||routing||p' });
    useAgentStore.setState({ activeAgentId: 'remote||routing||a' });
    useRemoteProjectStore.setState({ remoteAgents: { 'remote||routing||a': { id: 'remote||routing||a', projectId: 'remote||routing||p', kind: 'durable' } as never } });
    expect(renderHook(() => useAgentPanelScope()).result.current).toBeNull();
    useAnnexClientStore.setState({ satellites: [{ id: 'routing', fingerprint: 'PINNED' }] as never });
    expect(renderHook(() => useAgentPanelScope()).result.current).toEqual({ hostId: 'remote:pinned', projectId: 'p', agentId: 'a' });
    useProjectStore.setState({ activeProjectId: 'remote||other||p' });
    expect(renderHook(() => useAgentPanelScope()).result.current).toBeNull();
  });
});
