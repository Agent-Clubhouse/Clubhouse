/** Pre-decision transport. This module never imports the full Annex server. */
import * as https from 'https';
import * as tls from 'tls';
import type { Duplex } from 'stream';
import { existingTlsServerOptions, extractPeerFingerprint, extractPeerCertificateFingerprint } from './annex-tls';
import { trustOf } from './annex-peers';
import { authorize, reauthorize, isRefusal } from './annex-authorizer';
import { annexNetworkProfile } from './annex-network-profile';
import { readStartupFile, readStartupIdentity } from './annex-startup-files';
import { readStartupStatus } from './startup-status';
import type { StartupStatusLease } from './startup-decision';
import type { AnnexPeer } from '../../shared/types';

function savedPeerArray(value: unknown): value is AnnexPeer[] {
  return Array.isArray(value) && value.every(peer => peer && typeof peer === 'object' && !Array.isArray(peer)
    && typeof peer.fingerprint === 'string' && (peer.role === undefined || ['controller', 'satellite', 'member'].includes(peer.role))
    && (peer.tlsCertificateFingerprint === undefined || typeof peer.tlsCertificateFingerprint === 'string'));
}

/** Fail closed on unreadable settings/credentials, including a missing saved
 * main port. Do not allocate a substitute port or expose a pairing endpoint. */
export function openStartupStatus(signal: AbortSignal): StartupStatusLease {
  let server: https.Server | undefined, retired = false, closing: Promise<void> | undefined;
  const binding = new AbortController();
  const sockets = new Set<Duplex>();
  const close = () => {
    retired = true;
    binding.abort();
    signal.removeEventListener('abort', onAbort);
    if (closing) return closing;
    for (const socket of sockets) socket.destroy();
    closing = new Promise<void>((resolve, reject) => {
      if (!server) { resolve(); return; }
      server.close(error => { if (error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') reject(new Error('startup_status_close_failed')); else resolve(); });
    });
    return closing;
  };
  const onAbort = () => { void close().catch(() => {}); };
  signal.addEventListener('abort', onAbort, { once: true });
  const admitted = () => { if (retired || signal.aborted) throw new Error('startup_status_retired'); };
  const ready = Promise.resolve().then(async () => {
    admitted();
    const savedInput = await readStartupFile('annex-settings.json', 64 * 1024);
    admitted();
    const portInput = await readStartupFile('annex-ports.json', 4096);
    admitted();
    const saved = savedInput?.value as Record<string, unknown> | null;
    const ports = portInput?.value as Record<string, unknown> | null;
    if (!saved || typeof saved !== 'object' || (typeof saved.enabled === 'boolean' ? saved.enabled : saved.enableServer) !== true
      || saved.enabled !== undefined && typeof saved.enabled !== 'boolean'
      || saved.loopbackOnly !== undefined && typeof saved.loopbackOnly !== 'boolean'
      || saved.networkEnabled !== undefined && typeof saved.networkEnabled !== 'boolean'
      || !ports || typeof ports !== 'object' || !Number.isInteger(ports.mainPort) || Number(ports.mainPort) < 1 || Number(ports.mainPort) > 65535) throw new Error('startup_status_unavailable');
    const profile = annexNetworkProfile(process.env, saved.loopbackOnly === true);
    const identity = await readStartupIdentity();
    admitted();
    const options = identity && await existingTlsServerOptions(identity.identity);
    if (!identity || !options || !savedInput || !portInput || retired || signal.aborted) throw new Error('startup_status_unavailable');
    const current = () => !retired && !signal.aborted && identity.current() && options.current() && savedInput.current() && portInput.current()
      && JSON.stringify(annexNetworkProfile(process.env, saved.loopbackOnly === true)) === JSON.stringify(profile);
    if (!current()) throw new Error('startup_status_retired');
    server = https.createServer({ ...options.options, handshakeTimeout: 5000 }, async (req, res) => {
      const refuse = (status: number, error: string) => {
        req.resume();
        if (req.aborted || req.socket.destroyed || res.destroyed || res.writableEnded) return;
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Connection: 'close' }); res.end(JSON.stringify({ error }));
      };
      try {
        const socket = req.socket;
        if (!current() || !(socket instanceof tls.TLSSocket) || !socket.encrypted) { refuse(503, 'startup_status_unavailable'); return; }
        const fingerprint = extractPeerFingerprint(socket), pin = extractPeerCertificateFingerprint(socket);
        if (!fingerprint || !pin) { refuse(401, 'startup_status_unauthorized'); return; }
        const peers = await readStartupFile('annex-peers.json', 512 * 1024);
        if (!peers || !savedPeerArray(peers.value)) { refuse(401, 'startup_status_unauthorized'); return; }
        const registeredPeers = peers.value;
        const getPeer = (fp: string) => registeredPeers.find(peer => peer.fingerprint === fp);
        const deps = { findPeer: getPeer, isSessionOnly: () => false, networkEnabled: () => saved.networkEnabled !== false };
        const auth = fingerprint && authorize({ fingerprint, pin, via: 'direct' }, deps);
        if (!auth) { refuse(401, 'startup_status_unauthorized'); return; }
        if (isRefusal(auth)) { refuse(auth.status, 'startup_status_unauthorized'); return; }
        if (req.method !== 'GET' || req.url !== '/api/v1/app/startup') { refuse(503, 'startup_choice_pending'); return; }
        if (!current() || !peers.current()) { refuse(403, 'startup_status_unauthorized'); return; }
        const original = JSON.stringify(trustOf(auth.peer));
        const data = JSON.stringify(readStartupStatus());
        const peer = getPeer(fingerprint!);
        if (!current() || !peers.current() || req.aborted || socket.destroyed || res.destroyed || res.writableEnded || !peer || JSON.stringify(trustOf(peer)) !== original || !reauthorize(auth.principal, deps).ok) { refuse(403, 'startup_status_unauthorized'); return; }
        req.resume(); res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(data), Connection: 'close' }); res.end(data);
      } catch { /* telemetry-exempt: answered with 503 startup_status_unavailable. */ if (!res.destroyed && !res.writableEnded) refuse(503, 'startup_status_unavailable'); }
    });
    server.headersTimeout = 5000; server.requestTimeout = 5000; server.maxConnections = 16;
    server.on('connection', socket => { if (retired) { socket.destroy(); return; } sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
    server.on('upgrade', (_request, socket) => socket.destroy());
    return new Promise<void>((resolve, reject) => {
      const fail = () => { reject(new Error('startup_status_unavailable')); void close().catch(() => {}); };
      server!.on('error', fail);
      try {
        if (!current()) throw new Error('startup_status_retired');
        server!.listen({ port: Number(ports.mainPort), host: profile.host, signal: binding.signal }, () => {
          try {
            if (!current()) throw new Error('startup_status_retired');
            resolve();
          } catch { /* telemetry-exempt: fail() rejects the start with startup_status_unavailable. */ fail(); }
        });
      } catch { /* telemetry-exempt: fail() rejects the start with startup_status_unavailable. */ fail(); }
    });
  });
  return { ready, close };
}
