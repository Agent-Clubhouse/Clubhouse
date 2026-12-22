import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

vi.mock('./FeedbackReviewDialog', () => { throw new Error('chunk missing'); });

import { useFeedbackStore } from '../../stores/feedbackStore';
import { FeedbackDialogHost } from './FeedbackDialogHost';
import { setFeedback } from './feedback-test-utils';

it('says so in a dialog that can be closed when the review cannot load', async () => {
  window.clubhouse.feedback.cancel = vi.fn(async () => {});
  setFeedback(true);
  useFeedbackStore.setState({ draft: { draftId: 'd1', preview: '', shots: [] } as never });
  render(<FeedbackDialogHost />);
  expect(await screen.findByRole('dialog', { name: 'Send feedback' })).toHaveTextContent('Could not load the feedback dialog.');
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(useFeedbackStore.getState().draft).toBeNull();
  expect(window.clubhouse.feedback.cancel).toHaveBeenCalledWith('d1');
});
