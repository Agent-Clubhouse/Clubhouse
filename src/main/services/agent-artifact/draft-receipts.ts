/** Follows one send of a draft until every recipient confirmed it, or it is known that they won't. */
import { AGENT_ARTIFACT_AWAITING_RECEIPT } from '../../../shared/agent-artifact-types';
import type { MessageReceipt } from '../../../shared/chat';
import type { ArtifactDraftOutcome } from './comment-drafts';
import type { ArtifactDeliveryOutcome } from './comment-routing';

export class DraftReceipts {
  private readonly receipts = new Map<string, MessageReceipt>();
  private outcomes: readonly ArtifactDeliveryOutcome[] | undefined;
  private started = false;
  private finished = false;
  private undo: () => void = () => {};

  /** `confirmed`: who confirmed the same words in an earlier send and is left out of this one.
   * `settle`: false when the draft is no longer this send's. */
  constructor(
    private readonly confirmed: readonly string[],
    private readonly settle: (outcome: ArtifactDraftOutcome, confirmed: readonly string[], missed?: readonly string[]) => boolean,
  ) {}

  /** From here on a missing answer is doubt. `undo` takes back the comment if it turns out nobody got it. */
  sending(undo: () => void): void {
    this.started = true;
    this.undo = undo;
  }

  readonly report = (agentId: string, receipt: MessageReceipt): void => {
    if (this.receipts.get(agentId) === 'confirmed') return;
    this.receipts.set(agentId, receipt);
    if (this.finished) this.conclude(true);
  };

  /** Outcomes as the person should read them: handed over is not yet received. */
  delivered(outcomes: readonly ArtifactDeliveryOutcome[]): ArtifactDeliveryOutcome[] {
    this.outcomes = outcomes;
    return outcomes.map(item => {
      if (item.status !== 'delivered' && item.status !== 'woken_and_delivered') return item;
      const receipt = this.receipts.get(item.agentId);
      if (receipt === 'confirmed') return item;
      return { agentId: item.agentId, name: item.name, status: receipt === 'not_sent' ? 'unavailable' : 'unconfirmed',
        reason: receipt ? 'delivery_unconfirmed' : AGENT_ARTIFACT_AWAITING_RECEIPT };
    });
  }

  /** The send returned or failed. Later reports settle the draft again. */
  finish(): void {
    this.finished = true;
    this.conclude(false);
  }

  private conclude(late: boolean): void {
    if (!this.outcomes) { this.settle(this.started ? 'uncertain' : 'refused', this.confirmed); return; }
    const states = this.outcomes.map(({ agentId, status }): MessageReceipt | 'awaiting' => {
      const receipt = this.receipts.get(agentId);
      if (receipt === 'confirmed') return receipt;
      if (status === 'delivered' || status === 'woken_and_delivered') return receipt ?? 'awaiting';
      return status === 'unconfirmed' ? 'unconfirmed' : 'not_sent';
    });
    const who = (state: MessageReceipt) => this.outcomes!.filter((_, i) => states[i] === state).map(item => item.agentId);
    const confirmed = [...this.confirmed, ...who('confirmed')];
    // One recipient's doubt never hides that another certainly didn't get it.
    if (states.includes('awaiting')) this.settle('awaiting', confirmed, who('not_sent'));
    else if (states.includes('unconfirmed')) this.settle('uncertain', confirmed, who('not_sent'));
    else if (states.includes('not_sent')) {
      // Without the draft, the comment is the only copy left of these words: it stays.
      if (this.settle('refused', confirmed) && late && !confirmed.length) this.undo();
    } else this.settle('sent', confirmed);
  }
}
