import { useEffect } from 'react';
import { lazyView } from '../../components/lazy-view';
import { useCommandPaletteStore } from '../../stores/commandPaletteStore';

const CommandPaletteContent = lazyView(
  'Command Palette',
  async () => (await import('./CommandPalette')).CommandPalette,
  null,
  (failure) => (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center pt-[15vh] bg-black/40"
      onClick={() => useCommandPaletteStore.getState().close()}
    >
      <div
        className="w-[420px] rounded-xl bg-surface-0 border border-surface-2 shadow-2xl p-6"
        onClick={(e) => e.stopPropagation()}
      >
        {failure}
      </div>
    </div>
  ),
);

/** Loads the Command Palette chunk only once the user opens it (#4515). */
export function CommandPalette() {
  const isOpen = useCommandPaletteStore((s) => s.isOpen);
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') useCommandPaletteStore.getState().close();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen]);
  return isOpen ? <CommandPaletteContent /> : null;
}

CommandPalette.preload = CommandPaletteContent.preload;
