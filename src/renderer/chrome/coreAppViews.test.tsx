import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../features/group-projects/GroupProjectsPane', () => ({
  GroupProjectsPane: ({ surface }: { surface: string }) => <div data-testid="group-projects-pane">{surface}</div>,
}));

import { GROUP_PROJECTS_VIEW_ID } from './coreAppItems';
import { coreAppViewFor } from './coreAppViews';

describe('coreAppViewFor', () => {
  it('opens Group Projects in the main pane, loading it the first time', async () => {
    const View = coreAppViewFor(GROUP_PROJECTS_VIEW_ID)!;
    render(<View />);
    expect(screen.getByRole('status')).toHaveTextContent('Loading…');
    expect(await screen.findByTestId('group-projects-pane')).toHaveTextContent('main');
  });

  it('leaves plugin views to the plugin host', () => {
    expect(coreAppViewFor('files')).toBeNull();
  });
});
