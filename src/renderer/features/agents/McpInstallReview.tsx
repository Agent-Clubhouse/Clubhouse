import { useEffect, useState } from 'react';
import type { McpInstallReviewCard } from '../../../shared/ipc-types';

export function useInstallationReviews(): readonly McpInstallReviewCard[] {
  const [cards, setCards] = useState<readonly McpInstallReviewCard[]>([]);
  useEffect(() => {
    const api = window.clubhouse?.mcpInstall;
    if (!api?.onChanged) return;
    let revision = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      const current = ++revision;
      clearTimeout(timer);
      try {
        const items = await api.list();
        if (current !== revision) return;
        const now = Date.now();
        const visible = items.filter(item => item.expiresAt > now);
        setCards(visible);
        if (visible.length) timer = setTimeout(refresh, Math.min(...visible.map(item => item.expiresAt)) - now);
      } catch {
        // telemetry-exempt: remove stale controls when the host is unavailable.
        if (current === revision) setCards([]);
      }
    };
    const unsubscribe = api.onChanged(refresh);
    void refresh();
    return () => { revision++; clearTimeout(timer); unsubscribe(); };
  }, []);
  return cards;
}

export function McpInstallReview({ card }: { card: McpInstallReviewCard }) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const { id, action, expiresAt } = card;
  const button = (choice: 'approve' | 'decline' | 'enter', label: string) => (
    <button
      type="button"
      data-install-review={id}
      data-action={action}
      data-expiry={expiresAt}
      data-choice={choice}
      disabled={busy || (choice === 'approve' && card.entryRequired)}
      className="rounded bg-ctp-surface1 px-2 py-1 hover:bg-ctp-surface2 disabled:opacity-50"
      onClick={async event => {
        if (!event.nativeEvent.isTrusted || busy || Date.now() >= expiresAt) return;
        setBusy(true);
        setMessage('');
        try {
          const api = window.clubhouse.mcpInstall;
          const result = choice === 'enter' ? await api.enter(id, action, expiresAt)
            : await api.answer(id, action, expiresAt, choice === 'approve');
          if (result === 'unavailable' || result === 'stale') setMessage('Review unavailable. Request a new review.');
        } catch {
          // telemetry-exempt: never display host errors in a review.
          setMessage('Review unavailable. Request a new review.');
        } finally {
          setBusy(false);
        }
      }}
    >{label}</button>
  );
  return (
    <article aria-label={action} className="rounded bg-ctp-surface0 p-2 text-xs text-ctp-text [overflow-wrap:anywhere]">
      <h3 className="font-semibold">{action}</h3>
      <dl className="my-1 grid grid-cols-[auto_1fr] gap-x-2">
        <dt>Host</dt><dd>{card.host}</dd>
        <dt>Agent</dt><dd>{card.agent}</dd>
        <dt>Part</dt><dd>{card.part}</dd>
        <dt>URL host</dt><dd>{card.urlHost}</dd>
        <dt>Scopes</dt><dd>{card.scopes.join(', ') || 'None'}</dd>
      </dl>
      <ul className="mb-2 list-inside list-disc">
        {card.changes.map((change, index) => <li key={index}>{change}</li>)}
      </ul>
      <div className="flex flex-wrap gap-1">
        {card.entryRequired && button('enter', 'Enter secret on host')}
        {button('approve', 'Approve once')}
        {button('decline', 'Decline')}
      </div>
      {message && <p role="status">{message}</p>}
    </article>
  );
}
