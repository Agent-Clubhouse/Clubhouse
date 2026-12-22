/**
 * Who sent a request, held for as long as that stays true. Captured once, when the request arrives,
 * and asked again after every wait. A new pairing, a restarted server or a changed role never
 * takes the place of the one that asked.
 */
import type * as http from 'http';
import { isRefusal, type AnnexAuthResult, type AnnexPrincipal } from './annex-authorizer';

export interface AnnexCallerContext {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  principal: AnnexPrincipal;
  reauthorize(): AnnexAuthResult;
}
export interface AnnexCallerDeps {
  /** A number for the running Annex server, or null when it is off. */
  serverRun(): number | null;
  pairing(fingerprint: string): { key: string | undefined; current(): boolean };
  /** The caller may still control this computer. */
  controls(principal: AnnexPrincipal): boolean;
  /** For a request over the control connection: its link is still up. */
  requestLive(req: http.IncomingMessage): boolean;
}
export interface AnnexCaller {
  principal: AnnexPrincipal;
  /** Names this pairing with this device. Undefined when it isn't paired. */
  pairingKey: string | undefined;
  /** What accepted work is filed under, so that only this caller can ask about it later. */
  owner: string;
  /** Same server run, same pairing, and still allowed to control this computer. */
  trusted(): boolean;
  /** Trusted, and the request is still open for its answer. */
  waiting(): boolean;
  /** Accepted work goes on after its answer is sent, so the end of the request no longer counts. */
  outliveAnswer(): void;
  whileTrusted(refusal: () => Error): () => void;
  whileWaiting(refusal: () => Error): () => void;
}

/** `also` is anything else a route needs to stay true, such as the caller still being a computer in the network. */
export function createAnnexCallers(deps: AnnexCallerDeps): (ctx: AnnexCallerContext, also?: () => boolean) => AnnexCaller {
  return (ctx, also = () => true) => {
    const { req, res } = ctx, principal = { ...ctx.principal }, run = deps.serverRun(), pairing = deps.pairing(principal.fingerprint);
    let answered = false;
    const trusted = () => run !== null && run === deps.serverRun() && pairing.current() && deps.controls(principal) && also();
    const open = () => !req.aborted && !res.destroyed && !req.socket?.destroyed && !isRefusal(ctx.reauthorize());
    const waiting = () => trusted() && deps.requestLive(req) && (answered || open());
    const holds = (check: () => boolean, refusal: () => Error) => () => { if (!check()) throw refusal(); };
    return {
      principal, pairingKey: pairing.key, owner: JSON.stringify([principal.fingerprint, principal.pin, principal.role, pairing.key, run]),
      trusted, waiting,
      outliveAnswer: () => { res.once('finish', () => { answered = true; }); },
      whileTrusted: (refusal) => holds(trusted, refusal),
      whileWaiting: (refusal) => holds(waiting, refusal),
    };
  };
}
