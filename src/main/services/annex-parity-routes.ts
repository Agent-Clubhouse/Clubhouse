/**
 * The one way in for routes that let a paired computer read or change what this computer's own
 * window can (#4013). It decides who may ask, for how long that stays true, how a body is read,
 * and what is answered when the pairing ends halfway. A route adds only what it reads or does.
 *
 * `authorized()` is asked again after every wait: the same server run, the same pairing, a caller
 * that may still control this computer, and a request that is still open.
 */
import type * as http from 'http';
import { isRefusal, type AnnexAuthResult, type AnnexPrincipal } from './annex-authorizer';
import { sendJson, sendJsonAndDrain } from './annex-http';
import { combinePrivateReadAssertions, sendPrivateJson } from './annex-private-read';
import { MobileUploadError, readCappedBody } from './mobile-attachments';

export interface ParityContext {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  url: string;
  principal: AnnexPrincipal;
  /** Refuses a caller no longer paired, and says whether it did. */
  requireMtls(): boolean;
  reauthorize(): AnnexAuthResult;
  assertRecoveryCurrent?: () => void;
}
export interface ParityReply {
  status: number;
  body: unknown;
  /** The change is already made here, so the caller must not be told it was refused. */
  committed?: boolean;
}
export interface ParityRouteDeps {
  /** A check that is true while the Annex server that took this request keeps running. */
  serving(): () => boolean;
  pairing(fingerprint: string): { current(): boolean };
  /** The caller may still control this computer. */
  controls(principal: AnnexPrincipal): boolean;
  /** For a request over the control connection: its link is still up. */
  requestLive(req: http.IncomingMessage): boolean;
  /** Runs a change in the caller's name, for the settings audit. */
  asCaller<T>(fingerprint: string, run: () => T): T;
  /** Logs a failure by family and route code, without its message, which may hold paths or settings. */
  failed(family: string, route: string, error: unknown): void;
}

export interface ParityReads {
  /** What the log calls these routes. */
  name: string;
  /** Run in the caller's name. */
  asCaller?: boolean;
  /** Refuse any query. */
  noQuery?: boolean;
  /** Default: true. The answer is checked once more as it leaves on a control connection. */
  guarded?: false;
  /** The answer for an error this family throws on purpose. */
  refusal?(error: unknown): { status: number; code: string } | undefined;
}
export interface ParityWrites extends ParityReads {
  /** Default: true. False for a preview, which sends a body but changes nothing, and for a change no audit names a caller for. */
  asCaller?: boolean;
  maxBytes: number;
  /** The code for a body over the limit. Default: `payload_too_large`. */
  tooLarge?: string;
  /** The code for a body that can't be read as JSON. Default: `invalid_body`. */
  malformed?: string;
  /** What an empty body means. Default: an empty object. `raw` hands over the bytes, whatever they are. */
  body?: 'undefined-when-empty' | 'required' | 'raw';
  /** Told with a 409 when the pairing ended after the change was made. Without it, the caller hears a 403. */
  afterCommit?: string;
}

type Handler<Ctx> = ((ctx: Ctx, match: RegExpMatchArray) => Promise<void>) & { privateRead?: true };

export function createParityRoutes<Ctx extends ParityContext>(deps: ParityRouteDeps) {
  async function answer(ctx: Ctx, family: ParityReads & Partial<ParityWrites>, errorCode: string, maxBytes: number | null,
    run: (authorized: () => boolean, body: unknown) => Promise<ParityReply>): Promise<void> {
    const { req, res } = ctx;
    res.setHeader('Cache-Control', 'no-store');
    if (ctx.requireMtls()) { req.resume(); return; }
    const principal = { ...ctx.principal }, serving = deps.serving(), pairing = deps.pairing(principal.fingerprint);
    const authorized = () => serving() && pairing.current() && deps.controls(principal) && !isRefusal(ctx.reauthorize())
      && !req.aborted && !res.destroyed && deps.requestLive(req);
    const current = combinePrivateReadAssertions(ctx.assertRecoveryCurrent, () => { if (!authorized()) throw new Error('parity_authorization_revoked'); });
    if (family.guarded !== false) ctx.assertRecoveryCurrent = current;
    const revoked = () => sendJson(res, 403, { error: 'authorization_revoked' });

    if (family.noQuery && new URL(ctx.url, 'http://localhost').searchParams.size > 0) {
      if (maxBytes === null) sendJson(res, 400, { error: 'invalid_query' }); else sendJsonAndDrain(req, res, 400, { error: 'invalid_query' });
      return;
    }
    let body: unknown;
    if (maxBytes !== null) {
      try { body = parse(await readCappedBody(req, maxBytes), family.body); }
      catch (error) {
        // telemetry-exempt: never log what was sent.
        if (error instanceof MobileUploadError && error.code === 'too_large') sendJsonAndDrain(req, res, 413, { error: family.tooLarge ?? 'payload_too_large' });
        else sendJsonAndDrain(req, res, 400, { error: family.malformed ?? 'invalid_body' });
        return;
      }
    }
    if (!authorized()) { revoked(); return; }

    let committed = false;
    const lost = () => { if (committed && family.afterCommit) sendJson(res, 409, { error: family.afterCommit, committed: true }); else revoked(); };
    try {
      const reply = await (family.asCaller ? deps.asCaller(principal.fingerprint, () => run(authorized, body)) : run(authorized, body));
      // The route found out itself that the pairing ended after its change. That answer always goes out.
      if (reply.status === 409 && (reply.body as { committed?: unknown } | null)?.committed === true) { sendJson(res, 409, reply.body); return; }
      committed = reply.committed === true;
      if (!authorized()) { lost(); return; }
      sendPrivateJson(res, reply.status, reply.body, current);
    } catch (error) {
      // telemetry-exempt: logged below by name and code only.
      if (!authorized()) { lost(); return; }
      const known = family.refusal?.(error);
      if (known) { sendJson(res, known.status, { error: known.code }); return; }
      deps.failed(family.name, errorCode, error);
      sendJson(res, 500, { error: errorCode });
    }
  }
  const handler = (family: ParityReads, run: (ctx: Ctx, match: RegExpMatchArray) => Promise<void>): Handler<Ctx> => family.guarded === false ? run : Object.assign(run, { privateRead: true as const });

  return {
    /** Routes that only read, from the path and query. */
    reads: <Reply extends ParityReply>(family: ParityReads) => (run: (ctx: Ctx, match: RegExpMatchArray, authorized: () => boolean) => Promise<Reply>, errorCode: string) =>
      handler(family, (ctx, match) => answer(ctx, family, errorCode, null, authorized => run(ctx, match, authorized))),
    /** Routes with a body. */
    writes: <Reply extends ParityReply>(family: ParityWrites) => (run: (ctx: Ctx, match: RegExpMatchArray, body: unknown, authorized: () => boolean) => Promise<Reply>, errorCode: string, maxBytes = family.maxBytes) =>
      handler(family, (ctx, match) => answer(ctx, { asCaller: true, ...family }, errorCode, maxBytes, (authorized, body) => run(ctx, match, body, authorized))),
  };
}

function parse(bytes: Buffer, mode: ParityWrites['body']): unknown {
  if (mode === 'raw') return bytes;
  const text = bytes.toString('utf8').trim();
  if (text) return JSON.parse(text);
  if (mode === 'required') throw new Error('empty');
  return mode === 'undefined-when-empty' ? undefined : {};
}
