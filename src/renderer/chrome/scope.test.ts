import { describe, it, expect, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { relativeTo, useChromeScope } from './scope';
import { useChromeStore } from './chromeStore';
import { useProjectStore } from '../stores/projectStore';
import { useAgentStore } from '../stores/agentStore';
import type { Agent, Project } from '../../shared/types';

const project = { id: 'p1', name: 'Clubhouse', path: '/src/ch' } as Project;
const agent = (over: Partial<Agent> = {}) =>
  ({ id: 'a1', projectId: 'p1', name: 'gallant-swift', kind: 'durable', status: 'running', color: 'blue', worktreePath: '/src/ch/.clubhouse/agents/gallant-swift', ...over }) as Agent;

describe('relativeTo', () => {
  it('returns the path below the root, or . for the root or outside it', () => {
    expect(relativeTo('/src/ch', '/src/ch/.clubhouse/agents/x')).toBe('.clubhouse/agents/x');
    expect(relativeTo('/src/ch/', '/src/ch')).toBe('.');
    expect(relativeTo('/src/ch', '/elsewhere/x')).toBe('.');
    expect(relativeTo('C:\\src\\ch', 'C:\\src\\ch\\.clubhouse\\agents\\x')).toBe('.clubhouse/agents/x');
  });
});

describe('useChromeScope', () => {
  beforeEach(() => {
    useProjectStore.setState({ projects: [project] as never, activeProjectId: 'p1' });
    useAgentStore.setState({ agents: { a1: agent() }, activeAgentId: 'a1' });
    useChromeStore.setState({ projectScopeId: null });
  });
  const scopeOf = (projectId: string | undefined) => renderHook(() => useChromeScope(projectId)).result.current;

  it('is the selected agent, for the active local project only', () => {
    expect(scopeOf('p1')).toBe('agent');
    expect(scopeOf('other')).toBeNull();
    expect(scopeOf(undefined)).toBeNull();
    useProjectStore.setState({ activeProjectId: 'remote||s1||p1' });
    expect(scopeOf('remote||s1||p1')).toBeNull();
  });

  it('is the project when its header is selected or no agent in it is', () => {
    useChromeStore.setState({ projectScopeId: 'p1' });
    expect(scopeOf('p1')).toBe('project');
    useChromeStore.setState({ projectScopeId: null });
    useAgentStore.setState({ activeAgentId: null });
    expect(scopeOf('p1')).toBe('project');
    useAgentStore.setState({ agents: { a1: agent({ projectId: 'other' }) }, activeAgentId: 'a1' });
    expect(scopeOf('p1')).toBe('project');
  });
});
