import { randomUUID } from 'node:crypto';
import { isChatNonAdmissionError, type ChatDriverSendOptions } from '../../../shared/chat';

/** The owner supplies a complete envelope. Only its identities cross the journal boundary. */
export interface SavedChatParts {
  readonly savedIds: readonly string[];
  readonly bootstrapId?: string;
  readonly missionId?: string;
}

export interface SavedChatIntent extends SavedChatParts {
  readonly attemptId: string;
  readonly kind: 'resume' | 'fresh' | 'rollback';
}

export interface SavedChatOutcome extends SavedChatIntent {
  readonly status: 'unsent' | 'confirmed' | 'uncertain';
  readonly start: 'chat' | 'failed' | 'cancelled';
}

export interface SavedChatOwner {
  attempting(intent: SavedChatIntent): Promise<void>;
  /** Synchronous lease, authorization, expiry and cancellation check. */
  isCurrent(intent: SavedChatIntent): boolean;
  settle(result: SavedChatOutcome): Promise<void>;
}

/** Main-only, one invocation of one transport. Startup/teardown errors aren't delivery evidence. */
export class SavedChatAttempt {
  readonly intent: SavedChatIntent;
  private status: SavedChatOutcome['status'] = 'unsent';
  private entered = false;
  private handedOff = false;
  private localOnly = false;
  private write?: Promise<void>;
  private recorded = false;

  constructor(private owner: SavedChatOwner, kind: SavedChatIntent['kind'], parts: SavedChatParts) {
    const { savedIds, bootstrapId, missionId } = parts;
    this.intent = Object.freeze({ attemptId: randomUUID(), kind, savedIds: Object.freeze([...savedIds]), bootstrapId, missionId });
  }

  async prepare(): Promise<void> {
    if (this.write) throw new Error('Repeated saved chat preparation.');
    this.write = this.recordAttempt();
    try {
      await this.write;
      this.recorded = true;
    } catch {
      // Only finish() returns the original storage error to the owner. Keep it out of driver logs.
      throw new Error('Could not record the saved chat attempt.');
    }
  }

  // Preserve even synchronous storage failures for the owner, outside driver error handling.
  private async recordAttempt(): Promise<void> {
    await this.owner.attempting(this.intent);
  }

  check(): void {
    if (!this.recorded) throw new Error('Saved input has no durable attempt.');
    if (this.owner.isCurrent(this.intent) !== true) throw new Error('Saved chat authority expired.');
  }

  async invoke<T>(send: (options: ChatDriverSendOptions) => Promise<T>): Promise<T> {
    if (this.entered) throw new Error('Repeated saved chat dispatch.');
    this.entered = true;
    this.status = 'uncertain';
    try {
      // No yield before send. A later receipt/publication failure cannot undo acceptance.
      const value = await send({
        attemptId: this.intent.attemptId,
        onHandoffEntered: () => { this.handedOff = true; this.status = 'uncertain'; },
        onLocalOnly: () => {
          this.localOnly = true;
          if (!this.handedOff) this.status = 'unsent';
        },
      });
      if (!this.localOnly) this.status = 'confirmed';
      return value;
    } catch (error) {
      if (isChatNonAdmissionError(error, this.intent.attemptId)
        && (!this.handedOff || error.stage === 'rpc_pre_admission')) this.status = 'unsent';
      throw error;
    }
  }

  async finish(start: SavedChatOutcome['start']): Promise<SavedChatOutcome> {
    if (this.write) await this.write;
    // Snapshot even if Restart stopped waiting for the underlying transport.
    const outcome = Object.freeze({ ...this.intent, status: this.status, start });
    if (this.recorded) await this.owner.settle(outcome);
    return outcome;
  }
}
