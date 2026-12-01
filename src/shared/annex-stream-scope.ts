/** Private to the original authenticated event stream; never projected to renderer state. */
export const ANNEX_STREAM_SCOPE_FEATURE = 'stream-scope';
export const ANNEX_STREAM_SCOPE_FRAME = 'annex:stream-scope';
export function isAnnexStreamScope(raw: unknown): raw is { version: 1; token: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const value = raw as Record<string, unknown>;
  return Object.keys(value).every(k => k === 'version' || k === 'token') && value.version === 1 && typeof value.token === 'string'
    && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value.token);
}
