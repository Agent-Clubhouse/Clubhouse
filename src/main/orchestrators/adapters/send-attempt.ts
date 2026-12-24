import { toPreWriteError, type ChatDriverSendOptions, type ChatNonAdmissionCode } from '../../../shared/chat/runtime';

/** Follows one send up to its hand-off. A failure before that proves the provider never got the message. */
export function sendAttempt(options: ChatDriverSendOptions | undefined, beforeInput: (() => void) | undefined) {
  let refused = false;
  let handedOff = false;
  return {
    beforeInput(): void {
      try {
        beforeInput?.();
      } catch (err) {
        refused = true;
        throw err;
      }
    },
    /** The message is about to reach the provider. Tells the caller once. */
    handOff(): void {
      if (handedOff) return;
      handedOff = true;
      options?.onHandoffEntered?.();
    },
    isHandedOff: (): boolean => handedOff,
    /** What the send fails with: `err` as it is after the hand-off, else a refusal before the write. */
    failure: (err: unknown, code: ChatNonAdmissionCode): unknown =>
      handedOff ? err : toPreWriteError(err, refused ? 'before_input_refused' : code, options?.attemptId),
  };
}
