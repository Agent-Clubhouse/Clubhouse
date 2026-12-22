/**
 * The host side of every change that a person on another computer reads, reviews and then submits
 * (HOST-15). `annex-reviewed-operations.ts` is the side that asks; `annex-host-operations.ts` is the
 * engine that admits a change once and remembers what became of it.
 *
 * Three rules hold for all of them, and this file is the one place they live:
 *
 *  - Only main says who is asking. The owner travels beside the request body, never inside it.
 *  - A revision is sealed for the person who read it. It is no use to anyone else, for anything
 *    else, or after a restart.
 *  - An answer leaves with the check that what it says still holds, and only while it does.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { canonical } from '../../shared/canonical';
import { isRevision, type HostOperationReceipt } from '../../shared/remote-host-operation';
import { AnnexHostOperations, HostOperationError, type PreparedHostOperation } from './annex-host-operations';

type Check = () => void;
type Outcome<Result> = Awaited<ReturnType<PreparedHostOperation<unknown, unknown, Result>['apply']>>;

/** Main only. Neither the check nor anything it holds belongs in an answer. */
export interface Guarded<T> { data: T; assertRecoveryCurrent: Check }
/** One person's review of one change, alive only while it is being admitted. */
export interface Review {
  readonly owner: string;
  /** Holds while what was reviewed is still so. A review that never sets it is refused. */
  assertion?: Check;
  /** Told the operation the review became. */
  admitted?(operation: string): void;
  /** Told that the review came to nothing. */
  refused?(): void;
}
export interface ReviewedChanges<Change, Subject, Summary, Result> {
  /** Starts every error code of this resource. */
  prefix: string;
  parse(raw: unknown): Change;
  prepare(change: Change, review: Review, current: Check): Promise<Omit<PreparedHostOperation<Subject, Summary, Result>, 'close'> & { close?(): Promise<void> }>;
  onSettled?: (receipt: HostOperationReceipt<Subject, Result>) => void;
  /** Answer a submit only when its outcome is known, so the request's own authority covers the last effect. */
  submitWaits?: boolean;
}

const nothingHeld = async (): Promise<void> => undefined;

export function reviewedChanges<Change, Subject, Summary, Result>(host: ReviewedChanges<Change, Subject, Summary, Result>) {
  const refuse = (reason: string): never => { throw new HostOperationError(`${host.prefix}_${reason}`); };
  // `admit` below is the only caller of the engine, so `raw` is always the pair it made.
  const engine = new AnnexHostOperations<{ change: Change; review: Review }, Subject, Summary, Result>(host.prefix, {
    parse(raw) {
      const { body, review } = raw as { body: unknown; review: Review };
      if (!review.owner) return refuse('invalid');
      return { change: host.parse(body), review };
    },
    prepare: async ({ change, review }, current) => ({ close: nothingHeld, ...await host.prepare(change, review, current) }),
  }, { onSettled: host.onSettled });
  return {
    async admit(owner: string, body: unknown, current: Check) {
      const review: Review = { owner };
      try {
        const data = await engine.admit(owner, { body, review }, current);
        if (!review.assertion) return refuse('authorization_revoked');
        current(); review.assertion(); review.admitted?.(data.operation);
        return { data, assertRecoveryCurrent: review.assertion };
      } catch (error) { review.refused?.(); throw error; }
    },
    async submit(owner: string, raw: unknown, current: Check, track?: (work: Promise<void>) => void) {
      if (!host.submitWaits) return engine.submit(owner, raw, current, track);
      let work: Promise<void> | undefined;
      const receipt = await engine.submit(owner, raw, current, task => { work = task; track?.(task); });
      await work;
      return engine.status(owner, receipt.operation, current);
    },
    status: (owner: string, operation: string, current: Check) => engine.status(owner, operation, current),
    close: () => engine.close(),
  };
}

/** Seals what a revision stands for under a key that never leaves this process. */
export function revisionSeal() {
  const key = randomBytes(32);
  // As JSON first: a field that is undefined must seal like one that is not there, which is how it arrives from another computer.
  const seal = (...parts: unknown[]): string => createHmac('sha256', key).update(canonical(JSON.parse(JSON.stringify(parts)))).digest('hex');
  return {
    seal,
    matches: (revision: string, ...parts: unknown[]): boolean => isRevision(revision) && timingSafeEqual(Buffer.from(revision, 'hex'), Buffer.from(seal(...parts), 'hex')),
  };
}

/** The paired computer an owner acts from. The authenticated owner says so; no request body can. */
export function askerOf(owner: string): string {
  try { const tuple: unknown = JSON.parse(owner); return Array.isArray(tuple) && typeof tuple[0] === 'string' ? tuple[0] : ''; }
  catch { return ''; /* telemetry-exempt: a malformed owner is nobody, and is refused as such without repeating it. */ }
}

/** Keeps expensive reads from piling up, in all and for one owner. */
export function limitedReads(limits: { inFlight: number; perAsker: number }, busy: () => never) {
  const reading = new Map<string, number>();
  let reads = 0;
  return async <T>(owner: string, read: () => Promise<T>): Promise<T> => {
    const held = reading.get(owner) ?? 0;
    if (reads >= limits.inFlight || held >= limits.perAsker) return busy();
    reads++; reading.set(owner, held + 1);
    try { return await read(); }
    finally { reads--; const left = (reading.get(owner) ?? 1) - 1; if (left) reading.set(owner, left); else reading.delete(owner); }
  };
}

/** Something a person may change, held until `close`. */
interface LeasedSource {
  revision: string;
  /** Throws once the source is no longer what was read. Works after `close`. */
  publicationCurrent: Check;
  close(): Promise<void>;
}
export interface ReviewedSource<Target, Change extends { target: Target; revision: string }, View, Summary, Result, Source extends LeasedSource, Kept> {
  prefix: string;
  capture(target: Target, current: Check): Promise<Source>;
  /** The answer to a read. Refuses one that is not whole and valid. */
  view(source: Source, head: { version: 1; target: Target; revision: string }): View;
  parse(raw: unknown): Change;
  /** Checks the change against the source. `kept` is all that may outlive the review. */
  review(source: Source, change: Change, current: Check): { summary: Summary; kept: Kept } | Promise<{ summary: Summary; kept: Kept }>;
  /** Runs against a freshly captured source that is the reviewed one. Call `fence` right before the effect. */
  apply(source: Source, kept: Kept, fence: Check): Promise<Outcome<Result>>;
  /** What to say when applying failed without a typed refusal. Without it the outcome is unknown. */
  failedApply?: Outcome<Result>;
  /** Turns a failed read or review into the error to throw. */
  failure?(error: unknown): unknown;
}

/** Its own function, so what is kept holds no reference to the finished review or to its source. */
function applyKept<Target, Change extends { target: Target; revision: string }, View, Summary, Result, Source extends LeasedSource, Kept>(
  host: ReviewedSource<Target, Change, View, Summary, Result, Source, Kept>, target: Target, kept: Kept, reviewed: string,
) {
  return async (fence: Check): Promise<Outcome<Result>> => {
    let source: Source | undefined;
    try {
      source = await host.capture(target, fence);
      if (source.revision !== reviewed) throw new HostOperationError(`${host.prefix}_stale`);
      return await host.apply(source, kept, fence);
    } catch (error) {
      if (error instanceof HostOperationError || !host.failedApply) throw error;
      return host.failedApply;
    } finally {
      try { await source?.close(); } catch { /* telemetry-exempt: letting go of the source cannot change what became of it, or expose why. */ }
    }
  };
}

/** Read, review and submit for a source that is captured anew for each step. */
export function reviewedSource<Target, Change extends { target: Target; revision: string }, View, Summary, Result, Source extends LeasedSource, Kept>(
  host: ReviewedSource<Target, Change, View, Summary, Result, Source, Kept>,
) {
  const { seal, matches } = revisionSeal();
  async function using<T>(target: Target, current: Check, use: (source: Source) => T | Promise<T>): Promise<T> {
    const source = await host.capture(target, current);
    try { return await use(source); }
    catch (error) { throw host.failure ? host.failure(error) : error; }
    finally { await source.close(); }
  }
  return {
    read: (target: Target, owner: string, current: Check): Promise<Guarded<View>> => using(target, current, source => {
      const data = host.view(source, { version: 1, target: structuredClone(target), revision: seal(owner, target, source.revision) });
      current(); source.publicationCurrent();
      return { data, assertRecoveryCurrent: source.publicationCurrent };
    }),
    operations: reviewedChanges<Change, Target, Summary, Result>({
      prefix: host.prefix,
      parse: host.parse,
      prepare: (change, review, current) => using(change.target, current, async source => {
        if (!matches(change.revision, review.owner, change.target, source.revision)) throw new HostOperationError(`${host.prefix}_stale`);
        const { summary, kept } = await host.review(source, change, current);
        current(); source.publicationCurrent(); review.assertion = source.publicationCurrent;
        return { subject: structuredClone(change.target), summary, apply: applyKept(host, structuredClone(change.target), structuredClone(kept), source.revision) };
      }),
    }),
  };
}
