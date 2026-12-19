import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { McpInstallReviewCard } from '../../../shared/ipc-types';
import { McpInstallReview, useInstallationReviews } from './McpInstallReview';

const card: McpInstallReviewCard = {
  id: 'review', action: 'Stage installation settings', host: 'Desktop', agent: 'Example agent',
  part: 'Notes', urlHost: 'service.example:8443', scopes: ['notes.read', 'notes.write'],
  changes: ['Change the selected workspace', 'Request read and write access'],
  entryRequired: true, expiresAt: Date.now() + 120_000,
};

const previous = window.clubhouse.mcpInstall;
afterEach(() => { window.clubhouse.mcpInstall = previous; });

function fixture() {
  let changed = () => {};
  const unsubscribe = vi.fn();
  const api = {
    list: vi.fn(async (): Promise<readonly McpInstallReviewCard[]> => [card]),
    answer: vi.fn(async () => 'accepted' as const),
    enter: vi.fn(async () => 'entered' as const),
    onChanged(listener: () => void) { changed = listener; return unsubscribe; },
  };
  window.clubhouse.mcpInstall = api;
  return { api, refresh: () => changed(), unsubscribe };
}

function Reviews() {
  const cards = useInstallationReviews();
  return <>{cards.map(item => <McpInstallReview key={item.id} card={item} />)}</>;
}

describe('desktop installation reviews', () => {
  it('shows the exact preview without a credential input or automatic approval', () => {
    const { api } = fixture();
    render(<McpInstallReview card={card} />);
    for (const text of [card.action, card.host, card.agent, card.part, card.urlHost, 'notes.read, notes.write', ...card.changes]) {
      expect(screen.getByText(text)).toBeInTheDocument();
    }
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getByRole('button', { name: 'Approve once' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Enter secret on host' }));
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    expect(api.enter).not.toHaveBeenCalled();
    expect(api.answer).not.toHaveBeenCalled();
  });

  it('refreshes from the host and rejects a synthetic approval even after entry', async () => {
    const { api, refresh, unsubscribe } = fixture();
    const { unmount } = render(<Reviews />);
    await screen.findByText(card.action);
    api.list.mockResolvedValueOnce([{ ...card, entryRequired: false }]);
    await act(async () => { refresh(); });
    const approve = screen.getByRole('button', { name: 'Approve once' });
    expect(approve).toBeEnabled();
    fireEvent.click(approve);
    expect(api.answer).not.toHaveBeenCalled();
    api.list.mockResolvedValueOnce([]);
    await act(async () => { refresh(); });
    expect(screen.queryByText(card.action)).toBeNull();
    unmount();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });
});
