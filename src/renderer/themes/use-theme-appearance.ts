import { useThemeStore } from '../stores/themeStore';

/** Theme surfaces can follow appearance without access to selection mutations. */
export function useThemeAppearanceSide() {
  return useThemeStore((state) => state.paired?.side);
}
