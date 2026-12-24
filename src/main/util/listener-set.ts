/**
 * The listeners of one kind of event. One that throws never stops the others or the sender:
 * `failed` hears of it, and without `failed` it is dropped.
 */
export function listenerSet<Args extends unknown[] = []>(failed?: (err: unknown, ...args: Args) => void) {
  const listeners = new Set<(...args: Args) => void>();
  const tell = (told: Iterable<(...args: Args) => void>, args: Args): void => {
    for (const listener of told) {
      try {
        listener(...args);
      } catch (err) {
        // telemetry-exempt: whoever owns the event decides in `failed` what is worth reporting
        failed?.(err, ...args);
      }
    }
  };
  return {
    /** Returns the function that stops listening. */
    on: (listener: (...args: Args) => void): (() => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    /** One added while the others are told is told too, and one removed meanwhile is not. */
    emit: (...args: Args): void => tell(listeners, args),
    /** Tells exactly the listeners there are now, whatever they add or remove meanwhile. */
    emitToCurrent: (...args: Args): void => tell([...listeners], args),
    clear: (): void => listeners.clear(),
    size: (): number => listeners.size,
  };
}
