/** Informational wire contract v1 (#3961). Never used for authorization/capability. */
export interface AnnexClientInfo {
  app?: string;
  version?: string;
  build?: string;
  platform?: string;
  protocol?: number;
}
export const ANNEX_CLIENT_HEADER = 'x-clubhouse-client';
export const ANNEX_SERVER_HEADER = 'x-clubhouse-server';
export const ANNEX_CLIENT_HEADER_MAX_BYTES = 512;
export const ANNEX_CLIENT_FIELDS = ['app', 'version', 'build', 'platform'] as const;
// Absolute end of input: `$` would also accept a forbidden final line terminator.
const valuePattern = /^[A-Za-z0-9._+-]{1,64}(?![\s\S])/;

/** Each invalid field becomes unknown independently; an absent record is null. */
export function parseAnnexClientInfo(raw: unknown): AnnexClientInfo | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const input = raw as Record<string, unknown>;
  const result: AnnexClientInfo = {};
  for (const key of ANNEX_CLIENT_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(input, key) && typeof input[key] === 'string' && valuePattern.test(input[key])) result[key] = input[key];
  }
  if (Object.prototype.hasOwnProperty.call(input, 'protocol') && Number.isInteger(input.protocol) && Number(input.protocol) >= 1 && Number(input.protocol) <= 1000) result.protocol = Number(input.protocol);
  return Object.keys(result).length ? result : null;
}

export function parseAnnexClientHeader(header: unknown): AnnexClientInfo | null {
  if (typeof header !== 'string' || new TextEncoder().encode(header).byteLength > ANNEX_CLIENT_HEADER_MAX_BYTES) return null;
  const raw: Record<string, unknown> = {};
  const seen = new Set<string>();
  // A malformed separator makes the header ambiguous; do not repair its bytes.
  if (/;(?! )|; {2}|; [\t\r\n]/.test(header)) return null;
  for (const part of header.split('; ')) {
    const equals = part.indexOf('=');
    const key = equals < 0 ? part : part.slice(0, equals);
    if (!(ANNEX_CLIENT_FIELDS as readonly string[]).includes(key) && key !== 'protocol') continue;
    // Conflicting duplicates have no unambiguous value. Unknown keys do not matter.
    if (seen.has(key)) { raw[key] = undefined; continue; }
    seen.add(key);
    const value = equals < 0 ? '' : part.slice(equals + 1);
    raw[key] = key === 'protocol' ? /^\d{1,4}(?![\s\S])/.test(value) ? Number(value) : undefined : value;
  }
  return parseAnnexClientInfo(raw);
}

/** Canonical field order and exact ASCII bytes are shared with Clubhouse Go fixtures. */
export function serializeAnnexClientHeader(info: unknown): string | null {
  const valid = parseAnnexClientInfo(info);
  if (!valid) return null;
  return [...ANNEX_CLIENT_FIELDS, 'protocol' as const].filter((key) => valid[key] !== undefined).map((key) => `${key}=${valid[key]}`).join('; ');
}
