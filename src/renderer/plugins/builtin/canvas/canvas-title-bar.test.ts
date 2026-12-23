import { describe, it, expect } from 'vitest';
import { buildProjectContext } from './CanvasView';
import type { CanvasView } from './canvas-types';
import type { ProjectInfo } from '../../../../shared/plugin-types';

// ── formatViewType ──────────────────────────────────────────────────

// ── buildProjectContext ─────────────────────────────────────────────

const projects: ProjectInfo[] = [
  { id: 'p1', name: 'Clubhouse', path: '/home/user/Clubhouse' },
  { id: 'p2', name: 'OtherApp', path: '/home/user/OtherApp' },
];

function makeView(overrides: Partial<CanvasView> & { type: string }): CanvasView {
  return {
    id: 'cv_1',
    position: { x: 0, y: 0 },
    size: { width: 480, height: 480 },
    title: 'Test',
    displayName: 'Test',
    zIndex: 1,
    metadata: {},
    ...overrides,
  } as CanvasView;
}

describe('Canvas title bar — buildProjectContext', () => {
  it('returns project name for agent view with projectId', () => {
    const view = makeView({ type: 'agent', agentId: 'a1', projectId: 'p1' });
    expect(buildProjectContext(view, projects)).toBe('Clubhouse');
  });

  it('returns null when view has no projectId', () => {
    const view = makeView({ type: 'agent', agentId: 'a1' });
    expect(buildProjectContext(view, projects)).toBeNull();
  });

  it('returns null when projectId does not match any project', () => {
    const view = makeView({ type: 'agent', agentId: 'a1', projectId: 'unknown' });
    expect(buildProjectContext(view, projects)).toBeNull();
  });

  it('returns null for anchor views (no projectId field)', () => {
    const view = makeView({ type: 'anchor', label: 'Test' });
    expect(buildProjectContext(view, projects)).toBeNull();
  });
});
