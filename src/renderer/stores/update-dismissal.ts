export const DISMISS_DURATION_MS = 4 * 60 * 60 * 1000;

/** App and plugin update banners each own a separate four-hour timer. */
export function createUpdateDismissal() {
  let timer: ReturnType<typeof setTimeout> | null = null;

  function reset() {
    if (timer) clearTimeout(timer);
    timer = null;
  }

  function dismiss(set: (state: { dismissed: boolean }) => void) {
    set({ dismissed: true });
    reset();
    timer = setTimeout(() => {
      set({ dismissed: false });
      timer = null;
    }, DISMISS_DURATION_MS);
  }

  return { dismiss, reset };
}
