/** Letter, name and color for a Git status code, for the Git canvas card. */
export interface StatusInfo {
  label: string;
  color: string;
  short: string;
}

export function statusInfo(code: string): StatusInfo {
  const c = code.trim();
  if (c === '??' || c === '?') return { label: 'Untracked', color: 'text-ctp-accent', short: 'U' };
  if (c.startsWith('A')) return { label: 'Added', color: 'text-ctp-success', short: 'A' };
  if (c.startsWith('D')) return { label: 'Deleted', color: 'text-ctp-error', short: 'D' };
  if (c.startsWith('M')) return { label: 'Modified', color: 'text-ctp-warning', short: 'M' };
  if (c.startsWith('R')) return { label: 'Renamed', color: 'text-ctp-mauve', short: 'R' };
  if (c.startsWith('C')) return { label: 'Copied', color: 'text-ctp-info', short: 'C' };
  return { label: 'Changed', color: 'text-ctp-overlay0', short: '~' };
}
