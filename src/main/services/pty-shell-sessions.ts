/**
 * Whether a live terminal under an id is a plain shell rather than an agent's
 * terminal. pty-manager registers the lookup when it loads. Kept apart so agent
 * lookups can ask without importing pty-manager's internals; with no lookup
 * registered (pty-manager not loaded), nothing is a shell.
 */

let lookup: (id: string) => boolean = () => false;

export function registerShellSessionLookup(fn: (id: string) => boolean): void {
  lookup = fn;
}

/** True while `id` is a running plain shell: never an agent's runtime or a delivery target. */
export function isShellSession(id: string): boolean {
  return lookup(id);
}

let controllerLookup: (id: string) => boolean = () => false;

/** The Annex server says which shell ids belong to a remote controller. */
export function registerControllerShellLookup(fn: (id: string) => boolean): void {
  controllerLookup = fn;
}

/** True while `id` is a remote controller's shell (attached or waiting to be reattached): private to that controller. */
export function isControllerShell(id: string): boolean {
  return controllerLookup(id);
}
