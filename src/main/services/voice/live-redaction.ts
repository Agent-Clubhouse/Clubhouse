/**
 * What voice's Live session code may say about itself. Anything that leaves
 * this module as a log line, a diagnostic or an error message goes through
 * redactLiveText first, so it can carry none of:
 *
 * - the OpenAI key, by its exact value and by the usual key shapes;
 * - an Authorization header or bearer credential;
 * - SDP: a whole offer or answer is replaced by its size, and stray ICE
 *   credential and certificate fingerprint lines are blanked. An SDP's
 *   ice-ufrag, ice-pwd and fingerprint authenticate the media path. SDP
 *   quoted inside JSON (escaped line breaks) or folded onto one line is
 *   caught too.
 *
 * Upstream errors are reduced to a status and a redacted, cut message, and
 * never kept as an error's `cause`.
 */
import { redactSecretValues } from '../../telemetry/diag-redaction';
import type { VoiceApiKey } from './voice-credentials';

export const LIVE_REDACTED = '<redacted>';
const MAX_DETAIL_CHARS = 300;

/**
 * A line break inside an SDP: real CRLF, LF or a lone CR, or escaped once or
 * more as it is when an SDP is quoted inside JSON (`\r\n`, `\\r\\n`, …).
 */
const REAL_BREAK = String.raw`(?:\r\n|\r|\n)`;
const SDP_BREAK = String.raw`(?:${REAL_BREAK}|\\+r\\+n|\\+n|\\+r)`;
/**
 * A whole SDP, from `v=0` and a line break (or `v=0 o=` when its lines were
 * folded onto one, joined by spaces, ` | ` or the like) through its last
 * line. Escaped inside JSON, it runs to the end of that string token (the
 * first unescaped quote), o=/c= address lines included. In plain text, a real
 * line break continues it only when the next line is another SDP line, so a
 * blank line or a trailing hint like "(code sdp_invalid)" survives.
 */
const SDP_BLOB = new RegExp(String.raw`v=0(?:${SDP_BREAK}|[^A-Za-z0-9\r\n"\\]{1,5}o=)(?:[^"\\\r\n]|\\[\s\S]|${REAL_BREAK}(?=[a-z]=))*`, 'g');
/**
 * Stray SDP lines that identify or authenticate the media path, at any
 * position (no word boundary: an escaped `\n` puts a letter right before
 * them): ICE credentials, the certificate fingerprint, candidates (addresses
 * and ports), the connection address and the origin line (its address and
 * session id), however the lines were joined.
 */
const SDP_AUTH_LINE = /a=(ice-ufrag|ice-pwd|fingerprint|candidate):[^\r\n"\\]*/gi;
const SDP_CONNECTION_LINE = /c=IN IP[46] [^\r\n"\\]*/g;
const SDP_ORIGIN_LINE = /o=[^\s"\\]{1,100} \d{1,30} \d{1,30} IN IP[46] [^\s"\\<]*/g;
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
  out = out.replace(SDP_CONNECTION_LINE, `c=${LIVE_REDACTED}`);
  out = out.replace(SDP_ORIGIN_LINE, `o=${LIVE_REDACTED}`);
  out = out.replace(AUTH_HEADER, `$1$2${LIVE_REDACTED}`);
  return redactSecretValues(out);
}

/** An upstream error's text, scrubbed and cut, for an error message or a log line. */
export function liveErrorDetail(input: unknown, key?: VoiceApiKey | null): string {
  const text = input instanceof Error ? `${input.name}: ${input.message}` : typeof input === 'string' ? input : '';
  const clean = redactLiveText(text, key).replace(/\s+/g, ' ').trim();
  return clean.length > MAX_DETAIL_CHARS ? `${clean.slice(0, MAX_DETAIL_CHARS)}…` : clean;
}
