import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GroupProject } from '../../../shared/group-project-types';
import { useGroupProjectStore } from '../../stores/groupProjectStore';
import { GroupProjectDeliverySection } from './GroupProjectDeliverySection';

const project = (metadata: Record<string, unknown>): GroupProject => ({
  id: 'gp1', name: 'Release', description: '', instructions: '', createdAt: '2026-11-13T00:00:00Z', metadata,
});

beforeEach(() => {
  useGroupProjectStore.setState({ projects: [project({})], operations: {}, loaded: true, loadError: null, loadOperations: vi.fn(async () => {}) });
});

describe('post notifications', () => {
  it.each([{}, { pollingEnabled: false }, { grants: { deliver: 'allow' } }])('shows the default or allowed effective state for %j', (metadata) => {
    useGroupProjectStore.setState({ projects: [project(metadata)] });
    render(<GroupProjectDeliverySection groupProjectId="gp1" />);
    expect(screen.getByRole('status', { name: 'Post notifications' })).toHaveTextContent('Post notifications: On');
    expect(screen.queryByRole('button', { name: 'Use post notifications' })).not.toBeInTheDocument();
  });

  it('links Off to the existing permission without a second switch', async () => {
    useGroupProjectStore.setState({ projects: [project({ grants: { deliver: 'off' } })] });
    const open = vi.fn();
    render(<GroupProjectDeliverySection groupProjectId="gp1" onOpenPermissions={open} />);
    expect(screen.getByRole('status', { name: 'Post notifications' })).toHaveTextContent('Post notifications: Off');
    await userEvent.tab();
    expect(screen.getByRole('button', { name: 'Open Permissions' })).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(open).toHaveBeenCalledOnce();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
  });

  it.each([
    ['Desk', "Desk has new-post notices off; it's changed on Desk."],
    [undefined, "The computer that holds it has new-post notices off; it's changed on the computer that holds it."],
  ])('on a copy with them off, says they are changed on the host (%s) (#5101)', (hostName, text) => {
    useGroupProjectStore.setState({ projects: [{
      ...project({ grants: { deliver: 'off' } }), hostName,
      network: { role: 'replica', state: 'online', waitingWrites: 0, refusals: [] },
    } as unknown as GroupProject] });
    render(<GroupProjectDeliverySection groupProjectId="gp1" />);
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.queryByText(/Turn on “Tell members about new posts”/)).not.toBeInTheDocument();
  });

  it('on the host with them off, still points at Permissions', () => {
    useGroupProjectStore.setState({ projects: [project({ grants: { deliver: 'off' } })] });
    render(<GroupProjectDeliverySection groupProjectId="gp1" />);
    expect(screen.getByText('Turn on “Tell members about new posts” in Permissions to allow post notifications.')).toBeInTheDocument();
    expect(screen.queryByText(/new-post notices off/)).not.toBeInTheDocument();
  });

  it('shows a visible alert when automatic delivery is held and a status notice when host cleared the board', () => {
    useGroupProjectStore.setState({ projects: [{
      ...project({}),
      deliveryHold: {
        code: 'missing_incarnation',
        reason: 'Automatic delivery is held until the host sends a verified board identity.',
        since: '2026-11-13T00:00:00Z',
      },
      hostNotice: 'Board was cleared on the host.',
    }] });
    render(<GroupProjectDeliverySection groupProjectId="gp1" />);
    expect(screen.getByTestId('group-project-delivery-hold')).toHaveTextContent('Automatic delivery is held until the host sends a verified board identity.');
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.getByTestId('group-project-host-notice')).toHaveTextContent('Board was cleared on the host.');
  });

});
