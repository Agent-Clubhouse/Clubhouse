import { useMemo, useSyncExternalStore } from 'react';
import { originalThemePair, resolveThemeSide, themeSidePalette } from '../../shared/theme-pairs';
import { getTheme, onRegistryChange } from './index';
import { useThemeAppearanceSide } from './use-theme-appearance';

function subscribe(refresh: () => void) {
  return onRegistryChange(refresh).dispose;
}

/** Canvas stores the zone's original ID and resolves appearance independently. */
export function useZoneTheme(themeId: string | undefined) {
  const side = useThemeAppearanceSide();
  const reference = useMemo(() => {
    const original = themeId ? originalThemePair(themeId) : undefined;
    return original && side ? resolveThemeSide(original.pairId, side) : undefined;
  }, [themeId, side]);
  const lookupId = reference?.id ?? themeId;
  const theme = useSyncExternalStore(subscribe, () => lookupId ? getTheme(lookupId) : undefined);
  return useMemo(() => theme && reference ? themeSidePalette(reference, theme) : theme, [reference, theme]);
}
