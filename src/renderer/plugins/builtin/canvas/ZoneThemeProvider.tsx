/**
 * ZoneThemeProvider — wraps a canvas view with zone-specific CSS variable overrides.
 * Uses display:contents to avoid layout impact while allowing CSS custom property inheritance.
 */

import React, { createContext, useMemo } from 'react';
import { isAuthoredPairPalette, originalThemePair } from '../../../../shared/theme-pairs';
import type { ThemeDefinition } from '../../../../shared/types';
import { themeToStyleVars } from '../../../themes/apply-theme';
import { useThemeAppearanceSide } from '../../../themes/use-theme-appearance';
import { useZoneTheme } from '../../../themes/use-zone-theme';

export { useZoneTheme };

export const ZoneThemeContext = createContext<ThemeDefinition | undefined>(undefined);

interface ZoneThemeProviderProps {
  themeId: string | undefined;
  children: React.ReactNode;
}

export function ZoneThemeProvider({ themeId, children }: ZoneThemeProviderProps) {
  const theme = useZoneTheme(themeId);
  // As useZoneTheme: only an original theme follows paired appearance.
  const side = useThemeAppearanceSide();
  const pairedSide = !!side && !!themeId && !!originalThemePair(themeId);
  const styleVars = useMemo(() => theme && themeToStyleVars(theme, { pairedSide }), [theme, pairedSide]);

  // Keep the host mounted while a pack loads or disappears. Replacing a
  // fragment with a div would remount the card and discard unsent drafts.
  // Children inherit a computed color, so resolve it again where the zone
  // overrides --ctp-text. Without a zone, preserve the parent's own tone.
  return (
    <ZoneThemeContext.Provider value={theme}>
      <div style={styleVars as React.CSSProperties | undefined} className={theme ? 'contents text-ctp-text' : 'contents'}
        data-authored-zone-theme={theme && isAuthoredPairPalette(theme) ? '' : undefined}
      >
        {children}
      </div>
    </ZoneThemeContext.Provider>
  );
}
