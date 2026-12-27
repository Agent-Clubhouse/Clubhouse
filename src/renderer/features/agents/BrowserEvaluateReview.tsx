import { textRole } from '../../components/typography';
import { BROWSER_EVALUATE_WARNING, type BrowserEvaluateReview as Review } from '../../../shared/grant-requests';

/** Shared host/Annex review: the complete code must remain visible, never a preview. */
export function BrowserEvaluateReview({ review, expiresAt }: { review: Review; expiresAt: string }) {
  return <div className="flex flex-col gap-1 break-words text-ctp-subtext1" data-testid="browser-evaluate-review">
    <p>Agent: {review.agentId}</p>
    <p>Browser widget: {review.widgetId}</p>
    <p>Page: {review.url}</p>
    <p>{BROWSER_EVALUATE_WARNING}</p>
    <pre className={`max-h-48 overflow-auto rounded bg-ctp-mantle p-2 ${textRole.compact} whitespace-pre-wrap break-words`}>{review.expression}</pre>
    <p>Expires at <time dateTime={expiresAt}>{new Date(expiresAt).toLocaleTimeString()}</time>. If this device disconnects, the request still expires on the host.</p>
  </div>;
}
