/**
 * What voice's Live session code may say about itself. Anything that leaves
 * this module as a log line, a diagnostic or an error message goes through
 * redactLiveText first, so it can carry none of:
 *
 * - the OpenAI key, by its exact value and by the usual key shapes;
 * - an Authorization header or bearer credential;
 * - SDP: a whole offer or answer is replaced by its size, and stray ICE
 *   credential and certificate fingerprint lines are blanked. An SDP's
 *   ice-ufrag, ice-pwd and fingerprint authenticate the media path.
 *
 * Upstream errors are reduced to a status and a redacted, cut message, and
 * never kept as an error's `cause`.
 */
import { redactSecretValues } from '../../telemetry/diag-redaction';
import type { VoiceApiKey } from './voice-credentials';

export const LIVE_REDACTED = '<redacted>';
const MAX_DETAIL_CHARS = 300;

/** A whole SDP blob: from `v=0` through its last attribute line. */
const SDP_BLOB = /v=0\r?\n(?:[a-z]=[^\r\n]*(?:\r?\n|$))+/g;
const SDP_AUTH_LINE = /\ba=(ice-ufrag|ice-pwd|fingerprint):[^\r\n"]*/gi;
const AUTH_HEADER = /\b(authorization)(["']?\s*[:=]\s*["']?)[^\r\n"',}]+/gi;

function escapeForRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Scrub a string before it is logged or put in an error. */
export function redactLiveText(input: string, key?: VoiceApiKey | null): string {
  let out = input;
  const raw = key?.reveal();
  if (raw) out = out.replace(new RegExp(escapeForRegExp(raw), 'g'), LIVE_REDACTED);
  out = out.replace(SDP_BLOB, (sdp) => `<sdp ${sdp.length} chars>`);
  out = out.replace(SDP_AUTH_LINE, (_m, name: string) => `a=${name}:${LIVE_REDACTED}`);
  out = out.replace(AUTH_HEADER, `$1$2${LIVE_REDACTED}`);
  return redactSecretValues(out);
}

/** An upstream error's text, scrubbed and cut, for an error message or a log line. */
export function liveErrorDetail(input: unknown, key?: VoiceApiKey | null): string {
  const text = input instanceof Error ? `${input.name}: ${input.message}` : typeof input === 'string' ? input : '';
  const clean = redactLiveText(text, key).replace(/\s+/g, ' ').trim();
  return clean.length > MAX_DETAIL_CHARS ? `${clean.slice(0, MAX_DETAIL_CHARS)}…` : clean;
}
