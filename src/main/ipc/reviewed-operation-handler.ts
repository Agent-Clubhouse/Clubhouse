import type { IpcMainInvokeEvent } from 'electron';
import { isHostOperationCommit, isOperationId, isRevision } from '../../shared/remote-host-operation';
import { stringArg, withHostSender } from './validation';

/** The object a window sent, refused when it is not one or has a key nobody asked for. */
function record(value: unknown, keys: readonly string[], refusal: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) throw new Error(refusal);
  return value as Record<string, unknown>;
}

/** Accepts a change that carries the proof of the read it came from. */
export const withReadProof = <Change>(isChange: (value: unknown) => value is Change) => (value: unknown): value is Change & { readProof: string } => {
  const { readProof, ...change } = value as Record<string, unknown>;
  return isRevision(readProof) && isChange(change);
};

/** What a window may send about one of an agent's files. */
export function agentFileRules<Target, Change extends { revision: string; content: string }>({ prefix, isTarget, isChange, size }: {
  prefix: string; isTarget(value: unknown): value is Target; isChange(value: unknown): value is Change;
  size?: { isShape(value: unknown): value is Change; fits(message: unknown): boolean };
}) {
  const isShape = size && withReadProof(size.isShape);
  return {
    prefix, isTarget, changeKeys: ['target', 'revision', 'content', 'readProof'], isChange: withReadProof(isChange),
    isTooLarge: (change: unknown): boolean => !!size && !!isShape && isShape(change) && !size.fits({ revision: change.revision, content: change.content }),
  };
}

export interface ReviewedOperationCalls<Target, Change, Scope extends unknown[]> {
  /** Starts every error code of this resource. */
  prefix: string;
  /** What a request with another shape is told. Default: `invalid_request`. */
  malformed?: string;
  isTarget(value: unknown): value is Target;
  /** Everything a review may contain. */
  changeKeys: readonly string[];
  isChange(value: unknown): value is Change;
  /** Says a change is only too large, so the person can shorten it. */
  isTooLarge?(value: Record<string, unknown>): boolean;
  /** The read whose request is the target itself. */
  read?(host: string, target: Target, ...scope: Scope): Promise<unknown>;
  review(host: string, change: Change, ...scope: Scope): Promise<unknown>;
  submit(host: string, target: Target, commit: { operation: string; admission: string }, ...scope: Scope): Promise<unknown>;
  outcome(host: string, target: Target, operation: string, ...scope: Scope): Promise<unknown>;
  /** A read with another request. Undefined when this is not one. */
  otherRead?(action: string, raw: unknown, host: string, ...scope: Scope): Promise<unknown> | undefined;
}

/**
 * The one request shape of every reviewed change on another computer: read, review, submit, status.
 * `open` refuses a request that no person's window made, and returns what the calls are bound to:
 * nothing, or the open document, which must still be open when the answer arrives.
 */
export function reviewedOperationHandler<Target, Change, Scope extends [] | [document: { current(): void }]>(
  channel: string, open: (event: IpcMainInvokeEvent) => Scope, op: ReviewedOperationCalls<Target, Change, Scope>,
) {
  const invalid = () => new Error(`${op.prefix}_invalid`), fields = (raw: unknown, keys: readonly string[]) => record(raw, keys, op.malformed ?? 'invalid_request');
  const answer = (host: string, action: string, raw: unknown, scope: Scope): Promise<unknown> => {
    const other = op.otherRead?.(action, raw, host, ...scope);
    if (other) return other;
    if (action === 'read' && op.read && op.isTarget(raw)) return op.read(host, raw, ...scope);
    if (action === 'review') {
      const change = fields(raw, op.changeKeys);
      if (op.isTooLarge?.(change)) throw new Error(`${op.prefix}_too_large`);
      if (!op.isChange(change)) throw invalid();
      return op.review(host, change, ...scope);
    }
    const { target, operation, admission } = fields(raw, ['target', 'operation', 'admission']);
    if (!op.isTarget(target)) throw invalid();
    const commit = { operation, admission };
    if (action === 'submit' && isHostOperationCommit(commit)) return op.submit(host, target, commit, ...scope);
    if (action === 'status' && admission === undefined && isOperationId(operation)) return op.outcome(host, target, operation, ...scope);
    throw invalid();
  };
  return withHostSender(async (event: IpcMainInvokeEvent, host: string, action: string, raw?: unknown) => {
    const scope = open(event);
    stringArg({ minLength: 1, maxLength: 256 })(host, 'host');
    const result = await answer(host, action, raw, scope);
    scope[0]?.current(); return result;
  }, channel);
}
