/**
 * What one headless run used, from its normalized stream-json events
 * (docs/usage-attribution.md). Keeps only the numbers as events arrive, so
 * the in-memory transcript cap evicting events loses nothing, and no content
 * is held.
 *
 * Same counting as the run summary (shared/headless-transcript.ts):
 * - Claude repeats a message's usage on each of its events: counted once per
 *   message id, the last report winning. Without an id, each report is added.
 * - Codex reports each turn on its `result` event (`message.usage`): added.
 * - A `result` event's top-level `usage` is the run's own total (Claude),
 *   used only when no per-message figure was seen.
 *
 * Figures follow the chat TokenUsage convention: `input` includes cache reads
 * and writes. A figure no event reported is absent; a reported 0 stays 0.
 */
import type { TokenUsage } from '../../shared/chat';
import { addTokenUsage, readClaudeUsage, readCodexUsage } from '../../shared/provider-usage';
import type { UsageSource } from '../../shared/telemetry/helper-usage-contract';

type Rec = Record<string, unknown>;

const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);

export interface HeadlessRunUsage {
  tokens: TokenUsage;
  /** Our sum of per-message or per-turn figures, or the provider's own run total. */
  source: UsageSource;
  /** How repeats were told apart: by message id, or not at all (summed as reported). */
  dedup: 'message_id' | 'none';
}

export class HeadlessUsageAccumulator {
  private readonly byMessage = new Map<string, TokenUsage>();
  private anonymous: TokenUsage = {};
  private resultTurns: TokenUsage = {};
  private resultTotal: TokenUsage | undefined;
  private sawPerMessage = false;
  private sawAnonymous = false;

  note(event: unknown): void {
    if (!isRec(event)) return;
    const message = isRec(event.message) ? event.message : undefined;
    if (event.type === 'assistant' && message) {
      const usage = readClaudeUsage(message.usage);
      if (!usage) return;
      this.sawPerMessage = true;
      if (typeof message.id === 'string' && message.id) this.byMessage.set(message.id, usage);
      else {
        this.anonymous = addTokenUsage(this.anonymous, usage);
        this.sawAnonymous = true;
      }
      return;
    }
    if (event.type !== 'result') return;
    const turn = message ? readCodexUsage(message.usage) : undefined;
    if (turn) {
      this.sawPerMessage = true;
      this.sawAnonymous = true;
      this.resultTurns = addTokenUsage(this.resultTurns, turn);
    }
    const total = readClaudeUsage(event.usage);
    if (total) this.resultTotal = total;
  }

  /** The run's figures, or undefined when nothing reported any. */
  result(): HeadlessRunUsage | undefined {
    if (!this.sawPerMessage) {
      return this.resultTotal ? { tokens: this.resultTotal, source: 'provider_turn', dedup: 'none' } : undefined;
    }
    let tokens = addTokenUsage(this.anonymous, this.resultTurns);
    for (const u of this.byMessage.values()) tokens = addTokenUsage(tokens, u);
    return { tokens, source: 'summed_calls', dedup: this.sawAnonymous ? 'none' : 'message_id' };
  }
}
