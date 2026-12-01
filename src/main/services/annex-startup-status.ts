/** Pre-decision transport. This module never imports the full Annex server. */
import * as https from 'https';
import * as tls from 'tls';
import type { Duplex } from 'stream';
import { getIdentity } from './annex-identity';
import { existingTlsServerOptions, extractPeerFingerprint, extractPeerCertificateFingerprint } from './annex-tls';
import { getPeer, trustOf } from './annex-peers';
import { authorize, reauthorize } from './annex-authorizer';
import { annexNetworkProfile } from './annex-network-profile';
import { peekStoredSettingsSync } from './settings-store';
import { readStartupStatus } from './startup-status';
import type { StartupStatusLease } from './startup-decision';

/** Fail closed on unreadable settings/credentials, including a missing saved
 * main port. Do not allocate a substitute port or expose a pairing endpoint. */
export function openStartupStatus(signal: AbortSignal): StartupStatusLease {
  let server: https.Server | undefined, retired = false, closing: Promise<void> | undefined;
  const binding = new AbortController();
  const sockets = new Set<Duplex>();
  const close = () => {
    retired = true;
    binding.abort();
    if (closing) return closing;
    for (const socket of sockets) socket.destroy();
    closing = new Promise<void>((resolve, reject) => {
      if (!server) { resolve(); return; }
      server.close(error => { if (error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') reject(new Error('startup_status_close_failed')); else resolve(); });
    });
    return closing;
  };
  signal.addEventListener('abort', () => { void close().catch(() => {}); }, { once: true });
  const ready = Promise.resolve().then(() => {
    if (retired || signal.aborted) throw new Error('startup_status_retired');
    const saved = peekStoredSettingsSync('annex-settings.json', { maxBytes: 64 * 1024 });
    const ports = peekStoredSettingsSync('annex-ports.json', { maxBytes: 4096 });
    if (!saved || typeof saved !== 'object' || (typeof saved.enabled === 'boolean' ? saved.enabled : saved.enableServer) !== true
      || saved.enabled !== undefined && typeof saved.enabled !== 'boolean'
      || saved.loopbackOnly !== undefined && typeof saved.loopbackOnly !== 'boolean'
      || saved.networkEnabled !== undefined && typeof saved.networkEnabled !== 'boolean'
      || !ports || typeof ports !== 'object' || !Number.isInteger(ports.mainPort) || Number(ports.mainPort) < 1 || Number(ports.mainPort) > 65535) throw new Error('startup_status_unavailable');
    const profile = annexNetworkProfile(process.env, saved.loopbackOnly === true);
    const identity = getIdentity(), options = identity && existingTlsServerOptions(identity);
    if (!identity || !options || retired || signal.aborted) throw new Error('startup_status_unavailable');
    const configuration = JSON.stringify(saved);
    const current = () => !retired && !signal.aborted && getIdentity()?.fingerprint === identity.fingerprint
      && configuration === JSON.stringify(peekStoredSettingsSync('annex-settings.json', { maxBytes: 64 * 1024 }));
    const deps = { findPeer: getPeer, isSessionOnly: () => false, networkEnabled: () => saved.networkEnabled !== false };
    server = https.createServer(options, (req, res) => {
      const refuse = (status: number, error: string) => { req.resume(); res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Connection: 'close' }); res.end(JSON.stringify({ error })); };
      const socket = req.socket;
      if (!current() || !(socket instanceof tls.TLSSocket) || !socket.encrypted) { refuse(503, 'startup_status_unavailable'); return; }
      const fingerprint = extractPeerFingerprint(socket), pin = extractPeerCertificateFingerprint(socket);
      const auth = fingerprint && authorize({ fingerprint, pin, via: 'direct' }, deps);
      if (!auth) { refuse(401, 'startup_status_unauthorized'); return; }
      if (!auth.ok) { refuse(auth.status, 'startup_status_unauthorized'); return; }
      if (req.method !== 'GET' || req.url !== '/api/v1/app/startup') { refuse(503, 'startup_choice_pending'); return; }
      const original = JSON.stringify(trustOf(auth.peer));
      const data = JSON.stringify(readStartupStatus());
      const peer = getPeer(fingerprint!);
      if (!current() || req.aborted || socket.destroyed || !peer || JSON.stringify(trustOf(peer)) !== original || !reauthorize(auth.principal, deps).ok) { refuse(403, 'startup_status_unauthorized'); return; }
      req.resume(); res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(data), Connection: 'close' }); res.end(data);
    });
    server.headersTimeout = 5000; server.requestTimeout = 5000; server.maxConnections = 16;
    server.on('connection', socket => { if (retired) { socket.destroy(); return; } sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
    server.on('upgrade', (_request, socket) => socket.destroy());
    return new Promise<void>((resolve, reject) => {
      server!.once('error', () => reject(new Error('startup_status_unavailable')));
      server!.listen({ port: Number(ports.mainPort), host: profile.host, signal: binding.signal }, () => {
        if (retired || signal.aborted) { server!.close(); reject(new Error('startup_status_retired')); } else resolve();
      });
    });
  });
  return { ready, close };
}
