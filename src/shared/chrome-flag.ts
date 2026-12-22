/**
 * The new chrome layout (docs/chrome-redesign-spec.md §4.1) always opens
 * (#3983). Main still tells each window so with a launch argument, which the
 * renderer reads synchronously before the first render.
 *
 * The flag chose the layout until the classic one was retired. A saved value
 * has no effect, but it stays on disk, and a paired computer can still read
 * and write it. Never delete it.
 */
export const NEW_CHROME_FLAG = 'newChrome';
export const NEW_CHROME_ARG = '--clubhouse-new-chrome';
