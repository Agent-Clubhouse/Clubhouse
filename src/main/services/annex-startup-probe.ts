/** Explicit human diagnostic GET. It never marks a host connected or enables a
 * normal command route when the host's WebSocket/bootstrap is unavailable. */
import { startupStatusGet } from './annex-request';
import { readStartupIdentity } from './annex-startup-files';
import { peekStatusPeers, trustOf } from './annex-peers';
import { onDevicePresenceChanged } from './annex-device-signal';
import { existingPinnedTlsClientOptions } from './annex-tls';
import { peerRoutes } from './annex-routes';
import type { StartupStatus } from '../../shared/startup-status';

export async function probeStartupStatus(fingerprint: string, assertCurrent: () => void, signal: AbortSignal): Promise<StartupStatus> {
  const deadline = new AbortController();
  const combined = AbortSignal.any([signal, deadline.signal]);
  const timer = setTimeout(() => deadline.abort(), 5000);
  timer.unref?.();
  let rejectAbort!: () => void;
  const cancelled = new Promise<never>((_resolve, reject) => { rejectAbort = () => reject(new Error('startup_status_unavailable')); });
  combined.addEventListener('abort', rejectAbort, { once: true });
  if (combined.aborted) rejectAbort();
  try {
    const read = await Promise.race([probe(fingerprint, assertCurrent, combined), cancelled]);
    read.current();
    return read.result;
  }
  finally { clearTimeout(timer); combined.removeEventListener('abort', rejectAbort); }
}
async function probe(fingerprint: string, assertCurrent: () => void, signal: AbortSignal): Promise<{ result: StartupStatus; current(): void }> {
  assertCurrent();
  const getPeer = () => peekStatusPeers()?.find(value => value.fingerprint === fingerprint);
  const peer = getPeer();
  if (!peer || !peer.tlsCertificatePem || !peer.tlsCertificateFingerprint || signal.aborted) throw new Error('startup_status_unavailable');
  const original = JSON.stringify(trustOf(peer));
  const retired = new AbortController();
  const stopObserving = onDevicePresenceChanged(() => {
    const now = getPeer();
    if (!now || JSON.stringify(trustOf(now)) !== original) retired.abort();
  });
  signal.addEventListener('abort', stopObserving, { once: true });
  const requestSignal = AbortSignal.any([signal, retired.signal]);
  try {
    const savedIdentity = await readStartupIdentity(), identity = savedIdentity?.identity;
    if (!identity) throw new Error('startup_status_unavailable');
    const current = () => {
      assertCurrent();
      const now = getPeer();
      if (requestSignal.aborted || !savedIdentity?.current() || !now || JSON.stringify(trustOf(now)) !== original) throw new Error('startup_status_retired');
    };
    current();
    const route = peerRoutes(peer, { localFingerprint: identity.fingerprint })[0];
    const tlsOptions = await existingPinnedTlsClientOptions(identity, { certPem: peer.tlsCertificatePem, fingerprint: peer.tlsCertificateFingerprint });
    if (!route || !tlsOptions) throw new Error('startup_status_unavailable');
    const authorized = () => { current(); if (!tlsOptions.current()) throw new Error('startup_status_retired'); };
    authorized();
    const result = await startupStatusGet(route.host, route.port, tlsOptions.options, requestSignal, authorized);
    authorized(); return { result, current: authorized };
  } finally { signal.removeEventListener('abort', stopObserving); stopObserving(); }
}
