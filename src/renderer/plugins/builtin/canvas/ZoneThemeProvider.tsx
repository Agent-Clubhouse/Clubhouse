/**
 * ZoneThemeProvider — wraps a canvas view with zone-specific CSS variable overrides.
 * Uses display:contents to avoid layout impact while allowing CSS custom property inheritance.
 */

import React, { useMemo, useSyncExternalStore } from 'react';
import { getTheme, onRegistryChange } from '../../../themes';
import { useThemeAppearanceSide } from '../../../themes/use-theme-appearance';
import { originalThemePair, resolveCanvasThemeId, resolveThemeSide, themeSidePalette } from '../../../../shared/theme-pairs';
import { themeToStyleVars } from '../../../themes/apply-theme';

interface ZoneThemeProviderProps {
  themeId: string | undefined;
  children: React.ReactNode;
}

function subscribe(refresh: () => void) {
  return onRegistryChange(refresh).dispose;
}

export function useZoneTheme(themeId: string | undefined) {
  const side = useThemeAppearanceSide();
  const theme = useSyncExternalStore(subscribe, () => themeId ? getTheme(resolveCanvasThemeId(themeId, side)) : undefined);
  return useMemo(() => {
    const original = themeId ? originalThemePair(themeId) : undefined;
    const reference = original && side ? resolveThemeSide(original.pairId, side) : undefined;
    return theme && reference ? themeSidePalette(reference, theme) : theme;
  }, [themeId, side, theme]);
}

export function ZoneThemeProvider({ themeId, children }: ZoneThemeProviderProps) {
  const theme = useZoneTheme(themeId);
  const styleVars = useMemo(() => theme && themeToStyleVars(theme), [theme]);

  // Keep the host mounted while a pack loads or disappears. Replacing a
  // fragment with a div would remount the card and discard unsent drafts.
  // Children inherit a computed color, so resolve it again where the zone
  // overrides --ctp-text. Without a zone, preserve the parent's own tone.
  return (
    <div style={styleVars as React.CSSProperties | undefined} className={theme ? 'contents text-ctp-text' : 'contents'}>
      {children}
    </div>
  );
}
