/**
 * Settings and agent typography. Keep complete Tailwind classes here so the
 * scanner sees them. The ctp colors resolve in the current theme or zone,
 * and no role overrides the user's UI or monospace font.
 *
 * Use label for a field or row name, body for prose, and help beneath it.
 * Caption is secondary copy. Compact is for dense rows with their own tone.
 * The uncolored roles inherit the surrounding tone (including status,
 * selection and hover colors). Emphasis works inline at the enclosing size.
 */
export const textRole = {
  pageTitle: 'text-lg font-semibold text-ctp-text',
  headline: 'text-[15px] text-ctp-text',
  sectionTitle: 'text-[13px] font-semibold text-ctp-text',
  label: 'text-[13px] text-ctp-text',
  body: 'text-[13px]',
  subheading: 'text-xs font-semibold',
  control: 'text-xs text-ctp-text',
  caption: 'text-xs text-ctp-subtext1',
  compact: 'text-xs',
  help: 'text-xs text-ctp-overlay1',
  error: 'text-xs text-ctp-error',
  meta: 'text-[11px]',
  emphasis: 'font-medium',
  metric: 'text-2xl font-semibold text-ctp-text',
} as const;

/** Marks fit fixed-size artwork. Never use these for prose or field labels. */
export const glyphText = {
  chartTick: 'text-[10px] text-ctp-overlay1',
  chartLabel: 'text-[10.5px] font-semibold text-ctp-text',
  chartCount: 'text-[10px] font-bold',
  provider: 'text-[8.5px] font-semibold text-ctp-overlay1',
  initials: {
    '2xs': 'text-[8px] font-bold',
    xs: 'text-[8px] font-bold',
    sm: 'text-[9px] font-bold',
    md: 'text-xs font-bold',
    lg: 'text-base font-bold',
    xl: 'text-3xl font-bold',
  },
  emoji: {
    '2xs': 'text-xs',
    xs: 'text-base',
    sm: 'text-sm',
    md: 'text-base',
    lg: 'text-base',
    xl: 'text-5xl',
  },
} as const;
