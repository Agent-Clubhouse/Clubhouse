import { describe, it, expect, beforeEach, vi } from 'vitest';
import React, { Profiler } from 'react';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { GitBanner } from './GitBanner';
import { useProjectStore } from '../../stores/projectStore';
import type { Project } from '../../../shared/types';

const project = (id: string, name = id): Project => ({ id, name, path: `/src/${id}` } as Project);

describe('GitBanner', () => {
  const gitInit = vi.fn().mockResolvedValue(undefined);

  beforeEach(() => {
    vi.clearAllMocks();
    useProjectStore.setState({
      projects: [project('p1', 'One'), project('p2', 'Two')],
      activeProjectId: 'p1',
      gitStatus: { p1: false, p2: true },
      projectIcons: {},
      gitInit,
    });
  });

  it('shows a warning banner when the active project has no git repository and initializes on click', async () => {
    render(<GitBanner />);
    expect(screen.getByText(/No git repository detected/)).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'git init' }));
    });
    expect(gitInit).toHaveBeenCalledWith('p1', '/src/p1');
  });

  it('skips re-rendering on unrelated project icons and sibling project gitStatus updates', () => {
    useProjectStore.setState({ gitStatus: { p1: true, p2: true } });
    let renders = 0;
    render(
      <Profiler id="git-banner" onRender={() => { renders += 1; }}>
        <GitBanner />
      </Profiler>,
    );
    expect(renders).toBe(1);

    act(() => {
      useProjectStore.setState((s) => ({
        projectIcons: { ...s.projectIcons, p2: 'data:image/png;base64,abc' },
        gitStatus: { ...s.gitStatus, p2: false },
      }));
    });
    expect(renders).toBe(1);
  });
});
