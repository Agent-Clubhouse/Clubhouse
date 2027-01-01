/**
 * What every Annex route module shares: the request a route gets, a row of the route table, the refusal for a
 * caller who may not have a private answer, and reading a body within its cap.
 */
import type * as http from 'http';
import type { AnnexAuthResult, AnnexPrincipal } from './annex-authorizer';
import { sendJson, sendJsonAndDrain } from './annex-http';
import { logFailure } from './log-failure';
import { appLog } from './log-service';
import { MobileUploadError, readCappedBody } from './mobile-attachments';

export type AnnexRouteContext = {
  /** Reverse request cancellation, independent of the response deadline. */
  signal?: AbortSignal;
  /** Original recovery scope captured before reverse dispatch's async work. */
  assertRecoveryCurrent?: () => void;
  req: http.IncomingMessage;
  res: http.ServerResponse;
  url: string;
  method: string;
  requireMtls: () => boolean;
  /** Who is asking, as authorized when the request arrived (#3613). */
  principal: AnnexPrincipal;
  /** The authorizer's answer for `principal` now, on the same connection. */
  reauthorize: () => AnnexAuthResult;
  /** `principal.fingerprint`, the name the routes have always used. */
  mobilePrincipal?: string;
  /**
   * Reverse requests only (#3613 P3): work the route goes on doing after it
   * returns, such as a body callback. The requester's slot is held until it settles.
   */
  trackOperation?: (operation: Promise<unknown>) => void;
};

export type AnnexHttpRoute = {
  responseClass?: 'pairing-recovery' | 'guarded-group-write';
  method: string;
  pattern: RegExp;
  handler: ((ctx: AnnexRouteContext, match: RegExpMatchArray) => Promise<void>) & { privateRead?: true };
};

export const MAX_BODY_SIZE = 1024 * 1024; // 1 MB

export function isBodyTooLarge(err: unknown): boolean {
  return err instanceof MobileUploadError && err.code === 'too_large';
}

/** A body over the 1 MB cap: drained, then answered with a 413 the client can read. Never its content. */
export function refuseOversizedBody(req: http.IncomingMessage, res: http.ServerResponse, maxBytes = MAX_BODY_SIZE): void {
  appLog('core:annex', 'warn', 'Annex request body too large', { meta: { method: req.method, path: req.url?.split('?')[0], maxBytes } });
  sendJsonAndDrain(req, res, 413, { error: 'too_large', maxBytes });
}

/** The request body as text, at most MAX_BODY_SIZE bytes; over that it rejects with a `too_large` MobileUploadError. */
export function readBody(req: http.IncomingMessage, maxBytes = MAX_BODY_SIZE): Promise<string> {
  return readCappedBody(req, maxBytes).then((body) => body.toString());
}

export function parseJsonBody(raw: string): Record<string, unknown> | null {
  try {
    return JSON.parse(raw);
  } catch {
    // telemetry-exempt: the caller treats null as a body that isn't JSON.
    return null;
  }
}

export const queryOf = (ctx: AnnexRouteContext): URLSearchParams => new URL(ctx.req.url || '/', 'http://localhost').searchParams;

/** Starts an answer nothing on the way may store. Whether the caller may not have one, which `requireMtls` has then answered. */
export function privateRequestRefused(ctx: AnnexRouteContext): boolean {
  ctx.res.setHeader('Cache-Control', 'no-store');
  if (!ctx.requireMtls()) return false;
  ctx.req.resume();
  return true;
}

/** Unexpected host failures must settle both transports without rewriting a committed answer. */
export function failRouteRequest(ctx: AnnexRouteContext, error: unknown): void {
  logFailure('core:annex', 'Annex route handler failed', error, { method: ctx.method }, 'error');
  const { res } = ctx;
  if (res.writableEnded || res.destroyed) return;
  // A partial response cannot become JSON or change status. Close it as incomplete.
  if (res.headersSent) { res.destroy(); return; }
  sendJson(res, 500, { error: 'internal_error' });
}

const SAFE_ERROR_TOKEN = /^[A-Za-z0-9_.-]{1,64}$/;

/** Bounded error metadata for telemetry-exempt catch logs: never message, stack, paths or content. */
export function boundedErrorMeta(err: unknown): { errorName: string; errorCode?: string } {
  const rawName = err instanceof Error ? err.name : typeof err;
  const errorName = typeof rawName === 'string' && SAFE_ERROR_TOKEN.test(rawName) ? rawName : 'Error';
  const rawCode = err && typeof err === 'object' && 'code' in err ? (err as { code?: unknown }).code : undefined;
  const errorCode = typeof rawCode === 'string' && SAFE_ERROR_TOKEN.test(rawCode) ? rawCode : undefined;
  return errorCode ? { errorName, errorCode } : { errorName };
}
