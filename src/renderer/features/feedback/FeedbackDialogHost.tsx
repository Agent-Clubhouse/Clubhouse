import { useEffect, type ComponentProps } from 'react';
import { Modal } from '../../components/Modal';
import { lazyView } from '../../components/lazy-view';
import { useFeedbackStore } from '../../stores/feedbackStore';
import type { FeedbackReviewDialog as ReviewDialog } from './FeedbackReviewDialog';

/** Loads with the first capture; the draft waits in the store meanwhile (#4515). */
export const FeedbackReviewDialog = lazyView<ComponentProps<typeof ReviewDialog>>(
  'the feedback dialog',
  async () => (await import('./FeedbackReviewDialog')).FeedbackReviewDialog,
  null,
  (failure, { draft, onClose }) => (
    <Modal open title="Send feedback" onClose={() => { void window.clubhouse.feedback.cancel(draft.draftId); onClose(); }}>{failure}</Modal>
  ),
);

/**
 * The feedback review dialog at app level, so a capture from the keyboard shortcut (#2101)
 * opens even when no Feedback button is on screen. A review in progress stays open even if
 * capture eligibility flips mid-Send (e.g. access expires), so the draft isn't orphaned.
 */
export function FeedbackDialogHost() {
  const draft = useFeedbackStore((s) => s.draft);
  const reopened = useFeedbackStore((s) => s.reopened);
  const closeDraft = useFeedbackStore((s) => s.closeDraft);
  const init = useFeedbackStore((s) => s.init);
  // Start following main here too, so shortcut captures arrive with no Feedback button mounted.
  useEffect(() => { void init(); }, [init]);
  // Keyed by draft: a new capture is a fresh review (notes, ink, chosen window). A reopened
  // draft is one too, and brings only its note and the user's opt-outs along.
  return draft ? <FeedbackReviewDialog key={draft.draftId} draft={draft} reopened={reopened} onClose={closeDraft} /> : null;
}
