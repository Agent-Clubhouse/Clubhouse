/** What the two ends of an Annex control connection ask of each other and of the server. */
import * as tls from 'tls';
import type { AnnexClientInfo } from '../../shared/annex-client-info';
import type { ControlEndCode, ControlErrorCode, ControlHttpRequest, ControlMethod } from '../../shared/annex-control-protocol';
import type { SnapshotVersions } from '../../shared/annex-snapshot-protocol';
import type { AnnexAuthResult, AnnexCaller, AnnexPrincipal } from './annex-authorizer';
import type { AnnexRoute } from './annex-routes';

/** A response as a requester gets it. */
export interface ControlResult {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

/** A request with no response. `indeterminate`: it may have run on the target; it is never retried automatically. */
export class ControlRequestError extends Error {
  constructor(readonly code: ControlErrorCode, readonly indeterminate: boolean, readonly requestId: string) {
    super(indeterminate ? `${code}: the request may have been carried out` : code);
    this.name = 'ControlRequestError';
  }
}

export interface ControlRequestInput {
  method: ControlMethod;
  path: string;
  headers?: ControlHttpRequest['headers'];
  body?: Buffer | string;
}

export interface ControlRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Local receive limit, never sent to the target. */
  maxResponseBytes?: number;
  /** Reuse an earlier request's id to retry it: the target answers with the original outcome instead of running it again. */
  requestId?: string;
}

/** The server's answer to whether a peer may hold a control connection with this machine. */
export type InboundDecision = { ok: true; fingerprint: string; pin: string } | { ok: false; status: 401 | 403; error: string; message: string };

/** What the accepting side needs from the server. */
export interface InboundAuthority {
  /** May the peer on this TLS socket open a control connection here (a pinned, active desktop member). */
  accept(socket: unknown): InboundDecision;
  /** The same decision now, for the identity and certificate the connection was accepted with. */
  stillAllowed(fingerprint: string, pin: string): boolean;
}

/** What a target needs to run one request. */
export interface DispatchContext {
  remoteAddress: string | undefined;
  /** The requester stopped waiting (cancelled, or the connection went). The handler sees its request close; its answer is still kept if it finishes. */
  signal: AbortSignal;
  /** The run's time is up, or a cancelled read: the response is cut off and won't complete. */
  deadline: AbortSignal;
  /** The connection the request came over is still open. */
  linkOpen: () => boolean;
  /** Response envelope budget; files/read retains its existing uncapped body with bulk. */
  responseLimit?: number;
}

/** What the target side needs from the server: the authorizer and the route table. */
export interface ControlTarget {
  /** Router-owned classification for the one secret-bearing recovery POST. */
  isPairingRecoveryRequest?(request: ControlHttpRequest): boolean;
  /** Router-owned write whose private ledger, not this transport, owns outcome reconciliation. */
  isGuardedGroupWriteRequest?(request: ControlHttpRequest): boolean;
  /** Router-owned watch disposal rechecks its private lease on every request, including a repeated id. */
  isWatchDisposal?(request: ControlHttpRequest): boolean;
  /** Router-owned private view/review whose body may reach only the original authorized requester. */
  isGuardedPrivateReadRequest?(request: ControlHttpRequest): boolean;
  /** Router-owned bounded group-intent protection; never an authorization assertion from the caller. */
  isGuardedGroupCallRequest?(request: ControlHttpRequest): boolean;
  /** Optional informational exchange; absent hooks preserve older/test peers. */
  clientInfo?(): AnnexClientInfo;
  observeClientInfo?(fingerprint: string, pin: string, info: AnnexClientInfo | null): void;
  /** The P1 authorizer, for a caller that is always `via: 'reverse'`. */
  authorize(caller: AnnexCaller): AnnexAuthResult;
  /** Whether that principal is still authorized now. */
  stillAuthorized(principal: AnnexPrincipal): boolean;
  /** Runs a request already authorized as `principal` through the route table. */
  dispatch(principal: AnnexPrincipal, request: ControlHttpRequest, ctx: DispatchContext): Promise<DispatchResult>;
  /**
   * Starts a subscription for `principal` (P4): the server serves it the /ws
   * stream through `sink`, fresh snapshot first. Null if it can't now.
   * Absent on a target that serves none.
   */
  subscribe?(principal: AnnexPrincipal, sink: SubscriptionSink, snapshotVersions?: SnapshotVersions, features?: readonly string[]): SubscriptionHandle | null;
}

/** Where a target's subscription writes. The server's virtual /ws client calls it. */
export interface SubscriptionSink {
  /**
   * One /ws frame, already serialized. Checked against the subscriber's access
   * before it goes. False if it wasn't sent: the subscription is over, and the
   * caller closes its side.
   */
  send(frame: string): boolean;
  /** The server ended it (closed, revoked, stopping). */
  end(code: ControlEndCode): void;
  /**
   * Stop and resume reading this connection while the subscription's terminal
   * input is paced (#3681). Only this peer's connection waits; reading resumes
   * when the subscription ends.
   */
  pauseReading?(): void;
  resumeReading?(): void;
}

/** The server's side of a subscription. */
export interface SubscriptionHandle {
  /** The subscriber left, or the connection went: stop serving it. */
  close(): void;
  /**
   * One /ws client frame from the subscriber (P5), already allowed and
   * authorized here: the server runs it through its /ws handler for the
   * subscription's virtual client, which checks it again.
   */
  receive?(frame: string): void;
}

/** What a subscriber hears. */
export interface SubscriptionHandlers {
  /** One /ws frame, exactly as a /ws socket to that computer would receive it. */
  onFrame(frame: Record<string, unknown>): void;
  /** It's over: ended there, refused, or the connection went. Called once; never after `close()`. */
  onEnd(code: ControlEndCode | ControlErrorCode): void;
}

/** A subscription this machine holds to another computer's stream. */
export interface ControlSubscription {
  readonly id: string;
  /** Stop receiving. `onEnd` isn't called. */
  close(): void;
  /**
   * Sends one /ws control frame (`pty:*`, `agent:*`, `canvas:mutation`,
   * `clipboard:image`) as a /ws socket to that computer would. Its answers
   * arrive as frames. False if it can't go: the other side didn't agree to
   * `ws-control`, the type isn't one of those, or the subscription is over.
   */
  send(frame: { type: string; payload?: Record<string, unknown>; tc?: string }): boolean;
}

/** A handler's response. `complete`: it ended its response; anything else is never sent or remembered as an answer. */
export interface DispatchResult extends ControlResult {
  /** Main-only original recovery authority, checked at publication, never retained. */
  assertRecoveryCurrent?: () => void;
  complete: boolean;
  /**
   * Settles when the route's own work does, which can be after its response
   * (one cut off at the deadline while its operation still runs). The
   * requester's slot is held until then.
   */
  operations?: Promise<void>;
}

export interface ControlConnectionPlan {
  fingerprint: string;
  pin: string;
  /** Opaque identity/pin/pairing snapshot, not route freshness or a wire field. */
  trust: string;
  localFingerprint: string;
  routes: readonly AnnexRoute[];
  tlsOptions(): tls.ConnectionOptions;
}

export interface ControlConnectionSource {
  plans(): readonly ControlConnectionPlan[];
  autoReconnect(): boolean;
}
