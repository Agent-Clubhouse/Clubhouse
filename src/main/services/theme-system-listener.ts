import type { PairedAppearance } from '../../shared/theme-pairs';

export function installSystemThemeListener(
  nativeTheme: { on(event: 'updated', listener: () => void): void },
  getSelection: () => { paired?: PairedAppearance },
  notifyWindows: () => void,
  notifyAnnex: () => void,
): void {
  nativeTheme.on('updated', () => {
    if (getSelection().paired?.appearance !== 'system') return;
    notifyWindows();
    notifyAnnex();
  });
}
