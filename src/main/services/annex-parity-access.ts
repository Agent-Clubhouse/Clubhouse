/**
 * How a parity route holds on to its caller's right to ask (#4013). A pairing can end while a
 * request is being answered, so access is asked about again after every wait. A route does its
 * waiting through `step`, which asks each time, so no route has to remember to.
 */
import type { ParityReply } from './annex-parity-routes';

type Answer = ParityReply | undefined;
type Refusal = (error: unknown) => Answer | Promise<Answer>;

export interface ParityAccess {
  /**
   * Does one thing, then stops the route if access ended meanwhile, also when the thing failed.
   * `refusal` is the answer for a failure that has one. Any other failure is thrown on.
   * `ended` is the answer when access ended, for a change that is made by then: it's told whether the
   * work succeeded, and without an answer the route says `authorization_revoked`.
   */
  step<T>(work: () => T | Promise<T>, refusal?: Refusal, ended?: (succeeded: boolean) => Answer): Promise<T>;
  /**
   * Stops the route if access has ended. For a service to call right before it makes a change.
   * `ended` is the answer then, or without one `authorization_revoked`.
   */
  check(ended?: () => Answer): void;
}

/** Ends a route with its answer. The message is what telemetry tells an ended pairing by. */
class RouteAnswered extends Error {
  constructor(readonly reply: ParityReply) {
    super((reply.body as { error?: string } | null)?.error);
    this.name = 'RouteAnswered';
  }
}

/** The message goes out as it is: take secrets out of it first. */
export const refuse = (status: number, error: string, message?: string): ParityReply =>
  ({ status, body: { error, ...(message !== undefined && { message }) } });
export const revoked = (): ParityReply => refuse(403, 'authorization_revoked');

/** Ends the route here with this answer. */
export function answerWith(reply: ParityReply): never {
  throw new RouteAnswered(reply);
}

/** Runs a route while its caller may ask, and answers `authorization_revoked` once they may not. */
export async function whileAuthorized(authorized: () => boolean, route: (access: ParityAccess) => Promise<ParityReply>): Promise<ParityReply> {
  const check: ParityAccess['check'] = (ended) => { if (!authorized()) answerWith(ended?.() ?? revoked()); };
  const access: ParityAccess = {
    check,
    async step(work, refusal, ended) {
      const checkAfter = (succeeded: boolean): void => check(() => ended?.(succeeded));
      try {
        const result = await work();
        checkAfter(true);
        return result;
      } catch (error) {
        // telemetry-exempt: answered with a code, or thrown on to the route wrapper, which logs it.
        if (error instanceof RouteAnswered) throw error;
        checkAfter(false);
        const reply = await refusal?.(error);
        if (reply) answerWith(reply);
        throw error;
      }
    },
  };
  try {
    check();
    return await route(access);
  } catch (error) {
    // telemetry-exempt: the route's own answer; anything else is thrown on.
    if (error instanceof RouteAnswered) return error.reply;
    throw error;
  }
}

/**
 * Makes a change, and marks its answer as committed. From when `made` says the change has begun, a
 * failure or an ended access means nobody can say how it went, and that is answered with `unknown`.
 */
export async function changing(
  { step, check }: ParityAccess,
  { made, unknown, refusal }: { made: () => boolean; unknown: ParityReply; refusal?: (error: unknown) => Answer },
  work: (check: () => void) => Promise<ParityReply>,
): Promise<ParityReply> {
  const ended = (): Answer => (made() ? unknown : undefined);
  const reply = await step(() => work(() => check(ended)), (error) => ended() ?? refusal?.(error), ended);
  return made() ? { ...reply, committed: true } : reply;
}
