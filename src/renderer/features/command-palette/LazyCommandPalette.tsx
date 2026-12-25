import { useEffect } from 'react';
import { Modal } from '../../components/Modal';
import { isTopModal, pushModal, removeModal } from '../../components/layers';
import { lazyView } from '../../components/lazy-view';
import { useCommandPaletteStore } from '../../stores/commandPaletteStore';

/**
 * Only mounted while the Command Palette chunk is loading: claims the top
 * modal slot in `layers.ts` so Escape dismisses the pending palette without
 * closing an underlying Modal or overriding a popup that already handled Escape.
 */
export function CommandPaletteLoadingGuard(): null {
  useEffect(() => {
    const token = Symbol('command-palette-loading');
    pushModal(token);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || !isTopModal(token)) return;
      e.preventDefault();
      useCommandPaletteStore.getState().close();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      removeModal(token);
    };
  }, []);
  return null;
}

const CommandPaletteContent = lazyView(
  'Command Palette',
  async () => (await import('./CommandPalette')).CommandPalette,
  <CommandPaletteLoadingGuard />,
  (failure) => (
    <Modal open title="Command Palette" onClose={() => useCommandPaletteStore.getState().close()}>
      {failure}
    </Modal>
  ),
);

/** Loads the Command Palette chunk only once the user opens it (#4515). */
export function CommandPalette() {
  const isOpen = useCommandPaletteStore((s) => s.isOpen);
  return isOpen ? <CommandPaletteContent /> : null;
}

CommandPalette.preload = CommandPaletteContent.preload;
