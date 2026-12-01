/** Explicit human diagnostic GET. It never marks a host connected or enables a
 * normal command route when the host's WebSocket/bootstrap is unavailable. */
import * as https from 'https';
import { getIdentity } from './annex-identity';
import { getPeer, trustOf } from './annex-peers';
import { existingPinnedTlsClientOptions } from './annex-tls';
import { peerRoutes } from './annex-routes';
import { isStartupStatus, type StartupStatus } from '../../shared/startup-status';

export async function probeStartupStatus(fingerprint: string, assertCurrent: () => void, signal: AbortSignal): Promise<StartupStatus> {
  assertCurrent();
  const peer = getPeer(fingerprint), identity = getIdentity();
  if (!peer || !identity || !peer.tlsCertificatePem || !peer.tlsCertificateFingerprint || signal.aborted) throw new Error('startup_status_unavailable');
  const original = JSON.stringify(trustOf(peer));
  const current = () => {
    assertCurrent();
    const now = getPeer(fingerprint);
    if (signal.aborted || !now || JSON.stringify(trustOf(now)) !== original || getIdentity()?.fingerprint !== identity.fingerprint) throw new Error('startup_status_retired');
  };
  const route = peerRoutes(peer, { localFingerprint: identity.fingerprint })[0];
  const tlsOptions = existingPinnedTlsClientOptions(identity, { certPem: peer.tlsCertificatePem, fingerprint: peer.tlsCertificateFingerprint });
  if (!route || !tlsOptions) throw new Error('startup_status_unavailable');
  current();
  const deadline = new AbortController();
  const requestSignal = AbortSignal.any([signal, deadline.signal]);
  const timer = setTimeout(() => deadline.abort(), 5000);
  timer.unref?.();
  try {
    const result = await new Promise<StartupStatus>((resolve, reject) => {
      const host = route.host.includes(':') ? `[${route.host}]` : route.host;
      const req = https.request(`https://${host}:${route.port}/api/v1/app/startup`, {
        ...tlsOptions, method: 'GET', signal: requestSignal, timeout: 5000, agent: false,
      }, res => {
        const chunks: Buffer[] = []; let bytes = 0;
        res.on('error', () => reject(new Error('startup_status_unavailable')));
        res.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > 8192) { req.destroy(); reject(new Error('startup_status_unavailable')); return; }
          chunks.push(chunk);
        });
        res.on('end', () => {
          try {
            current();
            const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (requestSignal.aborted || res.statusCode !== 200 || !isStartupStatus(value)) throw new Error('startup_status_unavailable');
            resolve(value);
          } catch { reject(new Error('startup_status_unavailable')); }
        });
        res.on('close', () => reject(new Error('startup_status_unavailable')));
      });
      req.on('error', () => reject(new Error('startup_status_unavailable')));
      req.on('timeout', () => { req.destroy(); reject(new Error('startup_status_unavailable')); });
      req.end();
    });
    current(); return result;
  } finally { clearTimeout(timer); }
}
