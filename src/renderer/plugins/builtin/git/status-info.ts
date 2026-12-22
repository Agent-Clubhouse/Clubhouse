/** Letter, name and color for a Git status code, shared by the Git tab and card. */
export interface StatusInfo {
  label: string;
  color: string;
  short: string;
}

interface ChangeColors {
  added: string;
  deleted: string;
  modified: string;
}

const CARD_COLORS: ChangeColors = { added: 'text-ctp-success', deleted: 'text-ctp-error', modified: 'text-ctp-warning' };

/** The project tab colors these three from the palette, not the semantic tokens. */
export const TAB_STATUS_COLORS: ChangeColors = { added: 'text-ctp-green', deleted: 'text-ctp-red', modified: 'text-ctp-yellow' };

export function statusInfo(code: string, colors: ChangeColors = CARD_COLORS): StatusInfo {
  const c = code.trim();
  if (c === '??' || c === '?') return { label: 'Untracked', color: 'text-ctp-accent', short: 'U' };
  if (c.startsWith('A')) return { label: 'Added', color: colors.added, short: 'A' };
  if (c.startsWith('D')) return { label: 'Deleted', color: colors.deleted, short: 'D' };
  if (c.startsWith('M')) return { label: 'Modified', color: colors.modified, short: 'M' };
  if (c.startsWith('R')) return { label: 'Renamed', color: 'text-ctp-mauve', short: 'R' };
  if (c.startsWith('C')) return { label: 'Copied', color: 'text-ctp-info', short: 'C' };
  return { label: 'Changed', color: 'text-ctp-overlay0', short: '~' };
}
