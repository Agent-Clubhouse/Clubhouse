/** The control connections this computer opens: which computers, over which route, and when to try again. */
import * as net from 'net';
import * as tls from 'tls';
import { WebSocket } from 'ws';
import {
  CONTROL_CHANNEL_PATH, CONTROL_CLOSE_PROTOCOL, CONTROL_CLOSE_REVOKED, CONTROL_CLOSE_VERSION, CONTROL_EVENT_FRAME_MAX_BYTES, CONTROL_FEATURES,
} from '../../shared/annex-control-protocol';
import { classifyConnectionError } from '../../shared/annex-problems';
import { attach, sendOffer } from './annex-control-frames';
import { HEARTBEAT_MS } from './annex-control-limits';
import { closeLink, type Link, links, target } from './annex-control-link';
import type { ControlConnectionPlan, ControlConnectionSource } from './annex-control-types';
import { devicesChanged } from './annex-device-signal';
import { annexLinkHealth } from './annex-link-status';
import { type AnnexRoute, routeAllowed } from './annex-routes';
import * as annexTls from './annex-tls';
import { refusedUpgradeCode } from './annex-wire';
import { RECONNECT_BASE_MS, RECONNECT_JITTER, RECONNECT_MAX_MS, UNKNOWN_PEER_PROBE_MS } from './backoff-constants';
import { appLog } from './log-service';
import { backoff } from './timing';

const reconnectBackoff = backoff(RECONNECT_BASE_MS, RECONNECT_MAX_MS, RECONNECT_JITTER);
/** An old server may reset an unknown upgrade path without an HTTP refusal. */
const UNKNOWN_PEER_RESET_LIMIT = 6;

interface KeptConnection {
  plan: ControlConnectionPlan;
  routeKey: string;
  attempt: number;
  nextRoute: number;
  started: boolean;
  /** A hard stop: nothing dials while it's set. */
  blocked?: 'stopped' | 'revoked' | 'pin' | 'unsupported';
  /** The other computer's last answer was no. Dials go on, on the slow probe schedule, unless also blocked. */
  refused: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  socket: WebSocket | null;
  route: AnnexRoute | null;
  readyAt: number | null;
  resetFailures: number;
  everReady: boolean;
}
export let connectionSource: ControlConnectionSource | null = null;
export const keptConnections = new Map<string, KeptConnection>();
export const outgoingSockets = new Map<string, WebSocket>();

interface OutgoingHooks {
  current(): boolean;
  ready(): void;
  block(reason: 'revoked' | 'pin' | 'unsupported'): void;
  /** The other computer said no to the upgrade. With `pairingGone`, only pairing again changes that. */
  refused(pairingGone: boolean): void;
  resetBeforeUpgrade(): void;
  /** `byUs`: this machine closed the link, so `code` is its own. */
  closed(code: number, byUs: boolean): void;
}

function terminalTlsError(err: unknown): boolean {
  return ['cert-mismatch', 'cert-expired', 'cert-not-yet-valid'].includes(classifyConnectionError(err))
    || typeof err === 'object' && err !== null && 'code' in err && err.code === 'ERR_ANNEX_NEEDS_PAIRING';
}

export function openOutgoing(fingerprint: string, host: string, port: number, tlsOptions: tls.ConnectionOptions, pinned: string | undefined, hooks?: OutgoingHooks): WebSocket | null {
  // Only to a computer this machine would take reverse requests from, and only while it serves.
  const eligible = (pin: string | undefined) => !!target && !!pin && target.authorize({ fingerprint, pin, via: 'reverse' }).ok;
  if (!host || !port || !eligible(pinned)) return null;
  const authority = net.isIPv6(host) ? `[${host}]` : host;
  const ws = new WebSocket(`wss://${authority}:${port}${CONTROL_CHANNEL_PATH}`, { ...tlsOptions, handshakeTimeout: 10_000, maxPayload: CONTROL_EVENT_FRAME_MAX_BYTES });
  outgoingSockets.set(fingerprint, ws);
  let link: Link | null = null;
  ws.on('upgrade', (res) => {
    const socket = res.socket;
    // The identity and certificate this handshake verified (against the pin) are who later requests come from.
    const shown = socket instanceof tls.TLSSocket ? annexTls.extractPeerFingerprint(socket) : null;
    const pin = socket instanceof tls.TLSSocket ? annexTls.extractPeerCertificateFingerprint(socket) : undefined;
    if (outgoingSockets.get(fingerprint) !== ws || hooks && !hooks.current()) {
      try { ws.terminate(); } catch { /* telemetry-exempt: superseded handshake */ }
      return;
    }
    if (shown !== fingerprint || pin !== pinned || !eligible(pin)) {
      appLog('core:annex', 'warn', 'Closed an Annex control connection to a computer that is not an eligible member', { meta: { fingerprint } });
      hooks?.block(shown !== fingerprint || pin !== pinned ? 'pin' : 'revoked');
      try { ws.terminate(); } catch { /* telemetry-exempt: refused */ }
      return;
    }
    link = attach(ws, fingerprint, pin!, 'out', host, port);
    link.onReady = () => {
      if (!hooks) return;
      if (!hooks.current()) { closeLink(link!, 1000, 'route_changed'); return; }
      if (!link!.features?.has('request')) { hooks.block('unsupported'); closeLink(link!, 1000, 'not_supported'); return; }
      hooks.ready();
    };
  });
  ws.on('open', () => {
    if (link && !link.closed) sendOffer(link, [...CONTROL_FEATURES]);
  });
  ws.on('unexpected-response', (_req, res) => {
    appLog('core:annex', 'info', 'A paired computer did not open the Annex control connection', { meta: { fingerprint, status: res.statusCode } });
    const finish = () => {
      res.resume();
      try { ws.terminate(); } catch { /* telemetry-exempt: refused upgrade */ }
    };
    if (res.statusCode === 401) {
      void refusedUpgradeCode(res).then((code) => { hooks?.refused(code === 'peer_not_paired' || code === 'needs_pairing'); finish(); });
      return;
    }
    if (res.statusCode === 403) hooks?.refused(false);
    else if (res.statusCode === 404 || res.statusCode === 405 || res.statusCode === 426) hooks?.block('unsupported');
    finish();
  });
  ws.on('error', (err) => {
    const code = (err as NodeJS.ErrnoException).code;
    if (terminalTlsError(err)) hooks?.block('pin');
    if (!link && code === 'ECONNRESET') hooks?.resetBeforeUpgrade();
    if (link) return;
    annexLinkHealth.record(fingerprint, 'control', 'out', classifyConnectionError(err) === 'timeout' ? 'handshake-timeout' : 'error', err);
    appLog('core:annex', 'info', 'Annex control connection not opened', { meta: { code: classifyConnectionError(err) } });
  });
  ws.on('close', (code) => {
    if (outgoingSockets.get(fingerprint) === ws) outgoingSockets.delete(fingerprint);
    hooks?.closed(code, !!link?.closed);
  });
  return ws;
}

function allowedRoutes(plan: ControlConnectionPlan): AnnexRoute[] {
  return plan.routes.filter((route) => routeAllowed(route, plan.fingerprint, plan.localFingerprint));
}

function routesKey(plan: ControlConnectionPlan): string {
  return JSON.stringify(allowedRoutes(plan).map(({ host, port, privateTo }) => [host, port, privateTo]));
}

export function cancelKept(connection: KeptConnection, revoked = false): void {
  if (connection.timer) clearTimeout(connection.timer);
  connection.timer = null;
  const ws = connection.socket;
  connection.socket = null;
  connection.route = null;
  connection.readyAt = null;
  let attached = false;
  for (const link of [...links]) {
    if (link.direction === 'out' && link.fingerprint === connection.plan.fingerprint) {
      attached = true;
      closeLink(link, revoked ? CONTROL_CLOSE_REVOKED : 1000, revoked ? 'authorization_revoked' : 'closed',
        revoked ? 'authorization_revoked' : 'transport_unavailable');
    }
  }
  if (ws) {
    if (outgoingSockets.get(connection.plan.fingerprint) === ws) outgoingSockets.delete(connection.plan.fingerprint);
    if (!attached) { try { ws.terminate(); } catch { /* telemetry-exempt: already closed */ } }
  }
}

/** Reconcile membership/routes, preserving a live socket only while its endpoint remains allowed. */
export function refreshConnections(): void {
  const plans = target && connectionSource ? connectionSource.plans() : [];
  const wanted = new Map(plans.filter((plan) => target?.authorize({ fingerprint: plan.fingerprint, pin: plan.pin, via: 'reverse' }).ok)
    .map((plan) => [plan.fingerprint, plan]));
  for (const [fingerprint, connection] of keptConnections) {
    const plan = wanted.get(fingerprint);
    if (!plan || plan.trust !== connection.plan.trust || plan.pin !== connection.plan.pin) {
      keptConnections.delete(fingerprint);
      cancelKept(connection, true);
    }
  }
  for (const plan of wanted.values()) {
    let connection = keptConnections.get(plan.fingerprint);
    if (!connection) {
      connection = {
        plan, routeKey: routesKey(plan), attempt: 0, nextRoute: 0, started: false, refused: false,
        timer: null, socket: null, route: null, readyAt: null, resetFailures: 0, everReady: false,
      };
      keptConnections.set(plan.fingerprint, connection);
    } else {
      const key = routesKey(plan);
      if (key !== connection.routeKey) {
        connection.resetFailures = 0;
        connection.everReady = false;
        connection.attempt = 0;
        connection.nextRoute = 0;
        if (connection.timer) { clearTimeout(connection.timer); connection.timer = null; }
        if (connection.blocked === 'unsupported') connection.blocked = undefined;
        if (!connection.socket) connection.started = false;
      }
      connection.routeKey = key;
      connection.plan = plan;
      if (connection.socket && !allowedRoutes(plan).some((route) =>
        route.host === connection.route?.host && route.port === connection.route?.port)) {
        cancelKept(connection);
        connection.started = false;
      }
    }
    if (!connectionSource?.autoReconnect() && connection.timer) {
      clearTimeout(connection.timer);
      connection.timer = null;
    }
    if (!connection.started && !connection.blocked && allowedRoutes(plan).length) dialKept(connection);
    else if (!connection.socket && !connection.timer) scheduleKept(connection);
  }
}

export function setRefused(connection: KeptConnection, refused: boolean): void {
  if (connection.refused === refused) return;
  connection.refused = refused;
  devicesChanged();
}

/**
 * Something suggests a computer that refused may accept now: lets the next
 * refresh dial at once instead of waiting for the slow probe. Never lifts a hard stop.
 */
export function recheckRefused(fingerprint: string): boolean {
  const connection = keptConnections.get(fingerprint);
  if (!connection?.refused || connection.blocked || connection.socket) return false;
  connection.attempt = 0;
  connection.started = false;
  if (connection.timer) { clearTimeout(connection.timer); connection.timer = null; }
  return true;
}

function currentPlan(connection: KeptConnection): ControlConnectionPlan | undefined {
  if (keptConnections.get(connection.plan.fingerprint) !== connection || connection.blocked || !target) return undefined;
  const plan = connectionSource?.plans().find((candidate) => candidate.fingerprint === connection.plan.fingerprint
    && candidate.trust === connection.plan.trust && candidate.pin === connection.plan.pin);
  return plan && target.authorize({ fingerprint: plan.fingerprint, pin: plan.pin, via: 'reverse' }).ok ? plan : undefined;
}

function dialKept(connection: KeptConnection): void {
  const plan = currentPlan(connection);
  if (!plan || connection.socket || connection.timer) return;
  const routes = allowedRoutes(plan);
  if (!routes.length) return;
  const route = routes[connection.nextRoute % routes.length];
  connection.started = true;
  connection.route = route;
  connection.readyAt = null;
  let resetBeforeUpgrade = false;
  let refusedNow = false;
  const current = () => {
    if (connection.socket !== ws) return false;
    const fresh = currentPlan(connection);
    return !!fresh && allowedRoutes(fresh).some((candidate) => candidate.host === route.host && candidate.port === route.port);
  };
  const closed = (code: number, byUs: boolean) => {
    if (keptConnections.get(plan.fingerprint) !== connection || connection.socket !== ws) return;
    connection.socket = null;
    connection.route = null;
    connection.resetFailures = resetBeforeUpgrade && !connection.everReady
      ? Math.min(connection.resetFailures + 1, UNKNOWN_PEER_RESET_LIMIT) : 0;
    // Our own decision stops here; theirs may be over later, so it's probed.
    if (code === CONTROL_CLOSE_REVOKED && byUs) connection.blocked = 'revoked';
    else if (code === CONTROL_CLOSE_REVOKED) refusedNow = true;
    else if (code === CONTROL_CLOSE_VERSION || code === CONTROL_CLOSE_PROTOCOL) connection.blocked = 'unsupported';
    if (connection.readyAt !== null && Date.now() - connection.readyAt >= HEARTBEAT_MS) {
      connection.attempt = 0;
    } else {
      connection.nextRoute++;
    }
    // Any other outcome, no answer included, goes back to the usual backoff.
    setRefused(connection, refusedNow);
    scheduleKept(connection);
  };
  let ws: WebSocket | null = null;
  try {
    ws = openOutgoing(plan.fingerprint, route.host, route.port, plan.tlsOptions(), plan.pin, {
      current, closed,
      ready: () => {
        if (!current()) return;
        connection.readyAt = Date.now(); connection.everReady = true; connection.resetFailures = 0;
        setRefused(connection, false);
      },
      resetBeforeUpgrade: () => { resetBeforeUpgrade = true; },
      block: (reason) => {
        if (keptConnections.get(plan.fingerprint) === connection && connection.socket === ws) connection.blocked = reason;
      },
      refused: (pairingGone) => {
        if (keptConnections.get(plan.fingerprint) !== connection || connection.socket !== ws) return;
        refusedNow = true;
        if (pairingGone) connection.blocked = 'revoked';
      },
    });
    connection.socket = ws;
    if (!ws) connection.route = null;
  } catch (err) { // telemetry-exempt: setup failure is logged below and enters bounded backoff
    annexLinkHealth.record(plan.fingerprint, 'control', 'out', 'error', err);
    appLog('core:annex', 'warn', 'Could not open an Annex control route', {
      meta: { code: classifyConnectionError(err) },
    });
    if (terminalTlsError(err)) connection.blocked = 'pin';
    connection.route = null;
    scheduleKept(connection);
  }
}

function scheduleKept(connection: KeptConnection): void {
  const plan = currentPlan(connection);
  if (!plan || !allowedRoutes(plan).length || connection.timer || connection.socket || !connectionSource?.autoReconnect()) return;
  const slow = connection.refused || connection.resetFailures >= UNKNOWN_PEER_RESET_LIMIT && !connection.everReady;
  const delay = slow
    ? Math.round(UNKNOWN_PEER_PROBE_MS * (0.5 + Math.random()))
    : Math.round(reconnectBackoff(connection.attempt));
  connection.attempt = Math.min(connection.attempt + 1, 5);
  connection.timer = setTimeout(() => {
    connection.timer = null;
    if (!connectionSource?.autoReconnect()) return;
    annexLinkHealth.record(plan.fingerprint, 'control', 'out', 'reconnect');
    dialKept(connection);
  }, delay);
  connection.timer.unref?.();
}

/** An existing explicit Retry action may re-probe, never a background membership/presence burst. */
export function retryConnection(fingerprint: string): void {
  const connection = keptConnections.get(fingerprint);
  if (connection && !connection.socket) {
    connection.blocked = undefined;
    connection.started = false;
    connection.attempt = 0;
    connection.resetFailures = 0;
    connection.nextRoute = 0;
    setRefused(connection, false);
    if (connection.timer) { clearTimeout(connection.timer); connection.timer = null; }
  }
  refreshConnections();
}

/** Where the connections to keep open come from; none while the client is stopped. */
export function useConnectionSource(source: ControlConnectionSource | null): void {
  connectionSource = source;
}
