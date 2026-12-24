/** Follow the mouse over the whole window, as a drag does until the button goes up. Returns what stops it. */
export function trackWindowDrag(onMove: (e: MouseEvent) => void, onUp: (e: MouseEvent) => void): () => void {
  window.addEventListener('mousemove', onMove);
  window.addEventListener('mouseup', onUp);
  return () => {
    window.removeEventListener('mousemove', onMove);
    window.removeEventListener('mouseup', onUp);
  };
}
