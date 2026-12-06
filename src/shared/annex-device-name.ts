/**
 * Shared validation and sanitization for Annex device and network-member names (#4676).
 *
 * Rejects or strips ASCII/C1 control characters (U+0000-001F, U+007F-009F),
 * bidi direction marks/overrides/isolates (U+061C, U+200E-200F, U+202A-202E, U+2066-2069),
 * zero-width space/BOM (U+200B, U+FEFF), Unicode line/paragraph separators
 * (U+2028-2029), and unpaired UTF-16 surrogates so local and remote rename paths
 * enforce the exact same name rules. Preserves U+200C (ZWNJ) and U+200D (ZWJ)
 * for Persian/Indic scripts and emoji sequences.
 */
export const MAX_ANNEX_DEVICE_NAME_LENGTH = 200;

export function isForbiddenAnnexDeviceNameCode(code: number): boolean {
  return (
    code < 0x20
    || (code >= 0x7f && code <= 0x9f)
    || code === 0x061c
    || code === 0x200b
    || code === 0x200e
    || code === 0x200f
    || code === 0x2028
    || code === 0x2029
    || (code >= 0x202a && code <= 0x202e)
    || (code >= 0x2066 && code <= 0x2069)
    || code === 0xfeff
  );
}

export function hasForbiddenAnnexDeviceNameChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (isForbiddenAnnexDeviceNameCode(code)) return true;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * Validates and trims a device name consistently across local and remote rename paths.
 * Returns null when the input is non-string, empty/whitespace-only, over 200 characters,
 * or contains control, bidi direction/override/isolate, zero-width space/BOM,
 * line/paragraph separator, or lone-surrogate characters.
 */
export function normalizeAnnexDeviceName(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_ANNEX_DEVICE_NAME_LENGTH) {
    return null;
  }
  if (hasForbiddenAnnexDeviceNameChars(value)) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Sanitizes a self-reported network-member name for projection by stripping
 * control, bidi direction/override/isolate, zero-width space/BOM,
 * line/paragraph separator, and lone-surrogate characters while preserving
 * ZWNJ/ZWJ and valid surrogate pairs up to MAX_ANNEX_DEVICE_NAME_LENGTH.
 */
export function sanitizeAnnexDeviceName(value: unknown): string {
  if (typeof value !== 'string') return '';
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (isForbiddenAnnexDeviceNameCode(code)) continue;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        if (out.length + 2 > MAX_ANNEX_DEVICE_NAME_LENGTH) break;
        out += value[i] + value[i + 1];
        i++;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    if (out.length + 1 > MAX_ANNEX_DEVICE_NAME_LENGTH) break;
    out += value[i];
  }
  return out;
}
