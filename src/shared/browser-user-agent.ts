/**
 * Strip Clubhouse and Electron product tokens from a Chromium User-Agent string
 * while preserving the host OS/platform and Chromium/Safari versions intact.
 */
export function normalizeBrowserUserAgent(rawUa: string): string {
  if (!rawUa) return '';
  return rawUa
    .replace(/(?:^|\s)(?:clubhouse|electron)(?:\/[^\s]+)?(?=\s|$)/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
