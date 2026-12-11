/**
 * Receiver availability probe and 30 s per-machine cache for the remote
 * Dispatcher call button (#5255).
 *
 * Calls `window.clubhouse.voiceRemote.availability(machine)` (which reads
 * `GET /api/v1/mobile/voice/catalog` on the paired host). The button is shown
 * ONLY when local voice is enabled AND the probe returns:
 *   - ok === true
 *   - availability.voice.enabled === true
 *   - availability.voice.disclosureVersion === VOICE_DISCLOSURE_VERSION
 * Otherwise the button is hidden (never disabled) and closed-enum hide reasons
 * are logged to the local diagnostic log via `rendererLog`.
 */
import { useEffect, useRef, useState } from 'react';
import { VOICE_DISCLOSURE_VERSION } from '../../../../shared/voice';
import type { RemoteVoiceAvailabilityResult } from '../../../../shared/voice-remote';
import { rendererLog } from '../../../plugins/renderer-logger';
import { useAnnexClientStore } from '../../../stores/annexClientStore';
import { useVoiceFlag } from '../voice/useVoiceCall';

export const REMOTE_VOICE_AVAILABILITY_TTL_MS = 30_000;

/** Closed-enum reasons the remote call button is hidden (diag log only). */
export type RemoteVoiceHideReason =
  | 'local_voice_off'
  | 'not_paired'
  | 'unreachable'
  | 'unsupported_version'
  | 'disclosure_mismatch'
  | 'voice_off'
  | 'calls_from_devices_off'
  | 'provider_unsupported_for_paired_calls'
  | 'key_missing'
  | 'dispatcher_off'
  | 'not_allowed'
  | 'probe_failed';

export interface EvaluatedRemoteVoiceAvailability {
  ok: boolean;
  reasons: RemoteVoiceHideReason[];
}

/** Pure evaluation of a catalog probe result into ok + closed-enum hide reasons. */
export function evaluateRemoteVoiceAvailability(
  result: RemoteVoiceAvailabilityResult | null | undefined,
  localDisclosureVersion: number = VOICE_DISCLOSURE_VERSION,
): EvaluatedRemoteVoiceAvailability {
  if (!result) return { ok: false, reasons: ['probe_failed'] };
  if (result.ok === false) {
    switch (result.code) {
      case 'not_paired': return { ok: false, reasons: ['not_paired'] };
      case 'not_allowed': return { ok: false, reasons: ['not_allowed'] };
      case 'unreachable': return { ok: false, reasons: ['unreachable'] };
      case 'bad_answer':
      case 'bad_request': return { ok: false, reasons: ['unsupported_version'] };
      case 'off': return { ok: false, reasons: ['local_voice_off'] };
      default: return { ok: false, reasons: ['probe_failed'] };
    }
  }
  const v = result.availability.voice;
  const reasons: RemoteVoiceHideReason[] = [...v.reasons];
  if (v.disclosureVersion !== localDisclosureVersion) {
    reasons.push('disclosure_mismatch');
  }
  if (!v.enabled && reasons.length === 0) {
    reasons.push('voice_off');
  }
  if (v.enabled && v.disclosureVersion === localDisclosureVersion) {
    return { ok: true, reasons: [] };
  }
  return { ok: false, reasons };
}

interface CacheEntry {
  at: number;
  result: EvaluatedRemoteVoiceAvailability;
}

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<EvaluatedRemoteVoiceAvailability>>();

export function invalidateRemoteVoiceAvailability(machine?: string): void {
  if (machine) {
    const key = machine.toLowerCase();
    cache.delete(key);
    inFlight.delete(key);
  } else {
    cache.clear();
    inFlight.clear();
  }
}

export function _resetRemoteVoiceAvailabilityCacheForTests(): void {
  cache.clear();
  inFlight.clear();
}

export function logRemoteVoiceHidden(machine: string, reasons: readonly RemoteVoiceHideReason[]): void {
  if (reasons.length === 0) return;
  rendererLog('voice:remote', 'debug', 'Remote voice call button hidden', {
    meta: { machine: machine.toLowerCase(), reasons: [...reasons] },
  });
}

const defaultReadAvailability = (machine: string): Promise<RemoteVoiceAvailabilityResult> =>
  window.clubhouse.voiceRemote.availability(machine);

/**
 * Probe a paired machine's voice availability with a 30 s per-machine cache.
 * Pass `force: true` to bypass the cache (e.g. on pairing or local settings change).
 */
export async function probeRemoteVoiceAvailability(
  machine: string,
  read: (machine: string) => Promise<RemoteVoiceAvailabilityResult> = defaultReadAvailability,
  opts: { force?: boolean; now?: () => number } = {},
): Promise<EvaluatedRemoteVoiceAvailability> {
  const key = machine.toLowerCase();
  const now = opts.now ?? Date.now;
  if (!opts.force) {
    const cached = cache.get(key);
    if (cached && now() - cached.at < REMOTE_VOICE_AVAILABILITY_TTL_MS) {
      return cached.result;
    }
    const existing = inFlight.get(key);
    if (existing) return existing;
  }

  const promise = Promise.resolve()
    .then(() => read(key))
    .then((raw) => evaluateRemoteVoiceAvailability(raw))
    .catch((): EvaluatedRemoteVoiceAvailability => ({ ok: false, reasons: ['probe_failed'] }))
    .then((evaluated) => {
      cache.set(key, { at: now(), result: evaluated });
      if (inFlight.get(key) === promise) inFlight.delete(key);
      return evaluated;
    });

  inFlight.set(key, promise);
  return promise;
}

export interface RemoteVoiceAvailabilityHookResult {
  available: boolean;
  /** Resolved lowercase host fingerprint when paired, or null. */
  machine: string | null;
  /** Display alias for the host computer when paired, or null. */
  computer: string | null;
}

/**
 * Resolves whether the remote call button should show for a remote machine
 * (identified by satellite id or fingerprint).
 *
 * Refreshes:
 * - on chat open (mount / machine change, respecting the 30 s per-machine cache),
 * - on pairing changes (annex client satellites),
 * - on local voice-settings changes (useVoiceFlag).
 */
export function useRemoteVoiceAvailability(
  machineOrSatelliteId: string | null | undefined,
  readAvailability: (machine: string) => Promise<RemoteVoiceAvailabilityResult> = defaultReadAvailability,
): RemoteVoiceAvailabilityHookResult {
  const voiceOn = useVoiceFlag();
  const satellites = useAnnexClientStore((s) => s.satellites);
  const needle = machineOrSatelliteId?.toLowerCase() ?? null;
  const sat = needle
    ? satellites.find((s) => s.id.toLowerCase() === needle || s.fingerprint.toLowerCase() === needle) ?? null
    : null;
  const paired = !!sat && !sat.needsPairing;
  const machine = paired ? sat.fingerprint.toLowerCase() : null;
  const computer = paired ? (sat.alias || 'another computer') : null;
  const pairingKey = sat ? `${sat.fingerprint.toLowerCase()}:${sat.needsPairing ? 'unpaired' : 'paired'}:${sat.state}` : 'none';

  const [probeOk, setProbeOk] = useState(false);
  const prevPairing = useRef(pairingKey);
  const prevVoiceOn = useRef(voiceOn);
  const lastLogged = useRef<string | null>(null);

  const logOnce = (target: string, reasons: readonly RemoteVoiceHideReason[]) => {
    const sig = `${target}:${reasons.join(',')}`;
    if (lastLogged.current === sig) return;
    lastLogged.current = sig;
    logRemoteVoiceHidden(target, reasons);
  };

  useEffect(() => {
    const pairingChanged = prevPairing.current !== pairingKey;
    // Only a real true <-> false local voice-settings change invalidates the 30 s cache;
    // the initial null -> true flag read on every mount must reuse the cached probe.
    const voiceChanged = prevVoiceOn.current !== null && voiceOn !== null && prevVoiceOn.current !== voiceOn;
    prevPairing.current = pairingKey;
    prevVoiceOn.current = voiceOn;

    if (voiceOn === null) {
      setProbeOk(false);
      return undefined;
    }

    const logTarget = machine ?? needle ?? 'unknown';

    if (voiceOn === false) {
      if (machine && voiceChanged) invalidateRemoteVoiceAvailability(machine);
      setProbeOk(false);
      logOnce(logTarget, ['local_voice_off']);
      return undefined;
    }

    if (!machine) {
      if (needle && pairingChanged) invalidateRemoteVoiceAvailability(needle);
      setProbeOk(false);
      logOnce(logTarget, ['not_paired']);
      return undefined;
    }

    const force = pairingChanged || voiceChanged;
    if (force) invalidateRemoteVoiceAvailability(machine);

    let live = true;
    void probeRemoteVoiceAvailability(machine, readAvailability, { force }).then((res) => {
      if (!live) return;
      setProbeOk(res.ok);
      if (res.ok) {
        lastLogged.current = null;
      } else {
        logOnce(machine, res.reasons);
      }
    });

    return () => { live = false; };
  }, [voiceOn, machine, needle, pairingKey, readAvailability]);

  return {
    available: voiceOn === true && paired && probeOk,
    machine,
    computer,
  };
}
