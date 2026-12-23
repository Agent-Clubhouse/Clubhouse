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

export const ok = (body: unknown): ParityReply => ({ status: 200, body });
/** The message goes out as it is: take secrets out of it first. */
export const refuse = (status: number, error: string, message?: string): ParityReply =>
  ({ status, body: { error, ...(message !== undefined && { message }) } });
export const revoked = (): ParityReply => refuse(403, 'authorization_revoked');

/** Ends the route here with this answer. */
export function answerWith(reply: ParityReply): never {
  throw new RouteAnswered(reply);
}

/** What a route answers, also when `answerWith` ended it. */
export async function answered(route: () => Promise<ParityReply>): Promise<ParityReply> {
  try {
    return await route();
  } catch (error) {
    // telemetry-exempt: the route's own answer; anything else is thrown on.
    if (error instanceof RouteAnswered) return error.reply;
    throw error;
  }
}

/** Runs a route while its caller may ask, and answers `authorization_revoked` once they may not. */
export function whileAuthorized(authorized: () => boolean, route: (access: ParityAccess) => Promise<ParityReply>): Promise<ParityReply> {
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
  return answered(async () => {
    check();
    return route(access);
  });
}

/** Whether this is a route ending with its answer. A service that catches errors has to let it through. */
export const isRouteAnswer = (error: unknown): boolean => error instanceof RouteAnswered;

interface Change {
  /** Whether the change has begun. */
  made: () => boolean;
  /** The answer when access has ended by then. */
  ended: ParityReply;
  /** The answer when it fails after it began. Without one it is answered like a failure before that. */
  failed?: ParityReply;
  refusal?: (error: unknown) => Answer;
}

/** Makes a change, and marks its answer as committed once it has begun. An access that ended before that stops it. */
export async function changing({ step, check }: ParityAccess, { made, ended, failed, refusal }: Change, work: (check: () => void) => Promise<ParityReply>): Promise<ParityReply> {
  const lost = (): Answer => (made() ? ended : undefined);
  const reply = await step(() => { check(); return work(() => check(lost)); }, (error) => (made() ? failed : undefined) ?? refusal?.(error), lost);
  return made() ? { ...reply, committed: true } : reply;
}

const REVOKED_AFTER_COMMIT: ParityReply = { status: 409, body: { error: 'authorization_revoked_after_commit', committed: true }, committed: true };

export interface Saving {
  /** For the service to call right before it saves. Stops the route if access has ended. */
  check: () => void;
  /** Says that something is saved. */
  made: () => void;
}

/**
 * Makes a change whose service says when it's saved. `shown` runs once that is so, also when the rest
 * fails, to tell everyone else. A caller whose access ended by then hears that it was saved.
 */
export function saving(
  access: ParityAccess,
  work: (at: Saving) => Promise<ParityReply>,
  { shown, refusal }: { shown?: () => void; refusal?: (error: unknown) => Answer } = {},
): Promise<ParityReply> {
  let saved = false;
  return changing(access, { made: () => saved, ended: REVOKED_AFTER_COMMIT, refusal }, async (check) => {
    try {
      return await work({ check, made: () => { saved = true; } });
    } finally {
      if (saved) shown?.();
    }
  });
}
